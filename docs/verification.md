---
title: "Current-tree verification matrix"
---
# Current-tree verification matrix

One table to answer "does the tree still render every lane correctly, and are the
opt-in paths still byte-exact when they are off". Every row is a deterministic run
of `whale_pbr` with a fixed frame count, resolution and seed-free clock
(`--headless --deterministic --frames 6 --width 256 --height 144 --dump-frame`),
so the MD5 is a regression lock: change the renderer and a row must either stay
identical (off state, or a path that is meant to be pixel-equivalent) or be
re-measured on purpose.

Hardware for the numbers below: Intel UHD integrated GPU (Vulkan 1.2, no hardware
ray tracing), Windows x64 debug build (`build/windows-x64-fast`). `issues` counts
`VUID`, `device lost`, `vkDestroyDevice` leaks and fatal asserts in the log.

## Scene A: `--lux --rivet --rivet-ghost`

| Configuration | MD5 | Issues |
| --- | --- | --- |
| base | `700481bf9426bce115b62071fec1393d` | 0 |
| `--deferred` | `700481bf9426bce115b62071fec1393d` | 0 |
| `--glint-diffuse` | `dee1fce234db3f3b464900245f257761` | 0 |
| `--glint-diffuse --glint-bounce2 --glint-bounce2-gain 1.0` | `15db8a0230a53a7ee68ee03a938fa2c3` | 0 |
| + `--glint-near-field` | `3c14ff1ae94f4dd49f1be7c48631264f` | 0 |
| + `--glint-near-field --glint-near-field-depth` | `ef08811e7d6dcedef787d040fca4a36b` | 0 |
| `--glint-diffuse --glint-local-lights` | `cad6a1cecb433bc3d7283a08a97f8c08` | 0 |
| + `--glint-local-shadows` | `ce5cf2cba70bfe38c956db0fa6bee7ec` | 0 |
| `--strata` | `50f1def2d171f6a7f85c4a8f85245438` | 0 |
| `--strata --strata-hzb` | `50f1def2d171f6a7f85c4a8f85245438` | 0 |
| `--strata --strata-pages --strata-geometry-pages` | `3bfb82e13ea9645b849ef62621da5964` | 0 |
| `--strata --strata-pages --strata-geometry-pages --strata-instances 8` | `86c759fa302fab8afbc5bff7982636d9` | 0 |
| `--ssr --ssr-hiz` | `3bf6c5ddf677ab6c9ff28a53fe6331a8` | 0 |

Notes:

- `--deferred` matches the base frame in this scene: the forward and deferred
  paths shade the same materials with the same lighting, so identical pixels are
  the expected result, not a missing flag.
- `--strata --strata-hzb` matches `--strata`: the pyramid removes work, not
  pixels. When occlusion starts hiding a visible cluster the repair pass pulls it
  back, which is exactly what the pixel equality asserts.
- The GPU ray tracing lane cannot be exercised here: the device reports
  `ray tracing: build=false ray_query=false`, so `RayTracingPass` stays
  unavailable and there is no row for it on this machine.

## Scene B: `--courtyard --deferred`

| Configuration | MD5 | Issues |
| --- | --- | --- |
| base | `72a5df772ec8fbbbdb9bf7fc76dbc397` | 0 |
| + `--strata --strata-hzb` | `72a5df772ec8fbbbdb9bf7fc76dbc397` | 0 |
| + `--glint-diffuse` | `c405a0a315422afee1b24b0a547a324c` | 0 |
| + `--glint-bounce2 --glint-near-field` | `91bda0e694e2204d0123cc62c5f2df85` | 0 |
| + `--glint-near-field-depth` | `591e88bbef82cf748cb547e48b29ea42` | 0 |

`--courtyard` without `--deferred` renders the default forward scene, which is why
the courtyard rows above all carry `--deferred`; the glint surface cache only
feeds the deferred diffuse stage.

## Scene C: forward opaque, GPU-driven batch (`--scene-cull`)

| Configuration | MD5 | Issues |
| --- | --- | --- |
| `--scene neutral` | `ebee4f01869a9073533d921640084065` | 0 |
| `--scene neutral --bindless` | `ebee4f01869a9073533d921640084065` | 0 |
| `--scene neutral --scene-cull` | `ebee4f01869a9073533d921640084065` | 0 |
| `--courtyard` (forward) | `7ba9e50f5c036ac82f320c04182dbf4c` | 0 |
| `--courtyard --bindless` | `7ba9e50f5c036ac82f320c04182dbf4c` | 0 |
| `--courtyard --scene-cull` | `7ba9e50f5c036ac82f320c04182dbf4c` | 0 |
| Scene A base (deferred) | `700481bf9426bce115b62071fec1393d` | 0 |
| Scene A base + `--scene-cull` (deferred, 55 of 56 items in one indirect call) | `700481bf9426bce115b62071fec1393d` | 0 |
| Scene A base + `--scene-cull --cache-cascades` (cascade cuts and draws agree per layer) | `700481bf9426bce115b62071fec1393d` | 0 |
| `--courtyard --scene neutral` | `ca19855006efc9bbe551b581e191e396` | 0 |
| `--courtyard --scene neutral --scene-cull` (non-casting plane excluded from the cascade batch) | `ca19855006efc9bbe551b581e191e396` | 0 |

`--scene-cull` draws 10 of 10 items through one `vkCmdDrawIndexedIndirectCount` on
`--scene neutral` and 3 of 4 on `--courtyard`, yet both frames are byte-identical to
the same scene without the flag. Two equalities are asserted here, not one: the
indirect path must match the per-item path, and `--bindless` (which `--scene-cull`
requests for the per-item texture array) must match the per-material path. Rows
marked deferred are `--lux`/`--courtyard --deferred`: since lane E7b the deferred GBuffer
draws the batch too (`gbuffer_batch.frag.spv` plus the set-8 material rows), so the
flag is live in both paths and the deferred frame is the base frame as well.

## Scene D: cached shadow cascades (`--cache-cascades`, lane E3)

| Configuration | MD5 | Issues |
| --- | --- | --- |
| `--scene neutral` | `ebee4f01869a9073533d921640084065` | 0 |
| `--scene neutral --cache-cascades` | `ebee4f01869a9073533d921640084065` | 0 |
| Scene A base (see below) | `700481bf9426bce115b62071fec1393d` | 0 |
| Scene A base + `--cache-cascades` | `700481bf9426bce115b62071fec1393d` | 0 |
| `--scene neutral --glint-world-motion 0.5` | `e73de7b81e68f4a36370cd6adec04c77` | 0 |
| + `--cache-cascades` | `e73de7b81e68f4a36370cd6adec04c77` | 0 |

The rows are identical in every pair because the cache only removes redraws: on `--scene neutral` it
reuses all four cascades from the second frame on, and on a moving camera it re-renders all four. The
character scene reuses nothing (an animating skinned caster invalidates its cascades), which is the
expected traffic, not a failure.

## Re-verifying after a change

```bash
B=build/windows-x64-fast/bin/whale_pbr.exe
$B --headless --deterministic --frames 6 --width 256 --height 144 --dump-frame .tmp.png --lux --rivet --rivet-ghost --glint-diffuse --glint-bounce2 --glint-bounce2-gain 1.0 --glint-near-field
md5sum .tmp.png   # 3c14ff1ae94f4dd49f1be7c48631264f, i.e. the "glint+near-field" row
```

Copy a row's flags verbatim: `--glint-near-field` implies the bounce-2 pass but not
`--glint-bounce2-gain 1.0`, so an abbreviated flag list produces a different (also
valid) hash and looks like a moved row.

Rules used when a row moves:

1. Off states and "renders the same, only faster" paths must not move. A moved row
   there is a regression.
2. An opt-in feature that moves its own row must also move every flag-off row by
   nothing, and the new hash has to be re-recorded here with the measurement that
   explains it (docs near the feature: `glint-surfaces.md`, `strata.md`, `lux.md`).
3. A row that stops running, logs a `VUID` or leaks a device object is a failure
   even if the pixels match.

## Format magics and the writer/reader contract

Every binary magic is declared once in `engine/core/include/whale/core/FormatMagic.h`.
Writers and readers refer to a registry entry; the bytes are never spelled at a call
site. This is not style: the magics used to be written four different ways (`{'E','L','N','S'}`
arrays, `0x4D4C4857` integers, `"ELNPAK"` strings and `&[u8; 8]` literals in the Rust
tools), and when the project was renamed the character arrays were invisible to the text
pass. The scene writer kept writing `ELNS` while the reader had moved to `WHALES`, so
every `load_scene` returned false and nothing failed to compile. Two formats also shared
one magic (`WHLS` for both scenes and the strata archive, `WHLP` for the emitter and the
`WHLPAK` prefix).

Two gates keep that from coming back:

| gate | what it asserts |
| --- | --- |
| `tests/unit/core/test_format_magic.cpp` | WHL prefix on every non-legacy entry, width 4 or 8, zero tail, global uniqueness **including** the four-byte-against-eight-byte prefix case, unique names, and the little-endian `u32` view each integer header stores |
| `tests/unit/asset/test_format_round_trip.cpp` | each writer stamps the registry magic and its reader accepts the result (scene, behavior tree, emitter, manifest, strata, pak, delta) |

```bash
B=build/windows-x64-fast/bin/whale_tests.exe
$B --filter format_
```

A new format means one line in `FormatMagic.h`, one registry assertion if the value is
load-bearing, and one round-trip case. Changing an existing magic changes the on-disk
format: bump the version and record it in `cooked-format.md`.

## Running the suite without chasing ghosts

`whale_tests` runs every case in one process. On Intel UHD a device-level failure inside
one GPU file can make the GPU files that follow it fail too, which looks like a dozen
regressions. Before treating a red GPU area as a regression, re-run that area on its own:

```bash
$B --filter lux          # 50 cases
$B --filter deferred_    # 26 cases
$B --filter strate_      # strata software/GPU capture cases
```

A case that fails alone is a real failure; a case that only fails after another GPU file
is a device-state leak worth a note in the lane summary. `scripts/run-suite.ps1` does this
automatically - it runs the suite, maps each failure to its area with `whale_tests --list`, and
re-runs the affected areas alone through `--filter-file`, reporting `real` or
`clean-in-isolation` per area (see `docs/testing.md`, "A GPU failure that is not a regression").
The whole lane still verifies in one command:

```bash
scripts/verify-lane.ps1 -Path . -Configure   # build + unit tests + ctest + captures
```

## Two build failures that are not code failures

Both of these look like compile errors and are neither:

| symptom | cause | fix |
| --- | --- | --- |
| `ninja: error: failed recompaction: Permission denied` during configure | another build in the same `build/` directory is writing `.ninja_log` | let it finish, or use `scripts/build-with-lock.ps1` |
| `MSB3026: Could not copy ... Whale.Gameplay.dll ... locked by "whale_tests.exe"` | a running test process has the managed gameplay assembly loaded, and Windows will not overwrite a mapped DLL | close the test process; the managed deploy cannot be shadowed while the suite runs |

The second one is why a lane cannot rebuild while another lane is running tests from the same
`build/` directory: the C# deploy step is part of `whale_tests`, and it fails before any C++ is
compiled.

A third environment-only failure: `test_diagnostics.cpp` `crash_helper_writes_report_and_dump`
runs a child process that writes a report and a minidump, and asserts `dumps == 1`. Under a full
suite on a loaded machine the dump can be missing even though the report arrived, because the
30 s child budget is spent queueing. It passes in isolation:

```bash
build/windows-x64-fast/bin/whale_tests.exe --filter crash_helper
```

## The VUID that was only a stand-in shader

`test_shadow_pipeline_instanced.cpp` used to borrow `r0_fullscreen.vert` as the depth stage for
both shadow pipelines. That module consumes no vertex input, so the pipeline declared six
attribute locations that no stage read, and the validation layer reported
`Vertex attribute at location N not consumed by vertex shader` on a pipeline that was in fact
correct. The fix is two test-only stages, one per attribute set: `tests/shaders/shadow_item.vert`
consume locations 0 and 2, `tests/shaders/shadow_instanced.vert` consumes those plus the four
model-matrix columns at 6..9. Sharing one module is not possible: a stage that ignores a location
its pipeline declares and a stage that reads a location its pipeline does not declare are the two
halves of the same VUID, and the per-item and instanced pipelines have different attribute sets.
A VUID in this area is worth reading before filtering it: it is usually the test declaring a
contract the shader on the other side does not implement.

## Robustness gates: poisoned input must stay finite

Gameplay code does not feed solvers clean inputs - a transform with a NaN, a truncated asset, a
frame hitch that reports dt=30 s. The rule, encoded as test files rather than reviewer checklist
items, is: a bad input may fail, but it may never crash the process and never leak a non-finite
number into the world it is simulating.

| module | cases | what is pinned |
| --- | --- | --- |
| navigation | `test_navigation_robustness.cpp` | non-finite query positions cannot leak NaN waypoints; an unbuilt mesh is inert; truncated/flipped serialized assets are rejected by the content hash; random points reproduce from a seed; path-setting floors hold; degenerate triangle soups are rejected |
| cloth | `test_cloth_robustness.cpp` | NaN/inf in every solver parameter, collider radius or dt cannot produce a non-finite vertex; `adopt_state` is rejected on wrong sizes; degenerate dt is inert, a 10 s dt is clamped to 1/30 s; `state_hash` replays deterministically |
| scriptvm | `test_scriptvm_fuzz.cpp` | `deserialize_program` survives random bytes and one-byte mutations of a valid image (all rejected by the checksum), and every truncated prefix is rejected - the verifier never sees a half-parsed program |
| game/replay | `test_replay_tape.cpp` | a single changed intent is caught at the exact checkpoint after it; every truncation, a mid-image byte flip, a wrong magic and trailing bytes are rejected with the right diagnosis; a checkpoint for a tick the tape does not contain is refused; the headless run reproduces its own `hash_world_state` |
| audio | `test_audio_convolution_blend.cpp` | empty, over-long, three-channel and all-zero responses are refused and leave the response on air untouched; non-finite samples inside a valid response are sanitised instead of rejecting the room; the fade path runs with `audio_convolution_allocation_count()` unchanged |
| net | `test_net_interest_visibility.cpp`, `test_net_send_rate.cpp` | a wall removes an entity only while it is unknown (a known entity survives it); out-of-radius and always-relevant/owned entities never consume a trace; the budget caps trace cost and the degradation is bit-identical across runs; an update never waits for its first spawn, and a client's own pawn / quest flag is never throttled; with the feature off, the server's output is byte-identical to before |

```bash
B=build/windows-x64-fast/bin/whale_tests.exe
$B --filter navigation_robustness
$B --filter cloth_
$B --filter scriptvm_deserialize
$B --filter audio_blend
$B --filter replay_
$B --filter net
```
