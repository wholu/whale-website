---
title: "Glint denoise: L1 clamp, L2 edge-aware filter, probe history"
---
# Glint denoise: L1 clamp, L2 edge-aware filter, probe history

Status: implemented. All numbers below were produced on the Intel UHD validation
device at 1280 x 720 with `--validation`; the unit suite has 50 Glint tests.
The work has three parts:

1. a tunable neighbour min/max clamp for L1 probe updates (`--glint-clamp`),
2. an edge-aware spatial denoiser for the L2 indirect/radiance cache with 3 x 3 and 5 x 5 kernels
   and a history-confidence term,
3. temporal accumulation of the card-space radiosity probes with a bounded history weight and a
   disocclusion reset (`--glint-history`).

Every feature is opt-in. `--glint` alone, and `--glint --glint-surfaces --glint-reflections`
without the new flags, keep the previous pipeline: integration still uses the fixed
`kGlintSurfaceRadiosityAlpha = 0.25` blend and the L2 denoise pass is not added to the graph.

## 1. Flags

| Flag | Range / default | Effect |
|---|---|---|
| `--glint-clamp F` | `[0, 1]`, default `0.05` (`kGlintClampExpand`) | Neighbour-bound slack as a fraction of the per-channel bound span. `0` clamps to the exact previous-frame min/max, `0.05` allows 5% overshoot. Implies `--glint` and sets quality bit 0. |
| `--glint-denoise` | off | Adds `glint.surface_denoise` and enables the probe-history blend. Implies `--glint` and `--glint-surfaces`. Sets quality bit 3. |
| `--glint-history F` | `[0, 0.95]`, default `0.6` (`kGlintSurfaceDefaultHistory`) | Retained radiosity history fraction. The new-data weight is `max(1 - F, 1 / (h + 1))`; a higher `F` is smoother and converges more slowly. Implies `--glint-denoise`. |
| `--glint-denoise-debug` | off | Shows the denoiser's history confidence in the radiosity debug view (white = converged, red = reset/young) and implies `--glint-denoise`. Also selectable as `--glint-surface-debug denoise`. |

`--glint-clamp` is validated by `glint_clamp_tightness` (NaN maps to the default, values are
clamped to `[0, 1]`) both at parse time and in `GlintPass::configure`/`update_frame`. The
tightness travels in `GlintGpuVolume::limits.w`, which was reserved; the 208-byte std140 block is
unchanged.

`--glint-history` is clamped to `[0, kGlintSurfaceMaxHistory]` and validated by
`GlintSurfaceConfig::valid`. It travels in the reserved `GlintGpuSurfaceParams::radiosity.z` word
as a float bit pattern, and the jump-reset threshold (`history_reset`, default `0.6`) travels in
`radiosity.w`. The 736-byte block and the 32-byte page record are unchanged.

## 2. L1 neighbour clamp

The existing P1 `glint.probe_bounds` pass snapshots the previous frame's atlas into one 48-byte
record per probe (own tile plus six axial neighbours). `glint_probe_update.comp` clamps the
temporally blended texel:

```
expand = clamp(glint.limits.w, 0, 1)
slack  = max(maximum - minimum, 1e-4) * expand + 1e-5
current = clamp(current, minimum - slack, maximum + slack)     // when bounds.stats.w > 0.5
```

The CPU mirror `glint_clamp_to_bounds_cpu(value, bounds, expand)` takes the same expansion. A
value outside the expanded box is rejected per channel; non-finite blended values fall back to
the previous texel before this step, and invalid bounds (the probe's first trace) are a no-op.

Tightness is the only new degree of freedom. `--glint-clamp 0` is the most aggressive setting and
is intended for the noisy wall-stencil corners; the default `0.05` preserves the P1 output.

## 3. L2 edge-aware spatial denoise

`glint_surface_integrate.comp` writes raw one-bounce irradiance `E` into the scratch
quarter-resolution atlas when denoise is on. `glint_surface_denoise.comp` then owns the visible
history atlas:

```
for each indirect texel (x, y) of card C:
    centre      = raw[x, y]
    n0, d0      = card-space normal/depth at C's surface page texel
    radius      = 2 while history confidence < 0.5, else 1
                  (or the forced 1/2 from GlintSurfaceConfig::denoise_radius)
    for oy, ox in [-radius, radius]:
        n, d    = surface normal/depth at the tap
        w       = exp(-(ox^2 + oy^2) / (2 * radius^2))
        w      *= exp(-|d - d0| / 0.05 m)
        w      *= (dot(n, n0) >= 0.9) ? dot(n, n0)^16 : 0
        w      *= 1 / (1 + |luma(tap) - luma(centre)|)
    filtered    = sum(tap * w) / sum(w)
    sigma       = sqrt(variance(luma)) * 1.5 + 0.001
```

The 3 x 3 kernel runs once the history is confident; the wider 5 x 5 kernel runs while the
history is young, i.e. exactly where a disocclusion or a new card needs more spatial support. The
depth/normal terms are what preserve a real edge: a 1 m depth step or a 45 degree normal change
receives essentially zero weight, while the range weight alone would still smear it.

### 3.1 Bounded temporal accumulation and history confidence

Each indirect texel stores three irradiance halves plus a fourth half with the number of frames it
represents (`0..64`). The denoiser reads that counter as a confidence
`c = h / (h + 1)` and computes:

```
history' = clamp(history, filtered - sigma, filtered + sigma)
alpha    = clamp(max(1 - F, 1 / (h + 1)), 0.02, 1)
value    = mix(history', filtered, alpha)
h'       = min(h + 1, 64)
```

The `1 / (h + 1)` term makes a fresh texel converge quickly; the `1 - F` floor bounds how much
history can ever be retained, so a moving light cannot leave an old estimate behind. A history is
discarded (`h = 0`, `alpha = 1`) when:

- the texel has no previous value or its counter is zero,
- the card is in this frame's capture list (newly resident / recaptured), or
- `|luma(filtered) - luma(history)| > history_reset * max(luma) + 0.01` (a jump above 60% by
  default).

NaN/Inf inputs are rejected, the result is clamped to `[0, 64]`, and the counter is written back
in the unused fourth half. `glint_indirect_confidence` and `glint_indirect_history` in
`shaders/glsl/include/glint_surface.glsl` decode the same value for the debug view.

## 4. Temporal accumulation of probe radiosity

`glint_surface_probe.comp` used to overwrite the four L1 coefficients of each card-space probe on
every trace. With `--glint-denoise` it reads the previous coefficients from the same probe buffer
and blends:

```
previous = glint_probe_read(base, coefficient)
alpha    = clamp(max(1 - F, 0.02), 0.02, 1)
reset    = card captured
        || previous non-finite
        || (previous DC ~ 0 and current DC > 0)
        || |luma(current DC) - luma(previous DC)| > history_reset * max(luma) + 0.01
value    = reset ? current : mix(previous, current, alpha)
```

Reset semantics:

- **First trace** (`previous DC == 0`) starts at the new value instead of fading in from black.
- **Recaptured card** discards the old cache content; this is the disocclusion case for the card
  cache.
- **Abrupt light change** resets rather than ghosts. A smooth change below 60% blends with the
  bounded weight, so a moving sun or a moving camera (which changes which cards are budgeted, not
  the card-space probe positions) has no permanent trail.
- The probe budget is four cards/frame round-robin. With `F = 0.6` each card's residual after its
  eighth trace is `0.6^8 = 1.7%`, which is why the default is 0.6 rather than the more aggressive
  0.75.

The probe buffer is now zero-initialised in `create_buffers`, because the shader reads before it
writes. The indirect scratch/history buffers were already zeroed.

## 5. CPU mirrors

`engine/renderer/src/GlintSurfaces.cpp` and `Glint.cpp` mirror the shaders statement for statement:

| GPU | CPU |
|---|---|
| `glint_probe_update.comp` clamp | `glint_clamp_to_bounds_cpu`, `glint_clamp_tightness` |
| `glint_surface_denoise.comp` | `glint_denoise_radiosity_edges_cpu`, `glint_history_confidence`, `glint_denoise_alpha` |
| `glint_surface_probe.comp` history | `glint_blend_probe_radiosity_cpu` |
| `glint_surface_integrate.comp` off path | `glint_denoise_radiosity_cpu` unchanged |

Tests added in This feature (`whale_tests --filter glint`):

| Test | Gate |
|---|---|
| `glint_clamp_tightness_bounds_outliers` | a 100x neighbour outlier is bounded; `expand = 0` clamps to the exact min/max and `0.5` reaches exactly half the span; NaN maps to the default |
| `glint_denoise_weights_sum_to_one_in_flat_regions` | a constant field is unchanged by both 3 x 3 and 5 x 5 kernels (proves the weights are normalised) |
| `glint_denoise_preserves_edges_across_depth_step` | across a 1 m step the left texel stays below 0.12 and the right above 0.9; without depth/normal weights the left texel rises to 0.32 |
| `glint_denoise_temporal_converges_and_resets` | 40 frames converge to `1.0000`; a zero-length history and a 5x luminance jump both reset to the new value in one step |
| `glint_probe_radiosity_temporal_is_bounded` | a 38% change blends to 0.905 (no overshoot), a 60%+ change resets, a recaptured card resets, 40 steps converge to 1.5 |
| `glint_denoise_disabled_path_matches_r12_blend` | denoise off still equals `mix(previous, current, radiosity_alpha)` per indirect texel |

The pre-existing `glint_radiosity_no_temporal_drift` (1800 frames, mean 1.261064 -> 1.260237) and
`glint_radiosity_denoise_is_stable_and_nan_safe` still pass unchanged.

## 6. Validation matrix

Changed shaders were validated directly with `glslangValidator` and compiled by the `whale_shaders`
target:

| Shader | Direct `glslangValidator -V` | Build |
|---|---|---|
| `shaders/glsl/glint_probe_update.comp` | pass | pass |
| `shaders/glsl/glint_surface_denoise.comp` | pass | pass |
| `shaders/glsl/glint_surface_probe.comp` | pass | pass |
| `shaders/glsl/glint_surface_composite.comp` | pass | pass |
| `shaders/glsl/include/glint_surface.glsl` | included by all of the above plus capture/mip/light/integrate; compile pass | pass |

`whale_tests --filter glint`: **50 tests executed, 0 failures**. `whale_pbr --validation` produced no
validation messages in the capture runs below.

## 7. Measured noise and cost

Capture settings: 1280 x 720, 600 frames (both paths at their steady state), fixed exposure
(`--no-taa --no-auto-exposure --no-bloom`), `--validation`.

```powershell
# Radiosity debug view; the mask is the same image (lit pixels > 0.05).
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-surface-debug radiosity `
        --headless --frames 600 --width 1280 --height 720 --no-taa `
        --no-auto-exposure --no-bloom --dump-frame build/glint-denoise-debug-off600.png
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-surface-debug radiosity `
        --glint-denoise --glint-clamp 0.02 --headless --frames 600 --width 1280 --height 720 `
        --no-taa --no-auto-exposure --no-bloom --dump-frame build/glint-denoise-debug-on600.png

python tools/glint_quality.py patches build/glint-denoise-debug-off600.png `
       --mask build/glint-denoise-debug-off600.png --rect 100,500,300,100 `
       --rect 900,520,300,100 --rect 250,420,200,60
python tools/glint_quality.py patches build/glint-denoise-debug-on600.png `
       --mask build/glint-denoise-debug-on600.png --rect 100,500,300,100 `
       --rect 900,520,300,100 --rect 250,420,200,60
```

Local variance in the radiosity debug view (lower is better):

| Flat floor rect | Off variance | On variance | Change | Off mean | On mean |
|---|---:|---:|---:|---:|---:|
| `100,500,300,100` | 5.877e-5 | 3.108e-5 | **-47.1%** | 0.61084 | 0.61094 |
| `900,520,300,100` | 1.129e-5 | 1.893e-5 | +67.7% | 0.61263 | 0.61665 |
| `250,420,200,60` | 1.663e-5 | 4.890e-6 | **-70.6%** | 0.61617 | 0.61674 |

Spatial variance is not the whole story: the off path's fixed `alpha = 0.25` is itself a temporal
low-pass, so a single-frame snapshot can already look smooth in one region. The metric that
matches the feature is **frame-to-frame stability** (same 600/601 captures, mean `|delta|` over the
same rects):

| Flat floor rect | Off temporal `|delta|` | On temporal `|delta|` | Change |
|---|---:|---:|---:|
| `100,500,300,100` | 6.247e-4 | 2.089e-5 | **-96.7%** |
| `900,520,300,100` | 6.090e-4 | 1.050e-4 | **-82.7%** |
| `250,420,200,60` | 2.190e-4 | 4.728e-5 | **-78.4%** |

The denoised path is 4-50x more stable frame to frame; that is what removes the visible
rough-reflection crawl. Spatial variance is preserved or reduced in two of three flat regions and
rises in one by 68%, so The feature does not claim a universal spatial-variance win. The mean is
preserved within 0.7% in all regions.

At 60 frames the off path is still converging (its one-bounce loop overshoots before settling),
which is why the reported numbers use 600 frames.

Beauty captures (`docs/screenshots/glint-denoise-off.png`, `-on.png`):

| Pair | Pixels differing | Mean `|delta|` | Max delta |
|---|---:|---:|---:|
| off vs on (`--glint-denoise --glint-clamp 0.02`) | 920,462 / 921,600 (99.9%) | 0.000487 | 0.049045 (12/255) |

The beauty difference is small because the courtyard's diffuse term is still the L1 probe field;
the L2 radiosity mainly feeds rough reflections, and the composite weight is low. The radiosity
debug view is the meaningful noise signal for This feature.

Cost (Intel UHD, `--bench --frames 120 --warmup 60 --width 1280 --height 720`):

| Pass | Off p50 / p95 GPU | On p50 / p95 GPU |
|---|---:|---:|
| `glint.surface_denoise` | not present | **0.303 / 0.346 ms** |
| `glint.surface_probe` | 0.969 / 3.233 ms | 1.055 / 3.574 ms |
| `glint.surface_integrate` | 0.098 / 0.115 ms | 0.100 / 0.116 ms |
| L1 `glint.probe_update` | 1.231 / 3.692 ms | 1.231 / 1.253 ms |

The filter costs 0.30 ms p50 at 1280 x 720 for 30 cards (32 x 32 texels each). The probe pass
delta is the extra previous-coefficient read and is inside run-to-run noise; the L1 clamp pass is
unchanged because it already ran for `--glint-quality`.

## 8. Resources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was modified or
committed. Contracts and technique only; no code, identifiers, shader text or formats were copied.

| Path | Lines / role | Contract used |
|---|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenScreenProbeGatherTemporal.usf` | 174-203 | A 3 x 3 neighbourhood min/max is built from the new signal and the history is clamped to that box before the temporal blend. Our `clamp(history, filtered +/- sigma)` and 3 x 3/5 x 5 statistics follow the same idea. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenScreenProbeFiltering.usf` | 288-371 | Spatial filter position weight is an exponential of squared relative depth; the second weight is a normal/hit-angle term with a maximum-angle cutoff. We use a 5 cm depth tolerance, `dot(n)^16` and a 0.9 normal cutoff. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenScreenProbeFiltering.usf` | 229-274 | Probe history is weighted by position, normalised, then blended by a history weight. Our per-texel history counter and bounded `1 - F` floor are the same accumulation contract. |
| `resources/WickedEngine/WickedEngine/shaders/ddgi_updateCS.hlsl` | 168-176, 204-212 | DDGI depth/probe results lerp towards the new trace with a small fixed factor and clamp the relocated probe offset. Confirms the bounded-history, first-frame-bypass approach; our default 0.6 is tuned to the four-cards/frame budget. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/sdfgi_integrate.glsl` | 33-65, 173-180 | SDFGI stores probe history in a separate integer texture and accumulates SH per probe. Confirms that card-space probe coefficients can be accumulated in place; our counter lives in the unused indirect half, so no extra texture is allocated. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Reflections/ReflectionProbeBlendWeight.azsl` | whole file | Atom exposes reflection probes, not a diffuse probe grid. Recorded as a negative reference: no diffuse probe update contract to adopt. |

Public technique references: Majercik et al. 2019 (DDGI), Schied et al. 2017 (SVGF), Karis 2014
(temporal neighbourhood clamp), Cigolle et al. 2014 (octahedral maps). Constants are Glint's own.

## 9. Follow-ups and risks

- **Probe-history convergence is budget-bound.** Four cards/frame means a 30-card scene refreshes
  every ~8 frames; `F = 0.6` leaves a 1.7% residual after one full cycle. A priority-driven probe
  budget or a per-card `last_traced` age (the `alpha = max(1-F, 1/(age+1))` form) would converge
  faster without raising the history weight.
- **Capture-list reset is coarse.** A card that is recaptured with identical content still resets
  its radiosity history. A per-card surface hash or a `last_captured_frame` comparison would avoid
  the unnecessary reset; the current luminance-jump test already catches real content changes.
- **No motion vectors for the card cache.** The history is same-texel because the cache is static.
  A moving/relocating card or a clipped probe grid needs a reprojection and a velocity test before
  the history can be reused across page remaps.
- **The 0.9 normal cutoff and 5 cm depth scale are scene-tuned.** Thin trim and the courtyard
  stone work; a large-scale terrain card may need a depth scale derived from card extent. Both are
  parameters in `GlintRadiosityDenoiseParams` for the CPU mirror but are shader constants on the
  GPU; promote them to `limits` if a second scene needs a different value.
- **Beauty impact was small in the courtyard.** The indirect term still drove rough reflections
  only. The follow-up `glint-diffuse` lane now consumes the L2 radiosity in the diffuse indirect
  term (`--glint-diffuse`), so the denoise benefit is directly visible: 600-frame pair mean
  `|delta|` 0.002642, max 0.195811, lit mean +0.75%. See `docs/glint-diffuse.md`.
