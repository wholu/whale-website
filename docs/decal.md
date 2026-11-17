---
title: "Deferred decals (R4)"
---
# Deferred decals (R4)

Status: implemented.
Scope: deferred DBuffer decals for the R1 GBuffer path, box and sphere volumes, albedo/normal/
roughness/metallic blending, a grid atlas, CPU culling/sorting, and the editor component.

## 1. Summary

Decals are projected after the GBuffer geometry pass and before `deferred.lighting`. One instanced
draw rasterises the oriented box of every visible decal into a three-target DBuffer; the fragment
shader reconstructs the GBuffer world position from depth, rejects points outside the volume,
samples the atlas, and writes surface attributes. The lighting pass replaces albedo/normal/
roughness/metallic with the DBuffer values before any light term is evaluated, so decals respond to
the sun, both point lights, shadows and IBL exactly like authored material data.

The forward path (the R0 default and `--toon`) is deliberately unchanged: it never allocates a
DBuffer and keeps the existing goldens bit-identical. `--decals` requires `--deferred`; the sample
logs a warning when it is requested on the forward path. This is the documented rebase point for
The feature: R1 merged into `main` while R4 was in flight, so R4 is based on the R1 GBuffer commit
(`30267dd`) rather than The feature-brief base `f682db7`.

## 2. DBuffer layout

| Target | Vulkan format | Usage | Contents |
|---|---|---|---|
| `decal_albedo` | `VK_FORMAT_R8G8B8A8_UNORM` | ColorAttachment, Sampled | RGB decal albedo (linear), A = coverage |
| `decal_normal` | `VK_FORMAT_R8G8B8A8_UNORM` | ColorAttachment, Sampled | RG = octahedral world normal, B = roughness, A = coverage |
| `decal_material` | `VK_FORMAT_R8G8B8A8_UNORM` | ColorAttachment, Sampled | R = metallic, A = coverage |

8 B/px payload; the third target is kept for the R4 contract even though only one channel is used
today. Coverage is alpha-blended on all three attachments (`SRC_ALPHA` / `ONE_MINUS_SRC_ALPHA`)
and accumulates as `src + dst * (1 - src)`; the lighting pass reads coverage from `decal_albedo.a`.
Empty pixels are cleared to zero, so the lighting shader takes a single branch per pixel.

Normal encoding is octahedral because the normal is a unit vector and the DBuffer target is UNORM;
`shaders/glsl/include/octahedral.glsl` is shared by the projection and lighting shaders.

## 3. Volume and projection math

- A decal's local frame is `transform * scale(size)`. The local cube is `[-0.5, 0.5]^3`; local Z is
  the projection axis. A floor decal is rotated -90 degrees about X.
- A **box** volume accepts a local point when all three components are in `[-0.5, 0.5]`. A
  **sphere** volume is the inscribed ellipsoid (`dot(local, local) <= 0.25`), so non-uniform sizes
  produce an ellipsoid.
- Atlas UV is `local.xy + 0.5` remapped by the decal's `atlas_rect`.
- The rasterised box is only a coverage bound: the perspective projection of a convex volume
  contains every visible surface point inside it, and the per-fragment inside test rejects the
  rest.
- The world normal comes from screen-space derivatives of the reconstructed world position, then a
  tangent frame built from the decal UV derivatives applies the atlas normal map.
- Distance fade multiplies coverage over the last `fade_distance` metres before `max_distance`.

CPU collection (`collect_decals`) rejects invisible/zero-size decals, frustum misses and
distance misses, sorts by `sort_order` ascending then distance descending, and truncates to
`kMaxDecals = 64`.

## 4. Pass order (`--deferred --decals`)

`gbuffer` -> `decal.project` -> `deferred.lighting` -> forward overlay -> exposure/TAA/bloom/tonemap.

`decal.project` samples `gbuffer_depth` (the graph inserts the `DepthAttachment -> ShaderRead`
transition) and writes the three DBuffer targets. `deferred.lighting` declares the DBuffer as
reads, which keeps the projection pass alive and inserts `ColorAttachment -> ShaderRead`.

## 5. Atlas

`DecalAtlasLayout::grid(cell_count, cell_size, inset_pixels)` packs cells left-to-right,
top-to-bottom. `rect(index)` returns `(offset.xy, scale.zw)` with a one-texel inset so bilinear taps
cannot bleed into a neighbour. `pack_decal_atlas` resamples arbitrary RGBA8 cells into the grid and
replicates edge texels into the border. `height_to_normal` converts a tileable height field into a
tangent-space normal map; `pack_decal_normal_atlas` does that per cell and packs the result.

The sample generates a 2x2, 128x128-cell atlas procedurally (paint splat, concentric rings, warning
stripes, branching crack) and a matching normal atlas.

## 6. Editor component

`whale::DecalComponent` (in `whale/scene/Components.h`) is graphics-independent and serialized as
`DecalComponent` v1 in the scene JSON. Fields: size, volume kind (0 box / 1 sphere), tint + opacity,
atlas offset/scale, roughness, metallic, normal strength, max distance, fade distance, sort order
and visibility. The editor registry exposes it as the "Decal" component with inspector properties,
and the generic add/remove/undo path works without special cases.

The renderer conversion lives at the extraction boundary (sample now; the editor viewport uses the
forward path, so it does not yet display decals — see gaps).

## 7. Sample

```sh
./build/windows-x64/bin/whale_pbr --courtyard --deferred --decals --headless --frames 30 \
    --dump-frame docs/screenshots/decal-courtyard.png
```

`--courtyard` loads `assets/demo/courtyard.gltf` with PBR materials (the toon scene reuses the same
geometry when `--toon` is passed). Four decals are placed on the flagstones: three box volumes with
different atlas cells/tints/sort orders and one sphere volume. Toon rendering is untouched by the
feature.

## 8. Limits and gaps

- Decals are deferred-only. The forward/toon path has no GBuffer depth before its base pass, so a
  forward DBuffer would need a depth prepass (R1 owns the prepass/GBuffer shape). This is the main
  R1-rebase caveat.
- No per-pixel DBuffer mask target: every pixel reads the three targets, and an empty DBuffer is a
  branch on `decal_albedo.a`. A mask is an R5 bandwidth option.
- No emissive decal target and no alpha-composite (premultiplied) blend mode; R4's scope was
  albedo/normal/roughness.
- No editor viewport rendering yet; the component and inspector are wired, the viewport uses the
  forward path.
- Occlusion/decal-on-decal masking uses coverage blending only, not a stencil mask.

## 9. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/DecalRenderingCommon.h` | `FDecalBlendDesc` packs independent `bWriteBaseColor`, `bWriteNormal`, `bWriteRoughnessSpecularMetallic` bits; the DBuffer stage is `EDecalRenderStage::BeforeBasePass` and the GBuffer stage is `BeforeLighting`. |
| `resources/UnrealEngine/.../DecalRenderingShared.cpp` | `SortDecalList` sorts by `SortOrder` first, then blend state, then material/component (lines 457-486); the conservative cull radius is the root of the sum of squared scaled axes (lines 523-526). |
| `resources/UnrealEngine/Engine/Shaders/Private/DBufferDecalShared.ush` | DBuffer A defaults to `(0,0,0,1)` and DBuffer B to `128/255` neutral; a per-pixel write mask selects which DBuffer targets are valid. |
| `resources/UnrealEngine/Engine/Shaders/Private/DecalCommon.ush` | DBuffer mode writes all three MRTs; non-DBuffer modes write scene color/GBuffer with opacity as `Out.MRT[0] = float4(Color, Opacity)`. |
| `resources/B3DFramework/Data/Shaders/Includes/DecalBase.bslinc` | Fragment loads the depth buffer, reconstructs world position with `gMatScreenToWorld`, maps `gWorldToDecal`, and computes `decalUV = (decalPos.xyz + 1) * 0.5`; inside/outside geometry selects the raster cull state and depth read. |
| `resources/B3DFramework/Data/Shaders/Includes/DecalBase.bslinc` | `getWorldToTangent` builds the TBN from `ddx/ddy` of world position and decal UV, then transforms the sampled normal with the transpose. |
| `resources/godot/servers/rendering/renderer_rd/shaders/decal_data_inc.glsl` | `DecalData` carries `xform`, `inv_extents`, and separate albedo/normal/orm/emission atlas rects plus `upper_fade`/`lower_fade`. |
| `resources/WickedEngine/WickedEngine/wiRenderer.cpp` | Decals are appended in reverse visible order for correct blending and must not be parallelised (lines 3795-3827, 4549-4564); per-decal data includes an inverse world matrix, texture mul-add, color, normal strength and displacement strength (4580-4590). |
| `engine/renderer/include/whale/renderer/GBuffer.h` | R1 GBuffer targets and the `GBufferMaterialFlag` byte are the attributes the DBuffer replaces. |
| `engine/renderer/src/DeferredLighting.cpp` | Set layout/binding contract for the lighting pass that R4 extends with set 5. |
| `docs/design/renderer2-spec.md` | Decals are deferred DBuffer, 64 decals/frame, atlas-packed, write before lighting and never allocate a PSO per decal. |
