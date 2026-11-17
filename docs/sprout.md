---
title: "Sprout: procedural content generation (F1)"
---
# Sprout: procedural content generation (F1)

Status: working v1. Lane `sprout` (base `c384cdc`). Scope: a typed point-graph
authoring and runtime generation system, deterministic seeds, streaming cells,
an ECS instance bridge, an editor panel, a 1 km forest demo, and headless tests.

The module is `engine/sprout` (target `whale_sprout`). It is graphics-free: it links
`whale_core` and `whale_scene`, builds with `WHALE_BUILD_GRAPHICS=OFF`, and the same
execution path runs in the editor, the CLI, and the unit tests. The renderer is
not a dependency; host applications resolve mesh/material ids and upload
instances.

Names and file formats are this project's own. No engine format, node name, or
serialization layout is reused.

## Data model

| Item | Contract | File |
|---|---|---|
| `Point` | world position, rotation, scale, local half extent, density, stable seed | `engine/sprout/include/whale/sprout/PointCloud.h` |
| `PointCloud` | dense points + named `f32` attribute columns parallel to the points | same |
| `Instance` | transform, tint, fade/wind params, density, seed, opaque mesh/material ids | same |
| `NodeValue` | `std::variant<PointCloud, InstanceSet>`; samplers/filters emit points, spawners emit instances | `Graph.h` |
| `Graph` | ordered node list, per-node input slots, output id, content hash | `Graph.h` |
| `Node` | kind, name, enabled flag, up to four input ids, typed parameter map | `Graph.h` |
| `Param` | `float`, `int`, `bool`, `string`, `vec3`, `vec4`, `vec3list` | `Graph.h` |
| `ExecutionStats` | executed nodes, cache hits, points/instances, milliseconds | `Graph.h` |
| `InstanceSet` | renderer/ECS-facing records and their world bounds | `PointCloud.h` |

Attributes use reserved names `$density` and `$seed`; everything else is a
custom column (`height`, `slope`, `splat0..3`, `distance`, or a result written by
`attribute_math`). Attributes are column storage, not per-point maps, so a
20k-instance forest costs one `f32` per column per point.

Instances are packed by the host into a 64-byte GPU record:

```
vec4 position_scale;   // xyz position, w uniform scale
vec4 rotation_params;  // x yaw, y wind phase, z mesh/type, w seed
vec4 tint;
vec4 params;           // x fade start, y max distance, z wind, w flags
```

`tests/unit/sprout/test_sprout.cpp` asserts the CPU instance size and the sample
asserts the packed record offset/size.

## Graph format

The authoring format is versioned JSON with an explicit format tag. It is not an
engine asset format.

```json
{
  "format": "whale.sprout.graph",
  "version": 1,
  "output": 5,
  "nodes": [
    {
      "id": 0,
      "type": "surface_sampler",
      "name": "forest floor",
      "enabled": true,
      "inputs": [],
      "params": {
        "surface": { "type": "string", "value": "terrain" },
        "spacing": { "type": "float", "value": 6.5 }
      }
    }
  ]
}
```

Loading is strict: unknown format/version, node type, parameter, parameter type,
input slot or output id is an error. Missing parameters take the node schema
default, so new parameters added to a built-in node remain load-compatible.
Saving validates the graph first (cycle/dangling/output checks). The demo lives
at `assets/sprout/forest.sprout.json`.

## Node set

All 14 built-in nodes are registered in `engine/sprout/src/Nodes.cpp`. The table is
also what the editor's add-node combo displays.

| Node id | Category | Inputs | Behaviour / main parameters |
|---|---|---|---|
| `surface_sampler` | Sampler | surface | World-aligned jittered grid over a CPU surface; ray or height callback; `spacing`, `jitter`, `density`, `align`, `write_attributes`; writes `height`, `slope`, `splat0..3` |
| `volume_sampler` | Sampler | none | 3D jittered voxel grid inside `bounds_min`/`bounds_max` |
| `spline_sampler` | Sampler | none | Arc-length samples along inline `points` or a named spline; writes `distance` |
| `grid_sampler` | Sampler | none | 2D XZ grid, optional height surface, slope/height attributes |
| `poisson_disk` | Filter | points | Greedy deterministic Bridson-style acceptance with a uniform grid; `min_distance`, `randomize` |
| `density_filter` | Filter | points | inclusive `lower`/`upper`, `invert`, optional normalization |
| `attribute_select` | Filter | points | range select on any scalar attribute (`$density` by default) |
| `attribute_math` | Attribute | points | add/sub/mul/min/max/pow between two attributes or constants, clamp, write `output` |
| `bounds_filter` | Filter | points | inside/outside box and optional maximum extent |
| `self_prune` | Filter | points | large-to-small or small-to-large AABB overlap rejection with a spatial hash |
| `transform_jitter` | Transform | points | deterministic offset/rotation/scale ranges, uniform or per-axis, optional seed recompute |
| `static_mesh_spawner` | Spawn | points | point to instance; `mesh`, `material`, `color`, `max_distance`; deterministic budget stride |
| `foliage_spawner` | Spawn | points | as above plus `variant_count`, height shade, wind/fade params |
| `subgraph` | Graph | any | executes a host-provided named graph, depth-limited to 6 |

Node parameters are validated in place: for example `surface_sampler` rejects a
missing surface, empty bounds, or a grid that exceeds `ExecutionContext::max_points`;
`poisson_disk` and spawners respect their budgets.

## Determinism

There is no global RNG. Every random value is derived from an explicit tuple:

```
seed = combine(base_seed, node_id, stream, cell_x, cell_z, element_or_grid_index)
```

`engine/sprout/include/whale/sprout/Rng.h` mixes with this project's own constants and a
64-bit xorshift/multiply generator. Because the tuple contains the node, stream,
grid/cell and element, the value for an element does not depend on:

- run order or previous nodes,
- worker count or which thread computed a cell,
- streaming request/commit order.

Graph node caches are keyed by the graph content hash (structure, parameters,
enabled flags, input ids), the execution seed, the streaming cell bounds, the
node id and the upstream cache keys. Editing a parameter invalidates that node
and everything downstream; an untouched branch keeps its cached value.
`ExecutionStats::cache_hits` exposes hits in tests and the editor.

Streaming cells use half-open XZ bounds `[min, max)`. Samplers anchor their grid
at the surface bounds (not the cell), so adjacent cells sample the same world
lattice and a point belongs to exactly one cell. Poisson spacing and self-pruning
are applied per cell; cross-cell spacing is a documented limitation.

## Runtime generation and streaming

`SproutAsyncGenerator` owns 1-8 worker threads. `request(cell)` enqueues a cell;
workers evaluate the graph with a cell-local seed and cell bounds. Finished
cells are committed by `pump()` on the calling thread under a wall-clock budget
and a commit count cap. A generation counter drops results from an old graph.

`SproutStreaming` computes the camera cell, unloads cells outside `unload_radius`,
requests missing cells inside `load_radius`, pumps finished results, and mirrors
each instance into an ECS entity with `TransformComponent`, `RenderableComponent`
and a `NameComponent`. Cell entities are destroyed on unload so the scene does
not grow without bound.

Default budget (`SproutStreamConfig`):

| Field | Default | Meaning |
|---|---:|---|
| `cell_size` | 128 m | XZ cell edge |
| `load_radius` / `unload_radius` | 4 / 5 | Chebyshev hysteresis |
| `worker_count` | 2 | graph workers |
| `frame_budget_ms` | 1.5 | main-thread commit budget |
| `max_commits_per_frame` | 1 | hard cap per tick |
| `max_instances_per_cell` | 12000 | worker-side instance cap |
| `write_scene` | true | create ECS entities |

Heavy graph evaluation is off-thread; the main thread only copies a finished
cell. `SproutStreamStats` reports `last_frame_ms`, `max_frame_ms`, `last_pump_ms`,
`max_pump_ms`, resident/pending cells, instances, owned entities and counter
totals. The sample logs the budget status.

## Editor panel

`SproutEditorModel` (`EditorSession`) is UI-agnostic and headless-testable: node
add/remove/select, parameter writes, input wiring, generate/clear, save/load, and
the last preview. The ImGui panel (`engine/editor/src/SproutPanel.cpp`) is docked
next to Landscape and lists nodes, input combos, parameter widgets, Generate,
Clear, Save and Load. `--sprout <graph>` opens it with the graph loaded.

The panel preview uses the same `GraphExecutor` as the runtime. Clearing the
preview does not modify the graph.

## CLI and demo

`whale_sprout` (target `whale_sprout_sample`, output name `whale_sprout`) accepts:

```
whale_sprout --sprout assets/sprout/forest.sprout.json --sprout-seed 1337 --sprout-debug
        [--headless] [--frames N] [--width 1280] [--height 720] [--dump-frame out.png]
```

- `--sprout <graph>` loads the versioned graph.
- `--sprout-seed N` changes the base seed without editing the graph.
- `--sprout-debug` overlays every point as a magenta cube and marks the eight
  corners of every resident cell in cyan; headless mode logs per-cell
  bounds/counts.
- `--headless` skips window/RHI and runs the streaming generator over the 1 km
  landscape, reporting cells, instances, ECS entities and timing.

The demo graph samples a 1 km terrain at 6.5 m, rejects steep slopes
(`slope >= 0.68`), applies 3.4 m Poisson spacing, jitters transform/scale, and
spawns three foliage variants with distance fade and wind. The sample draws the
same terrain as the landscape lane plus instanced tree meshes. A 128 m/512 m
proxy hierarchy is built with `scene::HlodProxyBuilder`/`HlodHandoff`; because
the sample has no cooked proxy mesh, the metadata-only blob handoff is pushed
past the 1 km view and detailed instances run through the captured range.

At seed 1337 the headless run streams 81 cells and generates 21,817 instances
(21,817 ECS entities) in 1.72 s wall time on the validation debug build. The
GUI establishing shot takes about 3.6 s for 200 frames including vsync. The
unoptimised debug build spends more than the 1.5 ms commit budget when copying
a cell's ECS entities (23.5 ms maximum frame); the hard per-tick cap
(`max_commits_per_frame`) is enforced and covered by the streaming budget test.

## Screenshots

All are 1280x720. `sprout-baseline.png` is the same terrain and camera with foliage
and Sprout disabled; `sprout-forest.png` is the 1 km forest; `sprout-debug.png` shows the
point/cell overlay.

```powershell
whale_landscape --frames 30 --width 1280 --height 720 --no-foliage \
    --dump-frame docs/screenshots/sprout-baseline.png
whale_sprout --sprout assets/sprout/forest.sprout.json --sprout-seed 1337 --frames 200 \
    --width 1280 --height 720 --dump-frame docs/screenshots/sprout-forest.png
whale_sprout --sprout assets/sprout/forest.sprout.json --sprout-seed 1337 --sprout-debug \
    --frames 200 --width 1280 --height 720 \
    --dump-frame docs/screenshots/sprout-debug.png
```

![Terrain baseline](screenshots/sprout-baseline.png)
![1 km Sprout forest](screenshots/sprout-forest.png)
![Sprout debug overlay](screenshots/sprout-debug.png)

## Budgets and tests

`tests/unit/sprout/test_sprout.cpp` covers:

- RNG range, bucket distribution, mean, and stream-seed sensitivity;
- sampler coverage (surface/grid) and height/slope attributes;
- Poisson minimum distance for every accepted pair;
- determinism across repeated runs, worker counts, and concurrent threads;
- graph cycle detection and cache hit/invalidation;
- instance budget truncation (deterministic even stride);
- streaming cell half-open boundaries, global-versus-cell equality, resident
  empty cells, ECS entity counts, and worker-count determinism;
- the per-tick commit cap and main-thread pump budget using a 1 ms budget;
- graph JSON round-trip, strict version/format rejection, editor save/load.

## Limitations

- Poisson spacing/pruning are per cell; cross-cell spacing is not enforced.
- Surface sampling uses a height callback or a simple vertical triangle test; it
  does not rasterise arbitrary overhangs.
- The graph is CPU-only. The optional `GpuSproutScatter` renderer facade moves
  the sampler/density/placement stage to a three-pass compute with a CPU
  fallback and budgeted commit (`docs/gpu-sprout.md`); the graph itself, the
  post-sampler filters and the PBR draw path remain CPU/host-side. `worker_count`
  is still the graph parallelism control.
- Subgraphs are supplied by the host (`ExecutionContext::subgraphs`); there is no
  graph asset registry yet.
- Runtime cell payloads are regenerated, not persisted. A cooked cache and
  per-cell save are future work.
- HLOD proxies in the sample are metadata plus a coarse canopy blob; the
  renderer lane still owns real proxy mesh cooking.
- The editor panel edits parameters and input slots, not a free-form node canvas.

## Sources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was
modified. A two-room split was used in the sense that behaviour notes and
public-algorithm descriptions drove the implementation; no source code, names,
node names, shader code, or serialization layouts were copied. The reader and
implementer were the same agent, so this is a documented partial clean-room, not
an independent-room claim.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Plugins/PCG/Source/PCG/Private/Elements/PCGSurfaceSampler.cpp:80-108` | Cell size is derived from points-per-area and extents; `InnerCellSize = CellRemainder * Looseness`; jitter only fills the inner cell. Our `spacing`/`jitter` and world-anchored lattice follow the same idea. |
| `.../PCGSurfaceSampler.cpp:283-299` | Each cell seeds a stream from `(seed, cell x, cell y)` and draws chance + X/Y jitter from it. This drove our per-cell `stream_seed` tuple. |
| `.../PCGSurfaceSampler.cpp:321-349` | Output points carry steepness and a per-point seed taken from the stream state. Our `slope` attribute and `Point::seed` mirror that contract. |
| `.../Elements/PCGDensityFilter.cpp:30-60` | Inclusive lower/upper bounds, optional invert, optional normalize remap `1/(max-min)`. Our density filter uses the same rule. |
| `.../PCGDensityFilter.cpp:114-130` | Filtering copies surviving points and remaps density during the write pass. Our filter preserves attributes by compacting whole columns. |
| `.../Elements/PCGTransformPoints.cpp:58-70` | Offset/rotation/scale min-max parameters and a recompute-seed switch. |
| `.../PCGTransformPoints.cpp:170-191` | One random stream per point derived from the base seed and the point seed; independent offset/rotation/scale draws. Our per-point `stream_seed(seed,node,stream,index)` does the same. |
| `.../Elements/PCGSelfPruning.cpp:34-83` | Two pruning orders (large-to-small, small-to-large) with an optional randomized tie-break on point seeds. Our `mode` and seed tie-break follow it. |
| `.../PCGSelfPruning.cpp:142-154` | Accepted points are marked, then an octree bounds query marks overlapping candidates excluded. Our uniform spatial hash performs the same rejection. |
| `.../Elements/PCGVolumeSampler.cpp:63-97` | Voxel size converts bounds to min/max indices per axis with overflow and memory checks before generation. Our volume sampler clamps the grid to `max_points`. |
| `.../Elements/PCGSplineSampler.cpp` | Arc-length sampling along spline segments with distance/tangent context; our spline sampler uses polyline arc length and writes `distance`. |
| `.../Graph/PCGGraphCache.cpp:223-297` | Cache key is `(element, dependencies CRC)`; hits return the stored collection and misses insert after execution. Our cache key adds graph content hash, seed and cell bounds. |
| `.../RuntimeGen/PCGRuntimeGenScheduler.cpp:132-151` | Runtime generation is ticked on a period, with every-frame ticks while work is pending until idle. Our `pump` runs each update and stops when no results are ready. |
| `.../RuntimeGen/PCGRuntimeGenScheduler.cpp:481-487` | The scheduler deliberately limits cleanup/generation work by a time budget and resumes next frame. Our main-thread commit budget and `budget_skips` counter follow that shape. |
| `resources/UnrealEngine/.../PCG/Public/Data/PCGPointData.h:94-111` | Point data exposes transform, density, bounds and seed value ranges. Our `Point` fields and column attributes cover the same authoring data. |
| `resources/UnrealEngine/.../PCG/Private/PCGGraph.cpp:57-60` | A console switch prevents graph connections that create cycles. Our `Graph::validate` rejects cycles and self-connections. |
| `resources/UnrealEngine/.../PCG/Private/PCGSubgraph.cpp` | Subgraphs are graphs executed as nodes with a depth guard; our subgraph node is host-provided and depth-limited to 6. |
| `.../Elements/PCGStaticMeshSpawner.cpp:43-73` | Spawners separate mesh selection from instance packing, so the point stream is independent of the output representation. Our spawner consumes points and emits packed `Instance` records. |
| `resources/UnrealEngine/Engine/Plugins/PCG/Source/PCGEditor/Private/Widgets/SPCGEditorGraphNodePalette.cpp` | Graph authoring exposes a node palette plus a details view for the selected node. Our panel lists nodes, an add-node combo, input slots and parameters. |
| `docs/landscape-foliage.md` | The existing 1 km terrain, foliage cell/range contract and 50k budget are reused by the demo ground; Sprout instances use a separate buffer and ECS bridge. |
| `docs/design/clean-room-policy.md` | No copying of code, names, formats or comments; "Sources read" and a partial two-room statement are required. |
