---
title: "Mosaic draw: instanced streamed cells"
---
# Mosaic draw: instanced streamed cells

Status: shipped for authored meshes, cooked HLOD proxies and merged Group-tier
blocks. A committed actor draws its cooked `.kmesh` when the world manifest
names one, otherwise the instanced unit box; a coarse cell hands off to a cooked
per-cell product when `<content_root>/hlod/cell_<x>_<z>.kmesh` or the shared
`hlod/proxy.kmesh` exists, otherwise the cached-footprint block. A Group-tier
cell is merged with the other cells of its `group_cells x group_cells` block into
one deterministic world-space product. Every path is grouped into material
buckets, casts cascaded shadows, and costs one draw per bucket. The mesh/HLOD
data flow, asset references, fallbacks and capture are detailed in
`docs/mosaic-meshes.md`.

Acceptance capture (1280x720, 4 x 4 km demo world, 40 demo actors per cell,
camera over the warm-streamed ring):

![Mosaic streamed cells](screenshots/mosaic-streamed.png)

## Data flow

```
MosaicSession (engine/game/MosaicTraversal)
   tick(player, dt) ──> Mosaic partition ──> streamed Scene (committed cells)
                                  │
                                  ├─ HlodHandoff per cell: Full / Proxy / None
                                  │
MosaicDrawBuilder::build(partition, scene, camera)   (whale_game_core, no GPU)
   │  detail instances  : authored cooked mesh + world matrix, or unit box
   │  proxy instances   : cooked HLOD product at the cached footprint, or box
   │  ground instances  : one thin slab per considered cell
   └─> MosaicDrawPlan { content_root, instances[], buckets[] }
             │
GameRenderer::render(commands, camera, &plan)
   ├─ update_mosaic: one host-visible instance buffer per bucket per frame slot
   ├─ draw_opaque  : one instanced draw per bucket
   └─ draw_shadow  : one instanced depth draw per casting bucket per cascade
```

The builder lives in `whale_game_core` and is graphics-free, so residency ->
instance-count -> bucket-mapping behaviour is unit-testable without a device.
`GameApp` calls `mosaic_draw.build(...)` every rendered frame, after the camera
is resolved, and passes `&mosaic_plan` to `GameRenderer::render`. With no
`--mosaic` the plan is never built and `render(commands, camera)` keeps the
pre-Mosaic draw path unchanged.

## Instance plan

`engine/game/include/whale/game/MosaicDraw.h`:

| Field | Meaning |
|---|---|
| `MosaicDrawInstance::transform` | mesh local space -> world. Authored actors use the scene world matrix; boxes use `translate * scale`. |
| `key` | stable identity (cell + actor name hash, or cell + tier for proxies/ground). Never the recycled entity handle. |
| `tier` | `Detail` (committed actor), `Proxy` (HLOD product/block), `Ground` (cell slab). |
| `bucket` | index into `MosaicDrawPlan::buckets`. |
| `bounds` | world AABB used for cascade culling and the renderer's bucket bounds. For a mesh this is the transformed cooked-mesh AABB. |

Buckets are keyed by `(label, mesh, material, primitive)`. The label is the
streamed entity's first data layer (`Default`, `Gameplay`, `Audio`, ...) or the
synthetic `HLOD` / `CellGround` / `CellGroundAlt`. Two actors on the same layer
but different cooked meshes therefore split into different buckets/draws; all
ground slabs stay on the box path. Each bucket carries one base colour,
roughness and metallic value; the colour palette is deterministic per layer
name. A cooked material replaces the base colour when
`<content_root>/materials/<material>.ktex` exists. Two ground tints alternate by
cell parity so the streamed cell grid is visible in the capture and a cell seam
is legible.

`MosaicDrawPlan::content_root` carries the cooked content root. Bucket mesh
paths are relative to it; an empty root keeps every bucket on the built-in box.
The plan also reports `detail_mesh_instances`, `proxy_mesh_instances`,
`mesh_buckets` and `missing_meshes` for tests and the stats line.

Sizing rules (from `MosaicDrawConfig`):

- an authored detail mesh keeps its cooked bounds and the actor's scene
  transform; it is not inflated to the minimum box size;
- detail box edge is `max(authored unit-box size, 6 m)` only on the fallback
  path: the demo actor is a 1 m box, which is not readable at a 200-600 m view;
- HLOD proxy edge is at least 24 m and uses the cell's cached content footprint
  as its centre, so the proxy replaces the detail geometry in place. A cooked
  HLOD product is a unit box around the origin, scaled to that footprint;
- a cell with no cached content falls back to a 24 x 8 m block at the cell
  centre;
- ground slabs are `cell_size x 1 m x cell_size` with the top on the cell's
  content floor (0 for an empty cell), and never cast shadows.

## Group-tier merged proxies

- classify_cell returns Group when the cell is not resident and
  Mosaic::lod_level(cell) == CellLod::Group (beyond lod_coarse_distance_m
  but inside the streaming HLOD radius).
- One proxy per group_cells x group_cells block. Sources are the retained
  resident mesh snapshots first, then the per-cell coarse HLOD products; they are
  sorted by identity/mesh/material/transform, merged in world space, and
  content-addressed at <content_root>/hlod/groups/group_<hash>.kmesh.
- Only the source LOD0 range is merged. A cooked v2 mesh appends LOD1..N after LOD0 in the same
  arrays; merging every level would overlap copies of the geometry in one submesh. A legacy mesh
  without a LOD chain contributes its whole array.
- The merged product uses one material (hlod_material), one submesh, and its
  bounds are the exact AABB of the transformed vertices (identity instance
  transform). Equal sources in equal order produce the same hash and bytes.
- Budgets: group_build_budget new products per build, group_cache_cap cached
  products and group_cache_bytes retained vertex/index bytes. A deferred or
  empty block uses the shared <hlod>/proxy.kmesh (or the footprint box) for
  that frame; products are evicted LRU.
- MosaicDrawStats reports built/hit/skipped/empty, cached products/bytes and
  lifetime totals; GameApp logs them per frame.
- The renderer retires a Mosaic bucket after 120 updates with no instances and then
  releases every cooked mesh/texture no live bucket references, so a long traversal
  visits new content-addressed keys without growing `mosaic_buckets`,
  `mosaic_meshes` or `mosaic_textures` for the process lifetime.
- Products are written at runtime under <content_root>/hlod/groups; a read-only
  content root cannot build a group and uses the shared proxy for that frame. Files this
  builder generated are removed when their cache entry is evicted or pruned; a pre-existing or
  foreign content-addressed file is never deleted.
- Limits: one material per group, CPU merge, and only retained resident/coarse
  sources (no authored per-group HLOD layers). v2 exposes opt-in vertex welding
  through `MeshMergeOptions::weld_vertices` (default off for byte-identical v1
  products); it collapses only fully identical attributes, never merging seams
  or differing normals. Texture-atlas merge is still absent. Provenance: no
  `resources/` file was read — welding on exact vertex attributes is a generic
  mesh-optimization rule, not licensed behavior. Verified by 3 new
  `mesh_merge_welding*` / v1-identity tests (11/11 mesh-merge tests pass, release)
  plus `mosaic_draw_group_welding_changes_the_product_content_address`, which
  proves the option reaches the real cook path via
  `MosaicDrawConfig::weld_group_vertices` (23/23 mosaic-draw tests pass).
- Authored group proxy (opt-in): `MosaicDrawConfig::authored_group_hlod` prefers
  `<content_root>/<authored_group_directory>/group_<x>_<z>.kmesh` over the
  deterministic merged product. The authored file is never deleted on eviction
  (only builder-generated files are), and its content address includes the
  authored path plus the resident source key. `mosaic_draw_authored_group_hlod_overrides_merged_product`
  verifies the override, topology and path. This is an authored per-group layer;
  there is still no texture-atlas material binding for it.
- Texture atlas (foundation): `asset::build_texture_atlas()` packs RGBA8 mip-0
  rectangles with deterministic shelf order and a derived mip chain, exposes UV
  rects per source, and trims to the real bounds. Measured utilisation: 62.7% (4
  textures), 71.6% (16), 80.2% (64). Provenance: no `resources/` file was read —
  shelf packing and box downsampling are generic. v2 also packs block-compressed
  formats (BC7/BC5/ASTC) with block-aligned rectangles and byte-exact whole-block
  copies; compressed chains are capped at four levels because lower mips cannot
  be synthesized without decoding. Tests cover exact pixels, mip consistency,
  BC7 block copies and rejection of incompatible sources. The HLOD material path
  now has a mesh-level consumer: `MeshMergeItem::uv_rect` (identity by default,
  so v1 stays byte-identical) remaps source UVs into the atlas footprint during
  a group merge and hashes the rect only when non-identity. The HLOD material
  still does not bind the atlas texture automatically, so this alone does not
  reduce draw calls. v2 closes that loop: `MosaicDrawConfig::atlas_group_material` packs
  `atlas_source_textures` (or per-source `CellMeshSource::textures`) into
  `materials/<atlas_material_name>.ktex`, remaps UVs through `MeshMergeItem::uv_rect`
  before the merge, and sets the HLOD bucket's material to the atlas product, so the
  existing cooked-material binding path consumes it. A dangling-pointer bug (a growing
  `vector` invalidated atlas item addresses) was caught by this test and fixed by using
  a stable-address container.
- GPU merge primitive: `renderer::HlodGpuMerge` transforms source vertex positions
  in a compute shader (`hlod_merge.comp`) and reads them back;
  `gpu_hlod_merge_position_parity` checks every position against
  `asset::merge_meshes()` on a real (software-RHI) device. Provenance: no
  `resources/` file was read — a matrix-vector transform is generic. The CPU
  still assembles indices and transforms normals. v2 wires it into the group
  cook path: `enable_gpu_merge(device, spirv, ...)` plus `gpu_merge_hlod` routes
  `MeshMergeOptions::transform_positions` through `HlodGpuMerge`, with a CPU
  fallback when capacities are exceeded. `mosaic_draw_gpu_merge_cook_path`
  verifies real group products on a software-RHI device.

## Buffers and batching

Per bucket, per frame slot (2 slots, matching `kFramesInFlight`):

- one host-visible `BufferUsage::DynamicVertex` buffer of `Mat4` records
  (64 bytes per instance), sized to 1.5x the requested count (from a 64-instance floor) so a
  bucket that grows by a few instances does not reallocate every frame;
- the buffer is rewritten every frame from the plan, from a reusable CPU staging
  vector;
- one `renderer::Material` (identity model matrix; the shader reads the instance
  matrix instead).

The unit box mesh is shared by every box bucket; mesh buckets resolve one cooked
`renderer::Mesh` each (cached by product path, loaded once through
`upload_cooked_mesh`). One opaque draw call per non-empty bucket:

```
bind pipeline (instanced PBR)
bind set 0 camera, set 2 IBL, set 1 bucket material, set 3 shadow
mesh.bind            // vertex buffer binding 0
bind instance buffer // vertex buffer binding 1
draw_indexed(index_count, instance_count)
```

`rhi::PipelineDesc` gained `instance_attributes` + `instance_stride`; the Vulkan
backend adds a second vertex binding at index 1 with
`VK_VERTEX_INPUT_RATE_INSTANCE`. `renderer::Mesh::draw_instanced()` is the new
draw entry point. No per-actor draw call is ever issued: the stress capture
draws 1491 instances with 6 draws.

Shaders (`shaders/glsl/pbr.vert`, `shaders/glsl/shadow_depth.vert`) gained an
`INSTANCED` variant compiled with `-DINSTANCED=1`:

- locations 6-9 are the four `mat4` columns, input rate INSTANCE;
- the instance matrix replaces `material.model` / `material.prev_model` (streamed
  cells are static, so the current matrix is also the previous one and motion
  vectors are zero);
- the normal matrix is rebuilt in the shader as the instance basis divided by
  its per-axis scale (translate * scale, no shear).

Built SPIR-V: `pbr_instanced.vert.spv`, `shadow_depth_instanced.vert.spv`.
Other samples keep using `pbr.vert.spv` / `shadow_depth.vert.spv` untouched.

Shader validation matrix (`glslangValidator -V --target-env vulkan1.2`, Vulkan SDK
1.4.363.0; all exit 0):

| Module | Defines |
|---|---|
| `pbr.vert` | none |
| `pbr_skinned.vert` | `SKINNING=1` |
| `pbr_instanced.vert` | `INSTANCED=1` |
| `shadow_depth.vert` | none |
| `shadow_depth_skinned.vert` | `SKINNING=1` |
| `shadow_depth_umbra_skinned.vert` | `UMBRA=1 SKINNING=1` |
| `shadow_depth_instanced.vert` | `INSTANCED=1` |

## Shadows

- The shadow range is widened to 360 m while a Mosaic session is active
  (`GameRenderer::set_shadow_distance`). The courtyard default of 70 m cannot
  cover a 256 m cell.
- Each casting bucket is culled against each cascade's caster frustum using the
  bucket bounds, then drawn once with the instanced depth pipeline (front-face
  culling and the same slope bias as the per-item shadow path).
- Ground slabs set `cast_shadow = false`; detail and HLOD buckets cast.
- Shadow cost is bucket-shaped, not actor-shaped: 3 casting buckets x 2
  cascades = 6 instanced draws for the capture frame.

## Tier precedence

The builder consumes the same per-cell tier the streaming census reports. One
rule applies, highest first:

1. **Resident wins.** A cell where `Mosaic::is_loaded(cell)` is true always
   draws `Detail`. Distance, the handoff fade and `lod_fallback_for_missing`
   cannot demote it.
2. **Streaming HLOD off.** When `StreamingConfig::hlod.enabled` is false there
   is no coarse representation and a non-resident cell is culled. Resident
   cells still draw detail, which is what `--mosaic-no-hlod` proves.
3. **Census tier.** Otherwise `Mosaic::lod_level(cell)` selects the draw:

| `CellLod` | Draw |
|---|---|
| `Full` | `Detail` when resident; `Coarse` for the one-update lag before a commit becomes visible |
| `Coarse` | one per-cell proxy: cached-footprint cooked HLOD product, or box |
| `Group` | one far proxy per `group_cells x group_cells` block (default 4, matching `MosaicHlod::far_group_cells`). `MosaicDrawInstance::grouped` is true and `cell` is the block's minimum cell coordinate |
| `None` | fall back to `HlodHandoff::representation(cell)`: `Proxy` draws a per-cell proxy, `None` culls |

`MosaicDrawPlan` exposes `coarse_proxy_cells`, `group_proxy_cells` and
`group_proxy_instances`; `proxy_instances = coarse_proxy_cells +
group_proxy_instances`, while `proxy_cells = coarse_proxy_cells +
group_proxy_cells`. The Group block is the union of its member footprints, so
it never grows over a loaded neighbour.

`MosaicDrawBuilder` caches each cell's content footprint while it is resident
and reuses it for the proxy, so a cell hands off detail -> block without moving
and the transform stays identical across frames. The handoff still carries the
0.35 s / 0.25 s proxy fade, but the forward material has no per-instance opacity,
so the plan swaps at the dominant representation (detail wins ties). Per-instance
opacity or dithered cross-fade is a follow-up.

Ring cells that were never resident (the HLOD ring is wider than the load ring)
also draw a proxy block, so the unloaded ring keeps a coarse representation.

## Cache bounds

Three maps back the builder:

- `content_` is keyed by cell and pruned to the current draw ring at the end of
  every `build()`;
- `hlod_meshes_` is keyed by cell, pruned by the same ring; a cell's product
  lookup is cached only while the cell is inside the represented ring;
- `mesh_bounds_` is keyed by cooked product path, so it is bounded by the number
  of distinct products, not by traversal length.

`cached_content_count()`, `cached_hlod_mesh_count()` and
`cached_mesh_bounds_count()` expose the occupancy for the long-traversal test.
A world with thousands of distinct per-cell HLOD products pays one bounds entry
per product by design; the shared `hlod/proxy.kmesh` keeps that cache at one.

## Frame capture

`whale_game` now accepts `--dump-frame <png>` (alias of `--screenshot`) and, when a
capture is requested, runs the windowed render path with a hidden window instead
of stopping after the headless traversal. The HUD is disabled for the capture.

```powershell
$world = Join-Path $env:TEMP 'whale-mosaic-smoke'
whale_game --headless --mosaic $world --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --frames 4 --width 1280 --height 720 `
         --dump-frame docs/screenshots/mosaic-streamed.png --print-stats
```

Before the first captured frame the capture path drives the streaming viewer
from the world centre in 30 half-second / 40 m steps (with a blocking commit per
step). That fills the ring ahead of the viewer and leaves the cells behind it in
the proxy state, which is what makes the unload ring visible in a single shot.

Measured output of the command above (Debug `-O0`, 1280x720, Intel UHD):

| Metric | Value |
|---|---|
| Streamed instances uploaded | 1491 |
| Buckets (draw calls) | 6 |
| Detail / proxy / ground instances | 1400 / 28 / 63 |
| Loaded cells / proxy cells | 35 / 28 |
| Instanced shadow-caster draws | 6 |
| Total scene draw calls | 54 (48 without Mosaic) |
| Frame time | 145.4 ms first captured frame (includes pipeline creation), 55 ms mean over 20 frames |
| Baseline frame time (courtyard, 20 frames) | 65 ms mean |

The 20-frame means are within run-to-run noise: 1491 instances cost +6 draw
calls and no measurable frame-time delta in this Debug build.

A 30-frame windowed run (8 demo actors per cell, player at the world origin)
reports 113 instances, 5 buckets, 5 streamed draws, 4 shadow-caster draws and 53
total draw calls, so the normal third-person path behaves the same way.

The authored-mesh capture (`docs/screenshots/mosaic-meshes.png`) uses the same
smoke world plus `--mosaic-demo-content`; its command, measured counts and
asset conventions are in `docs/mosaic-meshes.md`.

### LOD-tier validation captures

Two 1280x720 captures use the cooked demo content and Vulkan validation. Both
logs report `validation=true` and contain no VUID or validation-error lines.
`--mosaic-no-hlod` sets `StreamingConfig::hlod.enabled = false`.

```powershell
$world = Join-Path $env:TEMP 'whale-mosaic-draw-lod'
whale_game --headless --mosaic $world --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --mosaic-demo-content --frames 4 `
         --width 1280 --height 720 --validation --mosaic-census-frame 5 `
         --dump-frame docs/screenshots/mosaic-draw-lod.png --print-stats

whale_game --headless --mosaic $world --mosaic-world-size 4096 --mosaic-cell-size 256 `
         --mosaic-actors-per-cell 40 --mosaic-demo-content --mosaic-no-hlod --frames 4 `
         --width 1280 --height 720 --validation --mosaic-census-frame 5 `
         --dump-frame docs/screenshots/mosaic-draw-lod-no-hlod.png --print-stats
```

| Metric | HLOD on | HLOD off |
|---|---|---|
| Image | `mosaic-draw-lod.png` (1280x720, 200,009 B) | `mosaic-draw-lod-no-hlod.png` (1280x720, 195,259 B) |
| Detail / proxy / ground instances | 1400 / 27 / 63 | 1400 / 0 / 35 |
| Loaded / proxy cells | 35 / 28 | 35 / 0 |
| Coarse cells | 25 | 0 |
| Group cells / blocks | 3 / 2 | 0 / 0 |
| Group products built / hit / empty | 0 / 0 / 2 | 0 / 0 / 0 |
| Buckets / streamed draws | 6 / 6 | 5 / 5 |
| Shadow-caster draws | 6 | 4 |
| `lod tiers:` log | `hlod on` | `hlod off` |

The HLOD-on frame exercises all three tiers: 25 per-cell coarse proxies plus 2
Group block instances covering 3 Group cells. With HLOD off, the committed cells
and their actor meshes remain (1400 detail instances) while every non-resident
proxy disappears.

The static demo capture never loads the far Group blocks, so they have no retained
resident sources and take the shared-proxy fallback (`group_empty=2`). The merge
and cache path is covered by
`mosaic_draw_group_product_merges_retained_sources_and_caches`, which warms the
ring at the centre and then moves the viewer so the previous ring hands off to
the Group tier with its meshes retained.

## Tests

`tests/unit/game/test_mosaic_draw.cpp` (graphics-free):

- `mosaic_draw_instances_match_committed_cells` - detail instances equal the
  resident entity count, ground slabs equal the represented ring cells, proxy
  instances equal the non-resident ring cells;
- `mosaic_draw_transforms_are_stable_across_frames` - rebuilding after three
  ticks with no churn keeps every instance key and its 16 matrix elements;
- `mosaic_draw_hlod_handoff_swaps_detail_for_proxy` - unloading a cell replaces
  its detail instances with one proxy block centred on the cached footprint;
- `mosaic_draw_unload_removes_instances` - a cell that leaves the HLOD ring has
  no instance of any tier;
- `mosaic_draw_bucket_counts_match_cell_layers` - per-layer bucket counts equal
  the independently scanned entity layers, and `HLOD` / ground buckets match
  their instance counts;
- `mosaic_draw_disabled_plan_is_empty`, `mosaic_draw_keys_are_cell_and_tier_specific`
  and a 4 km smoke-world traversal check;
- authored mesh vs box selection, mesh transform/bounds, missing-mesh fallback,
  cooked HLOD swap, shared-HLOD/no-product fallback, stable bucket/mesh keys,
  bucket bounds and shadow flags (`docs/mosaic-meshes.md`);
- `mosaic_draw_hlod_disabled_keeps_resident_detail` - with streaming HLOD off,
  every resident cell still draws detail and no proxy is emitted;
- `mosaic_draw_lod_coarse_distance_selects_proxy_tier` - a wide
  `lod_coarse_distance_m` keeps every non-resident cell on `Coarse`, while a 1 m
  breakpoint moves the same ring to `Group` and merges it into fewer instances;
- `mosaic_draw_group_product_merges_retained_sources_and_caches` - a Group
  block whose cells were resident and then handed off merges their retained
  meshes and reuses the content-addressed product on the next build;
- `mosaic_draw_group_cache_respects_the_count_and_byte_caps` - the in-memory
  product table never exceeds `group_cache_cap`, and the product used this frame
  survives even when it alone exceeds `group_cache_bytes`;
- `mosaic_draw_group_without_sources_uses_the_shared_fallback` - a Group block
  with no retained/coarse sources never merges and falls back to the shared
  proxy;
- `mosaic_draw_caches_are_bounded_by_the_ring` - a 16-position traversal never
  exceeds the draw ring in `content_`/`hlod_meshes_`, and product bounds stay at
  the two distinct cooked products.

`tests/unit/game/test_mosaic_draw_frame.cpp` (graphics lane) spawns `whale_game`
on the 4 km smoke world and asserts the stats line reports non-zero
`mosaic_instances` / `mosaic_draws` and that the 640x360 PNG has more than 64
distinct colours. It skips when no Vulkan device is available.

## Limits

- A distinct per-cell HLOD product costs its own bucket/draw. A shared
  `hlod/proxy.kmesh` collapses every proxy cell into one bucket; content that
  needs unique merged geometry pays per product (`docs/mosaic-meshes.md`).
- Cooked material support is base-colour only; normal/ORM/emissive channels and
  per-submesh material assignment are follow-ups.
- No per-instance opacity for the 0.1-0.35 s handoff fade; the swap is at the
  dominant weight.
- Instance buffers are rebuilt every frame. A streamed world with a stable
  residency set could upload only on change; the plan already has stable keys.
  Cooked mesh bounds are cached per product and are not decoded per frame.

## Resources read (read-only; contracts and technique only)

| Source | Lines | What informed this design |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 1528, 1533, 1674 | HLOD grid naming, cell name derivation, and per-cell actor-instance population. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionSubsystem.cpp` | 85, 109 | Streaming-state update as the world-facing step that precedes drawing. |
| `resources/WickedEngine/WickedEngine/wiScene.cpp` | 113, 124, 137, 279 | One mapped instance array sized from the object count, grown by doubling, with inactive slots cleared. |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | 802, 1768 | Render-path consumption of the scene instance array. |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/mesh_storage.cpp` | 1560, 1577, 1700, 2154 | Multimesh allocation, instance-count query, and bulk instance-buffer upload. |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/Mesh/MeshInstanceManager.cpp` | 15, 31, 43 | Group-keyed instance registration with handle-based removal (one group per material bucket). |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 1696, 2249 | Per-cell HLOD flag and runtime cell ownership; the proxy representation is selected per cell. |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | 385, 393 | Visibility update before the render path consumes the instance list. |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/mesh_storage.cpp` | 1577, 1700 | Multimesh instance stride/format and bulk upload. |
