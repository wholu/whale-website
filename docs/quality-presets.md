---
title: "Quality presets"
---
# Quality presets

A quality preset is one CPU-only profile that selects a value for every costly renderer feature the
sample owns. `--preset low|medium|high|ultra` replaces a dozen independent flags; `--preset custom`
copies a base level and applies only the explicit overrides.

- Data model and resolve: `engine/renderer/include/whale/renderer/QualityPreset.h`
- Implementation: `engine/renderer/src/QualityPreset.cpp`
- Sample integration: `samples/pbr/main.cpp`
- Tests: `tests/unit/renderer/test_quality_preset.cpp`
- Benchmark matrix: `scripts/bench-matrix.ps1`
- Baseline: `docs/bench/preset-matrix.json`

The module is graphics-independent: no RHI, windowing, ImGui or shader headers. The sample maps the
resolved struct onto the existing option fields before any device object is created.

## Knobs

| Field | Meaning | Legal range |
|---|---|---|
| `shadows` | Directional shadow pass | on/off |
| `shadow_cascades` | CSM cascade count | 1-4 |
| `shadow_resolution` | Square CSM depth extent | 256-4096 |
| `taa` | Temporal antialiasing | on/off |
| `rivet` | Temporal upscale; replaces TAA | on/off |
| `rivet_scale` | Output / internal extent (2.0 = half-resolution scene) | 1-4 |
| `glint` | Probe GI | on/off |
| `glint_rays` | Rays per probe update | 8-256 |
| `glint_probe_budget` | Probes retraced per frame | 1-65536 |
| `strata` | Virtual-geometry cluster path | on/off |
| `strata_error_px` | Cluster cut error; smaller is more expensive | 0.01-64 |
| `umbra` | Paged shadow atlas | on/off |
| `umbra_pages` | Physical depth pages | 64-4096 |
| `ember` | GPU particle demo | on/off |
| `ember_light_budget` | Additive particle light draws | 0-1024 |
| `bloom` | Dual-filter bloom | on/off |
| `ssao` | Screen-space ambient occlusion | on/off |
| `ssr` | Screen-space reflections | on/off |
| `volumetric_fog` | Froxel fog volume | on/off |
| `deferred` | Deferred GBuffer path (required by Glint) | on/off |
| `render_scale` | Scene scale when Rivet is off | 0.25-1.0 |

PCSS is an opt-in receiver filter (`--shadow-pcss`) and is deliberately not owned
by a preset: the preset controls cascade count and resolution, while PCSS tap
counts stay an explicit quality/performance choice.

## Built-ins

| Knob | Low | Medium | High | Ultra |
|---|---|---|---|---|
| Shadows | 1 x 512 | 2 x 1024 | 4 x 2048 | 4 x 4096 |
| Temporal | Rivet 2.00x | Rivet 1.50x | Rivet 1.25x | Rivet 1.00x |
| Effective scene scale | 0.50 | 0.667 | 0.80 | 1.00 |
| Glint | off | off | 32 rays / 128 probes | 32 rays / 128 probes |
| Strata | off | off | 2.0 px | 1.0 px |
| Umbra | off | off | 512 pages | 1024 pages |
| Ember | off | off | budget 32 | budget 64 |
| Bloom | off | on | on | on |
| SSAO | off | off | on | on |
| SSR | off | off | off | off |
| Volumetric fog | off | off | on | on |
| Deferred | off | off | on | on |
| Render scale | 1.00 | 1.00 | 1.00 | 1.00 |
| Cost score | 4,029,000 | 32,033,000 | 256,118,650 | 1,024,124,820 |
| Hash | `b3bc2439` | `421bb6d1` | `fbc167aa` | `61e92154` |

The cost score is a relative work estimate, not milliseconds. `quality_cost_score()` sums shadow
texels (weighted by cascades), temporal resolve, probe rays and budgets, virtual-geometry error,
shadow pages, particle lights and post stages. The unit test asserts `low < medium < high < ultra`.

Rivet owns the resolution ladder. `rivet_scale 2.0` renders the scene at 640x360 for a 1280x720
output, `1.5` at 853x480, `1.25` at 1024x576 and `1.0` at native. Built-ins keep `render_scale` at
1.0; the field is inherited by Custom presets that turn Rivet off.

Ember is a content demo, not a visual-quality tier: it spawns a large spark/ribbon/smoke scene. The
built-ins keep it off and carry an increasing light budget, so `--preset custom --preset-base high
--ember` gets the inherited budget without changing the default frame.

## Override order

1. **Base.** A named preset is copied. `custom` copies `--preset-base` (default `medium`).
2. **Explicit flags.** Every quality-related flag is recorded in a sparse `QualityOverrides` block
   while parsing, so it wins regardless of argument order:
   `--preset high --shadow-resolution 1024` and `--shadow-resolution 1024 --preset high` both
   produce 1024.
3. **Mode pins.** After the preset resolves, existing measurement modes still win:
   `--color-chart` disables bloom/TAA/Rivet/fog, `--bench --scene empty` disables shadows/bloom/TAA/
   auto-exposure, `--deterministic` disables temporal resolve and auto-exposure, and Rivet disables
   TAA because it owns jitter and history.
4. **Rejection.** An unknown preset, an unknown base, or an out-of-range override is logged and the
   sample exits 2. Nothing is silently clamped by the preset resolver.

The sample prints the resolved profile once:

```text
[quality] preset 'high' (high) hash fbc167aa
[quality] shadows=true cascades=4 shadow-res=2048 taa=false rivet=true rivet-scale=1.25 ...
```

The hash is FNV-1a 32 over a fixed-order canonical text with six decimal places for floats, so it is
stable across runs and machines.

## Benchmark matrix

```powershell
# Write the checked-in baseline (median of three 60-frame runs, 10 warm-up frames).
.\scripts\bench-matrix.ps1 -Frames 60 -Warmup 10 -Runs 3

# Run the same matrix and reject a p95 regression.
.\scripts\bench-matrix.ps1 -Frames 60 -Warmup 10 -Runs 3 -Check
```

The script is dependency-free PowerShell. It runs `whale_pbr --bench --scene pbr --preset <name>` at
1280x720 and 1920x1080, parses the existing JSON `summary`, stores CPU/GPU p50/p95 and writes
`docs/bench/preset-matrix.json`. With `-Check` it compares the selected p95 source (GPU when
timestamps are valid, otherwise CPU) against the baseline. A failure requires **both** more than
`-ThresholdPercent` (default 15%) and more than `-AbsoluteToleranceMs` (default 2 ms), which stops
sub-millisecond noise on the fast presets from failing the gate. Exit codes: 0 pass, 1 regression,
2 missing baseline/executable.

Files from the last run are under `build/bench-matrix/`; `-Check` writes
`build/bench-matrix/preset-matrix-check.json` and never overwrites the baseline.

### Measured matrix

Windows x64, Debug build (assertions and validation off via `--no-validation`), Intel UHD Graphics,
driver 0.405.1667, 60 measured frames after 10 warm-up, median of three runs. These are harness
numbers from an unoptimized build, not release budgets.

| Preset | Resolution | CPU p50 | CPU p95 | GPU p50 | GPU p95 |
|---|---|---:|---:|---:|---:|
| low | 1280x720 | 16.57 ms | 17.03 ms | 9.67 ms | 10.72 ms |
| low | 1920x1080 | 26.20 ms | 29.99 ms | 25.29 ms | 29.45 ms |
| medium | 1280x720 | 16.57 ms | 17.17 ms | 12.76 ms | 15.44 ms |
| medium | 1920x1080 | 32.39 ms | 34.80 ms | 31.49 ms | 34.78 ms |
| high | 1280x720 | 25.17 ms | 28.18 ms | 24.98 ms | 27.76 ms |
| high | 1920x1080 | 56.63 ms | 63.76 ms | 56.05 ms | 62.42 ms |
| ultra | 1280x720 | 33.75 ms | 37.64 ms | 33.78 ms | 37.12 ms |
| ultra | 1920x1080 | 78.47 ms | 94.04 ms | 77.89 ms | 93.51 ms |

`-Check` at the same settings passed all eight rows. CPU p50 for low/medium sits at 16.6 ms
because FIFO presentation quantizes them to the 60 Hz refresh; GPU p95 is the useful cost signal.

## Captures

One headless 1280x720 frame per preset, written through `golden::write_png`, 60 fixed 60 Hz frames
so temporal history settles:

```powershell
build/windows-x64/bin/whale_pbr.exe --preset low --headless --width 1280 --height 720 `
  --frames 60 --dump-frame docs/screenshots/preset-low.png --no-validation
```

| Capture | File |
|---|---|
| Low | `docs/screenshots/preset-low.png` |
| Medium | `docs/screenshots/preset-medium.png` |
| High | `docs/screenshots/preset-high.png` |
| Ultra | `docs/screenshots/preset-ultra.png` |

Low is visibly softer because the scene renders at half resolution and Rivet reconstructs it.
Medium uses 0.667x, high 0.80x and ultra native.

## Default path

With no `--preset`, the preset block is skipped. The three new option fields default to the values
that were previously literals: `render_scale = 1.0`, `glint_probe_budget = 256` (the previous
`GlintVolume` default) and `ember_light_budget = 64` (the previous `EmberSettings` default).

Checked against a build of the pre-change commit (`d99e510`) at 1280x720 and 60 headless frames with
`--no-taa --no-auto-exposure`: both PNGs have SHA-256
`5CB62EB8E30D4268BB712DF0C877567909CE4E4531B819307274F95877B807B7` (byte-identical). With TAA
enabled the same two runs differ only in the animated character region by temporal history noise, a
difference that also appears between two runs of the same build.

## Limitations and risks

- **No PCSS.** The receiver has no contact-hardening sampler, so there is no shadow sample count to
  scale. Adding PCSS is a separate renderer lane.
- **Glint cap in Ultra.** Raising Glint to 64 rays / 256 probes produced a localized shadow-region
  artifact in the 720p PBR frame. Ultra keeps the verified 32 / 128 setting; higher values remain
  available to Custom but are not a shipped preset.
- **SSR is custom-only.** Enabling SSR in the same frame showed a localized trace artifact near the
  blue cube, so no built-in turns it on. The knob remains in the profile and the sample wiring.
- **Ember changes content.** The built-ins do not opt into the particle showcase. This keeps the
  quality ladder about image quality and keeps the high/ultra frames comparable to low/medium.
- **Non-Rivet downscale.** The sample's non-temporal `render_scale` below 1.0 did not present a
  correct image in this build; built-ins therefore use the Rivet ladder. `render_scale` remains
  available to Custom with Rivet off and is documented as such.
- **Benchmark variance.** The 60-frame runs are short by benchmark standards. The script's
  `-Runs` median and the 2 ms absolute floor absorb most of it; release budgets still need longer
  runs on an idle machine.

## Resources read

Contracts only. No reference code, identifiers, byte layouts, asset formats or shader text were
copied. The design notes were written first and the implementation was made from those notes plus
the existing project APIs; this is a two-room split for the engine-scalability reference.

| Path | Lines | What was taken |
|---|---|---|
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Config\BaseScalability.ini` | 39-110 | Resolution and anti-aliasing groups are ordered quality levels, with screen percentage and temporal quality scaling together. |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Config\BaseScalability.ini` | 132-347 | Shadow groups couple cascade count, maximum resolution and shadow distance; higher groups are monotonic. |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Config\BaseScalability.ini` | 348-553 | Global-illumination groups scale probe/ray work rather than only toggling it. |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Config\BaseScalability.ini` | 604-732, 838-1010 | Post-process and effects groups gate expensive passes per level. |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Source\Runtime\Engine\Private\Scalability.cpp` | 197-260 | A quality group is resolved from thresholds to one integer level, then that level drives a set of independent settings. |
| `C:\Users\Niaow\whale\resources\UnrealEngine\Engine\Source\Runtime\Engine\Private\Scalability.cpp` | 640-730 | Default levels and resolution quality are computed together; the resolution value is a scale, not an enum. |
| `C:\Users\Niaow\whale\resources\godot\servers\rendering\renderer_rd\renderer_scene_render_rd.cpp` | 86-100 | Volumetric fog has an explicit volume size/depth, and GI has an explicit ray-count knob. |
| `C:\Users\Niaow\whale\resources\godot\servers\rendering\renderer_rd\renderer_scene_render_rd.cpp` | 1421-1423 | Shadow atlas size is a runtime scalar used to derive the sampling scale. |
| `C:\Users\Niaow\whale\resources\o3de\Gems\Atom\RPI\Code\Source\RPI.Edit\Shader\ShaderSourceData.cpp` | 33-45 | Data-driven option/settings blocks are declared as versioned contracts with explicit fields. |
| `C:\Users\Niaow\whale\resources\WickedEngine\WickedEngine\wiRenderPath3D.cpp` | 355, 426, 620, 1269 | Feature switches (shadows, temporal AA, screen-space shadows) are read once per frame and select whole passes. |

`resources/` was never staged or modified. `scripts/check-names.ps1` covers the feature-name
policy; none of the reference names are used as whale feature names here.
