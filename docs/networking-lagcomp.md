---
title: "N3: Lag compensation, link matrix, and 8-player soak"
---
# N3: Lag compensation, link matrix, and 8-player soak

Status: implementation lane N3, integrated on N0-N2. Built and run through
`whale_tests`; see `docs/networking-replication.md` for the unified snapshot,
prediction, and lag-compensation contract. The rebase note at the bottom is
historical: N1/N2 are now in the same module.

## What landed

| File | Contract |
|---|---|
| `engine/net/include/whale/net/NetLagCompensation.h` | `CapsuleTransform`, `IRewindHistory`, `CapsuleHistory`, `RewindPolicy`, `raycast_capsule`, `HitValidator`, claim validation, metrics |
| `engine/net/src/NetLagCompensation.cpp` | 60-tick (1 s) per-player capsule ring, interpolated rewind sampling, analytic ray/capsule intersection, shooter exclusion, 250 ms clamp |
| `engine/net/include/whale/net/NetSimMatrix.h` | `NetSimProfile` matrix, SplitMix64, `NetSimChannel` (latency/jitter/loss/dup/reorder/bandwidth) |
| `engine/net/include/whale/net/NetSoak.h` | `SoakConfig`, `SoakReport`, per-client/per-second metrics, CSV |
| `engine/net/src/NetSoak.cpp` | deterministic 8-player server + fake clients, 30 Hz snapshots, prediction/replay, props, reconnect, hitscan RPC, RSS sampling |
| `engine/net/include/whale/net/NetMetrics.h` | percentile summary and process RSS |
| `tests/unit/net/*` | rewind, raycast, hit validation, link matrix, 30-minute soak, worst-matrix soak |

`whale_net` links only `whale_core`. N1/N2 can add prediction, replication, and
transport to the same target without dragging Jolt or scene types into this
subset.

## Rewind history

`CapsuleHistory` is a fixed ring per player, one second at 60 Hz by default.
`record()` accepts monotonic ticks and overwrites the same tick (a corrected
frame), rejects stale ticks, and bounds the number of players. `sample()` returns
an interpolated capsule at a server time:

- requested time at or before the oldest sample clamps to the oldest and is
  reported as `clamped`;
- requested time up to one tick (`CapsuleHistory::tick_seconds()`, 1/60 s by default) past
  the newest sample is treated as current and is not `clamped`; anything further ahead clamps
  to the newest and is reported as `clamped`;
- otherwise the two bracketing samples are linearly interpolated (position,
  radius, half-height) and rotation is slerped.

The hit validator **skips** a clamped sample. Rewinding a 300 ms request onto a
20 ms old ring would validate a stale pose, which is worse than a miss; the
request is counted as missing history instead.

`ComputeRewindTime()` implements M18 section 8:

```
target = server_time - rtt/2 - interpolation_delay
target = max(target, server_time - 250 ms)
```

`rtt` is clamped to `max_rtt_seconds` (1 s); negative or non-finite RTT is
rejected before this function. `RewindSample::alpha` and `interpolated` expose
the bracket for replay/debug.

## Hit validation

`HitValidator::validate(history, request, claim)`:

1. rejects non-finite origin/direction, non-positive `max_distance`, negative or
   non-finite RTT;
2. computes the rewind target with the clamp above;
3. sorts player ids and skips the shooter (never a target);
4. raycasts every other player's rewound capsule, picks the nearest hit, ties by
   lower player id for deterministic replays;
5. optionally checks the client claim: same target and the claimed point is
   within `capsule_radius + max_claim_error_meters` of the ray.

Only capsule history is queried. There is no Jolt body, no live character, and
no world rollback. Projectiles are not rewound. Counters cover requests, hits,
misses, rejects, shooter skips, policy/history clamps, interpolated samples,
missing history, claims accepted/rejected, and total/max rewind.

Reject classification is explicit: `ShooterOnly` means there was no
non-shooter candidate at all. A candidate that exists but has no sample inside
the requested window is `NoHistory`, not `ShooterOnly`. This keeps an
out-of-window rewind diagnosable and is covered by
`test_lagcomp_rewind_accepts_inside_window_and_rejects_outside`.

## Link matrix

`NetSimChannel` is one direction of a seeded virtual link. Latency and jitter are
one-way; reorder adds up to 30 ms. Bandwidth is a token bucket with a 1200 B
burst. Packets are copied into a delivery queue and released by `receive(now)`;
there are no sleeps, threads, or wall-clock reads.

| Profile | One-way latency | Jitter | Loss | Dup | Reorder |
|---|---:|---:|---:|---:|---:|
| `lan-5ms-0` | 5 ms | 0 | 0 % | 0 % | 0 % |
| `broadband-60ms-1` | 60 ms | 5 ms | 1 % | 0 % | 0 % |
| `bad-150ms-5` | 150 ms | 15 ms | 5 % | 1 % | 2 % |
| `worst-300ms-10` | 300 ms | 30 ms | 10 % | 2 % | 5 % |
| `soak-100ms-rtt-2` | 50 ms | 5 ms | 2 % | 0 % | 1 % |

`soak-100ms-rtt-2` is the 100 ms RTT / 2 % case used by the N3 gate.

## Soak harness

`run_soak()` runs one deterministic server and `player_count` clients on a
virtual 60 Hz clock:

- clients send quantized move commands, resending the oldest unacked window
  (16 by default) each packet; the server buffers out-of-order sequences and
  applies a contiguous budget of 16 per tick. The window must cover the command
  RTT or the server starves, so the 300 ms/10 % stress run uses a 64-command
  window;
- the server records one capsule per player per tick into `CapsuleHistory`;
- snapshots go out at 30 Hz through the simulated downlink; clients keep eight
  snapshots and interpolate remote players;
- acks carry the authoritative state after `last_seq`; clients drop acked
  commands, replay the rest, and snap only above the 2 cm threshold;
- props spawn/despawn every 3 s and replicate over a reliable-style event stream
  with baseline-on-connect, ack, resend, and dedup;
- one client disconnects at 15 minutes and reconnects after 3 s with a fresh
  snapshot/event baseline;
- every 0.5 s each client fires at an adjacent player's interpolated position;
  the server rewinds by the measured RTT + interpolation delay and validates the
  capsule hit and claim;
- per client per second the report records bytes both ways, RTT, loss,
  corrections, known entities, and RSS, and emits CSV.

`SoakReport::ok` requires: bandwidth at or below 24 KB/s/client (both
directions, the stricter reading), max divergence at or below 2 cm and final
divergence at or below 1 mm, zero orphaned/missing entities, no shooter hits, a
hit-claim acceptance ratio of at least 90 %, max rewind at or below 250 ms, a
clean reconnect, and RSS growth within 32 MiB.

## Results

Measured with a scratch `-O2` driver that links this module and the net test
sources (not the central `whale_tests` build). The integrator's CTest run is the
authority; the figures below are what the same sources produced locally.

| Run | Profile | Duration | Peak B/s/client | RTT p50/p99 | Loss | Max/final divergence | Orphans | Hit accept | Rewind max | RSS growth |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 30 min gate | soak-100ms-rtt-2 | 1800 s | 18,032 | 100.0 / 100.0 ms | 2.01 % | 0 / 0 m | 0 | 24,620/24,620 (100 %) | 161.9 ms | 0.3-0.7 MB |
| worst matrix | worst-300ms-10 | 120 s + 20 s drain | 42,074 | 566.7 / 583.6 ms | 9.89 % | 0 / 0 m | 0 | 608/1,278 (47.6 %) | 250.0 ms | 0.6 MB |

Scratch run: `15 test(s) executed, 0 failure(s)` (7 lag-comp, 6 link-matrix, 2
soak). The 30-minute soak dominates the wall time.

The 30-minute run passes the gate with 8 clients, one clean reconnect at 15
minutes, up to 107,756 commands applied per client, 27.2 KB of capsule history,
14,392 per-second samples, zero corrections, zero orphaned props/players, and
zero shooter hits. Peak bandwidth is 17.6 KiB/s per client (both directions),
below the 24 KB/s cap, and RSS growth stays in the 0.3-0.7 MB range across runs.

The worst-matrix stress run is functional but not a 24 KB/s run: it uses a
64-command resend window (42 KB/s peak) because N1/N2 quantization and interest
are not merged. At 600 ms RTT the 250 ms rewind clamp is deliberately exceeded by
the client's view, so only 47.6 % of claims are accepted; the server never hits
the shooter and still reports zero divergence and zero orphans. The 100 ms gate
is the acceptance run.

## Sources read

| Source | Fact used |
|---|---|
| `resources/.analysis/specs/M18-networking.md` §5, §8, §10 | 30 Hz snapshots; 1 s capsule history at 60 Hz; rewind `rtt/2 + interpolation_delay`; clamp 250 ms; capsules only, never shooter/Jolt; matrix LAN/broadband/bad/worst; 8-client 10-minute soak with 24 KB/s/client, flat RSS, zero asserts; `NetworkTime.h:22–46` rewind/blend |
| `resources/.analysis/specs/M18-networking-tasks.md` N3 | `NetLagCompensation`/`NetSecurity`/soak tasks; `test_net_lagcomp`, `test_net_soak`; 8 clients at 100 ms/2 %; 250 ms clamp; 32-tick baseline ring memory risk |
| `resources/o3de/Gems/Multiplayer/Code/Source/NetworkTime/NetworkTime.h` | `AlterTime(frame, time, blend, connection)`, `SyncEntitiesToRewindState(Aabb)`, host/un-altered frame split, blend factor |
| `resources/o3de/Gems/Multiplayer/Code/Source/NetworkTime/NetworkTime.cpp` | Rewind volume expanded by 50 m, previous/current translation lerp by blend factor, rewound AABB stays in sync with `NotifySyncRewindState` |
| `resources/LuminaEngine/Engine/Plugins/Networking/Source/NetworkingRuntime/Net/NetPrediction.h` | `FNetMoveCommand` quantized fields, pending moves with after-state, server budget, ack state, correction counter |
| `resources/UnrealEngine/Engine/Plugins/Runtime/NetworkPrediction/Source/NetworkPrediction/Public/NetworkPredictionBuffer.h` | Ring buffer returns the newest element with `Frame <= requested`, i.e. rewind sampling semantics; frame-keyed overwrite |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Net/NetEmulationHelper.cpp` | `PktLoss/PktLag/PktLagVariance/PktDup/PktJitter/PktOrder` knobs, clamped percentages, profile reset — shapes the matrix |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/GameFramework/CharacterMovementComponent.h` | Pending-move list, `ServerMove`, `ClientAdjustPosition`, replay of unacked moves, 2 cm-scale correction/smoothing concepts |
| `engine/physics/include/whale/physics/PhysicsTypes.h` | `CharacterState` feet position and `CharacterDesc` capsule half-height/radius define the proxy |
| `engine/scene/include/whale/scene/SimulationLoop.h` | fixed 60 Hz step order; N3 only reads capsules, no scene hook needed |

## Rebase / integration note

N1 and N2 were not present at `f682db7` (no `engine/net`, no `NetTypes.h`, no
prediction or replication). This feature therefore:

- uses `PlayerId`/`NetTick` local aliases in `NetLagCompensation.h`; at rebase,
  move them to the merged `NetTypes.h` and keep call sites unchanged;
- exposes `IRewindHistory` so N1's snapshot/prediction history can replace
  `CapsuleHistory` without changing `HitValidator`;
- keeps `NetSimChannel` independent of the eventual `INetTransport`; N1/N2 can
  adapt it as a test transport or add a `NetSimTransport` wrapper;
- uses a small reference movement/snapshot model inside `NetSoak.cpp` because
  N1/N2 prediction and replication are absent. Replace `predict_and_send`,
  snapshot handling, and the ack path with the merged N1/N2 calls; the soak
  metrics and gate remain the same;
- merges `engine/CMakeLists.txt` (`add_subdirectory(net)`) and
  `tests/CMakeLists.txt` (sources + `whale_net` link) with the N1/N2 versions.

Expected conflicts are limited to those two CMake files and a possible
`NetTypes.h` merge. No `resources/` file is touched.

## Gaps

- No security token buckets / fuzz corpus in This feature (N3's M18 task list also
  contains `NetSecurity`; The feature brief scoped N3 to hit validation, matrix,
  soak, and metrics).
- Hit requests carry the client's RTT in this reference harness. A production
  server must estimate RTT itself from its own ping/ack timestamps and ignore
  client-supplied RTT.
- The soak uses raw float snapshot positions, not the M18 quantizers. The byte
  budget is therefore an upper bound, not a measured post-quantization figure.
  The 30-minute gate still fits under 24 KB/s; the 300 ms/10 % stress run uses a
  larger command window and 42 KB/s peak, so it is a functional matrix check
  rather than a budget check.
- Snapshot interpolation delay is fixed at 100 ms; at 300 ms one-way latency the
  client renders from its newest available snapshot rather than a full buffer.
  The 250 ms rewind clamp still holds, but claim acceptance drops to 47.6 % at
  600 ms RTT. That is the expected trade-off of clamping beyond half-RTT; the
  100 ms gate run accepts every claim.
- No GNS/loopback transport, RPC registry, interest grid, or dormancy. Those are
  N1/N2 and rebase points.
- RSS is process-wide; the soak reserves its containers, but other tests in the
  same binary can perturb the reading. The gate uses peak growth since start.
