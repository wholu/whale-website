---
title: "Benchmark harness"
---
# Benchmark harness

M28 turns frame timing into a reproducible measurement. The harness lives in
`engine/profiling` (reporting, thresholds, CSV/JSON) and in the sample's `--bench` mode
(`samples/pbr/main.cpp`). It instruments; it does not add renderer features.

Status: `pbr`, `neutral`, and `empty` are implemented on `whale_pbr`. `neutral` is the portable
same-scene benchmark: six metallic/roughness spheres, three boxes, a checker floor, a fixed
camera, sun and sky, mirrored by `tools/same-scene/export_scene.py` as glTF 2.0. `courtyard`,
`instances-1m`, `ecs-10k`, `physics-1000`, and `audio-100` from the M28 plan need content or
subsystems that this sample does not own; they exit 4 (unsupported) instead of producing a slow
result with a misleading label.

## Build

Benchmark timings are only meaningful from an optimized build with validation off. The
`windows-x64-release` preset is the qualified configuration (`-O3 -DNDEBUG`, validation off by
default). LTO stays opt-in: configure with `-DWHALE_ENABLE_LTO=ON` when evaluating it.

```powershell
cmake --preset windows-x64-release
cmake --build --preset windows-x64-release --parallel 2
```

The default `windows-x64` preset is unoptimized with assertions; numbers from it are smoke-test
numbers, not performance claims. Record the build type: it is in the JSON metadata.

## Run

```powershell
build/windows-x64/bin/whale_pbr --bench --frames 120 --warmup 30 `
  --csv build/bench.csv --json build/bench.json
```

Metadata that the runtime cannot discover is read from two environment variables; set them in the
shell that launches the run:

```powershell
$env:WHALE_BENCH_PRESET = 'windows-x64-release'
$env:WHALE_BENCH_POWER_PLAN = 'Best performance'
```

The 1920x1080 gate is the default extent:

```powershell
build/windows-x64/bin/whale_pbr --bench --scene pbr --width 1920 --height 1080 `
  --quality medium --frames 600 --warmup 120 `
  --csv bench/out/pbr-1080.csv --json bench/out/pbr-1080.json
```

Subtraction baseline:

```powershell
build/windows-x64/bin/whale_pbr --bench --scene empty --width 1920 --height 1080 `
  --frames 600 --warmup 120 `
  --csv bench/out/empty-1080.csv --json bench/out/empty-1080.json
```

### `whale_game`

`whale_game` records the same schema for the courtyard game. `--bench` reinterprets `--frames` as the
measured count (default 300) and adds `--warmup` frames (default 30) plus two retire frames:

```powershell
build/windows-x64-release/bin/whale_game --bench --width 1280 --height 720 `
  --frames 300 --warmup 30 `
  --csv bench/out/game-720.csv --json bench/out/game-720.json

build/windows-x64-release/bin/whale_game --bench --width 1920 --height 1080 `
  --frames 300 --warmup 30 `
  --csv bench/out/game-1080.csv --json bench/out/game-1080.json
```

Bench runs ignore the user's settings and save slot so resolution scale and spawn are fixed. The
renderer's frame graph is profiled, so `passes` lists shadow/sky/opaque/bloom/tonemap timings. The
CPU summary includes simulation, UI, and the FIFO present wait; the GPU summary is the graph
timestamp scope and is not quantised by the refresh rate. Compare `gpu_ms` for renderer work and
`cpu_ms` for the end-to-end budget.

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `--bench` | off | Enable the harness. |
| `--frames N` | 600 | Measured frames after warm-up. In bench mode this no longer means total frames. |
| `--warmup N` | 120 | Discarded frames. Covers pipeline creation, IBL bake, and shader caches. |
| `--scene pbr\|neutral\|empty` | pbr | `pbr` is the material grid; `neutral` is the portable cross-engine scene (see `docs/same-scene.md`); `empty` drops scene geometry after load. Other M28 scene ids exit 4. |
| `--width` / `--height` | 1920x1080 | Swapchain extent. Use 1280x720 for a faster interactive smoke run. |
| `--quality low\|medium\|high` | medium | Cascades/shadow resolution and bloom/TAA. Low = 2x1024, no bloom/TAA; medium = 4x2048, bloom/TAA; high = 4x4096, bloom/TAA. |
| `--seed N` | 1407 | Recorded in metadata and the scene hash. The current scene is procedural and does not branch on it. |
| `--csv PATH` | none | Per-frame CSV. Parent directories are created. |
| `--json PATH` | none | Summary and metadata JSON. |
| `--baseline PATH` | none | Compare this run against a committed baseline and set the exit code. `--compare` is an alias. |
| `--run-index N` | 0 | Identifies the process in a three-run series. |
| `--label TEXT` | empty | Free-form dashboard label. |
| `--runs N` | 1 | Accepted for CLI compatibility; one process records one run. Invoke the binary N times. |
| `--present MODE` | fifo | Accepted, but the RHI is FIFO-only. Any other value logs a warning and records `fifo`. |
| `--cold-cache` | off | Accepted; there is no PSO cache to clear yet. Cold-start cost is already in `load_ms`. |
| `--render off` | on | Accepted; there is no CPU-only workload in `whale_pbr`, so `off` exits 4. |

This table describes `whale_pbr`. `whale_game` accepts the artifact flags (`--bench`, `--frames`,
`--warmup`, `--csv`, `--json`, `--baseline`, `--run-index`, `--label`); its scene is always the
courtyard, quality is the sample's fixed medium path, and present mode is FIFO.

Two extra frames are rendered after the measured window so deferred timestamp slots retire. They
are not sampled.

## Output

### CSV

Stable header, one row per measured frame:

```text
frame,run,cpu_ms,sim_ms,render_ms,gpu_ms,gpu_valid,draws,instances,triangles,vram_mb,pso_creates,pso_compile_ms
```

`gpu_valid` is 0 when timestamps are unavailable or that frame's deferred result had not retired.
Floating-point fields are written with the stream default; the JSON is the diff-friendly form.

### JSON

`schema` is `1`. Keys are emitted in a fixed order so two runs differ only in values.

- `meta`: ISO date (no time of day), git commit, build type, compiler, preset, scene, quality,
  present mode, label, extent, seed, run index, scene hash, adapter, driver, driver info,
  vendor/device ids, Vulkan API version, OS, power plan, GPU-timing availability.
- `summary`: requested/warm-up/measured frame counts; `cpu_ms`, `sim_ms`, `render_ms`, `gpu_ms`
  as `{count,min,p50,p95,p99,max,mean}`; `gpu_valid`/`gpu_frames`; stutters (frames above
  2x CPU p50); `load_ms`, `first_frame_ms`; peak/steady VRAM; median per-frame draw/instance/
  triangle counters; PSO creates, total/max compile time, and frames that created a pipeline.
- `passes`: per-pass CPU/GPU p50/p95/p99/max from `renderer::Profiler`, gated to the measured
  frame window so warm-up compiles cannot inflate p95/p99. The `graph` scope brackets all passes;
  do not add it to the leaf sum.
- `validity`: `{valid, reasons[]}`. Invalid runs exit 3.

Percentiles are nearest-rank over the exact measured frames (600 frames give six samples at p99).
GPU results are resolved two or more frames late and joined to the recording frame; the two
retire frames above guarantee a value for every measured frame when timestamps work.

## Metrics

| Metric | Definition |
|---|---|
| CPU frame | `steady_clock` from `Device::begin_frame()` entry to `Device::end_frame()` return. Includes command recording and the present call. |
| Simulation | Character animation/state-machine update for the frame; zero when no animated content is loaded. |
| Render | CPU frame minus simulation. Includes graph recording, submission, and present. |
| GPU total | Top-level `graph` timestamp scope, not the sum of nested scopes. |
| GPU pass | End minus begin timestamp per graph pass, resolved by the existing profiler. |
| Draw calls / instances / triangles | Counted in `rhi::CommandList::draw`/`draw_indexed`, including shadow and UI draws. Triangles are `primitive_count / 3 * instances`. |
| VRAM | Sum of live `VkDeviceMemory` allocations made by `Device::create_buffer`/`create_texture`; staging copies and the swapchain are not tracked. |
| PSO hitch | Wall time inside `Device::create_pipeline`, attributed to the requesting frame; a frame that creates any pipeline counts as a hitch frame. |
| Load | Process start to the first completed frame (`load_ms` and `first_frame_ms`). Scene decode, IBL bake, and pipeline creation are inside it. |

## Budgets and regression policy

Use the M28 tables (`resources/.analysis/specs/M28-performance.md` sections 5 and 7). Short form
for UHD 1080p p95 GPU: empty 2.0 ms, pbr-grid 16.7 ms, courtyard 33.3 ms. p99 must not exceed
1.2x the p95 budget. A frame above 2x CPU p50 is a stutter. A pass over budget while the total is
under budget is a warning.

`--baseline` compares only runs with the same scene, extent, quality, build type, adapter, driver,
present mode, seed, and scene hash. Anything else exits 4; nothing is compared across GPUs.

### Measured example

Recorded 2026-10-31 on the verified machine (Windows 11, Intel UHD, Vulkan 1.3.286, driver
32.0.101.5763) with the default unoptimized **Debug** build, 1920x1080, medium, 120 frames after
30 warm-up, median of three idle runs by CPU p50. These are harness-validation numbers, **not**
budget results: this build has assertions and validation on and runs at `-O0`.

| Scene | CPU p50 | CPU p95 | CPU p99 | GPU p50 | GPU p95 | Draws | Triangles | VRAM | Load |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `pbr` | 27.4 ms | 33.3 ms | 41.2 ms | 26.7 ms | 31.5 ms | 304 | 565,714 | 188 MB | 2.3 s |
| `empty` | 16.6 ms | 17.8 ms | 18.7 ms | 3.1 ms | 3.5 ms | 2 | 2 | 166 MB | 2.1 s |

A Release build removes validation, assertions, and `-O0`; take the real budget numbers from a
release run on an otherwise idle machine. Even here the three-run spread was CPU p50 27.3-29.6 ms
and GPU p50 26.7-28.8 ms, which is why the policy rejects runs whose p50 moves more than 3% or
whose p99 exceeds 1.2x its p95 budget.

| Metric | Warn | Fail |
|---|---:|---:|
| CPU frame p50/p95/p99 | +5% | +10% |
| Simulation p50/p95/p99 | +5% | +10% |
| GPU p95/p99 (when both runs have timestamps) | +5% | +10% |
| Peak VRAM | +8% | +15% |
| Load / PSO max compile | +10% | +20% |
| Draw calls / instances / triangles | mismatch | mismatch |

Counter mismatches fail even when time improves. A PSO compile above 250 ms also fails. Exit
codes: `0` pass (warnings allowed), `2` regression, `3` invalid current run or unreadable
baseline, `4` unsupported/incomparable configuration.

```powershell
build/windows-x64/bin/whale_pbr --bench --scene pbr --frames 600 --warmup 120 `
  --csv build/current.csv --json build/current.json `
  --baseline bench/baselines/intel-uhd/32.0.101.5763/pbr-1280-720-medium.json
```

Baselines are small committed JSON files produced by the same command, one per configuration:

```text
bench/baselines/<gpu>/<driver>/<scene>-<w>-<h>-<quality>.json
```

Update a baseline only in its own reviewed commit, with the raw JSON and a reason. Do not update
it inside a feature change. A nightly failure opens a `perf-regression` issue with the diff; two
consecutive failures block `main`. A green rerun without code changes marks the first run flaky
and records its variance.

## Same-scene matrix

`docs/bench/same-scene.json` is the Release matrix for the portable neutral scene. It is a
separate baseline from the preset matrix because the content is different. The runner is
`scripts/bench-same-scene.ps1`:

```powershell
# Write the checked-in matrix (median of three runs, 240 measured frames, 60 warm-up).
.\scripts\bench-same-scene.ps1 -Runs 3

# Gate the current build: p95 more than 15% above the checked-in value fails.
.\scripts\bench-same-scene.ps1 -Check

# Also write the 1280x720 still used by the Godot comparison.
.\scripts\bench-same-scene.ps1 -Capture
```

The gate uses GPU p95 when timestamps are valid and CPU p95 otherwise, exactly like the preset
matrix, but has no absolute-millisecond floor: the documented policy is "more than 15% fails".
Every run passes `--validation`, so the recorded times include validation overhead. Compare them
with other same-scene runs, not with the validation-off preset matrix. Exit codes: `0` pass,
`1` regression or capture failure, `2` missing baseline/executable.

The scene definition, glTF export, Godot capture and image comparison are documented in
`docs/same-scene.md`. Image metrics are reported as evidence only; the gate is the p95
threshold.

## CI

`ctest --preset windows-x64` registers:

- `whale_bench_smoke`: `whale_pbr --bench --scene empty --frames 60 --warmup 5 --width 320 --height 180
  --quality low --no-validation` into `build/bench-smoke/`.
- `whale_bench_smoke_check`: parses the JSON, asserts schema, 60 frames, and CPU p50 > 0, and checks
  the CSV header/rows.

The smoke test is registered only when `WHALE_BUILD_SAMPLES` and `WHALE_BUILD_GRAPHICS` are on. It
skips (CTest `SKIP_RETURN_CODE 4`) when no Vulkan device exists. With `WHALE_BUILD_GRAPHICS=OFF`
neither the sample nor the smoke test is configured; the profiling unit tests still run. Never
gate on time in CI: software Vulkan (lavapipe/SwiftShader) is valid for correctness, not
performance.

## Caveats

- **FIFO presentation is hard-coded.** Every result is quantised to the refresh rate; present
  mode experiments need the RHI change tracked by M28, not this harness.
- **GPU total is the graph scope.** With timestamps unavailable it is zero and `gpu_valid` is 0;
  the run is still valid for CPU and counter work, but cannot satisfy a GPU gate.
- **VRAM is a tracked estimate**, not driver-reported. It excludes swapchain images, staging
  copies, descriptor pools, and driver overhead, so compare like with like.
- **`empty` is not literally clear-only**: it keeps the sky, exposure, and tonemap chain and
  removes scene geometry. Use it as the subtraction baseline for this sample.
- **Thermals and power plans dominate** on a 15 W i3-N305. Run plugged in, on "Best performance",
  unattended, and reject runs whose p50 drifts more than 3%. Record `WHALE_BENCH_POWER_PLAN` and
  `WHALE_BENCH_PRESET` in the environment; they are copied into `meta`.
- **Scene content is fixed** at the sample's 7x7 grid, ground, boxes, and skinned character.
  `--seed` is recorded but does not currently change generation.
- **Cold PSO/cache behaviour** is not separable yet; `--cold-cache` is accepted but has no cache
  to remove. `load_ms` is the honest cold-start proxy.
