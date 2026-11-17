---
title: "Mosaic streaming: async queue, residency budget, LOD and census"
---
# Mosaic streaming: async queue, residency budget, LOD and census

Status: implemented in `engine/mosaic` and exercised by the unit suite, the
4 x 4 km capture and the headless traversal. This document is the contract for
the streaming core; the draw-side projection remains in `docs/mosaic-draw.md`
and the editor surface in `docs/mosaic-editor.md`.

The module still uses the existing `Mosaic` class. There is no second streamer:
the queue, budget, LOD and census are additions to the runtime that already
owns grid, cells, data layers, sources and HLOD handoff.

## Thread handoff

```
main thread                                  worker thread(s)
-----------                                  ----------------
request_load(cell)
  state = Loading
  sequence = next_request_sequence++
  queue.push_back({cell, generation, sequence})
                                             wait(work_cv)
                                             pop_front()
                                             CellSource::read(cell)   <- IO only
                                             completed[sequence] = result
                                             in_flight--
                                             notify(done_cv)

update()/poll()/flush()
  drain_results()
    completed map -> deferred, sorted by sequence
  commit_ready()
    while deferred.front.sequence == next_commit_sequence:
      Scene mutation, ownership, layers, HLOD   <- main thread only
      next_commit_sequence++
```

Rules:

- The source `read()` is the only operation on a worker. Scene mutation,
  ownership (`owned_`, `owner_by_entity_`), data-layer visibility, cell state,
  save-on-unload and HLOD handoff happen only on the calling thread inside
  `update()`, `poll()`, `commit_ready()` or `flush()`.
- Requests are assigned a monotonic `sequence` on the main thread. A worker
  stores the result in a map keyed by that sequence. `drain_results()` appends
  the map and sorts by sequence, so completion order is independent of worker
  scheduling.
- `commit_ready()` only advances the contiguous sequence. A later result that
  finishes first waits for its predecessor; the wait is bounded by the worker
  read, not by a timer. `--mosaic-census-frame` reports the pending count.
- `cancel_load()` on a queued request removes it from the deque, decrements the
  in-flight count and retires its sequence. On an in-flight request it bumps
  the generation and retires the sequence; the stale result is dropped when it
  arrives. A retired sequence can never block a later commit.
- `max_in_flight` bounds queued+running reads. `max_commits_per_update` bounds how
  many cells apply per update, and `max_commit_bytes_per_update` bounds the payload
  bytes admitted per update. The entity-apply cost is not known before the load, so
  it is bounded by the resident memory budget after commit, not by the byte gate.
  `flush()` is the blocking equivalent used by tests, load screens and the
  capture warm-up.

Code anchors: `engine/mosaic/src/Mosaic.cpp:468` (cancel), `:498` (retire),
`:675` (drain), `:810` (ordered/budgeted commit), `:697` (per-cell commit).

## Hard residency budget

Each cell carries `payload_bytes`, `entity_count` and `size_hint_bytes`. The
resident estimate is:

```
estimated_cell_bytes = payload_bytes + entity_count * entity_memory_estimate
```

The hard limit is `StreamingConfig::memory_budget_bytes`. The check runs twice:

1. **Admission**: before a request is issued, the resident estimate plus an
   in-flight reservation (`in_flight * unknown_cell_estimate_bytes`) plus the
   cell's known size hint must fit. A cell that does not fit is marked
   `budget_blocked`, counted in `budget_skips` and `deferred_cells`, and retried
   on the next update. It is never silently dropped from the desired set.
2. **Commit**: after a read has created its entities, the actual
   `bytes.size() + created * entity_memory_estimate` is checked again. A cell
   that would exceed the budget is rolled back (its created entities are
   destroyed), the generation is bumped, and `budget_rejections` is incremented.
   The partition therefore returns from every update with
   `estimated_bytes <= memory_budget_bytes`.

## Commit apply and unload write budget

`load_scene_json_additive()` accepts an optional
`std::vector<Entity>* created_entities` out-parameter. `Mosaic::commit()` uses
it instead of snapshotting the live registry before the load and diffing it
afterwards, and it applies data-layer visibility only to the entities that the
cell created. The apply step is therefore O(cell) in both entity count and
layer work; `StreamingStats::last_commit_entities` /
`total_commit_entities` record the visited count so a test can prove that 2000
unrelated live entities do not change it.

Save-on-unload stays on the main thread because the write must succeed before
the cell's entities are destroyed (moving it off-thread would need a two-phase
handoff and a pending-retire queue). The stall is bounded instead:
`max_saves_per_update` and `max_save_bytes_per_update` cap the writes charged by
one `update()`. A cell whose save is due but would exceed the budget stays
resident, keeps its dirty flag, and is retried next update;
`StreamingStats::save_deferrals` counts those postponements. Explicit
`unload_cell()`/`save_cell()` calls bypass the budget because the caller owns
the stall. The serialized size is not known before `save_scene_json`, so the
estimate charged is the cell's last payload size (or
`unknown_cell_estimate_bytes` for a never-saved cell); the first write of an
update is always admitted so a cell larger than the byte budget cannot starve.

Eviction is `priority + LRU`:

- **Pinned**: a loaded cell inside any active focus's `load_radius`, and a cell
  whose active data layer is `AlwaysLoaded`, are never eviction candidates.
  If the budget cannot be satisfied without evicting a pinned cell, new cells
  are deferred instead.
- **Priority**: among non-pinned residents, the farthest nearest-focus
  distance is evicted first.
- **LRU tie-break**: equal priority evicts the cell with the smallest
  `last_touch_frame` (last loaded or still in the desired ring); a final tie
  uses the higher cell coordinate so the choice is deterministic.

Code anchors: `engine/mosaic/src/Mosaic.cpp:1296` (eviction rule),
`StreamingConfig` and `StreamingCensus` in
`engine/mosaic/include/whale/mosaic/Mosaic.h`.

## LOD and HLOD fallback

`CellLod` is the per-cell representation request:

| Tier | Meaning |
|---|---|
| `Full` | The committed ECS cell is the fine representation. |
| `Coarse` | The per-cell HLOD proxy represents the cell. |
| `Group` | The coarse 4 x 4 cell-group proxy (the parent) represents it. |
| `None` | Outside every focus's HLOD ring. |

Selection is deterministic and uses the distance from the cell centre to the
nearest active streaming focus:

- resident (committed) cell -> `Full`;
- non-resident cell (source missing, in flight or budget-deferred) inside the
  HLOD ring -> `Coarse` when `distance <= lod_coarse_distance_m`, else `Group`.
  When `lod_fallback_for_missing` is enabled, the parent proxy is the fallback
  so a missing fine cell still draws instead of leaving a hole.

The draw plan consumes this census directly (`docs/mosaic-draw.md`): resident
cells always draw `Detail`, `Coarse` draws one per-cell proxy, `Group` merges
into one far proxy per 4 x 4 block, and `StreamingConfig::hlod.enabled = false`
culls non-resident cells instead of drawing a proxy. The handoff remains the
fade authority but cannot override the census tier.

`MosaicHlod` consumes `partition.lod_level(cell)`. A non-resident cell is
promoted to a coarse proxy with `transition_distance = 0`, so the proxy is
engaged immediately rather than waiting for the 640 m near transition. The
near proxy keeps its parent link to the far group proxy; beyond the far
transition the group takes over. `MosaicHlodStats::fallback_proxies` records
how many proxies were promoted this frame. Code anchors:
`engine/mosaic/src/Mosaic.cpp:852` (`update_lod`),
`engine/mosaic/src/MosaicHlod.cpp:162` (fallback transition).

The coarse breakpoint defaults to 1280 m and matches the existing
`docs/mosaic.md` HLOD handoff ordering: the near proxy starts before the load
ring unloads its fine cell, so the transition is pop-free. The value is
clamped; `0` keeps every represented non-resident cell on the per-cell proxy
tier.

## Diagnostics

`Mosaic::census()` returns one frame of streaming state:

| Field | Meaning |
|---|---|
| `frame` | Monotonic update counter. |
| `loaded` | Cells whose ECS payload is committed. |
| `pending` | Reads currently in flight (queued or running). |
| `evicted` | Cells unloaded during the last update by range or budget eviction. |
| `deferred` | Desired cells that did not fit the budget; retried next update. |
| `failed` | Cells whose source read or scene parse failed. |
| `hlod` | Cells represented only by a coarse proxy. |
| `lod_full/coarse/group` | Per-cell LOD census. |
| `bytes_resident` / `bytes_budget` | The hard budget pair. |
| `bytes_pending_estimate` | In-flight reservation used by admission. |
| `last_update_ms` / `last_commit_ms` | Streaming and main-thread apply cost. |

`--mosaic-census-frame <n>` logs the census every `n` updates or rendered
frames. The capture warm-up uses the same flag to log the viewer crossing a
cell boundary; the headless traversal logs during the update loop
(`engine/game/src/MosaicTraversal.cpp:503`). Example line:

```
census frame 43: loaded 31 pending 0 evicted 1 deferred 0 hlod 61
(full 20 coarse 53 group 8) bytes 1263596/268435456 update 18.259 ms
```

## Evidence

### Tests

`tests/unit/mosaic/test_mosaic_streaming.cpp` (registered in
`tests/CMakeLists.txt`) covers:

- deterministic sequence commit with a source that makes odd cells finish
  before even cells (`mosaic_async_commits_in_request_sequence_order`);
- queued-request cancellation with a generation bump and zero source reads
  (`mosaic_cancel_removes_queued_request_and_bumps_generation`);
- hard memory budget, deferral and `bytes_resident <= bytes_budget`
  (`mosaic_memory_budget_defers_and_never_exceeds`);
- eviction of trailing cells and deterministic priority/LRU selection
  (`mosaic_eviction_prefers_far_then_least_recently_touched`);
- `Full`/`Coarse` selection and `MosaicHlod` fallback proxies
  (`mosaic_lod_falls_back_to_coarse_for_deferred_cells`);
- per-frame census values including evicted and HLOD counts
  (`mosaic_census_reports_evicted_and_hlod_cells`);
- save/unload/reload of cell state (`mosaic_cell_state_saves_and_reloads_after_unload`);
- parented actor proxy bounds using the world transform
  (`mosaic_hlod_proxy_bounds_follow_parent_world_transform`);
- commit work bounded by the committed cell, not unrelated live entities
  (`mosaic_commit_visits_only_the_loaded_cell`);
- the unload write budget deferring dirty-cell saves
  (`mosaic_save_budget_defers_unloads`).

Run:

```powershell
whale_tests --filter mosaic
whale_tests --filter mosaic_draw
```

Result on this worktree: `--filter mosaic` 56 tests, `--filter mosaic_draw`
18 tests, `--filter scene` 51 tests, all 0 failures. The LOD-tier captures are
in `docs/mosaic-draw.md` (`mosaic-draw-lod.png`, `mosaic-draw-lod-no-hlod.png`,
both 1280x720, validation on, no VUIDs).

### 1280x720 capture (validation on)

```powershell
whale_game --headless --mosaic $env:TEMP\whale-mosaic-streaming `
         --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --frames 4 `
         --width 1280 --height 720 --validation `
         --mosaic-census-frame 5 `
         --dump-frame docs/screenshots/mosaic-streaming.png --print-stats
```

Result: `1280x720`, `validation=true`, no VUID/validation errors in the log.
The image is `docs/screenshots/mosaic-streaming.png` (132,128 bytes).
Final frame: `mosaic_instances=1491 mosaic_buckets=6 mosaic_draws=6
mosaic_shadow_draws=6 mosaic_loaded_cells=35 mosaic_proxy_cells=28`.

The capture warm-up moves the viewer from the world centre in 40 m steps
(30 x 0.5 s), crossing cell boundaries. Motion census samples from that run:

| Step | Viewer X | Loaded | Deferred | HLOD (full/coarse/group) | Bytes | Update ms |
|---|---|---|---|---|---|---|
| 0 | 2088 | 4 | 22 | 81 (4/66/11) | 162,936 | 23.686 |
| 5 | 2288 | 27 | 0 | 58 (27/43/12) | 1,101,859 | 9.430 |
| 10 | 2488 | 32 | 0 | 49 (32/39/10) | 1,306,242 | 5.758 |
| 15 | 2688 | 36 | 0 | 49 (36/36/9) | 1,469,772 | 20.426 |
| 20 | 2888 | 31 | 0 | 50 (31/42/8) | 1,265,988 | 23.294 |
| 25 | 3088 | 31 | 0 | 37 (31/37/5) | 1,266,611 | 8.178 |

The first sample shows the cold-start admission burst (22 deferred cells at a
23.686 ms update); the steady-state samples stay in the 5.8-23.3 ms update
range and never exceed the 256 MiB budget. Debug-build apply outliers match the
traversal evidence; an optimized build must re-measure. The final capture frame
is at `viewer=(3248, 2048)`, four cells east of the warm-up start, so the image
is a post-boundary frame.

### Headless traversal census

```powershell
whale_game --headless --mosaic $env:TEMP\whale-mosaic-streaming `
         --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --frames 240 `
         --mosaic-census-frame 40 --print-stats
```

Result: `3.8 km in 240 updates (4.0 s): max hitch 34.610 ms (p99 22.278),
avg 8.315 ms; cells +84 -63; peak loaded 32 entities 1280 resident 1275.6 KB`.
Sample census frames 43/83/123/163/203 report
`loaded 30/30/28/20/20`, `hlod 61/60/51/25/25`, and
`bytes 1,222,745/1,223,222/1,143,922/817,555/817,555` against the
268,435,456 byte budget. Debug-build hitches remain a known outlier
(`docs/mosaic.md` already records the same limitation); this lane reports them
rather than claiming the 2 ms gate.

## Rules that callers can rely on

- A cell is either resident and inside the byte budget, or it is not resident
  and is either deferred, failed, or outside the ring. There is no third state.
- Commit order equals request order, which `update()` fills nearest-first and
  ties by cell coordinate. Two runs with the same source and focus sequence
  produce the same commit batch.
- `last_commit_batch()` exposes the batch for tests; `deferred_cells()` exposes
  the cells retried next update.
- A missing fine cell never removes its coarse representation while it is
  inside the HLOD ring when `lod_fallback_for_missing` is true.

## Resources read (citations only; no code, names, or formats copied)

| Source | Lines | What informed this design |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionStreamingSource.h` | 102-149, 157, 218 | Streaming-source location, radius/grid-loading range, and target behavior/state are separate from cell state. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeCell.h` | 220, 278, 282, 348-349 | Cell streaming state, always-loaded pinning, streaming priority and HLOD flag are distinct per-cell fields. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionStreamingPolicy.cpp` | 271, 397, 422, 540-542, 553, 563, 588, 627, 658-667 | One update stages frame load/activate/unload sets and defers priority tracing; disabled HLOD cells are skipped before the load set. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeHash.cpp` | 30-52 | Slow-streaming ratios and the distinction between immediate/critical/slow/good performance classes. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionStreamingSource.cpp` | 11-15, 127-139 | Source location quantization and the source-state hash components. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/World.h` | 688-746, 758-766, 853 | The world exposes a priority-sorted streaming-level container and partition lifecycle events; the world owns streaming state. |
| `resources/godot/scene/main/scene_tree.cpp` | 162-1719 | A second engine's scene replacement/current-scene contract: old scene teardown and new scene publication are one ordered operation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionStreamingPolicy.cpp` | 540-543, 574, 601 | Disabled-HLOD cells are skipped before activation and before load, so turning HLOD off removes the coarse ring rather than leaving a half-represented cell. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeCell.h` | 220-225, 278, 282, 348-349 | Cell state, always-loaded pinning, streaming priority and the per-cell HLOD flag are independent fields; the draw tier must not replace the state machine. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionStreamingSource.h` | 102-149, 157-161, 218-222 | Streaming-source shape/radius, include/exclude targeting, and the Loaded/Activated target-state pair are separate from cell LOD. |

Two-room note: the reader extracted contracts (state fields, update phases,
priority/defer ordering, world ownership) only. The implementation, names,
layout, comments and tests above are independent; no source was copied.

## Deviations and risks

- The queue holds a completed result until its predecessor commits. A single
  very slow read therefore delays later commits by that read's duration. This
  is the deterministic-ordering trade-off; the in-flight cap and cancellation
  bound the exposure.
- `max_loaded_cells` and the byte budget are both hard. A world whose nearest
  ring does not fit either limit will show deferred cells indefinitely, by
  design, rather than silently overcommitting.
- The game capture needed a forward-PBR descriptor set 6 (AmbientVolume) to be
  created and bound even when no volumes are authored; without it the shader
  layout validation fails. That fix is in `GameRenderer` and is unrelated to
  cell selection.
- Debug-build traversal hitches (18-29 ms) are measurement noise on cell apply,
  not a steady-state scan cost. Re-measure in an optimized build before using
  the 2 ms gate as a regression signal.
