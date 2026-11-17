---
title: "Mosaic actor meshes and cooked HLOD proxies"
---
# Mosaic actor meshes and cooked HLOD proxies

Status: shipped. Streamed actors draw their authored cooked `.kmesh` instead of
a unit box, and a cell that hands off draws a cooked HLOD proxy instead of the
cached footprint block. Both paths keep the existing per-bucket instanced draw:
one bucket is one `(layer, mesh, material, primitive)` tuple and costs one
opaque draw plus one shadow draw per cascade. A missing product falls back to
the previous box path; nothing is faked.

Acceptance capture (1280x720, 4 x 4 km demo world, 40 demo actors per cell,
camera over the warm-streamed ring; amber/cyan authored obelisks with baked
shadows and blue-grey cooked HLOD frustums on the unloaded ring):

![Mosaic actor and HLOD meshes](screenshots/mosaic-meshes.png)

## Data flow

```
WorldAsset manifest / actor files
  ActorRecord::mesh      "actors/demo_actor.kmesh"   (relative to content root)
  ActorRecord::material  "demo"                     (materials/<name>.ktex)
            │
MosaicDrawBuilder::build(partition, scene, camera)   (no GPU)
  detail: name -> ActorRecord -> cooked mesh bounds
          instance.transform = scene world matrix
          instance.bounds    = mesh AABB * world matrix
  proxy : HlodHandoff::representation(cell) == Proxy
          cell_<x>_<z>.kmesh, else shared proxy.kmesh, else box
          instance.transform = translate(cached centre) * scale(cached extent)
  └─> MosaicDrawPlan { content_root, instances[], buckets[] }
            │
GameRenderer::render(commands, camera, &plan)
  resolve_mosaic_bucket: load .kmesh / .ktex once per product
  one instanced opaque draw per bucket
  one instanced depth draw per casting bucket per cascade
```

`MosaicDrawBuilder` stays graphics-free for unit tests. It reads only the world
manifest and the `.kmesh` bounds header (through `asset::load_cooked_mesh`) and
caches the result per product path. The renderer owns GPU uploads and material
descriptor sets.

## Asset references

The world manifest has two optional trailing actor fields, so v1 manifests keep
loading:

```
actor <guid> <cell.x> <cell.z> <bounds> <class> <layers> <name> [mesh] [material]
```

`ActorRecord::mesh` is a path relative to the session content root (default
`<world>/cooked`). `ActorRecord::material` names `materials/<material>.ktex`
under the same root. Both are optional; an actor without a mesh keeps the old
minimum-detail-size box.

The one-file-per-actor metadata also carries `mesh=` / `material=` for tooling,
but the streaming runtime resolves the reference from the manifest record by
actor name.

## Mesh selection and transforms

| Actor state | Draw |
|---|---|
| `mesh` resolves to a valid cooked product | authored mesh, scene world matrix, mesh bounds transformed by it |
| `mesh` empty | unit box, `translate * scale(max(size, detail_size_m))` |
| `mesh` set but product missing/invalid | box fallback, counted in `missing_meshes` |
| cell `Full` and loaded | one detail instance per visible committed entity |
| cell `Proxy` (or `Full` but unloaded) | one proxy instance for the cell |
| cell `None` | nothing |
| proxy has `hlod/cell_<x>_<z>.kmesh` | per-cell cooked proxy |
| proxy has only `hlod/proxy.kmesh` | shared cooked proxy, one bucket for every cell |
| no HLOD product | cached-footprint box |

A cooked HLOD product is authored as a unit box centred on the origin. The
builder scales it to the cell's cached content footprint (`>= proxy_size_m`) and
translates it to the cached centre, so the handoff neither moves nor resizes the
cell. A per-cell product wins over the shared proxy; that lets one cell carry a
distinct merged mesh while the rest share one draw.

## Materials

`MosaicDrawBucket` carries the layer tint, the cooked mesh path, the cooked
material name and the submesh index. If `materials/<name>.ktex` loads, the
renderer uses it as the base colour and tints it white; otherwise the layer
palette colour is used. Mesh buckets keep the layer's rough/metal values, and
HLOD buckets use the existing coarse HLOD values. A cooked mesh with several
submeshes produces one bucket per primitive, so a bucket always maps to exactly
one instanced draw.

## Buffers and batching

- One host-visible instance buffer per bucket per frame slot, grown by powers of
  two only when the instance count exceeds the current capacity.
- The cooked mesh and material caches are keyed by product path/name and persist
  for the run. A failed product records a null entry, so it is not reopened every
  frame.
- The plan's instance and bucket vectors retain their capacity across frames.
  Cached cells reuse their footprint and mesh-resolution results; no `.kmesh` is
  decoded per frame.
- The capture frame draws 1491 instances in 6 buckets (3 detail layers + HLOD +
  2 ground tints) with 6 streamed draw calls.

## Shadows

Authored detail and HLOD buckets cast into the same instanced cascades as the
box path. Bucket bounds are the union of the instance bounds, which for the mesh
path is the transformed cooked-mesh AABB; the shadow pass culls each bucket
against each cascade frustum before drawing. Ground slabs stay non-casting. The
capture reports 6 instanced shadow-caster draws for 3 casting buckets and 2
cascades.

## Fallbacks

- Missing actor product: unit box, `mosaic_missing_meshes` increments.
- Missing HLOD product: cached-footprint box, no missing count (a cell may
  legitimately have no coarse product).
- Missing material: layer tint.
- Empty content root: every bucket draws the built-in box; the previous
  behaviour is byte-identical.
- Unreadable/corrupt `.kmesh`: logged once, box fallback.
- Unsupported HLOD `representation`: unchanged (`Full`/`Proxy`/`None`).

## Capture command

Content is generated under the world directory (never `resources/`):

```powershell
$world = Join-Path $env:TEMP 'whale-mosaic-meshes'
whale_game --headless --mosaic $world --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --mosaic-generate --mosaic-demo-content `
         --frames 4 --width 1280 --height 720 `
         --dump-frame docs/screenshots/mosaic-meshes.png --print-stats
```

`--mosaic-demo-content` writes a deterministic actor obelisk, one shared HLOD
frustum, and two 2x2 cooked materials under `<world>/cooked/`, and points every
demo actor at the actor mesh. `--mosaic-content <dir>` selects a different
content root for an authored world; the default is `<world>/cooked`.

Measured output of the command above (Debug `-O0`, 1280x720, Intel UHD):

| Metric | Value |
|---|---|
| Streamed instances uploaded | 1491 |
| Buckets (draw calls) | 6 |
| Mesh buckets | 4 (3 detail layers + HLOD) |
| Detail / proxy / ground instances | 1400 / 28 / 63 |
| Detail / proxy mesh instances | 1400 / 28 |
| Missing mesh references | 0 |
| Loaded cells / proxy cells | 35 / 28 |
| Instanced shadow-caster draws | 6 |
| Total scene draw calls | 54 (48 without Mosaic) |
| Frame time | 133.8 ms mean over 4 captured frames (includes pipeline creation warm-up) |

The 1491 instances cost the same 6 draw calls as the box path because the demo
content uses one actor mesh per layer and one shared HLOD mesh. A per-cell HLOD
product set produces one HLOD bucket per distinct product, so the cost is
bounded by distinct products, not by cell count.

## Tests

`tests/unit/game/test_mosaic_draw.cpp` (graphics-free) adds:

- `mosaic_draw_uses_authored_actor_mesh_and_transform` - mesh vs box selection,
  mesh/material bucket identity, scene world matrix and transformed bounds;
- `mosaic_draw_missing_actor_mesh_falls_back_to_box` - missing product keeps the
  minimum-detail-size box and reports `missing_meshes`;
- `mosaic_draw_hlod_handoff_uses_cooked_proxy_mesh` - detail -> cooked proxy on
  unload, cached footprint centre/extent and per-cell product path;
- `mosaic_draw_hlod_mesh_falls_back_to_box_without_product` - no HLOD product
  keeps the box without a false missing count;
- `mosaic_draw_authored_buckets_are_stable_across_rebuilds` - stable bucket
  order/mesh keys and instance keys;
- `mosaic_draw_authored_instances_keep_bucket_bounds_and_shadow_flags` - bucket
  AABB covers every instance and shadow counts/flags match.

`tests/unit/game/test_mosaic_draw_frame.cpp` now generates the cooked demo
content and asserts `mosaic_mesh_buckets > 0`, `mosaic_detail_mesh > 0`,
`mosaic_proxy_mesh > 0` and `mosaic_missing_meshes == 0`, in addition to the
existing PNG/stat checks.

## Limits

- A distinct per-cell HLOD product costs its own bucket and draw; the shared
  `proxy.kmesh` path is the cheap default.
- The handoff still swaps at the dominant fade weight; per-instance opacity or
  dithered cross-fade is open.
- Material products are base colour only. Normal/ORM/emissive cooked material
  channels and per-submesh material assignment are follow-ups.
- Instance buffers upload every frame; a residency-stable fast path can skip
  unchanged buckets.

## Resources read (read-only; contracts and technique only)

No code, names, or formats were copied. The two-room split was not needed for
these files: the implementation reads the public contracts in this repository
plus the technique below.

| Source | Lines | What informed this design |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 1528, 1533, 1675, 1696 | HLOD grid naming, cell assignment/population, and the per-cell HLOD flag that the renderer-facing representation mirrors. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionSubsystem.cpp` | 85, 109 | Streaming-state update precedes drawing; the cell add/remove boundary is where a proxy replaces detail. |
| `resources/WickedEngine/WickedEngine/wiScene.cpp` | 113, 124, 137, 279 | Instance array sized from object content and grown by doubling, with inactive slots cleared. |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | 385, 393, 417 | Visibility update feeds the render path's scene draw list. |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/mesh_storage.cpp` | 1560, 1577, 1700, 2154 | Multimesh allocation, instance-count query, and bulk instance upload as the batching model. |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/Mesh/MeshInstanceManager.cpp` | 15, 31, 43 | Group-keyed instance registration and handle-based removal; one group per material bucket. |
