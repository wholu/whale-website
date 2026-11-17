---
title: "Server-authoritative replication (N0-N3)"
---
# Server-authoritative replication (N0-N3)

Status: implemented in `engine/net` (`whale_net`), built and tested through
`whale_tests`. This document is the unified contract for the parts that were
previously split across `docs/networking.md`, `docs/networking-n2.md` and
`docs/networking-lagcomp.md`: snapshot ticks, field encoding, interest,
priority, bandwidth, prediction/reconciliation, and lag-compensated hit
validation.

The transport is datagram-oriented and caller-clocked. Every integer tick in
this document is a 60 Hz simulation tick unless a snapshot rate is stated
explicitly. Snapshots are produced at 30 Hz against that 60 Hz simulation.
No client position, rotation, health, or hit point is ever copied into
authoritative state. A client claim is only a hint that is checked against the
server's own history.

## 1. Tick and snapshot model

```
client input -> server command queue -> authority tick -> snapshot build -> wire
                                     \-> capsule history (lag comp)
client receive -> chunk assembly -> apply -> ack -> server baseline ring
client prediction -> pending ring -> ack compare -> replay or trim
```

Per server tick (`ReplicationServer::begin_tick`):

1. Dormancy settles (`Awake -> GoingDormant -> Dormant`).
2. The shared XZ interest grid is rebuilt by counting sort.
3. Game code updates entities; changed entities are dirty.

Per snapshot interval (`ReplicationServer::build_snapshot`):

1. Merge the global dirty set into the client's dirty set.
2. Select the baseline: the full quantized state at the client's **last
   acknowledged** tick. If the ring has no such tick, the baseline is empty and
   every relevant entity is a spawn.
3. Filter by hidden, dormancy, ownership, team, then distance/leave-radius and
   the optional view cone.
4. Build candidates: spawn if absent from the baseline, update only when a
   quantized field changed, despawn for baseline ids that no longer exist.
5. Score and order candidates. Despawns claim budget first so a client never
   keeps a ghost; ordinary records follow priority and round-robin.
6. Pack records into at most one payload per chunk, never splitting a record.
   The per-client byte budget is checked while selecting, not after encoding.
7. Store the new baseline by copying the previous acknowledged baseline and
   applying **only records actually selected**. Deferred records therefore stay
   dirty and are re-diffed next tick.

An empty snapshot is still sent each interval. It carries the 19-byte snapshot
header and lets the client's ack advance so a quiet session can recover from a
loss burst.

### Baseline ring

Each client owns a 32-entry ring of quantized full states. An ack selects the
state stored at that tick. Ticks older than the ring degrade to a full baseline
(spawn records). This is the bounded loss-recovery history: a client never has
to receive every intermediate snapshot, only one complete snapshot that is
diffed against the last state it acknowledged.

On `acknowledge(client, tick)` the baseline is only accepted if the ring still
contains that tick. The client's dirty set is then recomputed against that
baseline, which is what makes a lost snapshot self-heal.

## 2. Snapshot wire format

Every record begins after the 19-byte snapshot header:

```
Snapshot {
  u8  type = 20
  u32 tick
  u32 baseline_tick            // 0xFFFFFFFF = no baseline
  u32 schema_hash
  u16 chunk_index
  u16 chunk_count
  u16 record_count
  record...
}

record {
  u8  kind                     // 0 spawn, 1 update, 2 despawn
  varint(net_id - previous_id) // previous_id starts at 0 per chunk
  spawn:  u32 archetype, u32 owner, all fields with the full mask
  update: u8 mask, changed fields in ascending bit order
  despawn: (no payload)
}
```

Records are delta-encoded by packed `NetId`, so the wire order is ascending
`NetId` even though selection is priority-ordered. A chunk is accepted only
when `chunk_count` chunks for the tick have arrived. A truncated or trailing
record, an unknown mask bit, a bad schema hash, and a non-increasing tick are
rejected and counted.

## 3. Field encoding and quantization

| Bit | Field | Wire representation | Quantum / range | Notes |
|---:|---|---|---|---|
| 0 | `position` | 3 x `i32` | 1/1024 m, clamped to +/-2,000,000 m | world position |
| 1 | `rotation` | 4 x `i16` | 1/32767 of a normalized quaternion component | re-normalized on decode |
| 2 | `scale` | 3 x `i32` | 1/1024, clamped like position | uniform defaults to 1024 |
| 3 | `user_state` | `u32` | caller-defined | gameplay bits / animation word |
| 4 | `velocity` | 3 x `i16` | 1/256 m/s, +/-127.996 m/s | linear velocity |
| 5 | `health` | `u16` | 0..65535 maps to 0..1 | clamped and rounded on encode |
| 6 | `state` | `u8` | caller-defined | gameplay/ability state machine |

Deltas compare the **quantized** values. Last-bit float drift therefore cannot
create an endless correction loop. A spawn carries all seven fields; an update
carries only the bits whose quantized value differs from the baseline. The full
spawn payload is 53 bytes of fields plus archetype, owner, kind, and the id
varint. An update is 1 mask byte plus 12/8/12/4/6/2/1 bytes for the selected
bits.

`NetEntityState` is the game-facing value; `detail::QuantizedEntity` is the
wire value. `state_from_quantized` reconstructs a normalized rotation and
converts health back to `[0, 1]`; the server always uses the quantized form for
dirty and delta decisions.

## 4. Interest, team, priority, round-robin, and budget

### Interest

The interest grid is a uniform XZ CSR grid rebuilt once per simulation tick by
counting sort (count, prefix sum, scatter). A client view applies, in order:

1. hidden entities excluded;
2. dormant entities excluded (a `GoingDormant` entity may still emit its final
   delta);
3. the client's owned entity always relevant;
4. always-relevant entities bypass distance and cone;
5. caller-provided team filter;
6. distance test with `leave_radius` hysteresis for already-known entities;
7. optional view cone, with a near radius that bypasses it.

Teams are caller data, not inferred: `set_client_team`, `set_entity_team`, and
`set_team_relevance(All | SameTeam | DifferentTeam)`. Team `0` is neutral and
always passes. Owned and always-relevant entities bypass the team filter. The
default `All` mode preserves the pre-team behaviour.

### Priority

All terms are integers so a seeded replay is identical across compilers:

```
score = base
      + w_distance * 1000 / max(distance_cm, 1)
      + w_age * age_ticks
      + w_gameplay * gameplay
      + always_relevant_bonus
      + owned_bonus
```

Ties are broken by packed `NetId` ascending. Age is capped by the selection
window (a starved entity climbs until it is sent). Inside a tie run of equal
score, the optional round-robin cursor rotates the head by
`round_robin_step` positions per snapshot. Selection order changes which tied
record gets the first claim on a tight budget; the wire order is still sorted by
`NetId`. This is deterministic because the cursor is per client and advances
only on snapshot builds.

### Bandwidth

`BandwidthSettings` converts a byte rate to a **fixed** per-snapshot budget
(`bytes_per_second / snapshot_hz`; 24 KiB/s at 30 Hz is 819 B). The budget
includes the 30-byte packet header and the 19-byte snapshot header. Records are
selected in priority/round-robin order, never split, and deferred whole when
they do not fit. A fixed budget bounds every one-second window, unlike a token
bucket that starts full.

Drop order is deterministic: despawns first, then the priority order with the
round-robin rotation, then `NetId` ascending. Because the baseline advances
only for selected records, the next snapshot still contains the deferred
change. `last_sent_ids()` exposes the selection trace for tests.

## 5. Prediction and reconciliation

`PredictionClient` records quantized `MoveCommand` inputs in a bounded pending
ring (`pending_limit`, default 64). Each command is applied immediately to the
local `IPredictedMotor` and stored with the resulting `CharacterState`.
`commands_for_redundancy()` sends the **oldest** unacknowledged commands, in
sequence order, capped at `redundancy` (default 16). Sending the oldest window
is required: after a long loss burst the pending ring can exceed the redundancy
cap, and retransmitting only the newest commands would leave a permanent
sequence hole on the authority.

On `MoveAck`:

- position error <= 2 cm and angle error <= 0.5 degrees: trim through the acked
  sequence and keep the prediction (no correction from quantization noise);
- otherwise: restore the authority's whole `CharacterState`, replay every still
  pending command in sequence order, then trim;
- a `reset` ack (teleport/respawn/admin correction) applies even when the
  sequence has not moved, and repeated resets for the same sequence are
  duplicates.

The pending ring is the replay bound. A full correction stores the presentation
offset and decays it over 100 ms; corrections of 2 m or more are presented as a
teleport. Simulation and reconciliation always use the unsmoothed state.

The server `PredictionServer` deduplicates by sequence, applies static checks on
arrival, checks the jump edge against the current ground state during
simulation, and acknowledges the complete authoritative state at 30 Hz. A
contiguous sequence bundle that extends the authority's window is treated as
recovery even when older commands remain queued; the receive token bucket does
not permanently drain on a rejection, and the queue/step budgets still bound
buffering and catch-up.

## 6. Lag compensation

`CapsuleHistory` keeps one second of capsule transforms per player at 60 Hz
(`CapsuleTransform{feet, rotation, radius, half_height, alive}`). A sample is
interpolated between the two bracketing ticks. Ticks older than the newest
sample are rejected (tick wrap is not handled).

`HitValidator::validate` computes:

```
target_time = server_time - min(rtt, max_rtt)/2 - interpolation_delay
target_time = max(target_time, server_time - max_rewind_seconds)   // 250 ms
```

Rules:

- non-finite origin/direction, non-positive range, or negative/non-finite RTT
  is `InvalidRay`;
- no other players is `NoTargets`;
- a requested time outside the retained ring is **skipped**, not clamped onto a
  stale pose; if no non-shooter target has history the reject reason is
  `NoHistory` (or `ShooterOnly` only when there was no non-shooter candidate);
- the shooter is never a target;
- the nearest rewound capsule hit wins; ties use lower player id;
- an optional `HitClaim` is accepted only when its target matches and its point
  lies within `radius + max_claim_error_meters` of the rewound ray;
- the server never reads the live character or a Jolt body, and never accepts a
  client position. The 250 ms policy clamp is an authority decision.

## 7. Determinism rules

- Transport creation order, seeds, and config seed determine the schedule.
- Loopback per-packet draws are consumed in a fixed order: loss, jitter,
  duplicate, reorder, duplicate jitter.
- Delivery is ordered by `(delivery_time, insertion_order)`; ties are stable.
- Replication iterates `std::map` by packed `NetId`; selection is sorted by
  fixed-point score then NetId, with an explicit per-client rotation.
- Quantized values, not floats, drive deltas and test comparisons.
- Snapshot payloads are hashed for the replay tests.

Cross-compiler or cross-ISA lockstep is not promised.

## 8. Tests and evidence

Commands:

```
build/windows-x64/bin/whale_tests.exe --filter net
build/windows-x64/bin/whale_tests.exe --filter replication
build/windows-x64/bin/whale_tests.exe --filter prediction
```

Coverage added or exercised by this lane:

| Test | What it proves |
|---|---|
| `net_replication_delta_encodes_velocity_health_and_state` | all seven field bits round-trip; a velocity-only update is <= 32 wire bytes |
| `net_replication_delta_against_acked_baseline_self_heals` | two consecutive lost snapshots leave no hole |
| `net_interest_filters_by_caller_provided_team` | `SameTeam`/`DifferentTeam`/`All`; neutral and owned bypass |
| `net_bandwidth_priority_round_robin_and_drop_order_are_deterministic` | exact 200 B/tick -> two 59 B records; rotating tied head; byte-identical replay |
| `net_convergence_two_clients_0pct_loss` | 2 clients, 100 ms RTT, 0 % loss, 8 s |
| `net_convergence_two_clients_100ms_rtt_2pct_loss_60s` | 60 s gate, exactly one correction per client |
| `net_prediction_convergence_under_10pct_loss_and_reorder` | 10 % loss + 3 % reorder, 20 s, converges in <= 84 ms |
| `test_lagcomp_rewind_accepts_inside_window_and_rejects_outside` | accept at 0.75 s; policy-clamped claim misses; stale ring is `NoHistory` |
| `test_net_soak_four_players_short` | 4 players, 60 s, 24 KB/s gate |
| `test_net_soak_30_minutes_100ms_2pct` | 8 players, 30 min, 2 % loss, reconnect, 24 KB/s gate |
| `net_interest_eight_players_respect_bandwidth_cap` | 8 clients, 10 s, interest/dormancy/wake/budget |

Measured on this lane (`whale_tests`, Debug, Windows x64, clang):

| Run | Result |
|---|---|
| convergence 0 % / 8 s | corrections=2, worst pre=0.0007 m, worst post=0.0016 m, max convergence=83,335 us |
| convergence 2 % / 60 s | corrections=2, worst pre=0.0007 m, worst post=0.0016 m, max convergence=83,335 us |
| prediction 10 % + 3 % reorder / 20 s | corrections=2, worst pre=0.0007 m, worst post=0.0015 m, max convergence=83,335 us |
| 4-player soak / 60 s | peak 14,072 B/s/client, loss 2.0 %, max/final divergence 0/0 m, hit accept 100 %, max rewind 158.7 ms |
| 8-player interest / 10 s | every client under 24,576 B/s per second, owned/hidden/far/dormant assertions pass |

The 30-minute 8-player gate is the slowest test; its figures are emitted by the
test itself rather than hard-coded here.

## 9. Sources read

Two-room split: the behavior spec in this file was written from the public
contracts and permissively licensed engines below. UE files were read only for
public behaviour (tick/priority/relevancy shapes); no code, layouts, comments,
or names were copied. The implementation uses the existing `whale_net` model.

| Source | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/NetDriver.h:695-695` | spatial filters are optional; always-relevant mode exists for small worlds |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/NetDriver.h:708-724` | priority-sortable actor list carries an integer priority |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/NetDriver.h:874-929` | server net tick rate and per-connection relevant timeout are configurable |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/NetDriver.cpp:5075-5111` | priority combines update age, distance, and view direction; destruction entries are prioritized |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/NetDriver.cpp:5422-5449` | dormancy is a per-connection state with hysteresis |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/NetDriver.cpp:5451-5595` | prioritize pass filters relevancy, skips dormant actors, sorts descending |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/NetDriver.cpp:5610-5750` | prioritized actors are processed until the connection budget is exhausted |
| `resources/UnrealEngine/Engine/Plugins/Runtime/ReplicationGraph/Source/Public/ReplicationGraph.h:579-667` | 2D spatial grid, cell size/origin, grid bounds, per-connection cull distance |
| `resources/UnrealEngine/Engine/Plugins/Runtime/ReplicationGraph/Source/Private/ReplicationGraph.cpp:1444-1476` | gather/prioritize phase separates distance cull from ordering |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/GameFramework/PlayerController.h:452-456` | replicated player controller identity is separate from variable replication |
| `resources/godot/modules/multiplayer/scene_replication_interface.cpp:143-152` | per-peer sync tick, visibility update, sync and delta send |
| `resources/godot/modules/multiplayer/multiplayer_synchronizer.cpp:124-145` | sync interval gate and monotonic inbound network-time check |
| `resources/godot/modules/multiplayer/scene_multiplayer.cpp:67-96` | poll drains packets before replication processing |
| `resources/o3de/Gems/Multiplayer/Code/Include/Multiplayer/MultiplayerTypes.h:65-93` | stable network entity ids and Authority/Autonomous/Client/Server roles |
| `resources/o3de/Gems/Multiplayer/Code/Include/Multiplayer/Components/LocalPredictionPlayerInputComponent.h:31-98` | input history, predictive state history, and correction messages |
| `resources/o3de/Gems/Multiplayer/Code/Source/NetworkTime/NetworkTime.h:30-41` | explicit rewind state, blend factor, and rewind volume contract |
| `resources/.analysis/specs/M18-networking.md:45-45,112-126` | 60 Hz simulation with 30 Hz snapshots; baseline/ack, priority sort, 1100-byte chunks, never split |
| `resources/.analysis/specs/M18-networking.md:142-142,164-164` | one XZ grid per map rebuilt by counting sort; bounded little-endian wire encoding |
| `resources/.analysis/specs/M18-networking.md:180-180,199-200` | command budget and whole-state snapshot/replay; lag compensation rewinds query geometry, not the world |
| `resources/.analysis/specs/M18-networking.md:209-217` | interpolation delay and 1 s per-player capsule history for hitscan rewind |
| `resources/.analysis/specs/M18-networking.md:224-228,236-241` | token buckets, interest as anti-wallhack, unit/soak/replay acceptance |
| `resources/.analysis/specs/M18-networking-tasks.md:56-66` | N2/N3 acceptance: grid vs brute force, deterministic priority, lost snapshot recovery, rewind accept/reject, 8-client soak |
| `resources/LuminaEngine/Engine/Plugins/Networking/Source/NetworkingRuntime/Net/NetReplicationGraph.h:87-133` | CSR grid layout, distance tiers, per-client baseline flags |
| `resources/LuminaEngine/Engine/Plugins/Networking/Source/NetworkingRuntime/Net/NetReplicationGraph.cpp:187-244` | counting-sort grid build and distance tiering |
| `docs/design/clean-room-policy.md:13-24` | never copy code/layouts/comments; use behavior specs and permissive sources |
| `docs/design/naming.md:9-20` | forbidden feature names and citation-only exception |

### Per-record rollback on snapshot apply (provenance)

`ReplicationClient` used to copy the whole `entities_` map before applying a
multi-chunk snapshot so a failed chunk could be rolled back. It now records the
previous value of only the records it touches and replays that log in reverse on
failure, restoring `unknown_entities_` as well. The observable contract is
unchanged: a rejected snapshot applies none of its records.

- Read: `docs/known-gaps.md:313-315`, which states the cost and suggests a
  per-record staging buffer. That is the behavior spec for this change.
- Referenced but **not read** for implementation: this checkout's `resources/`
  contains only `resources/UnrealEngine`; the permissively licensed trees cited
  above are absent. A filename search under the UE replication sources found no
  matching rollback material, so no UE file was opened and there is no excerpt
  to quote. The undo-log algorithm is generic (reverse replay of prior values),
  not derived from a licensed source.
- Implemented: `EntityUndo` / `record_undo()` / `revert_snapshot()` in
  `NetReplication.h` and `NetReplication.cpp`; a rollback gate in
  `tests/unit/net/test_net_replication.cpp`.
- Measured with 5000 resident entities and a one-record delta (20 rounds):

  | Build | Allocations (copy → undo) | Backup cost (copy → apply) | Ratio |
  |---|---|---|---|
  | Debug (`-O0`, debug STL) | 5002 → 7 | 3.048 ms → 0.075 ms | ~41x |
  | Release (`-O3 -DNDEBUG`) | 5001 → 4 | 0.709 ms → 0.007 ms | ~106x |

  The full-map figure is reproduced in the harness by copying a
  `std::map<NetId, ReplicatedEntity>` of the same size; the apply figure is the
  whole new apply path (decode + undo log + map update), so it is an upper bound
  on the new cost. These are harness numbers for the backup mechanism, not an
  end-to-end game benchmark.

### Multi-sample line of sight (provenance)

The interest grid's occlusion probe used one height, which reports a low
ceiling or overhang as a wall. v2 adds `line_of_sight_samples`: heights
`h/N .. h` are tried in order and the first clear ray makes the entity visible;
each sample is charged to the existing trace budget so a crowded tick still
degrades to the cheap test. The default of 1 is byte-for-byte v1 behaviour.

- Read: `docs/known-gaps.md:297-301` (single-height, entry-only trace).
- Referenced but **not copied**: `resources/UnrealEngine` contains
  `Engine/Source/Runtime/Engine/Private/ActorReplication.cpp` with
  `AActor::IsNetRelevantFor`, but a search of the replication sources found no
  reusable ray-sample behaviour. No UE file was opened for the algorithm, no
  excerpt is quoted, and no UE name entered the code. The sampling rule is a
  generic "any-sample-clear" visibility test.
- Implemented: `InterestSettings::line_of_sight_samples` and the loop in
  `NetInterest.cpp`; two gates in `test_net_interest_visibility.cpp`.

### v2 per-client interest scale (provenance)

No new `resources/` file was read: a per-client relevance multiplier is a generic
LOD control, not licensed behavior. The scale lives in `ClientState`, is clamped
to [0.1, 4], and multiplies both the grid query radius and the single-entity
gate. `net_replication_per_client_interest_scale` verifies two clients with
different scales receive different entity sets from the same world (13/13
replication tests pass, release).

### v2 per-client PVS (provenance)

No new `resources/` file was read: the predicate is a generic visibility seam,
not a licensed PVS algorithm. `set_client_pvs()` stores a caller-supplied
`NetId -> bool` per client and filters candidates in both the viewpoint and
no-viewpoint paths of `gather_relevant()` plus `entity_relevant()`. The project
still does not *compute* visibility; a scene owner must supply it.
`net_replication_per_client_pvs` verifies one client sees only its allowed entity
and that clearing the predicate restores the unfiltered set (14/14 replication
tests pass, release).

## 10. Risks and limits

- The 32-tick baseline ring is memory-bounded but a client acking later than 32
  snapshots forces a full baseline. At 30 Hz that is about one second.
- Interest is coarse (distance, hysteresis, optional cone, team). There is no
  raycast/PVS visibility or per-client LOD send rate.
- Quantization ranges are fixed: +/-2,000,000 m position/scale and +/-127.996
  m/s velocity. A game that needs larger values must add a scale/exponent field
  or a scene-level origin rebase.
- Health is a normalized `u16`; it is not an absolute hit-point count. The game
  maps its own `max_health` to `[0, 1]` before setting `NetEntityState::health`.
- The prediction path is one owned character per player. Scene/ECS binding and
  routing spawn/despawn through a command buffer remains integration work.
- Lag compensation rewrites capsules only, not projectiles, ragdolls, or world
  geometry. A production server must estimate RTT from its own timestamps; the
  tests pass it explicitly.
- Snapshot chunks are best-effort on the unreliable lane. A lost chunk discards
  that tick and the next complete snapshot repairs it from the acked baseline.
- Bandwidth is measured before transport encryption/GNS overhead.
