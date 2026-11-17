---
title: "GPU-driven culling and shadow cache (lane E)"
---
# GPU-driven culling and shadow cache (lane E)

Lane E is the "reduce the CPU's say in what gets drawn" lane: Hi-Z occlusion, multi-draw indirect, and
the caches that let a shadow system skip work. This file records what landed, what it was modelled on,
and what is still missing.

Reference material read in `resources/` before writing any of this:

| Source | What was taken |
| --- | --- |
| `UnrealEngine/Engine/Source/Runtime/Renderer/Private/HZB.{h,cpp}` | The pyramid is two numbers per texel (closest/farthest) and the occlusion question is asked against the *farthest* lane. Albedo lanes and sampler plumbing were not copied - Whale's pyramid is a storage buffer of `vec2`, not a texture. |
| `UnrealEngine/.../InstanceCulling/InstanceCullingContext.cpp` | The shape of the CPU-side cull context: per-item table, per-view frustum data, compacted draw args, and the rule that a cull pass is judged by "did the draw count drop" rather than by pixels. |
| `UnrealEngine/.../ShadowSetup.cpp` (`GetSplitDistance`, `ComputeAccumulatedScale`, `TryToCacheShadowMap`) | Cascade splitting is a geometric series with an exponent, and a shadow map is only redrawn when its content changed. `GetSplitDistance` was not ported: `whale_core/math/ShadowCascade.h` already had a log/uniform split, and the cache layer is where the win is. |
| `o3de/Gems/Atom/Feature/Common/Code/Source/CoreLights/ShadowmapAtlas.{h,cpp}` | Power-of-two placement in an image array: a map of half the base size occupies one quadrant of a slice, and the packing is a buddy split. Whale's packer uses the same decomposition with its own bookkeeping (a free-square list per slice) and adds frame-to-frame stability, which that implementation does not have. |
| `godot/servers/rendering/renderer_scene_occlusion_cull.{h,cpp}` | Godot's HZ buffer is CPU-rasterised, so only its *policy* was useful: an occluder list that is refreshed independently of the render pass, and "unknown" always resolving to visible. |

## E1 - Shadow tile packer (`cluster/ShadowTilePacker`)

`ShadowTilePacker` places power-of-two square shadow maps into a `base x base` image array with `slices`
slices. The atlas is decomposed into a free-square list per slice; allocating takes the smallest free
square that fits and splits the remainder into three siblings (buddy split), so four 1024 maps fill a
2048 slice exactly and a 2048 map still fits a fresh slice.

Two properties matter more than packing density:

- **Stability.** A `(key, size)` that repeats gets the *same origin* as last frame, reported through
  `ShadowTilePlacement::reused`. That is what turns the atlas into a cache: the caster pass can skip a
  map whose square did not move. `stale()` is the inverse and is what the renderer keys its pass list
  on.
- **Determinism.** Best-fit ties break on `(slice, y, x)`, and eviction takes the least-recently
  requested placement that can still make room. The same request sequence produces the same atlas, so
  the frame hashes stay stable.

Eviction is preferred over a rejected request: an atlas that silently drops a light is worse than one
that re-renders a map. A request is only rejected for an unusable size (not a power of two, below
`kShadowAtlasMinTile`, above the base size) or when nothing evictable can help.

Gates (`tests/unit/renderer/test_shadow_tile_packer.cpp`): four 1024 tiles pack into one slice without
overlap and the fifth evicts; a repeated key keeps its origin and is flagged `reused`; a size change is
`stale`; eviction picks the oldest and only within the size class that helps; invalid sizes and atlas
over-capacity are rejected; a frame boundary returns every freed square.

Not wired yet: nothing renders into the atlas. `cluster/ShadowAtlas.{h,cpp}` still owns the older
fixed-cell allocator used for local light faces; the two will merge when the local shadow pass is
rewritten on top of the packer.

## E2 - Hi-Z occlusion test (`cull/HizOcclusion`)

`hiz_project_bounds()` projects a world AABB to a mip-0 texel rectangle. It is pessimistic by
construction: the rectangle is the covering rectangle of the eight projected corners, clamped to the
viewport and grown by a `padding` argument, and the call *fails* (caller must keep the draw) when a
corner is at or behind the eye, when the box is entirely outside the viewport, when any corner is
non-finite, or when the box is entirely outside the depth range.

`hiz_rect_occluded()` walks the pyramid. It starts at the coarsest level whose texel still fits inside
the rectangle (a coarser level would answer for screen area the box does not cover), and a texel only
occludes when its `farthest` depth is nearer than the box's nearest depth. A texel with `farthest == 0`
is "nothing rendered here" and can never occlude. When a texel fails, the walk descends exactly that
texel's four children; the visited count is capped at 4096, and running out of budget returns
`PossiblyVisible` rather than guessing.

A direction bug from the older dynamic-occluder work is handled explicitly here: an orthographic
projection has `w == 1` for every corner, so "behind the eye" is only visible in the *depth*, not in
`w`. Depths are therefore clamped into `[0, 1]` after the range test, so a box poking through the near
plane cannot make the comparison optimistic.

Gates (`tests/unit/renderer/test_hiz_occlusion.cpp`): fully-covered rectangle is occluded; empty texels
never occlude; partial coverage descends and stays visible; projection is conservative at the edges and
grows with padding; projection rejects behind-eye, off-screen, degenerate and zero-size targets; the
combined helper agrees with its two halves.

Not wired yet: no pass builds this pyramid for the general scene path (`StrataHzbPass` builds one for
Strata, with an incompatible half-resolution layout). The next step is a scene-level `hiz_build.comp`
that consumes the opaque depth attachment and stores the two-lane pyramid in a storage buffer this
tester can read back.

## E3 - Cascade shadow cache (`cull/CascadeCache`)

`CascadeCache` decides whether a cascade has to be drawn again. A cascade is redrawn when

- the light direction changed by more than `light_angle_threshold` radians (default 0.05 degrees),
- the snapped cascade centre moved more than `texel_threshold` texels (default 0.5),
- the caster set changed (`caster_version`),
- the map resolution changed, or
- the cascade was explicitly invalidated (`invalidate()`, and a reset behaves as a first frame).

A reused verdict does **not** overwrite the cached state, so the comparison next frame is still against
what is actually inside the map. A degenerate (zero-length) light direction counts as "moved": it cannot
describe a light, and treating it as unchanged would keep a stale map forever.

`enabled == false` returns `Disabled`/render for every query, which is the off-state contract: a renderer
that never opts in draws exactly what it drew before.

Gates (`tests/unit/renderer/test_cascade_cache.cpp`): disabled always renders; an unchanged cascade is
reused and keeps its state; sub-half-texel camera motion reuses while two texels redraw; light rotation
and caster changes redraw with the right reason; resolution change and explicit invalidation work,
including "invalidate everything"; a zero direction redraws.

Not wired yet: the sample's `--freeze-cascades` flag freezes all cascades unconditionally. Replacing it
with this cache needs the snapped cascade centre and the caster version plumbed out of
`build_shadow_cascades()` and the draw list, which is the next step.

## E4 - Scene cull + indirect draw list (`cull/SceneCuller`, `shaders/glsl/scene_cull.comp`)

One compute dispatch turns a table of draw items into one compacted indirect draw list. The item table is
`SceneCullItem` (world AABB, index count / first index / vertex offset / flags, plus a caller-owned id and
material id); the pass uploads it per frame and writes

- `args_buffer()` - `VkDrawIndexedIndirectCommand` records for the survivors, for
  `vkCmdDrawIndexedIndirectCount`,
- `count_buffer()` - the argument count,
- `visible_buffer()` - the caller's id per survivor, in the same order.

`set_models()` fills the per-item model table the vertex stage reads, and the culler owns that buffer:
keeping it next to the argument writer is what stops the table and the item list drifting apart.

`firstInstance` carries the **item index**, not the compacted slot. That is the contract with the vertex
stage: the model matrix lives in a per-frame table indexed by item, so one multi-draw call can draw items
with different transforms without a descriptor or push-constant update per item. It also means a gate can
check the argument record field by field (see `scene_culler_gpu_writes_the_item_draw_ranges`).

An item is dropped only when it is outside every frustum plane (positive-vertex test) or when the E2
pyramid walk proves every texel it covers is behind nearer geometry. Everything the shader cannot decide
is kept:

- a box with a corner at or behind the eye plane (`clip.w <= 0`) - clipping it properly needs a full
  frustum clip, and skipping just that corner would shrink the rectangle and let the box be rejected
  against geometry it actually covers; the first version did exactly that and a copy of the defect is now
  a gate (`scene_culler_gpu_keeps_a_box_around_the_eye`),
- non-finite bounds (dropped instead of drawn at the origin - they cannot be drawn meaningfully either
  way),
- a fully off-screen projection,
- a box that exhausts the 4096-visited-texel budget.

The counter is the only atomic: the shader reserves a slot, then fills it, so a lost race can never write
past the argument buffer. The host still clamps the count, and `set_items()` **rejects** an over-capacity
list rather than truncating it - a scene that silently loses its last items looks like a culling bug
forever.

The item record is 64 bytes: four aligned vectors. The CPU-side struct is friendly (a `Vec3` AABB and six
`u32`s) and `set_items()` packs it; reading a padded `vec3` AABB as 12 bytes instead of 16 shifts every
field by one and looks exactly like a cull bug. The first device run of these gates failed that way, which
is why the packing step has a `static_assert(sizeof(GpuItem) == 64)`.

Gates (`tests/unit/renderer/test_scene_culler_gpu.cpp`): device and CPU reference agree on a wall scene
(items behind the wall go, the item in front stays); without a pyramid nothing is dropped for occlusion
and an off-frustum item still is; a box around the eye survives; the argument record carries the item's
index/vertex ranges with `instanceCount == 1` and `firstInstance == item index`; zero capacity fails the
constructor instead of scanning a null handle.

Not wired into the sample yet: the general mesh path still issues one draw per item, and the shadow
cascade pass still loops items. Both need the same two things - a shadow/forward vertex stage that reads
its model from the per-item buffer, and a shared vertex/index arena so that different meshes can live in
one indirect call (without an arena MDI can only merge items of the same mesh). Strata already shows the
per-instance slot mechanism in `strata_geometry.vert`.

## E5 - Geometry arena (`cull/GeometryArena`)

MDI cannot merge items that live in different vertex or index buffers. The sample uploads one buffer per
mesh, so in practice the limit is not the cull shader but the buffers: a batch could only ever hold items
of a single mesh. `arena_plan()` is the layout half of the fix - it packs a mesh list into one vertex arena
and one index arena and reports each mesh's slice.

- **One vertex format per arena.** `ArenaLimits::vertex_stride` is the arena's stride and a mesh with any
  other stride is rejected. This is not laziness: a pipeline's vertex input layout is fixed for the whole
  indirect call, so meshes of different strides can never be merged however the offsets are chosen.
- **Content-addressed sharing.** A mesh whose `content_hash`, vertex count, index count and index width all
  match an already-packed mesh reuses its region and is marked `shared`. Sharing on the hash alone is not
  allowed - a mesh with the same content hash but fewer indices would draw indices it does not own, and
  that is a gate.
- **Whole-vertex alignment.** `vertex_alignment` is satisfied by rounding the *vertex index*, stepping by
  `alignment / gcd(stride, alignment)` vertices. Rounding the byte offset instead lands between two
  vertices and shifts every attribute of every later mesh.
- **Reject, do not truncate.** An empty mesh, a stride mismatch, or an overflow of either budget returns an
  error string and no entries. A silently short arena loses geometry; an error string lets the sample log
  why it fell back to per-mesh drawing.
- **Deterministic.** The same mesh list always produces the same offsets, so an unchanged frame does not
  churn the arena (and hashes stay reproducible).

Gates (`tests/unit/renderer/test_geometry_arena.cpp`): back-to-back packing and exact byte sizes; sharing
byte-identical meshes; no sharing on a partial hash match; whole-vertex 16-byte alignment over a 24-byte
stride; stride mismatch rejected; vertex and index overflow rejected; determinism over 32 meshes; empty
mesh rejected.

The device half is proven in the E6 gate below; what is still missing is doing it inside the sample
rather than in a test.

## E6 - End-to-end gate (`tests/unit/renderer/test_scene_cull_indirect_draw.cpp`)

The unit gates pin the pieces, not the fit. This gate runs the whole chain on the device: `arena_plan()`
lays out two quads, the test uploads the slices into one vertex and one index buffer, `SceneCuller` culls
two items and writes the argument records, and a vertex stage that reads `models[gl_InstanceIndex]` draws
both quads from **one** `vkCmdDrawIndexedIndirectCount`. The pixels are then read back.

It is the only gate that would catch a wrong `firstInstance` (the second quad would get the first quad's
model), a wrong arena `vertex_offset` (quads would overlap or land off screen), and an argument record the
driver rejects. Assertions are on both quads being white, the gap between them staying clear, and a corner
staying clear, so a pass cannot come from drawing one item over the whole target.

## E7 - `--scene-cull` in the forward sample (`samples/pbr/PbrSceneCull`)

The sample wires E4-E6 end to end behind `--scene-cull`. On `--scene neutral` the whole opaque set (10
of 10 items) leaves the per-item loop and is drawn by one `vkCmdDrawIndexedIndirectCount`; on the
courtyard 3 of 4 submeshes batch and one stays per-item. Both captures are byte-identical to the same
scene without the flag (`ebee4f01…` and `7ba9e50f…`), which is the bar the flag is held to: an opt-in
path may change how a frame is issued, never what it looks like.

What it takes, in the order the code does it:

1. **Arena (E5).** Mesh vertex/index bytes are content-addressed into one vertex and one index buffer at
   scene-build time, so a mesh drawn twice costs one copy. `SceneCullItem.first_index` is the arena index
   offset plus the submesh offset; the index values are rebased by the entry's vertex offset.
2. **Plain function, then device work.** `scene_cull_plan()` (device-free, 8 unit gates) groups items by
   pipeline permutation and side, drops single-item "batches" (a batch of one is a direct draw with more
   steps) and drops anything the batch cannot draw: alpha-masked items, skinned items, Strata pages, VTEX
   and meshes outside the arena. `SceneCullSetup::build()` then materialises the groups.
3. **Batching is per pipeline, never per material.** The batch fragment family reads each item's material
   from a per-item table, so one indirect call carries different base colours, roughness values and
   texture sets. This is what makes the path useful at all: a scene whose materials are all unique (both
   demo scenes) would otherwise produce one batch of one item.

### The per-item table, and why it is read in the vertex stage

`SceneCullMaterialRow` is a 96-byte *draw* record (base colour, emissive, PBR params, uv tiling, four
bindless texture slots, flags/capacity/ramp/cutout), not a copy of the 432-byte `MaterialUniforms` block.
Rows are addressed by **draw-item index**, which is exactly what `firstInstance` carries, so the vertex
stage fetches `rows[gl_InstanceIndex]` once per instance and forwards the fields as flat varyings. The
fragment body keeps reading `material.*`.

Reading the row in the fragment instead (a divergent `rows[v_material_index]` load per field) cost a
`VK_ERROR_DEVICE_LOST` on the Intel UHD target with no validation error and no bad descriptor. The
per-instance read is also the cheaper shape, so the workaround is the design: the fragment stage never
touches the table.

Two consequences worth stating:

- `--scene-cull` **requests the bindless material path** (`--bindless`'s array). A per-material descriptor
  set can only describe one texture set per draw, so the batch family could not sample per-item textures
  without it. Bindless is image-identical to the per-material path (verified on both demo scenes), so the
  request does not change the frame.
- Materials whose forward permutation reads more than the row carries (toon, lobe/hair/skin/eye, layered
  coverage, clearcoat/sheen/anisotropy/transmission) are **not batchable**: `scene_cull_material_batchable()`
  keeps them on the per-item path rather than shading them with zeros.

### Rows are draw-item indices, not batch slots

Each batch compaction numbers its arguments from zero, but the model buffer and the material table are
shared by every batch of the frame, so `firstInstance` has to be the draw-item index and the shader reads
`item.extra.x` (the caller's id) rather than the compaction slot. Passing the slot was the bug that made
the courtyard brighter and washed out: 3 of 4 submeshes batched, so slot 2 resolved to the *excluded*
item's row — a default white material with no textures. `scene_cull.comp` therefore writes
`firstInstance = item.extra.x`, and the culler's item table is sized for the whole scene, not for one
batch.

### The occlusion pyramid is the sample's own HZB, one frame behind

`--scene-cull` culls against the same min/max pyramid `--strata-hzb` builds (a `vec2` per texel,
`farthest == 0` = nothing rendered), so no second builder exists: frame N tests against slot `N-1` and
writes slot `N` after the opaque pass. `cull::scene_cull_mip_views()` derives the six mip views from the
depth extent and the builder's `half_mip0` choice; the sample never declares its own layout.

The catch is the projection space. The pyramid builder owns mip 0 and builds it at **half** resolution by
default, while the box projection naturally lands in viewport pixels. Addressing the level walk with
viewport pixels against half-sized levels truncates the rectangle at the mip 0 edge and rejects boxes
whose visible part lies past it — a false occlusion that looks like geometry popping out of the world, and
one the first wiring shipped. `project_box` now projects into `mip_sizes[0]`, which is also the convention
`hiz_project_bounds()` on the CPU already used (`width`/`height` = mip 0 extent, padding in mip 0 texels).
`scene_culler_gpu_half_extent_pyramid_culls_the_same_items` builds a half-res pyramid and asserts the
device cut equals the CPU reference, so the two cannot drift again.

## E3 wiring - `--cache-cascades` in the sample

`renderer::cull::CascadeCache` decides per cascade whether the shadow map has to be drawn again: the
light moved more than a twentieth of a degree, the **snapped** cascade centre moved at least half a
texel, the caster set changed, or the resolution changed. The sample feeds it exactly what it already
has (`build_shadow_cascades()` already snaps the centre to the texel grid, which is what makes a small
camera drift a reuse instead of a redraw) and adds one more trigger the library cannot see: **a skinned
caster that is animating**. A character deforms inside its palette, so its model matrix never changes
while its shadow does; without that trigger the frozen shadow of a walking character is drawn forever.
The paged shadow path has the same rule.

One structural obstacle had to go first. The cascades used to be one `add_depth_pass` per layer, and a
depth pass decides "clear or load" when the *graph* is built, while the graph is cached across frames.
A skipped cascade therefore still got cleared. The chain is now a single `add_depth_array_pass` whose
callback owns `begin_depth_rendering()` per cascade: a reused cascade opens no rendering at all and
keeps last frame's contents, a re-rendered one clears (cascade 0) or loads (later cascades) exactly as
the old passes did. The skin-cache dependency became one edge, and the profiler now reports
`shadow.cascades` instead of `shadow.cascade0..3`.

Measured on the demo, `--headless --deterministic --frames 6`:

| Scene | Flag off | `--cache-cascades` | Reuse after frame 1 |
| --- | --- | --- | --- |
| `--scene neutral` | `ebee4f01…` | `ebee4f01…` | 4 of 4 cascades |
| `--lux --rivet --rivet-ghost` | `700481bf…` | `700481bf…` | 0 of 4 (the character animates) |
| `--scene neutral --glint-world-motion 0.5` | `e73de7b8…` | `e73de7b8…` | 0 of 4 (the camera moves) |

Identical pixels in every case, which is the point: the cache removes work, never light. The flag stays
off by default, so the untagged frame is unchanged.

## E7b wiring - the deferred GBuffer draws the same batch

`--lux` forces the deferred path, which used to make `--scene-cull` inert: the GBuffer wrote one draw per
item through a per-material descriptor set. The batch now has a deferred twin, and it reuses everything
the forward path already built (the arena, the item table, the model table, the 96-byte material rows, the
cut dispatched by `scene.cull`). Only two things differ:

- **The texture array stays at set 3.** `gbuffer.frag`'s `BINDLESS` slot is set 3 (camera 0, material 1,
  reserved 2, bindless 3), while `pbr.frag` uses set 5. The batch pipeline layout is therefore
  `{camera, material_bindless, vtex|empty, bindless textures, empty x4, material table}` — the set-8 table
  and the instanced vertex module are shared with the forward batch, the texture set is not. `pbr_batch.vert`
  reads the row and the model matrix, so the deferred fragment needs nothing from set 8 itself.
- **`gbuffer.frag` learned `INSTANCE_MATERIAL`.** Compiling it with `-DBINDLESS=1 -DINSTANCE_MATERIAL=1`
  produces one module (`gbuffer_batch.frag.spv`, not a 32-permutation family, because the GBuffer pipeline
  keys on side and skinning only) that takes `base_color`, `emissive`, `params`, `uv_transform`,
  `texture_slots` and `packed` as the same six flat varyings `pbr.frag` uses and rebuilds its
  `MaterialData` from them. Alpha cutoff, `NORMAL_MAP`, `OCCLUSION` and `EMISSIVE` keep working because they
  were already runtime flag tests in that module.

Two failure modes are worth recording. First, the batch pipelines are created *after* `scene_cull.build()`,
so a pipeline failure cannot un-batch the plan; instead the GBuffer skips a batched item only when
`gbuffer_batch_ready`, and a missing pipeline falls back to per-item draws rather than losing geometry.
Second, the sample tears down Vulkan objects explicitly, so a new pipeline array that is not reset there
leaks: `--lux --scene-cull` reported two leaked `VkPipeline` and two leaked `VkPipelineLayout` objects
until `gbuffer_batch_pipelines` was added to the teardown loop.

Measured with the verification matrix command (`--headless --deterministic --frames 6 --width 256
--height 144`); a run without `--deterministic` varies frame to frame, so the flag cannot be checked
otherwise.

| Scene | Flag off | `--scene-cull` | Path |
| --- | --- | --- | --- |
| `--lux --rivet --rivet-ghost` | `700481bf…` | `700481bf…` | deferred, 55 of 56 items in 1 indirect call |
| `--scene neutral` | `ebee4f01…` | `ebee4f01…` | forward, 10 of 10 items in 1 batch |
| `--courtyard --scene neutral` | `ca198550…` | `ca198550…` | forward, 13 items in 1 batch |

## E8 wiring - the sun cascades draw the batch through one indirect call

The cascade pass had the same shape as the opaque pass before lane E: one `draw` per caster, culled on
the CPU against `cascade.cull_frustum`. It now takes the GPU-driven path for every caster the opaque batch
already covers:

- **A depth-only instanced vertex module.** `shadow_depth_instanced.vert.spv` was compiled for years but
  never selected, because `ShadowPipelineCache` had no instanced family. `ShadowPipelineDesc` grew
  `instanced_vertex_spirv` / `instance_attributes` / `instance_stride` and `get()` grew
  `instanced = false` (cache key bit 16), so a cascade can bind the culler's model buffer at binding 1 and
  let `firstInstance = draw-item index` pick the transform. Requesting the family without the module
  logs and returns null instead of creating a broken pipeline.
- **One culler per (batch, cascade).** `SceneCullGroup` keeps the packed items it fed its culler
  (`cull_items`), and the sample creates `kMaxShadowCascades` extra `SceneCuller`s per batch from them;
  the draw reuses the *opaque* batch's model buffer, so a caster's transform cannot disagree between the
  opaque and the depth pass. The cut is frustum-only (empty `SceneCullMip` span): a Hi-Z pyramid
  describes the camera, not a light.
- **Cull before the layer opens.** `SceneCuller::record()` dispatches compute, so the dispatch happens
  once at the top of the pass callback for every cascade the frame will actually draw, and the layer only
  opens afterwards. Recording it inside the `begin_depth_rendering()` scope was the first wiring and it
  faulted the process with 79 validation errors. Cascades the `CascadeCache` reuses (E3) are skipped in
  both halves, so culling and drawing agree on which layers are touched.
- **Only casters.** The opaque batch also holds items with `cast_shadow` off (the courtyard ground
  plane). An indirect draw cannot skip them per instance, so the shadow cullers are built from the
  batch's items filtered by `cast_shadow` — without that filter the courtyard cast shadows it never cast,
  which is exactly how the mismatch showed up (`ca198550` vs `4a7be9d7`).
- **Teardown.** The per-cascade cullers own buffers and descriptor sets; they are cleared with the other
  device objects, otherwise the sample leaks 108 objects and faults on exit.

Three device gates in `tests/unit/renderer/test_shadow_pipeline_instanced.cpp` pin the parts a hash
cannot see: the instanced request is its own pipeline (an equal pointer would silently draw a whole batch
at one transform), a cache without the module refuses the request instead of falling back, and the family
still keys on raster side (a two-sided batch must not inherit single-sided depth state, or back faces
vanish from the shadow).

Byte-identical result, canonical matrix command:

| Scene | Flag off | `--scene-cull` |
| --- | --- | --- |
| `--lux --rivet --rivet-ghost` | `700481bf…` | `700481bf…` |
| `--scene neutral` | `ebee4f01…` | `ebee4f01…` |
| `--courtyard --scene neutral` | `ca198550…` | `ca198550…` |
| `--scene neutral --scene-cull --cache-cascades` | — | `ebee4f01…` (reused layers stay untouched) |

## E9 - the render side of the tile atlas (first half)

`ShadowTilePacker` answers *where* a shadow map lives; a depth pass needs more than that: which slices to
open, which rectangle inside a slice is which tile, and which tiles are still valid. That contract now
lives in `cluster/ShadowTileAtlas.{h,cpp}` as a device-free function, the same split lane E used for
`ShadowTilePacker` itself:

- `shadow_tile_layout(packer, stale_keys)` walks the packer's placements into a `ShadowTileLayout`:
  `slice_count` (highest touched slice + 1), `slice_touched` per slice, tile and stale counts, and the
  rects sorted slice-major then `(y, x)` so a pass opens a slice once and the frame is reproducible.
- An empty `stale_keys` means "redraw everything" (first frame, atlas rebuild); otherwise a key outside the
  set is laid out but reported fresh, which is how a reused tile keeps last frame's contents at an origin
  that did not move.
- `shadow_tile_scissor()` returns an empty rect instead of garbage for an out-of-range index, and
  `shadow_tile_slice_touched()` treats an out-of-range slice as untouched, so the pass can never open an
  empty layer or scissor a stale stack value.

Four gates in `tests/unit/renderer/test_shadow_tile_atlas.cpp` pin the parts that fail silently: a dropped
rect is a light whose shadow is never drawn but still sampled, a touched-but-empty slice is an atlas layer
cleared every frame, a reused tile marked stale burns the work the cache exists to save, and a non
deterministic walk order makes the frame unreproducible.

The device half (depth texture array, per-slice views, the `add_depth_array_pass` that scissors each tile
and skips fresh ones) is the next step; `ShadowTileAtlas.h` documents the split so it can be added without
touching the layout math or its gates.

## Still open in lane E

1. **Wiring E4-E6 into the sample.** Done for both opaque paths (`--scene-cull`, see E7 and E7b): arena,
   item table, model table, per-item material rows and one `draw_indexed_indirect_count` per batch, in the
   forward pass and in the deferred GBuffer.
2. **Skinned coverage.** The deferred GBuffer now draws the batch (see E7b), but skinned items stay on
   the per-item path: the batch vertex module has no palette stream, so `scene_cull_plan()` excludes every
   `skinned` item and every skin-cache item. The batch row could carry a skin-cache slot the same way it
   carries the material row, which would let one indirect call mix rigid and skinned geometry.
3. **A general Hi-Z builder.** `cull/HizOcclusion` and E4 consume the Strata pyramid layout (a
   `vec2` per texel, `farthest == 0` empty). `strata/StrataHzbPass` builds exactly that layout and with
   `half_mip0 = false` its mip 0 is full resolution, so it can be reused as the general builder; what is
   missing is a caller that builds it from the *main* depth buffer each frame and passes
   `SceneCullMip{offset, width, height}` per level. The earlier note in this document that the layout was
   incompatible was wrong.
4. **Atlas rendering.** E1 packs and E3 decides, but no pass renders into the atlas tiles yet; the
   local shadow path still uses `cluster/ShadowAtlas` cells and the sun path still uses a cascade
   texture array.
