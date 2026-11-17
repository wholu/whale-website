---
title: "Lightmaps and stationary lighting"
---
# Lightmaps and stationary lighting

Status: implemented module (CPU bake/encode, GPU sampling/apply, stationary channel packing).
This document is the Room-A behaviour specification. It records what the reference does in
`resources/`, then states the engine's own contract. Engine source is clean-room: it uses the
behaviour described here and public lightmap/irradiance math, never reference identifiers or code.

## 1. Scope

A lightmap is texel-level incident diffuse irradiance baked for static geometry. Static and
stationary lights contribute baked indirect lighting; static lights also bake direct lighting.
Stationary lights keep dynamic direct lighting and shadows at runtime and use the bake only for
indirect transport. Up to four stationary lights can share four precomputed shadow channels.

The module covers:

- deterministic lightmap chart packing with configurable padding;
- stationary-light shadow-channel assignment and overlap reporting;
- high-quality (directional) and low-quality (non-directional) lightmap encode/decode;
- the 15-float4 per-lightmap scene-data block;
- a CPU direct + one-bounce diffuse baker with a caller-supplied ray tracer;
- an optional GPU UV prepass shader and a fullscreen apply pass.

It does not generate lightmap UV charts from arbitrary meshes. Authored/decomposed UVs are an
input contract, matching the reference's `LightmapCoordinateIndex` model where the mesh supplies
the selected UV channel.

## 2. Reference behaviour (verbatim)

### 2.1 High-quality decode

`resources/UnrealEngine/Engine/Shaders/Private/LightmapCommon.ush`:

> `void GetLightMapColorHQ( VTPageTableResult LightmapVTPageTableResult, LightmapUVType LightmapUV0, LightmapUVType LightmapUV1, uint LightmapDataIndex, half3 WorldNormal, float2 SvPositionXY, bool bEvaluateBackface, out half3 OutDiffuseLighting, out half3 OutSubsurfaceLighting )`

> `half LogL = Lightmap0.w;`
>
> `// Add residual`
>
> `LogL += Lightmap1.w * (1.0 / 255) - (0.5 / 255);`
>
> `// Range scale LogL`
>
> `LogL = LogL * GetLightmapData(LightmapDataIndex).LightMapScale[0].w + GetLightmapData(LightmapDataIndex).LightMapAdd[0].w;`
>
> `// Range scale UVW`
>
> `half3 UVW = Lightmap0.rgb * Lightmap0.rgb * GetLightmapData(LightmapDataIndex).LightMapScale[0].rgb + GetLightmapData(LightmapDataIndex).LightMapAdd[0].rgb;`
>
> `// LogL -> L`
>
> `const half LogBlackPoint = 0.01858136;`
>
> `half L = exp2( LogL ) - LogBlackPoint;`

> `half Directionality = max( 0.0, dot( SH, float4(WorldNormal.yzx, 1) ) );`

> `half Luma = L * Directionality;`
>
> `half3 Color = Luma * UVW;`

### 2.2 Low-quality decode

`resources/UnrealEngine/Engine/Shaders/Private/LightmapCommon.ush`:

> `half3 LogRGB = Lightmap0.rgb * GetLightmapData(LightmapDataIndex).LightMapScale[0].xyz + GetLightmapData(LightmapDataIndex).LightMapAdd[0].xyz;	// 1 vmad`
>
> `half LogL = Luminance( LogRGB );					// 1 dot`
>
> `// LogL -> L`
>
> `const half LogBlackPoint = 0.00390625;	// exp2(-8);`
>
> `half L = exp2( LogL * 16 - 8 ) - LogBlackPoint;		// 1 exp2, 1 smad, 1 ssub`

> `half Directionality = max( 0.0, dot( SH, float4(WorldNormal.yzx, 1) ) );	// 1 dot, 1 smax`

> `half Luma = L * Directionality;`
>
> `half3 Color = LogRGB * (Luma / max(0.00001f, LogL));	// 1 smax, 1 rcp, 1 smul, 1 vmul`

### 2.3 Stored coefficients

`resources/UnrealEngine/Engine/Source/Programs/UnrealLightmass/Public/ImportExport.h`:

> `static const int32 LM_NUM_STORED_LIGHTMAP_COEF = 4;`
>
> `/** The number of high quality coefficients which the lightmap stores for each light sample. */`
>
> `static const int32 LM_NUM_HQ_LIGHTMAP_COEF = 2;`
>
> `/** The index at which low quality coefficients are stored in any array containing all LM_NUM_STORED_LIGHTMAP_COEF coefficients. */`
>
> `static const int32 LM_LQ_LIGHTMAP_COEF_INDEX = 2;`

> `/**`
>
> ` * Coefficients[0] stores the normalized average color,`
>
> ` * Coefficients[1] stores the maximum color component in each lightmap basis direction,`
>
> ` * and Coefficients[2] stores the simple lightmap which is colored incident lighting along the vertex normal.`
>
> ` */`
>
> `float Coefficients[LM_NUM_STORED_LIGHTMAP_COEF][3];`

> `/** Scale applied to the quantized light samples */`
>
> `float Multiply[LM_NUM_STORED_LIGHTMAP_COEF][4];`
>
> `/** Bias applied to the quantized light samples */`
>
> `float Add[LM_NUM_STORED_LIGHTMAP_COEF][4];`

### 2.4 Per-lightmap scene data

`resources/UnrealEngine/Engine/Shaders/Private/LightmapData.ush`:

> `struct FLightmapSceneData`
>
> `{`
>
> `	float4 StaticShadowMapMasks;`
>
> `	float4 InvUniformPenumbraSizes;`
>
> `	float4 LightMapCoordinateScaleBias;`
>
> `	float4 ShadowMapCoordinateScaleBias;`
>
> `	float4 LightMapScale[2];`
>
> `	float4 LightMapAdd[2];`
>
> `	uint4 LightmapVTPackedPageTableUniform[2];`
>
> `	uint4 LightmapVTPackedUniform[5];`
>
> `};`

> `// Stride of a single lightmap data entry in float4's, must match C++`
>
> `#define LIGHTMAP_SCENE_DATA_STRIDE 15`

### 2.5 Composition and indirect scale

`resources/UnrealEngine/Engine/Shaders/Private/BasePassPixelShader.usf`:

> `	// High quality texture lightmaps`
>
> `	#elif HQ_TEXTURE_LIGHTMAP`
>
> `		...`
>
> `		GetLightMapColorHQ(LightmapVTPageTableResult, LightmapUV0, LightmapUV1, LightmapDataIndex, DiffuseDir, MaterialParameters.SvPosition.xy, bEvaluateBackface, OutDiffuseLighting, OutSubsurfaceLighting);`

> `	// Apply indirect lighting scale while we have only accumulated lightmaps`
>
> `	OutDiffuseLighting *= View.PrecomputedIndirectLightingColorScale;`
>
> `	OutSubsurfaceLighting *= View.PrecomputedIndirectLightingColorScale;`

`resources/UnrealEngine/Engine/Shaders/Private/LightmapCommon.ush` (shadow-mask fallback):

> `	#elif HQ_TEXTURE_LIGHTMAP || LQ_TEXTURE_LIGHTMAP`
>
> `		// Mark as shadowed for lightmapped objects with no shadowmap`
>
> `		// This is necessary because objects inside a light's influence that were determined to be completely shadowed won't be rendered with STATICLIGHTING_TEXTUREMASK==1`
>
> `		return 0;`

### 2.6 Stationary shadow channels

`resources/UnrealEngine/Engine/Shaders/Private/DeferredLightingCommon.ush`:

> `half StaticShadowing = lerp(1, dot(PrecomputedShadowFactors, LightData.ShadowMapChannelMask), UsesStaticShadowMap);`

`resources/UnrealEngine/Engine/Shaders/Private/StationaryLightOverlapShaders.usf`:

> `if (bHasValidChannel < 1)`
>
> `{`
>
> `	// Output a huge amount of complexity to make it clear that this light is an error`
>
> `	OutColor.rgb = .4f;`
>
> `}`

`resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Components/LightComponent.h`:

> `/** Transient shadowmap channel used to preview the results of stationary light shadowmap packing. */`
>
> `int32 PreviewShadowMapChannel;`

> `* Iterates over ALL stationary light components in the target world and assigns their preview shadowmap channel, and updates light icons accordingly.`

### 2.7 Bake inputs

`resources/UnrealEngine/Engine/Source/Programs/UnrealLightmass/Public/MeshExport.h`:

> `struct FStaticMeshData`
>
> `{`
>
> `	uint32			LightmapCoordinateIndex;`
>
> `	uint32			NumLODs;`
>
> `};`

`resources/UnrealEngine/Engine/Source/Programs/UnrealLightmass/Public/SceneExport.h`:

> `/** Debugging - Whether to filter a single shadow sample per texel in texture space instead of calculating area shadows. */`
>
> `bool bUseZeroAreaLightmapSpaceFilteredLights;`
>
> `/** Number of shadow rays to trace to each area light for each texel. */`
>
> `int32 NumShadowRays;`

## 3. Engine contract

### 3.1 Texture encoding

- HQ lightmaps use two RGBA8 atlases sampled at the same UV:
  - coefficient 0: `rgb = sqrt((UVW - Add.rgb) / Scale.rgb)`, `a = (LogL - Add.a) / Scale.a`;
  - coefficient 1: `rgba = (SH - Add1) / Scale1`.
- LQ lightmaps use the same two atlases:
  - coefficient 0: `rgb = (LogRGB - Add.rgb) / Scale.rgb`; alpha unused;
  - coefficient 1: range-scaled SH.
- The scale/add pairs fit sampled values into `[0, 1]`. The encoder picks the bounds from the
  baked texels; the decoder rebuilds the reference quantities exactly (within 8-bit quantization).
- `LogL` for HQ is the base-2 logarithm of luminance plus the reference black point
  `0.01858136`. The coefficient-1 alpha residual trick is represented by the same two-atlas
  contract but this engine stores the full 8-bit `LogL` in coefficient 0 alpha and leaves the
  residual at zero. This is a documented precision divergence.
- LQ `LogL` is the reference `[0,1]` log domain: `L = exp2(LogL * 16 - 8) - 1/256`.
- Directionality is `max(0, dot(SH, vec4(normal.yzx, 1)))`. The baker writes
  `SH = vec4(dominant_direction.yzx * 0.4, 0.6)`, giving 1.0 when facing the dominant incoming
  direction and 0.2 when facing away. LQ without a valid SH block uses the reference constant 0.6.

### 3.2 Scene data

`LightmapSceneData` is exactly 240 bytes (15 `float4`), with the field order above. The first four
vectors match the reference; the VT payloads are zero in this engine. A lightmap record index is
stored in the UV target's blue channel as `(index + 1) / 255`, giving at most 255 records while
keeping 0 as the "no lightmap" sentinel. Dividing by 255 (and not 65535) is what makes the value
exactly recoverable from a half-float channel.

### 3.3 UV and atlas contract

- A lightmap atlas is a 2D RGBA8 texture shared by many objects. Charts are packed by a
  deterministic shelf allocator with at least `padding` texels between charts and at the border.
- Each chart exposes `Vec4(offset.x, offset.y, scale.x, scale.y)`, applied in the shader as
  `uv * scale + offset`.
- The caller renders lightmapped opaque geometry into an `RGBA16Float` UV target:
  - `xy` = transformed lightmap UV;
  - `z` = `(data_index + 1) / 255` (0 means "no lightmap"; 255 is the record ceiling);
  - `w` = coverage (1 when the draw has a baked lightmap).
- The prepass pair is `shaders/glsl/lightmap_uv.vert` + `lightmap_uv.frag`. The fragment stage
  consumes the vertex shader's `v_uv` output (location 2). `MaterialUniforms` appends
  `lightmap_uv_transform` and `lightmap_params` (x = data index + 1, y = quality, z = flags,
  w = coverage). The appended fields grow the block to 464 bytes and leave every existing offset
  unchanged. `set_material_lightmap()` is the authoring helper.
- `LightmapUvPass` creates the prepass pipeline from the caller's camera/material set layouts and
  the mesh vertex attributes; the caller owns the render pass and the draws.
- The apply pass adds `albedo * decoded_irradiance / pi` to the lit HDR colour. The lightmap
  payload is incident irradiance (E), so the Lambertian BRDF supplies the `1/pi`; the reference
  payload is already radiance and is multiplied by albedo directly.
- Because UV0 is the only mesh UV channel in this engine today, the prepass uses UV0 as the
  lightmap coordinate. The reference allows an arbitrary `LightmapCoordinateIndex`; adding UV1+
  is an asset-pipeline extension, not a change to this module's runtime contract.

### 3.4 Stationary lighting

- `Mobility::Static`: the bake stores direct + indirect irradiance.
- `Mobility::Stationary`: the bake stores indirect only; direct lighting is evaluated dynamically,
  so movable objects and normal-mapped surfaces keep full-resolution direct light.
- `Mobility::Movable`: the bake stores nothing.
- Stationary-light channel assignment is greedy graph colouring over sphere influence bounds. Four
  channels are available. Two overlapping lights may not share a channel. Unassigned lights are
  reported with `overflow_count`; the overlap report mirrors the reference's "invalid channel"
  diagnostic.
- The runtime shader computes `static_shadow = dot(masks, channel_mask)` for a stationary light
  and may lerp between the static mask and a dynamic shadow term. The module exposes the CPU
  helper and the GLSL helper; wiring the mask into a particular light evaluation remains the
  renderer's integration point.

### 3.5 Baking

`bake_lightmap()` rasterises UV triangles into texel centres, interpolates world position and
normal, then evaluates:

1. direct lighting from static lights (shadow ray from the texel);
2. one-bounce indirect lighting: cosine-weighted hemisphere ray, hit point direct lighting from
   static + stationary lights, multiplied by the hit albedo;
3. a uniform sky irradiance for escaping rays.

Rays are traced through the caller's `LightmapRayTracer`. The baker is deterministic for a fixed
seed and sample count. It is deliberately CPU/offline; no GPU bake is required.

## 4. Layout and budgets

- `LightmapSceneData`: 60 x 4 bytes = 240 bytes.
- Stationary channels: 4; 1 active channel per light.
- Atlas: RGBA8, width/height power-of-two not required but must be non-zero; padding default 2.
- Bake: one texel per centre; `samples` hemisphere samples (default 64); one bounce.
- UV target: full render resolution RGBA16Float. The apply pass runs at render resolution.

## 5. Edge cases

- Degenerate chart (zero width/height) returns no allocation.
- Chart larger than the atlas, or the atlas is full, returns no allocation and leaves the atlas
  unchanged.
- Non-finite UVs or normals are rejected by the UV prepass (coverage 0).
- `data_index >= scene_data_count` makes the apply pass copy the input colour unchanged.
- A missing normal target makes HQ directionality evaluate on `(0, 1, 0)`; a missing depth target
  skips background rejection.
- Stationary channel assignment with more than four mutually overlapping lights reports the
  overflow and leaves those lights unassigned; it never aliases two overlapping lights.
- The apply pass clamps negative decoded luminance to zero before adding.

## 6. Divergences from the reference

- No virtual-texture lightmap pages; the scene-data VT words are zero.
- The coefficient-1 alpha residual is not used; `LogL` occupies the full coefficient-0 alpha.
- The first-order SH is generated from a dominant incoming direction rather than a multi-band
  radiosity solve. The on-disk format is the reference's 4-float directionality payload.
- Stationary direct shadowing is exposed as helpers, not automatically patched into the deferred
  lighting shader.
- The bake is single-bounce CPU with a caller-provided tracer, not a full irradiance-photon
  Lightmass replacement.
- Lightmap UVs come from UV0 (see 3.3).

## 7. API summary

- `whale::renderer::LightmapAtlas`, `LightmapChartSize`, `LightmapAllocation`
  (`engine/renderer/include/whale/renderer/Lightmap.h`).
- `assign_stationary_light_channels()`, `stationary_shadow_mask()`.
- `LightmapSceneData`, `encode_lightmap_hq/lq()`, `decode_lightmap_hq/lq()`.
- `bake_lightmap()` / `LightmapRayTracer` (`engine/renderer/include/whale/renderer/LightmapBake.h`).
- `LightmapApplyPass` and `LightmapUvPass`
  (`engine/renderer/include/whale/renderer/LightmapPass.h`).
- Shaders: `shaders/glsl/lightmap.glsl`, `lightmap_uv.vert`, `lightmap_uv.frag`,
  `lightmap_apply.comp`.
