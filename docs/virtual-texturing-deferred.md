---
title: "Virtual texturing on the deferred path"
---
# Virtual texturing on the deferred path

Status: implemented. `--deferred --vtex` now renders
instead of warning: the GBuffer consumes the same page table, atlas, feedback
ring and CPU residency model as the forward PBR path. The forward path is
unchanged. Two independent virtual-textured surfaces are supported, and mip
selection is a trilinear cross-fade between adjacent levels.

The base feature is documented in [virtual-texturing](/whale-website/virtual-texturing/).
This page covers the deferred permutation, multi-surface ownership, and the
cross-fade math.

## Permutations and descriptor layout

| Path | Vertex module | Fragment module | VTEX set | Pipeline layout |
|---|---|---|---:|---|
| Forward PBR | `pbr.vert` / `pbr_skinned.vert` | `pbr_vtex.<0..31>.frag.spv` | 4 | camera, material, IBL, shadow, vtex |
| Forward Strata page | `strata_geometry.vert` / `strata_geometry_skinned.vert` | `pbr_vtex.<0..31>.frag.spv` | 4 | camera, material, IBL, shadow, vtex, empty, ambient, geometry(7) |
| Deferred GBuffer | `pbr.vert` / `pbr_skinned.vert` | `gbuffer_vtex.frag.spv` | 2 | camera, material, vtex |
| Deferred Strata page GBuffer | `strata_geometry.vert` / `strata_geometry_skinned.vert` | `gbuffer_vtex.frag.spv` | 2 | camera, material, vtex, empty x4, geometry(7) |
| Plain GBuffer | `pbr.vert` / `pbr_skinned.vert` | `gbuffer.frag.spv` | - | camera, material |
| Plain Strata page GBuffer | `strata_geometry.vert` / `strata_geometry_skinned.vert` | `gbuffer.frag.spv` | - | camera, material, empty x5, geometry(7) |
| Feedback | - | `vtex_feedback.comp.spv` | 0 | depth, request image, view params, vtex params |
| Debug view | `fullscreen.vert` | `vtex_debug.frag.spv` | 0 | vtex |

The page rows reuse the same fragment modules and the same
`VirtualTexture::descriptor_set()`; there is no second sampler, page table or atlas. The page
vertex stage only changes where `v_uv`, position and normal come from. The descriptor set stays
alive across a switch between flat and page VTEX draws because both layouts declare the same set.

`gbuffer.frag` includes `vtex.glsl` only when `VIRTUAL_TEXTURE` is defined.
The deferred build passes `-DVTEX_SET=2`; the forward build keeps the default
set 4. Every surface shares one `rhi::DescriptorSetLayout` created by
`renderer::create_vtex_descriptor_set_layout()`, so one pipeline can bind any
surface's descriptor set without a pipeline per surface.

The deferred GBuffer samples base colour at the same point as the forward
shader:

```glsl
vec2 uv = transform_uv(v_uv, material.uv_transform);
vec4 base = material.base_color * sample_virtual_texture(uv, dFdx(uv), dFdy(uv));
```

Normal, ORM and emissive maps stay on the regular material set (set 1), as on
the forward path. No material data is duplicated and no second CPU page table
exists: the GBuffer binds `VirtualTexture::descriptor_set()` directly.

## Feedback and residency

Both geometry paths expose their opaque depth to `VirtualTexture::add_feedback_pass()`:

- forward: `pbr.opaque` depth,
- deferred: `gbuffer.depth`.

The Strata page draws write those same depth targets. A virtual-textured item that takes the
page path therefore keeps feeding the ordinary feedback pass: the page GBuffer depth is the
depth the feedback compute reprojects, with no page-specific request buffer or readback ring.

The pass is the same compute shader and writes the same frame-counted readback
ring. `VirtualTexture::begin_frame()` ingests requests on frame N from the copy
made on N-2, schedules pages with the shared `asset::VtexResidency`, and stages
uploads before the graph executes. The CPU residency model therefore has a
single owner per surface regardless of which shading path produced depth.

The feedback shader now rejects pixels outside a per-surface UV rectangle
(`VtexFeedbackPlane::uv_min/uv_max`). This is what lets more than one surface
coexist in a scene without a surface-id buffer: a pixel on the floor is outside
the wall's rectangle and cannot enqueue wall pages.

## Multiple surfaces

`VtexFeedbackPlane` carries an origin, UV axes, normal, and an inclusive UV
rectangle. Each `renderer::VirtualTexture` owns its own:

- `asset::VtexResidency` (page table, LRU, budget),
- Rgba8 page table texture,
- BC7 atlas and descriptor set,
- feedback set, texture and readback ring (depth = frames in flight),
- feedback plane and pass.

`--vtex-surfaces 2` loads the product again into a second surface and appends a
12x12 m backdrop wall at `z=-18` with its own plane (`normal +Z`, UV rectangle
`0..10`). The floor keeps its original plane and rectangle. The residency logs
interleave two "resident" lines per frame, so the two surfaces are measurably
independent.

This is a fixed per-surface product, not a page-table range inside one product.
A future global atlas can pack several products into one physical texture; the
sampling contract (slot origin + sub-rectangle) already permits it.

## Mip-pair cross-fade and anisotropic taps

`vtex.glsl` resolves one explicit level at a time:

1. Split the scaled derivatives into a major and a minor axis.
2. `ratio_cover = min(log2(major / minor), log2(max_taps))`.
3. `lod = log2(major) - ratio_cover`, clamped to `[0, mip_count - 1]`.
   With `max_taps = 1` this is the old max-axis reduction.
4. `lower = floor(lod)`, `upper = min(lower + 1, mip_count - 1)`.
5. `weight = clamped_lod - lower`.
6. Each level resolves its own page-table entry (direct page or finest resident
   ancestor) and its own atlas sub-rectangle.
7. If both levels resolve, the shader returns `mix(lower, upper, weight)`; if
   only one resolves, it returns that one; otherwise the product fallback.
8. With more than one tap, up to eight samples are spread along the major
   derivative axis and averaged. Each tap repeats step 6/7 independently.

The CPU reference is `asset::VtexResidency::sample_cpu_trilinear()` for the
two-level pair and `sample_cpu_aniso()` for the full anisotropic path. The
latter reports the raw and clamped ratio, tap count, LOD, mip pair, weight and
each tap's lower/upper `CpuSample`, using the same derivative scaling and UV
repeat as the shader. `sample_cpu()` keeps the old single-level result for
existing callers but scales derivatives by the mip-0 size, matching the shader.
`sample_cpu_aniso(enabled = false)` or a tap budget of one is exactly
`sample_cpu_trilinear()`.

Feedback applies the same reduction before selecting a page, so it requests the
finer level the sampler reads. The coarser level is covered by the ancestor
fallback until its own page streams in, so a tile requests the detail it needs
while the cross-fade still has a valid second tap. The design, tap math and
evidence are in [vtex-aniso.md](vtex-aniso.md#anisotropic-sampling).

## Validation matrix

`glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Shader | Definitions | Modules | Result |
|---|---|---:|---|
| `gbuffer.frag` | none | 1 | pass |
| `gbuffer.frag` | `VIRTUAL_TEXTURE=1 VTEX_SET=2` | 1 | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1` + all 32 base/lobe permutations | 32 | pass |
| `vtex_feedback.comp` | none | 1 | pass |
| `vtex_debug.frag` | none | 1 | pass |
| `tests/shaders/vtex_sample.frag` | `VTEX_SET=0` | 1 | pass |
| `deferred_light.comp` | none / `UMBRA=1` | 2 | pass |

Total: 39 modules validated, 0 failures. The CMake `whale_shaders` target builds
the same set (the 32 `pbr_vtex` modules plus `gbuffer_vtex`).

## Evidence

Captures are 1280x720, 60 deterministic frames, 64 MiB budget, cooked from a
generated 4096x4096 BC7 source. The 4k demo source is a per-page colour pattern,
so the uniform colour blocks on the floor are the expected page mapping, not an
artifact; the forward/deferred parity below confirms both paths sample it
identically. The product has 1366 physical pages, tail mip
6, and is 22,441,536 bytes. `whale_cook --vtex --repro` took 56.3 s for two
cooks and reported `repro: deterministic`.

| Run | Frames | Wall time | Resident | Direct hit rate | Capture |
|---|---:|---:|---|---:|---|
| Deferred, no VTEX (baseline) | 60 | 1.30 s | - | - | - |
| Deferred + 1 surface | 60 | 1.31 s | 29 / 1366 pages, 0.45 MiB | 96.8% (56,362 direct / 1,879 fallback / 1 miss) | `docs/screenshots/vtex-deferred-on.png` |
| Forward + 1 surface | 60 | 2.17 s | 29 / 1366 pages, 0.45 MiB | 96.8% (56,363 direct / 1,879 fallback / 1 miss) | - |
| Deferred + 2 surfaces | 60 | 1.64 s | floor 28 pages / 0.44 MiB, wall 1 page / 0.02 MiB | floor 96.7%, wall 99.5% | `docs/screenshots/vtex-deferred-two-surfaces.png` |
| Deferred + debug view | 30 | 0.84 s | same as single surface | - | `docs/screenshots/vtex-deferred-debug.png` |

The deferred and forward runs converge to the same residency set and hit rate,
which is the expected result of sharing the product, page table layout, and
feedback contract. Forward-vs-deferred image parity at the same camera:
31 / 921,600 pixels differ by more than 2 LSB (0.0034%), max delta 15, mean
absolute error 0.13 in 8-bit units. This is the same order as the non-VTEX
forward/deferred parity test.

The Strata page VTEX A/B is now measured at 1280x720 on the default PBR scene
(512x512 `.kvtex`, 22 pages, 6 deterministic frames, validation on): the page
run reports `page geometry 56 item(s) (1 skinned, 1 VTEX), flat 0 item(s)` and
settles at 22 / 22 resident pages, 42.4% direct hits. Against the flat VTEX
reference the sample's `--golden` gate reports 7 bad pixels / 921,600
(0.0008% > 2 LSB), max delta 42, MAE 0.000002 linear (0.0006 LSB), SSIM
0.999997. That residual is page position/UV quantization, not a different page
table; both runs use the same set 2, atlas and feedback pass.

The two-surface run shows independent feedback: the floor streams 28 pages,
while the wall settles at one page with 99.5% direct hits. Validation was
enabled for every capture; no `VUID` or validation error appears in the logs.

Timing is the sample's own "rendered N frames" wall clock on Intel UHD. It is
a regression check, not a GPU pass-timing claim: deferred VTEX adds about
0.2 ms/frame over the deferred baseline at this camera, while the forward path
remains slower because it shades each pixel directly.

## Tests

`tests/unit/renderer/test_vtex_deferred.cpp`:

- `vtex_deferred_mip_selection_and_cross_fade`: page/mip selection, lower/upper
  levels, weights at and between boundaries, ancestor sub-rectangles, and the
  isotropic derivative reduction.
- `vtex_two_surfaces_do_not_alias`: two residency models on the same product
  have independent page tables, slots, and fallbacks.
- `vtex_cpu_fallback_without_gpu`: the CPU residency/sampler works with no
  device; a default `VirtualTexture` stays invalid.
- `vtex_deferred_gpu_sampling_uses_page_table`: guarded GPU test that creates a
  real `VirtualTexture`, uploads the tail page, samples it through
  `vtex_sample.frag`, and checks that every pixel came from the atlas rather
  than the magenta fallback.
- `vtex_deferred_feedback_and_forward_still_work`: runs the sample on both
  paths, checks non-black output, the deferred permutation log, the absence of
  the old warning, and non-zero feedback hits from the log.
- `vtex_deferred_two_surfaces`: runs `--vtex-surfaces 2`, checks the surface
  log and independent feedback ingestion.
- `strata_gpu_page_vtex_deferred_gbuffer_matches_flat_draw` (in
  `test_strata_pages_gpu.cpp`): builds a real 256x256 `.kvtex` product, drives
  feedback so direct mip 0 and mip 1 pages plus the packed tail are resident,
  and compares the page and flat VTEX GBuffer draws at UV scales selecting
  mip 0, mip 1 and the tail. Both paths bind the same runtime set 2.
- The `vtex-aniso` lane adds anisotropic ratio/tap/mip-weight and disabled
  parity tests, heat-map colour mapping, ASTC cook/validation and ASTC/BC7
  capability selection; `vtex-astc` adds 4k ASTC layout parity, manifest product
  selection, tap-budget selection and a deferred+bindless+VTEX+Umbra parity test
  (see [vtex-astc.md](vtex-astc.md#tests)).

`--filter vtex`: 27 tests, 0 failures. `--filter deferred`: 12 tests,
0 failures.

## Limitations

- BC7 is the default sibling; ASTC 4x4 is opt-in at cook time (`--vtex-astc`
  with `-DWHALE_BUILD_ASTC=ON`) and falls back to BC7 on unsupported devices. The
  ASTC product is recorded as `sub = 1` and has the same page/container layout
  as BC7.
- Anisotropic multi-tap is implemented with a 1/2/4/8 budget; the tap count
  rounds up to a power of two and taps are equally weighted.
- Feedback writes one page per tile (the lower mip of the pair); the upper mip
  relies on ancestor fallback until it is requested directly.
- Two surfaces are enough for the sample; the per-surface object model scales,
  but the sample only exposes `--vtex-surfaces 1|2` and uses the same product
  file for both.
- The feedback rectangle is an axis-aligned plane region. Arbitrary meshes
  still need a surface-id/depth-mask pass; the sample's wall and floor are
  planar by construction.
- `--vtex --umbra` runs on both paths. The forward path selects
  `pbr_vtex_umbra` and binds the paged receiver at set 3; the deferred path
  leaves shadows to the Umbra deferred lighting pass and is pixel-identical with
  and without bindless. Both are covered by
  `vtex_deferred_umbra_bindless_parity` and the bindless VTEX+UMBRA test.
- View 0 is still a residency preview pinned to mip 3; `--vtex-debug 5` is the
  full page-state/mip/recency heat map from the `vtex-aniso` lane.

## Resources read

The brief's exact `Private/VirtualTexturing` and
`Gems/Atom/Feature/Common/Code/Source/StreamingImage` directories are not
present in this trimmed `resources/` checkout. The closest available
contracts were read instead; no code, names, formats or shader text was copied.

| Path | Use |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h` | virtual address space, page size, physical page pool, page-table entry width |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.h` | per-frame page request/caching lifecycle |
| `resources/o3de/Gems/Atom/RHI/Code/Include/Atom/RHI/StreamingImagePool.h` | tail-mip baseline residency, expansion requests, device mask |
| `resources/o3de/Gems/Atom/RHI/Code/Source/RHI/StreamingImagePool.cpp` | streaming image pool lifetime and upload ordering |
| `resources/godot/servers/rendering/renderer_rd/storage_rd` | texture storage and descriptor update patterns (no virtual texturing present) |
| `resources/godot/servers/rendering/rendering_device_graph.cpp` | barrier/graph ordering conventions reused conceptually |
| `resources/WickedEngine/WickedEngine/wiTextureHelper.h` | general texture helpers; no sparse/virtual residency path found |
| `docs/design/clean-room-policy.md` | clean-room rules |
| `docs/design/naming.md` | naming vocabulary |
| `engine/asset/include/whale/asset/VirtualTexture.h` | existing product/page-table contract |
| `engine/asset/src/VtexResidency.cpp` | existing resolver and CPU sampler |
| `engine/renderer/include/whale/renderer/VirtualTexture.h` | existing GPU runtime |
| `shaders/glsl/include/vtex.glsl` | existing sampler |
| `shaders/glsl/vtex_feedback.comp` | existing feedback pass |
| `shaders/glsl/gbuffer.frag` | deferred GBuffer contract |
| `shaders/glsl/deferred_light.comp` | deferred lighting consumes the GBuffer |
| `engine/renderer/include/whale/renderer/GBuffer.h` | attachment formats and attribute contract |
| `samples/pbr/main.cpp` | option plumbing and draw loops |
| `tests/unit/renderer/test_deferred.cpp` | sample-capture harness |
| `tests/unit/rhi/gpu_test_context.h` | guarded GPU fixture |
| `docs/virtual-texturing.md` | base feature documentation |
