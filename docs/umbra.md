---
title: "Umbra: paged shadow atlas (V1)"
---
# Umbra: paged shadow atlas (V1)

Status: implemented. Default path is off; `--umbra` selects the paged shadow atlas, and the
four-cascade CSM path remains the default and the fallback.

The feature brief described this capability as virtual shadow maps; the implementation and this
document use the engine name **Umbra** (a paged shadow atlas; see `docs/design/naming.md`).

## 1. Page format

| Property | Value |
|---|---|
| Page size | 128 x 128 depth texels (`D32_SFLOAT`) |
| Physical pool | 1024 pages by default; `--umbra-pages N` selects 64..4096 |
| Physical atlas | `Depth32Float` array texture with one layer per physical page |
| Page table | 4096 logical entries (`8 levels x 8 x 8` pages) |
| Page-table upload | one 16 KiB uniform block, four entries packed per `uvec4` |
| Default memory | 1024 x 128 x 128 x 4 B = 64 MiB |
| Hard memory cap | 4096 pages = 256 MiB |

A page-table entry packs:

```
bits  0..11  physical layer index
bits 12..19  cached-page confidence (255 = rendered this frame)
bits 20..21  state: 0 unmapped, 1 dirty, 2 cached, 3 stale
bit  22      rendered on this frame (debug view only; the receiver still sees state 2)
bits 23..31  reserved, zero
```

Pages live in array layers rather than rectangles of one 2D image. This lets each page be cleared
and rendered independently with the existing per-layer depth attachment API, while the shader
indexes the array with a dynamic layer. It also removes atlas fragmentation from v1.

The same array can host the Lux local-light pool (`--lux-shadows`). Local pages are appended after
Umbra's physical pages (`first_page = physical_pages`), use the same 128 x 128 `D32_SFLOAT` format,
and are addressed by Lux's own record table; they are never inserted into the clipmap page table.
See `docs/lux-shadows.md`.

## 2. Clipmaps and level selection

Two clipmaps share one page table:

| Clipmap | Levels | Extent (m) | Receiver range (m) |
|---|---|---|---|
| near | 3 | 8, 16, 32 | 0..4, 4..8, 8..16 |
| far | 4 | 32, 64, 128, 256 | 16..32, 32..64, 64..128, 128 |

Extents double per level. The far clipmap starts at the near clipmap's coarsest resolution, so
the clipmap boundary is resolution-neutral.

Each level projects the camera origin into light space and snaps its center to that level's own
page grid (1 m, 2 m, 4 m, ... from the near clipmap). Page coordinates are **absolute** in the
level's light-space grid, not local 0..7 indices into the current window. The 8 x 8 page window
scrolls a whole page at a time: a page key always denotes the same world-space square, so a pan
renders only the newly exposed strip and reuses everything that overlaps. CPU test
`umbra_scrolling_pages_are_world_aligned` covers this.

Depth is stored relative to a light-space depth origin that is quantized to half the shadow
distance (60 m at the default 120 m). The origin is stable while the camera moves within one
epoch; crossing an epoch invalidates every resident page because all stored depths shifted.

The receiver shader picks the first level whose receiver range covers the camera distance and
cross-fades into the next level over the last 15% of the band. CPU test
`umbra_clipmap_extents_and_level_selection` mirrors this rule (`select_level()` and
`level_blend_weight()`).

## 3. Allocation, caching, and invalidation

- **Requests.** The visible camera sub-frustum is projected into each level's light space; every
  page overlapping the projected bounds is requested. This is conservative and deterministic and
  needs no GPU readback in v1.
- **Allocation.** Key -> page-slot hash map plus a dense slot array and free list. A new key uses a
  free slot; when none exists the least-recently-requested resident page is evicted (ties break on
  the lowest slot). Pages requested earlier in the same frame are protected from eviction.
- **Cache reuse.** A requested page that is resident, not dirty, and younger than
  `max_age_frames` (16) is a cache hit and is not re-rendered. Because keys are absolute, a page
  that stays inside the scrolling window keeps its slot across camera motion.
- **Invalidation.** The light direction changing invalidates every resident page. A moving caster
  AABB is projected into every level and all resident pages it touches become dirty. Animated
  skinned items invalidate their conservative bounds each frame while moving. Crossing a depth
  origin epoch also invalidates every page.
- **Age/confidence.** Confidence is `255 - age * 255 / max_age`. A page older than the age limit is
  marked stale, re-rendered before it is sampled again, and reseeded to full confidence.
- **Retention.** Off-screen pages are kept for two frames before their slot is freed, so small
  camera pans still hit the cache. Pages outside the current 8 x 8 window stay resident and become
  addressable again when the window scrolls back over their absolute coordinates.

## 4. Rendering and sampling

Per dirty page the renderer clears that array layer, sets a 128 x 128 viewport/scissor, binds the
depth pipeline, pushes the page light-view-projection as a 64-byte push constant, and draws casters
culled against the page's expanded light frustum. Opaque casters are drawn before alpha-masked
casters so the masked pipeline binds material textures last. The page list changes every frame; the
graph pass is recorded once and walks the list at execute time
(`FrameGraph::add_depth_array_pass`).

Receiver sampling is shared by the forward and deferred paths through
`shaders/glsl/include/shadow.glsl` (`UMBRA` permutation):

1. pick the clipmap level from view depth;
2. apply a normal offset of `level_texel_world * normal_bias` and a constant bias in metres;
3. project into the level, find the local page, and read its table entry;
4. reject unmapped/stale/low-confidence entries as lit;
5. take a 3 x 3 hardware comparison kernel inside the page (one physical layer is exactly one
   page, so the atlas UV is the in-page UV);
6. blend to the next level with smoothstep in the transition band.

The deferred lighting pass uses the same code and a four-binding set 3 (level/params UBO, page-table
UBO, comparison page array, raw page array). The forward pass uses the same four bindings in its own
set 3. The CSM permutation keeps its original three bindings.

## 5. Logs and budgets

Every 120 rendered frames the umbra category logs:

```
pages resident R/P requested Q dirty D hit H% invalidations I evictions E freed F memory M MiB gpu T
```

`T` is the `umbra.render` pass p50 GPU time from the profiler; the profiler is enabled automatically
when `--umbra` is set. The default pool (64 MiB) and the maximum pool (256 MiB) satisfy the V1
memory budget.

Measured on the Intel UHD test device at 1280 x 720, `--deferred --courtyard`: the camera frustum
requests 256 pages of the 1024-page pool. On a static frame 0 all 256 render. At frame 120 with
the animated character invalidating its conservative bounds, 101 pages re-render, the cache hit
rate is 60.55%, there are no evictions, and `umbra.render` p50 GPU time is 1.667 ms. The PBR grid
scene requests 320 pages. The remainder of the pool absorbs camera motion.

## 6. Flags

| Flag | Meaning |
|---|---|
| `--umbra` | Select the paged shadow atlas; default remains CSM |
| `--umbra-pages N` | Physical page pool size, clamped to 64..4096 |
| `--umbra-debug` | Implies `--umbra`; receiver debug view 12 colours pages: red unmapped, blue dirty, green cached, orange stale. Confidence drives brightness and a checker separates adjacent pages. View 12 is reserved for Umbra; Glint probe validity uses view 18 |
| `--shadow-normal-bias F` | Normal offset in page texels (shared with CSM) |
| `--shadow-constant-bias F` | Constant depth bias in metres (shared with CSM) |
| `--lux-shadows` | Appends Lux spot/point pages after the Umbra pool (see `docs/lux-shadows.md`) |

## 7. Fallback

`select_shadow_path()` returns CSM when `--umbra` is absent, the configuration is invalid, the
device cannot sample 2D depth, or the physical pool exceeds `maxImageArrayLayers`. Texture
creation failure also falls back with a log line. In every fallback case the original CSM texture,
uniforms, passes, shaders, and descriptor set are used unchanged, so the default image stays
pixel-identical. `rhi::DeviceCapabilities` now reports `max_image_array_layers` and
`max_texture_dimension_2d` for this decision; no new device feature is enabled.

## 8. Limitations (v1)

- Directional light only for the clipmap; local spot/point pages live in the same atlas behind the
  directional pool and are owned by Lux (`docs/lux-shadows.md`).
- CPU page marking, not a GPU depth/marking pass. It is conservative: a page can be rendered even
  when no visible receiver samples it.
- The depth origin is quantized per light-space epoch. Panning far enough along the light
  direction (60 m by default) invalidates the whole cache; a per-page depth origin would avoid
  that and is left for a later lane.
- No receiver page masks, no hierarchical page flags, no coarse-page fallback, and no GPU page
  allocation. A page that is not resident samples as lit rather than falling back to a coarser
  level. The CPU requests every visible page, so the visible set is normally complete.
- Pages are array layers, so the atlas cannot be compacted into a single 2D image. This is a v1
  simplification that keeps per-page clears and views simple.
- One sample distribution (3 x 3 PCF); no ray-traced or stochastic contact shadows.

## 9. Tests

`tests/unit/renderer/test_umbra.cpp` (`whale_tests`, graphics lane) covers the CPU invariants:

| Test | What it proves |
|---|---|
| `umbra_config_memory_budget` | default 64 MiB, maximum 256 MiB, invalid configs rejected |
| `umbra_clipmap_extents_and_level_selection` | doubling extents, clipmap overlap, monotonic level selection, transition weights |
| `umbra_page_table_has_no_overlap` | unique key/slot mapping, valid coordinates, reverse lookup |
| `umbra_cache_reuse_across_frames` | zero re-renders on a static frame, hits, sub-page stability, identical keys and slots |
| `umbra_scrolling_pages_are_world_aligned` | pan renders only newly exposed pages, absolute keys survive a return pan |
| `umbra_page_table_marks_rendered_pages` | slot/state/confidence/rendered-bit packing for the shader table |
| `umbra_age_invalidation_and_confidence` | stale page is re-rendered at the age limit |
| `umbra_moving_object_invalidates_intersecting_pages` | dirty propagation, unique re-rendered pages, clean next frame |
| `umbra_lru_eviction_is_bounded_and_deterministic` | pool bound, eviction accounting, identical two-run result |
| `umbra_fallback_selection_parity` | CSM fallback reasons and an empty page plan |
| `umbra_frame_plan_is_deterministic` | identical page keys, slots, matrices and level data |
| `umbra_light_change_invalidates_every_page` | full-cache invalidation on light motion |
| `umbra_depth_epoch_change_invalidates_cache` | crossing the quantized depth origin invalidates stored depths |

## 10. Captures

All three are 1280 x 720, `--deferred --courtyard --deterministic --frames 5`, taken on the Intel
UHD test device:

| Capture | Command | Result |
|---|---|---|
| [`docs/screenshots/umbra-off.png`](screenshots/umbra-off.png) | default | four-cascade CSM, unchanged |
| [`docs/screenshots/umbra-on.png`](screenshots/umbra-on.png) | `--umbra` | paged atlas, 256 pages requested, 0 evictions |
| [`docs/screenshots/umbra-debug.png`](screenshots/umbra-debug.png) | `--umbra-debug` | page occupancy: blue rendered this frame, green cached |

The `umbra-off.png` capture is byte-identical (SHA-256 `CA29EF0E...9029C39`) to the same capture from
the parent branch's `whale_pbr.exe`, confirming the default path is pixel-identical. A PBR grid
capture with `--umbra` differs from CSM on 1.1% of pixels (shadow-edge filtering only); contact
shadows, cast direction, and far-cascade coverage match visually with no acne or clipping.

## 11. Sources read

Room A read the reference checkout and wrote `docs/design/umbra-behavior-spec.md` before this
implementation. Room B (implementation) used the spec plus public clipmap/virtual-shadow-map
descriptions. `resources/` was read read-only from `C:\Users\Niaow\whale`; nothing under it was
modified or staged.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.cpp` | Level radius is `2^(level+1)` (line 179); level centers are snapped in light space (lines 366-385); cross-frame panning is a whole number of pages (lines 405-409). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.h` | Per-level world center and clipmap cache data (lines 164-180); first/last level configuration (lines 28-33). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h` | Fixed page size and a virtual address space built from pages (lines 70-84); 16-bit physical page addresses. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.h` | Light cache key includes direction and first level (lines 136-145); explicit rendered-frame invalidation (lines 122-124); per-level page-space location and view Z range (lines 83-90). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp` | Physical pool bounded by device limits (lines 178-203); LRU allocation policy (lines 552-556, 3622); maximum age since last request passed to page management (lines 119, 3617). |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionCommon.ush` | Failed page-table walk yields an invalid sample (lines 282-299); coarser-level fallback (lines 318-368); physical address reconstruction (lines 354-359). |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionDirectional.ush` | Finest mapped clipmap selection from receiver position and depth (lines 38-70); slope bias from depth-slope UV and texel offset (lines 16-36, 100-111). |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowDepthPixelShader.usf` | Depth-only shadow write uses device Z (line 103); a page-access Umbra depth path exists when compiled (lines 31-35, 88-104). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ShadowSetup.cpp` | Clipmap projection uses a virtual maximum resolution (lines 1888-1889); conservative culling is required when pages may be cached (lines 1914-1917); rendered primitives are tracked for invalidation (lines 3202-3207). |

`docs/rhi-v2.md`, `docs/design/clean-room-policy.md`, `engine/renderer/include/whale/renderer/FrameGraph.h`,
`engine/renderer/src/FrameGraph.cpp`, `engine/renderer/include/whale/renderer/Shadow.h`,
`engine/renderer/src/Shadow.cpp`, `engine/core/src/ShadowCascade.cpp`,
`engine/renderer/src/DeferredLighting.cpp`, `shaders/glsl/include/shadow.glsl`,
`shaders/glsl/deferred_light.comp`, `shaders/glsl/pbr.frag`, `samples/pbr/main.cpp`, and
`tests/test_shadow.cpp`.
