---
title: "Mosaic editor: residency panel, minimap, and world traversal"
---
# Mosaic editor: residency panel, minimap, and world traversal

Mosaic's runtime core (`engine/mosaic`) streams authored cells, applies data
layers, and exposes the HLOD handoff. This document covers the editor and game
surfaces that consume it: the `Mosaic` panel, the minimap projection, the
`--mosaic` CLI, the in-game streaming session, and the headless traversal
report.

The runtime contract lives in `docs/mosaic.md`. The editor surface is split so
that nothing ImGui- or Vulkan-shaped leaks into the testable model:

| Layer | File | Depends on |
|---|---|---|
| Model | `engine/editor/include/whale/editor/MosaicView.h`, `engine/editor/src/MosaicView.cpp` | `whale_mosaic`, `whale_scene` |
| Panel | `engine/editor/src/MosaicPanel.cpp` | model + ImGui |
| App wiring | `engine/editor/src/EditorApp.cpp`, `PanelState`, `EditorLayout.cpp` | panel |
| Game session/traversal | `engine/game/include/whale/game/MosaicTraversal.h`, `engine/game/src/MosaicTraversal.cpp` | `whale_mosaic`, `whale_game_core` |
| Tests | `tests/unit/mosaic/test_mosaic_view.cpp` | model + traversal |

`MosaicView` owns the world asset, cell source, `Mosaic` partition, HLOD
bridge, and the two default predicted sources. It is graphics-free; the panel
only reads it and calls `tick()`, `reload()`, and the selection/filter setters.

## Opening the panel

```
whale_editor --mosaic <dir> [--mosaic-cell-size M] [--mosaic-debug]
```

- `<dir>` is a world directory containing `world.whaleworld` and `actors/`
  (one `.whalescene` per actor GUID).
- When the manifest is absent the editor builds the deterministic 16 km demo in
  memory, exactly like the game and traversal harness.
- `--mosaic` sets `PanelState::mosaic` and focuses the tab. Without it the panel
  is registered but hidden; **Window > Mosaic** toggles it at any time.
- The panel docks as a tab in the center node next to the viewport, Blueprint,
  and Material tabs. It does not split or resize the six default panels; a
  fresh layout still opens the viewport until `--mosaic` focuses Mosaic.
- `--mosaic-debug` starts with the velocity/predicted-cell overlay and adds
  owned entities and authored layers to the detail view.

## Panel map

```
+--------------------------------------------------------------+
| World / grid / cell size / mode / status                     |
| Grid level [Runtime cells | HLOD groups]                     |
| Cell filter [All | Loaded | Loading | Failed | HLOD proxies] |
| [X] Debug overlay                         [Reload world]     |
+--------------------------------------------------------------+
| Streaming sources                                            |
|   PlayerController  pos / speed / current->predicted cell     |
|   Mosaic            rings L/U/H cells                         |
+--------------------------------------------------------------+
| Residency      loaded/loading/proxy cells, entities, bytes,   |
|                pending requests/commits, update ms, events    |
| HLOD           near/far proxies, source items, draws, config  |
+--------------------------------------------------------------+
| Data layers    runtime toggle, editor visibility, policy,     |
|                actor count                                    |
+--------------------------------------------------------------+
| Minimap        cell state / HLOD proxy / load+unload+HLOD     |
|                rings / source marker / velocity / predicted   |
|                cell / selection box / hover readout           |
+--------------------------------------------------------------+
| Cells          filtered rows; click selects a cell            |
+--------------------------------------------------------------+
| Detail         selected cell origin, state, dirty, actors,    |
|                proxy alpha, source-ring membership, layers    |
+--------------------------------------------------------------+
```

Panel state is a plain `PanelState::mosaic` flag, so the Window menu, reset
layout, and tests share one toggle. Closing the window clears the `bool*`
passed to `ImGui::Begin`.

### Grid level

- **Runtime cells** maps one minimap pixel square to one `CellCoord`.
- **HLOD groups** aggregates `MosaicHlodConfig::far_group_cells` (default 4 x 4)
  cells into one square. A group is drawn loaded if any member is loaded,
  failed if any member failed, otherwise loading/proxy.

### Cell filters and selection

`MosaicCellFilter` is a view filter; it never changes residency. `Loaded`,
`Streaming`, `Failed`, and `Proxies` walk the runtime/HLOD tables; `All` walks
the authored grid. The cell list caps at 256 rows and says how many remain.

Selection is an editor concern: `select_cell()` only accepts in-grid cells and
does not touch the partition. `reload()` keeps the selected cell when the new
grid still contains it, which keeps the detail view stable across manifest
reloads. `clear_selection()` drops it.

### Minimap mapping

The minimap is a `size` x `size` square with the grid's X axis to the right and
Z axis down. Per-axis spans are independent, so a non-square grid still maps
exactly:

```
span_x = size / units_x
span_y = size / units_z
rect(cell).x = unit_x * span_x
rect(cell).y = unit_z * span_z
cell_at(px, py) = floor(px / span_x), floor(py / span_y)
```

At the HLOD level, `hlod_group_origin(cell)` snaps a cell down to the group
origin before the same projection is applied. Negative values are floored
rather than truncated. The unit tests pin the 8 x 8 / 400 px case (50 px per
cell) and a 4 x 4 group (200 px per group).

Markers use the same projection: the source marker is the center of
`grid.cell_at(source_position())`, rings are `radius * unit_span`, the velocity
arrow uses `source_velocity()` projected onto XZ, and the predicted marker uses
`primary_focus().predicted`.

## Game wiring

`MosaicSession` (in `MosaicTraversal.h`) is the shared runtime surface:

- `initialize()` loads `world.whaleworld` when present, otherwise builds the demo.
  `--mosaic-generate` writes the demo as actor files first.
- `tick(scene, position, dt)` derives velocity from the previous position,
  updates the `PlayerController` and `Mosaic` sources, gathers focuses, and
  applies the bounded streaming update.
- The windowed game calls `tick()` with `GameWorld::player().position` once per
  frame and logs loaded/loading/proxy counts every 5 s (1 s with
  `--mosaic-debug`). It flushes and logs one session summary at shutdown.
- Streamed entities land in the game's Mosaic ECS scene. The PBR world renderer
  still draws the `GameWorld` scene; connecting those two is the next visual
  step, not a streaming change.

### Headless traversal

```
whale_game --mosaic <dir> --headless --frames 60 --print-stats
```

`HeadlessRunner` detects `config.mosaic` and runs `run_mosaic_traversal()`
instead of the demo `GameWorld` tick. The traversal:

1. loads the manifest or builds the demo;
2. warms up two updates at the start cell and flushes;
3. drives both sources along +X at `step_m` / `dt` per update;
4. reports update time (max/p99/mean), cell load/unload/commit counts, peak and
   final residency, actor/layer counts, and grid size.

`--frames N` caps the traversal to N measured updates, so a smoke run is
deterministic and short. Without `--frames`, `--mosaic-traverse-km` (default 16)
sets the distance. `--headless --frames 0` uses the runner's 600-frame default.

Example output shape (the exact numbers are build- and machine-specific):

```
whale_game mosaic: mode=memory world=... updates=60 distance=...m frames=60
max_hitch=...ms p99=...ms avg=...ms commit_max=...ms
cells_loaded=... cells_unloaded=... cells_committed=...
peak_loaded=... peak_entities=... peak_resident=...B
final_loaded=... final_entities=... actors=... layers=... grid=...x... hitch_gate_2ms=...
```

## Tests

`tests/unit/mosaic/test_mosaic_view.cpp` covers state and math; GUI rendering is
not unit-tested.

- minimap cell/HLOD projection at 400 px, including the group snap;
- source/cell filtering against a synchronous one-tick residency ring;
- selection stability across `reload()`, out-of-grid rejection, clear;
- HLOD proxy state follows residency;
- headless traversal honors `frames = 60` and reports a 4 x 4 demo;
- `PanelState::mosaic` is off by default and independent of `sprout`.

Run only the Mosaic and traversal cases:

```
.\build\windows-x64\bin\whale_tests.exe --filter mosaic
.\build\windows-x64\bin\whale_tests.exe --filter traversal
```

## Measured smoke run

Captured on this worktree with the `windows-x64` Debug preset:

```
$world = "$env:TEMP\whale-mosaic-world"
whale_game --mosaic $world --mosaic-cell-size 4096 --mosaic-generate `
         --headless --frames 60 --print-stats
whale_game --mosaic $world --headless --frames 60 --mosaic-debug --print-stats
```

The second run reads `world.whaleworld` + 16 actor files:

```
whale_game mosaic: mode=ofpa world=...\whale-mosaic-world updates=60
distance=1475.0m frames=60 max_hitch=0.854ms p99=0.854ms avg=0.270ms
commit_max=0.641ms cells_loaded=12 cells_unloaded=0 cells_committed=12
peak_loaded=12 peak_entities=12 peak_resident=12850B
final_loaded=12 final_entities=12 actors=16 layers=4 grid=4x4
hitch_gate_2ms=pass
```

`--filter mosaic` runs 25 cases and `--filter traversal` runs 5 cases with 0
failures (the traversal filter also matches three importer cases and one HZB
case).

## Capture

```
whale_editor --mosaic <small-world-dir> --mosaic-cell-size 4096 --mosaic-debug `
           --ui-scale 1.0 --frames 120 --width 1280 --height 720 `
           --screenshot docs/screenshots/mosaic-editor.png
```

A 1280x720 capture is checked in at `docs/screenshots/mosaic-editor.png`. The
panel opens on the demo world with a loaded centre and the minimap visible; the
capture forces UI scale 1.0 so the grid/filter controls and the minimap fit at
720p.

## Sources read (citations only; no code, names, formats, or shader text copied)

| Source | Lines | What informed this design |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Editor/WorldPartitionEditor/Private/WorldPartition/SWorldPartitionEditorGrid2D.cpp` | 253, 373-379, 393-408, 601-671 | Minimap toggle, unloaded-region opacity, cell-coordinate scale/opacity, and region/HLOD actions from selection. |
| `resources/UnrealEngine/Engine/Source/Editor/WorldPartitionEditor/Private/WorldPartition/SWorldPartitionEditorGridSpatialHash.cpp` | 22-48, 51-97 | Selection snap and effective cell size as zoom changes; visible grid bounds derived from the view rect. |
| `resources/UnrealEngine/Engine/Source/Editor/WorldPartitionEditor/Private/WorldPartition/WorldPartitionMiniMapExporter.cpp` | 41-68 | Minimap texture/bounds validation and logical-size checks before export. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionSubsystem.cpp` | 142-164, 194 | Debug toggles for streaming sources and runtime-cell details; dump of active sources. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 58-74, 96-119 | Runtime grid level show/filter controls and the cell-size/grid-helper pairing. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeCell.h` | 275, 348-349 | Cell level access and the separate HLOD flag on a runtime cell. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionStreamingSource.h` | 95-152 | Streaming-source location/rotation shape used for predicted focus and source markers. |
| `resources/godot/editor/scene/scene_tree_editor.cpp` | 108-128 | Visibility is an editor tree state, separate from load state; informs the runtime/editor layer toggles and filter rows. |
| `resources/godot/editor/scene/3d/node_3d_editor_plugin.cpp` | 380-391 | Per-viewport state and grid visibility are saved separately from the world data. |
| `resources/godot/editor/scene/3d/node_3d_editor_viewport.cpp` | 105-171 | Viewport redraw/navigation control loop; informs the minimap hover/selection interaction. |
| `resources/WickedEngine/Editor/Editor.cpp` | 1997-2012, 4993-5011 | Logical-to-physical viewport mapping and panel docking offsets for the 3D view. |
| `resources/WickedEngine/Editor/ComponentsWindow.cpp` | 17-26 | Filter combo with an explicit `All` entry; informs the cell-filter selector. |

No reference code, identifiers, file formats, or shader text were copied; only
the editor contracts above were used.
