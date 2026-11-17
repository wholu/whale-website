---
title: "Platform, Build, and Tooling Gap Specification"
---
# Platform, Build, and Tooling Gap Specification

Status: design proposal. Owner: release engineering. Last updated: 2026-10-31.

This is the UE4-class platform, build, and tooling plan after MVP. Its P0-P4 waves are
domain-local, not the roadmap's P5. Clean-room only; no UE build system, formats, or code.

## 1. Current build and release inventory

**Presets.** Six Ninja presets exist: `windows-x64`, `headless`, `windows-arm64`,
`linux-x64`, `linux-arm64`, and `macos-universal`. None sets `CMAKE_BUILD_TYPE`, so a plain
configure is unoptimized with assertions and validation. macOS targets `arm64;x86_64` at 13.0.
Project version is `0.1.0`, C++23. There is no `install()` rule, CPack package,
`MACOSX_BUNDLE`, Windows `VERSIONINFO`, generated version header, or `--version`.

**CI.** `ci.yml` has five jobs. The core job runs a five-configuration matrix: Windows x64, Linux
x64, macOS arm64, and Windows/Linux ARM64 previews marked `continue-on-error`. Other jobs cover
lavapipe graphics under Xvfb, Windows graphics when a Vulkan SDK exists, shaders, and advisory
clang-format. There is no release job, signing, symbol archive, attestation, perf gate, or tag
workflow.

**Cooker and pak.** `whale_cook` (version 2, `m16b-1`) produces `.kmesh`, `.ktex`, and
`manifest.whalebin` and proves determinism with `--repro`, which cooks twice and compares
manifest/product digests. `whale_pak` implements `WHLPAK` v1: a 112-byte header, 96-byte sorted
entries, per-entry zstd, index/string hashes, `build_id`, and `pack/list/extract/verify`.
`PakReader` is CPU-only and keeps the whole image in memory. No sample mounts a pak; there is no
`ContentManager`.

**Documentation drift.** `release.md` still says "No pak" although `tools/pak` and
`docs/cooked-format.md` document it; P0 reconciles this.

## 2. Crash handling

`assert_failed` writes a fatal line, calls `WHALE_DEBUG_BREAK()`, and `std::abort()`. Logging goes to
stdout and, on Windows, `OutputDebugStringA`; there is no file sink or rotation. A field crash
yields only captured stdout, with no dump, module list, or build identity.

**Windows first.** Use an out-of-process handler, not an in-process filter that allocates after
heap corruption. A small `whale_crash_handler.exe` starts with the game, holds a pipe, and writes a
minidump with `MiniDumpWriteDump` including thread info, unloaded modules, and indirect memory.
Write to `%LOCALAPPDATA%\whale\crashes\<version>-<build_id>\<utc>-<pid>.dmp`, with JSON metadata
and a bounded 256 KB log tail.

**Symbols.** CI archives PDBs keyed by build id in an access-controlled bucket for 12 months.
`minidump-stackwalk` plus PDB lookup returns an inlined stack within 24 hours. Dumps upload only
with consent; symbols are never shipped.

**Reporter and recovery.** A reporter shows crash id, faulting module, and opt-in send. Next launch
reads a sentinel and offers restart, safe mode, and the last autosave. Recovery writes an atomic
scene snapshot every 60 seconds or on dirty transitions.

**Linux and macOS next.** Linux installs `sigaction` handlers on an alternate stack for
`SIGSEGV/SIGABRT/SIGILL/SIGFPE`, records ELF build-id, and uses `coredumpctl` plus split debug
files. macOS uses a Mach exception handler or reviewed crash library, archives `.dSYM`, and
symbolicates with `atos`. Both need clean-machine proof.

## 3. Telemetry and performance

`renderer::Profiler` keeps 120 samples per pass across 8 in-flight slots and reports p50, p95, max,
and CSV. It has no p99, counters, VRAM accounting, or present-mode control; presentation is
hard-coded FIFO. M28 defines the missing harness.

**Counters.** Add atomic `RenderStats` snapshots differenced per pass: draws, instances, triangles,
descriptor binds, pipeline creations, upload bytes, and live `VkDeviceMemory`. Add
`Device::memory_stats()` and `pipeline_stats()`, plus load spans (process start, content mount, IBL
bake, first frame). Report CPU/GPU separately; untimestamped frames fail GPU gates.

**Trace format.** Emit gzip-compressed Chrome Trace Event JSON with `ph`, `ts`, `dur`, `pid`, and
`tid`: frame boundaries, passes, worker jobs, asset loads, and PSO compiles.
Metadata records build id, adapter, driver, and clock domain. Perfetto and `chrome://tracing` open
it, so P0 needs no custom viewer.

**Harness and dashboards.** `whale_bench` ships only with `WHALE_BUILD_BENCHMARKS=ON`, implements the
M28 scenes and flags, and emits `frames.csv`, `passes.csv`, and `schema:1` JSON. Baselines live in
`bench/baselines/<gpu>/<driver>/<scene>-<w>-<h>-<quality>.json`. Lavapipe CI checks schema,
counters, and shutdown only, never wall time. A self-hosted Windows i3-N305 runner runs real scenes
nightly; a static `gh-pages` dashboard shows p50/p95/p99, pass stacks, VRAM, load, and regressions.

**Gates.** Fail at +10% p50/p95/p99, counter mismatch, +15% VRAM, or +20% load/hitch; warn at half.
Two nightly failures block `main`; baseline updates are separate reviewed commits. Telemetry is
opt-in and aggregated, with no user identifiers or scene names.

## 4. Packaging, patches, and rollback

**Staging.** Add `cmake --install` and a stage script producing `bin/`, `shaders/`,
`content/base.whalepak`, optional patches, `runtime/<rid>/`, licenses, `VERSION.json`, and
`SHA256SUMS`. Symbols stay outside the tree. Samples load only beside the executable, never through
source paths; the editor ini moves to user config.

**Versioning.** Generate `whale/version.h` from CMake: semantic version, git SHA, dirty flag, build
id, and cooked majors. Every executable gets `--version`; Windows gets `VERSIONINFO`; macOS gets
`CFBundleShortVersionString`; `VERSION.json` records engine, content, cooker, and pak versions.

**Patch paks.** v1 is a full image with no overlay. Add a patch container referencing
`base_build_id` and `base_index_hash`, carrying only changed or removed entries, applied as an
overlay (patch wins, tombstones delete); the base stays immutable. `whale_pak diff --base <tree>
--new <tree>` selects changed products from cooker hashes and writes a deterministic patch. Start
with whole-entry replacement; add deltas after measuring. A patch must replay to a tree whose
manifest/product hashes equal the full new build. Godot's preset shows the shape:
`patch_delta_encoding_enabled`, zstd level 19, and a 0.1 minimum reduction.

**Migration and rollback.** Cooked majors are hard boundaries: a new major needs a recook and a
matching runtime. Add `.whalemeta` sidecars with explicit asset IDs so renames survive, a minor-schema
migration tool, and a remap table. Publish immutable `releases/<build_id>/` trees and switch
a channel pointer atomically; keep N-1 content, patches, symbols, and installers. For a bad
release, re-point the channel or remove the patch. Code and content roll back together if a cooked
major changed.

## 5. Plugin ABI

There is no native plugin system. The C# host shows the right boundary: `ScriptApi.h` uses
fixed-width types, an opaque handle, `WHALE_SCRIPT_API_VERSION`, and an ABI hash that the
implementation static-asserts.

**Boundary.** A plugin is a shared library exporting `whale_plugin_query(u32 host_abi, const
WhaleHostApi* host)`. It returns a descriptor whose first fields are `struct_size` and `api_version`.
`WhaleHostApi` is a table of function pointers for logging, allocation, ECS access, asset lookup, and
command registration. No C++ class, STL type, exception, or RTTI crosses; strings are
pointer-plus-length UTF-8; errors use a fixed 512-byte buffer.

**Versioning.** Bump `WHALE_PLUGIN_API_VERSION` only for breaks and maintain
`WHALE_PLUGIN_ABI_HASH` over a canonical signature. `plugin.json` declares `abi.min`/`abi.max`,
platforms, and entry point. The host rejects a mismatch with an actionable message. Additive fields
are appended and gated by `struct_size`; deprecation lasts one major. A generated ABI dump catches
layout changes.

**Hot reload.** Native reload is development-only and only at a frame boundary when no callback is
on any stack and every registration is removed. Plugin threads must stop; pointers into an unloaded
module dangle. Windows `FreeLibrary` blocks while threads are inside. Shipping uses restart-based
updates. CoreCLR cannot unload, so C# reload uses a collectible `AssemblyLoadContext`.

**Sample.** Ship `plugins/hello` with a CMake target, `plugin.json`, and a test that loads, queries
ABI, registers a system and command, unloads, and reloads 100 times. Negative tests cover ABI
mismatch, missing entry, and registration faults. Shipping auto-load is off; plugins are trusted,
signed artifacts.

## 6. Platforms

**Windows.** Build `Release`/`RelWithDebInfo`, archive PDBs, strip shipped binaries, and sign with
SHA-256 and a timestamp. Never ship `vulkan-1.dll`; ship the VC++ runtime or use a static CRT and
retest. Add DPI/OS manifest, long-path support, and per-user data. Validate on a clean VM with a GPU
driver but no SDK, compiler, .NET SDK, or checkout.

**Linux.** Build in the oldest supported container to pin the glibc floor; `ubuntu-latest` is not a
floor. Ship `tar.gz`, optionally AppImage or `.deb`, declare `libvulkan1`, X11/Wayland, and
`libstdc++`. Use `$ORIGIN/../lib` RUNPATH only with shipped libraries. Strip with a debuglink and
verify with `readelf -d` and `ldd` on a clean image.

**macOS.** Create a real `MACOSX_BUNDLE` with `Contents/{MacOS,Resources,Frameworks}`, `Info.plist`,
and embedded MoltenVK fixed by `install_name_tool`. Sign nested binaries with the hardened runtime,
sign the app, notarize with `notarytool --wait`, staple, and verify with `spctl` and
`codesign --verify --deep --strict`.

**ARM64.** Presets and preview CI exist, but Windows ARM64 needs MSVC ARM64 libraries and neither
target is locally validated. Gate on native hardware: unit tests, a presented frame, and a 10-minute
soak. Keep ARM64 non-blocking.

**Console.** Publish only a stub: `whale/platform/Console.h` defines lifecycle, storage, user/profile,
network, and system-UI function pointers, with a null `Unsupported` implementation. The NDA
adapter lives outside the public tree and adds no SDK types. The console RHI stays behind
`rhi::Device`; M27 supplies cert categories and this spec supplies the seam.

## 7. Build farm and CI

**Caching.** Keep ccache keyed by preset and toolchain, `_deps` by CMake inputs, and NuGet by
project files. Forks get read-only caches; release jobs never populate from untrusted PRs.

**Determinism.** Set `SOURCE_DATE_EPOCH` from the commit and add `-ffile-prefix-map`, `/pathmap`,
`/Brepro`, and `--build-id=sha1`. Make archives stable with `zip -X` and
`tar --sort=name --mtime=@$SOURCE_DATE_EPOCH --owner=0 --group=0`. Compare two builds by executable
and cooked-tree hash; claim binary reproducibility only after it passes. Cooked data is already
deterministic.

**Artifacts.** Store installers, symbols, cooked trees, attestations, and bench JSON immutably.
Keep releases and symbols 12 months, nightlies and crash dumps 30 days. Emit `SHA256SUMS`, an SBOM,
and provenance; never overwrite a published version.

**Matrix and cost.** PRs run Windows/Linux headless plus shaders; merges run all desktops and
lavapipe; nightly adds ARM64, packaging, and perf; tags run release, signing, and notarization. Use
`cancel-in-progress`, docs-only filters, timeouts, and concurrency limits. Two agents suffice for
indie scope; 10+ arrive with console or AA scope.

## 8. Milestone slicing

| Wave | Deliverables | Acceptance and evidence |
|---|---|---|
| P0 (2 weeks) | Version header, `--version`, staging, tag `release.yml` with `SHA256SUMS` and provenance, file log sink, doc fixes | Tag produces a staging tree; version matches `VERSION.json`; two archives hash identically; clean-VM smoke passes |
| P1 (4-6 weeks) | Windows crash handler, dump metadata, symbol archive and symbolication, reporter shell, recovery autosave, `whale_bench` counters | 20/20 injected crashes symbolicate; reporter shows build id; recovery restores snapshot; M28 CSV/JSON valid; +10% gate fails |
| P2 (6-8 weeks) | Runtime pak mount, patch overlay and `whale_pak diff`, `.whalemeta` migration, atomic install/rollback, Linux tar.gz | Base + patch equals full by hashes; 100 randomized patches pass; rollback restores N-1; clean Linux runs from paks |
| P3 (6-8 weeks) | Plugin C ABI and sample, dev-only hot reload, macOS signing/notarization, Linux validation, ARM64 hardware validation | Plugin loads/unloads 100 times; ABI mismatch rejected; notarized app passes `spctl`; ARM64 soak passes; plugin fault leaves host alive |
| P4 (ongoing) | Self-hosted perf runners, two-build determinism, dashboards, opt-in telemetry, console stub and NDA skeleton | Clean build under 1 hour; 10 stable comparisons; seeded regression alerts; stub builds everywhere; M27 rows have owners |

## 9. Risks and non-goals

**Risks.** Crash handlers can deadlock or recurse; out-of-process design and a watchdog are
mandatory. Dumps and symbols are sensitive; retention needs an owner. A plugin ABI is permanent;
freeze it after the sample. Patch application can corrupt installs; verify and switch atomically.
Console work risks NDA contamination; keep the adapter out of the tree and require legal review. CI
cost and flakiness grow with the matrix, and self-hosted perf hardware drifts. macOS identities and
notarization are external blockers; ARM64 is unproven until native hardware runs the suite.

**Non-goals.** No UE-compatible build tool, `.uproject`, or asset format. No native live coding,
blueprint VM, mobile, VR, or cloud streaming. No console SDK, certification forms, or legal review
in this repository. No pak encryption or DRM in v1, no auto-updater, and no pixel-perfect UE editor
UX. Binary determinism remains a goal until the two-build test is green everywhere.

## 10. Sources read

| Source | Concrete fact used |
|---|---|
| `docs/guides/release.md` | `assert_failed` aborts; logging is stdout-only; version and macOS bundle are missing. |
| `docs/cooker.md` | `--repro` cooks twice and compares manifest plus product digests; exit 1 is failure. |
| `docs/cooked-format.md` | `WHLPAK`: 112-byte header, 96-byte entries, index last, `build_id` from two hashes. |
| `CMakePresets.json` | Six Ninja presets; none sets `CMAKE_BUILD_TYPE`; macOS universal at 13.0. |
| `.github/workflows/ci.yml` | Five-config core matrix, two graphics jobs, no release job, 500 MB ccache. |
| `THIRD_PARTY_NOTICES.txt` | zstd 1.5.7 is BSD-3-Clause; no crash-handling library is vendored. |
| `resources/.analysis/specs/M27-console-cert.md` | Requires minidumps, symbolication, PDB/dSYM per build id, NDA console adapters. |
| `resources/.analysis/specs/M28-performance.md` | `Profiler` has 120 samples, so p99 is unsupported; `whale_bench` exits 0/2/3/4. |
| `resources/o3de/Code/Tools/AssetProcessor/AssetBuilderSDK/AssetBuilderSDK/AssetBuilderSDK.h` | `JobProduct` has stable `m_productSubID`; CreateJobs/ProcessJob split platform cooking. |
| `resources/godot/editor/export/editor_export_preset.h` | Patch presets expose zstd level 19 and 0.1 minimum delta reduction. |
| `resources/kohi/kohi.tools/src/tools_main.c` | Modes include `importmanifest` and `--updated-only`; `-crc` computes CRC64. |
| `resources/UnrealEngine/Engine/Source/Programs/AutomationTool/AutomationTool/Program.cs` | Parses `-AutomationProject=name1+name2`; initializes OpenTelemetry exporters. |
| `resources/WickedEngine/WickedEngine/wiJobSystem.cpp` | High pool is cores-1, Low cores-2, Streaming 1. |
| `engine/asset/include/whale/asset/Pak.h` | `PakReader` is CPU-side and keeps the whole v1 image in memory. |
| `engine/renderer/include/whale/renderer/Profiler.h` | `kSampleCount = 120`; reports p50/p95/max plus CSV. |
| `scripts/build-with-lock.ps1` | Three build slots, priority queue, four-hour stale reclaim. |
