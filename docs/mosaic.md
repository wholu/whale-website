---
title: "Mosaic: cell streaming, data layers, and one-file-per-actor worlds"
---
# Mosaic: cell streaming, data layers, and one-file-per-actor worlds

Mosaic is the runtime and editor surface for large authored worlds. It replaces
the earlier world-streaming experiment with a clean-room implementation:
a 16 km runtime grid, background cell streaming, authored data layers,
velocity-predicted streaming sources, deterministic actor identities, a
one-file-per-actor store, a coarse HLOD handoff, and an editor residency panel
with a minimap.

The implementation lives in `engine/mosaic` (`whale_mosaic`) and is
graphics-independent. `whale_scene` owns the ECS and serialization; `whale_mosaic`
owns the grid, world manifest, stores, streaming policy, sources, and handoff.
The renderer consumes the proxy/stream state but is not required to build or
test the module.

## Quick start

```powershell
# Headless 16 km traversal, deterministic in-memory demo world.
whale_game --headless --mosaic build/windows-x64/mosaic-world --mosaic-traverse-km 16 --print-stats

# Persist the demo world (one .whalescene per actor) then stream it from disk.
whale_game --headless --mosaic worlds/demo --mosaic-generate --mosaic-debug --print-stats

# Editor panel and minimap (1280x720 capture).
whale_editor --frames 120 --mosaic worlds/demo --mosaic-cell-size 256 --mosaic-debug `
           --ui-scale 1.0 --width 1280 --height 720 `
           --screenshot docs/screenshots/mosaic-editor.png
```

Flags:

| Flag | Owner | Meaning |
|---|---|---|
| `--mosaic <dir>` | game, editor | Authored world directory (`world.whaleworld` + `actors/`); generates the deterministic demo when the manifest is absent. |
| `--mosaic-cell-size <m>` | game, editor | Cell size in metres. Default 256; grid dimensions are derived from the world size. |
| `--mosaic-world-size <m>` | game | Authored world edge in metres. Default 16384; the smoke world and captures use 4096 (4 x 4 km). |
| `--mosaic-actors-per-cell <n>` | game | Demo actors generated per cell. Default 1; captures use 40. |
| `--mosaic-debug` | game, editor | Enables the panel debug readout and traversal hitch ranking. |
| `--mosaic-generate` | game | Writes the demo actors/manifest to `<dir>` before streaming. |
| `--mosaic-demo-content` | game | Writes deterministic demo cooked products under `<dir>/cooked` and references the actor mesh from every demo actor. |
| `--mosaic-content <dir>` | game | Cooked content root for actor/HLOD products. Default `<mosaic dir>/cooked`. |
| `--mosaic-traverse-km <km>` | game | Headless traversal length. Default 16. |
| `--mosaic-census-frame <n>` | game | Log the per-frame streaming census every `n` updates/frames (0 = off). |
| `--dump-frame <png>` | game | Alias of `--screenshot`; with `--headless` runs the render path on a hidden window and captures one frame. |

There is no compatibility alias for the old flag names.

## Grid and streaming

`CellGrid` is a uniform 2D grid on XZ. The authored v1 world is 16384 m square;
with 256 m cells that is 64 x 64 = 4096 cells. World Y is not partitioned: a
cell spans the configured vertical slab and streaming is 2D, which matches the
large-world default of projecting content bounds onto the grid.

`Mosaic` streams ordinary `.whalescene` documents through a `CellSource`:

- `read()`/`write()` are the only source operations. `InMemoryCellSource`,
  `DirectoryCellSource`, and `ActorFileCellSource` are provided.
- Reads run on `worker_count` background threads. Scene mutation, ownership,
  layer visibility, save-on-unload, and HLOD handoff happen only on the calling
  thread inside `update()`, `poll()`, or `flush()`.
- Load requests are issued in nearest-first order. A generation number rejects
  stale results after a cancel/reload.
- Cell cap, memory budget, in-flight cap, commits per update, and commit bytes
  per update are all hard limits. The default runtime keeps one apply per
  update so the main-thread hitch stays bounded; readers stay ahead because the
  load ring is several cells wide.
- Unload uses a larger radius than load (hysteresis), saves dirty cells first,
  and keeps the cell resident if the save fails.
- Data layers are applied after every commit: inactive or editor-hidden layers
  add `HiddenTag`; `AlwaysLoaded` layer cells stay resident; `Manual` cells are
  only requested explicitly; `loading_range_scale` grows or shrinks the runtime
  ring per cell.

The measured `Mosaic` stats include loaded/loading cells, proxy cells, owned and
active entities, resident bytes, load/save failures, stale results, budget
skips/rejections, layer toggles, and last/max update plus commit milliseconds.
`StreamingCensus` adds the per-frame loaded/pending/evicted/deferred/HLOD
counts, the LOD tier split, and the resident/budget byte pair; the queue,
budget, LOD and census contracts are in `docs/mosaic-streaming.md`.

## Deterministic actor identity and the world manifest

Every actor has a 128-bit `ActorGuid` derived with FNV-1a over the canonical
tuple `world\0actor\0cell.x\0cell.z`, with two independent seeds for the two
words. The GUID is independent of entity handles, frame order, machine, and
directory layout, so actor files and references survive renames of unrelated
content and repeated cooks.

`WorldAsset` stores the authored world as a line-oriented `.whaleworld` manifest:

```
whale-world 1
name    demo_world
cell_size       256
grid    64      64
origin  0       0
vertical        -1024   1024
layer   Default 0       1       1       1
actor   <32-hex-guid>   <cell.x> <cell.z>  <bounds>  <class> <layers> <name>
```

The manifest never embeds actor payloads. `ActorFileCellSource` maps each
manifest record to `actors/<guid>.whalescene`, so saving one actor touches one
small file. Writes use a sibling `.tmp` plus rename; the manifest is published
the same way. A cell read concatenates its actor documents into one additive
scene document for the streaming core, keeping the streaming format-agnostic.

`WorldAsset::create_demo` is the deterministic content used by tests, the
editor panel, and the traversal harness: one box actor per cell, with seeded
positions and `Default`/`Gameplay`/`Audio`/`Manual` layers. The 16 km demo has
4096 actors.

## Streaming sources

`PredictedStreamingSource` turns a transform plus velocity into a
`StreamingFocus`:

- `predicted = position + normalize(velocity) * min(speed * prediction_seconds,
  max_prediction_distance_m)`. Load requests and priority use the predicted
  point; unload hysteresis uses the current point.
- Authored ranges in metres become Chebyshev cell radii, rounded up and
  including the prediction distance.
- `StreamingSourceManager` gathers active sources. `Mosaic` requests the union
  of their load rings and unloads a cell only when it leaves every focus's
  unload radius. `make_player_controller_source` and `make_mosaic_source` set
  the two default viewing ranges.

## HLOD handoff

`MosaicHlod` is the coarse bridge, not a renderer. It builds one near proxy per
cell and one far proxy per `far_group_cells` x `far_group_cells` group (default
4 x 4), attaches resident source items, and drives `scene::HlodHandoff` with a
deterministic cross-fade. The near transition (640 m) is deliberately larger
than the full-detail load radius (512 m) so the proxy is already representing a
cell before streaming unloads it; this ordering makes the handoff pop-free. The
`HlodHandoff` fade state (`proxy_alpha`, `full_alpha`, representation) is the
only surface the renderer needs.

## Editor panel

The `Mosaic` panel is registered by `make_editor_panels()` and opens when
`--mosaic` is passed (`panel_state.mosaic`). It is a center-node tab (viewport,
Blueprint, Material, Mosaic), so the default six-panel layout is unchanged.
**Window > Mosaic** toggles it without the CLI. It shows:

- world name, grid dimensions, cell size, and runtime mode (authored files or
  generated demo), with a **Reload world** action;
- a grid/level selector (runtime cells or 4 x 4 HLOD groups) and a cell filter
  (all, loaded, loading, failed, HLOD proxies);
- streaming sources with position, speed, current/predicted cell, and load /
  unload / HLOD radii;
- data-layer runtime and editor toggles with per-layer actor counts;
- residency, entity, layer-hidden, pending request/commit, update-ms, and HLOD
  proxy/draw counters;
- a minimap of cell state, proxy alpha, load/unload rings, HLOD ring, source
  crosshair, velocity vector, and predicted cell in debug mode;
- a filtered cell list, hover readout, and a detail view for the selected cell
  (state, dirty flag, actors, proxy alpha, source-ring membership, layers).

Selection is stable across `Reload world` while the cell remains in the new
grid. The full panel map, click contract, and projection formulas are in
`docs/mosaic-editor.md`.

`MosaicView` owns the editor session and is graphics-free, so the grid math,
layer state, minimap projection, filters, and selection are testable without a
device. `tick()` derives the camera velocity from the viewport camera and feeds
the same predicted sources the game uses.

The game session is shared through `MosaicSession` in
`engine/game/include/whale/game/MosaicTraversal.h`; `whale_game --mosaic <dir>`
streams around the player and `--headless --frames N` reports the same traversal
metrics as the core harness.

## Drawing streamed cells

`MosaicDrawBuilder` (in `whale_game_core`, graphics-free) turns the committed cells
and the partition's HLOD handoff into instanced buckets keyed by
`(layer, mesh, material, primitive)`. `GameRenderer` uploads one instance buffer
per bucket per frame slot and draws each bucket once in the opaque and shadow
passes; no actor gets its own draw call. Full cells draw each committed actor's
authored cooked mesh (or a box when no mesh is referenced), cells whose full
representation ended draw a cooked HLOD proxy (or the cached-footprint block),
and every considered cell draws a thin ground slab. Asset references, fallbacks
and the capture are in `docs/mosaic-meshes.md`.

```powershell
# Headless capture on a 4 x 4 km demo world (1280x720).
whale_game --headless --mosaic $env:TEMP\whale-mosaic-smoke --mosaic-world-size 4096 `
         --mosaic-cell-size 256 --mosaic-actors-per-cell 40 --frames 4 `
         --width 1280 --height 720 --dump-frame docs/screenshots/mosaic-streamed.png --print-stats
```

The capture reports `mosaic_instances=1491 mosaic_buckets=6 mosaic_draws=6
mosaic_shadow_draws=6` with 35 loaded cells and 28 proxy cells. Data flow,
buffer layout, shader variants, shadow/HLOD handling, measured cost and the
remaining limits are in `docs/mosaic-draw.md`; authored mesh and cooked HLOD
selection, asset references, fallback rules and the mesh capture are in
`docs/mosaic-meshes.md`.

## Measured stats

Last measured on this worktree with a Debug (`-O0`) build, 16 km traversal,
256 m cells, two streaming sources, in-memory demo world:

| Metric | Value |
|---|---|
| Distance / updates | 16000.0 m / 641 updates (10.7 s simulated) |
| Max update hitch | 31.913 ms |
| p99 update | 15.329 ms |
| Mean update | 6.171 ms |
| Cells loaded / unloaded | 210 / 98 |
| Peak loaded cells / entities | 66 / 66 |
| Peak resident estimate | 117.7 KB |
| Final loaded cells / entities | 112 / 112 |
| Actors / layers / grid | 4096 / 4 / 64 x 64 |
| 2 ms hitch gate | **not met in this Debug run** |

The hitches are cell-apply outliers, not steady-state scan cost: the harness
commits at most one cell per update. The numbers are a Debug-build lower bound;
an optimized/integrator build must re-measure before the 2 ms gate is claimed
as passed.

## Tests

`tests/unit/mosaic/test_mosaic.cpp` covers:

- grid mapping, hysteresis traversal, async worker commit/flush, commit budget,
  corrupt/missing cells, directory-source round-trip, save-on-unload;
- deterministic GUIDs and hex round-trip;
- manifest save/load, actor table, and data-layer definitions;
- one-file-per-actor demo write and cell read;
- predicted streaming sources, radii normalization, inactive sources, and the
  source manager;
- layer visibility and always-loaded residency;
- HLOD near/far proxies and cell mapping.

`tests/unit/mosaic/test_mosaic_streaming.cpp` covers the streaming depth:
deterministic sequence commits, queued cancellation, hard budget/deferral,
priority+LRU eviction, LOD fallback and the census values.

`tests/unit/mosaic/test_mosaic_view.cpp` covers the editor surfaces without a
device:
- minimap cell and HLOD-group projection, including group snapping;
- source/cell filtering against a synchronous residency ring;
- selection stability across `reload()`, out-of-grid rejection, and clear;
- HLOD proxy state following residency;
- headless traversal honoring `--headless --frames`;
- the independent `PanelState::mosaic` toggle.

`tests/unit/game/test_mosaic_draw.cpp` covers the draw projection without a
device: instance counts against committed entities and ring cells, stable
instance transforms across frames, the detail/proxy handoff and cached proxy
centre, instance removal when a cell leaves the HLOD ring, per-layer bucket
counts, the HLOD/ground bucket split, hidden data-layer filtering, deterministic
instance keys, authored mesh vs box selection, mesh transforms/bounds,
missing-product fallback, cooked HLOD selection and bucket bounds/shadow flags.
`tests/unit/game/test_mosaic_draw_frame.cpp` spawns `whale_game` on the 4 km
smoke world with generated cooked content, asserts non-zero `mosaic_instances` /
`mosaic_draws` / mesh counters, and loads the captured 640x360 PNG.

## Sources read (citations only; no code, names, or formats copied)

| Source | Lines | What informed this design |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/ActorDescContainer.cpp` | 27, 46, 55 | Actor descriptor container and initialize/index boundaries. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionActorDesc.h` | 24 | Actor descriptor init data separates identity from payload. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 96, 117 | Uniform streaming grid construction and grid-helper access. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeCell.h` | 254, 348 | Runtime cell state/level interface and IsHLOD flag. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionStreamingSource.h` | 129 | Streaming source shape location/rotation authoring. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionSubsystem.cpp` | 293, 298 | Subsystem owns the world partition and exposes it to the world. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/DataLayer/DataLayerManager.cpp` | 74, 125 | Data-layer activation and runtime-state command surface. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeHash.cpp` | 58 | Streaming performance classes (immediate/critical/slow/good). |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionMiniMap.cpp` | 21, 32 | Minimap actor capture and world-units-per-pixel validation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/LevelStreaming.cpp` | 338, 346 | Should-be-loaded toggles drive cell/level load and unload. |
| `resources/UnrealEngine/Engine/Source/Editor/WorldPartitionEditor/Private/WorldPartition/SWorldPartitionEditorGrid2D.cpp` | 221 | Editor grid commands and 2D world editing surface. |
| `resources/godot/scene/main/scene_tree.cpp` | 152, 1719 | Tree change notifications and scene replacement as a second streaming viewpoint. |
| `resources/godot/servers/rendering/renderer_scene_cull.cpp` | 209 | Instance pairing/culling where streamed content becomes draw work. |

### v2 out-of-order commit (provenance)

Room A read `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeHash.cpp:54-62`:

> `const TCHAR* EnumToString(EWorldPartitionStreamingPerformance InStreamingPerformance)`
> `switch (InStreamingPerformance)`
> `case EWorldPartitionStreamingPerformance::Immediate:`
> `case EWorldPartitionStreamingPerformance::Critical:`
> `case EWorldPartitionStreamingPerformance::Slow:`

Lesson used (behavior only): a streamer distinguishes urgent from slow loads, so
a slow read should not hold ready cells hostage. Room B implemented an opt-in
`StreamingConfig::out_of_order_commit`; a completion stamp orders the ready
queue by finish time, and `commit()`'s generation check still rejects stale
results. No code, names or formats were copied; unordered mode is off by default
so existing frames keep their deterministic commit order.

Verification: `mosaic_async_commits_in_completion_order_when_opted_in` plus the
existing ordered test both pass (14/14 streaming tests). A 16-cell / one-slow-read
bench with a 1-commit-per-frame budget measured 10.4 → 13.8 commits in a 15 ms
window (1.33x).

### v2 per-update entity budget (provenance)

No new `resources/` file was read: the existing behavior spec in this file and
`docs/known-gaps.md` already records bounded per-frame streaming. The entity budget is a
generic frame-spike guard (cap entities created per update, checked after each cell) with no
licensed-source behavior borrowed. `mosaic_entity_budget_smooths_streaming_creation` verifies
one 3-entity cell at a time under a 4-entity budget and full creation after three updates
(15/15 streaming tests pass, headless). A follow-up moved `count_scene_json_entities()` onto
the worker so the budget is exact (no cell overshoot); this is metadata-only async parsing,
and the full JSON DOM is now parsed on the worker (see below); component validation still
runs on the main thread at commit.
The same worker pass computes `upload_bytes_estimate` (payload + entity count × configured
per-entity bytes) and exposes it as `last_commit_upload_bytes` / `total_upload_bytes`, a
budget hint rather than actual GPU upload scheduling.

`UploadScheduler` (in `whale_core`) turns that hint into a bounded per-frame plan:
byte/item budgets, priority-then-FIFO ordering, generation-aware dedup, and explicit
`complete(key)` after the real upload. `StreamingConfig::upload_scheduling` is opt-in;
`Mosaic::upload_scheduler()` exposes the queue so the asset layer can drain it. The
scheduler never calls a GPU API. Provenance: no `resources/` file was read — budgeted
priority scheduling is a generic policy, not licensed behavior. Verified by 5 scheduler
unit tests plus `mosaic_upload_scheduling_bounds_committed_cells`, which checks the
3-cell submit/plan/complete flow and the default-off path. The heap-based plan
   was measured at 4.4 us/frame with 10k pending uploads and 8 completions (down
   from 8.8 ms for a sort-per-frame implementation).

No `resources/` file was read for this split: separating a parse phase from an apply phase
is a generic threading pattern, not licensed behavior. Full async transcode: the worker
calls `prepare_scene()` to parse the cell's JSON DOM into
an owned `PreparedScene`; `Mosaic::commit()` applies that prepared form on the main thread
without re-parsing. Component payload validation, hierarchy links and transform resolution
remain in `PreparedScene::apply()` on the main thread. `scene_json_prepared_scene_applies_without_reparsing`
verifies the prepared form survives destruction of the source JSON buffer and produces the
same entities/transforms as the synchronous path.

## Deviations and handoff notes

- The 2 ms hitch gate was not met in the local Debug build. Re-measure with the
  integrator's optimized build before treating it as a regression.
- Integration fixed `WorldAsset::load`: it parsed `cell_size`, `origin`, and
  `vertical` but did not copy them into the `CellGridConfig`, so a persisted
  world reloaded at 256 m cells and origin (0, 0). The manifest grid now
  round-trips; `test_mosaic_view.cpp` pins the 512 m / -2048 origin case.
- The editor panel/minimap, Window menu, `--mosaic` editor flags, and windowed
  game streaming are wired. The 1280x720 captures are
  `docs/screenshots/mosaic-editor.png` (editor) and
  `docs/screenshots/mosaic-streamed.png` (instanced streamed cells in the game
  renderer); exact commands are in `docs/mosaic-editor.md` and
  `docs/mosaic-draw.md`.
- Streamed cells now draw authored cooked actor meshes and cooked HLOD proxies
  through instanced per-layer/per-mesh buckets with cascaded shadows and the
  per-cell HLOD handoff. Per-instance opacity during the fade and HLOD collision
  stubs are still open (`docs/mosaic-draw.md`, `docs/mosaic-meshes.md`,
- Shared-file conflict points: `engine/editor/CMakeLists.txt`,
  `engine/game/CMakeLists.txt`, `tests/CMakeLists.txt`,
  `engine/editor/src/EditorApp.cpp`, `engine/editor/src/Panels.cpp`,
  `engine/editor/src/EditorLayout.cpp`,
  `engine/editor/include/whale/editor/EditorContext.h`,
  `engine/editor/include/whale/editor/EditorState.h`, `samples/editor/main.cpp`,
  `engine/game/src/GameApp.cpp`, `engine/game/src/GameOptions.cpp`,
  `engine/game/src/GameRenderer.cpp`, `engine/game/src/HeadlessRunner.cpp`,
  `engine/rhi/include/whale/rhi/Resources.h`, `engine/rhi/src/VulkanDevice.cpp`,
  `samples/CMakeLists.txt`, `shaders/glsl/pbr.vert`,
  `shaders/glsl/shadow_depth.vert`, and the docs tables. Keep both Sprout and
  Mosaic registrations on merge.
