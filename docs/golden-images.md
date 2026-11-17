---
title: "Headless rendering and golden images"
---
# Headless rendering and golden images

M25 adds a deterministic, offscreen capture path to `whale_pbr` and an optional
golden-image regression test. The same path is useful for screenshots, renderer
comparisons, and CI without a visible window.

![PBR headless baseline](screenshots/golden-pbr-headless.png)

## Headless capture

```sh
./build/windows-x64/bin/whale_pbr --headless --frames 30 --dump-frame frame.png
```

`--headless`:

- creates a hidden SDL window, because the current `whale::rhi::Device` still
  creates its Vulkan surface from an SDL window (see [Limitations](#limitations));
- runs the simulation on a fixed 60 Hz step instead of the wall clock;
- keeps the initial camera, light rig, and animation state unchanged, so input
  and timing cannot perturb the frame;
- tonemaps into a persistent offscreen `Bgra8Srgb`/`Rgba8Srgb` target with
  `TransferSrc`, so the captured pixels do not depend on swapchain acquire or
  present behavior;
- defaults to one frame unless `--frames` is given.

`--width` and `--height` set the fixed render resolution (64..4096, default
1280x720). `--dump-frame out.png` writes the canonical top-down RGBA PNG using
`stb_image_write`.

## Golden comparisons

The golden CTest entries are gated behind `-DWHALE_GOLDEN_TESTS=ON` (off by default, because a
GPU-less machine cannot run them). When they are enabled the whole set runs green here - 12/12
tests, 9 GPU comparisons plus 3 CPU off/on pairs - and the full CTree is 34/34. Note what the
default-off gate costs: with the option off, the two stale references above were invisible to
everybody, including this repository's own suite, until the gate was turned on by hand.


```sh
# Compare against a committed reference.
./build/windows-x64/bin/whale_pbr \
    --golden tests/golden/pbr_headless.png \
    --dump-frame build/golden/pbr_actual.png \
    --diff-out build/golden/pbr_diff.png \
    --frames 30

# Regenerate the reference (do this only for intentional visual changes).
./build/windows-x64/bin/whale_pbr \
    --golden tests/golden/pbr_headless.png --update-golden --frames 30
```

`--golden` implies `--headless`, disables TAA jitter and auto-exposure adaption,
and defaults to 30 frames. Bloom, shadows, IBL, and the skinned character remain
enabled, so the baseline exercises the full frame graph.

Comparison knobs:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--pixel-tolerance N` | `2` | Per-channel 8-bit delta ignored before a pixel is bad |
| `--max-bad-pixel-ratio F` | `0.005` | Fraction of bad pixels allowed (0.5%) |
| `--min-ssim F` | `0.98` | Minimum windowed luminance SSIM; `0` disables it |
| `--diff-out FILE` | none | Writes a diff PNG |

The diff image marks pixels over the tolerance in red. Tolerated pixels show the
reference luminance dimmed, with the per-pixel delta amplified into the blue
channel. The console report includes bad-pixel count/ratio, maximum channel
delta, mean absolute error, and SSIM.

Exit codes: `0` pass, `1` capture/write failure, `2` golden mismatch. CTest
treats mismatches as failures.

## CTest target

Golden tests are off by default because references are renderer- and
device-dependent. Enable them at configure time:

```sh
cmake --preset windows-x64 -DWHALE_GOLDEN_TESTS=ON
cmake --build --preset windows-x64
ctest --preset windows-x64 -R "^whale_golden" --output-on-failure
```

Nine references are committed:

- `tests/golden/pbr_headless.png` - default scene (shadows, bloom, IBL)
- `tests/golden/pbr_no_shadows.png` - `--shadow-off` variant
- `tests/golden/pbr_deferred.png` - `--deferred`
- `tests/golden/pbr_ssao.png` - `--ssao`
- `tests/golden/pbr_ssr.png` - `--ssr`
- `tests/golden/pbr_deferred_ssao_ssr.png` - `--deferred --ssao --ssr`
- `tests/golden/sky_sunrise.png` - `--time-of-day 6.4`
- `tests/golden/sky_noon.png` - `--time-of-day 12.0`
- `tests/golden/sky_sunset.png` - `--time-of-day 17.4`

R10 adds three sky-atmosphere references, all captured through the same deterministic path:

- `tests/golden/sky_sunrise.png` - `--time-of-day 6.4`
- `tests/golden/sky_noon.png` - `--time-of-day 12.0`
- `tests/golden/sky_sunset.png` - `--time-of-day 17.4`

The sky references cover the Rayleigh/Mie LUT atmosphere, analytic sun disk, height fog and
froxel volumetrics; see [sky-atmosphere](/whale-website/sky-atmosphere/). The sun change also means the
two pre-R10 `pbr_headless` references were stale: on the Intel UHD device in this
workspace the default-scene gate reported 99.99% bad pixels (MAE 0.1014 linear,
SSIM 0.773) because the committed images predate the sky-atmosphere work. Both were
regenerated on 2026-11-09 through the documented path (`--golden <ref> --update-golden
--frames 30`, the same flags the CTest entries use), so the environment lighting in the
baseline now matches the shipped renderer. After the re-baseline the gate reports
0 bad pixels, MAE 0.000000, SSIM 1.000000, and a re-render is byte-identical to the
committed image.

Build targets:

```sh
cmake --build build/windows-x64 --target whale_golden         # compare both
cmake --build build/windows-x64 --target whale_golden_update  # regenerate both
```

CTest writes `pbr_headless_actual.png`, `pbr_headless_diff.png`, and the
corresponding `pbr_no_shadows_*` files under `build/<preset>/golden/`.

## CI note

The Linux renderer job can run the golden test on Mesa lavapipe under Xvfb:

```yaml
- name: Configure with golden tests
  run: cmake --preset linux-x64 -DWHALE_GOLDEN_TESTS=ON

- name: Build
  run: cmake --build --preset linux-x64

- name: Golden images (software Vulkan)
  run: xvfb-run -a ctest --test-dir build/linux-x64 -R "^whale_golden" --output-on-failure
```

The workflow keeps this job non-blocking. The committed references were captured
on Intel UHD Graphics (Vulkan 1.3.286) with clang on Windows; lavapipe and other
vendors can differ by more than the default threshold in shadows, specular
highlights, and filtering. Regenerate the references on the target device when
adopting the test as a hard gate.

## Limitations

- The RHI currently requires an SDL Vulkan surface. A hidden window is used; a
  fully headless device (no surface/swapchain) needs a separate RHI path.
- Golden mode intentionally disables TAA and auto exposure. Enabling them makes
  captures depend on temporal history and frame count, though the fixed 60 Hz
  clock keeps a given run deterministic.
- GPU rasterization, filtering, and shader precision vary by vendor. Use the
  tolerance/SSIM thresholds for cross-device runs rather than exact equality.
- The baseline is 1280x720. Other sizes should use their own reference images.
