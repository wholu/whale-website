---
title: "IES photometric profiles"
---
# IES photometric profiles

Status: implemented module (LM-63 parser, normalized CPU atlas, Lux light-profile sampling).
This document is the Room-A behaviour specification. It records what the reference does in
`resources/`, then states the engine's own contract. Engine source is clean-room: it uses the
behaviour described here and public IES LM-63 knowledge, never reference identifiers or code.

## 1. Scope

An IES profile describes how a luminaire emits light as a function of two angles. The runtime
multiplies a local light's illuminance by the normalized profile value in the direction of the
receiver. The module covers:

- parsing IES LM-63 files from the 1986, 1991, 1995 and 2002 revisions with `TILT=NONE`;
- angle-order validation, candela-multiplier application and the brightness fallback;
- Type A direction remapping and the horizontal symmetry rules;
- baking normalized profiles into a 4x4, 128-pixel-cell, 512x512 RGBA16F atlas;
- a deterministic direction-to-UV mapping shared by the CPU tests and `lux_lighting.comp`;
- a 1-based profile slot carried in `cluster::ClusterLight::spot.w` and `lux::Light`.

It does not implement `TILT=INCLUDE`, external tilt files, Type B-specific angle axes, or authored
profile yaw. Those limits are stated in section 5.

## 2. Reference behaviour (verbatim)

### 2.1 Version detection

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:146-173`:

> `EIESVersion Version = EIESV_1986;`
>
> `GetLineContent(BufferPos, Line1, false);`
>
> `if(FCStringAnsi::Stricmp(Line1, "IESNA:LM-63-1995") == 0)`
>
> `else if(FCStringAnsi::Stricmp(Line1, "IESNA91") == 0)`
>
> `else if(FCStringAnsi::Stricmp(Line1, "IESNA:LM-63-2002") == 0)`
>
> `else`
>
> `// Return buffer to start of file since line read was not the version`
>
> `BufferPos = Buffer;`

The 1986 revision is the default and has no mandatory version line. Version detection is
case-insensitive; a file whose first line is not a known version is parsed from the first byte.

### 2.2 `TILT` handling

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:175-194`:

> `if(FCStringAnsi::Strcmp(Line, "TILT=NONE") == 0)`
>
> `else if(FCStringAnsi::Strncmp(Line, "TILT=", 5) == 0)`
>
> `// "TILT=NONE", "TILT=INCLUDE", and "TILT={filename}"`
>
> `// not supported yet, seems rare`
>
> `return;`

Only `TILT=NONE` is accepted. Every other `TILT=` value is rejected.

### 2.3 Header parameters

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:196-255`:

> `PARSE_INT(LightCreationCount);`
>
> `if(LightCreationCount < 1)`
>
> `PARSE_FLOAT(LumensPerLamp);`
>
> `PARSE_FLOAT(CandelaMult);`
>
> `if(CandelaMult < 0)`
>
> `PARSE_INT(VAnglesNum);`
>
> `PARSE_INT(HAnglesNum);`
>
> `PARSE_INT(PhotometricTypeTemp);`
>
> `// 1:feet, 2:meter`
>
> `PARSE_INT(UnitType);`
>
> `PARSE_FLOAT(Width);`
>
> `PARSE_FLOAT(Length);`
>
> `PARSE_FLOAT(Height);`
>
> `PARSE_FLOAT(BallastFactor);`
>
> `PARSE_FLOAT(FutureUse);`
>
> `PARSE_FLOAT(InputWatts);`

The 13 header values are: lamp count, lumens per lamp, candela multiplier, vertical-angle count,
horizontal-angle count, photometric type, unit type, width, length, height, ballast factor,
future-use value and input watts. Photometric types are 1 = Type C, 2 = Type B, 3 = Type A.

### 2.4 Angle order and candela layout

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:257-306`:

> `if(Value < MinSoFar)`
>
> `// binary search later relies on that`
>
> `Error = TEXT("V Values are not in increasing order");`
>
> `if(Value < MinSoFar)`
>
> `// binary search later relies on that`
>
> `Error = TEXT("H Values are not in increasing order");`
>
> `CandelaValues.Empty(HAnglesNum * VAnglesNum);`
>
> `for(uint32 y = 0; y < (uint32)HAnglesNum; ++y)`
>
> `for(uint32 x = 0; x < (uint32)VAnglesNum; ++x)`
>
> `PARSE_FLOAT(Value);`
>
> `CandelaValues.Add(Value * CandelaMult);`

Angles must be non-decreasing. Candela values are stored horizontal-major with the vertical angle
varying fastest, i.e. `candela[horizontal * vertical_count + vertical]`.

### 2.5 Trailing content and brightness

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:308-342`:

> `// some files are terminated with "END"`
>
> `if(FCStringAnsi::Strcmp(Line, "END") == 0)`
>
> `Error = TEXT("Unexpected content after END.");`
>
> `Brightness = ComputeMax(); // Use max candela as the brightness`
>
> `if(Brightness <= 0)`
>
> `// use some reasonable value`
>
> `Brightness = 1000;`

`END` is optional. Any other token after the candela block is an error. Brightness is the maximum
candela value; it falls back to 1000 when the profile is empty or black.

### 2.6 Atlas bake

`resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:379-412`:

> `float InvWidth = 1.0f / Width;`
>
> `float InvHeight = 1.0f / Height;`
>
> `float MaxValue = ComputeMax();`
>
> `float InvMaxValue= 1.0f / MaxValue;`
>
> `float HFraction = y * InvHeight;`
>
> `float VFraction = x * InvWidth;`
>
> `float FloatValue = InvMaxValue * Interpolate2D(HFraction * 360.0f, VFraction * 180.0f);`

The reference bake is 256x256. Texture x is the vertical angle in `[0, 180]`; texture y is the
horizontal angle in `[0, 360]`. Every channel receives the same normalized value.

`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/IESTextureManager.h:12-29`:

> `// Add an IES light texture to the atlas`
>
> `RENDERER_API uint32 AddTexture(UTextureLightProfile* IESTexture);`
>
> `// Remove an IES texture from the atlas`
>
> `RENDERER_API void RemoveTexture(uint32 InSlotId);`
>
> `// Return the atlas texture coordinate for a particular slot`
>
> `RENDERER_API float GetAtlasSlot(uint32 InSlotId);`

The reference keys profile data by a per-light atlas slot, not by a texture object in the shader.

### 2.7 Direction to UV

`resources/UnrealEngine/Engine/Shaders/Private/IESLightProfilesCommon.ush:28-63`:

> `float3 LightBitangent = normalize( cross( LightTangent, LightDirection ) );`
>
> `float4x4 LightTransform = float4x4( float4(LightDirection.xyz, 0), float4(LightBitangent.xyz, 0), float4(LightTangent.xyz, 0), float4(0, 0, 0, 1) );`
>
> `float4x4 InvLightTransform = transpose(LightTransform);`
>
> `float3 ToLight = normalize(LightPosition - WorldPosition);`
>
> `float3 LocalToLight = mul(float4(ToLight.xyz, 0), InvLightTransform).xyz;`
>
> `float DotProd = dot(ToLight, LightDirection);`
>
> `float Angle = asin(DotProd);`
>
> `float NormAngle = Angle / PI + 0.5f;`
>
> `float TangentAngle = atan2( -LocalToLight.z, -LocalToLight.y ); // -Y represents 0/360 horizontal angle and we're rotating counter-clockwise`
>
> `float NormTangentAngle = TangentAngle / (PI * 2.f) + 0.5f;`
>
> `Out = View.IESAtlasTexture.SampleLevel(IESAtlasSampler, float3(NormAngle, NormTangentAngle, InIESAtlasIndex), 0);`

Call sites pass `-LightData.Direction`, so the third argument is the light's travel direction and
`DotProd = dot(ToLight, travel_axis)`. Directly below a downlight this is -1, which maps to the
texture's vertical-angle-zero row. The horizontal coordinate is derived from the tangent basis:
`v = atan2(-dot(ToLight, tangent), -dot(ToLight, bitangent)) / (2*PI) + 0.5`.

## 3. Engine contract

### 3.1 Parser

`whale::renderer::ies::parse_ies(std::string_view)` returns a `Profile` or a `ParseError`.

- Version strings `IESNA:LM-63-1995`, `IESNA91`, `IESNA:LM-63-2002` and
  `IESNA:LM-63-1986` are recognised case-insensitively. Anything else is 1986 and is scanned for
  the header from the first byte.
- The header is line-based; the first `TILT=NONE` line ends it. `TILT=` with any other value is
  `UnsupportedTilt`; reaching the end without `TILT=NONE` is `MissingHeader`.
- After the header, all values are whitespace-delimited tokens. A leading BOM is removed.
- Lamp count must be at least one, the candela multiplier must be non-negative, and both angle
  counts must be positive. Counts are capped at 100000 angles per axis and 4,194,304 candela
  values. Exceeding a cap is `TooLarge`.
- Angles must be finite and non-decreasing. Equal adjacent angles are allowed, matching the
  reference.
- Candela values are multiplied by the candela multiplier and must be finite. The peak is the
  maximum value, or zero when every value is non-positive.
- `END` may terminate the file. Any other trailing token is `TrailingContent`.
- `brightness()` returns the peak candela, or 1000 when the peak is non-positive. The atlas
  normalizer uses the peak directly, so an all-black profile bakes to zero instead of infinity.

`load_ies_file()` reads at most 16 MiB and reports `IoError` when the file cannot be read.

### 3.2 Baking and atlas layout

The runtime atlas is a single 512x512 RGBA16F 2D texture:

| Property | Value |
|---|---|
| Cells | 4 x 4 |
| Cell size | 128 x 128 texels |
| Profile capacity | 16 |
| Inset | 2 texels |
| Profile span | 124 texels (2..125), 123 intervals |

Texture x is the vertical angle fraction `u = vertical_degrees / 180`. Texture y is the horizontal
angle fraction `v = horizontal_degrees / 360`. A cell stores the profile normalized by its peak
candela. The interior texel centres 2..125 hold `u = (x - 2) / 123` and `v = (y - 2) / 123`; the
two-texel border on every side replicates the nearest edge. The shader maps `u`/`v` to the
cell-local pixel centre `2.5 + fraction * 123`, so both endpoints land exactly on profile texels
and linear filtering cannot reach a neighbouring cell.

The RGBA16F texel is `(value, value, value, value)`. The atlas is uploaded through
`rhi::Device::upload_texture`; a 2D atlas is used because the current RHI copy path only uploads
array layer zero.

### 3.3 Direction mapping

The CPU helper `profile_uv(toward_light, travel_axis, u, v)` and the GLSL
`ies_profile_multiplier()` use the same formulas:

```
axis      = normalize(travel_axis)
tangent   = normalize(cross(reference, axis))
bitangent = normalize(cross(tangent, axis))
u         = asin(clamp(dot(normalize(toward_light), axis), -1, 1)) / PI + 0.5
v         = atan2(-dot(toward_light, tangent), -dot(toward_light, bitangent)) / (2*PI) + 0.5
```

`reference` is world +Y when `abs(axis.y) < 0.999`, otherwise world +X. This gives a deterministic
basis for every axis and avoids a degenerate cross product. Both `u` and `v` are clamped to
`[0, 1]` before the atlas lookup.

The basis is not authored. A rotationally asymmetric profile therefore has a fixed world
orientation derived from its axis; v1 does not expose profile yaw. This is recorded in section 5.

### 3.4 Cluster and Lux integration

- `cluster::ClusterLight::spot.w` carries the 1-based atlas slot. `0` means "no profile".
- `cluster::make_point_light()` and `make_spot_light()` take an optional trailing `ies_slot`
  parameter after `shadow_index`.
- `lux::Light::ies_profile` is the same 1-based slot. `light_key()` mixes it, so two otherwise
  identical lights with different profiles cannot tie.
- `lux::LuxResources::ies_atlas` is an optional sampled RGBA16F texture. When it is null,
  `LuxPass` binds a 1x1 white fallback and the shader returns 1 everywhere.
- `LuxPass` binds the atlas at set 0, binding 5 with a linear, clamp-to-edge sampler.
- The multiplier is applied in `light_illuminance()`, i.e. to the light's colour before the BRDF
  and before importance weighting. This mirrors the reference call sites, which multiply
  `LightData.Color` by the profile.

### 3.5 Limits and fallbacks

- No `TILT=INCLUDE`, external tilt file, Type B-specific remap, or Type A horizontal wrap beyond
  the reference's filter clamp.
- Profiles with a non-positive peak produce a zero multiplier, not a white one.
- Slot values outside `1..16` are ignored by the CPU atlas and rejected by the shader: slot `0`
  reads the neutral multiplier `1`, while slots above `16` read `0`. Callers should keep the slot
  in range.
- The atlas texture must be RGBA16F, sampled and transfer-destination capable. The module exposes
  `create_ies_atlas_texture()` and `create_ies_fallback_texture()` so callers do not have to
  restate the descriptor.

## 4. Verification

The unit test file `tests/unit/renderer/test_ies_profile.cpp` covers:

- version detection for all four revisions;
- header parsing, candela-multiplier scaling and horizontal-major indexing;
- `TILT=INCLUDE`, missing `TILT`, unsorted angles, negative multiplier and trailing content;
- optional `END`;
- horizontal symmetry at 180 and 270 degrees;
- Type A remapping;
- the CPU direction mapping and its deterministic tangent basis;
- peak normalization, atlas cell packing, edge replication and half-float round trips;
- 1-based slot packing into `ClusterLight::spot.w` and `lux::Light::ies_profile` key mixing.

The shaders are compiled by the normal sample build; a shader compile failure is a build failure,
not a runtime surprise.

## 5. Deviations

- The reference's atlas is 256x256 per profile and uses a texture array slot. The engine uses one
  512x512 2D atlas with 4x4 cells because the current RHI upload path copies only array layer zero.
  The shader-visible contract is still "1-based slot -> profile", matching the reference's
  per-light atlas index.
- The reference accepts zero angle counts; that would divide by zero in `InterpolatePoint`. The
  engine rejects zero counts. The reference also allows non-finite values through `Atof`; the
  engine rejects them.
- The reference's `ExtractInRGBA16F` divides by `ComputeMax()` even when the maximum is zero. The
  engine writes zero for that case.
- The reference carries an authored `Light.Tangent`. The engine derives a deterministic tangent
  from the light axis because the scene format has no profile yaw yet. Rotationally symmetric
  profiles are unaffected; asymmetric profiles have no user-controlled orientation.
- Type B files take the same sampling path as Type C. The reference does the same; a true Type B
  remap is future work.

## 6. Sources read

Room A read the licensed reference checkout at `C:\Users\Niaow\Downloads\whale\resources`
read-only. No reference identifiers, file formats or comments were copied into engine source.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:146-173` | Version strings and the 1986 fallback when the first line is not a version. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:175-194` | Only `TILT=NONE` is supported. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:196-255` | The 13 header values and their order. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:257-306` | Non-decreasing angle order and horizontal-major candela storage. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:308-342` | Optional `END` and the maximum-candela brightness with 1000 fallback. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:379-412` | Texture x = vertical angle, y = horizontal angle, normalized by the maximum. |
| `resources/UnrealEngine/Engine/Source/Runtime/IESFile/Private/IESLoader.cpp:566-629` | Type A remap and the horizontal symmetry quadrant rules. |
| `resources/UnrealEngine/Engine/Shaders/Private/IESLightProfilesCommon.ush:28-63` | Direction-to-UV formula and tangent/bitangent construction. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/IESTextureManager.h:12-29` | Per-light atlas slot API. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/IESTextureManager.cpp:354-399` | Slot allocation and refcounting are keyed by the source texture. |
| `resources/UnrealEngine/Engine/Shaders/Private/ClusteredDeferredShadingPixelShader.usf:194` | The profile multiplier is applied to `LightData.Color` before shading. |
| `resources/UnrealEngine/Engine/Shaders/Private/DeferredLightPixelShaders.usf:245` | The call passes `-DeferredLightUniforms.Direction`, i.e. the travel axis. |
