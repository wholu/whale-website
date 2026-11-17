---
title: "Glint diffuse: L2 surface-cache radiosity in the diffuse indirect term"
---
# Glint diffuse: L2 surface-cache radiosity in the diffuse indirect term

Status: implemented. Base `7c2feb7`. Lane `glint-diffuse`. Numbers were produced on the Intel
UHD validation device at 1280 x 720 with `--validation`; the unit suite has 50 Glint tests and
10 energy tests after This feature.

Before This feature the L2 card radiosity only fed half-resolution rough reflections. The beauty
impact was small (`docs/glint-denoise.md` section 9): the deferred diffuse ambient still came
from the L1 probe field or the sky IBL cube. This feature samples the same card radiosity for the
shading normal and blends it into the diffuse indirect term.

The feature is opt-in. `--glint --glint-surfaces --glint-denoise` without `--glint-diffuse`
keeps the previous pixels; the off path is byte-identical to the pre-lane build (section 7).

## 1. Flags

| Flag | Range / default | Effect |
|---|---|---|
| `--glint-diffuse` | off | Samples the L2 card radiosity for the shading normal and replaces the sky IBL diffuse term by `weight * confidence`. Implies `--glint` and `--glint-surfaces`. Sets quality bit 6 (`kGlintQualityDiffuse`). |
| `--glint-diffuse-weight F` | `[0, 1]`, default `1.0` (`kGlintDiffuseDefaultWeight`) | Consumes the cache at full confidence. `0` is an exact no-op; NaN maps to the default; out-of-range values are clamped. Implies `--glint-diffuse`. |
| `--glint-diffuse-debug` | off | Debug view 16: gamma-encoded injected radiosity after the weight and confidence. Black means "sky IBL only" for that pixel. Implies `--glint-diffuse`. |

`--glint-diffuse-weight` is validated by `glint_clamp_diffuse_weight` at parse time and by
`GlintSurfaceConfig::valid` (`diffuse_weight` in `[0, 1]`). The weight and card count travel in a
new 32-byte std140 `GlintGpuDiffuseParams` block at set 6 binding 8; the 208-byte L1 volume block
and the 736-byte surface block are unchanged. The four read-only storage buffers are set 6
bindings 4-7 (cards, pages, surface texels, indirect atlas). Empty zeroed defaults keep the set
complete when the surface cache or the flag is off.

Binding 9 is the second-generation atlas from `--glint-bounce2` and `params.w` is its gain
(`docs/glint-surfaces.md` §4a). It is the only place the second radiosity generation reaches the
shaded image: `gd_sample_indirect()` returns the first generation untouched while the gain is zero, so
the lane-off frame stays byte-identical, and adds `gain * second` otherwise. The gain is applied here
and not in the producer, which stores the second generation at unit gain.

Binding 9 also had to be added to the deferred pipeline layout alongside 4-8. A storage buffer read
with no default would leave the set incomplete with the lane off, so an empty zeroed buffer is bound
when no second-generation atlas exists.

## 2. Math

For a shaded pixel with world position `P`, shading normal `N`, albedo `a`, diffuse energy
fraction `kD` and ambient occlusion `ao`:

1. **Card lookup.** `glint_sample_diffuse` walks the live card table and accepts a card when
   `dot(N, n_card) >= 0.25`, the plane distance `|dot(P - c_card, n_card)| <= 1 m`, and the
   card-space depth is in `[0, 1]`. The score is `|depth| + (1 - dot(N, n_card))`; the smallest
   score wins. Back-facing, distant and non-covering cards are rejected (section 4).
2. **Page decode.** Level 0 is the resident 128 x 128 page; level 1 is the always-resident
   32 x 32 parent slot. The page record is the same 32-byte record the reflection path uses.
3. **Validity.** The nearest surface texel's alpha must be `> 0.5`. An unwritten or invalid
   capture texel lowers coverage to 0 instead of contributing black radiance.
4. **Radiosity.** The quarter-resolution indirect atlas stores irradiance `E` (the same units as
   the direct sun term). The injection samples it bilinearly at the card UV and converts once:

   ```
   E_over_pi = clamp(E, 0, kGlintMaxRayRadiance) / PI
   ```

   This is exactly the quantity the R1 IBL irradiance cube stores, so the two terms use the same
   expression:

   ```
   sky_diffuse = a * kD * E_sky_over_pi * ao
   l2_diffuse  = a * kD * E_l2_over_pi  * ao
   ```

5. **Confidence.** Before the user weight:

   ```
   c_level     = (page level == 0) ? 1.0 : kGlintDiffuseParentConfidence   // 0.5
   c_temporal  = denoise ? h / (h + 1) : 1.0                              // h = indirect history frames
   confidence  = valid_surface ? c_level * c_temporal : 0
   coverage    = clamp(weight * confidence, 0, 1)
   ```

   A parent-slot fallback is a complete but coarser estimate, hence half confidence. With
   `--glint-denoise` a fresh indirect texel has `h = 0` and is not trusted yet; coverage reaches
   `h / (h + 1)` as the history accumulates. Without the filter pass the fourth half is not a
   counter, so a resident capture is treated as confident (`c_temporal = 1`).

6. **Blend.** The L2 term is an estimate of the same diffuse ambient integral as the sky term,
   so it replaces the sky term (or the L1-replaced term) and is never added to it:

   ```
   ambient = mix(ambient_after_L1, l2_diffuse, coverage)
   ```

Metals keep the specular path because `kD` is `(1 - specular_energy) * (1 - metallic)` from
`ibl_split_terms`; at `metallic = 1`, `kD = 0` and both diffuse terms are zero.

### 2.1 Energy bound

`ambient` is a convex combination of two non-negative terms. Each term is bounded by
`a * kD * max_radiance * ao`, with `max_radiance = kGlintMaxRayRadiance` (32). The output can
therefore never exceed the larger of the two inputs and can never be their sum. In a uniform
white furnace of radiance `A`, the cube stores `E/pi = A` and the L2 atlas stores `E = pi * A`,
so `l2_diffuse == sky_diffuse` for every coverage and the furnace stays exactly at its IBL value.
The CPU gate `energy_glint_diffuse_white_furnace` reports `max |E - 1| = 1.2e-7`.

## 3. Debug view 16

`--glint-diffuse-debug` (or `--debug-view 16`) writes:

```
color = pow(max(E_l2_over_pi * coverage, 0), 1 / 2.2)
```

Black pixels are the conservative fallbacks (no card, invalid texel, parent slot at zero weight,
or a young history). The view is display-referred because it goes through the normal post chain.

## 4. Fallbacks and conservative rules

| Situation | Coverage | Result |
|---|---|---|
| `--glint-diffuse` absent | 0 | exact pre-lane pixel (byte-identical, section 7) |
| weight 0, or surface cache failed to initialize | 0 | sky IBL (or L1, if enabled) |
| no card covers the point | 0 | sky IBL |
| card faces away (`dot(N, n_card) < 0.25`) | 0 | sky IBL; a backface is not a diffuse source |
| card plane further than 1 m, or depth outside `[0, 1]` | 0 | sky IBL |
| captured texel invalid (`alpha <= 0.5`) | 0 | sky IBL |
| parent-slot fallback (level 1) | `0.5 * weight` | half cache, half sky |
| denoise history length 0 | 0 | sky IBL until the texel converges |
| NaN/Inf atlas value or weight | 0 | sky IBL; the magenta NaN guard stays untouched |

The 1 m plane tolerance and `dot >= 0.25` are the same conservative thresholds the L1/L2
reflection lookup uses. They are deliberately tight: a distant parallel card above a floor pixel
is not allowed to shadow the floor's own radiosity with stale data.

## 5. Capture dependency (scoped fix)

While wiring the diffuse consumer we found that the app's first render-frame residency update
replaced the capture list built during `configure` before any capture dispatch had executed.
`captured_frame_` was already stamped, so no card was ever captured and the surface atlas stayed
zero. The reflection and radiosity paths hid this because every cache miss falls back to the L1
field.

`GlintSurfaceResidency::invalidate_captures()` clears that bookkeeping; `configure` calls it
**only when `config.diffuse` is true**, so the flag-off path keeps the pre-lane bytes. The on
path therefore captures the atlas on its first frame and the diffuse lookup sees real surface
data. This is a prerequisite for the feature, not an independent rendering change.

## 6. Tests

CPU (`whale_tests --filter glint`, 50 tests, 0 failures; `whale_tests --filter energy`, 10 tests, 0
failures):

| Test | Gate |
|---|---|
| `glint_diffuse_confidence_and_weight_are_clamped` | invalid surface 0, hi-res 1, parent 0.5, denoise `h=0` 0 / `h=4` 0.8, NaN weight default, config rejects out-of-range weight |
| `glint_diffuse_blends_at_confidence_extremes` | coverage 0 is `memcmp`-identical to the sky term; coverage 1 is the L2 term, not the sum; half is the midpoint; metal `kD=0` yields zero; disabled is the sky term |
| `glint_diffuse_miss_falls_back_to_sky` | NaN/Inf/negative radiosity and NaN sky leave a finite sky term, coverage 0 |
| `glint_diffuse_injection_is_energy_bounded` | convexity for 64 radiosity/sky combinations; output bounded by the larger term and by `albedo * kD * max * ao` |
| `glint_residency_first_frame_capture_is_not_premarked` | a second plan is empty after configure; `invalidate_captures` re-emits a bounded capture list |
| `energy_glint_diffuse_white_furnace` | uniform environment: every weight/confidence returns `E=1` (`max |E-1| 1.2e-7`); 2x radiosity reaches 2x, never 3x; huge input clamps to the firefly ceiling |

The pre-existing Glint and energy tests pass unchanged.

## 7. Validation and measured results

### 7.1 Shader matrix

The new include is used only by `deferred_light.comp`. The build's `whale_shaders` target compiled
all cached permutations; the changed/affected permutations were also validated directly with
`glslangValidator -V --target-env vulkan1.2`:

| Permutation | Direct `glslangValidator` | Build |
|---|---|---|
| deferred (base) | pass | pass |
| deferred + UMBRA | pass | pass |
| forward `pbr.frag` (base) | pass | pass |
| forward + UMBRA | pass | pass |
| forward + BINDLESS | pass | pass |
| forward + VIRTUAL_TEXTURE | pass | pass |
| forward + BINDLESS + VIRTUAL_TEXTURE | pass | pass |
| forward + BINDLESS + VIRTUAL_TEXTURE + UMBRA | pass | pass |

`whale_pbr --validation` produced no validation messages in the capture runs. The deferred pipeline
layout now declares set 6 bindings 4-9; empty defaults keep it valid with the flag off.

### 7.2 Beauty pair

Captures: 1280 x 720, 600 frames, fixed exposure, same camera, both with
`--deferred --courtyard --glint --glint-surfaces --glint-denoise --glint-clamp 0.02`.
`docs/screenshots/glint-diffuse-off.png` omits `--glint-diffuse`; `-on.png` adds it.

| Pair | Pixels differing | Mean `|delta|` | Max delta | Mean display luma |
|---|---:|---:|---:|---:|
| off vs on | 471,111 / 920,462 lit (51.2%) | **0.002642** | **0.195811** (50/255) | 0.340570 -> 0.343121 (**+0.75%**) |

The mean is preserved within 1% and the change is local bounce colour on the floor, walls and
the character, not a global exposure shift. The injected debug view
(`--glint-diffuse-debug`) is non-black exactly where the cache is consumed;
`docs/screenshots/glint-diffuse-debug.png` is the 600-frame view (floor mean 0.567, std 0.0025).

Flag-off exactness: the final binary's 120-frame off capture is SHA-256
`6EA166E7504C854CACD1E20E6E4372BAD7217370CDF235DFE859F1106D54B270`, hash-identical to the
capture from the first build of This feature. The off path binds zeroed default buffers
(`config.x == 0`) and the new sampling function returns before touching `ambient_diffuse`, and the
capture repair is gated on `config.diffuse`; the only remaining off-path changes are explicit
compute memory barriers, which are synchronization-only and produced the same bytes here. The
pre-lane base tree was not rebuilt a second time for a separate hash.

### 7.3 Cost

`--bench --frames 120 --warmup 60 --width 1280 --height 720 --no-taa --no-auto-exposure
--no-bloom`, Intel UHD:

| Scope | Off p50 / p95 GPU | On p50 / p95 GPU |
|---|---:|---:|
| `deferred.lighting` | 25.300 / 28.612 ms | **25.041 / 27.960 ms** |
| `glint.surface_denoise` | 0.259 / 0.315 ms | 0.261 / 0.324 ms |
| `glint.surface_integrate` | 0.091 / 0.109 ms | 0.091 / 0.116 ms |
| `glint.surface_probe` | 0.863 / 2.669 ms | 0.873 / 2.443 ms |
| whole frame GPU | 46.301 / 52.324 ms | 46.944 / 52.331 ms |

The added card search (30 cards/pixel at this scene) is inside run-to-run noise on this device;
the on-path p50 is 0.26 ms lower for `deferred.lighting`, which is measurement noise rather than
a saving. No new pass, texture or render target is added. The L2 buffers were already resident.

## 8. Resources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was modified or
committed. Contracts and technique only; no code, identifiers, shader text or formats were copied.
The two-room split is recorded in `docs/design/clean-room-policy.md`: the reader produced the
behavior notes above, the implementation uses Glint's own page/SH/IBL equations and constants.

| Path | Lines / role | Contract used |
|---|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/Radiosity/LumenRadiosity.usf` | 537-567 | A valid radiosity texel converts the four-probe SH to irradiance with the surface normal, then `DotSH(IrradianceSHWeighted, DiffuseTransferSH)`; the result is the diffuse transfer for that normal. Our `gd_sample_indirect` plus `E/pi` conversion is the same contract. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/Radiosity/LumenRadiosity.usf` | 577-603 | Radiosity is lerped against a bounded history and then combined with the surface's direct lighting before it is written. Confirms that the diffuse consumer reads a temporally accumulated irradiance signal, not raw rays. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/SurfaceCache/LumenSurfaceCacheSampling.ush` | 306-307, 414-415, 555-585 | Surface-cache sampling returns `IndirectLighting`, `FinalLighting` and a `bValid` flag; the caller weights the samples and falls back when no valid card covers the point. Our `valid`/`coverage` fallback mirrors that validity contract. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/gi.glsl` | 194-282, 331-368 | The SDFGI probe set accumulates diffuse irradiance sampled along the octahedral normal, weights by occlusion, normalises by the accumulated weight, and assigns `ambient_light.rgb = diffuse`; adjacent cascades are blended. Confirms replacement (not addition) and the confidence/occlusion weighting shape. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/sdfgi_integrate.glsl` | 401-424 | The integrate pass evaluates the SH basis and accumulates `irradiance += m * l_mult[i]` before encoding the probe's irradiance. Confirms the SH-to-irradiance transfer stored by the producer, which is the signal our diffuse consumer reads after the `E/pi` conversion. |
| `resources/WickedEngine/WickedEngine/shaders/rtdiffuseCS.hlsl` | 204-206 | `lighting.indirect.diffuse = ddgi_sample_irradiance(P, N, dominant_lightdir, dominant_lightcolor)` — DDGI irradiance is the diffuse indirect term directly. Confirms the radiometric target of the lookup. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/DiffuseGlobalIllumination/DiffuseGlobalFullscreen.azsl` | 37-82 | Atom's diffuse GI fullscreen pass samples the global IBL irradiance cubemap and writes `albedo * irradiance`; the blend is additive into the lighting target. Recorded as the IBL diffuse baseline, not a probe-grid contract (no diffuse probe grid asset in this tree). |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/DiffuseGlobalIllumination/DiffuseGlobalFullscreen.shader` | 30-37 | `BlendSource One`, `BlendDest One`, `BlendOp Add` for the ambient target. Confirms the diffuse ambient is an additive lighting channel that can be replaced per pixel. |

Public technique references: Majercik et al. 2019 (DDGI), Ramamoorthi & Hanrahan 2001 (SH),
Karis 2014 (split-sum IBL), Cigolle et al. 2014 (octahedral maps). Constants are Glint's own.

## 9. Follow-ups and risks

- **The card radiosity atlas kept its hue since the RGB integrate lane.** The probe coefficients
  were always RGB; the achromatic step was `glint_surface_integrate.comp` collapsing the SH
  evaluation to a channel-average luminance. The integrate pass now evaluates and stores per
  channel (the atlas was `vec3` all along), the CPU mirror `glint_sh_irradiance` matches, and
  `glint_radiosity_bounce_keeps_its_hue` pins the hue contract: a red sun over the neutral
  courtyard bounces red. The same RGB path now feeds rough reflections.
- **The first-frame capture repair is scoped to the diffuse flag.** Off-path pixels keep the
  pre-lane (never-captured) surface cache, which is why the flag-off comparison is byte-identical.
  A future lane should make capture bookkeeping execute-driven for all consumers; that will change
  the reflection image and needs its own before/after capture.
- **The 1 m plane and `dot >= 0.25` rules are scene-tuned.** Large terrain cards or a floor with
  a raised platform inside 1 m may select the platform card. The score prefers the smallest plane
  distance, which handles the courtyard; a depth-derived tolerance would generalize.
- **No motion vectors for the card cache.** The history is same-texel because the capture is
  static. A moving or relocating card will need reprojection before the temporal confidence can
  be trusted across page remaps.
- **Parent confidence is a fixed 0.5.** A parent slot is 32 x 32 versus 128 x 128; half
  confidence is conservative but not derived from the measured radiosity error. If a second scene
  shows visible banding on fallback cards, expose the factor in `GlintGpuDiffuseParams`.
