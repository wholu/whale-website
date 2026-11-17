---
title: "Testing and CI"
---
# Testing and CI

The default test run is load-independent. A green `ctest` means the code
behaved, not that the machine happened to be idle.

## Default run vs the perf gate

`whale_tests` contains both deterministic checks and a small number of wall-clock
budgets. Only the deterministic checks run by default:

```sh
cmake --build --preset windows-x64
ctest --preset windows-x64          # correctness only
```

Wall-clock budgets are behind `WHALE_PERF_TESTS`. Enable them for one run with a
flag, or for a build with the CMake option:

```sh
# One run, no reconfigure. --no-perf forces the gate off.
./build/windows-x64/bin/whale_tests --perf
WHALE_PERF_TESTS=1 ctest --preset windows-x64 -R '^whale_tests$'

# A build whose default is "perf on".
cmake --preset windows-x64 -DWHALE_PERF_TESTS=ON
```

Precedence is CLI (`--perf`/`--no-perf`) over `WHALE_PERF_TESTS` over the build
default. `whale_tests` prints `perf gate: on|off` before the first test, and every
skipped timing check prints a `SKIP perf:` line naming itself. A skipped budget
is never silent.

Gated checks (all keep their deterministic assertions always on):

| Test case | Deterministic checks kept |
|---|---|
| `motion_editor_search_10k_frames_under_budget` | KD-tree build and query validity |
| `cloth_5k_cape_perf_budget` | vertex/pin counts and max-stretch bound |
| `facet_two_hundred_widgets_stay_within_frame_budget` | layout settles, no dirty layout |
| `audio_graph_cpu_budget_32_voices` | 32 active voices |
| `audio_convolution_hrtf_cpu_budget` | convolution and HRTF output is finite |
| `particle_budget_ten_thousand_cpu_frame` | active count, deterministic state hash, packet size |
| `sprout_streaming_frame_budget` | per-tick commit cap, residency, configured budget |
| `gpu_skin_cpu_skinning_cost` | skinning output is finite (GPU lane only) |

Glint's `glint_adaptive_ray_budget_respects_cap` and the post-stack/MSAA
"budget" tests are deterministic caps, not timings, and stay in the default run.
The Glint surface retire test reports `ms/frame` but asserts only allocation and
retirement invariants.

## Skipped tests

A skip is not a pass. `GpuContext::skip()` and every device/capability skip path increment a
suite-wide GPU skip counter and print one `SKIP` line per case; the summary reports
`N skipped (M GPU)`. GPU CI sets `WHALE_REQUIRE_GPU=1`, which makes any GPU skip fail the run.
The Linux graphics job selects the software Vulkan ICD and runs CTest under `xvfb-run` so the
device exists before the tests start; a missing device therefore fails the job instead of
silently reducing coverage. The Windows job probes `vulkaninfo` and sets the variable to `1`
only when a device is present; otherwise it sets `0`, so skips stay visible but do not fail a
runner that cannot expose a device.

## CTest serialization

`whale_tests` is registered with `RUN_SERIAL TRUE`. The suite is one process that
holds the process-wide GPU test lock, writes plugin/cook/pak fixtures in the
build tree, and owns the wall-clock measurements when the perf gate is on.
`ctest -j` must not place a second job beside it or host contention becomes a
test failure. The same property is set on the heavy end-to-end tests:

- `whale_tests`
- `whale_bench_smoke` (GPU)
- `whale_cook_repro`, `whale_cook_texture_repro`
- every `whale_pak_*` fixture

`RUN_SERIAL` is per CTest invocation. Separate lane builds can still run
`whale_tests` at the same time; that case is handled by the exclusive GPU file
lock in `tests/unit/rhi/gpu_test_context.h`, which serializes GPU device
creation across processes.

## Sanitizer jobs

| Job | Preset | Scope | Blocking |
|---|---|---|---|
| `asan+ubsan / linux-x64` | `linux-asan` | ASan + UBSan, headless | yes |
| `tsan / linux-x64` | `linux-tsan` | ThreadSanitizer, headless | no (best effort) |
| `asan / windows-x64` | `windows-asan` | ASan only (no UBSan runtime on Windows) | yes when the probe passes |

`WHALE_SANITIZE` and `WHALE_SANITIZE_THREAD` cannot be combined: ASan and TSan
instrument incompatible runtimes. Both jobs probe the runtime before
configuring. A missing runtime prints a warning and skips; once the probe
passes, a sanitizer failure fails the job.

ASan and UBSan halt on the first report (`-fno-sanitize-recover=all` on
Linux). TSan is advisory because third-party code (Jolt, miniaudio, SDL) can
report races outside this repository's control; triage a report before deciding
whether it is an engine bug.

## Running a subset, and isolating a GPU area

`whale_tests` selects cases three ways: `--filter <substring>` for a quick area, `--list` to print
`name<TAB>file` for every registered case (and exit), and `--filter-file <path>` to run exactly the
cases named in a file. The list form exists because a substring filter overlaps areas
(`renderer` matches a `rhi` case with `renderer` in its name), and because a test runner needs an
exact case set to re-run an area in a fresh process.

`--filter-file` refuses a list it cannot fully resolve: a name that is no longer registered exits
with status 2 and prints how many were missing. A renamed case must not silently drop out of a
rerun and leave the area looking clean.

## A GPU failure that is not a regression

The suite runs in one process. On the Intel UHD driver this project validates on, a device-level
failure inside one GPU file makes the GPU files after it fail too - a moving set of twenty-odd
red cases with no common cause, hiding any real regression among them. `scripts/run-suite.ps1`
turns that into a verdict instead of a guess:

1. run the whole suite exactly as CI does;
2. map every failing case to its area through `--list`;
3. re-run each affected area alone, in a fresh process, with `--filter-file`;
4. report, per area, `real` or `clean-in-isolation` (`crash` when a rerun dies).

The exit code is 0 when every failure was clean alone - a cascade - and the script says so in
words on stdout; the JSON summary under `build/<preset>/verify/suite-summary.json` keeps the raw
full-suite numbers so a cascade is never quietly reported as a pass. A crash is never forgiven:
it names the case the process died in.

```powershell
scripts/run-suite.ps1                        # full suite, then isolate whatever failed
scripts/run-suite.ps1 -NoRerun               # raw result only
scripts/run-suite.ps1 -Filter renderer       # narrower starting point
```

## Flake policy

- CI does not retry tests. `until-pass` would turn a real failure into a green
  run.
- A timing budget failure with the perf gate on is a performance regression or
  an overloaded host. Re-run with `--perf` alone to tell the two apart. It is
  never a reason to retry the default suite.
- A deterministic failure is a bug, even if it happens once.
- Use `scripts/test-repeat.ps1` to reproduce a suspected load flake:

```powershell
# Run the suite three times in the default configuration.
scripts/test-repeat.ps1 -Filter '^whale_tests$' -Repeat 3

# Add a background build from another worktree to reproduce host load.
scripts/test-repeat.ps1 -Filter '^whale_tests$' -Repeat 5 `
    -BuildWorktree C:\worktrees\other-lane
```

The script runs one independent `ctest` per iteration, reports the run index,
duration, and every failure, then exits non-zero if any run failed. It is a
diagnostic, not a retry wrapper.

## MCP automation is graphics-free

`whale_mcp_selftest` runs `tools/mcp/selftest.py` (Python standard library only)
with a nonexistent `VK_ICD_FILENAMES` and an empty `DISPLAY`. The dev MCP
server exposes fixed repository commands and must not need a GPU, window or
editor. CI also runs it as the standalone `mcp / headless` job.

## Related references

- `docs/golden-images.md`: optional image-level golden capture and thresholds.
- `docs/fuzzing.md`: corpus fuzzing and the sanitizer build.
- `.github/workflows/ci.yml`: the full job matrix (core, graphics, shaders,
  format, packaging, sanitizers, MCP).
