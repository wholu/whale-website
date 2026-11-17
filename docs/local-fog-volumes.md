---
title: "Local fog volumes"
---
# Local fog volumes

Status: implemented module (authored ellipsoids, per-view sort and tiles, froxel injection, CPU
analytic oracle). This document is the Room-A behaviour specification. It records what the
reference does in `resources/`, then states the engine's own contract. Engine source is
clean-room: it uses the behaviour described here and public real-time rendering knowledge, never
reference identifiers or code.

## 1. Scope

A local fog volume is a placed ellipsoid that adds participating media to a region of the world.
The module covers:

- an authorable volume: centre, orthonormal basis, uniform radius, start distance, radial and
  height extinction, height falloff/offset, albedo, emissive, phase `g`, sort priority;
- a 112-byte per-record packing (seven `vec4`) uploaded per frame;
- per-view validation, priority/distance sorting, capacity capping and depth-bound start
  distance;
- CPU tile culling against a five-plane tile frustum, with a count plus index list per tile;
- a CPU analytic integral used as the test oracle and for CPU callers;
- injection into the existing froxel volumetric-fog march: sphere fade, height density,
  combined extinction, density clamp, start-distance ramp, phase and emissive;
- an opt-in sample path (`--local-fog`) that does not change the default image.

It does not implement the isolated full-resolution tiled splat pass, the half-resolution mobile
path, HZB occlusion culling, translucent application, debug visualisation, or sky-light
spherical-harmonic lighting. Those limits are stated in section 5.

## 2. Reference behaviour (verbatim)

### 2.1 Volume model and packed record

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:429-434`:

> `if (LHF->RadialFogExtinction <= 0.0f && LHF->HeightFogExtinction <= 0.0f)`
>
> `{`
>
> `continue; // this volume will never be visible`
>
> `}`

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:438-441`:

> `// Falloff needs to be made safe in order to avoid artifact when the camera is looking toward the horizon at the level of the offset.`
>
> `const float SafeFalloffThreshold = 1.0f;`
>
> `const float FalloffScaleUI = 0.01f;`
>
> `const float SafeFallOff = FMath::Max(LHF->HeightFogFalloff, SafeFalloffThreshold) * FalloffScaleUI;`

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:482-498`:

> `// Translation and scale at fp32 for stability. Further optimization: we could use fp16 if translated/view space position would be sent.`
>
> `LocalFogVolumeGPUInstanceDataIt->Data0[0] = AsUint32(TranslatedWorldPosition.X);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data0[1] = AsUint32(TranslatedWorldPosition.Y);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data0[2] = AsUint32(TranslatedWorldPosition.Z);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data0[3] = AsUint32(LHF->FogUniformScale);`
>
> `// Store X and Y from the rotation matrix and recover Z in the shader.`
>
> `LocalFogVolumeGPUInstanceDataIt->Data1[0] = FVector2DHalf(XVec.X, XVec.Y).AsUInt32();`
>
> `LocalFogVolumeGPUInstanceDataIt->Data2[0] = AsFloat111110(	LHF->RadialFogExtinction,	LHF->HeightFogExtinction,	SafeFallOff);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data2[1] = AsFloat111110(	LHF->FogEmissive.R,			LHF->FogEmissive.G,			LHF->FogEmissive.B);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data2[2] = AsUNorm8888(	LHF->FogAlbedo.R,			LHF->FogAlbedo.G,			LHF->FogAlbedo.B,		LHF->FogPhaseG);`
>
> `LocalFogVolumeGPUInstanceDataIt->Data2[3] = AsUint32(		LHF->HeightFogOffset);`

A record is three `float4` slots. Translation and radius stay `fp32`; the rotation rows are
stored as half pairs with the third row recovered by cross product; extinction, emissive and
albedo/phase use 11/11/10 and 8-bit packing. The shader reconstructs a pre-translated inverse
transform. Engine v1 keeps the same data but stores it as plain `fp32` (section 5).

### 2.2 Per-view sort and capacity

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.h:59-94`:

> `class FLocalFogVolumeSortKey`
>
> `uint64 PackedData;`
>
> `uint64 Index : 16; // Index of the volume`
>
> `uint64 Distance : 32; // then by distance`
>
> `uint64 Priority : 16; // First order by priority`
>
> `FORCEINLINE bool operator<(FLocalFogVolumeSortKey B) const`
>
> `{`
>
> `return PackedData > B.PackedData;`
>
> `}`

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:523-546`:

> `// 1. Sort all the volumes`
>
> `const float DistanceToView = float((FogCenterPos - ViewOrigin).Size());`
>
> `SortingData.LocalFogVolumeSortKeys[i].FogVolume.Distance = BitCast<uint32>(DistanceToView);`
>
> `// For a volume, if the camera is inside, the start closest start distance is FogStartDistance.`
>
> `// Otherwise it is the distance to the edge of the volume.`
>
> `DepthBoundStartDistance = FMath::Min(DepthBoundStartDistance, FMath::Max(FogStartDistance, DistanceToView - FogUniformScale));`
>
> `SortingData.LocalFogVolumeSortKeys.Sort();`
>
> `// We limit the instance count to the maximum of instance we can have per tile`
>
> `const uint32 LocalFogVolumeTileMaxInstanceCount = GetLocalFogVolumeTileMaxInstanceCount();`
>
> `const uint32 DiscardedOffset = (uint32)FMath::Max(0, int32(SortingData.LocalFogVolumeInstanceCountFinal) - int32(LocalFogVolumeTileMaxInstanceCount));`
>
> `SortingData.LocalFogVolumeInstanceCountFinal = FMath::Min(SortingData.LocalFogVolumeInstanceCountFinal, LocalFogVolumeTileMaxInstanceCount);`

Keys sort descending: priority first, then the `fp32` bit pattern of the view distance, then index.
When the volume count exceeds the per-tile maximum, the head of the sorted list is discarded and
the tail is kept.

### 2.3 Tile planes and sphere culling

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeTiledCulling.usf:45-62`:

> `float2 MinTileLerp =  float2(TileCoord)       / float2(LFVTileDataResolution);`
>
> `float2 MaxTileLerp = (float2(TileCoord)+1.0f) / float2(LFVTileDataResolution);`
>
> `TilePlanes[0] = lerp(LeftPlane, RightPlane, MinTileLerp.xxxx);		// Left tile plane`
>
> `TilePlanes[1] = lerp(LeftPlane, RightPlane, MaxTileLerp.xxxx);		// Right tile plane`
>
> `TilePlanes[2] = lerp(-TopPlane, -BottomPlane, MinTileLerp.yyyy);	// Bottom tile plane`
>
> `TilePlanes[3] = lerp(-TopPlane, -BottomPlane, MaxTileLerp.yyyy);	// Top tile plane`
>
> `TilePlanes[4] = NearPlane;											// Near plane`
>
> `// Swap right and top plane to go from lerpable planes to planes we can use for culling`
>
> `TilePlanes[1] *= -1.0f;`
>
> `TilePlanes[3] *= -1.0f;`

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeTiledCulling.usf:89-99`:

> `UNROLL`
>
> `for (uint i = 0; i < 5; ++i)`
>
> `{`
>
> `if (dot(TilePlanes[i].xyz, Sphere.xyz) - TilePlanes[i].w > Sphere.w)`
>
> `{`
>
> `bCompletelyOutside = true;`
>
> `break;`
>
> `}`
>
> `}`

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeTiledCulling.usf:139-146`:

> `if (!bCompletelyOutside)`
>
> `{`
>
> `LocalFogVolumeTileDataTextureUAV[uint3(TileCoord, 1 + LFVCount)] = LFVIndex;`
>
> `LFVCount++;`
>
> `}`
>
> `LocalFogVolumeTileDataTextureUAV[uint3(TileCoord, 0)] = LFVCount;`

The first slice holds the count; later slices hold instance indices. Plane normals point outward,
so a sphere is rejected only when it is strictly beyond a plane by its radius.

### 2.4 Analytic integration

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeCommon.ush:168-293`:

> `FFogData LocalFogVolumeEvaluateAnalyticalIntegral(FLocalFogVolumeGPUInstanceData FogInstance, float3 RayStartU, float3 RayDirU, float RayLengthU)`
>
> `// Radial fog is evaluated according to spatially varying density defined as "Density * (1 - (d*d)/(r*r))" in the unint sphere space, where density is in fact Extinction.`
>
> `float Integral0 = -(c * Length0 + b * Length0Sqr + Length0Sqr * Length0 / 3.0f);`
>
> `float Integral1 = -(c * Length1 + b * Length1Sqr + Length1Sqr * Length1 / 3.0f);`
>
> `RadialOpticalDepth = max(0.0, FogInstance.RadialFogExtinction * (Integral1 - Integral0) * (3.0f / 4.0f));`
>
> `float StartHeight = RayStartU.z - FogInstance.HeightFogOffset; // account for the fog offset.`
>
> `float Factor0 = StartHeight * FogInstance.HeightFogFalloff;`
>
> `float Factor1 = SafeRayDirUZ * RayLengthU * FogInstance.HeightFogFalloff;`
>
> `Factor0 = max(-80.0f, Factor0); // Simply clamp Factor0 to a valid range in order to not have exp explode.`
>
> `HeightOpticalDepth += (FogInstance.HeightFogExtinction / (FogInstance.HeightFogFalloff * SafeRayDirUZ)) * (exp(-Factor0) - exp(-(Factor0 + Factor1)));`
>
> `float TR = exp(-RadialOpticalDepth);`
>
> `float TH = exp(-HeightOpticalDepth);`
>
> `float T = 1 - (1 - TR) * (1 - TH);`
>
> `float OpticalDepth = -log(T);`
>
> `float Transmittance = exp(-OpticalDepth * FogInstance.UniformScale * CENTIMETER_TO_METER);`
>
> `FogData.Coverage = (1.0 - Transmittance);`
>
> `FogData.IntegratedLuminanceFactor = FogData.Coverage;`

Radial density is `extinction * (1 - r^2)` in unit-sphere space. Height density is
`extinction * exp(-falloff * (z - offset))`. The two transmittances combine as
`1 - (1 - Tr)(1 - Th)` so either mode can soften the other's edge. Coverage and the integrated
luminance factor are the same value when extinction equals scattering.

### 2.5 In-scattering

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeCommon.ush:300-327`:

> `float3 LocalFogVolumeEvaluateInScattering(in FLocalFogVolumeGPUInstanceData FogInstance, in FFogData FogData, in float3 RayDirWorld)`
>
> `// Main forward directional light intensity`
>
> `InScattering += LFVDirectionalLightColor * HenyeyGreensteinPhase(-FogInstance.PhaseG, dot(RayDirWorld, LFVDirectionalLightDirection));`
>
> `// Sky light`
>
> `InScattering += (SkyVisibility * View.SkyLightVolumetricScatteringIntensity) * SkyLighting;`
>
> `// Apply the medium uniform single scattering albedo`
>
> `InScattering *= FogInstance.Albedo;`
>
> `// Now account for emissive luminance after albedo and heighfog contribution has been accounted for.`
>
> `InScattering += FogInstance.Emissive;`
>
> `// Then scale the contribution according to the normalised pre intergrated scattering.`
>
> `return InScattering * FogData.IntegratedLuminanceFactor;`

The phase argument is `-PhaseG`, the light direction points toward the light, and the result is
scaled by coverage.

### 2.6 Ray clipping and composition

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeCommon.ush:347-388`:

> `// The "U" prefix is for all computation done in the Unit Sphere space.`
>
> `float2 TsU = RayIntersectSphere(RayPosU, RayDirU, float4(0.0, 0.0, 0.0, 1.0));`
>
> `//Clamp to make sure we only consider intersection in front of the camera`
>
> `const float LFVStartDistance = max(LFVGlobalStartDistance, FogInstance.StartDistance);`
>
> `TsU = max(LFVStartDistance * FogInstance.UniformScaleInv, TsU);`
>
> `// Clamp the traced distance to the depth buffer and compute world length.`
>
> `TsU = min(TsU, LengthDepthBufferU);`
>
> `float RayTracedLengthU = max(0.0, abs(TsU.y - TsU.x));`
>
> `LuminanceColor = LocalFogVolumeEvaluateInScattering(FogInstance, FogData, CamRayTranslatedWorldDir);`
>
> `Transmittance = 1.0 - FogData.Coverage;`

`resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeSplat.usf:118-145`:

> `const float4 IdentityLuminanceTransmittance = float4(0.0, 0.0, 0.0, 1.0);`
>
> `if (all(LFVContribution == IdentityLuminanceTransmittance) && bDoClip)`
>
> `{`
>
> `clip(-1.0f);`
>
> `}`
>
> `OutColor = float4(`
>
> `LFVContribution.rgb * PrimaryView.PreExposure,`
>
> `LFVContribution.a);`

The volume is clipped to the ray segment between the start distance and the scene depth. A
contribution that is exactly `(0, 0, 0, 1)` is discarded.

### 2.7 Froxel injection

`resources/UnrealEngine/Engine/Shaders/Private/VolumetricFog.usf:154-255`:

> `#if USE_LOCAL_FOG_VOLUMES`
>
> `uint2 TilePos = clamp(uint2(SvPosition.xy / float(LFVTilePixelSize)), uint2(0, 0), LFVTileDataResolution - 1);`
>
> `uint LFVCount = LFVTileDataTex[uint3(TilePos, 0)];`
>
> `for (uint LFVIndex = 0; LFVIndex < LFVCount; ++LFVIndex)`
>
> `uint InstanceIndex = LFVTileDataTex[uint3(TilePos, 1 + LFVIndex)];`
>
> `const float LFVStartDistance = max(LFVGlobalStartDistance, FogInstance.StartDistance);`
>
> `if (DistanceToCellBack < LFVStartDistance)`
>
> `continue;`
>
> `SoftDensityScale = (DistanceToCellBack - LFVStartDistance) / max(0.0001, DistanceToCellBack - DistanceToCellFront);`
>
> `float3 UnitSpacePos = mul(TranslatedWorldPosition - FogInstance.TranslatedWorlPos, FogInstance.PreTranslatedInvTransform);`
>
> `float DistToCenter = length(UnitSpacePos - float3(0.0f, 0.0f, 0.0f));`
>
> `float SphereFade = saturate(1.0f - DistToCenter);`
>
> `float LFVExtinctionHeight = SphereFade <= 0.0f ? 0.0f : FogInstance.HeightFogExtinction * exp(-FogInstance.HeightFogFalloff * (UnitSpacePos.z - FogInstance.HeightFogOffset));`
>
> `float LFVExtinctionRadial = SphereFade <= 0.0f ? 0.0f : FogInstance.RadialFogExtinction * pow(SphereFade, 0.82); // 0.82 is a correction factor needed to get a better match. It is unclear why it is needed...`
>
> `float FactorA = exp(-LFVExtinctionHeight);`
>
> `float FactorB = exp(-LFVExtinctionRadial);`
>
> `float LFVExtinction = -log(FactorA - FactorA * FactorB + FactorB);`
>
> `LFVExtinction = max(0.0f, LFVExtinction);`
>
> `LFVExtinction = min(LFVMaxDensityIntoVolumetricFog, LFVExtinction) * SoftDensityScale;`
>
> `float3 LFVScattering = LFVExtinction * FogInstance.Albedo;`
>
> `Scattering += LFVScattering;`
>
> `Extinction += LFVExtinction;`
>
> `AdditionalEmissive += LFVExtinction * FogInstance.Emissive;`

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:45-63`:

> `TEXT("r.LocalFogVolume.MaxDensityIntoVolumetricFog"), 0.01f,`
>
> `TEXT("r.LocalFogVolume.TilePixelSize"), 128,`
>
> `TEXT("r.LocalFogVolume.TileMaxInstanceCount"), 32,`

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp:75-78`:

> `TEXT("r.LocalFogVolume.GlobalStartDistance"), 1000.0f,`
>
> `TEXT("The start distance in centimeter from which local fog volumes starts to appear. Default to 10 meters. ...")`

The froxel path uses the same tile list as the splat path, applies a smooth start-distance ramp
inside the cell that straddles the start, fades the radial mode with `pow(1 - distance, 0.82)`,
combines the two extinctions through transmittances, clamps the result to a maximum density and
adds it to the cell's scattering and extinction. The default clamp is `0.01` per centimetre, or
1 per metre.

One consequence of the combined formula is that a volume with only one authored mode contributes
no extinction in this path: with `HeightFogExtinction = 0`, `FactorA = 1` and
`-log(1 - FactorB + FactorB) = 0`. The reference's voxel injection has the same property, so
volumes authored for the froxel path carry both modes. The engine reproduces this exactly.

### v2 splat oracle (provenance)

No new `resources/` file was read: the analytic integral and in-scattering excerpts in §2.4–2.5
already record the behavior. v2 adds `View::record_source` (packed record → source volume) and
`splat_pixel()`, which composites only the volumes in the pixel's tile via the existing
`evaluate_ray()`. `local_fog_splat_pixel_matches_tile_scoped_ray` checks parity against a direct
tile-scoped ray (15/15 local-fog tests pass, release). A GPU compute shader
`tests/shaders/lfv_splat.comp` evaluates the same analytic integral into an RGBA16F target,
and `gpu_local_fog_splat_matches_cpu_analytic_integral` reads it back on Vulkan. The shader
now consumes the same tile list as `splat_pixel()`, composites all volumes in a tile
far-to-near, and reproduces coverage and HG-phase in-scattering (1/1 GPU test passes on the
development device). `renderer::LocalFogSplatPass` now wraps the shader in a named
`lfv.splat` frame-graph compute pass with an RGBA16F transient target, and
`gpu_local_fog_frame_graph_splat_pass_matches_cpu` executes a real FrameGraph and validates
the target by readback against `splat_pixel()`. The sample now wires the target into
`post.tonemap`: `TonemapPass::set_local_fog_source()` binds it at descriptor binding 4 and
`tonemap.frag` adds its RGB to the linear scene colour before the tone curve. Without a
source, a 1x1 black fallback keeps the original output. `whale_pbr --local-fog` runs with
all 31 passes in phase order and exits cleanly. The sample sets `lfv_splat_active` when the
pass is added and passes no local-fog view to `fog_pass.update()`, so the froxel injection is
suppressed while the splat path is active — no double counting. Pixel-for-pixel calibration
between the two paths is still outstanding.

## 3. Engine contract

### 3.1 Units and transform

World units are metres, right-handed, Y-up, forward `-Z`, column-major matrices. A volume is a
unit sphere in local space transformed by:

- an orthonormal basis `(axis_x, axis_y, axis_z)` with `axis_z` as the height axis;
- a positive uniform radius `scale` in metres;
- a centre in world space.

Local coordinates of a world point `p` are
`u = (dot(p - centre, axis_x), dot(p - centre, axis_y), dot(p - centre, axis_z)) / scale`.
Local height in metres is `dot(p - centre, axis_z)`. The radial fade is
`saturate(1 - length(u))`.

### 3.2 Record

`local_fog::Record` is 112 bytes, seven `vec4` with `std430`-compatible layout:

| offset | field | contents |
| --- | --- | --- |
| 0 | `center_scale` | centre xyz, radius |
| 16 | `axis_x_start` | local X axis xyz, start distance |
| 32 | `axis_y_offset` | local Y axis xyz, height offset |
| 48 | `axis_z_priority` | local Z axis xyz, sort priority as float |
| 64 | `extinction_phase` | radial extinction, height extinction, height falloff, phase `g` |
| 80 | `albedo` | albedo rgb, 0 |
| 96 | `emissive` | emissive rgb, 0 |

A volume with both extinctions `<= 0`, a non-positive/non-finite radius, or non-finite fields is
invalid and is skipped. Non-unit axes are normalized; a degenerate axis pair falls back to the
identity basis.

### 3.3 Per-view build

`build_view(volumes, count, camera, width, height, tile_pixel_size, max_per_tile, out)`

1. Validate and pack each contributing volume.
2. Distance to the view is `length(centre - camera.position)`.
3. Key: priority in bits 48..63, the `fp32` bit pattern of the distance in bits 16..47, and the
   packed index in bits 0..15. Sort descending, matching the reference comparator.
4. If the contributing count exceeds `max_per_tile`, discard the first
   `count - max_per_tile` sorted entries and keep the tail. The record list is compacted in sorted
   order.
5. Tile grid: `ceil(width / tile_pixel_size)` by `ceil(height / tile_pixel_size)`, with
   `tile_pixel_size` clamped to `[8, 512]`. If the grid exceeds `kMaxTiles` (512), use a single
   tile covering the whole view so no volume is dropped.
6. For every tile, test each compacted record's sphere against the tile's left, right, bottom,
   top and near planes. Write the visible count at slot 0 and the record indices after it. Each
   list is bounded by `max_per_tile`.
7. `depth_bound_start` is the minimum over contributing volumes of
   `max(start_distance, distance_to_center - scale)`. A view with no volumes has
   `depth_bound_start = 0`.

`global_start_distance(configured)` is `max(0.1, configured)`. The default is 10 m.
`view_start_distance(view, global_start)` is `max(global_start, view.depth_bound_start)`.

### 3.4 Tile planes

The camera supplies `forward` (unit), and `right`/`up` already scaled by
`tan(fov/2) * aspect` and `tan(fov/2)`. For NDC tile bounds `[x0, x1]` and `[y0, y1]` (with NDC
`y` up), direction vectors are `forward + right * x + up * y`. The five inward planes are:

- left: `normalize(cross(dir(x0, y0), up))`, through the camera;
- right: `normalize(cross(up, dir(x1, y0)))`, through the camera;
- bottom: `normalize(cross(right, dir(x0, y0)))`, through the camera;
- top: `normalize(cross(dir(x0, y1), right))`, through the camera;
- near: normal `forward`, distance `dot(forward, camera.position) + near_plane`.

A sphere is outside when `dot(normal, centre) - plane_distance < -radius` for any plane. This is
the inward-normal form of the reference's outward test, with the same strict radius tolerance.
If the camera basis is degenerate, culling is skipped and every record is visible in every tile.

### 3.5 Analytic oracle

`integrate_volume(volume, origin, direction, max_distance, start_distance)`:

1. Transform the ray to unit-sphere space: `u_origin = (origin - centre)` projected onto the
   axes divided by `scale`; `u_dir` is the normalized axis projection of `direction`.
2. Intersect the unit sphere. Clamp the entry to
   `max(0, start_distance / scale)` and the exit to `min(exit, max_distance / scale)`.
3. Radial optical depth is
   `sigma_r * scale * (3/4) * (I(exit) - I(entry))`, where
   `I(L) = -(c L + b L^2 + L^3/3)`.
4. Height optical depth uses the entry local height
   `h0 = entry_local_z * scale - height_offset`, the world direction's local-Z component `dz`,
   and the world segment length `L_world`:
   `sigma_h * exp(-falloff * h0) * (1 - exp(-falloff * dz * L_world)) / (falloff * dz)`.
   When `|falloff * dz|` is below `1e-6`, use `sigma_h * exp(-falloff * h0) * L_world`.
5. Combine `T = 1 - (1 - exp(-od_r))(1 - exp(-od_h))`. Coverage is `1 - T`.
6. In-scattering is
   `(albedo * (sun_color * hg(-g, dot(direction, to_light)) + ambient) + emissive) * coverage`,
   with the Henyey-Greenstein phase
   `(1 - g^2) / (4*pi * (1 + g^2 - 2*g*cos)^1.5)`.

`evaluate_ray(volumes, count, origin, direction, max_distance, lighting, global_start)` sorts by
the same priority/distance key, composites far-to-near as
`result.rgb = result.rgb * T_i + L_i`, `result.a *= T_i`, and returns the accumulated
in-scattering and transmittance. `start_distance` for each volume is
`max(global_start, volume.start_distance)`.

### 3.6 Froxel integration

The compute pass evaluates local fog inside each marching step before the transmittance update:

1. Map the fog column to a tile and read its count and index list.
2. For each record, skip when the step distance is before
   `max(global_start, record.start_distance)`. Ramp the density over one step to avoid a hard
   start boundary.
3. Evaluate the record's radial and height extinction at the step centre using the contract in
   section 3.5. Radial uses `pow(fade, 0.82)`.
4. Combine the two extinctions through transmittances:
   `sigma = max(0, -log(max(exp(-sigma_h) - exp(-sigma_h - sigma_r) + exp(-sigma_r), 1e-6)))`.
5. Clamp `sigma` to the maximum density (1 per metre by default) and multiply by the start ramp.
6. Add `sigma` to the step extinction. Add
   `sigma * (albedo * (sun * hg(-g, dot(direction, sun_to_light)) + ambient) + emissive)` to the
   step in-scattering. The existing cumulative transmittance/scatter math is unchanged.

The composite shader is not modified beyond sharing the extended uniform block, because local
fog is baked into the froxel atlas. When the volumetric path is unavailable, the analytic
height-fog fallback does not evaluate local volumes.

## 4. Authoring and sample

The sample adds a `--local-fog` switch, off by default. When enabled it places a small set of
ground-mist volumes in the courtyard and logs
`Local fog volumes: N volume(s), XxY tiles, global start D m`. The default image and every golden
capture are unchanged when the switch is off.

## 5. Deviations from the reference

- Records are 112 bytes of plain `fp32` (seven `vec4`) instead of three packed `float4` slots.
  The data is equivalent; the layout is easier to validate and the budget is 16 volumes.
- Culling is CPU-side per frame, not a GPU compute dispatch, and there is no HZB pass. The tile
  plane test and the tile list layout are the same.
- The engine evaluates local fog inside the existing low-resolution froxel march instead of
  voxelising into a full 3D volume. The sphere fade, height/radial combination, clamp and start
  ramp follow the reference's voxel path.
- The isolated full-resolution tiled splat path, half-resolution mobile path, translucent
  application, debug visualisation and volumetric-fog temporal reprojection are not implemented.
- Sky lighting is the engine's scalar ambient term, not a spherical-harmonic sky light. The phase
  and directional-light term are implemented.
- The height falloff is authored per metre in the engine; the reference's `max(falloff, 1) *
  0.01` packing is treated as its unit conversion, not reproduced as a magic scale.
- Capacity is 16 volumes and 8 per tile; the reference defaults to 32 per tile and up to 256.
  Exceeding the engine caps is a documented limit, not a silently different sort.

## 6. Verification

- `test_local_fog_volume` covers record layout/validation, start-distance clamping and view
  bounds, priority/distance sorting and capacity discard, tile plane classification, tile list
  encoding, radial and height integrals against numeric quadrature, combined coverage/phase, ray
  clipping, and far-to-near composition.
- `volumetric_fog.comp` and `fog_composite.frag` must compile with `glslangValidator`.
- `whale_pbr --headless --deferred --lux --local-fog --volumetric-fog --validation` must render and
  exit 0 with no validation errors or leaked Vulkan objects.
- The full `whale_tests` suite must stay green; `--filter local_fog` is the focused gate.

## 7. Sources

| Reference | Path | Lines |
| --- | --- | --- |
| Volume record and per-view sort | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp` | 429-441, 482-546, 602-608 |
| Sort key | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.h` | 59-94 |
| Tile culling pass | `resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeTiledCulling.usf` | 26-154 |
| Analytic integral and in-scattering | `resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeCommon.ush` | 85-435 |
| Tiled splat | `resources/UnrealEngine/Engine/Shaders/Private/LocalFogVolumes/LocalFogVolumeSplat.usf` | 36-150 |
| Froxel injection | `resources/UnrealEngine/Engine/Shaders/Private/VolumetricFog.usf` | 154-255 |
| Defaults | `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LocalFogVolumeRendering.cpp` | 45-113 |
