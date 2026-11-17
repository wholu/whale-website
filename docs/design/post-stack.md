---
title: "R9: Post stack"
---
# R9: Post stack

Status: implemented. Scope: depth of field, velocity motion blur,
colour-grading LUT, vignette, film grain, sharpen, plus the execution order, GPU budgets, and
golden toggle matrix that make them testable.

## 1. Execution order

The order below is normative and comes from `docs/design/renderer2-spec.md` section 3. R9 owns
stages 5, 6, 9 and the display-referred part of stage 10; SSAO/lighting/SSR/TAA/exposure/bloom
were built by other lanes.

| # | Stage | Graph pass(es) | R9 |
|---|---|---|---|
| 1 | SSAO | `ssao.*` | context |
| 2 | Deferred lighting | `lighting` | context |
| 3 | SSR | `ssr.*` | context |
| 4 | TAA | `taa.resolve`, `taa.history` | context |
| 5 | Motion blur | `motion_blur.tile_x`, `motion_blur.tile_y`, `motion_blur` | yes |
| 6 | Depth of field | `dof.coc`, `dof.gather`, `dof.composite` | yes |
| 7 | Exposure | `exposure.*` | context |
| 8 | Bloom | `bloom.setup/down*/up*` | context |
| 9 | Grading | `post.grade` | yes |
| 10 | Tonemap + UI | `post.tonemap` | yes (sharpen, vignette, grain) |

`renderer::post_pass_order()` returns this list, a unit test asserts the relative order, and a
sample-graph test (`--graph-dot`) parses the compiled DOT dump to prove bloom is declared before
`post.grade`, so a pass inserted in the wrong place fails instead of silently changing the look.
Motion blur and
DoF sit after TAA because they read the velocity/depth the TAA resolve just consumed; DoF runs
after motion blur so a fast camera does not stack two different CoC interpretations (spec
section 3: DoF is skipped above 0.5 m/frame).

Grading is a scene-referred HDR pass with a log-shaper index. Bloom is thresholded from the
ungraded HDR and added in the tonemap; the LUT therefore cannot move the bloom threshold, which
is the same effective order UE uses (grade and tonemap inside the LUT pass).

## 2. Budgets

| Stage | 720p p95 ms | 1080p p95 ms |
|---|---:|---:|
| Motion blur | 0.25 | 0.65 |
| Depth of field | 0.30 | 0.75 |
| Exposure | 0.05 | 0.05 |
| Bloom | 0.40 | 0.85 |
| Grading | 0.25 | 0.55 |
| Tonemap (UI composite row) | 0.20 | 0.20 |
| **Post subset (SSAO…tonemap)** | **3.75** | **8.65** |

The spec merges grading and the tonemap curve into one row; the 0.25/0.55 budget covers both
`post.grade` and the display transform. The 0.20/0.20 row is the spec's separate UI composite
cost, tracked here as `Tonemap` because the sample composites in `post.tonemap`.

`renderer::evaluate_post_budget()` checks each stage against its own budget (renderer2-spec 6.2:
an overrun consumes reserve and may not borrow from another pass) and the post subset against
the R3 gate of 10.5 ms. It picks the 1080p column at or above 1.5 MP, the 720p column below.
Measured numbers come from the M28 benchmark harness (`whale_pbr --bench`), not from unit tests.

## 3. Effects

### 3.1 Motion blur (`MotionBlur.h`, `post_motion_blur*.frag`)

- Tile-max velocity: two separable 16-tap passes (`motion_blur.tile_x`, `.tile_y`) reduce the
  Rg16 velocity into one vector per 16x16 tile, keeping the vector with the largest length.
- Gather: eight symmetric taps along the tile vector; `shutter` scales the vector, and the
  length is clamped to `motion_blur_max_pixels`.
- The velocity convention is `pbr.vert`'s: UV-space `0.5 * (NDC_now - NDC_prev)` with Y negated.
  Pixel space is `velocity * resolution * shutter`.

### 3.2 Depth of field (`DepthOfField.h`, `post_dof_*.frag`)

- `dof.coc`: half-resolution colour plus signed normalised CoC in alpha. `DepthOfFieldCommon.ush`
  supplies the focal-region clamp and separate near/far transition ramps.
- `dof.gather`: nine golden-angle taps (Godot's `2.39996323` constant), each weighted by
  `smoothstep(tap_radius - 0.5, tap_radius + 0.5, min(sample_coc, centre_coc))`, so sharp
  foreground cannot bleed into a blurred background.
- `dof.composite`: full-resolution bilinear upsample, blended over the sharp source by
  `smoothstep(0.5, 1.5, coc_pixels)`; below half a pixel of CoC the sharp image is kept bit-exact.
- CoC equation: `saturate(aperture * 2 * |1 - focal/depth| * ramp)`; the CPU oracle is
  `renderer::dof_coc_pixels`. The 1-pixel gate is tested by quantising the CoC to a half-res
  8-bit target and reconstructing the radius.
- `dof_skipped_for_camera_speed()` implements the 0.5 m/frame rule; the sample rebuilds the
  graph when the gate flips so the passes disappear instead of running as a no-op.

### 3.3 Grading LUT (`ColorGrading.h`, `post_grade.frag`)

- 32³ volume flattened into a 1024x32 RGBA8 strip (UE `UnwrappedTexture3DSample` documents the
  same 2D unwrap). Two adjacent slices are sampled with hardware bilinear filtering and lerped
  on blue.
- Index shaper: UE `LinToLog` (14 stops, grey 0.18, index grey 444/1023) with the
  `LogToLin(0)` black offset, so scene-referred HDR survives an 8-bit LUT.
- Parameters: exposure, white balance, gain, gamma, contrast pivoted on 0.18 linear, Rec.709
  saturation. The CPU bake (`bake_grading_lut`) and the GPU pass share the equations, and the
  decode test (`sample_grading_lut_encoded`) asserts the LUT round-trips its own encoded
  coordinate within 1.5/255.
- 8-bit storage cannot represent negative channels. A grade that pushes a channel below zero
  (strong contrast plus saturation on a saturated input) clamps to 0, which is why the
  LUT-vs-reference test compares against the non-negative reference; within gamut the residual
  is under 2% of the largest channel.
- The LUT is baked on parameter change only; the texture is uploaded once per change.

### 3.4 Vignette, film grain, sharpen (`Tonemap.h`, `tonemap.frag`)

These are display-referred effects and live in the tonemap pass, matching UE
`PostProcessTonemap.usf`.

- Sharpen: four-neighbour cross, `delta = (l+r+u+d) - 4c`, applied with
  `-edge_mask * strength / 6`, where `edge_mask = saturate(1 - max |luma_c - luma_n|)` protects
  very bright HDR edges.
- Vignette: cosine-fourth law in aspect-corrected circle space
  (`scale = sqrt(2) / sqrt(1 + aspect²)`), so corners have the same brightness at 16:9 and 4:3.
  The mask is `lerp(border_tint, white, weight)` with a black default border tint (the usual
  darkening); `softness` is an exponent on the weight (1.0 = UE behaviour).
- Film grain: deterministic 24-bit integer hash in both C++ and GLSL; luma-weighted
  shadow/midtone/highlight intensities; `lerp(1, 1 + (noise - 0.5) * 0.5, intensity)` keeps the
  mean multiplier at 1 so grain never shifts exposure. MPEG-style "grain per frame" comes from
  the per-frame seed; the golden captures use a fixed seed.

All three default off (`TonemapParams::flags == 0`), so the existing PBR/editor/game golden
images are unchanged.

## 4. Golden toggles

`renderer::post_toggle_matrix()` is the canonical 14-row capture list:

- `all_off`
- one `<effect>_only` row per effect (six)
- `all_on`
- one `all_on_minus_<effect>` row per effect (six)

`tests/unit/renderer/test_post_stack.cpp` uses `tests/unit/renderer/PostGoldenScene.h`, a
deterministic CPU pipeline in the same order as the GPU passes:

1. asserts matrix completeness and bit disjointness;
2. renders eight CPU goldens (`all_off`, six `<effect>_only`, `all_on`) and compares them with
   `tests/golden/post/*.png` at the spec gate (SSIM >= 0.995, <= 0.5% of pixels over 2/255);
3. asserts every effect visibly changes the image (`mean_abs_error > 0.1`).

Regenerate the references after an intentional change:

```powershell
.\build\windows-x64\bin\whale_tests.exe --update-golden
```

GPU captures use the same matrix through the sample:

```powershell
$env:VULKAN_SDK='C:\VulkanSDK\1.4.363.0'
.\build\windows-x64\bin\whale_pbr.exe --post-toggle all_on --golden post_all_on.png --frames 30
.\build\windows-x64\bin\whale_pbr.exe --post-toggle all_on_minus_vignette --golden post_no_vignette.png --frames 30
```

## 5. Parameters (defaults)

| Setting | Default | Meaning |
|---|---:|---|
| `motion_blur_shutter` | 0.5 | fraction of a frame the shutter is open |
| `motion_blur_max_pixels` | 32 | clamp on screen-space velocity |
| `dof_focal_distance` | 12 m | focus plane |
| `dof_focal_region` | 3 m | in-focus band past the focus plane |
| `dof_near_transition` / `dof_far_transition` | 2 / 10 m | CoC ramps |
| `dof_aperture` | 0.5 | blur scale (UE `DepthOfFieldScale`) |
| `dof_max_coc_pixels` | 8 | full-resolution blur cap |
| `dof_max_camera_speed_m_per_frame` | 0.5 | skip threshold |
| `grade_exposure` / `grade_gain` | 1 / 1 | linear multiply |
| `grade_contrast` | 1 | power curve around 0.18 |
| `grade_saturation` | 1 | Rec.709 luma mix |
| `grade_white_balance_r/g/b` | 1 | per-channel multiply |
| `vignette_intensity` / `vignette_softness` | 0.35 / 1 | cosine-fourth strength |
| `grain_shadows/midtones/highlights` | 0.06 / 0.04 / 0.02 | per-band strength |
| `sharpen` | 0.5 | 0..1 UE `r.Tonemapper.Sharpen` scale |

## 6. Validation

- Unit tests: ordering, budgets, toggle matrix, depth linearisation, CoC contract (including
  the sub-pixel quantisation gate), golden-angle disk, speed gate, log-shaper round trip,
  identity LUT, parameter behaviour, LUT-vs-reference, vignette geometry, grain determinism and
  energy, sharpen identity/edge/HDR protection, motion-vector clamp and tap symmetry, display
  transform, and the golden toggle matrix.
- GPU validation: run the sample matrix under `--validation`; the RHI reports zero validation
  errors/warnings. Screenshots are attached to The feature report, not committed.

## 7. Known gaps

- A 2D strip LUT replaces the 3D texture UE uses because the RHI has no 3D texture format yet;
  sampling therefore costs two bilinear taps instead of one trilinear tap.
- Bloom is thresholded from the ungraded scene HDR and added in the tonemap, so a LUT cannot
  tint bloom. This is a deliberate separation: it keeps the bloom threshold stable under grading.
  Grading still runs on scene-referred HDR and does not include the bloom contribution.
- The DoF gather is a single-resolution half-res gather (spec's "2-pass gather"); no separate
  near/far bokeh layers.
- Motion blur falls back to a hard clamp instead of UE's scatter path when the velocity exceeds
  the gather range.
- Effect toggles for motion blur/DoF/grading select graph passes at build time
  (`--post-*` flags, or a graph rebuild when the DoF speed gate flips). Vignette/grain/sharpen
  are per-frame tonemap flags and can be changed without a rebuild.
- The FrameGraph has no transient aliasing yet (renderer2-spec R0 defers it), so each enabled
  effect allocates its own full-resolution target. At 720p the R9 chain adds roughly 31 MB
  (motion blur output + tiles, DoF colour/CoC/gather/composite, graded HDR) instead of the
  12 MB envelope in spec 6.1. Enabling the whole stack on the 1.5 GB MVP budget is still
  within tolerance, but this is the first thing aliasing should reclaim.
- GPU p95 numbers for these passes still come from the M28 harness on Intel UHD; the unit tests
  enforce the budget table, not the wall clock.

## 8. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessMotionBlur.cpp` | `kMotionBlurFilterTileSize = 16`, compute tile 8x8; `VelocityMax = MotionBlurMax/100`; `VelocityMaxInTiles = VelocityMax * ViewportWidth * (0.5/16)`; gather path gives up at `TileDistanceMaxGathered = 3.0` and switches to scatter. |
| `resources/UnrealEngine/Engine/Shaders/Private/PostProcessTonemap.usf` | Sharpen is a 4-neighbour cross with `LerpFactor = -EdgeMask * SharpenDiv6`; vignette multiplies scene and bloom before grain; grain is `lerp(1, FinalGrain, FilmGrainIntensity)` before the grading LUT. |
| `resources/UnrealEngine/Engine/Shaders/Private/PostProcessCommon.ush` | `ComputeVignetteMask` cosine-fourth-law branch (`Weight = rcp(Tan2Angle+1)^2`); `VignetteSpace` scales by `sqrt(2)/sqrt(1+AspectRatio^2)`; `UnwrappedTexture3DSample` unwraps a 3D LUT to 2D (`16x16x16 -> 256x16`). |
| `resources/UnrealEngine/Engine/Shaders/Private/GammaCorrectionCommon.ush` | `LinToLog`/`LogToLin` use `LinearRange=14`, `LinearGrey=0.18`, `ExposureGrey=444` over a 1023 index range. |
| `resources/UnrealEngine/Engine/Shaders/Private/DepthOfFieldCommon.ush` | Focus-region clamp `Depth = FocalDistance + max(0, Depth - FocalDistance - FocalRegion)`; transition `saturate(abs(Depth-FocalDistance)/NearOrFarTransition)`; thin-lens CoC `Aperture*F*(P-D)/(D*(P-F))`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessCombineLUTs.cpp` | `r.LUT.Size` defaults to 32; the LUT target is `A2B10G10R10` (falls back to `R8G8B8A8`); max LUT blend count is 5. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/bokeh_dof.glsl` | CoC in alpha (`-` near, `+` far with `DEPTH_GAP`); gather weight `smoothstep(radius-0.5, radius+0.5, limit)`; circular bokeh uses `GOLDEN_ANGLE`; composite `mix(color, bokeh, mix_amount)`. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/bokeh_dof_inc.glsl` | `GOLDEN_ANGLE = 2.39996323`; `DEPTH_GAP = 0.0`. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/tonemap.glsl` | Grading LUT sampled with `textureLod`; BCS applied as brightness (linear), contrast and saturation (non-linear sRGB), then optional LUT; debanding dithers at 8-bit. |
| `resources/WickedEngine/WickedEngine/wiRenderer.cpp` | Post shader families used as the naming/ordering reference: `motionblur_*`, `depthoffield_*`, `sharpenCS`, `tonemapCS`. |
| `resources/WickedEngine/WickedEngine/shaders/depthoffield_mainCS.hlsl` | Rings scale with `sqrt(maxcoc)` and sample a prefiltered colour; background/foreground are accumulated separately and lerped by CoC. |

`resources/` is read-only from `C:\Users\Niaow\whale\resources`; it is absent from this
worktree and nothing under it was modified.
