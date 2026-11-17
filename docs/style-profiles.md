---
title: "Style Profiles"
---
# Style Profiles

A style profile is a versioned asset that describes how one rendered scene should look. The
renderer core is shared: the profile selects PBR, cel/toon or hybrid shading, the display
transform, grading, outline response and the cel ramp. No second pipeline or renderer instance is
created.

The data model lives in `engine/renderer/include/whale/renderer/StyleProfile.h`; parsing,
serialization, validation and resolution live in `engine/renderer/src/StyleProfile.cpp`. Both are
CPU-only and do not include the RHI, a window or ImGui.

## Model

| Field | Meaning | Range |
|---|---|---|
| `version` | Asset version, currently `2` (`1` still loads) | `1..2` |
| `name` | Author-facing id | 1-64 chars of `[A-Za-z0-9_.-]` |
| `shading_model` | `pbr`, `toon` or `hybrid` | enum |
| `tonemap` | `aces`, `agx` or `neutral` | enum |
| `exposure` | Linear scale after metered exposure | `0.01..16` |
| `white_point` | Scene luminance reaching the operator white end | `0.01..64` |
| `grade_exposure` / `grade_gain` | Grading exposure and gain | `0.01..16` / `0..8` |
| `grade_contrast` | Contrast around the 0.18 linear pivot | `0..4` |
| `grade_saturation` | Rec.709 luma saturation | `0..4` |
| `grade_gamma` | Grading gamma | `0.1..4` |
| `grade_tint` | Per-channel white-balance tint | components `0..4` |
| `outline` | Enable the screen-space outline | `on` / `off` |
| `outline_mode` | `off`, `depth`, `stencil` (object-mask dilation) or `both` | enum, must agree with `outline` |
| `outline_width` | Edge tap / mask-dilation radius in pixels | `0..64` |
| `outline_color` | Outline linear RGB | components `0..1` |
| `outline_depth_threshold` | Relative linear-depth edge threshold | `0..10` |
| `outline_normal_threshold` | Reconstructed-normal crease threshold (`0` = depth only) | `0..10` |
| `ramp` | Eight NdotL stops | each `0..1`, non-decreasing |
| `shadow_tint` | Cel shadow band tint | components `0..1` |
| `shadow_banding` | Shadow-factor quantization (0 = off, 1 = four hard bands) | `0..1` |
| `sss_scale` | Skin tint blend weight for toon skin | `0..2` |
| `hair_mode` | `off`, `strand` or `card` | enum |
| `eye_mode` | `off` or `parallax` | enum |
| `material_features` | Mask of renderer material feature bits | see below |

The ramp is deliberately small. Plateaus are valid and produce hard bands; a decreasing value is
rejected. The sample expands the stops linearly to the 256-texel GPU LUT.

`material_features` uses the renderer material-flag positions directly, so it can be ORed into
`MaterialUniforms::flags`:

| Bit | Feature |
|---|---|
| `1 << 6` | `toon` |
| `1 << 7` | `hair` |
| `1 << 8` | `skin` |
| `1 << 10` | `eye` |
| `1 << 12` | `pbr_specular` (continuous GGX specular over the cel ramp) |

Shading models are checked for consistency: `pbr` sets neither toon bit, `toon` sets only the toon
bit, and `hybrid` sets both the toon and PBR-specular bits. Hybrid keeps the cel diffuse ramp and
replaces the thresholded cel highlight with the continuous GGX lobe
(`MaterialFlagToonPbrSpecular`, `shaders/glsl/include/toon.glsl`).

## Built-ins

| Name | Shading | Tonemap | Outline | Ramp | Notes |
|---|---|---|---|---|---|
| `anime` | toon | neutral | on, both, 2.4 px | stepped 3-band | flat display transform, cool shadow tint, hard shadow banding, strand hair and parallax iris modes |
| `realistic` | pbr | aces | off | linear | PBR materials stay on the unchanged shading, display and grading path |
| `hybrid` | hybrid | aces | on, stencil, 1.6 px | smooth 4-band | toon diffuse plus continuous PBR specular, partial shadow banding |

Built-ins are compiled into `whale_renderer`; no file is required. The deterministic profile hash is
FNV-1a 32 over the canonical serialized text.

## File format

`.whalestyle` is UTF-8/ASCII `key=value`, one pair per line. `#` starts a comment, blank lines are
ignored, and unknown or duplicate keys are errors with a line number. `version` is required; fields
not present take `StyleProfile` defaults.

```text
# whale style profile v2
version=2
name=my-look
shading_model=hybrid
tonemap=aces
exposure=1.000000
white_point=1.200000
grade_exposure=1.000000
grade_contrast=1.020000
grade_saturation=1.020000
grade_gamma=1.000000
grade_gain=1.000000
grade_tint=1.000000,1.000000,1.000000
outline=on
outline_mode=stencil
outline_width=1.600000
outline_color=0.028000,0.024000,0.038000
outline_depth_threshold=0.060000
outline_normal_threshold=0.500000
ramp=0.320000,0.440000,0.620000,0.740000,0.880000,0.960000,1.000000,1.000000
shadow_tint=0.420000,0.460000,0.600000
shadow_banding=0.350000
sss_scale=0.600000
hair_mode=strand
eye_mode=parallax
material_features=0x00001040
```

Floats are written with six fixed decimals. `serialize_style_profile()` always emits keys in the
order above, so `parse(serialize(profile))` reproduces the same data and byte-identical canonical
text. The unit test checks that round trip for all built-ins.

Validation rejects unsupported versions, missing `version`, non-finite values, out-of-range
numbers, unknown enum values, non-monotonic ramps, unsupported feature bits, inconsistent
outline enable/mode pairs, and inconsistent shading-model/feature combinations. Errors name the
field or line; values are never silently clamped.

`version=1` files still load. They had no `outline_mode`; the parser derives `depth` when
`outline=on` and `off` otherwise, then upgrades the in-memory profile to version `2`. A v1 file
cannot explicitly request `stencil` or `both`.

## Authoring

1. Copy the canonical text of a built-in as a starting point, for example by loading it with
   `StyleProfileController` and calling `save_style_profile()`.
2. Change `name`, then tune the ramp first: it dominates the cel read.
3. Keep `material_features` consistent with `shading_model`.
4. Save as `<look>.whalestyle` and load it with `--style <path>`; a parse error exits non-zero and
   prints the line and field.
5. Keep the profile under version control. A future editor can call
   `StyleProfileController::set()` with an in-memory `StyleProfile`; it resolves the same uniform
   block used by the sample.

## Commands

```powershell
# Built-ins on the same courtyard scene, camera and lighting.
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style anime --frames 120
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style realistic --frames 120
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style hybrid --frames 120

# Load an authored profile.
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style my-look.whalestyle --frames 120

# Deterministic 1280x720 captures through the existing --dump-frame path. --style-capture is an
# alias that also selects deterministic headless capture.
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style anime --style-capture docs/screenshots/style-anime.png
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style realistic --style-capture docs/screenshots/style-realistic.png
.\build\windows-x64\bin\whale_pbr.exe --courtyard --style hybrid --style-capture docs/screenshots/style-hybrid.png
```

Explicit CLI knobs for a style-owned field still win: `--tonemap`, `--tonemap-exposure`,
`--tonemap-white-point`, `--no-outline`, `--outline-*` and `--post-*`. Without an explicit post
mask, a non-identity profile grade enables the grading pass automatically.

Captured from the same `--courtyard` scene, camera and lighting at 1280x720
(`docs/screenshots/`): `style-anime.png` (950,778 bytes), `style-realistic.png` (247,337 bytes)
and `style-hybrid.png` (959,652 bytes). The NPR outline/banding captures are `npr-anime.png`,
`npr-stencil.png` and `npr-banding.png`; see `docs/npr.md`.

`--outline-mode off|depth|stencil|both`, `--outline-normal-threshold` and
`--shadow-banding` override the corresponding profile fields for look-dev and captures.

## Limitations

- The `stencil` mode is a per-object coverage target plus Chebyshev dilation, not a hardware
  stencil attachment. The v1 RHI has no stencil state. The pass redraws toon-flagged full meshes
  into the mask; the depth test removes hidden surfaces but Strata cluster culling is not used.
- The normal term reconstructs view-space normals from depth; it finds orientation creases, not
  a detail that shares the same depth plane and normal.
- `hair_mode=card` remains data-only; `eye_mode` currently has one implemented mode (parallax).
- The built-in realistic profile keeps the existing ACES transform, identity grading and PBR
  material path unchanged. A custom realistic profile can still change tonemap/grading while
  leaving toon material flags, the outline pass and the style ramp disabled.
- The anime/realistic comparison uses the placeholder courtyard character; a Visage character
  in the same scene would be the stronger acceptance capture.

## Resources read

Read for contracts and technique only. No code, identifiers, shader text or serialized formats
were copied. The UE toon file named in The feature brief (`ToonShading.usf`) is not present in this
checkout; the two toon-profile files below were read instead. A full two-room split was not used
because only public/independently derived parameters and the existing engine contracts informed
the implementation; the provenance is recorded here.

| Path | What was learned |
|---|---|
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\ToonProfileCommon.ush` | Ramp evaluation is a lookup over `NdotL`; diffuse/specular/shadow rows are separate profile data |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\ToonProfile.usf` | Profile atlas packs ramp rows, ramp offsets and shadow-hatching parameters per profile |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\ToonProfileCommon.ush` | Diffuse/specular/shadow ramps are row lookups over `NoL`; shadow hatching is a separate distribution ramp |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\PostProcessTonemap.usf` | Display transform operates on HDR colour with exposure, bloom, grading and output encoding separated |
| `C:\Users\Niaow\whale\resources\godot\servers\rendering\renderer_rd\shaders\effects\tonemap.glsl` | Tonemap operator is a shader parameter and BCS/grading is a separate uniform group |
| `C:\Users\Niaow\whale\resources\WickedEngine\WickedEngine\shaders\outlinePS.hlsl` | Outline is a thresholded screen-space edge test with width and colour parameters |
| `C:\Users\Niaow\whale\resources\LuminaEngine\Engine\Resources\Shaders\SelectionOutline.slang` | A binary object mask is dilated with a Chebyshev ring and covered pixels are excluded from the rim |
| `C:\Users\Niaow\whale\resources\WickedEngine\WickedEngine\shaders\brdf.hlsli` | Cartoon BRDF quantizes NdotL/NdotH and Fresnel; useful as a contrast to a LUT ramp |
| `C:\Users\Niaow\whale\resources\LuminaEngine\Engine\Resources\Shaders\Includes\SurfaceShading.slang` | Deferred surface shading keeps material feature specializations separate from the light loop |
| `C:\Users\Niaow\whale\resources\CrystalEngine\Engine` | Searched for toon/outline/post paths; no stylized profile contract was found, only RHI/widget hits |
