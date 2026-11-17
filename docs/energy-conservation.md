---
title: "Energy conservation / white furnace (sky + IBL + sun + tonemap)"
---
# Energy conservation / white furnace (sky + IBL + sun + tonemap)

Scope: the first gate that closes the *whole* lighting stack, not just one material lobe. It
integrates the split-sum IBL, the direct BRDF, the sky radiance and the sun disk on the CPU with
deterministic quadrature, pins the EV100/tonemap calibration, and fixes the one calibration error
it exposed: the IBL diffuse half was weighted by the smooth-interface Fresnel instead of the
energy the specular half actually returns.

Gate: `tests/unit/renderer/test_energy_conservation.cpp` (`whale_tests --filter energy`). Eight
cases, CPU only, no device required. Method and numbers below match the test log one for one.

## 1. Method and quadrature

| Integral | Method | Resolution | Determinism |
|---|---|---|---|
| Direct BRDF hemisphere (specular) | GGX importance sampling, `E[F * G_vis]` | 16384 Hammersley points | deterministic (van der Corput base 2) |
| Direct BRDF hemisphere (diffuse) | analytic, `albedo * kD` | exact | exact |
| Split-sum LUT `A, B` | CPU mirror of `ibl_brdf.frag` | 1024 Hammersley points | deterministic, matches the bake sample count |
| Reference specular albedo | same estimator at 16x the LUT sample count | 16384 points | deterministic |
| Cosine (irradiance) convolution | cosine-weighted Hammersley hemisphere, `E/PI` | 256 points (the bake count) | deterministic |
| GGX prefilter | normalized estimator `sum(L*NoL)/sum(NoL)` | 256 points (the bake count) | deterministic |
| Sky radiance | `reference_sky_radiance()` (engine CPU oracle) | 32-48 quadratic steps | exact arithmetic |
| Sky hemispherical irradiance | Gauss-Legendre in `cos(theta)` x uniform azimuth | 48 x 64 | deterministic |
| Sun disk irradiance | Gauss-Legendre over the 0.53 degree cone | 64 x 64 | deterministic |
| Tonemap/exposure | `ColorPipeline` CPU oracle | grid over 0..16 scene linear | exact |

The BRDF estimator is the one the GPU consumes: sample `H` from the GGX distribution, reflect the
view, accumulate `F * G_vis` with
`G_vis = 4 * NoL * V_SmithGGXCorrelated * VoH / NoH`. A constant environment of radiance 1 then
returns the specular directional albedo directly, which is the white-furnace quantity.

A fixed angular grid is *not* used for the specular lobe: at the roughness floor the lobe is
narrower than the grid step and an angular quadrature aliases the peak (the material-lobes lane
already documents this). Importance sampling has no such bias, only variance, and the 16k pass is
used to bound the 1024-sample bake.

## 2. The error: IBL diffuse/specular split

`evaluate_ibl_diffuse()` weighted the Lambert lobe with `kD = 1 - F(NoV)`, the Fresnel of a *smooth*
interface at the view angle. The specular half is a split-sum integral over a *rough* lobe, and the
energy it returns is the directional albedo `A * F0 + B` (times the Turquin multi-scatter fit),
not `F(NoV)`. The two do not agree away from normal incidence, so the halves were not a partition:

- at grazing incidence `F(NoV) -> 1` kills the diffuse lobe, while a rough lobe only returns a few
  percent specular, so the surface lost most of the incident sky light;
- at normal incidence and high roughness the multi-scatter term added energy that the diffuse half
  never removed, so the total went slightly *above* 1.

The fix (`shaders/glsl/include/ibl.glsl`) computes the split once:

```
Ess     = A + B
spec    = (F0 * A + B) * (1 + F0 * (1 - Ess) / Ess)      // unit-radiance environment
kD      = (1 - max_component(spec)) * (1 - metallic)      // exact complement
diffuse = albedo * kD * irradiance * ao
```

`evaluate_ibl_diffuse_weight()` exposes the same weight so the deferred Glint probe replacement
(`deferred_light.comp`) uses exactly the weight of the IBL term it replaces. The CPU mirrors are
`pbr::ibl_specular_albedo()`, `pbr::ibl_diffuse_weight()` and `pbr::ibl_furnace_albedo()` in
`engine/renderer/include/whale/renderer/PbrMath.h`.

### Before / after

White furnace: albedo 1, metallic 0, `F0 = 0.04`, unit-radiance environment, `ao = 1`, roughness
{0.045, 0.15, 0.35, 0.6, 0.9, 1.0} x `NoV` {1.0, 0.7, 0.35, 0.15, 0.08, 0.02}.

| Case | Before `kD + spec` | After |
|---|---|---|
| `r = 0.045`, `NoV = 1.0` | 1.00000 | 1.000000 |
| `r = 0.35`, `NoV = 1.0` | 1.00055 | 1.000000 |
| `r = 0.60`, `NoV = 0.08` | 0.46021 | 1.000000 |
| `r = 0.90`, `NoV = 0.08` | 0.39458 | 1.000000 |
| `r = 1.00`, `NoV = 0.08` | 0.38501 | 1.000000 |
| `r = 1.00`, `NoV = 0.02` | 0.16768 | 1.000000 |
| **sweep range** | **[0.167700, 1.000657]** | **[1.000000, 1.000000]** |

White metal (`F0 = 1`, metallic 1) closes to `|E - 1| <= 6e-8` at every roughness and view angle.
Partially metallic / tinted surfaces stay `<= 1` because the diffuse half is scaled by
`albedo * (1 - metallic)`.

The overshoot is gone because the specular term and its complement now share one `Ess`; the
undershoot is gone because the diffuse half receives the energy the specular lobe does not return,
including the multiple scattering a single-scatter GGX lobe loses between microfacets.

## 3. Direct BRDF: the floor is a documented model limit

The direct path (`evaluate_brdf_standard`, used by `pbr.frag`, `deferred_light.comp` and
`lux_lighting.comp`) still uses `kD = 1 - F(NoV)` and a single-scatter GGX specular, because that
is the forward/deferred/direct-light contract the material-lobes lane pinned. Its furnace sweep is
bounded above by 1 and loses energy where single-scatter GGX is known to:

| Case | Directional albedo |
|---|---|
| Maximum over the sweep | 1.000552 |
| Minimum, `NoV >= 0.35` | 0.876011 |
| Minimum, `NoV >= 0.15` | 0.579293 |
| Minimum over all (grazing, `NoV = 0.02`) | 0.166889 |
| `r = 1`, `NoV = 1` | 0.973688 |

The gate asserts `<= 1 + 2e-3` and the floors `0.85` (`NoV >= 0.35`), `0.55` (`NoV >= 0.15`) and
`0.15` (all). Those floors are the honest shape of the model, not a target: adding multi-scatter
compensation to the direct path would change every lit pixel and belongs to a material-model lane,
not this calibration gate.

## 4. IBL convolution bounds

The engine has no spherical-harmonics environment projection: the diffuse ambient is the baked
cosine-convolved irradiance cube (`ibl_irradiance.frag`) and Glint's L1 field stores the same
`E/PI` in an octahedral atlas, so the two convolutions below are the whole IBL convolution stack.
The split-sum specular convolution is the 1024-sample LUT checked in section 2.

| Property | Result |
|---|---|
| `ibl_brdf.frag` LUT (1024 samples) vs 16384-sample integral, `F0 = 1` | max abs diff **0.009789** |
| LUT `A + B` (single-scatter albedo) | `<= 1 + 2e-3` at every roughness/view |
| Cosine convolution of a constant environment | returns the constant (0.37) exactly |
| Cosine convolution of `L = 0.5 + 0.5 l.z` vs analytic `0.5 + cos(a)/3` | worst error **0.000951** (256 samples) |
| GGX prefilter of a constant environment | exactly the constant at every roughness |
| Normalized prefilter of a bounded environment | `<= max(L)` (convex combination), `>= 0` |
| Prefilter of a clamped-cosine environment | 0.999936 at `r = 0.05`, 0.669271 at `r = 1` |

The last row proves roughness is real: a constant result would mean the mip selection or `a2` is
ignored. The normalized estimators are convex combinations of environment samples, so they can
never amplify a bounded environment; the constant-environment rows are the white-furnace property
`ibl_prefilter.frag` documents.

## 5. Sky, sky-view LUT and sun disk

| Check | Result |
|---|---|
| Transmittance (direct and 256x64 sqrt-encoded LUT) | in `[0, 1]`, red >= green >= blue near the ground |
| LUT vs analytic transmittance | worst abs error **0.007217** (40-step bake over the sweep) |
| Below the geometric horizon | exactly 0 |
| Horizon vs zenith transmittance | horizon < zenith, red/blue ratio rises |
| Sky radiance over 5 times of day x 24 directions | finite, non-negative, no NaN/Inf |
| Noon zenith luminance (away from the sun) | **0.142337** |
| Noon horizon luminance | **0.830820** (brightens toward the horizon) |
| Sky hemispherical irradiance / sun illuminance | **0.041400** (bounded to (0.005, 0.5)) |
| Sky-view LUT direction -> UV -> direction | worst **0.000345 rad** (sky), 0 (ground) |
| Sky-view LUT rows | zenith at `v = 0`, horizon at `v = 0.5`, ground `v > 0.5` |
| Sun disk solid angle | **6.778578e-05 sr** (0.2665 degree radius) |
| Sun disk limb darkening | centre brighter than rim; zero outside the cone |
| Sun disk radiance | linear in illuminance, reddens with sunset transmittance |
| Sun disk integrated irradiance / sun illuminance | **1.2627e-04** at noon |
| Sun disk radiance vs the RGBA16F range | <= 46.4 at noon, far inside the ceiling |

The atmosphere single scattering turns a sky illuminance of 15.35 (noon luma) into a hemispherical
irradiance of 0.635, i.e. 4.1% of the source. That is the expected order for a single-scattering
sky (and it is why the model needs a separate, larger `peak_illuminance` to drive the sky while the
directional light uses `peak_direct_intensity`).

### Sun disk calibration (measured, not changed)

The analytic disk uses `WHALE_SUN_DISK_SCALE = 3.0` on the sun illuminance, so its integrated
irradiance is **1.26e-4** of that illuminance (about 7920x below a solid-angle-normalized disk,
`1/(Omega * <limb>)`). This is a **display calibration, not a surface light**: the directional
light carries the illuminance, the disk only exists in sky pixels, and it is deliberately dim
enough not to change the metered exposure. The reference implementation makes the same split and
clamps the exposed disk to 64000 because a physical disk overflows half float
(`resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphere.usf`, `GetLightDiskLuminance`:
"Do not render light disk when in reflection capture ... The sun contribution is already computed
analyticaly", and the 64000 exposure clamp below it).

The gate therefore pins the measured ratio and asserts the bound (`< 1`, finite, inside RGBA16F)
instead of forcing equality. Renormalizing the disk is a look decision: it multiplies the bloom
source by ~7920 and needs a reviewed capture regeneration, which This feature cannot produce without
building the sample (owned by another lane). Recorded as a follow-up below.

## 6. Exposure, EV100 and tonemap

| Check | Result |
|---|---|
| `exposure_from_ev100(0)` | 1.0 |
| `exposure_from_ev100(ev, 2.4)` | 2.0 (compensation is a linear multiplier) |
| `ev100_from_exposure(exposure_from_ev100(ev))` | round-trips within `2e-5` for `ev` in `[-4, 15]` |
| `PbrMath::exposure_from_ev100` vs `ColorPipeline::exposure_from_ev100` | identical (manual exposure and tonemap agree) |
| One stop | exactly halves the exposure |
| `ev100_for_luminance(1)` / `luminance_for_ev100(3)` | 3 / 1 (ISO 100, K = 12.5) |
| Auto exposure reset to target `log2(key) - log2(avg)` | `avg * exposure == key == 0.18` |
| Noon `suggested_ev100` | `log2(18.15 / 18) = 0.012` (EV100 ~= 0 at noon) |
| ACES fitted | `0.18 -> 0.105591`, `1.0 -> 0.619116` |
| AgX base / Khronos Neutral | `1.0 -> 0.786745` / `1.0 -> 0.869091` |
| All three operators on 0..16 scene linear | finite, in `[0, 1]`, monotone, non-expansive |

The two exposure paths are consistent *by construction* (same equation, same constants). They
target different keys by design: auto exposure targets 0.18 at the metered average, while the
manual EV100 path is the historical `1/(1.2 * 2^EV100)` calibration, which maps an 18% grey card
to 0.104. Both are pinned so a change to one shows up as a test failure.

## 7. Files changed and shader validation

| File | Change |
|---|---|
| `shaders/glsl/include/ibl.glsl` | one `ibl_split_terms()`; diffuse weight is the specular complement; new `evaluate_ibl_diffuse_weight()` |
| `shaders/glsl/deferred_light.comp` | passes roughness to the IBL diffuse term and uses the same weight for the Glint probe replacement |
| `engine/renderer/include/whale/renderer/PbrMath.h` | CPU mirrors: `radical_inverse_vdc`, `importance_sample_ggx`, `ibl_brdf_lut`, `ibl_specular_albedo`, `ibl_diffuse_weight`, `ibl_furnace_albedo` |
| `tests/unit/renderer/test_energy_conservation.cpp` | the gate (8 cases) |
| `tests/CMakeLists.txt` | registers the new test |
| `docs/energy-conservation.md` | this document |

`pbr.frag` needs no edit: `evaluate_ibl()` keeps its argument list, so all 32 material
permutations, 32 Umbra and 32 virtual-texture variants pick up the fix. Validation run with
`glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Group | Shaders | Result |
|---|---|---|
| `pbr.frag` permutations 0-31 (normal) | 32 | pass |
| `pbr.frag` permutations 0-31 (`-DUMBRA=1`) | 32 | pass |
| `pbr.frag` permutations 0-31 (`-DVIRTUAL_TEXTURE=1`) | 32 | pass |
| `deferred_light.comp` (default + `-DUMBRA=1`) | 2 | pass |
| IBL bakes + sky passes (`ibl_sky`, `ibl_irradiance`, `ibl_prefilter`, `ibl_brdf`, `sky`, `atmosphere_skyview`, `atmosphere_transmittance`) | 7 | pass |
| **Total** | **105** | **105 pass, 0 fail** |

## 8. Pixel impact

- Normal incidence: the diffuse weight changes by at most +3% (0.960 -> 0.987 at roughness 1);
  smooth dielectrics (`r <= 0.15`) change by < 0.01%.
- Grazing incidence (`NoV ~= 0.08`) and rough dielectrics: the ambient diffuse term rises by up to
  **2.9x** (0.327 -> 0.942 at roughness 1). Ground planes, floors and rough walls seen at shallow
  angles are the visible cases; this is the energy the old split discarded.
- Metals and the specular half are unchanged (`specular_albedo` is bit-identical to the old
  `pref * (F0*A + B) * multi_scatter`).
- Cost: one extra 128x128 LUT sample per shaded pixel on the forward and deferred paths (the
  split terms are evaluated in both the diffuse and specular helpers). No extra bandwidth for the
  cubes.

No GPU capture is attached: This feature builds only `whale_tests` and does not own
`samples/pbr/main.cpp`. The affected GPU goldens (`tests/golden/*`) must be regenerated on the
target device with `--update-golden` after review, exactly as the R10 sky lane documented. The
CPU before/after table in section 2 is the reproducible evidence.

## 9. Known limits / follow-ups

1. **Sun disk renormalization.** A solid-angle-normalized disk is ~7920x brighter and needs the
   HDR ceiling clamp plus a reviewed bloom capture. Deliberately out of this gate.
2. **Direct-path multi-scatter.** The direct BRDF still loses 12-83% at grazing (section 3). The
   IBL half now compensates; the direct half does not, by design of the existing contract.
3. **IBL cube step count.** `procedural_sky()` marches 16 quadratic steps. Against a 128-step
   reference the horizon is **+16%** high (zenith +0.3%). The visible sky uses 28 steps (+8%).
   Raising the bake to 64 steps removes the bias at 4x bake time; left as a perf trade-off.
4. **Ozone ordering.** Above ~30 km the green ozone absorption line can make transmittance
   green < blue; the ordering assertion is limited to the dense lower atmosphere.
5. **Sun disk in the IBL cube.** `procedural_sky()` still adds the 3.0x disk to the cube the
   irradiance and prefilter bakes consume. At the current scale its solid-angle-weighted
   contribution is ~1e-4 of the sky, but it is the reason `glint.glsl` clamps ray radiance. The
   reference contract excludes the disk from reflection captures; revisit together with follow-up
   1.

## 10. Resources read

Reference material only; no code, names, formats or shader text was copied.

| File | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphere.usf` | `GetLightDiskLuminance` excludes the disk from reflection captures and clamps the exposed disk to 64000 because a physical solar luminance overflows half float; the disk is a display element separate from the directional light. |
| `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphereCommon.ush` | `GetLightDiskLuminance` applies the transmittance LUT and a soft disk edge; the disk luminance is an input, not derived from the light illuminance. |
| `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphere.usf` (sky-view) | `UvToSkyViewLutParams` / `SkyViewLutParamsToUv` are the horizon-weighted mapping mirrored by the round-trip test. |
| `resources/UnrealEngine/Engine/Shaders/Private/ReflectionEnvironment` | Split-sum reflection contract: prefiltered radiance x (F0 * A + B), with the environment BRDF LUT supplying A/B. |
| `resources/UnrealEngine/Engine/Shaders/Private/IndirectLighting` | Diffuse IBL is irradiance (cosine-weighted average radiance) times albedo, with the specular Fresnel subtracted from the diffuse budget; the split must partition the incident energy. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/sky.glsl` | Sky radiance is authored in linear HDR and the sun disk is an additive analytic term on top of the atmosphere integral. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Sky` | Sky passes separate the LUT radiance from the solar disk; the disk is not part of the diffuse irradiance convolution. |
| `resources/WickedEngine/WickedEngine/shaders` (sky/IBL) | Normalized GGX prefilter (`sum(L*NoL)/sum(NoL)`) keeps a constant environment at 1 across mips, the white-furnace property used in section 4. |
