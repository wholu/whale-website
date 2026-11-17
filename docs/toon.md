---
title: "M24 - Stylized / Toon Renderer"
---
# M24 - Stylized / Toon Renderer

Status: implemented in `whale_pbr --toon`. The default PBR path is unchanged; toon adds a
fragment permutation, a screen-space depth-edge outline pass, and a small set of material style
flags.

## Pipeline

| Stage | Implementation |
|---|---|
| Cel diffuse | 256x1 RGBA8 ramp LUT (`toon_ramp_texture`, set 1 binding 6), sampled with `x = saturate(NdotL * shadow)`. Authored bands: deep shadow 0.30, shadow 0.56, lit 0.92, highlight 1.0. |
| Shadow tint | Dark ramp bands multiply by `toon_shadow_tint.rgb`; ramp 1.0 is neutral. Cast shadows and the terminator therefore share the same banding. |
| Specular threshold | Height-correlated GGX supplies the highlight shape; `smoothstep(toon_params.x, .x + .y, NdotH)` quantizes it into a hard anime highlight. |
| Rim light | `pow(1 - NdotV, toon_params.w) * toon_params.z`, weighted by `0.25 + 0.75*NdotL`. |
| Outline | Screen-space outline (`outline_edge.frag`). It can combine a depth edge (3x3 Laplacian on linear depth plus an optional reconstructed-normal crease term) with a per-object coverage mask dilated by `outline_width` pixels (`stencil`). The object mask is a colour target, not a hardware stencil attachment. `--outline-mode off\|depth\|stencil\|both`, `--outline-width`, `--outline-color`, `--outline-threshold` and `--outline-normal-threshold` select the behaviour. |
| Shadow banding | `shadow_banding` quantizes the shadow factor into four bands before the ramp. `0` is the legacy path and is byte-identical; `anime` uses `1.0`, `hybrid` `0.35`, and `--shadow-banding F` overrides it. |
| Hair | Two shifted Kajiya-Kay lobes (`MATERIAL_FLAG_HAIR`) using the world tangent; primary exponent 128, secondary 32. Strand mode reads `hair_params.x/.y`; the legacy path keeps `toon_outline_color.a` as the tangent shift. |
| Skin | `MATERIAL_FLAG_SKIN` blends albedo toward `toon_skin_tint.rgb` by `toon_skin_tint.a`; the toon path also adds a soft fresnel fill in the ambient term. |
| Eye | `MATERIAL_FLAG_EYE` uses the Visage iris/sclera path; an active style profile gates parallax through `eye_mode`. |

`view.debug_flags.w` selects ramp (1) or smooth NdotL (0) without rebuilding pipelines.

## Material contract

`MaterialUniforms` grew from 272 to 336 bytes; the four original matrices and material fields keep
their offsets. New fields:

```
272  vec4 toon_params        // spec threshold, ramp edge width, rim strength, rim power
288  vec4 toon_shadow_tint   // rgb shadow tint, a reserved (was hull width)
304  vec4 toon_outline_color // rgb reserved, a = hair tangent shift
320  vec4 toon_skin_tint     // rgb skin tint, a = blend strength
```

Flags: bit 6 `MaterialFlagToon`, bit 7 `MaterialFlagHair`, bit 8 `MaterialFlagSkin`, bit 10
`MaterialFlagEye`, bit 12 `MaterialFlagToonPbrSpecular`. Hair and skin imply `Toon` when the
permutation key is built. `MaterialTextures::toon_ramp` is optional; a null slot falls back to
base color, but toon materials should bind a real ramp. `toon_shadow_tint.w` carries
`shadow_banding`; `bindless_params.z` carries the packed hair/eye modes and `.w` marks them as
profile-authored.

## Shader permutations and hot reload

The fragment permutation is now four bits (`ALPHA_MASK`, `NORMAL_MAP`, `DOUBLE_SIDED`, `TOON`).
`ShaderLibrary` precompiles and caches `pbr.0.frag.spv` ... `pbr.15.frag.spv`; skinning moved to
bit 4 and remains a vertex-module selector. Existing PBR materials still map to permutations 0-7,
so their pipelines and shading are unchanged. The 30-frame reload path re-reads all 16 fragments,
including new toon variants.

## Sample

```
whale_pbr --toon --frames 120
whale_pbr --toon --no-outline --frames 120
whale_pbr --toon --no-toon-ramp --frames 120
whale_pbr --toon --outline-mode both --frames 120
whale_pbr --toon --outline-mode stencil --frames 120
whale_pbr --toon --outline-mode depth --outline-normal-threshold 0.35 --frames 120
whale_pbr --toon --outline-width 3 --outline-threshold 0.05 --outline-color 0.02 0.01 0.03 --frames 120
whale_pbr --toon --shadow-banding 1 --frames 120
```

`--toon` swaps the metallic/roughness grid for the M14 courtyard, moves the skinned character to
the courtyard center, and adds a hair-cap sphere for the anisotropic lobe. Controls:

- `O` toggles the outline pass.
- `L` toggles the cel ramp (smooth fallback).
- `I`, `H`, `X`, `M`, `P`, `[`/`]` keep their existing IBL/shadow/exposure/animation controls.

The outline pass is always present in toon mode and skips draws when disabled, so toggling does not
rebuild the frame graph. Screenshots use `--dump-frame out.ppm` (PPM, convert to PNG for docs).

Captures at 1280x720 with bloom/TAA/auto exposure off:

- `docs/screenshots/toon.png` - cel ramp plus outline.
- `docs/screenshots/toon-outline-off.png` - `--no-outline`.
- `docs/screenshots/toon-ramp-off.png` - `--no-toon-ramp` (smooth NdotL fallback).
- `docs/screenshots/npr-anime.png`, `npr-stencil.png`, `npr-banding.png` - the NPR stack
  captures described in `docs/npr.md`.

## References and licensing

Read-only references under `resources/`; no source was copied.

- `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli` - `CARTOON` quantization of NdotL/NdotH
  and Fresnel; `surfaceHF.hlsli` - `smoothstep` Fresnel.
- `resources/WickedEngine/WickedEngine/shaders/outlinePS.hlsl` - Sobel depth/mask outline; the
  screen-space pass here uses a Laplacian on linear depth plus a reconstructed-normal crease term
  and a per-object mask dilation, so smooth ground slopes do not produce a band.
- `resources/LuminaEngine/Engine/Resources/Shaders/SelectionOutline.slang` - binary object-mask
  dilation with a Chebyshev ring; the covered object is excluded from its own rim.
- `resources/godot/scene/3d/*` - node/material organization only; no toon shader is shipped in the
  reference checkout.
- `resources/CrystalEngine/Engine/Assets/Shaders/PBR/Standard.shader` - PBR conventions already
  used by M5.
- Kajiya & Kay (1989) and Scheuermann (2004) for the hair lobe formulation.

Wicked Engine is MIT; Godot is MIT; CrystalEngine is Apache-2.0; Unreal is concepts-only (EULA,
no code used). The courtyard and character are project-owned procedural assets from M14/M10.

## Limitations

- The outline can use a depth/normal edge, a per-object coverage mask, or both. The mask is a
  colour target dilated with a Chebyshev ring, not a hardware stencil attachment; it costs an
  extra geometry pass and does not yet use Strata cluster culling.
- Outline edges write zero velocity; fast edges rely on TAA's colour clamp rather than a dedicated
  outline history.
- The hair model is a specular approximation on mesh tangents, not strand geometry or a deep-shadow
  map. Card mode is data-only.
- Skin tint is albedo + ambient tint, not subsurface scattering.
- The sample character is the M10 capsule rig; anime facial features are out of scope.
