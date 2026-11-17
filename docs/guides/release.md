---
title: "Release and packaging"
---
# Release and packaging

This guide turns an whale build into a shippable artifact. It reflects M19: the engine and samples build and test on Windows, mesh cooking works, and the packaging layer is deliberately incomplete. Missing steps are marked **gap**.

## 1. Release build

The `windows-x64-release` preset sets `CMAKE_BUILD_TYPE=Release`, so a configure is explicit about
optimization and assertions:

```sh
cmake --preset windows-x64-release
cmake --build --preset windows-x64-release --parallel 2
```

`Release` supplies `-O3 -DNDEBUG`. That compiles every `WHALE_ASSERT` to `((void)0)`. `WHALE_VERIFY` is not disabled: it always evaluates and aborts through `assert_failed`. It appears only in Vulkan error paths today, so keep that intentional and audit new uses.

Validation is runtime state, not a compile switch. `rhi::DeviceDesc::enable_validation` defaults to `true`, but the samples initialize their flag from `whale::kDebugBuild`: debug builds validate by default, `Release` does not. Qualify with an explicit `--validation`; ship with `--no-validation` (or set the shipping game's default once). On a clean machine without the Khronos layer, validation only logs a warning and silently changes coverage. Never use `--no-validation` to hide VUID errors during qualification.

LTO is optional and off in the preset. Configure `windows-x64-release` with
`-DWHALE_ENABLE_LTO=ON` to evaluate it; it lengthens builds and reduces stack-trace quality, so adopt
it only with a measured, reviewed win. Strip shipped binaries and archive symbols:

| Platform | Symbols | Ship |
|---|---|---|
| Windows | `RelWithDebInfo`, archive `.pdb` | stripped exe |
| Linux | `-g` build, `objcopy --only-keep-debug` + debuglink | `strip --strip-unneeded`, keep build-id |
| macOS | `dsymutil`, archive `.dSYM` | `strip -x` |

**Crash handling.** `assert_failed` still logs a fatal line, calls `WHALE_DEBUG_BREAK()` and aborts, but there is now a `CrashHandler` plus a `whale_crash_helper` executable and symbol archive tooling (`tools/symbols`), documented in `docs/crash-telemetry.md`. `Log.cpp` has a rotating file sink in addition to stdout/`OutputDebugStringA`. Before public release, qualify minidump capture and symbol upload on the target platform and decide whether the crash helper ships with the artifact (the packager currently excludes it). Redirect stdout when launching unattended.

## 2. Versioning

`project(whale VERSION 0.1.0)` is the only product version. Tag releases `vMAJOR.MINOR.PATCH` and bump CMake in the same commit. **Gap:** the version is not embedded, there is no Windows `VERSIONINFO`, and no `--version`. Add a generated version header before the first public release.

Asset versions are separate:

- `.kmesh`: major 1, minor 0 (`kCookedMeshMajor`/`kCookedMeshMinor`).
- `manifest.whalebin`: major 1, minor 0.
- Cooker: version 1, string `"whale_cook m16a-1"`.

A patch release may rebuild with the same cooked majors. A major change requires a recook and a matching runtime; readers reject unknown majors and newer minors. Cook shipped content with the cooker from the same release, not a newer developer build.

## 3. Cooking, manifest, pak

`whale_cook` is an offline tool built with `WHALE_BUILD_TOOLS=ON`:

```sh
whale_cook --manifest project/manifest.json --out stage/cooked \
  --platform windows --profile shipping --repro --verbose
```

Products go to `meshes/<name>.kmesh`; the cooked manifest is `manifest.whalebin`; incremental state is `.whalecook-state` (**do not ship**). Exit codes are `0` success, `1` cook/repro failure, `2` bad arguments. `--repro` cooks twice and compares manifest and combined product digests; CTest runs it as `whale_cook_repro`.

The source manifest uses relative paths contained in its directory, supports `mesh` assets only, and records `package`, `platform`, and `profile`. The cooked manifest stores stable 128-bit FNV-1a IDs, content hashes, source dependencies (glTF buffers/images), dependency edges, and product records. FNV-1a is a build hash, not a signature.

Determinism is documented in `docs/cooker.md`: dependency order with name tie-breaks, sorted dependencies, no timestamps, zeroed padding, single-threaded meshlets. Toolchain variance remains in shader compilation, so pin the Vulkan SDK in CI.

**Pak container exists (CPU-side).** `engine/asset/{Pak.h,Pak.cpp}` implements a `WHLPAK`-style container with magic/version, per-entry payload hashes, zstd compression, deterministic builds (`build_pak`/`write_pak`, `whale_pak` tool), a cooked manifest loader (`ContentManager::open`, `AssetRegistry::mount_pak`, `LayeredPak`), and opt-in `leave_payload_on_disk` metadata-only opens with lazy payload reads . Cooked glTF can load through the CPU loader; renderer upload and GPU streaming remain open. Ship either loose files or a pak built by the same release's cooker; do not mix cooked majors.

## 4. Staging layout

Stage into a clean directory. Never zip the build tree: it contains `_deps`, caches, tests, and absolute paths.

```
whale-0.1.0-windows-x64/
  whale_game.exe             # staged by the packager by default
  whale_editor.exe           # staged alongside it on Windows
  whale.bat                  # optional convenience launcher -> whale_editor.exe
  assets/                    # loose glTF/textures
  shaders/                   # *.spv from whale_shaders
  cooked/                    # optional; only when cooked data is present
    manifest.whalebin
    meshes/*.kmesh
  runtime/win-x64/           # only when scripting ships
  LICENSE
  THIRD_PARTY_NOTICES.txt
  artifact.json              # schema, platform, arch, epoch, executables
```

`scripts/package.py` now produces exactly this tree (minus `runtime/`, which it
copies only if present) for `--platform windows`; see section 5.

Samples resolve `assets/` and `shaders/` beside `argv[0]`, then fall back to compile-time source paths. The fallback is inert on a clean machine but leaks developer paths and can hide a missing asset; build in a clean checkout and confirm it is not hit. Release builds no longer compile the fallback (see `docs/guides/linux-macos-packaging.md`), and the packager's `--forbid-substring` check enforces it.

Place .NET under `runtime/<rid>`; `HostFxr.cpp` prefers `<exe>/runtime/<rid>` then `<exe>/runtime`, so discovery needs no environment variables. A shipped build must be self-contained or document a .NET 10 requirement; `--no-scripts` is not implemented. Do not ship `.whale/`, which holds runtime state. `whale_editor` stores its dock layout at `.whale/editor-v2.ini` relative to the working directory; pass `--ini` to override. Scene saving does not exist; the editor ini and `whale_input --save` are the only user files, and the latter is cwd-relative unless overridden. `SaveGame::default_path` is still cwd-relative.

## 5. Platform packaging

**Windows (container implemented; installer/signing still open).** The
dependency-free packager now stages a clean, versioned portable distribution and
writes a deterministic ZIP:

```sh
python scripts/package.py package \
  --platform windows --bin-dir build/windows-x64-release/bin \
  --out-dir dist --version 0.1.0 --arch x64 --verify
python scripts/package.py verify --platform windows \
  --artifact dist/whale-0.1.0-windows-x64.zip
```

The ZIP has one versioned root (`whale-<v>-windows-x64/`), ships
`whale_game.exe` and `whale_editor.exe` by default beside `assets/`, `shaders/`,
optional `cooked/`, `LICENSE`, `THIRD_PARTY_NOTICES.txt`, and `artifact.json`.
Entries are sorted, timestamps are fixed to `SOURCE_DATE_EPOCH` (1980 by
default), compression is `ZIP_DEFLATED`, and `SHA256SUMS` is emitted. A small
`whale.bat` resolves its own directory with `%~dp0` and forwards every argument
to `whale_editor.exe`; like `whale.sh` on Linux it is an **optional convenience**
launcher, not an installer or a launcher with environment setup, and it is
omitted when the editor is not among `--executables`. `verify --platform windows`
reuses the common checks (no absolute/traversal paths, no `.pdb`/`.ilk`/`.obj`/
`.lib`/`.exp`, no build dirs, caches, or test binaries, no `vulkan-1.dll`) and
checks the Windows layout and `artifact.json` metadata. The `windows-2022` job in
`release.yml` builds, runs a CTest smoke subset and the stdlib self-test
`scripts/tests/test_package_windows.py`, packages with `--verify`, and uploads
`windows-release`; the `publish` job re-verifies the downloaded ZIP and attaches
it to the same `gh release` as the Linux and macOS artifacts. The layout mirrors
UE-style versioned distribution as a pattern only — no Unreal Engine code or
assets were copied.

This is **container parity only**: verification proves the archive layout and
that development artefacts did not leak, not that the executable runs on a clean
machine. Still genuinely open before a public release: ship a portable ZIP is no
longer the gap; add MSIX/WiX/Inno only after a version resource and per-user data
path exist. Check `dumpbin /dependents`: SDL3 is static, but binaries use the
dynamic MSVC CRT, so ship the VC++ redistributable or build with
`CMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded` and retest. Do not ship
`vulkan-1.dll`; it comes from the driver, and the verifier rejects it. Sign exe
and installer with `signtool sign /fd SHA256 /tr <timestamp-url> /td SHA256`;
prefer EV/cloud signing to limit SmartScreen friction. Code signing, redist
bundling, an installer/MSIX, a `LSEquivalent`-style launcher environment,
auto-update, and a DDC have **not** been implemented.

**Linux.** Ship `tar.gz`, optionally AppImage or `.deb`. Declare `libvulkan1`, X11/Wayland client libs, and `libstdc++`; SDL is static. Build on the oldest supported distro to set the glibc floor. Use `RUNPATH=$ORIGIN/../lib` only when shipping libraries. Preserve executable bits, strip, and verify with `readelf -d` and `ldd` on a clean image. Flatpak is the cleaner long-term runtime pin. `scripts/package-linux.sh` now stages the layout, strips, writes a deterministic `tar.gz` + `SHA256SUMS`, and verifies modes/contents; it also refuses to publish a binary containing the checkout path. See `docs/guides/linux-macos-packaging.md` and `docs/guides/steam-runtime.md`.

**macOS.** The preset builds universal (`arm64;x86_64`, target 13.0). `scripts/package-macos.sh` creates `whale.app/Contents/{MacOS,Resources,Frameworks}` with a generated `Info.plist` (see `cmake/macos/`), copies data into `Resources` (`whale/core/AppPaths.h` resolves it), embeds optional MoltenVK/vulkan-loader dylibs, rewrites install names, and signs nested code before the bundle. It is ad-hoc signed by default; pass `WHALE_CODESIGN_IDENTITY` for Developer ID, then:

1. Developer ID Application certificate in the keychain.
2. `codesign --force --options runtime --timestamp --entitlements whale.entitlements` on every nested binary/framework, then the `.app` (the script does this).
3. `xcrun notarytool submit whale.zip --keychain-profile <profile> --wait`.
4. `xcrun stapler staple whale.app`; verify with `spctl -a -vvv` and `codesign --verify --deep --strict`.
5. Test on a Mac that has never seen the build host.

`scripts/notarize-macos.sh` implements 2-5, including the `ditto` re-zip that preserves the stapled ticket, and fails on any notary status other than `Accepted`. Finder-launched apps do not inherit `VK_ICD_FILENAMES`; embedding the ICD's library path is handled, `LSEnvironment` is still a gap.

## 6. Clean-machine smoke test

Use a fresh VM or second machine with a GPU driver and Vulkan runtime, but no Vulkan SDK, compiler, .NET, or checkout. Extract into a user-writable directory, change the working directory elsewhere, and run `whale.exe --frames 120 --no-validation`. Pass criteria: exit 0, window opens and closes, no `VUID-`/`error` lines, assets and shaders load beside the exe, and no source paths appear. Repeat with validation on a developer machine. Verify a missing `assets/` fails loudly, and check writable paths: editor ini, input save, screenshots. Delete the directory to uninstall; confirm nothing outside documented user-data locations remains.

## 7. CI release, reproducibility, rollback

`ci.yml` builds and tests; `release.yml` runs for `v*` tags with `windows-2022`,
`ubuntu-22.04`, and `macos-14`. Linux and macOS configure `Release`, run
`ctest`, build `whale_cook`, run `--repro` on the demo manifest, and stage with
`scripts/package-linux.sh` / `scripts/package-macos.sh`. The Windows job
configures `windows-x64-release` with `WHALE_BUILD_SAMPLES=ON`, builds
`whale_editor`, `whale_game`, and `whale_cook`, runs a portable/cooker CTest
subset plus `python scripts/tests/test_package_windows.py` (stdlib-only, no build
tree needed), then stages with
`python scripts/package.py package --platform windows ... --verify`. All three
jobs upload their artifacts; `publish` downloads them, re-verifies the Windows
ZIP with `verify --platform windows`, rebuilds combined `SHA256SUMS`, attaches a
build-provenance attestation, and attaches everything to the same `gh release`.
Actions are still pinned by tag (`@v4`) in every job — pinning by SHA remains an
open hardening task. Dependencies are already pinned by tag/commit (SDL3, ImGui,
Jolt, miniaudio), but add URL hashes if sources move to archives.

Binary reproducibility is not guaranteed: there is no `SOURCE_DATE_EPOCH` for executables, path mapping (`-ffile-prefix-map`/`/pathmap`), or stable linker output. Release Linux/macOS builds now map source/build paths during compilation, and all three archives are deterministic (`SOURCE_DATE_EPOCH`, sorted entries, fixed ownership/timestamps — the Windows ZIP uses fixed DOS timestamps); the executables themselves are still not bit-reproducible. Claim reproducibility only for cooked data and archive containers, and identify executables by build-id. The Windows job deliberately does not pass `--forbid-substring` with the checkout path: Git Bash and MSVC path spellings do not agree reliably today, so an executable dev-path leak check for Windows remains an open gap.

Rollback means immutable artifacts: never overwrite a published version. Keep N-1 installers, symbols, and cooked trees; if a release is bad, re-point the channel to N-1 and publish a hotfix. If either cooked major changed, roll back code and content together. There is no live content service to roll back yet.

## 8. Known gaps

| Area | Status |
|---|---|
| Pak container | CPU-side container + cooker tool + metadata-only open exist; GPU streaming absent |
| Texture cooking | Missing; images are dependencies only, no BC7/ASTC |
| Materials, LODs, shader products | Missing; meshlets stored but unused |
| C# bindings, hot reload, bootstrap | Prototype host + Rust tools exist; runtime not bundled |
| Cooked runtime integration | `ContentManager`/`AssetRegistry`/`LayeredPak` present; renderer upload still open |
| Crash handler / minidumps | `CrashHandler.cpp` + `whale_crash_helper` + symbol archive present; qualify on target |
| File logging | Rotating file sink implemented (`Log.cpp`); stdout is no longer the only sink |
| Embedded version / `--version` | Missing |
| macOS `.app`, signing, notarization | `.app` layout + Info.plist + ad-hoc signing in `scripts/package-macos.sh`; Developer ID + notary via `scripts/notarize-macos.sh`; no `LSEnvironment` for the bundled Vulkan ICD |
| Linux/macOS/ARM64 | Wired in CI, not validated locally; Linux packaging gates on a clean runner, macOS packaging is non-blocking |
| Windows packaging | Deterministic versioned ZIP + optional `whale.bat` + SHA256SUMS + `verify --platform windows` + CI publish exist; code signing, VC++ redist bundling, installer/MSIX, and a Windows dev-path leak check remain open |
| Launcher env, auto-update, DDC | No `LSEquivalent` for the bundled macOS ICD, no Windows registry/env launcher shim, no auto-update, no derived-data cache |
| Validation default | Debug on, `windows-x64-release` off; explicit `--validation` still wins |

Windows packaging has reached **container-level** parity with Linux/macOS
(deterministic archive, checksums, verifier, CI publish). Signed-installer,
runtime-bundling, and clean-machine parity are not claimed.

This is the release contract for what exists, not a promise about M16b or M17.

## References read

`docs/cooker.md`, `docs/cooked-format.md`, `docs/editor.md`, `docs/scripting-host.md`, `docs/guides/project-layout.md`, `docs/guides/linux-macos-packaging.md`, `docs/guides/steam-runtime.md`, `README.md`, `CMakeLists.txt`, `CMakePresets.json`, `samples/CMakeLists.txt`, `engine/core/include/whale/core/{Config,Log,AppPaths}.h`, `engine/core/src/{Assert,Log,AppPaths}.cpp`, `engine/scripting/src/HostFxr.cpp`, `tools/cooker/include/whale/cooker/Cooker.h`, `.github/workflows/ci.yml`, `scripts/package.py`, `scripts/package-{linux,macos}.sh`, `scripts/notarize-macos.sh`. Packaging patterns were compared against `resources/kohi/kohi.core/src/assets/kasset_types.h`, `resources/godot/editor/export/{editor_export_preset,codesign}.{h,cpp}`, `resources/godot/platform/{linuxbsd,macos}`, `resources/o3de/Code/Tools/AssetProcessor/AssetBuilderSDK`, and `resources/B3DFramework/Source/Tools/BansheeCookTool`. No code was copied.
