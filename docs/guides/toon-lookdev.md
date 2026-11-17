---
title: "Toon / Cel Look Development"
---
# Toon / Cel Look Development

Status: design guide, not implemented. Scope: the M14 courtyard slice and its playable character at
1280x720 on Intel UHD.

There is no toon shader, outline pass, face shadow, hair shader, or grade pass at this commit.
`shaders/glsl/pbr.frag` is metallic-roughness PBR with IBL and cascaded shadows. The recommendations
target M24 (base `ba98451`); proposed parameter names are not in `MaterialUniforms` yet. Shaders
live in `shaders/glsl/`.

## 1. Target look

The courtyard should read as a painted anime set, not a physically lit set with a cel character
dropped in. The character carries the shot: two or three value bands per material, a cool shadow
family, a warm key, slightly soft silhouette lines, and controlled bloom.

Keep the linear `Rgba16Float` target, exposure, ACES tonemap, velocity MRT, cascade fit, PCF 3x3
receiver, alpha-masked casters, material permutations, per-draw UBO, and FrameGraph. Use IBL as a
light source, not as a full roughness-driven specular response on skin and cloth. Replace GGX
diffuse/specular with a ramp on N·L, the physical terminator with a threshold plus softness,
physical shadow attenuation with a tinted readable shadow, and multi-bounce IBL specular with one
environment band.

Keep the environment on stylized PBR initially. Pushing stone and metal through a toon ramp loses
the material read that makes the courtyard legible. A per-material flag keeps characters, hair,
eyes, and selected props toon while the set stays PBR.

## 2. Shading model

**Diffuse bands.** `NoL = dot(N, L)`, scale by `ramp_contrast`, look up a 1D ramp. 3-band default:
shadow 0.45, mid 0.72, lit 1.0, thresholds 0.18 and 0.58, softness 0.04. Two bands is the safer
first target; four can band at 720p. Unreal evaluates a ramp over `NoL` in `[-1, 1]`, one row per
atlas entry (`resources/UnrealEngine/Engine/Shaders/Private/ToonProfileCommon.ush`).

**Ramp texture.** 256x4 R8/RGBA8, point-sampled, no mips, one row per ramp type. Author bands as
steps in linear space; extra rows are shadow and specular variants.

**Shadow tint.** Multiply the shadow band by `(0.64, 0.68, 0.88)` linear; add `shadow_color * 0.05`
to lift the darkest value. This gives the blue-violet gacha shadow and keeps the silhouette
readable on warm stone.

**Terminator.** `smoothstep(t - s, t + s, NoL)`, `s = 0.04`. WickedEngine uses
`smoothstep(0.005, 0.05, NoL)` for diffuse and subsurface
(`resources/WickedEngine/WickedEngine/shaders/brdf.hlsli`); above 0.10 it stops reading as cel.

**Specular.** Matte cloth/skin: none or a wide low lobe. Metal: `smoothstep(0.96, 0.98, N·H)`.
Hair/eyes: two shifted lobes. WickedEngine uses `smoothstep(0.98, 0.99, NdotH)` and
`smoothstep(0.1, 0.5, F)` (`brdf.hlsli`, `surfaceHF.hlsli`).

**Rim.** `pow(1 - saturate(N·V), 4.0)`, thresholded and tinted by the key. Godot uses
`pow(1 - NdotV, (1 - roughness) * 16)`
(`resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl`), so
roughness 0.75 maps to power 4; expose 2-8. Off on the shadow side unless backlit.

**Hair.** Kajiya-Kay tangent lobe, not GGX: shift +0.06 at power 48, second lobe +0.25 at power 12
with 0.4 intensity. The vertex format has a tangent but no strand direction or hair mask; use a
hair path or packed ORM/emissive mask.

**Skin.** Wrap diffuse `saturate((dot(N, L) + 0.4) / 1.4)`, then ramp. Add
`skin_tint * 0.15 * smoothstep(0.25, 0, NoL)` at the terminator. Godot's `SSS_skin` uses a
transmittance profile and `transmittance_boost - NdotL`; right shape, heavier than needed.

**Eyes.** Bypass the ramp: unlit/emissive (`MATERIAL_FLAG_NO_SHADOW` plus emissive) with a painted
iris and a catchlight at 0.08-0.15 of iris radius.

## 3. Outlines

**Inverted hull.** Duplicate the mesh, cull front faces, expand along a smoothed normal, draw in
the opaque pass. Width in screen pixels with distance compensation:

```glsl
float scale = clamp(ref_distance / max(view_depth, 0.01), 0.5, 2.0);
vec3 n_view = normalize(mat3(camera.view) * world_normal);
vec2 offset = n_view.xy * (2.0 * width_px / viewport_height) * scale;
clip.xy += offset * clip.w;
```

Use `width_px = 1.5` at 720p (range 1.0-3.0) and `ref_distance = 10 m`. The 0.5 floor keeps a
distant character from losing the line; the 2.0 ceiling stops close-ups growing a thick halo.
Expand in view space or oblique surfaces skew.

**Depth/normal edge.** Fullscreen Sobel after opaque gives uniform width without duplicate
geometry, but needs a normal buffer the graph does not produce. WickedEngine reconstructs normals
from depth, noisy on thin geometry.

Masking is mandatory: no line on eyes and mouth, a strong silhouette, light cloth folds.
`MeshVertex` has no color attribute (`engine/renderer/include/whale/renderer/Mesh.h`) and glTF colors
are not imported; pack a UV mask first. A color attribute is a later change.

Cost: the hull roughly doubles character draw cost. At ~38k triangles it is affordable for
characters and hero props only. Draw with depth test/write, front-face culling, and a small
bias. Skinned hulls need smoothed normals or split normals open holes at wrists and neck. Keep
outlines opaque; translucent lines reintroduce sorting.

MVP path: inverted hull for characters and hair; defer the screen-space edge until a normal buffer
and a stable TAA story exist.

## 4. Facial shading

Standard shadow maps break anime faces for three reasons:

1. A 2048 cascade covering up to 120 m is about 5.9 cm per texel in the far cascade, still coarse
   against a 2 cm nose, so nose and brow self-shadow.
2. PCF 3x3 plus normal bias blurs the terminator into the soft blob cel shading avoids.
3. The boundary follows geometry, not the artist's intended cheek line.

Fix it with a face term, not a better cascade. A face SDF stores, per texel in face UV space, the
light yaw at which that texel enters shadow. Compare the key's yaw in face-local space against it
with 0.03 softness; the boundary follows the cheek and jaw regardless of topology. 256x256 R8 is
enough; pack left, right, and a brow mask into RGB.

Flatten normals: `N_face = normalize(mix(N_geo, face_forward, 0.75))`. Keep eyebrows and eyes out of
the face shadow, and give eyes a catchlight plus a mask that keeps the sclera off the skin ramp.
Gaps: no second UV set, face mask texture, SDF authoring tool, or per-material shadow override.
Packing into ORM/emissive collides; treat as a follow-up.

## 5. Lighting

Use a three-light rig, not a physical sun.

- **Key**: directional, warm, 15-30° above and 30-45° to the side. The sample uses
  `(2.6, 2.5, 2.3)` linear with direction `(0.72, 0.45, 0.28)` (`samples/pbr/main.cpp`). For toon,
  lower it and let the ramp control the value range.
- **Fill**: cool, 0.2-0.4 of key, opposite side, no shadow. Only one directional light exists in
  `Lights`; other slots are point/spot, so a second directional fill is a gap.
- **Rim**: shader rim, not a light; backlight via a wide shadowless spot.

Shadow color comes from the ramp tint; keep ambient low and let IBL supply fill. For toon
materials, sample irradiance and multiply by one ambient band (0.35-0.5), not the full BRDF.
`evaluate_ibl()` in `pbr.frag` returns diffuse plus prefiltered specular; a toon branch must skip
the prefilter.

Exposure: the editor viewport uses fixed `log2(1.15)` exposure and no bloom
(`engine/editor/src/ViewportRenderer.cpp`); `whale_pbr` uses manual EV100 0 with 1.2 compensation.
Lock look-dev to manual exposure. `AutoExposure` defaults are key 0.18, speed up 3.0, speed down
1.0 (`engine/renderer/include/whale/renderer/AutoExposure.h`); if enabled, widen adaptation or bands
breathe on camera moves.

Bloom defaults are threshold 1.0, knee 0.5, 6 levels
(`engine/renderer/include/whale/renderer/Bloom.h`). For gacha, threshold 0.85-1.1 and strength
0.15-0.35, added once in tonemap. DoF and color grading do not exist as passes. A portrait wants
shallow DoF behind the character (f/2.8-4 at 3-6 m) and a gentle lift/gamma/gain or 3D LUT. Add DoF
after TAA and before bloom, grade after tonemap. Never blur the frame; outlines and catchlights die.

## 6. Material parameter reference

Proposed names and defaults. None are in `MaterialUniforms` today; the UBO is 272 bytes
(`engine/renderer/include/whale/renderer/Material.h`), so toon parameters need a second UBO or a
packed ramp-parameter texture.

| Parameter | Default | Range | Purpose |
|---|---:|---:|---|
| `uToonRampThreshold0/1` | 0.58 / 0.18 | 0.45-0.70 / 0.05-0.35 | Lit/mid and mid/shadow |
| `uToonBandSoftness` | 0.04 | 0.01-0.10 | Terminator width |
| `uToonShadowTint` | (0.64, 0.68, 0.88) | 0.4-1.0/ch | Linear shadow multiplier |
| `uToonSpecSize/Softness` | 0.97 / 0.01 | 0.90-0.995 / 0.002-0.04 | N·H highlight |
| `uToonRimPower/Threshold` | 4.0 / 0.65 | 2-8 / 0.50-0.80 | Fresnel rim |
| `uToonHairShift` | 0.06 | -0.15-0.15 | Primary tangent shift |
| `uToonHairSpecPower` | 48 | 16-96 | Primary hair lobe |
| `uToonSkinWrap` | 0.4 | 0.2-0.7 | Skin diffuse wrap |
| `uToonSkinTint` | (1.0, 0.45, 0.40) | 0-1/ch | Terminator warmth |
| `uOutlineWidthPx` | 1.5 | 1.0-3.0 | At 720p reference |
| `uOutlineRefDistance` | 10.0 m | 4-20 | Distance anchor |
| `uOutlineColor` | (0.06, 0.05, 0.07) | 0-1/ch | Linear line color |
| `uToonFaceSdfSoftness` | 0.03 | 0.01-0.08 | Face yaw compare |
| `uToonFaceNormalFlatten` | 0.75 | 0.50-0.90 | Geometric-to-flat blend |

Unreal exposes ramp-offset texture size over 1-100 with a 1.0 minimum
(`resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/ToonProfile.h`); keep the
equivalent a material scalar, not a recompile.

## 7. Pipeline

**Flags.** Bits 0-5 are used in `Material.h` and `material.glsl`. Propose
`MaterialFlagToon = 1u << 6`, runtime in the UBO for debugging plus a compile-time permutation.

**Permutations.** `shader_permutation()` maps masks into three bits.
`ShaderLibrary::read_modules()` hardcodes `std::vector<Module> fragments(8)`, while
`permutation_count()` returns 16. A toon bit (`1u << 4`) requires the loop, CMake shader list, and
key to change to 16. Until then, use a separate fragment entry point or a runtime uniform branch.
A branch is acceptable on UHD for one family but costs on shared PBR draws.

**Pass order.** Extend the `whale_pbr` graph:

1. `shadow.cascade0..3`.
2. `pbr.sky`.
3. `pbr.opaque` (PBR and toon; inverted hulls here, front-face culled).
4. Optional `toon.edge` before TAA.
5. `taa.resolve`.
6. `bloom.setup` / `down` / `up`.
7. `post.tonemap`.

The editor viewport runs only `editor.sky`, `editor.opaque`, and `editor.tonemap`, with no shadows,
TAA, or bloom (`engine/editor/src/ViewportRenderer.cpp`). Editor look-dev will not match
`whale_game`; add the passes or use `whale_pbr` as the look-dev target.

**MSAA.** The RHI hardcodes `VK_SAMPLE_COUNT_1_BIT` (`engine/rhi/src/VulkanDevice.cpp`), so there is
no MSAA. Outlines alias at 720p; rely on TAA and keep width at or below 2 px.

**TAA.** `TaaPass` uses Catmull-Rom history, a 3x3 neighbourhood clip, and sharpen 0.10
(`engine/renderer/include/whale/renderer/Taa.h`). Flat bands survive; thin outlines ghost if their
velocity is wrong. The hull must write the same velocity as the body, and camera cuts or material
changes must call `request_reset()`.

## 8. Validation

Golden images: fixed-camera 1280x720 shots of the courtyard character at 3, 6, and 12 m; one
backlit shot; one face close-up at 0.5 m; one outline-heavy profile. Store as a future
`docs/screenshots/toon-*` set and diff with the M25 harness; no runner yet.

Parameter sweeps: 3x3 band softness (0.01, 0.04, 0.10) by shadow tint (neutral, cool, warm);
outline widths 1, 1.5, 2, 3 px at 3, 10, 25 m; rim power 2, 4, 8. Reject any sweep where the
shadow band loses the eye or mouth.

Acceptance: two or three distinct face values, no gradient banding; shadow follows the cheek, not
the nose; outline continuous at wrist, neck, and hair tips; catchlight visible at 3 m and 12 m; hair
highlight shifts with camera; shadow side cool, not black; no ghost during a 90° turn; validation
0 errors and 0 warnings.

budget of <=1.5 ms GPU: character shading <=0.3 ms, hull outlines <=0.5 ms, optional post edge
<=0.7 ms. These are targets, not measurements; record actual pass timings before claiming them.

## 9. Migration and M24 scope

Migrate behind a flag:

1. Add the toon flag and a fragment branch reusing the existing outputs, velocity, shadow sampling,
   and material UBO.
2. Add a ramp texture and shadow tint to the toon block; keep PBR unchanged when off.
3. Add inverted-hull outlines as a separate pipeline variant for character submeshes.
4. Add face SDF and hair after the base look is accepted.

M24 is expected to deliver the toon flag, ramp lookup with shadow tint, specular and rim terms, and
at least one outline path. It is not expected to deliver face SDF authoring, hair strands, DoF,
grading, MSAA, or editor-viewport parity.

Known gaps: no toon shader, ramp texture, or toon parameters; no outline pass or vertex color; no
normal buffer for post edges; no face SDF, second UV, or per-material shadow override; no second
directional light, DoF, grading, or MSAA; editor viewport lacks shadows, TAA, and bloom;
`ShaderLibrary` has 8 real fragment permutations, not the 16 reported.

## 10. Sources read

| File | Concrete technique or number taken |
|---|---|
| `resources/B3DFramework/Data/Shaders/Default.bsl` | Default surface: albedo 0.05, roughness 1.0, metalness 0.0. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli` | Cartoon diffuse `smoothstep(0.005, 0.05, NoL)`; specular `smoothstep(0.98, 0.99, NdotH)`. |
| `resources/WickedEngine/WickedEngine/shaders/surfaceHF.hlsli` | Cartoon Fresnel `smoothstep(0.1, 0.5, F)`. |
| `resources/WickedEngine/WickedEngine/shaders/lightingHF.hlsli` | Cartoon defines `DISABLE_SOFT_SHADOWMAP`; hard shadows are intentional. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/tonemap.glsl` | ACES exposure bias 1.8; BCS and 7 glow levels. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl` | Rim `pow(1-NdotV, (1-roughness)*16)`; `SSS_skin` transmittance. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Renderer/MaterialTypes.h` | GPU flags pack a 3-bit shading-model field at bits 3-5. |
| `resources/UnrealEngine/Engine/Shaders/Shared/ToonProfileDefinitions.h` | Ramp rows: diffuse 0, specular 1, shadow 2, env diffuse 3, env specular 4. |
| `resources/UnrealEngine/Engine/Shaders/Private/ToonProfileCommon.ush` | Ramps evaluate over `NoL` in `[-1, 1]`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/ToonProfile.h` | Ramp-offset size exposed over 1-100, minimum 1.0. |

Our files read: `shaders/glsl/pbr.frag`, `pbr.vert`, `tonemap.frag`, `bloom_setup.frag`,
`taa_resolve.frag`, `include/material.glsl`, `include/shadow.glsl`,
`engine/renderer/include/whale/renderer/Material.h`, `engine/renderer/src/Material.cpp`,
`ShaderLibrary.h`, `ShaderLibrary.cpp`, `FrameGraph.cpp`, `Shadow.h`, `Bloom.h`, `Taa.h`,
`AutoExposure.h`, `engine/editor/src/ViewportRenderer.cpp`, `samples/pbr/main.cpp`,
`engine/core/include/whale/math/ShadowCascade.h`, `engine/rhi/src/VulkanDevice.cpp`,
