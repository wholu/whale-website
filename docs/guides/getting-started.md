---
title: "Getting started"
---
# Getting started

This guide takes a clean Windows machine to a running sample. The repository also has Linux and macOS presets, but the only configuration validated locally is Windows 11 x86_64 with clang, an Intel UHD GPU, and Vulkan 1.3. Treat Linux/macOS/ARM64 as wired-but-unverified until you run the equivalent commands.

The engine is C++23 and builds as separate modules. SDL3, Jolt, Dear ImGui, and miniaudio are fetched during the first configure. You need a Vulkan SDK, a compiler, CMake, Ninja, and (for scripting tests) the .NET SDK.

## Prerequisites

### Windows

Install these before opening a shell:

1. **Visual Studio 2022 Build Tools** with **Desktop development with C++**, or **LLVM/Clang 18+**. The `windows-x64` preset pins `clang++`, so install LLVM and put it on `PATH`, or use the MSVC command below. Validated with clang 23.1.4; the plan supports MSVC 19.4x and Clang 18+.
2. **CMake 3.28 or newer** (validated 4.4.4) and **Ninja**. The presets use Ninja; a normal Visual Studio install may not put `ninja.exe` on `PATH`.
3. **LunarG Vulkan SDK** with the runtime and SDK components. The build needs `glslangValidator` and the Vulkan loader/import library; running needs a Vulkan 1.2 driver. `cmake/Dependencies.cmake` searches `C:/VulkanSDK/*` when `VULKAN_SDK` is unset, but `glslangValidator` must be on `PATH` or under `$ENV{VULKAN_SDK}/Bin`.
4. **.NET 10 SDK** for the M17 scripting host and tests (`net10.0`). Without it, configure with `-DWHALE_BUILD_SCRIPTING=OFF`; the renderer samples do not need .NET.
5. **Git and network access** for the first configure. CMake fetches SDL3 `release-3.4.18`, the Dear ImGui docking commit `d682dc41`, Jolt `v5.6.0`, and miniaudio `0.11.26`.
6. **Python 3.10+** only to regenerate `assets/character.gltf` or `assets/demo/`; the standard library is enough.

Verify the tools in a new PowerShell window:

```powershell
cmake --version
ninja --version
clang++ --version
glslangValidator --version
dotnet --version
$env:VULKAN_SDK
```

If `clang++` is missing, either install LLVM or switch to the MSVC commands below. If `glslangValidator` is missing, reopen the shell after installing the Vulkan SDK so the environment variables are visible.

## Configure, build, and test

From the repository root:

```powershell
cmake --preset windows-x64
cmake --build --preset windows-x64
ctest --preset windows-x64
```

What happens:

- The configure step downloads the pinned dependencies into the build tree. It also looks for Vulkan and fails early if the SDK is missing.
- The build compiles the engine modules, shader permutations, all samples, and the unit tests. Shaders are compiled to SPIR-V under `build/windows-x64/bin/shaders`. Runtime assets are copied to `build/windows-x64/bin/assets`.
- Binaries land in `build/windows-x64/bin`: `whale_clear.exe`, `whale_framegraph.exe`, `whale_mesh.exe`, `whale_pbr.exe`, `whale_input.exe`, `whale_editor.exe`, and `whale_tests.exe`.
- `ctest --preset windows-x64` runs the unit suite. On the validated Windows 11 x64 machine the debug lane runs 2626 cases with 0 failures and 12 skips; the skipped ones are wall-clock budgets (off unless `WHALE_PERF_TESTS=1`) and ray-tracing capabilities the GPU lacks.

The preset does not set `CMAKE_BUILD_TYPE`. With Ninja this produces an unoptimized build without `NDEBUG`, so `whale::kDebugBuild` is true, assertions are active, and validation defaults to on. If you want an optimized build, pass a build type when configuring, for example `cmake --preset windows-x64 -DCMAKE_BUILD_TYPE=Release`. Keep a debug-style build for development because validation is the most useful debugging tool in the repository.

### Build without a GPU driver

`headless` configures the same tree with `WHALE_BUILD_GRAPHICS=OFF`,
`WHALE_BUILD_SAMPLES=OFF`, and `WHALE_BUILD_SCRIPTING=OFF`: tools, the cooked-asset
and physics/navigation libraries, the editor core without its inspector, and the
test suite minus the GPU cases. It is what a machine without a Vulkan device (or
a build agent) uses:

```sh
cmake --preset headless
cmake --build --preset headless
./build/headless/bin/whale_tests
```

The validated debug lane runs 1522 cases there with 0 failures. Anything that
returns to depending on the renderer from a headless translation unit (the
scene inspector's snapshot and upload tracker are forward-declared for exactly
this reason) shows up as a missing header in this preset, not in
`windows-x64`.

To rebuild only the shaders after editing GLSL:

```powershell
cmake --build --preset windows-x64 --target whale_shaders
```

`whale_mesh`, `whale_pbr`, `whale_clear`, and `whale_framegraph` also hot-reload shader bytecode while running by watching file timestamps, so rebuilding `whale_shaders` is enough for many iterations.

### Using MSVC instead of the preset

The preset explicitly sets `CMAKE_CXX_COMPILER` to `clang++`. If you only have MSVC, configure a separate build directory. From a **Developer PowerShell for VS 2022**:

```powershell
cmake -S . -B build/msvc -G Ninja -DCMAKE_CXX_COMPILER=cl
cmake --build build/msvc
ctest --test-dir build/msvc --output-on-failure
```

Alternatively use the Visual Studio generator:

```powershell
cmake -S . -B build/msvc-vs -G "Visual Studio 17 2022" -A x64
cmake --build build/msvc-vs --config Debug
ctest --test-dir build/msvc-vs -C Debug --output-on-failure
```

These are not checked-in presets. The sample binaries are still written under `build/msvc/bin` and `build/msvc-vs/bin` because the top-level CMake file sets the runtime output directory.

### No CMake at all

`scripts/dev-build.ps1` compiles `engine/core/src/*.cpp` plus `tests/*.cpp` directly with `clang++` into `build/dev/whale_tests.exe`. It is a fast core/math/container fallback; it does not build SDL, Vulkan, the renderer, or any sample.

## Run the samples

From the repository root, the validated commands are:

```powershell
./build/windows-x64/bin/whale_clear --frames 120
./build/windows-x64/bin/whale_framegraph --frames 120
./build/windows-x64/bin/whale_mesh --frames 120
./build/windows-x64/bin/whale_pbr --frames 120
./build/windows-x64/bin/whale_input --scripted --frames 130
./build/windows-x64/bin/whale_editor --frames 120
```

`--frames N` renders N frames and exits, which makes the samples usable in scripts and CI. Omit it to run until you close the window.

| Sample | What it shows | Useful flags |
|---|---|---|
| `whale_clear` | Window, clear, triangle pipeline, shader hot reload | `--frames N`, `--no-validation`, `--no-dynamic`, `--resize-stress` |
| `whale_framegraph` | Offscreen clear, blit, triangle, dead-pass culling, DOT dump | `--frames N`, `--no-dynamic`, `--resize-stress` |
| `whale_mesh` | `assets/cube.gltf`, depth, texture, directional lighting, free-fly camera | `--frames N`, `--no-validation`, `--no-dynamic`, `--resize-stress` |
| `whale_pbr` | Metallic/roughness sweep, IBL, cascaded shadows, bloom, exposure, TAA, animated character | `--frames N`, `--shadow-off`, `--no-taa`, `--debug-shadow-map`, `--dump-frame out.ppm` |
| `whale_input` | Named actions, axes, gamepad hot-plug, chords | `--scripted`, `--frames N`, `--load file`, `--save file` |
| `whale_editor` | Docking editor shell, hierarchy, inspector, asset browser, viewport | `--frames N`, `--width W`, `--height H`, `--screenshot out.ppm`, `--assets dir`, `--ini path` |

Controls for the interactive samples: **WASD** moves, **Q/E** moves down/up, **Shift** sprints, and **hold the right mouse button** to look. In `whale_pbr`, **I** toggles IBL, **H** toggles shadows, **M** switches the character between idle and walk, **P** pauses animation, **0-6** select debug views, **7** cascades, **8** shadow factor, and **9** the shadow-map probe. The window close button exits. `whale_editor` adds **RMB/MMB** look, **wheel** dolly, **Ctrl+Z/Ctrl+Y** undo/redo, and **Del** to delete the selection.

The editor includes a dockable scene hierarchy, inspector, content browser, transform gizmos, and Play-in-Editor. Play runs a cloned scene; Pause, Step, Resume, and Stop control that session without replacing the authored edit world. Layout is persisted to `.whale/editor-v2.ini` relative to the working directory. The previous `.whale/editor.ini` is preserved; pass `--ini .whale/editor.ini` to reuse it.

## Confirm the install

A healthy setup:

```powershell
./build/windows-x64/bin/whale_clear --frames 120
# logs Vulkan instance created (validation=true), renders, exits with validation clean

./build/windows-x64/bin/whale_mesh --frames 120
# loads assets/cube.gltf, uploads checker.png, renders the depth-tested cube

ctest --preset windows-x64
# 100% tests passed
```

With validation on, the log should contain no `VUID-` messages. `--no-validation` is for comparison, not a permanent workaround.

## Common problems

**`glslangValidator not found. Install the Vulkan SDK.`**
The samples' CMake file could not find the tool. Install the LunarG Vulkan SDK, ensure `VULKAN_SDK` points at it, and make sure `%VULKAN_SDK%\Bin\glslangValidator.exe` exists. Reopen the terminal and delete the CMake cache if the old path was cached.

**`Could not find Vulkan` during configure**
CMake did not find the loader/import library. Install the SDK "Runtime" and "SDK" components. On Windows the dependency file auto-detects the newest `C:/VulkanSDK/*`; if you installed elsewhere, set `VULKAN_SDK` before configuring.

**`validation layer not available`**
The engine logs a warning and continues without validation. The Vulkan runtime is present but the Khronos validation layer is not. Install the SDK's validation layer component or run the SDK's setup script; do not confuse this warning with a clean validation run.

**Device creation fails, or the window closes immediately**
The machine has no Vulkan 1.2 driver, or the GPU driver is older than the SDK. Update the GPU driver and verify with `vulkaninfo`. Integrated GPUs are supported; the validated machine is an Intel UHD.

**`WHALE_BUILD_SCRIPTING=ON but no dotnet executable was found`**
Install the .NET 10 SDK, or reconfigure with `cmake --preset windows-x64 -DWHALE_BUILD_SCRIPTING=OFF`. The CI build uses the graphics/samples-off configuration; .NET is only required for the scripting host and its test assembly.

**A sample cannot find shaders**
Run it from the repository root or from `build/windows-x64/bin`. The samples resolve shaders next to the executable (`bin/shaders`); `whale_mesh`, `whale_pbr`, and `whale_editor` fall back to compile-time asset paths when the working directory changes. Rebuild the `whale_shaders` target if `bin/shaders` is empty.

**A sample cannot find `cube.gltf` or `character.gltf`**
The `whale_assets` target copies `assets/` to `build/windows-x64/bin/assets`. Rebuild `whale_mesh` or `whale_pbr` (it is a dependency), or pass the editor `--assets <repo>/assets`. The samples also define `WHALE_M4_ASSET_DIR`, `WHALE_PBR_ASSET_DIR`, and `WHALE_EDITOR_ASSET_DIR` as source-tree fallbacks.

**Everything renders upside down**
Check that you are using the engine's Vulkan convention: negative viewport height and clockwise front faces. If you write a new pipeline, set `front_face_clockwise = true` and use the negative-height viewport shown in `samples/mesh/main.cpp`; otherwise your mesh is mirrored/back-face culled.

## Next steps

- [Project layout](/whale-website/guides/project-layout/) explains where modules, assets, shaders, samples, and generated files live.
- [First scene](/whale-website/guides/first-scene/) shows the smallest camera + ECS scene and explains how lighting is wired today.
- For debugging, run with validation enabled and capture the frame in RenderDoc. The repository does not yet emit Vulkan debug labels, so use pass names from the frame-graph DOT dump (`framegraph.dot`) and the sample's log output to orient yourself.

## References read

This guide was checked against `README.md`, `CMakePresets.json`, `CMakeLists.txt`, `cmake/Dependencies.cmake`, `cmake/PhysicsDependencies.cmake`, `cmake/AudioDependencies.cmake`, `samples/CMakeLists.txt`, `scripts/dev-build.ps1`, `docs/scripting-host.md`, `docs/editor.md`, `docs/hardware-matrix.md`, and `.github/workflows/ci.yml`. Behavior for startup order and app lifecycle was cross-checked against `resources/kohi/kohi.runtime/src/core/engine.c`, `resources/kohi/kohi.core/src/assets/kasset_types.h` and `resources/kohi/kohi.core/src/assets/kasset_utils.c`, `resources/WickedEngine/Editor/Editor.cpp`, `resources/WickedEngine/WickedEngine/wiApplication.cpp`, `resources/godot/main/main.cpp`, and `resources/godot/scene/main/scene_tree.cpp`. No code was copied from those references.
