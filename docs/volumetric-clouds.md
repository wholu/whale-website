---
title: "Volumetric clouds (R12)"
---
# Volumetric clouds (R12)

An opt-in Unreal Engine-style cloud layer for the PBR sample: a spherical planet shell is ray
marched at half resolution, lit with a dual-lobe phase function and a squared sun-light march, and
composited over the scene with a depth-aware soft blend. The lane is off by default, so the default
frame path and the existing goldens are unchanged.

The implementation is split across eight units; no unit holds the whole feature:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/VolumetricCloud.h`, `src/VolumetricCloud.cpp` | CPU reference: shell intersection, density field, phase, sample count, march, composite |
| `engine/renderer/include/whale/renderer/CloudNoiseVolume.h`, `src/CloudNoiseVolume.cpp` | CPU bake of the flipbook volume, `PseudoVolumeTexture` mirror, textured density, RHI upload |
| `shaders/glsl/volumetric_cloud.comp` | Half-resolution GPU ray march |
| `shaders/glsl/volumetric_cloud_composite.frag` | Full-resolution depth-aware composite |
| `shaders/glsl/include/cloud_field.glsl` | Shared density field; switches shape/detail between procedural fBm and the flipbook |
| `shaders/glsl/include/cloud_noise.glsl` | Port of UE's `PseudoVolumeTexture` and the flipbook sample |
| `engine/renderer/include/whale/renderer/VolumetricCloudPass.h`, `src/VolumetricCloudPass.cpp` | RHI pass: targets, descriptors, pipelines, recording |
| `samples/pbr/PbrClouds.h`, `PbrClouds.cpp` | Sample option mapping and per-frame uniform block |

## Model

| Step | Implementation | UE reference |
|---|---|---|
| Planet shell | Planet centre at `(0, -planet_radius, 0)`, bottom/top radii from altitude and layer height; near/far roots selected exactly like UE's `tTop2`/`tBottom2` min/max logic | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:502-535` |
| Depth clamp | One scene-depth sample per trace pixel; sky depth is treated as infinite; the march is clamped to `min(layer exit, scene distance)` and skipped when geometry is in front of the layer | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:563-613` |
| Tracing range | `TracingMaxDistance` is measured from the layer entry (`TMax = TMin + min(max, TMax - TMin)`), then the camera start offset is applied | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:643-682` |
| Sample count | `max(SampleCountMin, SampleCountMax * saturate(span / DistanceToSampleCountMax))`, clamped to `SampleCountMax` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:684-693` |
| Jitter | Per-pixel blue-noise-style scalar drives the first sample offset inside the first step | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:772-786` |
| Phase | Two Henyey-Greenstein lobes blended by `PhaseBlend`, with the cosine negated for the "in" ray direction | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:312-320` |
| Sun light march | Hard-coded `x^2` sample distribution, segment-centre sampling, extinction accumulated over `ShadowTracingMaxDistance` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:929-948` |
| Ambient gradient | Distant sky light is scaled by `saturate(SkyLightCloudBottomVisibility + normalised altitude)` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:888-899` |
| Multi-scattering | `MATERIAL_VOLUMETRIC_ADVANCED_MULTISCATTERING_OCTAVE_COUNT` extra octaves; scattering/extinction coefficients squared per octave and phase blended toward isotropic | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:326-416` |
| Segment integral | Frostbite analytic integration `(S - S*exp(-sigma_e*dt)) / sigma_e` instead of the Euler step | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1304-1386` (Frostbite branch at `1342-1350`) |
| Front depth | Transmittance-weighted average of `t` over the march, used by the composite | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1171-1182` |
| Composite | `DepthInside = sceneDistance - cloudFrontDepth`; cloud contribution weighted by `saturate(DepthInside / SoftBlendingDistance)` and applied as `cloud + scene * cloudTransmittance` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloudCommon.ush:76-117` |

The GPU trace runs at half the scene extent. The composite runs at full resolution so cloud edges
keep their coverage; the trace target is half-sized for the same cost reason as UE's volumetric
tracing render target (`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:2202-2209`).
The tracing and sample parameters mirror UE's renderer setup
(`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1657-1667`).

### Units

- World positions, tracing distances, density and wind are **metres**; density is extinction per
  metre at unit coverage.
- Planet radius and layer altitudes are **kilometres**, matching UE's `BottomRadiusKm` /
  `TopRadiusKm` / `CloudLayerCenterKm` contract.
- The trace target is `RGBA16F`: `rgb` is premultiplied in-scattered luminance, `a` is
  transmittance. The depth target stores `frontDepth / TracingMaxDistance` in `r`.

### Density field

The density is a deterministic 3D value-noise fBm in metres, not a texture by default:

- A low-frequency shape fBm (4 octaves) is wind-advected in `x`/`z` by `time * wind`.
- Coverage remaps the shape field to `saturate((shape - (1 - coverage)) / coverage)`.
- A height profile fades the layer in over the bottom 10% and out from 62% to the top; a
  higher-frequency detail fBm is subtracted with the erosion weight.

This keeps headless captures deterministic and keeps the CPU reference and the shader on the same
field. The construction reuses the existing fog value-noise hash in
`shaders/glsl/volumetric_fog.comp`, extended to three dimensions.

### Baked noise volume (opt-in)

`--cloud-noise-texture` switches both shape and detail lookups to one baked flipbook. UE's cloud
material samples authored shape/detail/erosion noise textures; those assets are not part of this
reference tree, so the bake reproduces this project's own hash/value-noise/fBm lattice rather than
copying UE texture data.

- The RHI has no 3D texture, so the volume is a 2D flipbook: `(tile_size * tiles_x) x
  (tile_size * tiles_y)` RGBA8. The default is 64 px tiles, 8x8 frames, `512x512`, domain 12
  lattice units, about 1 MB. The fBm is replicated into RGB and alpha is 255.
- Sampling is a line-for-line port of UE's `PseudoVolumeTexture` (`MipMode=0`, `MipLevel=0`):
  half-frame offset, `ZFrame = floor(Z * NumFrames)`, `ZPhase = frac(Z * NumFrames)`, tile through
  `Tile1Dto2D`, bilinear current and next frame, lerped by the phase
  (`resources/UnrealEngine/Engine/Shaders/Private/Common.ush:348-403`).
- `frame_count` must equal `tiles_x * tiles_y`, so the neighbour of the last frame wraps through
  the repeat sampler to the first tile and the neighbour of the first frame wraps to the last,
  exactly like UE's helper.
- Shape and detail are two samples of the same volume at their existing lattice coordinates
  (shape scale vs detail scale + offset). The texture path is therefore the same field at a
  different sampling lattice, not a different weather model.
- The noise binding is always declared: view set 0 binding 4, shadow-trace set 0 binding 2. Each
  pass creates a 1x1 white fallback when the flag is off, so mode 0 never samples an unbound
  descriptor, needs no shader permutation, and the procedural branch stays byte-identical.
- `cloud_field.glsl` branches on `field.noise.x > 0.5`. The CPU mirror is
  `cloud_textured_density_at()`; `bake_cloud_noise()` is deterministic (two bakes of the same
  layout are byte-identical).

## Pipeline

```
scene (fog composite) ──┐
scene depth ────────────┤
                        ▼
             clouds.trace   (compute, half res)
             writes cloud_color (rgb=scatter, a=T) + cloud_depth (front depth)
                        ▼
             clouds.composite (fullscreen, full res)
             reads scene color, scene depth, cloud color, cloud depth
             writes scene_color_clouds
```

- `VolumetricCloudPass` owns two half-extent storage/sampled targets, a linear clamp sampler, one
  uniform buffer and one descriptor set per frame in flight, a compute pipeline and a fullscreen
  pipeline. `resize()` reallocates the targets and rebinds every per-frame set.
- `set_targets()` binds the graph-owned scene depth and pre-cloud scene colour after the frame graph
  compiles, while the device is idle. `set_noise_texture()` binds the shared flipbook (or the 1x1
  fallback) at set 0 binding 4.
- `update()` writes the 272-byte std140 `CloudUniforms` block. The C++ struct mirrors both shader
  declarations; a static assert pins the size. The two appended `vec4`s are `noise` (mode, tiles x,
  tiles y, frame count) and `noise_scale` (lattice units per tile).
- The trace runs after the fog composite and before TAA/Rivet. The composite writes a new
  `scene_color_clouds` target and includes sky pixels, unlike the fog composite.
- `setup_clouds()` degrades to the existing sky/fog path when compute or RGBA16F storage images are
  unavailable. `--clouds` is the opt-in switch.

## Controls

| Flag | Default | Meaning |
|---|---|---|
| `--clouds` | off | Enable the cloud trace and composite |
| `--no-clouds` | — | Disable clouds (also the default) |
| `--cloud-coverage F` | `0.55` | Coverage in `[0, 1]`; higher values fill more of the shape field |
| `--cloud-density F` | `0.012` | Extinction per metre at unit coverage |
| `--cloud-bottom-km F` | `1.5` | Layer bottom altitude, kilometres |
| `--cloud-height-km F` | `4.0` | Layer thickness, kilometres |
| `--cloud-distance-m M` | `24000` | Maximum tracing distance from the layer entry, metres |
| `--cloud-wind X Z` | `8 3` | Horizontal wind drift, metres per second |
| `--cloud-noise-texture` | off | Sample the baked flipbook instead of the procedural fBm (implies `--clouds`) |
| `--cloud-per-sample-transmittance` | off | UE's per-sample atmosphere transmittance permutation (see below; implies `--clouds`) |

Camera basis, sun, near/far planes and time come from the same per-frame data as the fog pass
(`samples/pbr/PbrClouds.cpp`), so the cloud layer follows camera motion and time-of-day scrubbing
without a graph rebuild.

Capture with clouds enabled:

```sh
./build/windows-x64/bin/whale_pbr --headless --deterministic --frames 30 --clouds --dump-frame clouds.png
```

## Validation

- `tests/unit/renderer/test_volumetric_cloud.cpp` covers sorted sphere roots, shell entry/exit from
  ground/inside/miss rays, density bounds and coverage/erosion, normalised HG phase and dual-lobe
  positivity, the distance-based sample count, trace bounds and depth clamping, and the depth-aware
  composite (in front/behind/soft-blend/miss).
- `tests/unit/renderer/test_cloud_noise.cpp` covers deterministic bake and layout sizing, voxel-centre
  reads, Z-frame blending, domain wrap, the parameter pack, the RGBA8 grayscale bake layout, and the
  textured density: **7 executed, 0 failures**.
- `--clouds` is opt-in; the default frame and the existing golden captures do not change. A
  `--clouds` capture is developer evidence, not a committed golden.
- Captures must use `--headless --deterministic` (or `--golden`, which forces the same flags).
  Plain `--headless` keeps TAA/Rivet/auto-exposure on and is not byte-stable: three runs of the
  same plain-headless command produced three different PNG hashes.
- Deterministic evidence on this checkout:
  - default `pbr_headless.png` golden: `PASS, 0 bad pixel(s), max delta 0, MAE 0.000000, SSIM 1.000000`.
  - `--headless --deterministic --clouds --no-cloud-shadows` SHA256
    `A0F087BFE3BE855520B07719E6475ED3D8F72E1F1D66651C40CC3FB519E43800`. The pre-noise tree
    (index snapshot `7cc14c4`, all prior lanes but no noise lane) produced the same hash, so the
    procedural branch did not change.
  - `--headless --deterministic --clouds --no-cloud-shadows --cloud-noise-texture` SHA256
    `E9FE1C81EAF1D344215079A39600FAB152DD41BB91BC2DCDC21AB58F4A908FF5`, stable across reruns.
  - Texture vs procedural, compared in that same deterministic mode: `169252` bad pixels
    (18.365%), max delta 145, MAE 0.015365 linear (2.3068 LSB), SSIM 0.879153, ghost 14.6759%.
    That is the expected visual change from resampling the same field; it is not a regression of
    the default path.
  - Texture noise with shadows enabled exits 0, logs the flipbook and `noise texture flipbook` on
    both traces, and reports no validation errors.

## Limitations

- The default density field is procedural value noise. `--cloud-noise-texture` bakes that same
  lattice into a flipbook, not UE's authored shape/detail/erosion textures, which are material
  assets absent from this reference tree.
- The flipbook is RGBA8 and bilinear with Z lerp, so it cannot match a true 3D texture's trilinear
  filtering; `frame_count == tiles_x * tiles_y` is a hard layout requirement for frame wrap.
- There is one atmospheric light by default; UE's second atmosphere light
  (`AtmosphereLights[1]`) is ported as an opt-in lane (see below). Local light sampling is not
  implemented.
- Cloud shadows are a separate lane (`docs/cloud-shadows.md`): the light-space trace, the receiver
  and UE's spatial/temporal filter chain are implemented there. The SkyAO permutation of that filter
  and UE's per-light `TraceShadowmapMode` selection are not.
- The trace is single-view and jittered per pixel; there is no temporal reprojection or
  blue-noise history. TAA/Rivet still run after the composite and may reject the cloud pixels.
- The composite approximates the cloud/fog ordering as "cloud over fog" like UE's
  `GetCloudLuminanceTransmittanceOverFog`; it does not re-evaluate fog under the cloud.
- Multi-scattering is the Wrenninge octave approximation, not a baked multi-scattering LUT.

## Per-sample atmosphere transmittance (opt-in)

UE's cloud proxy carries `bUsePerSampleAtmosphericLightTransmittance`
(`VolumetricCloudRendering.cpp:493-497`, permutation set at 2447): with it on, the trace reads
`AtmosphereLightIlluminanceOuterSpace` instead of the on-ground post-transmittance value
(VolumetricCloud.usf:620-624) and re-evaluates
`AtmosphereTransmittanceToLight0 = GetAtmosphereTransmittance(...)` at **every** sample through
the analytic planet shadow plus the transmittance LUT (VolumetricCloud.usf:869-873,
SkyAtmosphereCommon.ush:246-267). The term rides `PMC.TransmittanceToLight0[ms]`, which scales
the phase term only - the distant/ambient luminance is not attenuated
(VolumetricCloud.usf:1311-1321).

This project compiles the same shared body into **two** shaders, exactly like UE's permutation:

| Unit | Responsibility |
|---|---|
| `shaders/glsl/include/volumetric_cloud_march.glsl` | The shared march body; every permutation difference is behind `WHALE_CLOUD_PER_SAMPLE_TRANSMITTANCE` |
| `shaders/glsl/volumetric_cloud.comp` | Default permutation - the pre-permutation source text, so the disabled path stays byte-identical |
| `shaders/glsl/volumetric_cloud_per_sample.comp` | Permutation shader (macro defined) |
| `engine/renderer/{include,src}/CloudPerSampleTransmittance.{h,cpp}` | CPU mirror: `GetAtmosphereTransmittance` (planet shadow + transmittance-to-top integration) and the two-switch gate |
| `engine/renderer/src/VolumetricCloud.cpp` | `trace_cloud_ray(..., CloudPerSampleTransmittanceParams)`: outer-space illuminance and the per-sample term on the CPU side |
| `engine/renderer/src/VolumetricCloudPass.cpp` | Two trace pipelines, per-frame permutation state, binding 5 (transmittance LUT) with a white fallback |
| `samples/pbr/PbrClouds.cpp`, `PbrOptions.cpp` | `--cloud-per-sample-transmittance`, frame wiring, the outer-space illuminance from `SunLighting` |

- `SunLighting` now exposes `outer_illuminance` - the same source before the atmosphere
  attenuates it - because UE swaps the illuminance when the permutation is on.
- The pass keeps a 1x1 white transmittance fallback on binding 5, so the default shader never
  samples an unbound descriptor.
- Known divergence: UE's "to ground" reuse
  (`AtmosphereTransmittanceToGround0 = AtmosphereTransmittanceToLight0`,
  VolumetricCloud.usf:975) applies to the ground-bounce term this project does not model.

Validation: `tests/unit/renderer/test_cloud_per_sample_transmittance.cpp` **6 executed, 0
failures** (disabled identity byte-for-byte, planet shadow, zenith column, the two-switch gate,
the outer-space illuminance swap). `--clouds` still hashes
`13D2C19FD37C8E7A8B94741EFC253FE70B2771D5AB77722D39B6524BDFFDF943`; with
`--cloud-per-sample-transmittance` the frame changes to
`356FBA6F2C48336119474AD241483D79051BE07701200F81008741C3611188FE` (exit 0, no Vulkan errors).

## Local light sampling (opt-in)

UE's `CLOUD_SAMPLE_LOCAL_LIGHTS` permutation samples the forward light grid's local (point)
lights inside the march: per trace sample, every light with `VolumetricScatteringIntensity > 0`
adds `VolumetricScatteringIntensity * CombinedAttenuation * IsotropicPhase() *
LocalLightTransmittance[ms]` (VolumetricCloud.usf:1188-1294) - the transmittance being a shadow
march from the sample toward the light through the same density field (1257-1283,
x^2-distributed, `LocalLightsShadowSampleCount`), and samples outside the layer contributing
nothing (1270-1273). The per-octave sum joins `SunSkyLuminance` (1323-1325) which the scattering
coefficient multiplies at 1330 before the Frostbite integral. The phase is the isotropic one -
UE's own `TODO add support for the cloud phase function` at 1292, ported verbatim.

| Unit | Responsibility |
|---|---|
| `engine/renderer/{include,src}/CloudLocalLights.{h,cpp}` | CPU mirror: the scattering-intensity gate, the attenuation, the per-octave shadow march and sum |
| `shaders/glsl/include/volumetric_cloud_march.glsl` | `WHALE_CLOUD_SAMPLE_LOCAL_LIGHTS` sections: the light uniforms, the per-sample accumulation and the source addition |
| `shaders/glsl/volumetric_cloud_second_light.comp` | The combined shader defines all three extra-light macros; the host-written uniform state picks the sub-behaviours (`cloud.atmosphere.x` for per-sample, a zero `light1_color.rgb` for light1, a zero count for local lights) |
| `engine/renderer/src/VolumetricCloud.cpp` | `trace_cloud_ray(..., local_lights, shadow_sample_count)` |
| `engine/renderer/src/VolumetricCloudPass.cpp` | Uniform members (4 lights, count + shadow samples), per-frame dispatch state |
| `samples/pbr/PbrClouds.cpp`, `PbrOptions.cpp` | `GpuLight` -> `CloudLocalLight` conversion (point lights only) and the flags |

Documented divergence: the attenuation is the **project's own point-light formula**
(`shaders/glsl/pbr.frag:338-349`, range-windowed inverse-square
`saturate(1 - (d/range)^4)^2 / d^2`) instead of UE's `GetLocalLightAttenuation` centimetre units
(DeferredLightingCommon.ush:258-298), so the same light shades the clouds and the surfaces
identically. UE's light-grid culling is replaced by a host-side cap of 4 lights
(`--cloud-local-lights-max`).

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-local-lights` | off | The scene's point lights in-scatter inside the deck (implies `--clouds`) |
| `--cloud-local-lights-max N` | `4` | Light cap, clamped to `[1, 4]` (the uniform block carries 4 slots) |
| `--cloud-local-lights-shadow-samples F` | `6` | UE's `LocalLightsShadowSampleCount`, clamped to `[0, 32]` |

Validation: `tests/unit/renderer/test_cloud_local_lights.cpp` **5 executed, 0 failures** (the
scattering-intensity gate, the windowed inverse-square attenuation, the per-octave accumulation
with empty/zero-shadow/intensity-0 identities, the long-column attenuation, and the trace adding
scatter with untouched view transmittance plus the byte-for-byte empty-list identity).
`--clouds` still hashes `13D2C19F...`; `--clouds --cloud-local-lights` changes the frame to
`20E77F654CDB1ECD837158859B5943BFC2061917BFC5B77B777FFDCE567A6F58` while
`--clouds --cloud-per-sample-transmittance` stays `356FBA6F...` - two distinct deterministic
frames, both exit 0 with no Vulkan errors.

## Distant sky light ambient (opt-in)

UE's cloud march adds, at octave zero, `DistantLightLuminance * saturate(SkyLightCloudBottomVisibility
+ altitude)` (VolumetricCloud.usf:891-900, 1321). The luminance comes from the distant sky light
LUT: `RenderDistantSkyLightLutCS` (SkyAtmosphere.usf:1439-1492) integrates single-scattered
luminance over 64 sphere directions from a sample point at
`r.SkyAtmosphere.DistantSkyLightLUT.Altitude` (default 6 km, SkyAtmosphereRendering.cpp:274-277)
with `Ground = false`, the isotropic phase and a fixed 10-sample march, consuming the
**outer-space** illuminance. The gate is `r.VolumetricCloud.EnableDistantSkyLightSampling > 0`
(cvar default 1, VolumetricCloudRendering.cpp:232-233) plus a sky atmosphere in the scene
(VolumetricCloud.usf:699-714).

| Unit | Responsibility |
|---|---|
| `engine/renderer/{include,src}/CloudDistantSkyLight.{h,cpp}` | CPU mirror: the 64-direction sphere integral (`Ground = false`, isotropic phase, 10-sample march) and the bottom-visibility ambient helper |
| `shaders/glsl/include/volumetric_cloud_march.glsl` | `WHALE_CLOUD_DISTANT_SKY_LIGHT`: the `distant_light` uniform member and the ambient override |
| `shaders/glsl/volumetric_cloud_second_light.comp` | The combined shader defines all four extra-light macros; `cloud.distant_light.w` gates this one |
| `engine/renderer/src/VolumetricCloudPass.cpp` | `distant_light` uniform member (464 -> 480 bytes) and the per-frame dispatch state |
| `samples/pbr/PbrClouds.cpp`, `PbrOptions.cpp` | Host integration from the sun's outer-space illuminance and the flags |

The project's scalar ambient (`multi.y * sun_rgb`) remains the default path; `multi.y` keeps its
role as the SkyLight-intensity analogue and `multi.z` as `SkyLightCloudBottomVisibility` in both
paths. `Ground = false` is the documented difference from the multi-scattering LUT bake
(`Ground = true` there), and the ground-bounce reuse at VolumetricCloud.usf:975-977 belongs to
`MATERIAL_VOLUMETRIC_ADVANCED_GROUND_CONTRIBUTION`, which this project does not model.

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-distant-sky-light` | off | The octave-zero ambient becomes the integrated sky luminance (implies `--clouds`) |
| `--cloud-distant-sky-light-altitude F` | `6.0` | UE's LUT sample altitude in kilometres, clamped to `[0, 60]` |

Validation: `tests/unit/renderer/test_cloud_distant_sky_light.cpp` **4 executed, 0 failures**
(the disabled zero, the positive/linear-in-illuminance integral, the `Ground = false` shape, and
the bottom-visibility gradient with saturation). `--clouds` still hashes `13D2C19F...`; with
`--clouds --cloud-distant-sky-light` the frame changes to
`DD6BBAD0D44D10D35F48412D6DDB66B68AB02D685FC5201B715B803AAF6A8FA3` (exit 0, no Vulkan errors).

## Ground contribution (opt-in)

UE's `MATERIAL_VOLUMETRIC_ADVANCED_GROUND_CONTRIBUTION` permutation grows the octave-zero
ambient with sunlight bounced off the planet surface: a 5-sample x^2-distributed shadow march
from the sample toward the ground over `min(5 km, altitude in layer)` (VolumetricCloud.usf:919-948)
attenuates `ScatteredLightLuminance = (AtmT0 * Light0Illuminance + AtmT1 * Light1Illuminance) *
GroundToCloudTransfer` (971-977), where the Lambert BRDF uses `Light0Direction` only
(`saturate(dot(Light0Dir, GroundNormal)) * GroundAlbedo / PI`, GroundNormal being the sample's
radial direction), `GroundToCloudTransfer = GroundBrdfNdotL * 2PI * IsotropicPhase` (972-973),
and `GroundAlbedo` defaults to 0.4 linear (VolumetricCloudComponent.cpp:47).

The permutation is **material-authored** in UE (an output of
`MaterialExpressionVolumetricAdvancedMaterialOutput`) — a stock cloud material leaves it off, so
this port is opt-in too. The atmosphere transmittances reuse the per-sample terms
(`AtmosphereTransmittanceToGround0 = AtmosphereTransmittanceToLight0`, 975-977 — UE's own "big
approximation" comment), and the term joins the octave-zero ambient like the distant sky light.

| Unit | Responsibility |
|---|---|
| `engine/renderer/{include,src}/CloudGroundContribution.{h,cpp}` | CPU mirror: the 5-sample ground shadow march, the Lambert transfer and the attenuated bounce |
| `shaders/glsl/include/volumetric_cloud_march.glsl` | `WHALE_CLOUD_GROUND_CONTRIBUTION`: the `ground_contribution` uniform member (rgb albedo, w enabled) and the ambient addition |
| `shaders/glsl/volumetric_cloud_second_light.comp` | The combined shader defines all five extra-light macros; `cloud.ground_contribution.w` gates this one |
| `engine/renderer/src/VolumetricCloud.cpp` | `trace_cloud_ray(..., ground)`; `engine/renderer/src/VolumetricCloudPass.cpp` | the `ground_contribution` uniform member and per-frame dispatch state |
| `samples/pbr/PbrClouds.cpp`, `PbrOptions.cpp` | `--cloud-ground-contribution` and `--cloud-ground-albedo F` |

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-ground-contribution` | off | The ground bounce joins the octave-zero ambient (implies `--clouds`) |
| `--cloud-ground-albedo F` | `0.4` | UE's `GroundAlbedo`, linear, clamped to `[0, 1]` |

Validation: `tests/unit/renderer/test_cloud_ground_contribution.cpp` **5 executed, 0 failures**
(the disabled zero, linearity in the ground albedo, the NdotL gate for a sub-horizon light, the
zero-altitude early-out, and the trace adding ambient with untouched view transmittance plus the
byte-for-byte null-pointer identity). `--clouds` still hashes `13D2C19F...`; with
`--clouds --cloud-ground-contribution` the frame changes to
`63645AAA46069E3FC49C35757AB445FA1448EAF47F873C2D77EF466435EBA2D6` (exit 0, no Vulkan errors).

## Second atmosphere light (opt-in)

UE's scene carries up to two atmosphere lights (`AtmosphereLights[NUM_ATMOSPHERE_LIGHTS]`); the
second one exists when a `ADirectionalLight` with `bAtmosphereSunLight` and
`AtmosphereSunLightIndex = 1` is registered (ScenePrivate.h:1012-1017,
DirectionalLightComponent.cpp:472). The cloud march only pays for it when its
`CloudScatteredLuminanceScale` has at least one positive channel
(`IsSecondAtmosphereLightEnabledForCloud`, RendererScene.cpp:1470-1488; the property defaults to
white, DirectionalLightComponent.cpp:355).

The port keeps UE's shape: the second light adds
`TransmittanceToLight1 * Light1IlluminanceFinal * PMPC.Phase1[ms]` per octave
(VolumetricCloud.usf:1311-1321), shares the material phase toward light1's direction
(741-752), carries **no cloud shadow** (the shadow march is light0-only, 1006-1022), and its
atmosphere transmittance follows the per-sample permutation (878-885). The illuminance pair is
the on-ground post-transmittance value or the outer-space one, times the scale (626-632).

| Unit | Responsibility |
|---|---|
| `engine/renderer/{include,src}/CloudSecondLight.{h,cpp}` | `AtmosphereLights[1]` scene state, the `IsSecondAtmosphereLightEnabledForCloud` gate, the final illuminance and the per-sample transmittance |
| `shaders/glsl/include/volumetric_cloud_march.glsl` | `WHALE_CLOUD_SAMPLE_SECOND_LIGHT` sections: phase1, per-sample light1 transmittance, the additive term |
| `shaders/glsl/volumetric_cloud_second_light.comp` | The permutation shader; defines both macros because light1 needs the per-sample machinery, and the host-written `cloud.atmosphere.x` flag picks the sub-behaviour |
| `engine/renderer/src/VolumetricCloudPass.cpp` | Third trace pipeline, per-frame second-light state, `light1_direction`/`light1_color` uniform members (only the permutation shader declares them) |
| `samples/pbr/PbrClouds.cpp`, `PbrOptions.cpp` | `--cloud-second-light` and the light's options; the on-ground colour from the atmosphere along light1 |

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-second-light` | off | UE's `AtmosphereLights[1]` exists (implies `--clouds`) |
| `--second-light-elevation F` | `25` | Light elevation, degrees |
| `--second-light-azimuth F` | `210` | Light azimuth, degrees |
| `--second-light-illuminance F` | `0.05` | The light's illuminance (moon-scale by default) |
| `--second-light-scale F` | `1.0` | UE's `CloudScatteredLuminanceScale` (uniform grey; 0 disables the lane) |

Validation: `tests/unit/renderer/test_cloud_second_light.cpp` **6 executed, 0 failures** (the
gate, the illuminance pair, the no-per-sample identity, the planet shadow along light1, the
trace adding energy with untouched view transmittance/front depth, and the absent-light identity
byte-for-byte). `--clouds` still hashes
`13D2C19FD37C8E7A8B94741EFC253FE70B2771D5AB77722D39B6524BDFFDF943`; with
`--clouds --cloud-second-light --second-light-illuminance 0.3` the frame changes to
`CA63B6D8823E8E1F3A14FD08839714DCA266EBCA996B6094238B5A3730C071E8` (exit 0, no Vulkan errors).

## Sources read

Every range below is pinned to the reference tree in this checkout.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:312-320` | `SamplePhaseFunction` blends two Henyey-Greenstein lobes and negates the cosine. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:326-416` | `SetupParticipatingMediaContext` squares the multi-scattering factors per octave. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:502-535` | `tTop2`/`tBottom2` select the shell near/far roots. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:563-613` | Scene depth clamps `TMax` before the march continues behind geometry. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:684-693` | `EvaluatedIStepCount` uses `saturate(span * InvDistanceToSampleCountMax)`. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:772-786` | `BlueNoiseScalar` offsets the first sample. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:888-899` | Distant sky light is scaled by bottom visibility plus normalised altitude. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:929-948` | The sun shadow march is hard-coded to `x^2`. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1171-1182` | `tAPWeightedSum` builds the front-depth average. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1304-1386` | The Frostbite analytic segment integral is the active branch; `1342-1350` is the per-octave loop. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloudCommon.ush:76-117` | `GetCloudLuminanceTransmittanceOverFog` computes `DepthInsideKm`, blends by `SoftBlendingDistanceKm`, and composes `FogOver + FogUnder * FogOver.a`. |
| `resources/UnrealEngine/Engine/Shaders/Private/Common.ush:348-403` | `Tile1Dto2D` and `PseudoVolumeTexture` define the flipbook tile mapping, half-frame offset and current/next frame lerp used by `cloud_noise.glsl`. |
| `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:84-129` | `VolumetricCloudCalcPixelMaterialInputs` / `SampleExtinctionCoefficients` show that UE's shape/detail/erosion come from material inputs; the bake substitutes this project's lattice because those material assets are not in the reference tree. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1657-1667` | `TracingStartMaxDistance`, `TracingStartDistanceFromCamera`, `TracingMaxDistance`, `SampleCountMin/Max`, `ShadowTracingMaxDistance`, `InvDistanceToSampleCountMax` and `StopTracingTransmittanceThreshold` come from the cloud proxy / CVars. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:2202-2209` | The trace rect is divided by `GetVolumetricTracingRTDownsampleFactor`. |
