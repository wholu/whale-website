---
title: "Rivet / TAA temporal quality (lane rivet-quality)"
---
# Rivet / TAA temporal quality (lane rivet-quality)

Status: implemented. Branch `rivet-quality`, base `8dc9db3`.
Reference behavior notes: `docs/design/rivet-behavior-spec.md`.
Clean-room policy: `docs/design/clean-room-policy.md`; naming: `docs/design/naming.md`.

This feature closes the temporal-quality gaps listed in
decorrelated colour space, disocclusion handling with a spatial fallback, velocity
validation/precision documentation, and a repeatable flicker/ghost metric. The resolve
math has a CPU oracle so the defaults and the new knobs are pinned without a Vulkan device.

## 1. What changed

| Area | Before | Now |
|---|---|---|
| Neighbourhood clamp | RGB mean +/- 1..2 sigma over 3x3 | YCoCg variance clamp, 3x3 or 5x5, tunable gamma, can be disabled |
| Disocclusion | Depth/normal rejection only (Rivet); no history depth (TAA) | Velocity validation, history-depth rejection (TAA, opt-in), normal rejection (Rivet; TAA opt-in), confidence value |
| Invalid history | Current frame only | Optional 3x3 spatial fallback with a luma guard |
| Velocity | Rg16Float UV pair, no validation | Same half-float pair, documented; NaN/Inf and >25% screen/frame are rejected |
| Debug | 1 history, 2 rejection, 3 clamp | 4 history confidence (green/yellow/red) |
| Metric | GPU ghost harness only | Deterministic CPU flicker + ghost probes, plus the GPU ghost capture |

v3 (`rivet-cop`, `docs/rivet-cop.md`) adds an opt-in closest-occluder packing gather on top of
this path; it changes none of the v2 defaults.

### 1.1 Defaults preserve v1

Every new knob defaults to the v1 behavior:

| Setting | Default | v1 behavior |
|---|---:|---|
| `RivetSettings::clamp_mode` | `0` (legacy RGB) | RGB 3x3 variance box |
| `RivetSettings::clamp_radius` | `1` | 3x3 |
| `RivetSettings::spatial_fallback` | `false` | rejected history uses the current sample |
| `TaaSettings::clamp_mode` | `0` (legacy RGB) | RGB 3x3 variance box |
| `TaaSettings::depth_rejection` | `false` | no history-depth test |
| `TaaSettings::normal_rejection` | `false` | no normal test |
| `TaaSettings::spatial_fallback` | `false` | rejected history uses the current sample |
| `velocity_validation` | `true` | finite in-budget velocities are untouched; only NaN/Inf/implausible values change |

The one intentional default change is safety: a non-finite or >25%-screen velocity is now
treated as invalid instead of being allowed to poison the history. No normal scene reaches
that limit.

## 2. YCoCg variance clamp

The clamp runs over a row-major tap list in the resolve shader and in
`rivet::clamp_history()` / `taa::resolve()`.

Transform (orthonormal, dominant-luma form):

```
Y  = ( R + 2G + B) / 4
Co = ( R - B) / 2
Cg = (-R + 2G - B) / 4
```

Inverse: `R = Y + Co - Cg`, `G = Y + Cg`, `B = Y - Co - Cg`. Chroma shares one scale, so a
bright luma outlier cannot stretch the chroma box the way independent RGB axes can.

Box construction for radius `r` (taps `(2r+1)^2`, `r` in `[1, 2]`):

```
mean      = sum(tap) / tap_count
deviation = sqrt(sum(tap^2) / tap_count - mean^2)
box_min   = max(observed_min, mean - gamma * deviation)
box_max   = min(observed_max, mean + gamma * deviation)
history'  = clamp(history, box_min, box_max)
```

The `observed_min/max` intersection prevents a large gamma from admitting a colour that is
not in the neighbourhood at all. `gamma` defaults to `1.0`; the legacy path keeps its
motion-driven `1 -> 2` ramp so the default image is unchanged. `clamp_mode = 2` disables the
clamp (useful for debugging reprojection without clipping).

Tap layout, radius 1 (row-major, centre index 4):

```
0 1 2
3 4 5
6 7 8
```

Radius 2 is the same layout extended to 25 taps. `taa::Inputs::taps` and the shaders use the
same order; `taa::resolve()` extracts the central 3x3 for the spatial fallback when 25 taps
are supplied.

## 3. Velocity precision and validation

The scene velocity target is `Rg16Float` (`samples/pbr/main.cpp`, forward and deferred
paths). It stores one half-float pair per pixel in UV space:

```
previous_uv = current_uv - velocity
velocity    = 0.5 * (current_ndc - previous_ndc) * (1, -1)
```

Half precision at 1920 pixels resolves a 1 px/frame displacement to about 0.12 px, and a
0.25-screen displacement to about 0.03 px. Widening to RGBA32F would double the bandwidth for
no visible gain in this range, so The feature keeps the existing format and documents it rather
than changing every consumer (motion blur, DoF, outline).

Validation (`rivet::validate_velocity`, mirrored in both resolve shaders):

- non-finite (NaN/Inf) -> velocity becomes zero and the history is rejected;
- `|velocity| > max_velocity_screen` (default `0.25`) -> clamp to the budget and reject the
  history, because a quarter-screen jump is a camera cut/teleport, not a surface motion;
- otherwise the value is passed through unchanged.

This is value validation, not Godot-style previous-frame velocity disocclusion. Comparing
the current velocity with a stored previous velocity is listed as future work.

## 4. Disocclusion and spatial fallback

Rejection signals are combined in `rivet::history_confidence()`:

| Signal | Source | Result |
|---|---|---|
| reset | explicit request / first frame / resize | invalid |
| off-screen | `previous_uv` outside `[0, 1]`, device depth 1 (sky), or rejected velocity | invalid |
| velocity | non-finite or `> max_velocity_screen` | invalid |
| depth | `|linear_current - linear_previous| > max(1e-4, threshold * current)` (TAA opt-in, Rivet default) | invalid |
| normal | `dot(n_current, n_previous) < 0.9` (Rivet history normal; TAA current-frame reprojected normal, opt-in) | invalid |
| luma | relative luma difference above `luma_rejection` | half confidence |

Rivet keeps a full previous linear-depth and world-normal history, so its depth/normal tests
compare against the true previous surface. TAA stores linear depth in the new `R32Float`
history attachment; its normal test is an opt-in approximation that compares the current
normal with the current normal at the reprojected position, because the forward path has no
normal history. Both are disabled by default.

### 4.1 Closest-occluder packing (v3, opt-in)

`settings.cop` replaces the single previous sample with a `(2r+1)^2` gather around
`previous_uv`. Each candidate carries previous linear depth, previous normal (Rivet) or the
current normal at the previous texel (TAA), and a guide velocity from the current-frame
velocity at the corresponding neighbour. The closest candidate whose normal agrees
(`dot >= cop_normal_threshold`) and whose guide velocity is within `cop_velocity_tolerance`
pixels is packed. When none is consistent the closest candidate overall is returned and the
normal/velocity guard rejects it. The packed depth feeds the disocclusion test, the packed
velocity error feeds the velocity guard, and a dilated candidate supplies the history colour
texel. A thin surface therefore keeps its own history instead of blending the background
behind its silhouette. Defaults are off; see `docs/rivet-cop.md` for the taps, debug view and
measured cost.

When the history is invalid and `spatial_fallback` is enabled, the resolve uses

```
weights = 1 2 1 / 2 4 2 / 1 2 1   (16 total)
```

and skips a tap whose relative luminance differs from the centre by more than 25%. If every
neighbour is skipped, the centre is returned. This keeps a newly revealed foreground pixel
from averaging in the old background (or vice versa). Reset and off-screen pixels still use
the current frame, not the fallback, so a camera cut cannot smear the previous view.

## 5. GPU integration

- `rivet_resolve.frag`: new `quality` uniform (`clamp mode`, `clamp radius`, `max velocity`,
  `validate velocity`); `rejection.w` is the spatial-fallback flag. No new pass and no new
  target; the debug confidence view is `debug = 4`.
- `taa_resolve.frag`: the resolve now writes a second `R32Float` linear-depth attachment.
  `taa.history_depth` copies it into the persistent history; the resolve reads it for the
  opt-in depth rejection. One extra `R32F` attachment + copy at the TAA resolution is the
  only GPU cost added by This feature. When a TAA debug view is active, the colour history copy
  is skipped and a reset is requested when the view is turned off, so a debug mask can never
  become next frame's history. The normal input is a 1x1 neutral dummy when the host does
  not bind normals; the shader skips the test in that case.
- Both shaders keep the legacy clamp/alpha code path intact behind the default knob values.
- v3 adds one `vec4` to each resolve uniform block (`closest`: enable, radius, normal threshold,
  guide-velocity tolerance), a candidate gather function and debug view 5. No new pass,
  descriptor, target or history format; the gather reads the existing history depth/normal and
  current velocity buffers. See `docs/rivet-cop.md`.

## 6. Measured numbers

### 6.1 CPU probes (`tests/unit/renderer/test_taa.cpp`)

Deterministic, no Vulkan device, 8-bit-equivalent luminance deltas.

| Probe | Metric | Value |
|---|---|---|
| Static 64x8 edge, Halton(2,3) jitter, 120 frames | first frame-to-frame mean delta | 0.512500 |
| Static probe | frame 119 mean delta | 0.000541 |
| Static probe | frame 119 p99 / max delta | 0.034640 / 0.034640 |
| Static probe gate | mean < 0.002, p99 < 0.05, max < 0.15 | pass |
| Moving 96x8 bar, 2 px/frame, 24 frames | ghost pixels / object pixels | 0 / 64 |
| Moving probe | ghost ratio / trail | 0.000% / 0 px |
| Moving probe gate | <= 1% area and <= 2 px trail | pass |

The ghost definition is documented in `taa::measure_ghost()`: a pixel is "bright" when its
luma exceeds `background + threshold * (object - background)`. The test uses `threshold =
0.25`, i.e. a 25% contrast trail already counts. The 1% / 2 px budget matches
`rivet-behavior-spec.md` section 10.

The v3 COP thin probe (`taa_cop_thin_object_keeps_its_history`) adds a one-pixel bar with a
zero velocity buffer: mean luma on the bar is 0.145 without COP and 1.000 with it, with 0 ghost
pixels and 0 px trail in both cases. The ghost count is already clean on the v2 path; history
retention is the discriminating metric. Details and the GPU numbers are in `docs/rivet-cop.md`.

### 6.2 GPU ghost capture

`docs/screenshots/rivet-quality-ghost.png`:

```
whale_pbr --headless --frames 12 --courtyard --width 1280 --height 720
        --rivet --rivet-ghost --dump-frame docs/screenshots/rivet-quality-ghost.png
```

Intel UHD (Vulkan 1.3.286), debug build, validation enabled:

```
ghosting: 0 px (6880 object px, 0.000% of area), trail 0 px
```

### 6.3 Confidence debug view

`docs/screenshots/rivet-quality-confidence.png`:

```
whale_pbr --headless --frames 12 --courtyard --width 1280 --height 720
        --rivet --rivet-debug 4 --dump-frame docs/screenshots/rivet-quality-confidence.png
```

Green = fully trusted, yellow = depth edge (half confidence), red = rejected. The courtyard
shows green over the interior, yellow along the horizon and silhouettes, red on the
character/cloth edges where the history is disoccluded.

### 6.4 Default-path parity

| Check | Result |
|---|---|
| `--headless --deterministic` 1280x720 courtyard, this branch vs main build | SHA-256 `6DB06F1AD51FC5C9382DEAAC8269D8656D623B723071F0CD66F5C68275261CB7` both |
| TAA path, base TAA files vs v2 TAA files (same run settings) | max 173, mean 0.0190, 1728 differing px |
| TAA path, base vs base (two runs) | max 173, mean 0.0216, 2135 differing px |

The deterministic path is byte-identical. The TAA path is non-deterministic run-to-run on
this machine (auto-exposure/temporal adaptation); the v2-vs-base difference is inside the
base-vs-base noise envelope, so the default resolve is not distinguishable from v1 by this
capture. The CPU test `taa_legacy_defaults_match_the_v1_resolve_formula` additionally pins
the v1 formula exactly when the new knobs are at their defaults.

## 7. Tests

`tests/unit/renderer/test_taa.cpp` (20 cases; 7 of them are the v3 COP cases covered in
`docs/rivet-cop.md`):

| Test | Pins |
|---|---|
| `taa_ycocg_round_trips_and_preserves_luma` | transform/inverse, Y definition |
| `taa_neighbourhood_statistics_match_a_hand_computed_set` | mean/deviation/min/max |
| `taa_ycocg_clamp_bounds_the_history_to_the_neighbourhood` | clamp bounds, identity inside, disable |
| `taa_ycocg_radius_two_accepts_a_wider_neighbourhood` | radius 2 reads the outer ring; stays bounded |
| `taa_velocity_validation_rejects_non_finite_and_implausible_values` | NaN/Inf, magnitude clamp |
| `taa_history_confidence_combines_rejection_signals` | reset/depth/normal/velocity/luma mapping |
| `taa_disoccluded_pixel_uses_the_spatial_fallback` | depth rejection -> spatial estimate |
| `taa_velocity_rejection_also_uses_the_spatial_fallback` | NaN velocity -> spatial estimate |
| `taa_spatial_fallback_rejects_outlier_taps` | luma guard, flat-field identity |
| `taa_disabled_clamp_matches_the_legacy_resolve_for_in_box_history` | clamp-off path, NaN/huge velocity safety |
| `taa_legacy_defaults_match_the_v1_resolve_formula` | exact v1 box + 0.10 alpha + 0.35 edge floor + sky |
| `taa_cop_packs_the_closest_depth_candidate` | nearest candidate, centre tie-break |
| `taa_cop_dilation_accepts_a_neighbour_and_reports_its_sample_uv` | neighbour depth accepted, candidate UV reported |
| `taa_cop_rejects_a_normal_mismatched_thin_candidate` | normal weight, inconsistent candidate rejection |
| `taa_cop_radius_two_reaches_the_outer_ring` | radius 1 vs 2 reach |
| `taa_cop_velocity_guard_rejects_a_different_surface` | guide-velocity tolerance |
| `taa_cop_disabled_path_ignores_the_candidate_neighbourhood` | COP off byte-identical |
| `taa_cop_thin_object_keeps_its_history` | thin-object bleed before/after |
| `taa_static_probe_converges_below_the_flicker_budget` | flicker metric |
| `taa_moving_probe_does_not_ghost_beyond_the_budget` | ghost metric and budget |

Run:

```
build/windows-x64/bin/whale_tests.exe --filter taa
build/windows-x64/bin/whale_tests.exe --filter rivet
```

## 8. How to enable the new path

No new sample flags were added. A host enables the quality path through the existing
settings structs, for example:

```cpp
renderer::rivet::RivetSettings rivet;
rivet.clamp_mode = 1;          // YCoCg
rivet.clamp_radius = 1;        // or 2
rivet.spatial_fallback = true;
rivet.cop = true;              // v3 closest-occluder packing
rivet.cop_radius = 1;          // or 2

renderer::TaaSettings taa;
taa.clamp_mode = 1;
taa.depth_rejection = true;    // needs set_lens() when the scene is not 0.1/200
taa.normal_rejection = true;   // only with a bound normal target
taa.spatial_fallback = true;
taa.cop = true;                // implies the depth test; normals when bound
```

`--rivet-debug 4` exposes the confidence view and `--rivet-cop-debug` (debug 5) the COP
candidate mask through the existing CLI flag. The sample CLI does not expose the other knobs
yet; that is deliberate, the sample file is shared with another lane.

## 9. Limitations and risks

- The GPU capture only exercises the default (v1-equivalent) path: the sample has no flags
  for the new clamp/fallback knobs. The CPU oracle covers the new path; a future quality
  preset (`quality-presets` lane) should expose them.
- TAA normal rejection is an approximation (current-frame normal at the reprojected pixel)
  because the forward path has no normal history. Rivet uses the true previous normal.
- Velocity disocclusion compares the current value against a budget, not against the stored
  previous velocity. The v3 `rivet-cop` lane adds a velocity-guided closest-occluder gather
  and a candidate-velocity guard (`docs/rivet-cop.md`); a stored previous-velocity buffer and
  the reference's atomic closest-occluder scatter remain future work.
- COP is opt-in and costs `(2r+1)^2` previous depth/normal/velocity reads per resolve pixel.
  The default path pays nothing.
- The CPU probes are 1D/2D synthetic signals, not a full-scene flicker measurement. They are
  deterministic and useful as a regression gate, but they do not replace a captured temporal
  sequence on a real scene.
- The extra `R32F` attachment and copy in TAA cost bandwidth at the resolve resolution. The
  lane did not measure a release-frame p50/p95 on the quality-bar machine; the runtime cost
  is one extra colour target write plus one copy. The Rivet path adds no pass and no target.
- `TaaPass::set_lens()` defaults to the camera defaults (0.1/200); a scene with different
  planes should call it before enabling `depth_rejection`.

## 10. Resources read

Read-only; nothing under `resources/` was modified or staged.

| File | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalAA.usf` | YCoCg transform and variance-clamp family (`RGBToYCoCg`, `HistoryClip`, `-1.25..+1.25` standard deviations); history clamp configuration (`AA_HISTORY_CLAMPING_BOX`, `AA_YCOCG`); velocity texture is a typed buffer sample. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRUpdateHistory.usf` | Neighbourhood colour min/max is accumulated over kernel taps and the history is clamped before the blend; history validity is reduced by pixel velocity and raised by relative luma difference. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRSpatialAntiAliasing.ush` | Spatial AA is applied to rejected/disoccluded history (contract only). |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/taa_resolve.glsl` | 3x3 variance clip with a dynamic box; closest-depth velocity; velocity-disocclusion factor; luma-based flicker reduction. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/PostProcessing/Taa.azsl` | YCoCg variance clamp, 5-tap Catmull-Rom, anti-flicker weight damping, nearest-depth motion vector. |
| `resources/WickedEngine/WickedEngine/shaders/temporalaaCS.hlsl` | Min/max neighbourhood clamp, closest-depth velocity, depth-history disocclusion fallback to the current sample. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRClosestOccluder.ush` | Closest-occluder contract: packed previous closest depth, world-depth tolerance `pixel_world_radius * 3 * 2 + depth_error`; read again for v3. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRThinGeometryCommon.ush` | Thin surfaces carry a separate history-relaxation/coverage signal; read for the v3 thin-geometry rule. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/` (directory) | Contract for history/rejection separation; no TSR code copied. |
| `engine/renderer/rivet/Rivet.h`, `Rivet.cpp` | Existing CPU oracle and resolve conventions extended here. |
| `engine/renderer/include/whale/renderer/Taa.h`, `src/Taa.cpp` | Existing TAA pass, history ring, graph integration extended here. |
| `shaders/glsl/taa_resolve.frag`, `shaders/glsl/rivet_resolve.frag` | Existing resolve math; the legacy branches are preserved. |
| `docs/design/rivet-behavior-spec.md`, `docs/rivet.md` | Existing Rivet contracts, budgets and debug ids. |
| `docs/design/clean-room-policy.md`, `docs/design/naming.md` | Provenance table and naming rules. |

Two-room note: The feature did not use a strict two-room split. The reference files were read
for contracts and public technique only; the implementation uses different identifiers,
function layouts, parameter blocks and formulas where noted above.
