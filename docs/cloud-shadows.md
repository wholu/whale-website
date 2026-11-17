---
title: "Volumetric cloud shadows (R12b)"
---
# Volumetric cloud shadows (R12b)

An opt-in Unreal Engine-style volumetric cloud shadow map for the PBR sample: the cloud shell is
re-traced from the sun through a light-space orthographic frame, the trace writes front depth /
mean extinction / maximum optical depth per texel, and the directional light multiplies the
receiver result in, so surfaces below the cloud deck go dark. The lane follows the cloud gate:
`--clouds` enables it by default and `--no-cloud-shadows` overrides it.

The implementation is split across the units below; no unit holds the whole feature:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/CloudShadow.h`, `src/CloudShadow.cpp` | CPU mirror: frame construction, shell early-outs, texel trace, bilinear receiver |
| `shaders/glsl/cloud_shadow_map.comp` | GPU light-space trace (port of UE's `SHADER_SHADOW_PS`) |
| `shaders/glsl/include/cloud_shadow.glsl` | Set-3 bindings 4/5 and the `sample_cloud_shadow()` receiver |
| `engine/renderer/include/whale/renderer/CloudShadowPass.h`, `src/CloudShadowPass.cpp` | RHI pass: storage map, per-frame 240-byte block, dispatch, resize |
| `engine/renderer/include/whale/renderer/CloudShadowFilter.h`, `src/CloudShadowFilter.cpp` | CPU mirror of the spatial gather and the temporal reproject-and-blend |
| `shaders/glsl/cloud_shadow_filter.comp` | GPU spatial filter (port of UE's `MainShadowFilterCS` non-SkyAO branch) |
| `shaders/glsl/cloud_shadow_temporal.comp` | GPU temporal filter (port of UE's `MainShadowTemporalProcessCS`) |
| `engine/renderer/include/whale/renderer/CloudShadowFilterPass.h`, `src/CloudShadowFilterPass.cpp` | RHI pass: halving targets, per-slot history, dispatch and copy |
| `engine/renderer/include/whale/renderer/CloudShadowFallback.h`, `src/CloudShadowFallback.cpp` | Disabled-path resources: 1x1 white map, zeroed block, linear clamp sampler |
| `engine/renderer/include/whale/renderer/CloudNoiseVolume.h`, `src/CloudNoiseVolume.cpp`, `shaders/glsl/include/cloud_noise.glsl` | Shared baked flipbook (opt-in) sampled by both the view and shadow traces |
| `samples/pbr/PbrCloudShadows.h`, `PbrCloudShadows.cpp` | Sample option mapping, per-frame params, set-3 binding writes |

## Model

| Step | Implementation | UE reference |
|---|---|---|
| Frame anchor | Look-at point is the planet surface under the camera, snapped to the snap grid | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1725-1729`, `1733-1736` |
| Frame extents | `light_distance = 2 * extent`, `far = 2 * light_distance`; ortho half-extent = `extent` | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1737-1744` |
| Light travel direction | `-sun.direction` (light travels from the sun toward the surface); up is world up unless `abs(dot(light, up)) > 0.99`, then the perpendicular fallback (`+Z` in this Y-up project) | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1702-1712` |
| Shimmer control | World origin snapped to the shadow-map pixel grid in clip space, applied on the left of the view-projection | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1745-1771` |
| Sample count | `base = clamp(16 * scale, 4, max)`, plus `(horizon_multiplier - 1) * base * saturate(0.2 / sun_altitude)` | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1780-1786` (cvar default `2.0`) |
| Shell early-outs | Three outcomes: miss writes the far depth, under-layer writes zeros and skips the march, otherwise march `[t_min, t_max]` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1861-1898` |
| March | Linear through the shell from `t_min`, first sample offset by `0.5 / count`; front depth is the first sample containing medium; `OD` accumulates `density * dt` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1900-1946` |
| Map contents | `rgba16f`: `front_depth_km`, `mean_extinction` (mean over samples with medium), `max_optical_depth`; both extinction values are scaled by the global cloud-shadow strength | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1948-1954` |
| Receiver UV | `uv = 0.5 + 0.5 * ndc.x`, `0.5 - 0.5 * ndc.y`; sample depth is `saturate(ndc.z) * far_depth_km` (this project uses standard Z depth; UE's reversed-Z form is `saturate(1 - z)`) | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloudCommon.ush:26-48` |
| Optical depth | `OD = mean_extinction * max(0, sample_depth - front_depth) * 1000`, clamped to `max_optical_depth` | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloudCommon.ush:54-68` |
| Strength | Applied twice: baked into the stored extinction, then `lerp(1, visibility, strength)` at the receiver | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1950-1951`, `resources/UnrealEngine/Engine/Shaders/Private/DeferredLightPixelShaders.usf:203` |
| Lighting integration | UE folds the result into the light colour *before* lighting evaluation (`LightDataColor *= AttenuationRGB`), so it also applies to materials that cast no shadows; the project mirrors this by multiplying the direct directional-light term | `resources/UnrealEngine/Engine/Shaders/Private/DeferredLightPixelShaders.usf:241-251` |
| Shared field | The trace samples the same `cloud_field.glsl` density as the view trace, so shadows and the visible cloud deck cannot drift apart | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1921-1945` (the shadow pass evaluates the same cloud material inputs) |

### Filter chain

The trace output is filtered before the receiver samples it. Both stages are opt-in and the
temporal stage is a no-op unless the new-frame weight is lowered, exactly like UE.

| Stage | Implementation | UE reference |
|---|---|---|
| Spatial gather | One dispatch per iteration; each gathers a 2x2 quad from `dst * 2` and writes half the input resolution. Front depth becomes `mean - mean(abs(depth - mean))`; extinction and maximum optical depth are averaged | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2067-2086`, dispatch loop at `VolumetricCloudRendering.cpp:2056-2066` |
| Gather resolution | `DownscaledResolution = Extent * 0.5` per iteration, i.e. one map size step smaller each pass | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1922-1928`, `1944` |
| Iteration count | Clamped to `[0, 4]`, sample default 1 | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:1982`, cvar default at `210-213` |
| Temporal reproject | World position from this frame's clip-inverse at the near plane (standard Z: `z = 0`), projected into the previous frame's clip to get history UVs; bilinear history fetch | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2184-2196` |
| Temporal blend | `history + weight * (current - history)`, with the front depth kept from the current frame; out-of-extent reprojections keep the current trace | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:2205-2218` |
| Temporal weight | 1.0 is the disabled default (UE calls the feature experimental) | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VolumetricCloudRendering.cpp:215-218` |
| History lifecycle | Per-frame-slot history, advanced after the dispatch by a texture copy so no descriptor is ever rewritten while a submission may still read it | `VolumetricCloudRendering.cpp:2053` (`ExtractCurrentRT`) and the per-light `TemporalRenderTargetState` |

The filter owns all of its layout transitions. Its per-slot temporal output/history and the
spatial halving targets are pass-owned intermediates, not frame-graph imports, so the frame graph
never inserts barriers for them. `CloudShadowFilterPass::record()` transitions them explicitly:
history to `ShaderRead`, output to `General`, output to `TransferSrc` and history to `TransferDst`
around the copy, then both back to `ShaderRead`; each spatial iteration transitions the previous
target to `ShaderRead` and the current target to `General`. Before this was explicit, lowering the
temporal weight asserted at `engine/rhi/src/VulkanCommandList.cpp:236`
(`copy source requires TransferSrc layout`).

UE's shadow pass runs at half resolution when temporal filtering is on (so the temporal output is a
full-resolution upsample). This project keeps the trace at full resolution and lets the temporal
pass run 1:1; the reprojection math, the depth freeze and the blend weight are unchanged.

The density field is shared with the view trace on purpose. UE reaches the same property by having
the shadow pass call the cloud material graph; the include in this project makes that structural
guarantee explicit. When `--cloud-noise-texture` is on, both traces also bind the same baked
`CloudNoiseVolume` (view set 0 binding 4, shadow set 0 binding 2). With the flag off each trace
binds its own 1x1 white fallback, so mode 0 is a descriptor-level no-op and needs no permutation.

### Units

- World positions, distances and densities are **metres**; density is extinction per metre.
- Planet radius, layer altitudes, frame extents and the depths stored in the map are
  **kilometres**, matching UE's `BottomRadiusKm` / `TopRadiusKm` / `FarDepthKm` contract.
- `Mat4` is column-major right-handed with `[0, 1]` depth (`look_at_rh` / `ortho_rh_zo` /
  `inverse`), so the receiver uses `saturate(ndc.z)` where UE uses `saturate(1 - ndc.z)`.

## Defaults

| Setting | UE default | Sample default |
|---|---|---|
| Map extent (half-extent per side) | 150 km on `UDirectionalLightComponent` | 32 km, so the 512 map keeps texel density over the near ground |
| Strength | 1 | 1 |
| Depth bias | 0 km | 0 km |
| Resolution | `min(int(512 * CloudShadowMapResolutionScale), 2048)` | 512, flag-exposed |
| Base samples | `16 * scale`, horizon multiplier default 2.0, capped at 128 | same |
| Snap | 20 km grid + pixel-grid snap on | same |

UE only renders the map for its primary directional light through `TraceShadowmapMode`
(`resources/UnrealEngine/Engine/Shaders/Private/VolumetricCloud.usf:1811-1816`); this project has
one atmospheric light, so that index selection is not part of the lane.

## Set-3 contract

Set 3 is reserved for shadows, so the receiver was extended rather than a new set being added:

| Binding | CSM permutation | UMBRA permutation | Type |
|---|---|---|---|
| 0 | `ShadowUniforms` | `UmbraUniforms` | uniform block |
| 1 | cascade depth array (compare sampler) | `UmbraPageTable` | sampler / uniform block |
| 2 | cascade depth array (raw sampler) | UMBRA atlas (compare sampler) | combined image sampler |
| 3 | unused | UMBRA atlas (raw sampler) | combined image sampler |
| 4 | cloud shadow map | cloud shadow map | combined image sampler |
| 5 | `CloudShadowUniforms` (240 bytes) | `CloudShadowUniforms` (240 bytes) | uniform block |

Every set-3 layout creator declares 4/5 (`samples/pbr/PbrDescriptorLayouts.cpp`,
`engine/renderer/src/DeferredLighting.cpp`, `engine/renderer/ember/Ember.cpp`,
`engine/game/src/GameRendererResources.cpp`, `engine/editor/src/ViewportRenderer.cpp`) and every
writer binds them. The 384-byte `ShadowUniforms` block is untouched. The trace pass has its own
set 0 layout: binding 0 is the 240-byte `CloudShadowUniforms` block (two appended `vec4`s for the
noise mode/params), binding 1 is the storage map, binding 2 is the shared flipbook.

## Disabled path

`sample_cloud_shadow()` returns 1 before touching the matrix or the texture when `params.y`
(strength) is zero, and the host binds `CloudShadowFallback`: a 1x1 white `Rgba8Unorm` map, an
all-zero 240-byte block and a linear clamp sampler. There is no shader permutation and no
per-frame branching beyond the early-out, so the disabled path is a descriptor-level no-op.
Evidence: the default golden capture is byte-identical, and `--clouds --no-cloud-shadows` still
hashes exactly like the pre-lane `--clouds` frame.

## Options

| Flag | Default | Meaning |
|---|---|---|
| `--cloud-shadows` / `--no-cloud-shadows` | on with `--clouds` | Enables or disables the trace; the default follows the cloud gate |
| `--cloud-shadow-strength F` | `1.0` | Visibility lerp; `0` is the disabled path |
| `--cloud-shadow-extent-km F` | `32.0` | Half-extent per side of the light-space frame |
| `--cloud-shadow-resolution N` | `512` | Map edge, clamped to `[16, 2048]` on the host |
| `--cloud-shadow-depth-bias-km F` | `0.0` | Added to the stored front depth |
| `--cloud-shadow-spatial N` | `1` | Number of 2x2 gather iterations, clamped to `[0, 4]` (UE's `SpatialFiltering`) |
| `--cloud-shadow-temporal-weight F` | `1.0` | New-frame blend weight (UE's `TemporalFiltering.NewFrameWeight`); `1.0` disables the blend |

The shadow trace follows `--cloud-noise-texture` from the cloud lane: when the flag is on it samples
the same baked flipbook as the view trace, otherwise it uses the procedural fBm.

## Validation

All hashes below were captured with `--headless --deterministic --frames 30`; plain `--headless`
keeps TAA/Rivet/auto-exposure on and is not byte-stable.

- `tests/unit/renderer/test_cloud_shadow.cpp` covers the frame anchor and snapping, the horizon
  sample growth, the three shell early-outs, texel front depth/extinction, the miss sentinel, the
  UE optical-depth formula and bilinear receiver continuity: **7 executed, 0 failures**.
- `tests/unit/renderer/test_cloud_shadow_filter.cpp` covers the 2x2 gather (the depth shrink
  formula, the extinction/optical-depth averages), the chain's equivalence to repeated gathering,
  the zero-iteration pass-through, and the temporal blend (depth freeze, the half-way blend, the
  weight-1 identity, and a moving frame's reprojection): **5 executed, 0 failures**. The combined
  `--filter cloud_shadow` run is **12 executed, 0 failures**.
- Default `pbr_headless.png` golden: `PASS, 0 bad pixel(s), max delta 0, SSIM 1.000000`.
- `--clouds --no-cloud-shadows` SHA256
  `A0F087BFE3BE855520B07719E6475ED3D8F72E1F1D66651C40CC3FB519E43800`. A pre-noise tree (index
  snapshot `7cc14c4`, all prior lanes but no noise lane) produced the same hash, so the procedural
  path is unchanged.
- `--clouds` (default one gather) SHA256
  `13D2C19FD37C8E7A8B94741EFC253FE70B2771D5AB77722D39B6524BDFFDF943`; the same hash came from the
  pre-noise tree, so the shadow path did not regress.
- Toggling only the shadow feature changes the frame (same deterministic flags, `--clouds` on vs
  `--no-cloud-shadows`): `704218 / 921600` pixels (76.4125%), max delta 205, MAE 0.136848 linear
  (52.117 LSB), SSIM 0.666173, ghost 9.2437% - the receiver is wired into every shadow permutation.
  The large ratio is expected: the default cloud deck is overcast at the trace's own density, so
  most of the ground sits inside the cloud shadow.
- Filter stages are separately visible in the frame graph and produce distinct deterministic
  frames: `--cloud-shadow-spatial 0`
  `44A859F51B6DF1B8BA08698C0FC57711EDE18256275379C4DE9684BFB9778119`, the default one gather
  `13D2C19F...`, `--cloud-shadow-spatial 2`
  `2B84688BD013DDE7547B60802C90C39ABBEE8BA2A3FC1EDD2048EFFC5C737D31` (logs a `128^2` map), and
  `--cloud-shadow-temporal-weight 0.5`
  `ABE3F3D8E055F4884FF98D94A33F68B7B1A45D10BD2E65C267B8D2367FD3F5DB` (stable across reruns,
  exits 0 with no assertion or validation error after the explicit layout transitions).
- Comparing spatial 0 against the default one gather in deterministic mode: `PASS`, 0 bad pixels,
  max delta 2, MAE 0.000032 linear (0.0236 LSB), SSIM 0.999877, ghost 6.8103%, i.e. the gather
  removes traced-sample noise without moving the shadow's silhouette.
- Editor/game renderers bind the fallback only, so they need no cloud lane.

## Deferred work

- The `PERMUTATION_SKYAO` branch of the same UE filter (`VolumetricCloud.usf:2018-2065`, driven by
  `r.VolumetricCloud.SkyAO.Filtering`) is now ported as its own opt-in lane; see
  `docs/cloud-sky-ao.md`. It reuses the trace shader's `TraceShadowmapMode == 0` branch with a
  ground-anchored frame instead of extending this set-3 shadow receiver.
- UE selects a shadow map per directional light through `TraceShadowmapMode`
  (`VolumetricCloud.usf:1811-1816`) and stores one history per light; this project has a single
  atmospheric light, so the index selection and the per-light state arrays are not part of the lane.
- UE traces at half resolution when temporal filtering is on and lets the temporal pass upsample;
  this project traces at full resolution instead (documented above). The blend, the depth freeze and
  the reprojection are the same.
- Ember particle sprites use set 3 through the sample's frame sets, so they receive the same
  receiver once the caller binds it, but the lit-particle permutations were not re-validated in this
  lane.
