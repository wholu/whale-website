---
title: "Interest, Priority, Dormancy, and Bandwidth (N2)"
---
# Interest, Priority, Dormancy, and Bandwidth (N2)

Status: implemented on top of the N0 networking module (`engine/net`, `whale_net`).
Scope: per-client relevancy, deterministic priority ordering, three-state dormancy
with reliable wake and post-wake full deltas, and a 24 KB/s per-client byte budget.
Prediction/reconciliation (N1) and lag compensation (N3) are not part of This feature.

## 1. Module layout

| File | Responsibility |
|---|---|
| `engine/net/include/whale/net/NetInterest.h` | `InterestSettings`, `InterestEntity`, `InterestGrid` (XZ CSR counting sort), brute-force reference, `interest_relevant()` |
| `engine/net/include/whale/net/NetPriority.h` | fixed-point `PriorityWeights` / `PriorityInput` / `prioritize()` |
| `engine/net/include/whale/net/NetDormancy.h` | `DormancyState`, `DormancyTracker`, reliable wake batches |
| `engine/net/include/whale/net/NetBandwidth.h` | `BandwidthSettings`, per-client `BandwidthBudget` |
| `engine/net/src/replication/NetReplication.cpp` | integration in `ReplicationServer::build_snapshot()` |

`NetTypes.h` adds `NetMessageType::Wake = 23`. The wake batch is
`type(u8) + count(u16) + varint id deltas`, sent on the reliable lane.

## 2. Interest and relevancy

One XZ grid is rebuilt per simulation tick by counting sort (count, prefix sum,
scatter), matching the Lumina `FNetGrid` CSR layout and UE's replication graph
approach. Each client view applies:

1. **Distance** — entities inside `radius`; an already-known entity keeps a
   larger `leave_radius` to stop boundary flapping.
2. **Ownership** — the client's own character is always relevant regardless of
   distance.
3. **Always-relevant** — flagged entities bypass distance and the cone.
4. **Hidden** — excluded from every client and never decoded.
5. **Team** — caller-provided `set_client_team` / `set_entity_team` with
   `TeamRelevance::All | SameTeam | DifferentTeam`; neutral team `0`, owned,
   and always-relevant entities pass.
6. **View cone** — optional (`view_cone_cos >= -1` disables it) for coarse
   visibility; entities inside `view_cone_near_radius` bypass it.
7. **Dormancy** — `GoingDormant` still emits the final delta, `Dormant` emits
   nothing.

Line-of-sight traces and PVS are intentionally deferred; the hidden flag and the
view cone are the N2 visibility surface. `InterestGrid` is checked against
`interest_query_bruteforce()` on seeded random worlds.

## 3. Priority

`Priority = base + w_distance·1000/max(distance_cm,1) + w_age·age_ticks +
w_gameplay·gameplay + bonuses`. All terms are integers; tie-break is packed
NetId ascending. This is deliberately fixed point because float last-bit
differences would make seeded replays diverge. Age is capped at 600 ticks
(20 s at 30 Hz), so a budget-starved entity climbs the order and is eventually
sent without letting an idle prop outrank an owned character forever.

Equal-score runs also rotate through a per-client round-robin cursor
(`ReplicationScheduleSettings::round_robin`, one position per snapshot by
default). This changes only which tied record gets the first claim on a tight
budget; the encoded chunk is still sorted by `NetId`. `last_sent_ids()` exposes
the selection trace for deterministic tests.

## 4. Dormancy

States: `Awake → GoingDormant → Dormant → Awake`.

- Gameplay or physics sleep calls `set_dormant(id, true, tick)`; one final delta
  may still go out during `GoingDormant`, then `begin_tick()` settles the entity
  to `Dormant`.
- A dormant entity stays known but produces zero entity records.
- Wake is reliable: `build_wake_messages()` returns the same batch until
  `acknowledge_wake()`, and the existing reliable lane retransmits it.
- After the wake is acked, the next snapshot carries a full delta (all four
  field masks), retried until the carrying snapshot is acked. A lost snapshot
  therefore cannot consume the one full delta.

## 5. Bandwidth

`BandwidthSettings{bytes_per_second = 24*1024, snapshot_hz = 30}` gives 819 wire
bytes per snapshot. The budget counts the 30-byte packet header plus the
19-byte snapshot header and encoded records. Records are chosen in priority
order, never split, and deferred whole when they do not fit. Unlike a token
bucket that starts full, a fixed per-tick budget also bounds every one-second
window. Default is `bytes_per_second = 0` (unlimited) so N0 callers and tests are
unchanged; a session opts in explicitly.

## 6. Baseline correctness

N0 stored the full current entity set as the ring baseline after every build.
With interest culling, dormancy, and budget deferral that would silently advance
state the client was never sent. `store_baseline()` now copies the previous
acked baseline and applies only records actually encoded, so an unsent record is
still diffed against the last state the client knows.

## 7. Tests

Unit (`tests/unit/net`):

- `test_net_interest` — grid equals brute force on 600 entities × 24 views; view
  cone and near radius; leave-radius hysteresis; out-of-world clamping.
- `test_net_priority` — score ordering, NetId tie-break, insertion-order
  independence, age lift, gameplay weight.
- `test_net_dormancy` — three-state transitions, reliable wake retry, batch
  round-trip and trailing-byte rejection, zero entity bytes while dormant,
  post-wake full delta retried until ack, hidden never decoded, distance culling
  and owned bypass.
- `test_net_bandwidth` — exact 24 KB/s → 819 B/tick, over-budget refusal,
  per-client isolation, unlimited mode.

Integration (`tests/integration/net/test_net_interest_8p.cpp`): eight loopback
clients (40 ms latency, 5 ms jitter), 200 entities (8 owned characters, 24
dormant props, 24 hidden props, 120 moving world props, 24 out-of-range props),
10 s at 30 snapshots/s. Asserts:

- every client's snapshot bytes in each second ≤ 24576;
- each client knows its own character; hidden props never decode;
- far props are never known;
- a dormant prop is frozen on clients across an authority update, then woken; the
  full delta is scheduled within three snapshots on every client, and delivery
  (plus the client's state change) is observed by tick 130.

## 8. Sources read

| Source | Fact used |
|---|---|
| `resources/UnrealEngine/.../Engine/Private/NetDriver.cpp:5422-5449` | `IsActorDormant` / `ShouldActorGoDormant` use a per-connection dormant set and a hysteresis state. |
| `resources/UnrealEngine/.../Engine/Private/NetDriver.cpp:5451-5595` | Prioritize pass filters relevancy, skips dormant actors, builds `FActorPriority`, sorts descending. |
| `resources/UnrealEngine/.../Engine/Private/NetDriver.cpp:5075-5111` | Priority combines `GetNetPriority`, time since last update, distance, and view direction; destructor entries are prioritized too. |
| `resources/UnrealEngine/.../Engine/Private/NetDriver.cpp:1102-1144` | `TickFlush` only calls `ServerReplicateActors` on the server when clients exist. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/Channel.h:74-81,176-203` | `Dormant`, `bPendingDormancy`, `bIsInDormancyHysteresis`, `ReadyForDormancy`, `BecomeDormant`. |
| `resources/UnrealEngine/.../Engine/Classes/Engine/NetConnection.h:84` | `RELIABLE_BUFFER = 512`. |
| `resources/.analysis/specs/M18-networking.md:120-144` | Build flow `base = acked_tick or full`, filter known/relevant/non-dormant, sort `(priority desc, net_id asc)`, pack ≤1100 B, never split; 24 KB/s ≈ 800 B/tick; XZ grid with counting sort. |
| `resources/.analysis/specs/M18-networking-tasks.md:56-60` | N2 requires grid vs brute force, deterministic priority, hidden/dormant never decoded, four clients under 24 KB/s, wake within three snapshots, out-of-range culled. |
| `resources/LuminaEngine/.../Net/NetReplicationGraph.h:87-133` | CSR grid layout (`CellStart`, `SortedRecords`), distance LOD tiers, per-client `bNeedsBaseline`, `bForceBaseline`. |
| `resources/LuminaEngine/.../Net/NetReplicationGraph.cpp:187-244` | Counting-sort grid build and `TierForDistanceSq`. |

## 9. Gaps / rebase notes

- Built on the unmerged N0 commit `1c50a55` (`M30`); the N0 files were
  cherry-picked onto `f682db7` as `6536755`. If N0 changes, rebase the N2
  additions in `NetReplication.h/.cpp` (ClientState view/known/last-sent fields,
  `store_baseline`, `build_snapshot`) and keep the four new source files.
- Relevancy is coarse: no raycast/PVS visibility, no per-client known grace
  beyond the leave radius, and no LOD send rate (only budget age).
- Wake ack is exercised in-process in the integration test; the wire format is
  defined but N1's RPC/message plumbing should own the client→server ack packet.
- Bandwidth is measured at snapshot scheduling; transport overhead beyond the
  30-byte N0 header (GNS/TLS) is not included.
- The 8-player run is 10 s with 0% loss. The 10-minute 100 ms/2% soak remains N3.

## 10. Build

```
scripts/build-with-lock.ps1 -Lane n2-interest -Priority normal -Configure -Parallel 2
```
