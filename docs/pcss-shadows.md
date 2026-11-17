---
title: "PCSS soft shadows"
---
# PCSS soft shadows

Status: implemented for both shadow paths. The default frame is unchanged:
`--shadow-pcss` opts in, and without it the CSM and Umbra receivers run their previous
hardware-compare filters.

PCSS (percentage-closer soft shadows) makes the penumbra proportional to the
receiver-to-blocker distance. Contact shadows stay sharp because the filter footprint collapses to
one texel, while a receiver far from its blocker gets a wide, physically motivated blur. The same
algorithm is used by the cascaded fallback, the paged Umbra atlas, and the Lux local-light pages
(`docs/lux-shadows.md`), and a device-free CPU
reference pins the contract.

## 1. Algorithm

For a receiver with biased normalized light-space depth `z_r`:

1. **Blocker search.** Sample the raw shadow depth on a deterministic Vogel spiral over
   `max_penumbra` texels. A sample is a blocker when `depth < z_r` (closer to the light).
   The search uses `blocker_samples` taps, clamped to `1..32`.
2. **Average blocker depth.** `z_b = sum(blocker depths) / blocker count`. No blocker means the
   receiver is lit; return `1`.
3. **Penumbra estimate.**

   ```
   penumbra_world  = (z_r - z_b) * light_size / max(z_b, 1e-5)
   penumbra_texels = clamp(penumbra_world / texel_world_size, 0, max_penumbra)
   ```

   Normalized depths share the same scale, so the ratio is dimensionless while `light_size`
   stays in world metres. The estimate grows monotonically with `z_r - z_b`, which is the
   distant-shadow widening The feature asked for.
4. **Filter.** Sample the comparison map `filter_samples` times over a disk of
   `penumbra_texels` and average the binary result. Below one texel the receiver uses the center
   comparison instead, so contact shadows are not blurred.
5. **Receiver-plane-aware bias.** Before the blocker search the receiver depth is reduced by
   `slope_bias * (1 - cos) / cos / depth_range`, where `cos = clamp(dot(N, L), 0.05, 1)`.
   Grazing receivers get a larger offset, which removes acne without lifting contact shadows off
   the caster. It is applied only on the PCSS path.

Taps are a Vogel spiral:

```glsl
radius = sqrt((index + 0.5) / count)
angle  = index * 2.399963229728653
```

The sequence is a pure function of `(index, count)`: no noise texture, no per-frame RNG and no
state that can leak between invocations. `pcss_tap()` in `engine/renderer/src/Pcss.cpp` mirrors
the GLSL exactly.

## 2. CPU reference

`engine/renderer/include/whale/renderer/Pcss.h` exposes:

| Symbol | Contract |
|---|---|
| `pcss_tap(index, count)` | deterministic unit-disk tap, stable across calls |
| `pcss_receiver_plane_bias(ndotl, slope, range)` | normalized receiver-plane bias |
| `pcss_hard_visibility(receiver, occluder)` | old hard comparison (`receiver <= occluder`) |
| `pcss_shadow_cpu(query, settings, lookup, user)` | blocker search, penumbra, filter, fallbacks |

The lookup callback returns a normalized light-space depth and must be pure for a given `user`
pointer. `PcssResult` reports visibility, average blocker depth, penumbra in texels, blocker
count and the lit flag.

## 3. Uniforms

Cascaded path (`ShadowUniforms`, std140, 384 bytes; shader `shaders/glsl/include/shadow.glsl`):

| Field | Meaning |
|---|---|
| `light` | xyz light travel direction; w = PCSS enabled |
| `pcss` | x light size (m), y max penumbra (texels, clamped to 64), z receiver slope bias (m) |
| `pcss_samples` | x blocker samples, y filter samples |

Umbra path (`UmbraGpuParams`, 848 bytes; the extra `pcss`/`pcss_samples` vec4 pair after
`debug`):

| Field | Meaning |
|---|---|
| `pcss` | x enabled, y light size (m), z max penumbra (texels), w receiver slope bias (m) |
| `pcss_samples` | x blocker samples, y filter samples |

`ShadowSettings` in `engine/core/include/whale/math/ShadowCascade.h` carries the public knobs
(`pcss`, `pcss_light_size`, `pcss_max_penumbra`, `pcss_blocker_samples`, `pcss_filter_samples`,
`pcss_receiver_slope_bias`). The sample copies them into `UmbraConfig` so both paths share one
set of flags:

```
--shadow-pcss
--shadow-softness F              # light size in metres (default 0.08)
--shadow-blocker-samples N       # clamped to 1..32 (default 16)
--shadow-filter-samples N        # clamped to 1..32 (default 16)
```

## 4. Fallbacks

| Condition | Result |
|---|---|
| PCSS disabled | old path bit-for-bit: CSM 3x3 compare PCF, Umbra 3x3 compare PCF |
| Outside the cascade | `1` (lit); no blocker is fetched |
| Umbra page unmapped, invalidated or low confidence | `1` (lit) |
| No blocker found in the search disk | `1` (lit) |
| `light_size <= 0`, `texel_world_size <= 0`, `depth_range <= 0` | penumbra `0`, sharp center comparison |
| Blocker average `<= 1e-5` | denominator clamped, no division by zero |
| `blocker_samples`/`filter_samples == 0` | clamped to one tap |
| Filter tap outside the cascade | returns lit for that tap |
| Filter tap outside the logical Umbra page | clamped to the page edge before sampling |

## 5. Cost

Measured on the Windows reference machine (Intel UHD Graphics, Vulkan 1.3, 1280x720,
forward PBR, Umbra path, `--headless --frames 40 --profile`):

| Metric | PCSS off | PCSS on (16 + 16) |
|---|---|---|
| `pbr.opaque` GPU p50 | 4.26 ms | 8.87 ms |
| `pbr.opaque` GPU p95 | 21.13 ms | 26.68 ms |
| `umbra.render` GPU p50 | 2.63 ms | 2.63 ms |

The depth-render cost is unchanged; the receiver pass roughly doubles with 32 total taps on this
integrated GPU at 720p. The knobs let a quality preset trade taps for time
(`--shadow-blocker-samples 8 --shadow-filter-samples 8`). There is no additional memory: the
blocker search reads the existing raw depth binding (CSM binding 2, Umbra binding 3).

## 6. Capture

`docs/screenshots/umbra-pcss.png` was produced with:

```
whale_pbr --headless --deterministic --frames 3 --umbra \
  --shadow-pcss --shadow-softness 0.25 --dump-frame docs/screenshots/umbra-pcss.png
```

## 7. Validation

Shader validation (Vulkan SDK 1.4.363.0), both receiver permutations:

```
glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include shaders/glsl/pbr.frag
glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include -DUMBRA=1 shaders/glsl/pbr.frag
glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include shaders/glsl/deferred_light.comp
glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include -DUMBRA=1 shaders/glsl/deferred_light.comp
```

All four complete with no errors or warnings. Unit tests:
`whale_tests --filter shadow` and `whale_tests --filter pcss`.

## 8. Sources read

Read for contracts and technique only; no code, identifiers, shader text or formats were copied.

| Resource | What was read |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowFilteringCommon.ush` | comparison-sampler visibility, PCF kernel layout, soft transition scale |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowProjectionCommon.ush` | depth-bias projection and comparison convention |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl` | rotated disk taps for soft directional shadows, per-pixel rotation contract |
| `resources/WickedEngine/WickedEngine/shaders/shadowHF.hlsli` | blocker gather, average blocker depth, penumbra-to-spread mapping, disk tap list |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Shadow/Shadowmap.azsl` | shadow-map depth packing and sampler comparison contract |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Shadow/FullscreenShadow.azsl` | fullscreen shadow filtering pass structure |
