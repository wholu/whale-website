---
title: "Cloud SkyAO (R12c)"
---
# Cloud SkyAO (R12c)

An opt-in Unreal Engine-style cloud sky-ambient-occlusion map. Like the cloud shadow map it
re-traces the cloud shell through an orthographic frame, but the frame is **ground-anchored**
instead of sun-anchored: the trace marches radially toward the planet centre so one map describes
how much of the sky hemisphere the cloud deck hides from a piece of terrain. A second permutation
of UE's `MainShadowFilterCS` then integrates that map over a 64-sample ground-level hemisphere,
and the visible sky pass multiplies the result into the sky radiance.

UE gates the whole feature behind `r.VolumetricCloud.SkyAO > 0` **and** a `SkyLight` with
`bCloudAmbientOcclusion`, which defaults to *off*
(`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:444-446`).
This project keeps it opt-in too (`--cloud-sky-ao`), so the default frame and every existing
golden stay byte-identical.

The lane follows the cloud gate (`--clouds` gates it) and is split across the units below; no unit
holds the whole feature:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/CloudSkyAO.h`, `src/CloudSkyAO.cpp` | CPU mirror: settings/defaults, resolution clamp, ground-anchored frame, filter constants, `UniformSampleHemisphere`, the 64-sample filter, receiver |
| `shaders/glsl/cloud_sky_ao_filter.comp` | GPU hemisphere filter (port of UE's `PERMUTATION_SKYAO` branch of `MainShadowFilterCS`) |
| `engine/renderer/include/whale/renderer/CloudSkyAOFilterPass.h`, `src/CloudSkyAOFilterPass.cpp` | RHI pass: same-resolution RGBA16F output, 48-byte block, sampler/storage bindings, dispatch, resize |
| `engine/renderer/include/whale/renderer/Sky.h`, `src/Sky.cpp` | Consumer resources: `SkyAOUniforms` (80 bytes), per-frame set-1 slots, 1x1 white fallback, `update_sky_ao()`, `set_sky_ao_map()` |
| `shaders/glsl/include/cloud_sky_ao.glsl` | Set-1 bindings 2/3 and the `sample_cloud_sky_ao()` receiver |
| `shaders/glsl/sky.frag` | Visible-sky consumer: view-ray/cloud-bottom intersection projected to ground, radiance multiply |
| `samples/pbr/PbrCloudSkyAO.h`, `PbrCloudSkyAO.cpp` | Sample option mapping, trace/filter setup, resize, per-frame params, consumer update |
| `samples/pbr/main.cpp`, `samples/pbr/PbrOptions.h/.cpp` | Graph passes `clouds.sky_ao` / `clouds.sky_ao_filter`, per-frame update, teardown, CLI flags |
| `tests/unit/renderer/test_cloud_sky_ao.cpp` | CPU mirrors for frame, filter, receiver and the disabled path |

## Model

| Step | Implementation | UE reference |
|---|---|---|
| Gate | `r.VolumetricCloud.SkyAO > 0` and a `SkyLight` with `bCloudAmbientOcclusion` (default off); this project's `--cloud-sky-ao` inside the cloud gate | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:444-446` |
| SkyLight defaults | extent 150 km, strength 1, map resolution scale 1, aperture scale 0.05 | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/SkyLightComponent.cpp:341-345`, `SkyLightComponent.h:181-201` |
| cvars | snap 20 km, trace sample count 10, filtering on | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:138-165` |
| Resolution | `min(int(512 * scale), max_resolution)`; the sample exposes the resolution directly and clamps to the same maximum | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:458-464` |
| Frame anchor | Look-at point is the planet surface under the camera, then snapped to the snap grid | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1827-1836` |
| Trace direction | From that surface point toward the planet centre | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1841-1843` |
| Frame extents | Light plane at `look_at - trace_dir * volume_depth_range`, ortho half-extent `extent`, near 0, far `2 * volume_depth_range` where `volume_depth_range = (bottom + height) * 1000 + snap` | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1812-1846` |
| Trace contract | Reuses the shadow trace's `SHADER_SHADOW_PS` in `TraceShadowmapMode == 0`: far depth, strength, depth bias 0, sample count, size/inv-size, matrix and trace direction all come from the SkyAO set | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1846-1954` |
| Filter permutation | UE's `PERMUTATION_SKYAO` branch: same resolution, 4x4 = 64 samples per texel, not a 2x2 gather | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2015-2065` |
| Aperture | `ZetaV = (1 - aperture) + aperture * V`, so 0 samples only the zenith | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2044` |
| Hemisphere sample | `UniformSampleHemisphere` | `resources/UnrealEngine/Engine/Shaders/Private/MonteCarlo.ush:234-246` |
| Horizon offset | `dir.xy * layer_start_height / dir.z`, then into UVs through the texel world size | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1922`, `1966-1967` |
| Outputs | Depth and mean extinction are linear averages; optical depth is rebuilt from the average transmittance so a fully occluded hemisphere saturates to 100 instead of `-log(0)` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2061-2064` |
| Receiver | `GetCloudVolumetricShadow` again: bilinear fetch, depth reconstruction from the ortho matrix, `exp(-OD)` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloudCommon.ush:26-68` |
| Strength | Baked into the traced optical depth; **no** receiver-side strength lerp in the SkyAO path | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1950-1951` |
| Consumer | `SAMPLE_CLOUD_SKYAO` multiplies `MultiScatteredLuminance0` by the map at each atmosphere sample | `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphere.usf:745-749` |

### Units and conventions

- World positions, distances and offsets are **metres**; layer altitudes, planet radius, extents
  and the depths stored in the map are **kilometres**; density/extinction is per metre.
- `Mat4` is column-major right-handed with `[0, 1]` depth (`look_at_rh` / `ortho_rh_zo`), so the
  receiver uses `saturate(ndc.z)` where UE's reversed-Z form is `saturate(1 - ndc.z)`.
- The trace shader is the existing `cloud_shadow_map.comp`; the mode-0 SkyAO contract (full-res
  tracing, `DepthBias = 0`, strength 1) is fed through the same 240-byte `CloudShadowUniforms`
  block, so the shadow map's buffer sizes and bindings are unchanged.

### Where it differs from the shadow map

| | Sun shadow map | SkyAO map |
|---|---|---|
| Anchor | Surface point under the camera, independent of the sun | Surface point under the camera, snapped by the SkyAO snap |
| Travel direction | `-sun.direction` | toward the planet centre |
| Extent default | 32 km in this project (UE: 150 km) | 150 km (UE default) |
| Far depth | `4 * extent` | `2 * ((bottom + height) * 1000 + snap)` |
| Strength | Applied twice (baked + receiver lerp) | Baked only |
| Receiver | set 3 bindings 4/5 of every shadow permutation | set 1 bindings 2/3 of the visible sky pass |
| Filter | halving 2x2 gather + optional temporal blend | same-resolution 64-sample hemisphere integration |

## Sky set-1 contract

The visible sky pass already declared set-1 bindings 0 (transmittance LUT) and 1 (sky-view LUT).
SkyAO adds two bindings so no existing binding moves:

| Binding | Content | Size |
|---|---|---|
| 0 | Bruneton transmittance LUT | `rgba16f` |
| 1 | per-frame sky-view LUT | `rgba16f` |
| 2 | SkyAO map (filtered when `--cloud-sky-ao-filtering`, raw otherwise) | `rgba16f` |
| 3 | `SkyAOUniforms`: `mat4 world_to_light_clip` + `vec4` params (x far depth km, y strength, z enabled, w sample reference altitude in metres) | 80 bytes std140 |

Because the AO frame is per frame, the sky pass owns `frames_in_flight` descriptor sets and uniform
buffers instead of a single shared set. The filter block is separate and also per frame:

| Block | Size | Unit |
|---|---|---|
| `CloudShadowUniforms` (trace) | 240 bytes | unchanged from the shadow map lane |
| `CloudSkyAOFilterUniforms` | 48 bytes | `CloudSkyAOFilterPass` |
| `SkyAOUniforms` (consumer) | 80 bytes | `SkyAtmospherePass` |

All three are `static_assert`ed against their GLSL counterparts
(`cloud_shadow_map.comp`, `cloud_sky_ao_filter.comp`, `cloud_sky_ao.glsl`).

## Approximation limits

This renderer's sky-view LUT carries **single scattering only** and is baked without clouds, so it
cannot match UE's per-atmosphere-sample consumer one-for-one. The closest port is:

- UE multiplies `MultiScatteredLuminance0` (the multiple-scattering term) by the visibility at each
  integration sample; here the whole sky-view radiance is multiplied once per view ray.
- The sample point is the ray's intersection with the cloud-layer bottom (`params.w` carries that
  altitude in metres), then projected back to ground level. XY still selects the occluder above the
  view direction, and the ground projection keeps the depth reconstruction meaningful because the
  map's depth channel is measured from the trace's own light plane.
- Strength is not lerped at the receiver (UE does not lerp either); it is baked into the trace.
- The filter's texel world size intentionally divides the half-extent by the resolution, as UE does
  at `VolumetricCloudRendering.cpp:1966-1967`, instead of the full ortho width; that quirk is
  ported verbatim so the CPU mirror and the shader agree.
- UE bilinear-samples the wrap sampler; the CPU mirror clamps. The 64 hemisphere offsets stay a few
  kilometres inside a 150 km map, so the two agree anywhere inside the supported shell.
- Only the forward visible-sky pass consumes the map, so the compute passes are gated on
  `!deferred_enabled`; the per-frame consumer block is still written whenever the feature is active
  so a toggle cannot leave a stale matrix behind.

## Disabled path

`sample_cloud_sky_ao()` returns 1 before touching the matrix or the texture when `params.z` is
zero. The host binds a 1x1 white `Rgba8Unorm` texel and a zeroed 80-byte block, and removing the
map (`set_sky_ao_map(nullptr)`) re-zeroes the block, so no stale matrix can read the white
fallback. There is no shader permutation, so the disabled path is a descriptor-level no-op.
Evidence: the default `pbr_headless.png` golden passes with 0 bad pixels, and `--clouds` still
hashes exactly like the pre-SkyAO frame.

## Options

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-sky-ao` | off, implies `--clouds` | Enables the trace, the filter (when on) and the consumer |
| `--no-cloud-sky-ao-filtering` | filtering on | Consumes the raw trace map, like UE's `r.VolumetricCloud.SkyAO.Filtering = 0` |
| `--cloud-sky-ao-strength F` | `1.0` | Baked into the traced optical depth |
| `--cloud-sky-ao-extent-km F` | `150.0` | Half-extent per side of the ground-anchored ortho frame |
| `--cloud-sky-ao-resolution N` | `512` | Map edge, clamped to `[16, 2048]` on the host |
| `--cloud-sky-ao-aperture F` | `0.05` | Hemisphere aperture: 0 = zenith only, 1 = full hemisphere |
| `--cloud-sky-ao-trace-samples N` | `10` | UE's `SkyAO.TraceSampleCount` |
| `--cloud-sky-ao-snap-km F` | `20.0` | UE's `SkyAO.SnapLength` |

The trace samples the same density field as the view trace and the sun shadow trace, and binds the
same `--cloud-noise-texture` flipbook when that lane is on.

## Validation

All hashes below were captured with `--headless --deterministic --frames 30`; plain `--headless`
is not byte-stable.

- `tests/unit/renderer/test_cloud_sky_ao.cpp`: **12 executed, 0 failures**. It covers the UE
  resolution scale and cap, ground anchoring (look-at on the surface, trace direction toward the
  planet centre, far depth `2 * (bottom + height) * 1000 + snap`, 10 sample count), the snap grid,
  invalid-input rejection, `UniformSampleHemisphere`, the aperture mapping and its clamp, the
  uniform-map identity and the transmittance-rebuilt optical depth, the saturate-to-100 branch, an
  isolated occluder, the receiver's UE optical-depth formula without a receiver-side strength lerp,
  and the disabled path.
- Neighbouring cloud lanes unchanged: `cloud_noise` 7/7, `cloud_shadow` 12/12,
  `volumetric_cloud` 8/8.
- Default `pbr_headless.png` golden re-verified after the disabled-path hardening:
  `PASS, 0 bad pixel(s), max delta 0, SSIM 1.000000`.
- The feature moves the frame. With `--clouds` as the baseline
  (`13D2C19FD37C8E7A8B94741EFC253FE70B2771D5AB77722D39B6524BDFFDF943`, identical to the pre-SkyAO
  hash), `--clouds --cloud-sky-ao --cloud-sky-ao-resolution 256`
  (`2874F91650049F0C64D62AE8EE717BB03C39D0E4AE9F480CCDD1DAE2CEACF38F`) differs in
  `9740 / 921600` pixel(s) (1.0569% > 2 LSB), max delta 134, MAE 0.000956 linear (0.2177 LSB),
  SSIM 0.996479, ghost 5.7860%. The changes sit in the sky region only, which is the consumer's
  domain.
- The unfiltered path is a separate deterministic frame:
  `--clouds --cloud-sky-ao --no-cloud-sky-ao-filtering --cloud-sky-ao-resolution 256`
  (`2E577F7558D273527A1435B6D8F8D8FE2B087F4DC699BDBFE2C019AF3033B727`) and it exits 0 with no
  assertion or validation error, so `r.VolumetricCloud.SkyAO.Filtering = 0` is exercised too.
- Both run outputs log the two new graph passes (`clouds.sky_ao`, `clouds.sky_ao_filter`); the
  frame graph goes from 25 to 27 live passes with `--clouds --cloud-sky-ao`.

## Deferred work

- UE's `SkyLightComponent` drives extent/strength/aperture from the light component; this project
  maps those into sample options.

## Follow-on lane: multiple scattering and the per-sample consumer

The gap above is closed in the same UE port, which lives in its own units:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/AtmosphereMultiScatter.h`, `src/AtmosphereMultiScatter.cpp` | CPU mirror: the 32x32 transfer LUT bake (cheap two-direction and 64-direction sphere paths), the power-serie sum `1 + r + r^2 + r^3 + r^4` with `r = MultiScatAs1`, and the per-sample source term |
| `engine/renderer/include/whale/renderer/AtmosphereMultiScatterPass.h`, `src/AtmosphereMultiScatterPass.cpp` | RHI bake pass: RGBA16F LUT (32x32), 32-byte block, General→ShaderRead transition, one-shot `bake()` |
| `shaders/glsl/atmosphere_multiscatter.comp` | GPU bake (port of `RenderMultiScatteredLuminanceLutCS`) |
| `shaders/glsl/include/atmosphere_multiscatter.glsl` | Bake helpers: `MultiScatterTerm`, `atmosphere_multiscatter_term()`, sphere samples, LUT UV, per-sample source |
| `shaders/glsl/include/atmosphere_skyview_multiscatter.glsl` | The consumer march used by the sky-view bake |
| `shaders/glsl/atmosphere_skyview.frag`, `shaders/glsl/sky.frag` | Bake applies the visibility per atmosphere sample; the visible sky pass only samples the LUT, so nothing is applied twice |
| `samples/pbr/PbrMultiScatter.h`, `PbrMultiScatter.cpp` | Option mapping (`map_multi_scatter_settings`, testable without a device), `bake()` call, per-frame block |

### Coupling discovered in UE

UE's `FRenderSkyViewLutCS` sets `MULTISCATTERING_APPROX_SAMPLING_ENABLED = 1` **unconditionally**
(`SkyAtmosphereRendering.cpp:1071`), and `SAMPLE_CLOUD_SKYAO` multiplies
`MultiScatteredLuminance0` (`SkyAtmosphere.usf:745-749`). The SkyAO visibility therefore only has a
carrier term when multiple scattering is on, so `--no-cloud-sky-ao-multiscatter` drops the AO as
well - exactly like UE.

### Options

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-sky-ao-multiscatter` | on with `--cloud-sky-ao` | Bakes and samples the 32x32 transfer LUT |
| `--no-cloud-sky-ao-multiscatter` | filtering on | Drops multiple scattering, and with it the AO carrier |
| `--cloud-sky-ao-multiscatter-factor F` | `1.0` | UE's `Atmosphere.MultiScatteringFactor` |
| `--cloud-sky-ao-multiscatter-samples N` | `15` | `r.SkyAtmosphere.MultiScatteringLUT.SampleCount`, clamped to `[1, 64]` |
| `--cloud-sky-ao-multiscatter-high-quality` | off | UE's `MultiScatteringLUT.HighQuality`: 64 sphere directions |

### Validation

- `tests/unit/renderer/test_atmosphere_multiscatter.cpp`: **12 executed, 0 failures** (the
  `--filter atmosphere` run is 16/16 including the pre-existing atmosphere tests).- `--clouds` unchanged at
  `13D2C19FD37C8E7A8B94741EFC253FE70B2771D5AB77722D39B6524BDFFDF943`; the default golden is
  `PASS, 0 bad pixel(s), max delta 0, SSIM 1.000000`.
- `--clouds --cloud-sky-ao --cloud-sky-ao-resolution 256` now hashes
  `76B96EDC9F3417730BFD2A8263D5A1CA94D46A8C788968D879D036B84E272262` (SkyAO alone was
  `2874F91650…`), i.e. the lane changes the deterministic frame and exits 0 with no Vulkan
  layout or teardown errors.
- The high-quality permutation runs end-to-end on the GPU:
  `--clouds --cloud-sky-ao --cloud-sky-ao-multiscatter-high-quality --cloud-sky-ao-resolution 256`
  logs `64-direction sphere path` and hashes
  `296083B44D024B84392F49EAEC71CB99282FDE304089E1834AF72E57AC7A52B3` (the cheap two-direction
  default is `76B96EDC…`), exit 0.

## Follow-on lane: SkyLightComponent-driven parameters

The last documented gap - UE reads the SkyAO parameters from a `SkyLightComponent`, not from
flags - is closed by a CPU mirror in its own unit:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/SkyLightComponent.h`, `src/SkyLightComponent.cpp` | The component fields with UE's defaults, the `GetVolumetricCloudSkyAO*` getters with their no-component fallbacks, the `ShouldRenderCloudSkyAO` gate and the settings builder |
| `samples/pbr/PbrSkyLight.h`, `PbrSkyLight.cpp` | Fills the component from command-line options |
| `samples/pbr/PbrCloudSkyAO.cpp` | Builds its settings through the component (setup and resize both) |
| `tests/unit/renderer/test_sky_light_component.cpp` | Defaults, fallbacks, the scale formula, the two-switch gate, the settings pass-through and the option contract |

- Component defaults are UE's (`SkyLightComponent.cpp:341-345`): extent 150 km, strength 1,
  resolution scale 1, aperture 0.05, `bCloudAmbientOcclusion` false.
- Getter fallbacks match `VolumetricCloudRendering.cpp:450-489` when there is no component:
  strength 1, resolution 32, extent 1 km, aperture 1.
- The gate is `--cloud-sky-ao` (the cvar's role) **and** the component flag, exactly like
  `ShouldRenderCloudSkyAO`.
- The map edge follows UE's formula `min(int(512 * scale), max_resolution)`
  (`VolumetricCloudRendering.cpp:462`); the pre-existing `--cloud-sky-ao-resolution N` maps to
  the equivalent scale (`N / 512`, exact in f32), so every earlier capture reproduces
  bit-for-bit.

| Flag | Default | Meaning |
|---|---|---|
| `--skylight-cloud-ao` | off | UE's `bCloudAmbientOcclusion`: turns the component on by itself |
| `--skylight-extent-km F` | UE default 150 | `CloudAmbientOcclusionExtent` |
| `--skylight-strength F` | UE default 1 | `CloudAmbientOcclusionStrength` |
| `--skylight-resolution-scale F` | UE default 1 | `CloudAmbientOcclusionMapResolutionScale` |
| `--skylight-aperture F` | UE default 0.05 | `CloudAmbientOcclusionApertureScale` |

- `tests/unit/renderer/test_sky_light_component.cpp`: **6 executed, 0 failures**.
- Backward compatibility is byte-exact: `--clouds --cloud-sky-ao --cloud-sky-ao-resolution 256`
  still hashes `76B96EDC9F3417730BFD2A8263D5A1CA94D46A8C788968D879D036B84E272262` after the
  refactor.
- The component overrides produce their own deterministic frame:
  `--clouds --skylight-cloud-ao --skylight-extent-km 48 --skylight-aperture 0.3
  --cloud-sky-ao-resolution 256` logs `extent 48.0 km, aperture 0.30` and hashes
  `285A06FBDE6A3927DCB77F1C39FEFB3DF2C53CEE4F83405BF1135524B5708975`, exit 0.

