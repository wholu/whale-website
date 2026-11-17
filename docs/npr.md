---
title: "NPR Stack (Anime / Cel + PBR)"
---
# NPR Stack (Anime / Cel + PBR)

The engine has one renderer core. An NPR look is data: a `StyleProfile` selects cel/toon shading,
the ramp LUT, shadow banding, hair/eye sub-modes and the outline mode. The PBR path is untouched
when the profile is `realistic` or when `--toon` is not requested.

![Anime profile: object-mask plus depth/normal outline](screenshots/npr-anime.png)

## Stack

| Stage | Implementation | Source |
|---|---|---|
| Display transform and grade | Existing tonemap/post stack driven by the profile | `docs/style-profiles.md` |
| Cel diffuse | 256x1 ramp LUT over `saturate(NoL * shadow)` | `shaders/glsl/include/toon.glsl`, `samples/pbr/main.cpp` |
| Shadow banding | Shadow factor quantized into 4 bands, then tinted by `shadow_tint` | `toon_ramp_value()` / `toon_shadow_band()` |
| Cel highlight | Height-correlated GGX shape thresholded by `toon_params.x/.y`; hybrid keeps continuous GGX | `toon_light()` |
| Rim / hair | Rim term plus two Kajiya-Kay lobes; strand mode reads `hair_params.x/.y` | `toon_light()` |
| Eye | Existing Visage iris/sclera path; parallax gated by `eye_mode` | `shaders/glsl/face.frag`, `include/face.glsl` |
| Object-mask outline | Toon/NPR objects write coverage; fullscreen pass dilates by `outline_width` | `OutlineMaskPass`, `outline_edge.frag` |
| Depth/normal outline | 3x3 Laplacian on linear depth plus a reconstructed-normal crease term | `outline_edge.frag`, `OutlineEdge.cpp` |

## Outline modes

`StyleProfile::outline_mode` is an enum, serialized as `outline_mode=off|depth|stencil|both`.

| Mode | Edge source | Built-in default |
|---|---|---|
| `off` | None | `realistic` (with `outline=off`) |
| `depth` | Linear-depth Laplacian, plus the normal term when `outline_normal_threshold > 0` | v1 profiles derived to this |
| `stencil` | Per-object mask dilation only | `hybrid` |
| `both` | Union of the depth/normal edge and the mask dilation | `anime` |

The "stencil" name describes the mask contract, not a hardware stencil attachment. The v1 RHI has
no stencil state, so `OutlineMaskPass` draws toon-flagged objects into an `Rgba8Unorm` coverage
target with the opaque depth buffer rejecting hidden fragments. The fullscreen pass performs a
Chebyshev-ring dilation at `outline_width` pixels and never paints pixels already inside the mask.
The CPU reference (`renderer::dilate_outline_mask`) and the shader use the same rules.

`--outline-mode` overrides the profile. `--no-outline` still wins as the runtime toggle.

## Normal-aware depth edge

`outline_edge.frag` reconstructs view-space positions from depth and the camera's
`tan(fov/2)`/aspect, then compares two normals built from the two tangent pairs at the centre
pixel. A crease is `1 - dot(n_a, n_b)`. The term fires when that value reaches
`outline_normal_threshold`; setting the threshold to `0` keeps the legacy depth-only decision
exactly. No normal target is required, so the forward path does not grow a colour attachment.
The CPU mirror is `outline_normal_edge_value()` in `engine/renderer/src/OutlineEdge.cpp`.

## Shadow banding

`shadow_banding` is consumed in the toon path. It arrives in the reserved
`toon_shadow_tint.w` slot (default `0`) and is applied to the shadow factor before the ramp:

```text
banded = mix(shadow, floor(saturate(shadow) * 4) / 4, saturate(shadow_banding))
```

`shadow_banding == 0` returns the input unchanged, so an unauthored toon material keeps the
pre-banding output byte-identical. `anime` uses `1.0`, `hybrid` `0.35`. `--shadow-banding F`
overrides the profile for look-dev and captures.

![Hybrid profile: object-mask ("stencil") outline only](screenshots/npr-stencil.png)

![Anime profile with four hard shadow bands](screenshots/npr-banding.png)

## Hair and eye modes

The profile modes are packed into `MaterialUniforms::bindless_params.z` (bits 0-1 hair, bits 2-3
eye) and `bindless_params.w` bit 0 marks them as profile-authored.

| Mode | Behaviour |
|---|---|
| `hair_mode=off` | Legacy path: `toon_outline_color.a` tangent shift and a fixed 0.12 secondary-lobe gain |
| `hair_mode=strand` | Reads `hair_params.x` (shift) and `hair_params.y` (secondary gain) and adds a soft albedo rim on the lit side |
| `hair_mode=card` | Data-only in v2: groom/card metadata hint, no shader branch |
| `eye_mode=off` | With an active profile, parallax is disabled; sclera/iris shading is unchanged |
| `eye_mode=parallax` | Existing parallax-iris path in `face.glsl` is enabled |

Without a profile, both `bindless_params[2]` and `.w` are 0, so legacy eye parallax and the
legacy hair shift are preserved.

## Tests

`whale_tests --filter outline` covers mode names/parsing, linearisation, depth and normal edge
thresholds, Chebyshev mask dilation, banding quantization, profile round-trip, v1 derivation,
built-in modes and off/legacy parity. `--filter style_profile` and `--filter toon` cover the
profile and material-layout contracts.

## Captures and validation

All captures are 1280x720, headless/deterministic, with validation enabled and no validation
errors or leaked objects:

```powershell
build/windows-x64/bin/whale_pbr.exe --courtyard --headless --width 1280 --height 720 --frames 60 `
  --style anime --style-capture docs/screenshots/npr-anime.png
build/windows-x64/bin/whale_pbr.exe --courtyard --headless --width 1280 --height 720 --frames 60 `
  --style hybrid --style-capture docs/screenshots/npr-stencil.png
build/windows-x64/bin/whale_pbr.exe --courtyard --headless --width 1280 --height 720 --frames 60 `
  --style anime --outline-mode depth --shadow-banding 1 `
  --style-capture docs/screenshots/npr-banding.png
```

Anime vs realistic, same camera and lighting (`whale_visual_diff`): MAE 0.131850 linear,
SSIM 0.668983, 100% pixels beyond 2 LSB, max delta 181. The strict parity gate intentionally
fails: the two profiles are different looks, not a regression pair. Banding on vs off with the
same depth-only outline: MAE 0.000092, SSIM 0.999462, 2710/921600 pixels beyond 2 LSB, max delta
60. The banded/legacy difference is small on the flat-shaded procedural courtyard; the unit test
pins the exact quantization and a curved hero asset will show it more strongly.

## Resources read

Read for contracts and technique only. No code, identifiers, shader text or formats were copied.

| Path | What was learned |
|---|---|
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\ToonProfileCommon.ush` | Diffuse/specular/shadow ramps are row lookups over `NoL`; shadow hatching is a separate distribution ramp |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Shaders\Private\ToonProfile.usf` | Profile atlas packs ramp rows, ramp-offset dithering and shadow parameters per profile id |
| `C:\Users\Niaow\whale\resources\WickedEngine\WickedEngine\shaders\outlinePS.hlsl` | Screen-space edge is a thresholded, width-parameterised mask/depth test with a colour parameter |
| `C:\Users\Niaow\whale\resources\LuminaEngine\Engine\Resources\Shaders\SelectionOutline.slang` | A per-object mask can be dilated with a Chebyshev ring; selected/covered pixels are excluded from the rim |
| `C:\Users\Niaow\whale\resources\CrystalEngine\Engine` | Searched for outline/toon shaders; only editor selection/RHI hits, no stylized contract |
| `C:\Users\Niaow\whale\resources\godot\servers\rendering\renderer_rd` | No toon/outline shader in this checkout; renderer organization only |

## Limitations

- The object mask is a colour target plus dilation, not a hardware stencil attachment. It costs
  one extra geometry pass over toon-flagged draws.
- The mask pass draws full meshes. Strata cluster culling is not applied to the mask; the depth
  test removes hidden surfaces, but the vertex cost is the full mesh.
- `hair_mode=card` is data-only. Multi-layer groom and strand geometry are out of scope.
- Normal reconstruction from depth finds creases between surfaces of different orientation, but
  not a crease where both sides share the same depth plane and normal (a painted-on detail).
- The anime/realistic acceptance pair still uses the placeholder courtyard character; a Visage
  hero asset would make the hair/eye modes read better.
