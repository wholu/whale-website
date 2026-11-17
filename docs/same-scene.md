---
title: "Same-scene benchmark"
---
# Same-scene benchmark

The same-scene benchmark answers a narrower question than the per-feature benchmarks: with identical
geometry, materials, camera, sun and sky, what does a Release frame cost in whale, and how does
the image compare with a second engine that loaded the same content from glTF? The scene is
owned here and has no engine-specific formats.

Status: the whale matrix and the Godot 4 image comparison ran on this machine. The Wicked
Engine comparison did not run; see [Wicked Engine](#wicked-engine) for the exact blocker.

## Scene

`whale_pbr --scene neutral` builds the scene procedurally. `tools/same-scene/export_scene.py`
writes the same transforms and material parameters as a self-contained glTF 2.0 file.

| Item | Value |
|---|---|
| Camera | position `(0, 2.4, 8.0)`, yaw `0`, pitch `-0.16 rad`, vertical FOV `55 deg`, near `0.1`, far `2000` |
| Spheres | 6 UV spheres, radius `0.5`, `x = (i - 2.5) * 1.25`, `y = 0.55`, `z = 0` |
| Sphere materials | base colour `0.92`, metallic `i / 5`, roughness `0.12 + 0.76 * (i / 5)` |
| Boxes | 3 cubes, half-extent `0.6`, at `(-4.3, 0.6, 0.6)`, `(4.3, 0.6, 0.6)`, `(0.0, 0.6, -3.8)` |
| Box materials | red `(0.72, 0.16, 0.14)`, green `(0.18, 0.55, 0.24)`, blue `(0.16, 0.28, 0.72)`, roughness `0.55`, metallic `0` |
| Floor | 4200 x 4200 m plane, 700 x 700 UV tiles (3 m checker cell), `assets/checker.png`, roughness `0.38` |
| Sun | 10:00 solar time, latitude 35 deg, equinox, direction `(0.5, 0.7094, 0.4967)`, illuminance `17.815`, direct intensity `2.505` |
| Sky | single-scattering atmosphere in whale; analytic procedural sky in Godot |
| Exposure | `EV100 = -0.0149`, exposure `1.0104` (`exposure_from_ev100`) |

The sun values come from `renderer::TimeOfDay::evaluate()` in
`engine/renderer/src/Atmosphere.cpp:99`. The exporter reproduces the same equations and embeds
the result in the glTF `extras` block and in `tools/same-scene/scene.json`.

## Files

| Path | Role |
|---|---|
| `samples/pbr/main.cpp` | `--scene neutral` branch: geometry, materials, camera, no character |
| `tools/same-scene/export_scene.py` | procedural mesh generation + glTF 2.0 writer (embedded buffer and PNG) |
| `tools/same-scene/neutral-scene.gltf` | generated scene, 564,527 bytes, KHR_lights_punctual |
| `tools/same-scene/scene.json` | generated camera/sun/tonemap/sky values used by the Godot script |
| `tools/same-scene/project.godot` | minimal Godot 4 project (`forward_plus`, no MSAA/TAA) |
| `tools/same-scene/godot/main.gd` | runtime glTF load, environment, 1280x720 capture |
| `tools/same-scene/run-godot.ps1` | export + Godot capture runner |
| `tools/same-scene/compare.ps1` | whale capture + Godot capture + `whale_visual_diff` |
| `scripts/bench-same-scene.ps1` | timing matrix and 15% p95 gate |
| `docs/bench/same-scene.json` | checked-in Release baseline |

## Export

```powershell
python tools/same-scene/export_scene.py
```

The file is a single `.gltf` with `data:` URIs for the binary buffer and the checker PNG. It has
no `.bin`, texture sidecars or import cache, so it loads in Godot, or any other glTF 2.0 reader,
without an engine-specific importer. The exporter reads the tracked `assets/checker.png` and
embeds its bytes unchanged.

## whale matrix

Build the Release sample with the shared lock script:

```powershell
.\scripts\build-with-lock.ps1 -Preset windows-x64-release -Configure `
  -Lane same-scene -Priority normal -Parallel 2 -Target whale_pbr
.\scripts\build-with-lock.ps1 -Preset windows-x64-release `
  -Lane same-scene -Priority normal -Parallel 2 -Target whale_visual_diff
```

Release builds compile with `-O3 -DNDEBUG -Werror`. The copy-size assertion in
`engine/rhi/src/VulkanDevice.cpp` used to leave an unused local in `NDEBUG` builds; the local is
now marked `[[maybe_unused]]`, so no compiler-flag override is needed.

Record the baseline (median of three runs; 240 measured frames after 60 warm-up frames):

```powershell
.\scripts\bench-same-scene.ps1 -Runs 3
```

Gate the current build:

```powershell
.\scripts\bench-same-scene.ps1 -Check
```

The exact per-run command is stored in `docs/bench/same-scene.json` as `command_template` and is:

```text
<whale_pbr> --bench --scene neutral --preset <preset> --width <W> --height <H> \
  --frames 240 --warmup 60 --label same-scene --json <out.json> --validation
```

One concrete row (the script runs this for every preset/resolution pair, three times):

```text
build/windows-x64-release/bin/whale_pbr.exe --bench --scene neutral --preset high \
  --width 1920 --height 1080 --frames 240 --warmup 60 --label same-scene \
  --json build/same-scene/neutral-high-1920x1080-run1.json --validation
```

The gate compares GPU p95 against the checked-in value when GPU timestamps are valid, otherwise
CPU p95. A value more than `15%` above the baseline fails with exit code 1. There is no
absolute-millisecond floor. The matrix uses `--validation`, so its times include validation
overhead and are only comparable with other same-scene runs.

### Raw matrix

Windows 11, Release `-O3 -DNDEBUG`, Intel UHD Graphics, driver `0.405.1667`, Vulkan 1.3.286,
240 measured frames after 60 warm-up frames, validation on, median of three runs. Recorded
2026-11-03T16:51:53Z from source commit `e69b67f` (the binary's configure-time commit stamp is
`811cef0`; see `binary_git_commit` in the JSON).

| Preset | Resolution | CPU p50 | CPU p95 | GPU p50 | GPU p95 | Peak VRAM |
|---|---|---:|---:|---:|---:|---:|
| low | 1280x720 | 18.13 ms | 37.13 ms | 13.63 ms | 18.67 ms | 69.4 MB |
| low | 1920x1080 | 36.69 ms | 64.59 ms | 34.47 ms | 40.06 ms | 134.6 MB |
| medium | 1280x720 | 24.34 ms | 43.16 ms | 18.32 ms | 23.58 ms | 92.4 MB |
| medium | 1920x1080 | 46.91 ms | 77.66 ms | 41.67 ms | 49.52 ms | 177.0 MB |
| high | 1280x720 | 48.68 ms | 97.64 ms | 45.98 ms | 53.61 ms | 244.4 MB |
| high | 1920x1080 | 98.76 ms | 161.18 ms | 99.02 ms | 109.38 ms | 362.7 MB |
| ultra | 1280x720 | 56.29 ms | 127.45 ms | 58.89 ms | 69.86 ms | 530.5 MB |
| ultra | 1920x1080 | 133.86 ms | 253.33 ms | 132.97 ms | 158.47 ms | 687.2 MB |

The host was shared with other build and test jobs during these runs, so the absolute timings
are upper bounds, not an idle-machine statement. The gate rerun immediately afterwards produced
GPU p95 deltas of -8.7% to +7.5% across the eight rows and passed every row. The stable GPU
numbers and the monotonic preset ladder are the usable signal; the CPU p95 includes scheduler
contention from the shared host. `low`, `medium` and `high` use Rivet upscales of 2.00x, 1.50x
and 1.25x (internal scene scale 0.50, 0.667 and 0.80); `ultra` is native.

## Godot 4

Version and capture command:

```text
Godot Engine v4.7.2.stable.official.ed1daf0bf
Godot_v4.7.2-stable_win64_console.exe --path tools/same-scene --resolution 1280x720 \
  --rendering-driver vulkan --fixed-fps 60 --script res://godot/main.gd -- \
  --out <out.png> --width 1280 --height 720 --frames 60
```

The binary is the official Windows x64 build from
`https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_win64.exe.zip`.
It is not committed; `tools/same-scene/run-godot.ps1` looks under `build/tools/godot/` and the
directory is ignored by git.

Godot's `--headless` flag selects the headless display driver and explicitly means no rendering
(`resources/godot/main/main.cpp:570,1464`). A `--headless` run of this project exits without
writing an image. The release archive has no separate offscreen-rendering binary; headless is a
display-driver mode of the same executable. The capture therefore runs a normal 1280x720 Vulkan
window, waits 60 fixed frames and saves the root viewport. The window is created and destroyed
inside one process; no interactive input is involved. `--resolution` and `--fixed-fps` are the
documented window and clock controls (`resources/godot/main/main.cpp:583,631`).

The script loads `neutral-scene.gltf` through `GLTFDocument`, which supports
`KHR_lights_punctual` (`resources/godot/modules/gltf/gltf_document.cpp:599-600,7013`), uses the
imported camera and directional light, and adds a `ProceduralSkyMaterial` environment. The
environment uses `TONE_MAPPER_ACES`, exposure `1.0104 / 1.8`, and sky-sourced ambient light. The
division by 1.8 compensates for Godot's documented ACES input scale
(`resources/godot/doc/classes/Environment.xml:326-334`).

## Image comparison

```powershell
.\tools\same-scene\compare.ps1
```

The whale side is captured with `--deterministic --no-bloom --no-volumetric-fog --no-fog`, so
TAA, bloom, fog and automatic exposure are off on both sides and the comparison isolates
geometry, materials, shadows and the sky. `whale_visual_diff` writes the metrics JSON and an
amplified diff image.

| Artifact | Path |
|---|---|
| whale capture | `docs/screenshots/same-scene-whale.png` |
| Godot capture | `docs/screenshots/same-scene-godot.png` |
| Amplified diff | `docs/screenshots/same-scene-diff.png` |
| `whale_visual_diff` JSON | `docs/bench/same-scene-image.json` |

| Metric | Value |
|---|---:|
| MAE (linear, 0-1) | 0.345663 |
| Mean absolute error | 67.49 LSB |
| SSIM (8x8 window) | 0.766451 |
| Maximum channel delta | 216 / 255 |

The two images agree on the composition: sphere positions, box positions, camera framing and
shadow direction match. The error is dominated by the sky and by the global lighting response.
whale's atmosphere is darker and less saturated than Godot's analytic sky, and the lit floor is
correspondingly dimmer. The tool's amplified `--diff` image saturates to red at these differences,
so it is a coverage map rather than a readable heat map. The `ghost` metric measures temporal
bleed between frames and is not meaningful for a static pair; the comparison disables that gate
with `--max-ghost 1.0`. The 2-LSB golden-parity pixel gate is also disabled with
`--channel-tolerance 255` because it is calibrated for identical captures, not two engines.
These metrics are reported as evidence; they are not a pass/fail gate.

Feature differences that the pixel metrics do not capture:

| Feature | whale | Godot 4.7.2 |
|---|---|---|
| Sky | CPU/GPU single-scattering atmosphere with a baked transmittance/sky-view LUT and prefiltered specular IBL | `ProceduralSkyMaterial` analytic gradient, sky radiance used as ambient and reflection source |
| Sun transport | atmosphere transmittance colour and direct intensity from `TimeOfDay::evaluate()` | glTF `KHR_lights_punctual` colour/intensity, Godot light units |
| Shadows | 4 cascades at 2048, stable fit, PCF, normal/constant bias | 4-split directional shadow, PCF, 120 m maximum distance |
| Tonemap | ACES path in the sample colour pipeline | ACES path with Godot's 1.8 input scale (compensated) |
| Anti-aliasing | none in the comparison capture; presets use Rivet/TAA in the timing matrix | none in the capture project (MSAA/TAA off) |
| Post | bloom/volumetric fog explicitly off for the capture | glow/SSAO/SSR/fog off |
| Texture filtering | engine sampler defaults | glTF sampler: linear, mipmap-linear, repeat, no anisotropic override |
| Colour management | sRGB swapchain/offscreen target, ACES, `Rgba16Float` scene target | forward+ HDR, ACES, sRGB output |

## Wicked Engine

Blocked: no runnable Wicked binary is present in `resources/WickedEngine`, and none was built for
this comparison. The checkout is source-only (`CMakeLists.txt:80-81,192-223` builds the engine,
editor, samples and tests); it has no prebuilt executable or capture harness that loads this
glTF. Producing a comparable result would require a Windows CMake build of the engine plus a
sample, a glTF import path, and a fixed-camera capture script. No Wicked timing or image number
appears in this document.

## Caveats

- **Validation is on** for the matrix. That is deliberate evidence for correctness, but it makes
  the times slower than the validation-off preset matrix in `docs/bench.md`.
- **FIFO presentation is hard-coded.** CPU p50 is quantized to the 60 Hz refresh; GPU p95 is the
  useful cost signal.
- **Rivet reduces internal resolution in the presets.** `low`, `medium` and `high` render the
  scene below the output extent and reconstruct it; `ultra` is native. The matrix records output
  extent and preset, not an internal extent.
- **Godot's sky is not the same model.** Sky pixels dominate a large part of the frame, so the
  global MAE/SSIM is expected to be worse than the geometry-only mismatch. The diff image and
  the feature table are part of the evidence, not the gate.
- **The matrix and the image use different settings.** The matrix runs the shipped presets; the
  image capture runs one native, temporal-free frame so the comparison is static.
- **Power and thermals.** The machine is a 15 W Intel UHD system. The recorded power plan is
  `Atlas Power Scheme` (`meta.power_plan` in the JSON). Treat p50 drift above 3% as noise and
  compare GPU p95 on the same adapter and driver.
- **No Wicked result.** The row is omitted rather than estimated.

## Resources read

No renderer, RHI, Strata or scripting code is modified for this benchmark. The neutral scene
uses the existing sample APIs. No UE source informed the design; no two-room split was needed.

| Path | Lines | What was taken |
|---|---|---|
| `C:\Users\Niaow\whale\resources\godot\main\main.cpp` | 570, 583, 631, 1464, 1926 | `--headless` disables rendering; `--resolution` and `--fixed-fps` are the window/clock controls |
| `C:\Users\Niaow\whale\resources\godot\servers\rendering\renderer_rd\renderer_scene_render_rd.cpp` | 1227-1259, 1411-1423 | Directional shadow quality is a radius ladder; resolution scale and shadow-atlas size are independent runtime scalars |
| `C:\Users\Niaow\whale\resources\godot\doc\classes\Environment.xml` | 326-334, 439 | `tonemap_exposure`, `tonemap_white`, and the ACES input scale used for the exposure compensation |
| `C:\Users\Niaow\whale\resources\godot\modules\gltf\gltf_document.cpp` | 599-600, 7013 | `KHR_lights_punctual` import and supported-extension list |
| `C:\Users\Niaow\whale\resources\WickedEngine\WickedEngine\wiRenderPath3D.cpp` | 355, 426, 450-470 | Feature toggles select whole passes per frame; used only to scope the skipped comparison |
| `C:\Users\Niaow\whale\resources\WickedEngine\CMakeLists.txt` | 80-81, 192-223 | Source-only build scope (engine, editor, samples, tests) confirms there is no prebuilt runner |
| `C:\Users\Niaow\whale\resources\o3de\Gems\Atom\Feature\Common\Assets\Materials\Types\StandardPBR.materialtype` | 1-63 | Metallic-roughness PBR property grouping (base colour, metallic, roughness, specular, normal, occlusion, emissive) used to keep the neutral material set conventional |
| `C:\Users\Niaow\whale\resources\o3de\Gems\Atom\Feature\Common\Assets\Materials\Types\MaterialInputs\BaseColorPropertyGroup.json` | 1-30 | Base-colour property naming and sRGB/linear storage convention; no data copied |
| `docs/quality-presets.md`, `docs/bench.md`, `scripts/bench-matrix.ps1` | whole files | Existing preset, baseline and gate conventions reused by the new runner |
