---
title: "Landscape and foliage (R7)"
---
# Landscape and foliage (R7)

Status: implementation, lane `r7-landscape-foliage` (base `f682db7`). Scope: heightfield
terrain chunks, four-layer splat material, instanced foliage with density and culling, an
editor paint stub, and the 1 km / 50k / 720p budget gate. No UE API, format or shader
compatibility is used.

## Data model

| Item | Contract | File |
|---|---|---|
| Heightfield | paged 65 x 65 `f32` height pages, mip hierarchy, LRU residency | `engine/core/include/whale/terrain/PagedHeightfield.h` |
| Terrain sampling | one world-space height/normal/raycast path shared by render/mesh, collision and nav | same; `docs/terrain-heightfield.md` |
| LOD | screen-error quadtree over the page grid, shared edge samples + skirts | `engine/renderer/src/Landscape.cpp` |
| Chunk | 64 m tile, 32 quads at LOD 0, shared samples on every border | same |
| Splat | four RGBA8-normalized weights per height sample | same |
| Terrain vertex | 48 B: position, normal, uv, normalized 4-layer splat | `TerrainVertex` |
| Chunk LOD | step 1/2/4/8, vertical skirt around the perimeter | `build_chunk_mesh` |
| Landscape material | 160 B std140 block with four tints and PBR parameters | `LandscapeMaterialUniforms` |
| Foliage instance | 64 B: position/scale, yaw/phase/type/seed, tint, fade/wind parameters | `FoliageInstance` |
| Foliage primitive | crossed quads, 8 vertices, 12 indices | `build_foliage_quad_mesh` |
| Foliage storage | one static storage buffer; a draw's `firstInstance` selects a cell range | `FoliageField` |

A 1 km terrain is `16 x 16` chunks of 64 m with `32 x 32` quads each. The runtime height data
is now paged: 64 x 64-quad pages of 65 x 65 `f32` samples, with a mip hierarchy, an LRU page
cache and a screen-error quadtree (`docs/terrain-heightfield.md`). The legacy chunk cache is
still the foliage cell mapping and reports the same `TerrainVertex`/draw contract. Chunk
meshes and quadtree page meshes both read the same paged sampler, so adjacent same-LOD edges
are exactly watertight; mixed LOD transitions hide cracks with a height-scaled skirt.

The splat order follows WickedEngine's terrain material order: base/grass, slope/rock,
low-altitude dirt, high-altitude snow. `classify_from_heightfield` derives initial weights
from normal slope and altitude; the editor paint stub then edits weights directly.

## Splat material

`shaders/glsl/landscape.frag` samples four tinted layer textures with per-layer UV scales,
blends roughness/metallic/specular from the same weights, applies one directional light plus
a hemisphere ambient, and fades to the same fog colour as the foliage shader. The layer
weights arrive per vertex from `TerrainVertex::splat`; there is no second splat texture or
extra texture fetch in the fragment shader. `shaders/glsl/landscape.vert` only applies the
camera view-projection because positions are baked in world space.

The shader contract is asserted in `tests/unit/renderer/test_landscape.cpp`:

- `sizeof(LandscapeMaterialUniforms) == 160`, offsets `0/64/128/144`.
- `sizeof(TerrainVertex) == 48`, splat at offset 32.
- `sizeof(FoliageInstance) == 64`, tint at 32, params at 48.

## Foliage instancing and culling

Foliage is scattered into asset-defined types (grass, bush, tree, flower). Each type carries
a density per 100 m², a scale range, a preferred splat layer and threshold, a maximum slope,
a wind strength and a cull distance. Scatter is a deterministic jittered grid; the target
count is reached with an even stride over the generated candidates, which keeps spatial
coverage instead of truncating the last terrain rows. Default settings produce exactly
50,000 instances on the 1 km demo terrain.

Instances are sorted by cell and type, then grouped into contiguous per-cell ranges. The
runtime cull rejects ranges by frustum, distance and a coarse per-cell density selector. Each
surviving range becomes one `draw_indexed` call with `firstInstance = range.first_instance`
and `instance_count = range.instance_count`. The vertex shader reads the 64 B instance record
through `gl_InstanceIndex`, rotates the crossed quads by yaw, applies scale, sway and tint,
and fades with distance. Draw calls are therefore bounded by the number of visible cells, not
by the instance count.

Density has two levels:

- build-time `density_per_100m2` and `density_scale` control how many candidates are scattered;
- runtime `FoliageField::cull(..., density_scale)` can thin whole cells without breaking the
  contiguous ranges used by instancing.

## Editor paint stub

`LandscapeEditSession` is the data path E6 can wrap in brush UI:

- `begin_stroke()` snapshots the complete heightfield and splat map (bounded undo stack, default
  eight strokes);
- `sculpt()` applies a smooth radial height delta with a configurable strength;
- `paint()` calls `SplatMap::paint_weight`, which keeps every texel normalized;
- `end_stroke()` discards a no-op snapshot, otherwise increments the stroke count;
- `undo()` restores both maps byte-for-byte.

The tests assert an exact restore of heights and RGBA8 weights, and that an out-of-bounds
stroke is discarded.

## Budgets and gate

`LandscapeBudget` expresses The feature gate as data volume and draw-call limits so it can be
checked headlessly; the M28 harness owns wall-clock measurements.

| Budget | Limit |
|---|---:|
| Terrain footprint | 1 km × 1 km |
| Terrain triangles (all chunks, LOD 0, with skirts) | 589,824 ≤ 900,000 |
| Foliage instances | 50,000 |
| Visible draw calls | ≤ 400 |
| CPU foliage cull | ≤ 16 ms (test guard; typical is far lower) |

The sample `whale_landscape` renders the 1 km terrain and 50k foliage instances at 1280×720
with Vulkan validation enabled, culls with the live camera frustum, logs chunk/triangle/
instance/draw/cull statistics, and can write a PNG with `--dump-frame`. The M28 harness should
take the final 720p/60 measurement; This feature records GPU/pass timing only through the sample
log and the screenshot run.

## Integration notes and gaps

- The sample now uploads quadtree page meshes on demand and draws the selected LOD set per
  frame (`select_lod_nodes`). `Landscape::cull_chunks` remains as the foliage cell mapping and
  legacy chunk draw list; it is not the path the terrain renderer uses.
- Foliage types share the crossed-quad primitive and a procedural leaf mask. Per-type meshes
  and a cooked alpha card are the next step; the instance record and range contract do not
  change.
- The runtime density selector is per-cell. Per-instance density/fade is handled in the
  vertex shader through `params`, and per-instance stochastic thinning can be added without
  changing the record layout.
- Collision uses the heightfield query (`Landscape::height_at`, `normal_at`); a Jolt heightfield
  shape bridge is not part of R7 and should be added where physics consumes terrain.
- E6 should add brush preview, splat weight visualization, per-stroke region snapshots and
  scene serialization around `LandscapeEditSession`.
- The 50k instance storage buffer is device-local and static. Dynamic scatter edits need either
  a staging upload or a compute pass; both preserve the current range/draw contract.

## Sources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was modified.

| File | Concrete fact used |
|---|---|
| `resources/godot/scene/resources/3d/height_map_shape_3d.cpp` | `HeightMapShape3D` stores `map_width`, `map_depth` and a flat `Vector<real_t> map_data`; `set_map_data` rejects a size other than `width * depth`, then recomputes `min_height`/`max_height` in one pass. The debug mesh emits two triangles per grid cell from the four corner heights. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.h` | `map_data` is row-major by depth; `get_min_height()`/`get_max_height()` are separate accessors, matching the dense heightfield + extent cache in `Heightfield`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Classes/LandscapeComponent.h` | A component exposes `ComponentSizeQuads`, `SubsectionSizeQuads` (subsection+1 must be a power of two) and `NumSubsections`; height data is a `FHeightmapData { UTexture2D* Texture; }` with `HeightmapScaleBias`, and per-LOD materials are selected through `FLandscapePerLODMaterialOverride::LODIndex`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Private/Landscape.cpp` | `ForcedLOD` is clamped to `CeilLogTwo(SubsectionSizeQuads + 1) - 1` (line 820); texture size is `(SubsectionSizeQuads + 1) * NumSubsections` (line 2168); heightmap storage is compressed per subsection (line 2450). These drove the power-of-two quad tiles and per-chunk LOD range. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Classes/LandscapeGrassType.h` | `FGrassVariety` places `GrassDensity` in instances per 10 m², uses a jittered grid (`bUseGrid`/`PlacementJitter`) or Halton sequence, has `ScaleX/Y/Z` ranges, `RandomRotation`, and `StartCullDistance`/`EndCullDistance` fade-out semantics. Our `density_per_100m2`, jittered grid, scale range, random yaw, `params.x` fade start and `params.y` end distance mirror this. |
| `resources/WickedEngine/WickedEngine/wiTerrain.h` | `chunk_width = 64 + 3` with three filler vertices for LOD aprons and the grid perimeter; `MATERIAL_BASE`, `MATERIAL_SLOPE`, `MATERIAL_LOW_ALTITUDE`, `MATERIAL_HIGH_ALTITUDE` is the four-layer order. `ShaderTerrainChunk` carries `heightmap` + `materialID`, and `ShaderTerrain` stores centre chunk, chunk size, min/max height and a chunk buffer range. |
| `resources/WickedEngine/WickedEngine/wiTerrain.cpp` | `max_lod = log2(chunk_width - 3) + 1` (line 57); LOD grids step through the inner vertices (`x=1; x<chunk_width-2; x+=step`, line 88) and stitch each border with connection triangles (lines 106-183). Our perimeter skirt serves the same crack-hiding role for a CPU-built mesh. |
| `resources/WickedEngine/WickedEngine/shaders/ShaderInterop_Terrain.h` | The GPU terrain block is `alignas(16)` and contains `float3 center_chunk_pos`, `float chunk_size`, `int chunk_buffer`, `int chunk_buffer_range`, `float min_height`, `float max_height`; the chunk record has `heightmap` and `materialID`. |
| `docs/design/renderer2-spec.md` | Section 5 sets landscape at 64×64 m tiles, four splat layers, `R16Float` heightmap and one draw per tile/material; foliage uses crossed quads with alpha mask, ~10k per cell and vertex wind. |
| `docs/design/editor-tools-spec.md` | E5 gate: "4-layer 512x512 terrain; 10k foliage; UI p95 at 10k entities"; landscape/foliage is late (E5) pending renderer terrain/instancing. |
