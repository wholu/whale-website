---
title: "FrameGraph MRT, capture bookkeeping and sun guards"
---
# FrameGraph MRT, capture bookkeeping and sun guards

Status: implemented. Owner: renderer lane. Last updated: 2026-11-03.

This lane closes three latent defects found while reviewing the deferred path:

1. the FrameGraph accepted non-contiguous MRT color attachments and could pass a null
   image view to `begin_rendering_mrt()`;
2. the Glint surface cache marked a card captured when it was scheduled, so a culled or
   failed capture pass was never retried;
3. four host upload paths normalised the sun direction without a zero/non-finite guard,
   allowing NaN into std140 uniform blocks.

No shader changed. No RHI, Strata, audio or asset code changed.

## 1. MRT attachment contract

`FrameGraph::validate_raster_targets()` is the single structural check used by
`add_raster_pass()` and `add_indirect_pass()` before a pass is appended:

| Rule | Rejection message |
|---|---|
| `color` must be valid | `color target is invalid` |
| `color2`/`color3` require `color1` | `color2/color3 require color1; MRT attachments must be contiguous` |
| `color3` requires `color2` | `color3 requires color2; MRT attachments must be contiguous` |
| the backbuffer is single-target | `the backbuffer is single-target; MRT attachments require an offscreen color` |
| no texture bound twice (including depth) | `the same texture is bound to more than one attachment point` |

The graph logs the pass name with the failure, for example:

```
[framegraph] raster pass 'mrt.gap2' rejects its attachments:
color2/color3 require color1; MRT attachments must be contiguous
```

`FrameGraph::execute()` keeps a second, defensive check: it resolves the four color handles,
computes the highest non-null slot, and skips the pass if any earlier slot is null. A gap can
therefore never reach `begin_rendering_mrt()` even if a pass was constructed through a path
that bypasses `add_*_pass()`.

Depth and color rules are part of the same check: depth is optional, but a depth handle may
not alias a color handle, and the imported backbuffer may not carry additional color targets or
appear as color1/color2/color3/depth. The existing backbuffer branch still uses
`begin_backbuffer_rendering()`; offscreen passes use
`begin_rendering()` for one target and `begin_rendering_mrt()` for 2-4 contiguous targets.

Why a prefix, not a sparse set: the RHI API takes `std::span<Texture* const>` and the render
pass fallback keys a framebuffer on the attachment order. Both contracts require a dense
0..N-1 list with no null entry. References read for that contract:

- `resources/godot/servers/rendering/rendering_device_graph.cpp:922-951` builds/caches a
  framebuffer from the ordered attachment list, and `:1214-1223` begins the render pass with
  that framebuffer.
- `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Framebuffer.cpp:190` passes
  `attachmentCount` from the ordered image-view list; `FrameGraphCompiler.cpp:67-101`
  classifies `RenderTarget`/`DepthStencil` scope attachments for clear/barrier work.
- `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/CompositionLighting/PostProcessDeferredDecals.cpp:206-218`
  fills `RenderTargets[ColorTargetIndex++]` in order; `HairStrandsComposition.cpp:670-681`
  assigns GBuffer A-D to slots 0-3. This only confirms the contiguous-prefix convention; the
  implementation follows Vulkan dynamic rendering and the public Godot/O3DE contracts.

## 2. Glint capture bookkeeping

`GlintSurfaceResidency::update()` now only schedules work. It never writes
`captured_frame_`; a scheduled card remains eligible until the capture pass reports success:

- `GlintSurfaceResidency::mark_captured(cards, frame_index)` stamps exactly the submitted
  card list.
- `capture_pending(card)` reports whether a card is still un-captured.
- `GlintSurfaceCachePass::record_capture()` calls `mark_captured(capture_list_, frame)` only
  after it records the dispatch. If the pass is culled, its pipeline is unavailable, or the
  callback never runs, nothing is stamped and the next `update_frame()` re-emits the same
  cards.
- `configure()` no longer needs the `--glint-diffuse`-only `invalidate_captures()` repair.
  `invalidate_captures()` remains the explicit retry-everything hook.

The 64-entry GPU capture array still chunks a larger configured budget: a chunk leaves the
list only after it is actually recorded, so the next frame advances to the next chunk. This
preserves the existing no-double-capture behaviour and removes the lost-capture case.

## 3. Sun-direction guard

`engine/renderer/include/whale/renderer/LightDirection.h` defines:

```cpp
bool light_direction_valid(const Vec3& direction);
Vec3 safe_light_direction(const Vec3& direction, const Vec3& fallback = Vec3::unit_y());
```

A direction shorter than `kMinLightDirectionLength = 1e-6` or containing NaN/Inf is invalid.
The guard returns a normalised valid direction unchanged and otherwise the documented fallback,
`+Y` (a valid overhead sun). A degenerate explicit fallback also resolves to `+Y`, so the helper
can never return zero, NaN or infinity.

The four upload sites use it:

| File | Site |
|---|---|
| `engine/renderer/src/GlintSurfaces.cpp` | `GlintSurfaceCachePass::update_frame()` params and the CPU capture/radiosity lighting |
| `engine/renderer/src/Glint.cpp` | `GlintPass::update_frame()` volume block and the CPU trace oracle |
| `engine/renderer/src/VolumetricFog.cpp` | `VolumetricFogPass::update()` via `fog_sun_direction()` |
| `engine/renderer/ember/Ember.cpp` | `EmberPass::update()` via `ember_sun_direction()` |

The last two are thin exported wrappers so the regression tests exercise the exact value that
is uploaded rather than a re-implementation.

## 4. Tests

| Test | Kind | What it proves |
|---|---|---|
| `frame_graph_mrt_attachment_contract` | CPU | valid 1/2/3/4-target prefixes; gaps at color2 and color3; backbuffer single-target; alias rejection; missing color |
| `frame_graph_rejects_non_contiguous_mrt` | GPU | gap passes are not appended; a valid MRT pass compiles and DOT still emits `write1`/`write2`/`write3` |
| `glint_capture_is_stamped_only_after_recording` | CPU | a skipped `mark_captured()` keeps the chunk eligible; a successful report retires it; no duplicate scheduling |
| `glint_capture_list_is_bounded_by_the_gpu_array` | CPU | chunking still advances only after the submitted chunk is reported captured |
| `glint_surface_capture_pass_retries_after_culled_frame` | GPU | frame 0 culls the pass, frame 1 resubmits the same card, frame 2 advances past it |
| `glint_surface_sun_direction_guard_is_finite` | CPU | zero/NaN/Inf/tiny directions produce finite direct irradiance |
| `glint_sun_direction_guard_is_finite` | CPU | the Glint CPU trace oracle stays finite for the same inputs |
| `light_direction_guard_is_finite_and_documented` | CPU | shared helper contract and fallback behaviour |
| `fog_sun_direction_guard_is_finite` | CPU | the volumetric fog upload value is a finite unit vector |
| `ember_sun_direction_guard_is_finite` | CPU | the Ember particle frame upload value is a finite unit vector |

Commands and results (Windows, Intel UHD Graphics, Vulkan 1.3.286, validation enabled):

```
whale_tests.exe --filter frame_graph   2 executed, 0 failure
whale_tests.exe --filter glint        67 executed, 0 failure
whale_tests.exe --filter fog           2 executed, 0 failure
whale_tests.exe --filter ember         8 executed, 0 failure
```

Validation smoke:

```
whale_pbr --headless --deferred --glint --glint-surfaces --frames 8 --deterministic
whale_pbr --headless --courtyard --fog --frames 8 --deterministic
```

Both exit 0 and render 8 frames. VUID count before the lane (same commands, pre-change binary
built from the parent commit): **0**. VUID count after: **0**. The sample graph never submits a
malformed gap; the new contract tests are the regression for that path. The GPU contract test and
the Glint capture-retry test run under the validation layer and report no VUIDs.

## 5. Risks

- The backbuffer remains single-target by contract. A future post-process that wants MRT into
  the swapchain must add an explicit offscreen target instead.
- `safe_light_direction()` chooses +Y rather than disabling the term. With a degenerate sun
  direction, direct lighting comes from overhead; this is deterministic and finite, but callers
  that want a disabled sun must zero the light colour/intensity themselves.
- Capture stamping now depends on the recording callback running. A graph that records the
  capture pass but never submits will mark the cards captured; the next submit path must still
  produce a valid atlas. The FrameGraph's side-effect marker keeps the capture pass live, so the
  culled case is limited to pipeline/preparation failures.
- No shader changed, so no shader validation run was required.
