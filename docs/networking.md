---
title: "Networking (N0-N3)"
---
# Networking (N0-N3)

Status: N0 (transport, reliable channels, snapshot replication), N1 (predicted
character movement, input history, server correction, smoothing, time estimation and
remote interpolation), N2 (interest, team relevance, priority/round-robin, dormancy,
bandwidth) and N3 (lag-compensated hit validation) are implemented. The unified
contract is `docs/networking-replication.md`; N2 details remain in
`docs/networking-n2.md` and the lag-compensation harness in
`docs/networking-lagcomp.md`. RPCs are still out of scope.

Module: `engine/net` (`whale_net`), linked against `whale_core`, `whale_scene`, and
`whale_physics`. The dependency is one-way: scene and physics never include a net header.
`WHALE_BUILD_NET` gates the module; it is graphics-independent and runs in headless CI.

## 1. Layering and frame order

```
scene/physics  <-  whale_net  (network code may read engine types, never the reverse)

transport (datagrams) -> NetConnection (channels/acks) -> handshake -> replication
```

A session tick is:

1. `transport.poll(now_us)` on the simulation thread (never on a transport thread).
2. Route transport events into `NetConnection::handle_event`.
3. Drain decoded messages; process handshake or replication.
4. Build and send snapshots at 30 Hz against a 60 Hz simulation tick.
5. Process acks and update the per-client baseline.

All times are caller-supplied virtual microseconds. Real backends will feed a monotonic
clock; the loopback backend uses the same clock so tests replay identically.

## 2. Transport

`INetTransport` is the only public transport surface:

| Method | Contract |
|---|---|
| `listen(port)` | bind a logical port, return false if taken |
| `connect(address)` | create a connection, return a nonzero id or `kInvalidConnection` |
| `send(conn, channel, bytes)` | non-blocking datagram send; false on an unknown connection or oversize packet |
| `poll(now_us)` | advance the virtual clock and move due packets into event queues |
| `receive(event)` | non-blocking event drain (`Connected`, `Disconnected`, `Message`) |
| `local_address()` / `stats()` | logical address and byte/packet counters |

`LoopbackTransport` schedules every datagram with a seeded splitmix64 stream. Per-packet
draws are consumed in a fixed order (loss, jitter, duplicate, reorder, duplicate jitter),
so an unchanged call sequence produces an unchanged delivery schedule. Configuration:
latency, jitter, loss %, duplicate %, reorder % with extra delay, a bandwidth cap
(bytes/s, converted to a deterministic pacing delay), and MTU. Bandwidth and reorder
delays are additive on top of base latency. Packets larger than the MTU are dropped and
counted separately; the sender is never told to retry.

`LoopbackNetwork` owns the shared schedule for all in-process peers. Transports must be
destroyed before the network.

## 3. Packet protocol v1

Every datagram starts with a fixed 30-byte little-endian header:

| Offset | Size | Field |
|---|---|---|
| 0 | 4 | magic `0x504E4C45` (`WHALEP`) |
| 4 | 2 | wire protocol version (`1`) |
| 6 | 2 | flags: `1` reliable, `2` ack-only |
| 8 | 4 | wire protocol hash (`net1`) |
| 12 | 4 | packet sequence (unreliable-sequenced lane) |
| 16 | 4 | ack: highest reliable sequence received |
| 20 | 4 | ack bits: bit `i` covers reliable sequence `ack - 1 - i` |
| 24 | 4 | reliable sequence for this packet (0 = unreliable) |
| 28 | 1 | channel: `0` reliable, `1` unreliable |
| 29 | 1 | reserved (must be 0) |

The payload follows with no length prefix; the transport datagram bounds it. Decoding
rejects short packets, bad magic, bad version, bad hash, unknown channels, and nonzero
reserved bytes. Unknown values are dropped and counted, never parsed optimistically.

The wire protocol hash is deliberately separate from the session hash carried in the
handshake. A peer with the same packet layout can still be rejected at the session layer
without making the header undecodable.

### Channels

- **Channel 0 — reliable-ordered.** Handshake, spawn/despawn, and future reliable RPCs.
  Messages are assigned monotonically increasing `reliable_seq` values. The receiver
  delivers in order; out-of-order messages are buffered until the gap fills. A duplicate
  is dropped and counted.
- **Channel 1 — unreliable-sequenced.** Snapshots, snapshot acks, and cosmetic messages.
  The receiver drops any packet older than the newest packet sequence it has seen. Loss
  is expected; application-level state (the snapshot tick) provides recovery.

The reliable window starts at 16 messages, grows by one per acked message, halves on a
timeout, and is clamped to `[4, 128]`. The backlog is capped at 512 entries; a full
backlog makes `send_reliable` return false rather than growing without bound. Reliable
messages never block the unreliable lane.

### Retransmit, RTT, and acks

The receiver acknowledges the highest reliable sequence it has seen plus a 32-bit
history. A sender marks a message acked when it is the ack sequence or its history bit is
set. RTT samples come only from messages sent once (Karn), then update SRTT and RTT
variance with the usual 7/8 and 3/4 filters. RTO is `SRTT + 4*RTTVAR`, clamped to
100 ms..2 s, with exponential backoff on timeout. A timeout retransmits the oldest due
message and shrinks the window. Acks are coalesced for 5 ms and sent as ack-only packets
so a receiver with no outgoing data still closes the loop.

## 4. Handshake

Handshake messages travel on the reliable channel:

```
client                                  server
Hello{session_hash, build_id, nonce} ->
                                        reject if session_hash differs
                                        (Reject{reason, hash_low32})
Challenge{server_nonce, tick}       <-
Auth{token = mix(client_nonce, server_nonce)} ->
                                        verify token
Welcome{player_id, tick}            <-
Ready{content_hash}                 ->
                                        Active
```

Both sides time out after 3 s (`kHandshakeTimeoutUs`). A mismatched session hash produces
`Reject{VersionMismatch, session_hash_low32}` before any snapshot is sent; the client
stores the reason and hash for diagnostics. A bad token produces `BadToken`; a missing
reply produces `TimedOut`. A full server rejects new peers with `ServerFull` and does not
add them to the active set.

N0 treats the session hash as the transport-independent identity of the build and
schema. The full `xxh64(protocol || build_id || schema || content)` composition and the
loading/Ready transition are reserved for N1 once the schema hash exists.

## 5. Replication model

### Identity and state

Wire identity is `NetId{slot:20, generation:12}`. The server allocates monotonically and
never reuses a slot until the 20-bit space wraps; `Entity` never crosses the boundary.
`NetEntityState` carries a transform (position, rotation, scale), linear velocity,
normalized health, a gameplay `state` byte, an archetype id, an owner id, and a
`user_state` word. Component/schema-driven fields still arrive with the scene binding;
the wire field table is fixed in `docs/networking-replication.md` §3.

Quantization is fixed-point: position and scale at 1/1024 m, rotation components at
1/32767 after normalization, velocity at 1/256 m/s, health as a normalized `u16`, and
state as a raw byte. Delta comparison always operates on quantized values, so last-bit
float drift cannot create endless corrections.

### Server baseline and deltas

Each client owns a 32-tick baseline ring and an acked tick. `build_snapshot`:

1. Merge newly dirty entities into the client's dirty set.
2. Baseline = the state stored at the client's **last acknowledged** tick, or empty.
3. For each dirty entity: emit `Spawn` if absent from the baseline, otherwise emit
   `Update` only for fields whose quantized value changed (position / rotation / scale /
   user state). Entities in the baseline that no longer exist emit `Despawn`.
4. Sort records by packed `NetId` ascending, encode, and pack into chunks of at most
   `max_payload` bytes (default 1100) without splitting a record.
5. Store the current full quantized state at the new tick in the ring.

Diffing against the last **sent** tick would leave a permanent hole after one loss.
Diffing against the last **acked** tick means the next snapshot re-includes everything
the client proved it had not received. Ticks older than the 32-entry ring degrade to a
full baseline. An empty snapshot is still sent at 30 Hz so a quiet session can advance
its ack and wake from a loss burst.

On `acknowledge(tick)`, the client's dirty set is recomputed by comparing current
quantized state with the acknowledged baseline. This keeps the dirty optimization
correct across multiple in-flight snapshots and multiple clients at different ack points.

### Snapshot message

```
Snapshot {
  u8  type = 20
  u32 tick
  u32 baseline_tick            // 0xFFFFFFFF = no baseline (full spawn)
  u32 schema_hash
  u16 chunk_index
  u16 chunk_count
  u16 record_count             // records in this chunk
  records...
}
record {
  u8  kind                     // 0 spawn, 1 update, 2 despawn
  varint(net_id - previous_id) // previous_id starts at 0 per chunk
  spawn:  u32 archetype, u32 owner, all quantized fields
  update: u8 mask, changed quantized fields (bit 0 position, 1 rotation, 2 scale,
          3 user_state, 4 velocity, 5 health, 6 gameplay state)
  despawn: (no payload)
}
```

`SnapshotAck{u8=21, u32 tick}` is sent on the unreliable lane whenever a complete
snapshot is applied. `ResyncRequest{u8=22, u32 last_applied_tick}` is defined for N1;
N0 counts unknown NetIds and ignores their updates.

The client buffers chunks per tick, applies all chunks in index order, and advances
`last_applied_tick` only after a complete snapshot. Spawns overwrite idempotently,
updates for unknown ids are counted, and despawns are idempotent. Because the sender
diffs against the client's acked baseline, applying the newest complete snapshot is
sufficient to repair any number of lost snapshots.

## 6. Test matrix

| Test | Coverage |
|---|---|
| `net_bitstream_roundtrip_and_bounds` | fixed-width LE, varints (incl. overflow), truncation, trailing bytes |
| `net_packet_header_roundtrip_and_rejection` | header round-trip, bad magic/version/hash/channel, short packet |
| `net_reliable_ordered_under_loss` | 120 messages at 10% loss, exact order, retransmits, RTT, window bounds |
| `net_reliable_duplicate_suppression` | 60% duplicates, exactly-once ordered delivery |
| `net_unreliable_sequenced_drops_stale` | reorder, strictly increasing delivery, stale drop |
| `net_reliable_backlog_cap_and_window` | 512-entry cap and 16-message initial window |
| `net_handshake_accepts_matching_session` | full handshake, player id, first reliable app message |
| `net_handshake_rejects_version_mismatch` | session hash rejection and reason propagation |
| `net_handshake_times_out_without_server` | 3 s handshake timeout |
| `net_replication_spawn_update_despawn` | stable NetIds, updates, exact spawn/despawn |
| `net_replication_delta_against_acked_baseline_self_heals` | two consecutive lost snapshots, no hole |
| `net_replication_chunking_and_bandwidth_accounting` | multi-chunk spawn, small deltas, bytes applied |
| `net_replication_rejects_bad_schema_and_truncated_payload` | schema mismatch, truncation, ack/resync codecs |
| `net_loopback_two_clients_converge_at_30hz_with_loss` | 2 clients, 30 Hz, 2% loss, 80 ms + 20 ms jitter, 2 s |
| `net_loopback_deterministic_replay` | identical transcript hash across two seeded runs |
| `net_interest_occlusion_*` | LOS entry test, entry-only rule, trace budget, single eye height, server gate |
| `net_send_rate_*` | bucket boundaries, clamped intervals, id-spread schedule, server sends near/mid/far, spawn/owned/always bypass, disabled is byte-identical |

The loopback scenario uses a fixed seed and a 1 ms virtual-step harness. It is the CI
path; GNS fake loss is not reproducible and will only be a manual smoke aid.

### 6.1 Interest visibility and per-client send-rate LOD

Two opt-in knobs on `ReplicationServer` sit downstream of the existing screening
ladder (distance, view cone). Both default to **off**, so an existing session keeps
byte-identical output until it turns them on.

**Line-of-sight interest** (`set_interest_occlusion`). `engine/net` has no physics
dependency, so the caller hands the server a probe - a lambda over its own world
(`bool(const Vec3& from, const Vec3& to)`). It is an **entry test only**: an entity
the client already knows survives the wall, or a door would cause a spawn/despawn
storm every time it opens. The trace runs at `line_of_sight_height` at both ends
(a single number cannot drift into "eyes to the feet", which would report every
floor as a wall), and `max_line_of_sight_traces` budgets the cost in a crowd:
entities past the budget are **accepted**, degrading a crowded tick to the cheap
test rather than stalling, and the degradation is identical for the same inputs.
Always-relevant and owned entities bypass visibility entirely.

**Send-rate LOD** (`set_send_rate`). A `SendRateLadder` (near/mid/far by distance,
intervals 1/2/4 by default, both clamped) throttles *updates of known entities*
only. A spawn, a forced full record, a despawn, an owned pawn and an
always-relevant entity all bypass the gate. A suppressed update is a **delay, not
a drop**: `last_sent_tick` is untouched, so the priority age keeps climbing and the
entity climbs the ordering until its turn. Each id's schedule is a pure function
`(id, tick, interval)` - `pack_net_id(id) * 2654435761 % interval` - so a crowd
spreads across ticks, and a reconnecting client lands back on the same phase.

## 7. Determinism rules

- A scenario must create transports in the same order with the same seed. Each transport
  derives its RNG from the network seed, its creation index, and its config seed.
- Packet delivery is ordered by `(delivery_time, insertion_order)`; ties are stable.
- Replication iterates `std::map` by packed NetId and sorts records before encoding.
- Quantized values, not floats, drive deltas and test comparisons.
- The replay transcript hashes each applied snapshot's tick, entity count, packed ids,
  quantized positions, and user state.

Cross-compiler or cross-ISA lockstep is not promised.

## 8. Limitations and N1 integration notes

- **Prediction is scoped to one owned character.** `PredictionClient` /
  `PredictionServer` in `whale_net` implement pending inputs, whole-`CharacterState`
  replay, and 100 ms visual decay (section 9). Binding the wire path to ECS
  `NetIdentity`/`NetOwner` components and routing corrections through `CommandBuffer`
  is still N2 work; the N1 tests drive `JoltPredictedMotor` directly.
- **No RPCs.** The message-type namespace has room (`1..6` handshake, `20..22`
  replication); N1 adds a stable `NetFunctionId` registry and tick-boundary dispatch.
- **Interest, priority, dormancy, team filtering, and bandwidth are opt-in.** Every
  registered entity replicates to every client until a session calls
  `configure_interest`, `set_bandwidth_budget`, or the team APIs. See
  `docs/networking-replication.md` §4.
- **Lag compensation is a separate validator.** Server time is estimated and remote
  states interpolate (section 9.5); `HitValidator` rewinds a bounded capsule history
  for hitscan claims. Projectiles, ragdolls, and world rollback are not covered.
- **No real sockets/encryption.** `INetTransport` is the seam for GNS. Loopback is the
  only implementation in this rung.
- **Chunked snapshots are best-effort on the unreliable lane.** A lost chunk discards
  that tick and the next snapshot repairs it from the acked baseline. A reliable
  fragment/metadata lane (or per-chunk ack bitmap) belongs in N1 if large snapshots
  become common.
- **Scene binding is not wired yet.** Replication operates on `NetEntityState`. N1/N2
  registers `NetIdentity`/`NetOwner` components and funnels spawn/despawn through
  `CommandBuffer` at a tick boundary.
- **NetId unknown queue.** Unknown ids are counted, not retained; `ResyncRequest` is
  encoded/decoded and ready for the N1 resync path.
- **Control packets share the packet sequence space with data.** This is harmless for
  loopback ordering but should be revisited when a real backend adds fragmentation.

## 9. Prediction and reconciliation (N1)

Status: implemented for one locally owned character. `PredictionClient` and
`PredictionServer` exchange quantized `MoveCommand` bundles on the unreliable lane and
acknowledge with the complete authoritative `CharacterState`. The M18 frame order is
unchanged: poll, route, sample input, simulate, send commands, send acks.

### 9.1 Command wire format

```
MoveCommand {
  u32 seq          // per-client, starts at 1, monotonic
  i8  move_x       // world-space XZ throttle in 127ths
  i8  move_z
  u16 yaw          // 65536ths of a turn
  i16 pitch        // hundredths of a degree, clamped to [-9000, 9000]
  u16 buttons      // 1 jump, 2 sprint, 4 fire, 8 crouch
  u8  dt_ticks     // 1..4 combined fixed steps
}
```

A bundle is `u8 count` followed by `count` commands, at most 16 (209 bytes). Decoders
reject a zero or oversized count, non-increasing sequence numbers, truncation, and
trailing bytes. `make_move_command` rejects NaN/Inf, zero sequence, and out-of-range
`dt_ticks`; it clamps direction magnitude to the unit circle before quantization.

Inputs are quantized exactly once, on the client, and both peers simulate the decoded
integers. A unit diagonal rounds to `90/127` per axis (length 1.0044), so validation
allows a `1.05` magnitude ceiling rather than exactly one.

### 9.2 Client pending ring and reconciliation

Each input is applied to the local `IPredictedMotor` immediately and stored with the
resulting `CharacterState`. The ring holds at most `pending_limit` (64) moves; exceeding
it drops the oldest and increments `dropped_moves`, which surfaces as a full correction
when the authority's state arrives.

`receive_ack` compares the stored state at `ack.seq` against the authority:

- position error <= 2 cm and angle error <= 0.5 degrees: trim through `seq`, keep the
  predicted state. No correction is emitted, so quantization noise cannot produce
  perpetual correction.
- otherwise: remember a presentation offset, `restore` the authority's **whole**
  `CharacterState` (position, velocity, rotation, ground flags), replay every still
  pending command in sequence order, then trim. Replaying velocity and ground state is
  required; zero-velocity replay oscillates forever.

A forced authority state (teleport, respawn, admin correction) travels as an ack with a
`reset` flag and does not advance the command sequence. The client restores it and
replays pending commands even when `seq` has not moved; repeated resets for the same
sequence are duplicates, so a lost-then-repeated ack cannot oscillate corrections.

`JoltPredictedMotor` calls `PhysicsWorld::update_character` once per command, so the
client and server execute the same Jolt character math. `restore` uses
`set_character_position` plus `set_character_velocity` and re-reads refreshed contacts.

### 9.3 Server queue, validation, and acknowledgement

`PredictionServer` registers one owned entity per player id (`add_player`). Incoming
bundles are deduplicated by sequence. Only new sequences consume the receive token
bucket (90/s, burst 6), so redundancy is free but a command flood is rate-limited. A
contiguous recovery bundle into an empty queue bypasses the bucket; the step bucket
still bounds simulation catch-up. Static checks (zero sequence, `dt_ticks`, magnitude)
reject on arrival; the jump edge is checked when the command is simulated against the
character's current ground state. An airborne jump bit is cleared and counted
(`rejected_jumps`) while the horizontal move is still applied, matching the client
motor's rule.

Commands are simulated strictly in sequence order, one per tick, or two while the queue
is above `target_backlog` (2). A step token bucket (burst 6) bounds catch-up. A permanent
gap is not skipped in N1: the client re-sends unacknowledged commands in every bundle, so
a missing command is filled by redundancy. Reconnect/resync gap skipping belongs to N3.

The ack is `u32 seq | u64 server_time_us | u8 flags | CharacterState` (45 bytes):
position at 1 mm, rotation as four signed 16-bit components, velocity and ground
velocity at 1/64 m/s, ground normal at 1/16384, plus the packed ground flags. Bit 0 of
`flags` is the forced-reset marker; all other bits must be zero. Acks go out at 30 Hz
against a 60 Hz tick and may repeat the previous sequence; clients treat a repeated or
older sequence as a duplicate, not a correction.

### 9.4 Presentation smoothing

A correction sets `visual_offset = old_present - authoritative_position` (and the yaw
equivalent). `update_presentation` reduces it exponentially with a 100 ms window,
reaching 1% after 100 ms and snapping to zero below 1 mm or 0.05 degrees. Corrections of
2 m or more are teleports and are presented without smoothing. `present_position()` and
`present_yaw_deg()` are the render-side values; simulation and reconciliation always use
the unsmoothed state.

### 9.5 Time and interpolation

`NetClockEstimator` samples `server_time_us` and receive time with the connection's
smoothed RTT. The offset is taken from the lowest-RTT sample in a 5 s window, so a
delayed packet cannot drag the clock backwards; expired samples let the estimate track
drift. `NetInterpolator` buffers eight authoritative states and samples at
`server_time - (2 * snapshot_interval + jitter_margin)` (100 ms default), lerping
position/velocity and slerping rotation. Outside the buffer it clamps to the newest
state rather than extrapolating.

### 9.6 Step hooks

`SimulationLoop` now exposes `StepHooks{before_characters, after_characters}`. The server
drains commands in `before_characters`; both authority and prediction capture
`CharacterState` in `after_characters`. Hooks are empty by default and skipped when
unset, so non-networked runs are unchanged. This is the only scene change in N1.

### 9.7 N1 test matrix

| Test | Coverage |
|---|---|
| `net_move_command_quantizes_and_rejects_non_finite` | diagonal rounding, NaN/Inf, dyad, zero sequence |
| `net_move_command_round_trips_and_rejects_trailing_bytes` | 13-byte layout, truncation, trailing data |
| `net_move_bundle_validates_bounds_and_order` | count bounds, decreasing sequence, empty payload |
| `net_move_ack_round_trips_whole_character_state` | 1 mm position, rotation dot, velocity, ground flags |
| `net_move_validation_gates_jump_and_magnitude` | grounded jump edge, diagonal ceiling, bad `dt_ticks` |
| `net_prediction_client_trims_without_snapping_within_threshold` | 5 mm noise keeps prediction, duplicate ack |
| `net_prediction_client_snaps_and_replays_pending_moves` | 0.5 m correction, replay, 100 ms decay |
| `net_prediction_client_rejects_unknown_ack_and_caps_pending` | pending cap, dropped moves, unknown seq |
| `net_prediction_client_applies_forced_reset_once` | teleport reset, replay, duplicate reset suppression |
| `net_prediction_server_validates_dedups_and_advances` | redundancy, malformed bundle, unknown player |
| `net_prediction_server_rejects_bad_dt_and_rate_limited_bursts` | token bucket, bad `dt_ticks` |
| `net_prediction_server_clears_airborne_jump_and_converges_ack_state` | jump gating, ack encoding |
| `net_prediction_server_reset_flag_repeats_until_next_command` | forced reset repetition and clearing |
| `net_clock_estimator_tracks_midpoint_and_ignores_outliers` | low-RTT selection, window expiry |
| `net_interpolator_brackets_lerps_and_clamps` | bracketing, clamping, ring overwrite |
| `net_simulation_step_hooks_run_around_character_update` | hook order at 60 Hz |
| `net_convergence_two_clients_100ms_rtt_2pct_loss_60s` | gate: 2 clients, 60 s, 100 ms RTT, 2% loss |
| `net_convergence_deterministic_replay` | identical transcript for a seeded replay |

The gate scenario runs two Jolt characters per client (local + authority) on identical
static floors. The server teleports each character 0.5 m once its input queue is flowing;
the client must return inside 2 cm within 150 ms and present the correction over 100 ms.
Every other ack in the 60 s run must stay inside 2 cm, with exactly one correction per
client. Measured numbers are recorded in The feature report rather than hard-coded here.
