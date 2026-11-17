---
title: "Fuzzing and sanitizers"
---
# Fuzzing and sanitizers

`whale_fuzz` is a graphics-independent corpus fuzzer for the CPU-side loaders. It
does not create a window, Vulkan device, or swapchain, and it never reads files
from `assets/` or `resources/`: every corpus seed is generated in memory.

```
fuzz/
  include/whale/fuzz/   Rng, corpus mutator, target registry, crash handler
  src/                deterministic driver, allocation budget, targets
```

The harness is a normal CMake target (`WHALE_BUILD_FUZZ`, on by default) and a
CTest smoke test (`whale_fuzz_smoke`, 10,000 cases). No libFuzzer runtime is
required, but the target API is a plain `span<const u8>` function so the optional
`whale_fuzz_libfuzzer` adapter can be used with `-fsanitize=fuzzer`.

## Targets

| Target | Input | Reader |
| --- | --- | --- |
| `scene` | `WHALES` scene binary | `whale::load_scene` + `save_scene` round-trip |
| `input` | `EPNI` action-map blob | `input::ActionMap::deserialize` + `serialize` |
| `gltf` | GLB (JSON chunk + BIN chunk) | `asset::load_gltf_memory` |
| `cooked-mesh` | `WHLM` `.kmesh` | `asset::parse_cooked_mesh` |
| `cooked-manifest` | `WHLMANIF` manifest | `asset::parse_manifest` |
| `rust-safety-bytes` | cooked containers, all five magics | `whale_safety_audit_bytes` through the C ABI (Rust parsers) |
| `rust-safety-pointer` | invalid FFI argument combinations | `whale_safety_audit_bytes` null/misaligned/oversized rejection |

`cooked-mesh` and `cooked-manifest` are listed by `--list-targets` even when the
asset cooker has not landed in the checkout; they report `unavailable` with the
missing header path and are skipped by `--target all`. When
`engine/asset/include/whale/asset/CookedMesh.h` and `Manifest.h` exist, CMake
defines `WHALE_FUZZ_HAVE_COOKED=1` and both targets are compiled and seeded.

The two `rust-safety-*` targets exist only when the engine was configured with
`WHALE_BUILD_RUST_SAFETY=ON` (the Corrosion bridge); CMake then defines
`WHALE_FUZZ_HAVE_RUST_SAFETY=1` and links the Rust staticlib into `whale_fuzz`.
They fuzz the FFI boundary itself rather than duplicating the Rust parser
tests: `rust-safety-bytes` asserts every mutated container reaches a verdict
in `{ok, invalid, io-error}` and never the panic status, and that the report
layout probe (`version`/`size`) stays stable; `rust-safety-pointer` asserts
null reports, null inputs, oversized lengths and empty inputs are rejected with
the documented negative statuses before any dereference. A panic caught by
`catch_unwind` is reported as a harness finding, not silently tolerated.

`gltf` is always available. If `whale_asset` is built (graphics enabled, or a
future graphics-independent asset target), the harness links it. Otherwise the
fuzz CMake target compiles `engine/asset/src/Gltf.cpp` and
`engine/asset/src/cgltf_impl.cpp` directly, fetching the same pinned cgltf
v1.14. `Image.cpp`/stb are not needed and are not built.

## Running

```sh
# Build and run the CTest smoke test
cmake -S . -B build/fuzz -G Ninja \
  -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF -DWHALE_BUILD_SCRIPTING=OFF \
  -DWHALE_BUILD_FUZZ=ON
cmake --build build/fuzz --target whale_fuzz
ctest --test-dir build/fuzz -R whale_fuzz_smoke --output-on-failure

# Longer deterministic run
./build/fuzz/bin/whale_fuzz --target all --iterations 500000 --seed 42

# Focus one parser
./build/fuzz/bin/whale_fuzz --target gltf --iterations 1000000 --seed 7

# Reproduce a saved input
./build/fuzz/bin/whale_fuzz --target scene --replay fuzz-artifacts/crash-...bin
```

`--iterations` is the total across selected targets; cases are assigned
round-robin. Target selection and all mutation decisions derive from
`--seed` and the iteration index, so the same build configuration and seed
produce the same cases. The corpus ring is updated only by accepted inputs, so
the run is deterministic but adaptive.

Artifacts are written under `--artifacts` (default `fuzz-artifacts`):

- `crash-<target>-<iteration>-<case_seed>.bin` and `.txt` for OOM, allocation
  budget violations, and harness-detected exceptions;
- `last-<target>.bin` and `.txt` after a normal run;
- on a fatal signal, the crash handler writes the live input bytes to
  `last-<target>.bin` before terminating (so the artifact is the crashing case).

`--memory-limit-mb` installs a process-wide `operator new` budget (default
256 MiB). A single huge reserve fails with `std::bad_alloc`, is recorded as a
finding, and the loop continues. Use `--fail-fast` to stop at the first finding.
`--no-save-last` skips the post-run snapshot; crash snapshots are still written.

## Corpus generation and mutation

Each target supplies two or more valid seeds:

- `scene`: minimal single entity and a nested hierarchy with transforms, names,
  a visibility tag, and a renderable component;
- `input`: the built-in gameplay map plus a custom axis action, modifier
  binding, and chord;
- `gltf`: static triangle and skinned, animated, two-bone GLB;
- cooked targets: a triangle mesh and a one-asset manifest.

Every case is either a 1-8 operation mutation of a corpus entry (85%) or a
structure-aware random case (15%). Mutation operators are:

- bit flip, byte overwrite (ASCII-heavy or random), zero range, copy range;
- little-endian boundary write at a format site or random offset (`0`, `1`,
  `size`, `size±1`, `INT_MAX`, `UINT_MAX`, `INT64_MAX`, `UINT64_MAX`, ...);
- insert random bytes, erase, duplicate, splice a slice from another corpus
  entry, truncate to `0`, `size/2`, `size-1`, or a site offset.

Site offsets are hints collected from format headers and, for GLB, from JSON
keys such as `count`, `byteLength`, `byteOffset`, `componentType`, `mode`,
`material`, `indices`, `POSITION`, `JOINTS_0`, `WEIGHTS_0`,
`interpolation`, and `path`. The mutator clamps every write to the current
buffer and to `--max-input`.

## Reference sources used to choose mutations

The mutation set was designed after reading these concrete sources. None of
their code is copied; only failure-boundary observations are used.

| Source | Concrete fact used |
| --- | --- |
| `resources/godot/core/io/resource_loader.cpp` (loader loop, lines 290-333) | Loaders are tried in order and a missing/unrecognized resource returns `ERR_FILE_NOT_FOUND` / `ERR_FILE_UNRECOGNIZED` rather than a partial object, so missing files and wrong type hints must stay rejections. |
| `resources/godot/core/io/resource_format_binary.cpp` (format constants lines 92-99; bounds checks lines 386-469) | Binary resources carry a version word; internal/external resource indices are bounds-checked and variant decode failures map to `ERR_FILE_CORRUPT`. This motivated version and index/count mutations. |
| `resources/godot/editor/import/resource_importer_image.cpp` (lines 71-93) | The importer trusts `FileAccess::get_length()` and copies that many bytes after a `GDIM` header, making truncation/oversized length the relevant corruption. |
| `resources/kohi/kohi.core/src/serializers/kasset_image_serializer.c` (lines 58-102) | Deserialization rejects null/zero size, bad magic, wrong type, `data_block_size + sizeof(header) != size`, and newer versions before allocating pixels. Seeds mutate exactly those fields. |
| `resources/kohi/kohi.core/src/serializers/kasset_model_serializer.c` (lines 119-218) | The model reader checks magic, then advances section pointers by declared counts and `KASSERT` guards; release builds compile the assertions out. This motivated count/guard/offset mutations. |
| `resources/kohi/kohi.runtime/src/systems/asset_system.c` (config parse lines 70-85; deserialize call sites 371, 431, 575) | Asset/config deserializers take `(size, bytes)` and propagate `false`; a failed config parse aborts setup rather than continuing with partial state. |
| `resources/kohi/kohi.tools/src/kasset_importer.c` (lines 60-229) | The importer walks a manifest asset list and returns `false` at several validation points; the fuzzer therefore exercises manifest counts and per-record paths, not just the header. |
| `resources/o3de/Code/Tools/AssetProcessor/AssetBuilder/AssetBuilderComponent.cpp` (serialization/result lines 1045-1098) | A job request that cannot be deserialized returns `false`; `UpdateResultCode` converts a nominally successful job to `ProcessJobResult_Failed` when `failOnError` and the error count is non-zero. Validation must be explicit and failures must be reported. |
| `resources/B3DFramework/Source/Engine/Core/Importer/B3DImporter.cpp` (dispatch lines 36-80; `PrepareForImport` lines 147-169) | Import is selected by extension or magic number; missing files, unknown importers, and mismatched option types return an empty handle instead of throwing. Magic/extension and option mismatches are corpus mutations. |

Notes on paths that did not exist:

- `resources/kohi/kohi.runtime/src/assets/*` does not exist. I used
  `resources/kohi/kohi.core/src/serializers/kasset_image_serializer.c`,
  `kasset_model_serializer.c`, and
  `resources/kohi/kohi.runtime/src/systems/asset_system.c` instead.
- `resources/o3de/Code/Tools/AssetProcessor/AssetBuilder/Tests/AssetBuilderApplicationTests.cpp`
  does not exist. I used
  `resources/o3de/Code/Tools/AssetProcessor/AssetBuilder/AssetBuilderComponent.cpp`
  instead.
- `resources/godot/editor/import/*` exists; I read `resource_importer_image.cpp`.
- `resources/B3DFramework/AGENTS.md` asked readers to follow `CLAUDE.md`; I read
  `resources/B3DFramework/CLAUDE.md` before reading its importer. No files under
  `resources/` were modified.

## AddressSanitizer / UndefinedBehaviorSanitizer

Clang or GCC on Linux/macOS/WSL (recommended for UBSan):

```sh
cmake -S . -B build/fuzz-asan -G Ninja \
  -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF -DWHALE_BUILD_SCRIPTING=OFF \
  -DWHALE_BUILD_FUZZ=ON -DCMAKE_BUILD_TYPE=RelWithDebInfo \
  -DCMAKE_CXX_FLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer -g" \
  -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=address,undefined"
cmake --build build/fuzz-asan --target whale_fuzz
ASAN_OPTIONS=detect_leaks=0:abort_on_error=1:strict_string_checks=1 \
UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 \
  ./build/fuzz-asan/bin/whale_fuzz --target all --iterations 200000 --seed 1
```

`detect_leaks=0` is intentional: artifacts and the corpus ring are process
lifetime state, and LeakSanitizer is not useful for a fuzzer that is expected
to be killed or aborted.

MSVC on Windows (AddressSanitizer only; MSVC has no UBSan):

```powershell
cmake -S . -B build/fuzz-asan -G Ninja `
  -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF -DWHALE_BUILD_SCRIPTING=OFF `
  -DWHALE_BUILD_FUZZ=ON -DCMAKE_BUILD_TYPE=RelWithDebInfo `
  -DCMAKE_CXX_FLAGS="/fsanitize=address /Zi" `
  -DCMAKE_EXE_LINKER_FLAGS="/INCREMENTAL:NO"
cmake --build build/fuzz-asan --target whale_fuzz
$env:ASAN_OPTIONS = "detect_leaks=0:abort_on_error=1"
.\build\fuzz-asan\bin\whale_fuzz.exe --target all --iterations 200000 --seed 1
```

With clang-cl use `-fsanitize=address` in `CMAKE_CXX_FLAGS` and the matching
`clang_rt.asan_dynamic-x86_64.dll` must be on `PATH` (for example
`C:\Program Files\LLVM\lib\clang\<version>\lib\windows`). Use WSL or a Linux
container for UBSan; do not mix an ASan-built `whale_fuzz` with a non-ASan engine
static library. Clang's standalone UBSan runtime is not linkable on Windows
without extra debug/symbol libraries, so this project treats UBSan as a
Linux/WSL/macOS check.

The preset-based CI jobs (`linux-asan`, `linux-tsan`, `windows-asan`) and the
default/perf test split are documented in [testing](/whale-website/testing/).

The custom `--memory-limit-mb` budget tracks `operator new`, not ASan's virtual
address reservations or `malloc` calls made by third-party C code. It is a
deterministic guard against a single absurd `std::vector` reserve, not an OS
RSS limit. The budget is compiled out when AddressSanitizer is detected because
ASan supplies its own global `new`/`delete` interceptors; use an OS/container
limit for ASan runs. For hard process limits use a container, job object, or
`ulimit`.

## libFuzzer

The optional adapter avoids duplicating target code:

```sh
cmake -S . -B build/fuzz-libfuzzer -G Ninja \
  -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF -DWHALE_BUILD_SCRIPTING=OFF \
  -DWHALE_BUILD_FUZZ=ON -DWHALE_FUZZ_LIBFUZZER=ON \
  -DCMAKE_CXX_FLAGS="-fsanitize=fuzzer,address -fno-omit-frame-pointer -g" \
  -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=fuzzer,address"
cmake --build build/fuzz-libfuzzer --target whale_fuzz_libfuzzer
WHALE_FUZZ_TARGET=gltf WHALE_FUZZ_MEMORY_MB=512 \
  ./build/fuzz-libfuzzer/bin/whale_fuzz_libfuzzer -max_total_time=60
```

`WHALE_FUZZ_TARGET` defaults to the compile definition
`WHALE_FUZZ_LIBFUZZER_TARGET` (`"scene"`). Supply your own seed corpus directory
if desired; this repository intentionally commits no binary corpus.

## Limitations

- `cooked-mesh` and `cooked-manifest` are compiled out until the asset cooker
  headers land in this checkout. They are not silently skipped: the target list
  and `--target all` report the missing dependency.
- Hangs are not preempted. A single parser call that loops forever needs an
  external timeout (CTest sets 300 s for the smoke test).
- The corpus is an in-memory accepted-input ring; it is not saved between runs.
  A crashing input is persisted, but broader coverage corpora are not.
- There is no coverage instrumentation in the deterministic driver. That is
  deliberate so the plain build has no compiler-runtime dependency; use the
  libFuzzer adapter when coverage guidance is wanted.
- `gltf` uses `load_gltf_memory`, so external `.bin`/image URIs are rejected by
  design and any input containing the literal `"uri"` token is rejected before
  parsing. This also prevents the fuzzer from being steered into local file
  reads. The path-based `load_gltf` still supports external buffers.
- Determinism is per target set and build configuration. If cooked targets or
  the graphics-side asset target become available, `--target all` distributes
  iterations over more targets.
