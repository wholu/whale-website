---
title: "Colour pipeline (P0 #1)"
---
# Colour pipeline (P0 #1)

Status: implemented. Base `16fb3e0`. Scope: end-to-end colour-management audit, tone operators,
EV100 exposure, histogram percentile metering, 8-bit dither, a 24-patch reference chart, and the
tests that pin each conversion. The default capture is byte-identical to `main`.

## 1. Chain

```
material base colour (linear)      base-colour texture (sRGB8 -> hardware decode)
            |                                    |
            +----------------+-------------------+
                             v
                 pbr.frag / gbuffer.frag writes linear colour
                             |
      forward: HDR Rgba16Float        deferred: albedo Rgba8Srgb (hardware encode)
                                             |
                                   deferred_light.comp samples sRGB (hardware decode)
                                             |
                                             v
                                   lit HDR Rgba16Float
                                             |
                  TAA / motion blur / DoF / grading (all scene-linear, half float)
                                             |
                  exposure texture (1x1 Rg16Float, r = log2 exposure)
                                             |
                       scene * 2^exposure (bloom thresholded post-exposure)
                                             |
                  tonemap operator (ACES / AgX / neutral) + optional 8-bit dither
                                             |
             sRGB attachment: write display-linear, hardware encodes exactly once
             UNORM attachment: shader encodes exactly once (TonemapFlagEncodeSrgb)
                                             |
                      UI: UNORM sRGB values decoded to linear, hardware re-encodes
                                             |
                       capture: raw bytes are already display-encoded -> PNG
```

Every boundary carries exactly one transfer:

| Boundary | Encode | Decode | Evidence |
|---|---|---|---|
| base-colour texture | asset cooker/upload marks it `Rgba8Srgb`/`Bc7Srgb` | sampler hardware | `engine/renderer/src/AssetUpload.cpp:31` |
| GBuffer albedo | fragment writes linear into `Rgba8Srgb` (`GBufferFormats::kAlbedo`) | lighting pass sampler | `engine/renderer/include/whale/renderer/GBuffer.h:33`, `shaders/glsl/gbuffer.frag:101` |
| normal / ORM / flags | UNORM, no transfer (data textures) | raw | `shaders/glsl/gbuffer.frag:71-82` |
| forward HDR | `Rgba16Float`, linear | linear fetch | `samples/pbr/main.cpp:3736` |
| grading LUT | RGBA8 log-shaper, not sRGB | `log_to_lin` | `shaders/glsl/post_grade.frag:25-34` |
| tonemap out | one sRGB encode (hardware or `TonemapFlagEncodeSrgb`) | — | `shaders/glsl/tonemap.frag:268-276` |
| UI composite | UI target is UNORM holding sRGB | shader decodes when the swapchain is sRGB | `shaders/glsl/ui_composite.frag:6-28` |
| screenshot | bytes copied, BGRA swizzled, no transfer | — | `samples/pbr/main.cpp:1004-1025` |

### Audit findings

1. **Missing shader encode on BGRA8 UNORM.** The sample and the game renderer chose
   `TonemapFlagEncodeSrgb` only when the swapchain format was `Rgba8Unorm`. A surface that falls
   back to `Bgra8Unorm` would have written display-linear values into an 8-bit UNORM target,
   producing too-dark output. Both now set the flag for either UNORM format
   (`samples/pbr/main.cpp`, `engine/game/src/GameRenderer.cpp`). The default `Bgra8Srgb` path is
   unchanged.
2. **Exposure settings were ignored in automatic mode.** `AutoExposure::record_adapt()` hard-coded
   `key = 0.18`, `speed_up = 3`, `speed_down = 1` and `compensation = 0`, so
   `--exposure-key`/`--exposure-compensation` did nothing while auto exposure was on. It now uses
   the settings captured at graph build. Defaults are the same numbers, so the default response is
   preserved.
3. **Manual exposure texture was stale.** `add_to_graph()` recomputed the log exposure from
   `manual_ev100` but never re-uploaded the 1×1 texture, so a changed `--ev100` did not reach the
   tonemap. The texture is re-uploaded when the settings change.
4. **No double encode found.** The remaining boundaries are correct. The historical concern in
   `docs/deferred.md` is only the 8-bit sRGB albedo round-trip, not a missing transform.

## 2. Tone operators

`--tonemap aces|agx|neutral` (default `aces`). The operator receives scene-linear colour after
exposure and writes display-linear colour in [0,1]; the sRGB encode follows once.

| Operator | ID | Curve | Default |
|---|---:|---|---|
| `aces` | 0 | Stephen Hill RRT+ODT fit (unchanged from main) | yes |
| `agx` | 1 | Bjorn Ottosson AgX base: inset 3×3, log2 encode `[-12.47393, 4.026069]`, 7th-order sigmoid, outset 3×3 | no |
| `neutral` | 2 | Khronos PBR Neutral: toe offset, shoulder from 0.76, 0.15 desaturation | no |

All three are implemented clean-room from the published equations; no reference shader text,
identifier or matrix layout was copied. The CPU oracle is
`engine/renderer/src/ColorPipeline.cpp`; the GLSL mirror is `shaders/glsl/tonemap.frag`.

Constants:

- ACES input/output matrices: the existing 3×3 fits, unchanged.
- AgX log range: `min = -12.47393`, `max = 4.026069` in log2.
- AgX sigmoid: `15.5x⁶ − 40.14x⁵ + 31.96x⁴ − 6.868x³ + 0.4298x² + 0.1191x − 0.00232`.
- Neutral: `start = 0.76`, `toe coefficient = 6.25`, `desaturation = 0.15`.

`--tonemap-white-point W` pre-scales scene luminance by `1/W` before the operator. `W = 1` is a
bit-exact no-op, so the default path is unchanged. This is a scene-referred scale, not a
per-operator normalized display white.

`--tonemap-exposure E` is an extra linear multiplier applied after the metered exposure texture
(`TonemapParams::exposure`, default 1.0). It is deliberately separate from `--exposure-compensation`,
which changes the metered exposure target.

## 3. Exposure

- Manual exposure: `exposure = 1.2 / (1.2 · 2^EV100) = 2^-EV100` with the historical
  compensation of 1.2. EV100 0 → exposure 1.0.
- Automatic metering (default): quarter-resolution log-luminance reduction, mean log luminance,
  target `log2(key) − mean + compensation`, asymmetric step (3 stops/s up, 1/down), clamped to
  ±10 stops. This is unchanged.
- `--ev100 E` selects manual exposure at `E` and turns auto exposure off.
  `--auto-exposure-percentile P` turns auto exposure on and meters the P-th percentile of a
  256-bin log-luminance histogram instead of the mean. If both are given, percentile wins and a
  warning-worthy combination is documented here rather than silently coalesced.
- Percentile path: `exposure_histogram.comp` builds the bins (8×8 groups, 4×4 pixels per
  invocation, atomics), `exposure_percentile.comp` scans the 256 bins, interpolates inside the
  crossing bucket, writes the result to a 1×1 `Rgba16Float` image and clears the bins for the next
  frame. `exposure_adapt.frag` selects mean or percentile with `AdaptParams::metering`.
- Histogram range: `log2` luminance `[-12, 12]`, 256 bins, bin width `24/256 = 0.09375` stops.
- Calibration: `EV100 = 3 + log2(L)` (ISO 100, K = 12.5). The courtyard's sun-derived EV100 is
  logged at start-up (`exposure: sun-calibrated EV100 ...`); on the reference run at 10:00 it is
  **-0.015** (manual exposure 1.0104). `--ev100 -0.015` reproduces the default manual exposure.
- Speed: percentile path adds one 32×32-tiled histogram dispatch plus one single-thread resolve.
  It is only built when `--auto-exposure-percentile` is present; the default graph is byte-identical
  and has no extra pass. Cost is one 1 KB storage buffer (256 `uint`) and one 1×1 `Rgba16Float`
  texture; the resolve is one thread because 256 bins are cheaper to scan serially than to
  prefix-scan on the GPU.

## 4. Dither

`--tonemap-dither` (default off) applies an 8×8 ordered Bayer offset in display-encoded space,
immediately before the 8-bit quantiser:

```
offset(x,y) = ((bayer8(x,y) + 0.5) / 64 − 0.5) / 255
```

The 64 thresholds sum to zero exactly, so the tile mean display value is unchanged
(energy-preserving); amplitude is ±0.492 of one 8-bit code. With an sRGB attachment the shader
decodes the dithered value back to linear so the hardware encode reproduces the intended code.
With a UNORM attachment the shader encodes first. Flag off is a literal no-op.

## 5. Reference chart

`--color-chart` replaces the scene with 24 emissive patches (6×4) facing a fixed camera at
`z = 4.30`. Bloom, TAA and direct/IBL lighting are disabled and exposure defaults to EV100 0
(exposure 1.0), so a captured patch centre is exactly:

```
patch_linear -> * exposure -> tonemap(op) -> sRGB8 -> captured byte
```

The sample measures every patch centre after capture and logs:

```
color: chart <op>: 24 patches, DeltaE2000 mean <m> max <x>, peak channel <p>
```

Measured on the reference machine, 1280×720 (`--color-chart --frames 2`, Vulkan validation on):

| Operator | mean ΔE2000 vs exact operator | max ΔE2000 | Peak channel | Screenshot |
|---|---:|---:|---:|---|
| `aces` | 0.137 | 0.317 | 0.788 | `docs/screenshots/color-chart-aces.png` |
| `agx` | 0.146 | 0.473 | 0.894 | `docs/screenshots/color-chart-agx.png` |
| `neutral` | 0.147 | 0.538 | 0.922 | `docs/screenshots/color-chart-neutral.png` |

The ΔE is measured against the exact CPU operator reference at the same exposure, so it isolates
encode/quantise error from the operator's look. A separate operator-vs-ideal (no tonemap) ΔE is
not asserted because a tone curve is supposed to change the chart; the unit test reports the
quantisation numbers above (`aces` 0.154/0.604, `agx` 0.130/0.320, `neutral` 0.146/0.538) and the
white-furnace test pins neutrality and range.

The first AgX capture reported mean ΔE 3.99: `tonemap.frag` had listed the published outset matrix
rows where GLSL expects columns, transposing it and tinting neutral patches (the CPU oracle used
the correct orientation). The matrices are now column-major in both, a neutral input stays neutral,
and the tabulated numbers are from the re-run. Screenshots and captures are 8-bit PNG in the
display encoding; channel peak stays below 1.0, so no patch clips.

## 6. Flags

| Flag | Default | Effect |
|---|---|---|
| `--tonemap aces\|agx\|neutral` | `aces` | select the tone operator |
| `--tonemap-exposure F` | 1.0 | extra linear scale after metered exposure |
| `--tonemap-white-point F` | 1.0 | scene-referred pre-scale `1/F` |
| `--tonemap-dither` | off | 8-bit ordered dither |
| `--ev100 F` | sun calibration | manual EV100 exposure (auto exposure off) |
| `--auto-exposure-percentile F` | off | histogram percentile metering `(0,1)` |
| `--exposure-speed-up F` / `--exposure-speed-down F` | 3 / 1 | adaptation speed in stops/s |
| `--color-chart` | off | 24-patch scene + ΔE log |

## 7. Tests

`tests/unit/renderer/test_color_pipeline.cpp` (CPU, no device):

| Test | Proves |
|---|---|
| `color_srgb_round_trip_is_exact_within_float` | sRGB encode/decode inverse; 8-bit round trip within one code |
| `color_tonemap_black_white_endpoints_and_monotonicity` | all operators: black ≈ 0, white ≤ 1 and ≥ 0.8, monotone, neutral |
| `color_tonemap_default_is_the_aces_reference` | default chain matches the pre-existing ACES reference within 1e-6 |
| `color_tonemap_nan_and_inf_are_guarded` | NaN/Inf inputs produce finite [0,1] output |
| `color_ev100_math` | EV100 ↔ exposure, ISO 100 calibration |
| `color_exposure_adaptation_is_asymmetric_and_bounded` | reset, asymmetric speed, clamp |
| `color_histogram_bucket_mapping` / `color_histogram_percentile_matches_distribution` | bucket edges, percentile interpolation, monotonicity, empty histogram |
| `color_dither_is_zero_mean_and_energy_preserving` | exact zero tile mean, more codes, unchanged tile average |
| `color_chain_round_trip_of_known_linear_value` | known linear value → chain → 8-bit → decode |
| `color_chart_quantisation_delta_e` | 24 patches, mean/max ΔE versus exact operator |
| `color_chart_has_24_distinct_patches` | 24 finite, distinct linear patches |
| `color_white_furnace_stays_neutral_and_in_range` | flat white/4/16/64 stays neutral, ≤ 1, monotone |
| `color_swapchain_encode_policy` | UNORM targets request the shader sRGB encode; sRGB/HDR targets do not (no double encode) |
| `color_delta_e_2000_reference_pairs` | CIEDE2000 against the published Sharma pairs |

GPU/reference checks:

- default 1280×720 capture is byte-identical to a `16fb3e0` baseline built in the same worktree
  and with the same compiler: `docs/screenshots/color-default.png`,
  `build/color-baseline-main.png` and `build/color-default-parity.png` share SHA-256
  `2D7A9ECB…` (the committed `tests/golden/pbr_headless.png` predates the sky-atmosphere change,
  so it is not a valid default-path baseline).
- `--color-chart` captures for aces/agx/neutral, inspected upright, peak channel < 1.0; the
  ΔE2000 numbers are in section 5.
- `--tonemap-dither` capture at 720p (`docs/screenshots/color-dither.png`); banding check in the
  sky gradient, no validation messages.
- Every capture above ran with Vulkan validation enabled (`Vulkan instance created
  (validation=true)`) and reported no errors.

## 8. Limitations

- The percentile meter uses a single percentile, while the reference implementation averages the
  histogram between a low and a high percentage. The single value is deterministic and easier to
  test; extending the resolve to a range is a small follow-up.
- Histogram metering is raster/compute only when the device reports compute + storage image.
  Without them the flag is ignored and the mean path stays active.
- `--tonemap-white-point` is a pre-scale. ACES/AgX/neutral each have their own white end, so the
  flag does not normalize display white to 1.0.
- Dither is ordered 8×8, not blue noise. It removes 8-bit banding but can show a faint pattern on
  synthetic gradients at 1:1 zoom.
- AgX is the base curve only: no look, CDL or chroma attenuation beyond the published outset.
- The chart measurement assumes the patch centre is visible and unoccluded; it is skipped with a
  warning if a patch projects outside the frame.
- Default captures stay byte-identical because every new parameter is additive with a no-op
  default (operator 0, exposure 1.0, white point 1.0, dither off, percentile 0).

## 9. Sources read

Two-room split: room A read the files below and recorded the behaviour; room B implemented from
the public equations in `docs/color-pipeline.md` and the CPU/GLSL oracle above. No code, names or
shader text were copied. `resources/` was read-only from `C:\Users\Niaow\whale`; nothing under it
was modified.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/TonemapCommon.ush` | `TONEMAPPING_METHOD_ACES` is operator 1 and the file switches ACES v1/v2 implementations (`:24`, `:9-19`); output-device ids separate tone-curve and no-tone-curve paths (`:30-36`). |
| `resources/UnrealEngine/Engine/Shaders/Private/PostProcessTonemap.usf` | `BackbufferQuantizationDithering` is applied with the film grain as the last colour operation before output (`:105`, `:606`). |
| `resources/UnrealEngine/Engine/Shaders/Private/PostProcessHistogramCommon.ush` | Eye adaptation exposes low/high percent settings (`:9-10`); histogram size defaults to 64 and buckets are fetched from a packed texture (`:89-116`). |
| `resources/UnrealEngine/Engine/Shaders/Private/PostProcessEyeAdaptation.usf` | Exposure target is `TargetAverageLuminance / 0.18` (`:173`); the histogram percentile average excludes outliers between `MinFractionSum` and `MaxFractionSum` (`:278-321`). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessEyeAdaptation.cpp` | Low/high percent are clamped to 1..99 percent (`:588-589`); exposure scale is `kMiddleGrey / max(0.0001, Exposure)` times compensation (`:807-810`). |
| `resources/UnrealEngine/Engine/Shaders/Private/ACES/ACESOutputTransform.ush` | The reference implementation is the ACES 2.0 output transform (`:3`) using Hellwig 2022 JMh (`:315-342`); confirms our simpler fit is a look-level approximation, not the ACES 2.0 reference. |
| `resources/UnrealEngine/Engine/Shaders/Private/ACES/ACESTonescale.ush` | ACES 2.0 tonescale constants include output grey `10.013` nits and `w_g = 0.14` (`:36-37`); not used, documented as the target if a reference ACES 2.0 path is added. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/tonemap.glsl` | ACES branch cites the BakingLab fit and uses an `exposure_bias` of 1.8 (`:117-121`); AgX is explicitly an approximation of Blender's LUT (`:175-224`); dither is applied after encode (`:841-851`, `:946-951`). |
| `resources/WickedEngine/WickedEngine/shaders/tonemapCS.hlsl` | ACES fitted is the reference curve (`:30`); sRGB encode happens before the grading LUT (`:150-164`); dither is `(dither − 0.5)/64` before the 8-bit output (`:178-181`). |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/PostProcessing/Tonemap.azsli` | AgX inset/outset and the `[-12.47393, 4.026069]` log range (`:79-151`); Khronos PBR Neutral with 0.76 shoulder and 0.15 desaturation (`:172-196`); manual exposure is `pow(2, exposure)` (`:200-203`). |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/PostProcessing/Tonemap.azsli` | Extended Reinhard's white-point parameter (`:20-38`) was reviewed and rejected for the default because it would change the existing goldens. |
| Public: Bjorn Ottosson, "AgX" (2022) and the Khronos PBR Neutral specification | AgX inset/outset, log range, sigmoid polynomial; neutral toe/shoulder/desaturation equations. |
| Public: CIEDE2000, Sharma et al. (2005) test data | ΔE2000 reference pairs used by `color_delta_e_2000_reference_pairs`. |
