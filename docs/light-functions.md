---
title: "Light functions"
---
# Light functions

Status: implemented module (authored pattern atlas, per-light projection records, Lux multiplier).
This document is the Room-A behaviour specification. It records what the reference does in
`resources/`, then states the engine's own contract. Engine source is clean-room: it uses the
behaviour described here and public real-time rendering knowledge, never reference identifiers or
code.

## 1. Scope

A light function is a grayscale pattern projected from a local light onto the receiver and
multiplied into the light's contribution before shading. The module covers:

- a 4x4 cell atlas of 128x128 RGBA8 texels with a replicated two-texel border per cell;
- caller-id deduplication and insertion-order slot allocation, capacity 16;
- an 80-byte per-light record indexed by the canonical Lux light-buffer position;
- deterministic world-to-light bases with the light travel axis as local `+Z`;
- spot perspective UVs and point spherical UVs, wrapped with `fract()`;
- `sqrt` encode / square decode so a linear filter matches the reference's gamma atlas;
- `saturate((fade_distance - view_distance) / (fade_distance * 0.2))` distance fade;
- a 1-based atlas slot carried by `lux::Light` and consumed by `lux_lighting.comp`.

It does not implement material graphs, rect/directional projection, pattern yaw, or CPU profile
evaluation in the Lux estimator. Those limits are stated in section 5.

## 2. Reference behaviour (verbatim)

### 2.1 Atlas slot allocation

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.cpp:426-447`:

> `auto AddAtlasSlot = [&](FLightFunctionSlotKey Key, const FMaterialRenderProxy* LightFunctionMaterial)`
>
> `const uint32 NewSlotIndex = EffectiveLightFunctionSlotArray.Num();`
>
> `Key.EffectiveLightFunctionSlotIndex = NewSlotIndex;`
>
> `LightFunctionsSet.Add(Key);`
>
> `EffectiveLightFunctionSlot& NewAtlasSlot = EffectiveLightFunctionSlotArray.Emplace_GetRef();`
>
> `NewAtlasSlot.Min = FIntPoint(NextAtlasSlotX * AtlasSlotResolution, NextAtlasSlotY * AtlasSlotResolution);`
>
> `NewAtlasSlot.Max = NewAtlasSlot.Min + FIntPoint(AtlasSlotResolution, AtlasSlotResolution);`
>
> `NewAtlasSlot.MinU = (float(NewAtlasSlot.Min.X) + 0.5f) / AtlasResolution;`
>
> `NewAtlasSlot.MinV = (float(NewAtlasSlot.Min.Y) + 0.5f) / AtlasResolution;`

Slots are appended in allocation order, tiled left-to-right then top-to-bottom. The minimum UV
adds a half-texel offset so the first linear sample lands on the first texel centre.

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.cpp:610-613`:

> `const uint32 AtlasSlotResolution = AtlasSetup.SlotResolution;`
>
> `const float AtlasEdgeSize = AtlasSetup.EdgeSize;`
>
> `float AtlasResolution = AtlasSlotResolution * AtlasEdgeSize;`
>
> `LightFunctionAtlasGlobalParameters->Slot_UVSize = (AtlasSlotResolution - 1.0f) / AtlasResolution; // -1.0 because we remove a bit more than half a texel at the border.`

The slot UV size spans one texel less than the cell, which keeps a bilinear tap inside the cell.

### 2.2 Deduplication and the reserved slot

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.cpp:512-522`:

> `if (ExistingKey == nullptr && (uint32(LightFunctionsSet.Num()) < AtlasMaxLightFunctionCount))`
>
> `Proxy->SetLightFunctionAtlasIndices(AddLightSlot(LightSceneInfo, AddAtlasSlot(NewKey, LightFunctionMaterial)));`
>
> `else if (ExistingKey != nullptr)`
>
> `// The key already exist, make the light point to the existing light function slot`
>
> `Proxy->SetLightFunctionAtlasIndices(AddLightSlot(LightSceneInfo, ExistingKey->EffectiveLightFunctionSlotIndex));`

The dedup key is the material and its parameters. Reusing a key reuses its texture slot but still
allocates a per-light record, because each light has its own transform and fade.

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.cpp:462-465`:

> `// Add the default invalid light slot at the beginning. This is done so that we always allocate buffer with at least one element.`
>
> `AddLightSlot(nullptr, 0);`

Record 0 is the invalid slot. A light with atlas index 0 samples no function.

### 2.3 Record layout

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.h:121-125`:

> `struct FAtlasLightInfoData`
>
> `{`
>
> `FVector4f Parameters;`
>
> `FMatrix44f Transform;`
>
> `};`

`resources/UnrealEngine/Engine/Shaders/Private/LightFunctionAtlas/LightFunctionAtlasCommon.usf:46-61`:

> `const uint BaseBufferIndex = LightFunctionAtlasLightIndex * 5; // See FAtlasLightInfoData`
>
> `const float4 LightFunctionLightDataParameters = LightFunctionAtlas.LightInfoDataBuffer[BaseBufferIndex + 0];`
>
> `Out.TranslatedWorldToLight = float4x4(`
>
> `LightFunctionAtlas.LightInfoDataBuffer[BaseBufferIndex + 1],`
>
> `LightFunctionAtlas.LightInfoDataBuffer[BaseBufferIndex + 2],`
>
> `LightFunctionAtlas.LightInfoDataBuffer[BaseBufferIndex + 3],`
>
> `LightFunctionAtlas.LightInfoDataBuffer[BaseBufferIndex + 4]);`

A record is five float4s: one parameters vector followed by four matrix rows. The parameters carry
light type, disabled brightness, fade distance, tan(outer angle), and the packed minimum UV.

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/LightFunctionAtlas.cpp:667-678`:

> `float TanOuterAngle = LightType == LightType_Spot ? FMath::Tan(LightSceneInfo->Proxy->GetOuterConeAngle()) : -1.0f;`
>
> `LightInfoDataBufferPtr[OutputBufferLightIndex].Parameters = FVector4f(Proxy->GetLightFunctionFadeDistance(), FMath::AsFloat(PackedLightInfoDataParams), FMath::AsFloat(PackedAtlasSlotMinUV), TanOuterAngle);`

Spot lights store the tangent of the outer cone; every other type stores -1.

### 2.4 Projection and UVs

`resources/UnrealEngine/Engine/Shaders/Private/LightFunctionAtlas/LightFunctionAtlasCommon.usf:96-144`:

> `if (LightFunctionAtlasLightIndex == 0)`
>
> `// No valid light function assigned to the light.`
>
> `return 1.0f;`
>
> `float4 HomogeneousShadowPosition = mul(float4(TranslatedWorldPosition, 1), Slot.TranslatedWorldToLight);`
>
> `float3 LightVector = HomogeneousShadowPosition.zyx / HomogeneousShadowPosition.w;`
>
> `case LIGHT_TYPE_SPOT:`
>
> `LightFunctionUV = LightVector.xy / (LightVector.z * Slot.TanOuterAngle) * .5f + .5f;`
>
> `case LIGHT_TYPE_POINT:`
>
> `float3 UnitLightVector = normalize(LightVector);`
>
> `LightFunctionUV = float2((atan2(UnitLightVector.y, UnitLightVector.x) + PI) / (2 * PI), acos(UnitLightVector.z) / PI);`
>
> `LightFunctionUV = frac(LightFunctionUV);`

The matrix is `TranslatedWorldToLight`; the shader swizzles `zyx`, so local `z` is the travel axis
in the reference's coordinate convention. Spot UVs divide by `local.z * tan(outer)`, point UVs use
spherical coordinates, and both wrap with `frac()`. A zero atlas index returns one.

### 2.5 Sampling, gamma and fade

`resources/UnrealEngine/Engine/Shaders/Private/LightFunctionAtlas/LightFunctionAtlasCommon.usf:69-86`:

> `float2 AtlasUV = Slot.MinUV + saturate(LightFunctionUV) * LightFunctionAtlas.Slot_UVSize.xx;`
>
> `return LightFunctionColor * LightFunctionColor; // Simple Gamma decompression`
>
> `float ViewDistance = GetDistanceToCameraFromViewVector(PrimaryView.TranslatedWorldCameraOrigin - TranslatedWorldPosition);`
>
> `float DistanceFadeAlpha = saturate((Slot.FadeDistance - ViewDistance) / (Slot.FadeDistance * .2f));`
>
> `LightFunctionColor = lerp(Slot.DisabledBrightness, LightFunctionColor, DistanceFadeAlpha);`

The atlas stores gamma-compressed values, so the shader squares the filtered sample. Fade blends
from `DisabledBrightness` at the fade distance to the sampled value near the camera.

### 2.6 Integration point

`resources/UnrealEngine/Engine/Shaders/Private/DeferredLightingCommon.ush:541-543`:

> `#if USE_LIGHT_FUNCTION_ATLAS`
>
> `MaskedLightColor *= GetLocalLightFunctionCommon(TranslatedWorldPosition, LightData.LightFunctionAtlasLightIndex);`
>
> `#endif`

The multiplier is applied to the masked light colour after the light's shadow/attenuation mask is
known and before accumulation. It scales diffuse and specular together.

## 3. Engine contract

### 3.1 Atlas

`engine/renderer/include/whale/renderer/LightFunction.h` defines `light_function::AtlasImage` as a
512x512 RGBA8 image: 4x4 cells of 128x128. Cell texels 2..125 carry the authored image; texels
0..1 and 126..127 replicate the nearest authored edge. RGB store `round(sqrt(value) * 255)`, alpha
is 255, and unused cells stay zero. `Atlas::add(function_id, image)`:

- returns 0 for id 0, an invalid image, or a full atlas;
- returns the existing slot for a repeated id;
- otherwise bakes into the next cell and returns its 1-based slot.

The CPU sampler filters the encoded atlas linearly and squares the result, matching the GPU's
linear filter followed by gamma decode.

### 3.2 Record

`light_function::Record` is exactly 80 bytes:

```
offset  0: params.x = fade distance
offset  4: params.y = disabled brightness
offset  8: params.z = 1-based atlas slot
offset 12: params.w = tan(outer cone) for spot, -1 otherwise
offset 16: world_to_light, column-major Mat4 (64 bytes)
```

The record is indexed by the light's position in the canonical Lux light buffer, not by a new
`ClusterLight` field. The sample builds the record buffer in `lux::canonical_light_order()` order,
so the buffer index and the shader's `light_index` agree.

`make_record()` builds a right-handed basis:

- local `+Z` = normalized travel axis;
- tangent = normalize(cross(reference, axis)), reference = world `+Y`, or world `+X` when
  `abs(axis.y) >= 0.999`;
- bitangent = cross(axis, tangent);
- translation = `-dot(basis, light_position)` per row.

There is no authored pattern yaw in v1. A spot's travel axis is its cone axis; a point light's
default is world down.

### 3.3 Projection

`project_uv()` transforms the world receiver and returns:

- spot: `u = local.x / (local.z * tan_outer) * 0.5 + 0.5`, same for `v`;
- point: `u = (atan2(local.y, local.x) + PI) / (2 PI)`, `v = acos(local.z / |local|) / PI`;
- both wrapped with `frac()` into `[0, 1)`.

The function returns false for a degenerate axis, a zero local vector, or a spot receiver on the
light plane. `evaluate()` maps that to black, matching a light function with no projection.

### 3.4 Fade

`fade_alpha()` returns `saturate((fade_distance - distance(world, camera)) / (fade_distance * 0.2))`.
A non-positive fade distance disables fading and returns 1. `evaluate()` returns
`disabled_brightness + (sampled - disabled_brightness) * alpha`, so a fully faded light still gets
its disabled brightness.

### 3.5 Shader and Lux wiring

`shaders/glsl/include/light_function.glsl` mirrors the contract:

- set 0 binding 6 = `std430` record buffer;
- set 0 binding 7 = combined atlas sampler;
- slot 0 returns 1; slots above 16 return 0; invalid/degenerate projections return 0;
- the record decodes to the same 80-byte layout and builds the same basis.

`lux_lighting.comp` adds the multiplier in `light_illuminance()` after range, cone and IES terms,
so both the exact path and the importance weight see the same value. `lux::LuxResources` gains
`light_function_records` (one buffer per frame slot) and `light_function_atlas`. A missing buffer
binds a zeroed 1024-record fallback; a missing atlas binds 1x1 white. Both fallbacks make the
shader return 1, so the feature-off path is unchanged.

`lux::Light` gains:

```cpp
u32 light_function = 0;      // 1-based atlas slot, 0 disables
f32 light_function_fade = light_function::kDefaultFadeDistance;
f32 light_function_disabled_brightness = 0.0f;
```

`light_key()` mixes these fields because they change the projected result; the record buffer must
follow the same canonical order as the light buffer.

## 4. Verification

- `tests/unit/renderer/test_light_function.cpp` covers the atlas bake (gamma, border replication,
  unused cells), dedup/capacity, record layout and basis, spot/point projection, `frac()` wrapping,
  fade, evaluation, and the canonical-order record build.
- `tests/unit/renderer/test_cluster.cpp` and `test_lux.cpp` pin the slot field round-trip and key
  stability.
- Shader compilation is checked by the build's shader stage; no GPU is required for the CPU tests.

## 5. Deviations and limits (v1)

- **Authored image, not a material graph.** This engine has fixed shader permutations and no
  material graph. The atlas accepts an authored grayscale image; the runtime contract (slot,
  transform, UV, fade, multiplier) is unchanged.
- **Capacity 16, not 256.** The reference default is a 16x16 grid of cells. This engine uses 4x4
  cells to bound memory and descriptor pressure; slot indices above 16 read black.
- **No rect or directional projection.** `project_uv()` supports spot and point only. Rect lights
  would need a cone tangent and an authored rectangle; directional lights would need a separate
  world-space projection. Both are future work.
- **No pattern yaw.** The scene format carries no light-function rotation, so the basis is
  deterministic from the travel axis. An authored yaw would be a fifth record parameter.
- **No CPU profile evaluation in the Lux estimator.** `Light::light_function` is opaque metadata
  to `estimate_stochastic()` and `estimate_analytic()`, the same v1 boundary as IES. The GPU pass
  applies the function.
- **No coloured atlas.** RGB all carry the same value. The reference can store a colour light
  function; this engine's v1 is grayscale.
