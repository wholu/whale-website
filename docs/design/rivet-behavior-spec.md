---
title: "Rivet behavior spec (room A)"
---
# Rivet behavior spec (room A)

Status: behavior extraction, written before the implementation commit.
Purpose: record the observable behavior and math of the reference temporal upscaler so the
implementation can be written from this spec plus public sources, without copying reference
code, identifiers, or file formats. See `docs/design/clean-room-policy.md`.

Note on process: This feature was executed by a single agent. The room split was therefore not
enforced by a separate implementer. Mitigation: this spec was written first, the shaders and
the C++ reference were written from the spec plus the public algorithms listed under "Public
basis", and the implementation deliberately uses different names, layouts and simplifications.
The report states that a strict two-room split was not used.

## 1. Pipeline behavior

The reference algorithm reconstructs an output-resolution frame from a lower-resolution,
jittered input frame plus a persistent history buffer:

1. Analyse the input depth/velocity neighbourhood and reproject the history.
2. Reject history where the surface is new (disocclusion), where shading changed, or where
   the projected pixel left the screen.
3. Clamp the remaining history to the local input colour distribution.
4. Blend history and input with a sample-count-aware weight.
5. Write the new history and resolve the output at the display resolution with a
   reconstruction filter.

Observations (reference):

- History is stored at output resolution by default; the history resolution multiplier is a
  cvar with range 100-200 % of output (`TemporalSuperResolution.cpp:65-71`).
- The history holds a maximum of 16 samples by default; the metadata encoding caps at 32
  (`TemporalSuperResolution.cpp:56-63`).
- The default shading-rejection mode trades stability against ghosting: mode 1 is described as
  more stable but "tends to have ghosting" (`TemporalSuperResolution.cpp:134-139`).
- Off-screen is defined as a camera cut or a projected position outside [-1, 1] in screen
  space. Disocclusion is only evaluated on screen (`TSRCommon.ush:487-494`).
- A rejected history is turned into a blend factor; the previous-weight multiplier is
  `(1 - blend) / blend` (`TSRCommon.ush:496-504`).
- Prediction completeness ramps with `saturate(validity * MAX_SAMPLE_COUNT - 0.2)`
  (`TSRCommon.ush:481-484`).

## 2. Jitter

- The upscaler consumes a jittered input; the jitter is a sub-pixel offset applied to the
  projection matrix only. The reference's temporal sequence is not specified in these files;
  the widely used low-discrepancy choice is a Halton(2,3) sequence. This implementation uses
  Halton(2,3) with 8 and 16 frame variants, offsets in [-0.5, 0.5) input pixels.
- Reprojection must use unjittered view-projection matrices; otherwise the history inherits
  the jitter. The existing engine velocity path already follows that rule
  (`shaders/glsl/pbr.vert:63-74`).

## 3. Reprojection

- The reference derives a previous screen position from the screen velocity
  (`TSRClosestOccluder.ush:205-208`), and treats the camera-cut case as off screen
  (`TSRCommon.ush:487-494`).
- Static geometry can also be reprojected from the previous view-projection. Our v1 uses the
  velocity buffer for moving pixels and a view-projection reconstruction for static pixels
  (velocity == 0), which also fixes sky history under camera rotation.

## 4. Disocclusion

- The reference compares the previous closest device depth against the current world depth.
  Its world-space tolerance is:

  `epsilon = pixel_world_radius(prev_depth) * 3.0 * 2.0 + depth_error`

  and the rejection amount is `saturate(2 - |delta| / epsilon)`
  (`TSRClosestOccluder.ush:273-282`).
- Disocclusion is combined with the camera-cut/off-screen test (`TSRCommon.ush:487-494`).
- Our v1 keeps a full previous-depth buffer instead of the reference's packed closest-occluder
  buffer. The tolerance formula is reused with `pixel_depth_error = 3` and
  `radius_to_diameter = 2`. The v3 `rivet-cop` lane (opt-in) gathers a previous depth/normal
  neighbourhood and keeps the closest normal/velocity-consistent candidate, then applies the
  same tolerance to the packed depth; it is a gather approximation, not the reference's atomic
  scatter buffer (`docs/rivet-cop.md`).
- Normals: the reference analyses geometry gradients in screen space. Our v1 stores the
  previous world normal and rejects when `dot(n_prev, n_cur) < 0.9`, only on the deferred path
  where a normal buffer exists.

## 5. History rejection and clamping

- The input colour neighbourhood is filtered with a spatial kernel and its min/max box is
  accumulated over the kernel taps (`TSRUpdateHistory.usf:1329-1359`).
- The reprojected history colour is clamped to that box before blending
  (`TSRUpdateHistory.usf:1519-1524`).
- History validity is also clamped by output pixel velocity:
  `MaxValidity = 1 - amplitude * saturate(pixel_velocity / speed)` and raised again by the
  relative luma difference between filtered input and history
  (`TSRUpdateHistory.usf:1526-1543`).
- Low-frequency rejection and a rejection-to-blend mapping control how much history survives
  (`TSRUpdateHistory.usf:1218-1274`).
- Our v1 uses variance clipping: `[mean - gamma * stddev, mean + gamma * stddev]` over the
  current 3x3 colour neighbourhood, with `gamma` rising from 1.0 to 2.0 with pixel motion.
  This is the public Salvi / Karis neighbourhood-clamp family, not the reference's exact
  filter.
- Luminance rejection: relative luma difference above a threshold raises the blend weight
  toward the current frame; our default threshold is 0.45.

## 6. History rectification

- The reference keeps a high-frequency colour term and re-blends it with tone weights so the
  history does not lose detail (`TSRUpdateHistory.usf:1095-1103`, `1519-1524`).
- Our v1 implements rectification as a high-pass restoration of the reprojected history:
  `h' = h + strength * (h - blur(h))`, clamped to >= 0. The blur is a 4-tap bilinear average
  around the reprojected position. This counteracts the repeated resampling blur of an
  exponential history.

## 7. Reconstruction filter (upscale)

- The reference computes Catmull-Rom taps with the Stubbe 5-tap decomposition
  (`TSRKernels.ush:355-395`).
- Its upscaling weight distribution is a quartic falloff:
  `w = saturate(1 - 1.9*x^2 + 0.9*x^4)`, `x^2 = saturate(upscale_factor^2 * |delta|^2)`
  (`TSRKernels.ush:439-447`).
- Our v1 uses that weight function as the "Lanczos-lite" reconstruction kernel with
  `upscale_factor = 1 / scale` and tap deltas in input texels, plus a depth-similarity weight
  so a foreground tap cannot ring into the background.
- Our history resampling uses the 9-tap Catmull-Rom form already present in the engine TAA
  shader (`shaders/glsl/taa_resolve.frag:17-45`), kept for consistency.

## 8. Sharpening

- The reference's convolution network contains a 3x3 sharpen stage
  (`TSRConvolutionNetwork.ush:644`) and the engine post stack has an energy-preserving
  cross sharpen (`docs/design/post-stack.md`, `renderer::sharpen_cross`).
- Our v1 uses an energy-preserving 3x3 unsharp kernel:
  `center = 1 + 8s/9`, all other taps `= -s/9`, so the weights sum to 1 for any strength.

## 9. Debug views

The reference exposes visualization ids 1, 2 and 3 for parallax disocclusion, history
rejection and history clamp (`TSRVisualize.usf:624-635`). Our `--rivet-debug` maps:

| Value | View |
|---|---|
| 1 | history: accumulated sample count (white = full history) |
| 2 | rejection: red = disoccluded/off-screen, yellow = luma reject, green = accepted |
| 3 | clamp: blue = history clipped, white = unclipped |

## 10. Budgets and invariants

- Output gate: 720p internal -> 1440p output at `--rivet-scale 2`; the scene passes must render
  at 1280x720 while tonemap/UI render at 2560x1440.
- Ghosting budget: <= 1 % of the moving object's area may show history bleed, and the trail
  must not exceed 2 internal pixels. Measured on the synthetic emissive box scene.
- History must never contain NaN/Inf; the resolve replaces a non-finite result with the
  current frame.
- History resets on: texture (re)creation, render-scale change, output resize, camera cut
  (teleport > 2 m/frame or > 15 degrees/frame), and an explicit request.
- Default output (no `--rivet`) must be pixel-identical to the pre-lane build.

## Public basis

- Salvi, "An Excursion in Temporal Supersampling" (GDC 2016): variance clipping.
- Karis, "High-Quality Temporal Supersampling" (SIGGRAPH 2014): neighbourhood clamp and
  history weighting.
- Catmull-Rom / Stubbe bicubic decomposition; Kaiser/B-spline style reconstruction weights.
- Rivet kernel weight polynomial as cited above (math only; reimplemented with different code).
- Engine TAA pass (`Taa.h`, `taa_resolve.frag`) for the existing history/velocity conventions.
