---
title: "Rivet temporal super resolution: reprojection, rejection, jitter, resolve"
---
# Rivet temporal super resolution: reprojection, rejection, jitter, resolve

Status: implemented. Base `8228888`.
Scope: extend the single Rivet temporal upscaler that already lives in
`engine/renderer/rivet/` and `shaders/glsl/rivet_*`. No second upscaler, no second history, no
change to TAA. Naming follows `docs/design/naming.md`: the feature is **Rivet**; the licensed
reference and its shader directory appear only in the citation table at the end.

This lane adds:

1. an explicit, bounded history weight (`kMinHistoryBlend`, `kMaxHistoryWeight`);
2. a three-point quality ladder (`performance`, `balanced`, `quality`) with selectable history
   filtering and output reconstruction;
3. a 4x4 Catmull-Rom reconstruction kernel next to the existing bilinear and Lanczos-lite
   kernels, and a dynamic Lanczos-lite support radius for 1x, 2x, 3x and 4x;
4. CPU oracles and tests for the ladder, Catmull-Rom weights, the bounded weight, a moving-object
   ghost probe, a disocclusion probe, the COP missing/dilated rules, velocity-rejection spatial
   fallback, and GPU/CPU reconstruction parity at all four upscale factors;
5. aligned CPU/GPU depth epsilons and 1280x720 native + 2x captures with zero validation
   messages.

## 1. Rules

### 1.1 Jitter

`rivet::jitter_offset(frame, 16)` returns a deterministic Halton(2,3) sub-pixel offset centred on
zero, in internal pixels:

```
index  = frame_index % sample_count + 1     // +1 skips the origin
offset = (halton(index, 2) - 0.5, halton(index, 3) - 0.5)
```

The sequence is sampled at 16 frames per cycle (`samples/pbr/main.cpp`, the Rivet jitter branch),
inverted with the internal render extent, and added to the unjittered projection only for scene
passes. The velocity buffer and the reprojection matrices use the unjittered projection, so the
jitter never enters the history. The bounds are `[-0.5, 0.5)` on both axes; the unit test also
checks uniqueness, the zero mean and determinism.

### 1.2 Motion-vector reprojection

For a current top-down UV and device depth:

```
clip   = (uv.x * 2 - 1, 1 - uv.y * 2, depth, 1)
world  = inverse(current_view_projection) * clip
prev   = previous_view_projection * world
prev_uv = (prev.x / prev.w * 0.5 + 0.5, 0.5 - prev.y / prev.w * 0.5)
```

`world.w` and `prev.w` are both guarded by `1e-6`; a non-positive `prev.w` is behind the previous
camera and is reported as off screen. Velocity wins when the Rg16Float pair is non-zero:
`previous_uv = current_uv - velocity`; the previous view-projection is the fallback for static
pixels, sky and camera rotation. Velocity validation rejects NaN/Inf and clamps a displacement
larger than `max_velocity_screen` (default 0.25 screen/frame) and marks the history invalid.

### 1.3 History rejection (clamp + disocclusion)

The resolve combines these signals (`rivet::history_confidence()` mirrors the shader):

| Signal | Rule | Result |
|---|---|---|
| reset | first frame, resize, camera cut, explicit request | `alpha = 1`, history discarded |
| off screen | reprojected UV outside `[0, 1]`, or behind the previous camera | `alpha = 1` |
| velocity | NaN/Inf or `|v| > 0.25` screen/frame | invalid, `alpha = 1` |
| depth | `|linear(cur) - linear(prev)| > 2 * tan_half_fov_y * depth / height * reject_px * 2` (`reject_px = 3`) | `alpha = 1` |
| normal | `dot(n_cur, n_prev) < 0.9` on the deferred path | `alpha = 1` |
| closest occluder | optional COP candidate fails its normal or guide-velocity guard | `alpha = 1` |
| COP missing | COP is enabled, the pixel is not sky, and no previous candidate exists in the gather | `alpha = 1` (disocclusion) |
| luma | `|luma(cur) - luma(hist)| / max(luma(cur), luma(hist)) > 0.45` | `alpha = max(alpha, 0.5)` |

The surviving history is clipped to the current neighbourhood before the blend. The default
`balanced` / `quality` clamp is a YCoCg variance box over a 3x3 or 5x5 tap grid:

```
Y  = (R + 2G + B) / 4,  Co = (R - B) / 2,  Cg = (-R + 2G - B) / 4
box_min = max(observed_min, mean - gamma * deviation)
box_max = min(observed_max, mean + gamma * deviation)
history' = clamp(history, box_min, box_max)
```

The observed min/max intersection prevents a large gamma from admitting a colour that is not in
the neighbourhood at all. `performance` uses the legacy RGB 3x3 box. The history weight is
bounded, not unbounded exponential:

```
alpha = max(1 / min(sample_count + 1, 16), mix(1/16, 1/4, min(motion_px / 16, 1)))
history_weight = 1 - alpha,  therefore history_weight <= 15/16 = 0.9375
```

A rejected pixel has `alpha = 1`, so its history weight is exactly zero.

#### Clamp mode 0 (legacy RGB) is frozen

`clamp_mode = 0` is the v1 RGB 3x3 box and is deliberately not the mode-1 formula:

```
gamma = mix(1, 2, smoothstep(0, 8, |velocity_pixels|))
box_min = mean - gamma * deviation
box_max = mean + gamma * deviation
```

Two consequences are part of the contract rather than defects:

- `RivetSettings::clamp_gamma` is **ignored** in mode 0. The setting applies to mode 1 only;
  mode 0 keeps its motion-driven 1 -> 2 ramp so the v1 image is unchanged.
- The box does **not** intersect the observed neighbourhood min/max. Mode 1 does
  (`clamp_history()` and the shader's YCoCg branch use `max(observed_min, mean - gamma*dev)`).
  The CPU oracle `rivet::neighbourhood_box()` mirrors mode 0 exactly, so CPU/GPU parity is
  intentional even though the two modes differ.

#### COP missing and dilated-candidate rules

Two shader-only rules are now modelled by `resolve_pixel()` and documented here:

| Rule | Shader condition | CPU oracle | Effect |
|---|---|---|---|
| COP missing | `cop_missing && device_depth < 0.999999` | `ResolveInputs::cop_missing` | forces a disocclusion; the history is never treated as trusted just because the centre reprojection is on screen |
| Dilated candidate | `packed.valid && !packed.center` | `ResolveInputs::cop_dilated` | skips **both** the high-pass rectification and the variance clamp; the candidate is an exact texel of the thin surface's own history and the current 3x3 is background-dominated |

`history_confidence()` treats a missing candidate and a velocity-mismatched candidate as
invalid, and both request the spatial fallback when it is enabled and the reprojection is on
screen. On the GPU the guide-velocity check is part of `packed.consistent` (there is no separate
shader branch); the CPU oracle exposes `DisocclusionInputs::cop_velocity_rejected` for tests and
diagnostics. A dilated candidate is valid history: it skips rectification and the clamp, but it is
not a rejection and does not request the spatial fallback.

#### Epsilon contract

The CPU oracle uses the shader floors exactly; the remaining difference is float rounding only.

| Quantity | Shader | `Rivet.cpp` |
|---|---|---|
| projection `w` guard | `abs(world.w) < 1e-6`, `previous.w <= 1e-6` | `kDepthEpsilon = 1e-6` |
| linearize near/far floor | `max(near, 1e-4)`, `max(far, near + 1e-4)` | `kLinearizePlaneEpsilon = 1e-4` |
| linearize denominator floor | `max(denominator, 1e-5)` | `kLinearizeDenominatorEpsilon = 1e-5` |
| disocclusion threshold floor | `max(depth_epsilon, 1e-5)` | `kDisocclusionEpsilon = 1e-5` |
| tangent / lens floor | `max(tan_half_fov_y, 1e-5)` | `kLensEpsilon = 1e-5` |

### 1.4 History rectification

The reprojected history is restored with a high-pass term before clipping:

```
h' = max(h + rectification * (h - blur4(h)), 0),  rectification in [0, 0.5]
blur4 = 0.25 * (h(+0.5,+0.5) + h(-0.5,+0.5) + h(+0.5,-0.5) + h(-0.5,-0.5))
```

This counteracts the repeated resampling blur of the accumulation. `performance` sets
`rectification = 0`, so the four blur taps are not fetched.

### 1.5 Resolve and reconstruction

- **History fetch.** `balanced` and `quality` use a separable Catmull-Rom evaluated as nine
  bilinear taps (`history_filter = 1`). `performance` uses one bilinear tap
  (`history_filter = 0`).
- **Reconstruction.** Three kernels are selectable per output pixel at
  `output / internal = upscale`:
  - `0` bilinear: 2x2 taps (performance);
  - `1` Lanczos-lite: `w = saturate(1 - 1.9x^2 + 0.9x^4)`, `x^2 = saturate(|delta|^2 / upscale^2)`.
    The quartic reaches zero at `|delta| = upscale`, so the dynamic support radius is
    `ceil(upscale)` and the tap count is `(2*ceil(upscale)+1)^2` (balanced, the previous
    default): 3x3 at 1x, 5x5 at 2x, 7x7 at 3x, 9x9 at 4x. `rivet::lanczos_lite_radius()` /
    `lanczos_lite_tap_count()` expose the same formula and the GPU parity test runs all four
    factors;
  - `2` Catmull-Rom: the separable 4-tap basis
    `{-0.5t^3+t^2-0.5t, 1.5t^3-2.5t^2+1, -1.5t^3+2t^2+0.5t, 0.5t^3-0.5t^2}` over a 4x4
    support (quality).
  Every reconstruction tap carries the same linear-depth similarity term; a tap across a
  silhouette is attenuated to 5% instead of ringing into the foreground.
  `rivet::reconstruction_depth_similarity()` mirrors the shader ramp and
  `rivet::reconstruct_lanczos_lite(..., depth_similarity)` accepts the per-tap multipliers, so
  the GPU parity test covers depth attenuation as well as the kernel weights.
- **Sharpen.** Energy-preserving 3x3 unsharp: centre `1 + 8s/9`, all other taps `-s/9`. The
  weights sum to 1, so a flat field is unchanged; `performance` sets `s = 0` and the graph skips
  the pass entirely.

All three reconstruction modes share the same CPU oracles (`rivet::reconstruct_bilinear`,
`rivet::reconstruct_catmull_rom`, `rivet::lanczos_lite_weight`) and the GPU parity test.

### 1.6 Upscale changes are owned by the settings

`RivetPass::resize(device, upscale)` recreates the internal history and is the only place the
device argument is authoritative: the device must be the one passed to `create()`; a different
device is rejected with a log error instead of silently reusing the old size/pipelines.
`RivetSettings::upscale` is the runtime authority: `add_to_graph()` compares it with the current
scale and calls `resize()` when it differs, so changing the setting alone is enough. The
recreation discards history because the old history has the wrong extent.

## 2. Quality / performance ladder

`rivet::quality_profile()` returns settings and a tap-count cost index. The index counts resolve
taps (clamp + history + rectification + COP reads) plus output taps plus the optional 9-tap
sharpen; it is a planning number, not a GPU measurement.

| Mode | Clamp | History fetch | COP | Reconstruction | Sharpen | Taps / px | Cost index |
|---|---|---|---|---:|---:|---:|---:|
| `performance` | RGB 3x3 | bilinear, 1 tap | off | 2x2 bilinear, 4 | off | 17 | 1.00x |
| `balanced` | YCoCg 3x3 | Catmull-Rom, 9 taps | off | Lanczos-lite, 25 (49 at 3x, 81 at 4x) | 0.20 | 56 | 3.29x |
| `quality` | YCoCg 5x5 | Catmull-Rom, 9 taps | 3x3 | Catmull-Rom, 16 | 0.25 | 90 | 5.29x |

`quality` also enables the luma-guarded 3x3 spatial fallback for a rejected history and a 0.30
rectification strength. `performance` disables rectification and the sharpen pass.

Measured headless wall time (debug `windows-x64`, Intel UHD, 1280x720 output, 60 frames,
`--courtyard --rivet --rivet-scale 2`, three runs per mode):

| Mode | Run 1 | Run 2 | Run 3 | Median |
|---|---:|---:|---:|---:|
| `performance` | 1.29 s | 1.27 s | 1.19 s | 1.27 s |
| `balanced` | 1.08 s | 1.54 s | 1.09 s | 1.09 s |
| `quality` | 1.31 s | 1.29 s | 1.09 s | 1.29 s |

The headless clock and fixed-frame harness dominate this measurement; the spread is larger than
the expected kernel difference at 640x360 internal, so these numbers are **not** a GPU profile.
The tap table is the reproducible cost model the tests pin. A release-build timestamp on the
quality-bar machine is future work.

## 3. Evidence

### 3.1 Tests

`build/windows-x64/bin/whale_tests.exe --filter rivet`:

```
34 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
    ghost probe: rejecting 0 px, naive 2 px (object 16)
    upscale parity 1x mode 1 (8x6, 9 taps): max error 0.000000
    upscale parity 2x mode 1 (16x12, 25 taps): max error 0.000453
    upscale parity 3x mode 1 (24x18, 49 taps): max error 0.000466
    upscale parity 4x mode 1 (32x24, 81 taps): max error 0.000487
    upscale depth attenuation 2x mode 1: max error 0.000453
```

The GPU/CPU maximum channel error for every factor and reconstruction mode (tolerance 0.003):

| Factor | mode 0 bilinear | mode 1 Lanczos-lite | mode 2 Catmull-Rom |
|---:|---:|---:|---:|
| 1x | 0.000000 | 0.000000 | 0.000000 |
| 2x | 0.000000 | 0.000453 | 0.000427 |
| 3x | 0.000434 | 0.000466 | 0.000480 |
| 4x | 0.000000 | 0.000487 | 0.000485 |

`--filter taa`: 20 executed, 0 failures, 0 skipped. `--filter deferred`: 16 executed, 0
failures, 0 skipped. The two new GPU tests ran on the Intel UHD (Vulkan 1.3.286) with validation
enabled; nothing was skipped.

New cases in `tests/unit/renderer/test_rivet.cpp`:

| Test | Pins |
|---|---|
| `rivet_quality_ladder_orders_the_three_modes` | strictly increasing cost, per-mode clamp/history/reconstruction/COP/sharpen, profiles do not self-enable |
| `rivet_catmull_rom_weights_partition_unity_and_interpolate` | weights sum to 1, interpolate at 0/1, negative lobes, bounded |
| `rivet_catmull_rom_reconstruction_keeps_a_thin_line_sharper_than_bilinear` | Catmull-Rom peak > bilinear on a one-texel line; negative result clamps at 0 |
| `rivet_history_weight_is_bounded_by_the_sample_cap` | `alpha >= 1/16`, history weight `<= 15/16`, rejection gives `alpha = 1` |
| `rivet_disocclusion_rejects_stale_background_history` | depth edge invalidates stale history; output is the current sample |
| `rivet_moving_object_does_not_ghost_beyond_the_budget` | 24-frame 96x1 reprojection sim: 0 ghost px / 16 object px with rejection, 2 px without (0.000% / 12.5%) |
| `rivet_depth_epsilon_floors_match_the_shader` | `linearize_depth` near floor 1e-4 and `is_disoccluded` floor 1e-5 match the shaders |
| `rivet_legacy_rgb_box_documents_its_no_intersection_rule` | mode 0 is `mean +/- gamma*dev` without observed min/max; mode 1 intersects |
| `rivet_velocity_rejection_uses_the_spatial_fallback_like_the_shader` | velocity-only rejection uses the fallback; reset and off-screen do not |
| `rivet_history_reset_discards_every_accumulated_sample` | reset gives `alpha = 1`, `sample_count = 1`, confidence 0 and the current colour |
| `rivet_lanczos_lite_support_scales_with_every_ladder_factor` | radius `ceil(upscale)`, taps 9 / 25 / 49 / 81 at 1x / 2x / 3x / 4x |
| `rivet_reconstruction_depth_similarity_matches_the_shader_ramp` | 1 -> 5% similarity ramp, optional span, non-finite taps dropped |
| `rivet_cop_missing_forces_disocclusion_on_the_cpu_oracle` | missing candidate is a disocclusion and requests the fallback |
| `rivet_cop_dilated_candidate_skips_rectification_and_the_variance_clamp` | dilated candidate blends 0.734375 unclamped vs 0.5 when the centre path clamps |
| `rivet_cop_packing_ignores_non_finite_candidates` | NaN depths are skipped; a finite candidate is still packed |
| `rivet_resolve_gpu_matches_cpu_spatial_and_cop_rules` | GPU/CPU parity for velocity fallback (0.40625 vs 0.5), COP missing and the dilated 0.734375 case |
| `rivet_upscale_gpu_matches_cpu_reconstruction` | GPU vs CPU parity at 1x / 2x / 3x / 4x for all three reconstruction modes, plus depth attenuation at 2x |

Existing Rivet tests still cover the Halton bounds/uniqueness/determinism, direct-projection
reprojection, off-screen/behind-camera, depth tolerance, luma rejection, variance box,
rectification, convergence, reset/disocclusion/off-screen, motion and luma floors, NaN/Inf
sanitising, Lanczos shape, sharpen energy and the HistoryGuard camera-cut/resize reset.

The ghost budget is **<= 1% of the object area and <= 2 internal pixels of trail**. The CPU probe
reports 0 px / 0.000%; the GPU capture below reports 0 px / 0.000% with a 0 px trail.

### 3.2 Captures at 1280x720

All runs used the debug `windows-x64` build with Vulkan validation enabled; the logs contain no
`VUID` and no `error` lines.

| Image | Command | Internal -> output | Mode | Notes |
|---|---|---|---:|---|
| `docs/screenshots/rivet-ladder-native.png` | `--headless --frames 12 --courtyard --width 1280 --height 720 --rivet --rivet-scale 1 --rivet-mode quality` | 1280x720 -> 1280x720 | quality | 1.00x upscale, no reconstruction magnification |
| `docs/screenshots/rivet-ladder-2x.png` | same with `--rivet-scale 2` | 640x360 -> 1280x720 | quality | 2.00x upscale |
| `docs/screenshots/rivet-ladder-ghost.png` | same with `--rivet-scale 2 --rivet-ghost` | 640x360 -> 1280x720 | quality | `ghosting: 0 px (9405 object px, 0.000% of area), trail 0 px` |

The run logs report the active ladder point, for example:

```
Rivet active: 1280x720 internal -> 1280x720 output (1.00x upscale), mode quality (cost 5.29x),
sharpness 0.25, clamp 1 r2, history filter 1, reconstruction 2, COP on (radius 1)
Rivet active: 640x360 internal -> 1280x720 output (2.00x upscale), mode quality (cost 5.29x),
sharpness 0.25, clamp 1 r2, history filter 1, reconstruction 2, COP on (radius 1)
```

Both captures were re-run on this lane with `--validation`; the logs report
`Vulkan instance created (validation=true)`, `rendered 12 frames in 0.54s` (native) / `0.36s`
(2x), and contain **0** `VUID` and **0** `[error]` lines. The resulting PNGs are byte-identical
to the committed files, so no binary changed in this lane.

## 4. Limitations

- History stays at the internal resolution; the reference supports 100-200% of output. The
  bounded weight and rectification compensate for the resampling blur at 1x history.
- Velocity is still value-validated, not compared against a stored previous velocity. Godot's
  velocity-disocclusion factor is the closest public contract; the COP guide-velocity guard is
  the only cross-frame motion agreement in this lane.
- COP is a gather over an existing history; the reference's atomic closest-occluder scatter is
  out of scope. The `quality` profile uses radius 1.
- The ladder's wall-clock numbers are harness-bound (section 2). The tap table and CPU tests are
  the enforced contract; no release GPU timestamp is claimed.
- Motion blur and DoF remain disabled under Rivet (pre-existing limitation, logged at startup).
- The GPU parity tests compile `rivet_upscale.frag` and `rivet_resolve.frag` into the test
  shader directory; they skip cleanly when no Vulkan device is available, like the other GPU
  tests. The upscale parity covers 1x/2x/3x/4x on an 8x6 internal target; the resolve parity
  covers velocity fallback, COP missing and a dilated candidate on a 3x3 target.

## 5. Resources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` or `assets/` was
modified or staged. The implementation uses different identifiers, layouts and formulas. No
shader text was copied.

| File | Lines | Fact used |
|---|---:|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/TemporalSuperResolution.cpp` | 56-63 | Default history sample cap is 16; the encoding supports up to 32. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/TemporalSuperResolution.cpp` | 65-73 | History resolution is a 100-200% multiplier of output; 200% is the Nyquist-style quality point. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRCommon.ush` | 487-494 | Off screen = camera cut or projected position outside [-1, 1]; disocclusion only applies on screen. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRCommon.ush` | 496-504 | Previous-weight multiplier `(1 - blend) / blend`; rejection factor maps to a blend factor. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRUpdateHistory.usf` | 1329-1359 | Current-frame min/max box is accumulated over the kernel taps. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRUpdateHistory.usf` | 1519-1524 | History is clamped to the input box before the blend. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRUpdateHistory.usf` | 1526-1543 | Validity is reduced by pixel velocity and raised by relative luma difference. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRKernels.ush` | 353-395 | Catmull-Rom is evaluated as a 5-tap Stubbe decomposition; informs the separable 4x4 form here. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRKernels.ush` | 439-447 | Upscale weight is the quartic `saturate(1 - 1.9x^2 + 0.9x^4)` with `x^2 = saturate(upscaleFactor^2 * |delta|^2)`. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRClosestOccluder.ush` | 273-282 | World-depth tolerance = pixel world radius * 3 * 2 plus depth error. |
| `resources/godot/servers/rendering/renderer_rd/effects/taa.cpp` | 51-126 | Motion/depth/previous-velocity/history inputs and the history copy shape. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/taa_resolve.glsl` | 154-172 | Closest-depth 3x3 velocity selection. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/taa_resolve.glsl` | 263-286 | 3x3 variance clipping with a velocity-adaptive box. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/taa_resolve.glsl` | 304-311 | Velocity-disocclusion factor from current vs. stored previous velocity. |
| `resources/WickedEngine/WickedEngine/shaders/temporalaaCS.hlsl` | 47-83 | 3x3 neighbourhood min/max, closest-depth velocity, depth-history disocclusion fallback. |
| `resources/WickedEngine/WickedEngine/shaders/temporalaaCS.hlsl` | 93-113 | History clamped before a `lerp(history, current, blend)` resolve. |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | 426-439, 715 | Temporal resources and the previous-depth swap used for disocclusion. |
| `docs/design/clean-room-policy.md` | 7-29 | Two-room rule, provenance table, no UE names in code/UI/docs. |
| `docs/design/naming.md` | 1-30 | Temporal upscale is **Rivet**; the licensed mark is not a feature name. |
| `docs/rivet.md`, `docs/rivet-quality.md`, `docs/rivet-cop.md` | all | Existing Rivet contracts, defaults and settings extended here. |
| `engine/renderer/rivet/Rivet.h`, `Rivet.cpp` | all | CPU oracle, resolve, pass and graph integration extended here. |
| `shaders/glsl/rivet_resolve.frag`, `rivet_upscale.frag`, `rivet_sharpen.frag` | all | Existing GLSL paths extended with the ladder. |

Two-room note: this lane did not use a strict two-room split. The reference files were read for
public contracts only; the implementation uses separate identifiers, parameter blocks and
formulas, and the unbounded reference details are explicitly listed as future work.

