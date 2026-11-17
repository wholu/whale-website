---
title: "Linux and macOS packaging"
---
# Linux and macOS packaging

This guide is the P5 shipping contract: how an whale Release build becomes a
Linux tarball or a signed macOS `.app`, which runtime backends are supported,
and what CI proves. It extends `docs/guides/release.md` with executable steps;
that document remains the source of truth for cooking, versioning, and symbols.

Everything here is implemented unless marked **gap**. The packaging logic lives
in `scripts/package.py` (standard library only, runs on every host), with thin
platform wrappers `scripts/package-linux.sh`, `scripts/package-macos.sh`, and
`scripts/notarize-macos.sh`. Tests: `tests/packaging/test_package.py` (CTest
`whale_packaging`) and `tests/unit/core/test_app_paths.cpp`.

## 1. Build a Release tree

Presets do not set `CMAKE_BUILD_TYPE`. Packaging a default configure ships an
unoptimized binary with assertions on, so always configure Release:

```sh
# Linux x86_64 (run on the oldest distro you support to set the glibc floor)
cmake --preset linux-x64 -DCMAKE_BUILD_TYPE=Release \
  -DWHALE_BUILD_TESTS=OFF -DWHALE_BUILD_TOOLS=ON -DWHALE_BUILD_SCRIPTING=OFF
cmake --build --preset linux-x64 --parallel

# macOS universal (arm64 + x86_64, deployment target 13.0)
cmake --preset macos-universal -DCMAKE_BUILD_TYPE=Release \
  -DWHALE_BUILD_TESTS=OFF -DWHALE_BUILD_TOOLS=ON -DWHALE_BUILD_SCRIPTING=OFF
cmake --build --preset macos-universal --parallel
```

Release compiles `WHALE_ASSERT` out and now also:

* maps source/build paths with `-ffile-prefix-map`, so `__FILE__` and debug
  paths do not contain the checkout location;
* omits the developer-only absolute data fallbacks (`WHALE_GAME_ASSET_DIR`,
  `WHALE_EDITOR_ASSET_DIR`, shader directories). Shipped binaries therefore
  resolve data only from the artifact layout, and the packager's
  `--forbid-substring <checkout>` check can prove it.

The samples still read glTF directly and the cooked loader has no renderer
upload; shipping content is loose `assets/` + `shaders/`, exactly as
`release.md` describes.

### Prerequisites

| Host | Packages |
|---|---|
| Linux | clang, cmake ≥ 3.28, ninja, Vulkan SDK (loader + `glslangValidator`), `libvulkan-dev`, X11/Wayland client headers, ALSA/Pulse headers |
| macOS | Xcode command line tools, Vulkan SDK with MoltenVK (or Homebrew `vulkan-headers vulkan-loader molten-vk glslang`), CMake, Ninja |
| Windows (validation only) | Python 3.10+; packaging tests do not need a Mac |

## 2. Package

```sh
# Linux: whale-<version>-linux-<arch>.tar.gz + SHA256SUMS
scripts/package-linux.sh build/linux-x64/bin dist

# macOS: whale.app in a deterministic zip + SHA256SUMS; ad-hoc signed by default
WHALE_CODESIGN_IDENTITY="Developer ID Application: Example (TEAMID)" \
  scripts/package-macos.sh build/macos-universal/bin dist
```

Convenience target when `-DWHALE_PACKAGING=ON`:

```sh
cmake --build --preset linux-x64 --target whale_package
# artifact under build/linux-x64/package
```

Environment shared by both wrappers: `WHALE_VERSION`, `WHALE_ARCH`,
`WHALE_EXECUTABLES` (default `whale_game,whale_editor`), `WHALE_STRIP` (default 1),
`WHALE_ALLOW_DEV_PATHS` (default 0), `PYTHON`.

The script stages a clean tree, never the build directory:

```
whale-0.1.0-linux-x86_64/         # tar.gz root
  whale_game  whale_editor
  assets/  shaders/  cooked/
  runtime/<rid>/                    # only when a self-contained .NET runtime is supplied
  whale.sh                         # launcher for tarballs and Steam
  artifact.json                     # schema, version, epoch, commit, exec list
  LICENSE  THIRD_PARTY_NOTICES.txt
  SHA256SUMS                        # beside the archive, not inside it

whale.app/                         # macOS zip root
  Contents/
    Info.plist  PkgInfo
    MacOS/whale_game  MacOS/whale_editor
    Resources/assets/ shaders/ cooked/ runtime/ LICENSE ...
    Resources/artifact.json
    Resources/vulkan/icd.d/<name>.json      # optional, see § 4
    Frameworks/*.dylib                      # optional, MoltenVK/vulkan-loader
```

The executable bit is forced on binaries and `*.sh`; all other files are 0644.
Timestamps come from `SOURCE_DATE_EPOCH` (default 1980-01-01), uid/gid are 0,
ownership names are empty, and entries are sorted, so two runs of the same tree
produce byte-identical archives. `tests/packaging/test_package.py` asserts
this. Debug artefacts (`.pdb`, `.obj`, …), `.whalecook-state`, `.whale/`, and
build caches are pruned and rejected by `verify`.

### Resource and user-data resolution

Shipped binaries use `whale/core/AppPaths.h` for game assets and save paths:

1. `Contents/Resources` when the executable is at `<name>.app/Contents/MacOS/`;
2. otherwise the executable's own directory.

`game::resolve_game_paths` uses this helper, so the same tree works from a
tarball, a `.app`, or a developer build. The editor's default ini is
`.whale/editor-v2.ini` relative to its working directory; pass `--ini` to
override. `SaveGame::default_path` is still cwd-relative **gap** (tracked by G6).

## 3. Verify

```sh
python3 scripts/package.py verify --platform linux \
  --artifact dist/whale-0.1.0-linux-x86_64.tar.gz \
  --executables whale_game,whale_editor --forbid-substring "$PWD"
```

Checks: one top-level tree, no absolute paths or `..`, no duplicate entries,
no build artefacts, required data present, exec bits correct, `artifact.json`
schema/platform, valid `Info.plist` keys and bundle id, and the forbidden
substring scan. The wrappers always verify.

## 4. macOS bundle, signing, notarization

The packager creates `Contents/{MacOS,Resources,Frameworks}` and `Info.plist`
with `CFBundleExecutable=whale_game`, `CFBundleIdentifier=com.whale.whale`,
`LSMinimumSystemVersion=13.0`, `NSHighResolutionCapable`, and
`CFBundlePackageType=APPL`; `PkgInfo` is `APPL????`. Set
`--identifier-prefix` if the publisher id differs.

### Embedding MoltenVK / the Vulkan loader

A Vulkan build on macOS needs `libvulkan` and MoltenVK beside the app. Pass
them as frameworks and point at the ICD json; the packager rewrites
`ICD.library_path` to a relative path inside the bundle:

```sh
WHALE_FRAMEWORKS="/opt/homebrew/lib/libvulkan.1.dylib /opt/homebrew/lib/libMoltenVK.dylib" \
WHALE_VULKAN_ICD="/opt/homebrew/etc/vulkan/icd.d/MoltenVK_icd.json" \
  scripts/package-macos.sh build/macos-universal/bin dist
```

`package-macos.sh` then runs `otool -L`/`install_name_tool` to rewrite matching
dependencies to `@rpath/<name>`, adds
`@executable_path/../Frameworks`, sets each dylib's install name, and signs
nested code before sealing the bundle. Launch with

```sh
VK_ICD_FILENAMES="$PWD/dist/stage/whale.app/Contents/Resources/vulkan/icd.d/MoltenVK_icd.json" \
  dist/stage/whale.app/Contents/MacOS/whale_game --frames 60
```

Finder-launched apps do not inherit shell environment variables; **gap**: add
`LSEnvironment` or a launcher for drag-and-drop distribution. Notarization
does not test rendering, so keep the CLI smoke test.

### Signing

`package-macos.sh` signs with `WHALE_CODESIGN_IDENTITY`; `-` (default) is ad-hoc
and only proves the bundle layout. For distribution use a Developer ID
Application certificate in the login keychain; hardened runtime and a secure
timestamp are mandatory. Nested dylibs and `MacOS/*` are signed first, then the
bundle. Verify with `codesign --verify --deep --strict --verbose=2`.

Entitlements: `cmake/macos/whale.entitlements` allows JIT for CoreCLR
(`allow-jit`, `allow-unsigned-executable-memory`). Remove them only for builds
compiled with `WHALE_BUILD_SCRIPTING=OFF` and no plugin JIT.

### Notarization checklist

Do this once per release, on the signing machine, with network access:

1. `xcrun notarytool store-credentials whale-notary --apple-id <id> --team-id <TEAMID> --password <app-specific-password>` (once; stores in the keychain).
2. Build Release and run `scripts/package-macos.sh` with a Developer ID identity.
3. Confirm `codesign --verify --deep --strict --verbose=2 whale.app` passes and `codesign -dv` shows the Developer ID Authority.
4. Run `scripts/notarize-macos.sh dist/stage/whale.app dist/whale-0.1.0-macos-universal.zip`. It zips with `ditto`, submits with `--wait`, fails on any status other than `Accepted` (fetching the notary log), staples, validates, re-zips with `ditto` (plain zip writers drop the stapled ticket), and runs `spctl -a -vvv -t exec`.
5. On a Mac that has never seen the build host: unzip, move to `/Applications`, launch from Finder, quit, relaunch, confirm no Gatekeeper prompt and that `assets/`/`shaders/` load. Repeat via Steam if that is the channel.
6. Record the notarization id and the SHA-256 of the stapled zip in the release notes; never overwrite a published artifact.

**Gaps:** no hardened-runtime audit of MoltenVK's own signature; no App Store
submission (the game is Developer ID / Steam distribution); no automatic
`LSEnvironment` for the Vulkan ICD; no `dmg` (Steam and direct download use
the stapled zip).

## 5. Audio and display backends

Display is SDL3; audio is miniaudio (0.11.26). Both select a backend at
runtime; neither is compiled per distro.

| Platform | Display | Audio |
|---|---|---|
| Linux | Wayland, then X11 (SDL3 chooses; force with `SDL_VIDEODRIVER=x11\|wayland`) | PulseAudio/PipeWire-pulse, then ALSA, JACK (miniaudio priority order) |
| macOS | Cocoa | CoreAudio |
| Windows | Win32 | WASAPI, then DirectSound/WinMM |
| Any | SDL dummy driver for headless tests | `null` backend for deterministic runs |

Runtime logging now names the choice:

```
platform  SDL video drivers available: x11, wayland, ...
platform  window created: 1280x720 (display backend: x11)
audio.device  miniaudio backend: pulseaudio (48000 Hz, 480 frame period, 3 periods)
```

Force an audio backend with `WHALE_AUDIO_BACKEND=pulseaudio|alsa|jack|null`, or
`AudioDeviceConfig::backend` in code. Unknown names warn and fall back to
automatic selection; hardware failure still falls back to the null device when
`allow_null_fallback` is set (the default). No backend means the game keeps
ticking silently — this is what CI runners exercise.

Linux runtime libraries: SDL3 and miniaudio are static; binaries dynamically
need `libstdc++`, `libvulkan.so.1` (driver-provided), and the display/audio
client libraries used by SDL/miniaudio. Declare `libvulkan1`, `libx11-6`,
`libxext6`, `libxrandr2`, `libxcursor1`, `libxi6`, `libxinerama1`,
`libwayland-client0`, `libxkbcommon0`, `libasound2`, `libpulse0` for a `.deb`;
a tarball assumes the desktop already has them. Never ship `vulkan-1.dll` or
`libvulkan.so.1` from the SDK.

## 6. Steam

See `docs/guides/steam-runtime.md`. Short version: upload the tarball contents
(not the tarball), set the launch option to `./whale.sh %command%`, run the
Steam Linux Runtime 3.0 container, and do not override `LD_LIBRARY_PATH`.
macOS Steam distributes the notarized `.app` zip.

## 7. Clean-machine smoke test

Linux, from a directory other than the artifact:

```sh
tar xzf whale-0.1.0-linux-x86_64.tar.gz
cd /tmp
/path/to/whale-0.1.0-linux-x86_64/whale_game --headless --frames 120 --print-stats
xvfb-run -a /path/.../whale.sh --frames 30 --no-validation
```

Pass criteria: exit 0, headless scene ticks, a window opens and closes under
Xvfb, logs show a display backend and either an audio backend or the documented
null fallback, no `VUID-` lines, no checkout path in any log, and a missing
`assets/` fails loudly. macOS: same with the `.app` binary, once from Terminal
and once from Finder. Delete the directory to uninstall; the only out-of-tree
state is `%LOCALAPPDATA%/whale`, `~/Library/Application Support/whale`, or
`$XDG_DATA_HOME/whale`.

## 8. CI

`ci.yml` adds:

* `package-linux` — Release build, strip, package, upload the tarball and
  `SHA256SUMS`;
* `package-linux-clean` — a separate, fresh runner that only downloads the
  artifact and runtime libraries, extracts outside the checkout, runs the
  headless and Xvfb/lavapipe smoke tests, and verifies sums;
* `package-macos` — universal Release build, `.app` stage, ad-hoc sign,
  archive, upload (non-blocking while there is no trusted Mac runner);
* `package-macos-clean` — fresh macOS runner, downloads, `codesign --verify`,
  runs the headless binary from a different cwd.

`release.yml` runs the same scripts on `v*` tags, signs/notarizes when the
macOS secrets exist, emits `SHA256SUMS` and a build-provenance attestation.

## 9. Known gaps

| Area | Status |
|---|---|
| macOS Finder env for bundled Vulkan ICD | Missing; use `VK_ICD_FILENAMES` or add `LSEnvironment` |
| macOS graphics build/run in CI | Non-blocking; no trusted Mac runner yet |
| AppImage / `.deb` / Flatpak | Not produced; tarball only |
| `SaveGame::default_path` | Still cwd-relative (G6) |
| Pak container | Loose files only (`WHLPAK` exists but is not the staging format) |
| Crash upload / symbols | Archives are produced, no upload (P3) |
| Steam depot upload | Manual `steamcmd`; no automation (P7) |
| `.icns` icon and `CFBundleIconFile` | Missing; bundle has no icon |
| Linux audio in CI | Runners have no endpoint; null fallback is expected, not tested for sound |

## See also

`docs/guides/release.md`, `docs/guides/steam-runtime.md`, `docs/game.md`,
`docs/editor.md`, `resources/godot/platform/linuxbsd/{README.md,display_server_wayland.cpp,display_server_x11.cpp}`,
`resources/godot/platform/macos/{README.md,os_macos.mm,export/export_plugin.cpp}`.
