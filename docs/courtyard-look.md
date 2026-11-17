---
title: "Courtyard PBR look-dev"
---
# Courtyard PBR look-dev

`whale_pbr --courtyard` (without `--lamina`) is the PBR hero scene. Before This feature it read as
flat blue-grey stone under the sky IBL: the sun's direct term was effectively absent on the
floor and walls, so the frame had no cast shadow and the histogram had almost no dark range.

The toon courtyard is intentionally unchanged (`--toon` and `--courtyard --toon`).

## Root cause

The demo glTF is fine as geometry and texture, but two of its three primitives author their
face normals away from the courtyard interior:

- `assets/demo/courtyard.gltf`, accessor 1 (`stone_floor`): the floor top normals are
  `(0, -1, 0)` (down), and the wall inner faces point outward.
- `assets/demo/courtyard.gltf`, accessor 6 (`brick_wall`): same outward-facing convention.
- accessor 11 (`accent_blue`) is authored correctly and is left alone.

A downward floor normal gives `N dot L <= 0` for the sun and samples the lower hemisphere of the
sky irradiance cube, so the floor was lit only by the cool sky fill. The sample now flips the
stone materials' normals at load time for the PBR courtyard only. The asset stays read-only.

## Lighting

The sun, time of day and IBL bake are unchanged. The PBR courtyard adds three local lights; the
default PBR scene keeps its original two lights and the toon courtyard keeps its original path.

| Item | Value |
|---|---|
| Sun time / latitude | 10.0 h / 35 deg |
| Sun surface-to-light direction | `(0.500, 0.709, 0.497)` |
| Sun colour | `(0.911, 0.814, 0.678)` |
| Sun direct intensity | `2.505` (shader units) |
| Sun illuminance / suggested EV100 | `17.815` / `-0.015` |
| IBL bake | sky 256^2, irradiance 32^2, prefilter 128^2 / 8 mips, sky intensity `1.0` |
| Cascades / resolution | 4 x 2048^2, 120 m distance, normal bias 1.5 texels, constant bias 0.01 m |

| Local light | Type | Position (m) | Colour | Intensity | Range |
|---|---|---|---|---|---|
| Warm key | point | `(-2.2, 2.6, 7.8)` | `(1.00, 0.55, 0.24)` | 60 cd | 10 m |
| Cool fill | point | `(2.0, 2.3, 8.2)` | `(0.30, 0.55, 1.00)` | 15 cd | 9 m |
| Cool wall wash | point | `(4.0, 6.5, -5.0)` | `(0.45, 0.64, 1.00)` | 176 cd | 30 m |

The shader consumes `color_intensity = colour * intensity` and applies the existing range-windowed
inverse-square falloff (`(1 - (d/range)^4)^2 / d^2`). The warm key adds a practical pool on the
character's left; the cool fill separates the right side; the wall wash keeps the far brick wall
readable without removing the contact shadow. Lux still owns local lights when `--lux` is on.

The 40 m ground slab is a receiver, not a shadow caster, for the PBR courtyard: letting such a
large plane write the shadow map added self-shadow acne. The character and walls remain casters.

## Materials

For `--courtyard` PBR only, the load-time material guard does:

- metallic = `min(source metallic, 0.05)`; a near-metal dark material (`metallic > 0.5` and
  base-colour luminance `< 0.35`) is forced to metallic `0` and a light stone albedo
  `(0.78, 0.74, 0.67)`;
- roughness = `clamp(source roughness, 0.55, 0.75)`;
- base-colour textures are kept. The current asset is already non-metal stone
  (`stone_floor` 0.0/0.78, `brick_wall` 0.0/0.86, `accent_blue` 0.05/0.46), so the guard is a
  no-op for this content and exists for future/variant courtyard assets.

## Exposure

The sun-calibrated manual exposure is `1.0104` (EV100 `-0.015`, compensation 1.2). The automatic
path gets a `+0.60 EV` artistic compensation for the courtyard unless the caller passes an
explicit `--exposure-compensation`. This is needed because a plain mean meter is dominated by the
bright sky and converges too dark for the sunlit stone.

After the change, at 1280x720 and 20 frames: mean display luminance `0.486`, median `0.501`,
`50.5%` above `0.5`, `12.5%` below `0.2`, brightest channel `234` (no clipping). The floor reads
mid-grey and the sky stays below the white point.

`--color-chart` keeps its emissive-only scene and fixed EV100 path. `--style realistic` without
`--courtyard` does not set `courtyard_look`, so its PBR parity is untouched.

## Captures

Both images are 1280x720, `--courtyard --headless --frames 20`:

- `docs/screenshots/courtyard-look-before.png` from the pristine `8eb30e8` binary in a separate
  worktree (byte-identical to the first capture taken before any edit).
- `docs/screenshots/courtyard-look-after.png` from this branch.

| Metric | Before | After |
|---|---|---|
| Display-luma mean | 0.477 | 0.486 |
| Display-luma median | 0.376 | 0.501 |
| Pixels above 0.5 | 39.3% | 50.5% |
| Pixels below 0.2 | 0.25% | 12.5% |
| MAE (before vs after) | - | 45.0 / 255 |
| Max channel delta | - | 202 / 255 |

The before/after MAE is large because the entire floor and wall response changed, not because of
temporal noise. The histogram gain is the point: the old frame had almost no shadows or dark
brick; the new frame has both, plus a warm/cool light split.

## Verification

- `whale_tests --filter courtyard`: `courtyard_look_capture_histogram_and_shadow` passes. The test
  runs the sample with `--courtyard --headless --frames 20 --dump-frame`, requires >5% of pixels
  above 0.5 and >5% below 0.2 in display space, and requires shadow-band variance > `0.006`
  (measured `0.00984`) and a min/max range > `0.25` (measured `0.292..0.883`). It skips cleanly
  when the device or sample binary is unavailable.
- Toon parity: `--toon --headless --deterministic --frames 20 --width 1280 --height 720` from the
  pristine `8eb30e8` binary and this branch produce **0 differing bytes** (PNG diff bbox empty).
- The change is gated on
  `courtyard_look = options.courtyard_explicit && !options.toon && !lamina_enabled`; the normal
  flip, material guard, three local lights and exposure compensation are unreachable in the toon
  path, the `--lamina` path, and the Rivet ghost/thin demos (which force the courtyard geometry
  without passing `--courtyard`).

## Resources read

Contracts only; no code, shader text or comments were copied. This feature used a two-room split for
the Unreal Engine exposure contract: Room A read the source and wrote the behaviour notes in this
document, Room B implemented from those notes plus the public references below.

| Resource | What was learned |
|---|---|
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl` (`light_compute` at line 101, omni attenuation at 457, diffuse/specular accumulation at 244/292) | A local light contributes `light_color * attenuation * BRDF`, with attenuation separated from the BRDF and a `1/pi` diffuse normalisation. This is the unit/falloff shape already used by `pbr.frag`; the new lights only supply candela-like intensity and metre range. |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` (tiled-light and shadow resource setup at 322-323, `SetShadowsEnabled` at 355) | A render path owns one tiled light resource and one shadow resource for the frame; local lights and shadow state are path-level inputs, not per-material state. The courtyard lights were added to the existing frame light UBO rather than a new renderer feature. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/PostProcessing/EyeAdaptation.azsl` (goal exposure at 40-87) | Auto exposure targets `middleGray = 0.18`, computes `log2(luminanceAvg / middleGray)`, clamps it, and adapts with separate up/down speeds. This matches the engine's `AutoExposure` contract and justifies a fixed artistic compensation on top of the mean meter. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/DiffuseGlobalIllumination/DiffuseGlobalFullscreen.azsl` (IBL exposure factor at 77-79) | IBL is scaled by an exposure factor separately from the analytic sun; the courtyard keeps the sky IBL and only changes the camera exposure/compensation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/PostProcessEyeAdaptation.cpp` (middle grey and manual compensation at 600-618) | Histogram/basic metering is normalised to middle grey `0.18`, while manual exposure is already calibrated to 1.0. The courtyard uses the sun-calibrated manual EV100 by default and only adds compensation to the automatic path. |

No `resources/` or `assets/` file is modified by This feature.
