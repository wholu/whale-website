---
title: "Project layout"
---
# Project layout

whale is a CMake project with a deliberately flat, module-oriented layout. There is no monolithic `src/` tree: each engine subsystem owns its public headers, implementation, and CMake target. Samples are separate executables. Reference engines under `resources/` are inputs for reading and comparison; they are not built, copied, or modified by this repository.

## Top level

```
whale/
  CMakeLists.txt              project options, standard, output dirs
  CMakePresets.json           configure/build/test presets
  cmake/                      dependency fetches (SDL3, ImGui, Jolt, miniaudio)
  engine/                     engine modules, one directory per module
  shaders/glsl/               GLSL sources and shared includes
  samples/                    executable samples and shader sources for M2/M4
  assets/                     runtime assets copied next to the binaries
  tests/                      unit, data, and managed scripting tests
  docs/                       architecture, conventions, milestone docs, guides
  scripts/                    asset generators and helper build scripts
  resources/                  read-only reference source trees
  build/                      generated output (not source)
```

`CMakeLists.txt` fixes C++23 and writes executables to `${CMAKE_BINARY_DIR}/bin`, archives to `lib`. It defines four options:

| Option | Default | Effect |
|---|---|---|
| `WHALE_BUILD_TESTS` | `ON` | Enables CTest and builds `whale_tests` |
| `WHALE_BUILD_GRAPHICS` | `ON` | Builds platform, RHI, renderer, UI, editor, and GPU samples |
| `WHALE_BUILD_SAMPLES` | `ON` | Builds the sample executables; requires graphics |
| `WHALE_BUILD_SCRIPTING` | `ON` | Builds the CoreCLR/hostfxr prototype and scripting test |

The presets (`windows-x64`, `windows-arm64`, `linux-x64`, `linux-arm64`, `macos-universal`) all use Ninja and set `binaryDir` to `build/${presetName}`. Only `windows-x64` has been validated locally; the other presets are wired but not proven on this machine.

## Engine modules

`engine/CMakeLists.txt` adds modules in dependency order. The practical graph is:

```
core
  -> animation, asset, input, physics, navigation, scripting
  -> scene        (scene -> animation, navigation, physics)
  -> audio        (audio -> scene)
  -> platform -> rhi -> renderer -> ui -> editor
```

The prose in `docs/architecture.md` describes the renderer/editor chain. `input`, `navigation`, and `scripting` are real targets but are not in its table; use their public headers and `engine/CMakeLists.txt` as the source of truth.

| Directory | Target(s) | Responsibility |
|---|---|---|
| `engine/core` | `whale_core` | Fixed-width types, logging, assertions, time, allocators, `Array`/`HashMap`, math (`Vec`, `Mat4`, `Quat`, `Transform`, `AABB`, `Frustum`) |
| `engine/platform` | `whale_platform`, `whale_platform_services` | SDL3 window, event polling, key/mouse state, native handles; console/save/network seams that build headlessly |
| `engine/rhi` | `whale_rhi` | Vulkan instance/device/swapchain, buffers, textures, samplers, descriptor sets, pipelines, command lists, validation |
| `engine/renderer` | `whale_renderer` | `FrameGraph`, `Camera`, `Mesh`, `Material`, shadow cascades, IBL, bloom, exposure, TAA, PBR math, shader library, profiler |
| `engine/asset` | `whale_asset` | glTF 2.0 import (`load_gltf`), image decode, cooked-format/manifest readers, hashing |
| `engine/animation` | `whale_animation` | Skeleton/pose/clip sampling, blend spaces, player, state machine, IK math; graphics-independent |
| `engine/input` | `whale_input` | Action maps, bindings, deadzones, edges, serialization; graphics-independent |
| `engine/physics` | `whale_physics` | Jolt wrapper, fixed-step world, character controller, queries, joint types |
| `engine/navigation` | `whale_navigation` | Recast/Detour navmesh build and queries, agent steering; graphics-independent |
| `engine/scene` | `whale_scene` | ECS registry, sparse-set pools, hierarchy, transform resolution, scheduler, serialization, animation/physics bridge components |
| `engine/audio` | `whale_audio` | miniaudio device, mixer, streaming, spatialization, ECS components |
| `engine/reflection` | `whale_reflection` | Reflection metadata used by the editor and future bindgen |
| `engine/ui` | `whale_ui` | Dear ImGui context/backends, UI target and sRGB composite, theme |
| `engine/editor` | `whale_editor_core`, `whale_editor_app` | Docking layout, panels, selection, undo, reflection inspector, asset browser, scene viewport |
| `engine/scripting` | `whale_scripting` | CoreCLR/hostfxr host and C ABI; links `whale_core` only |

Each module follows the same shape:

```
engine/<module>/
  CMakeLists.txt
  include/whale/<module>/*.h
  src/*.cpp
```

Public headers are included as `#include "whale/scene/Scene.h"`, never by relative path across modules. Dependencies point downward only; `scene` does not include renderer headers, and `ui` does not include editor headers. GPU object creation stays in `rhi`; `asset` returns CPU data only.

## Asset layout

`assets/` is runtime content, not source code:

| Path | Contents | Used by |
|---|---|---|
| `assets/cube.gltf`, `cube.bin`, `checker.png` | One textured cube, 24 vertices, 36 uint16 indices, 256×256 RGBA checker | `whale_mesh`, `whale_pbr` material sweep, editor primitives |
| `assets/character.gltf`, `character.bin` | Self-authored 15-bone rig, `JOINTS_0`/`WEIGHTS_0`, inverse bind matrices, `idle_loop` and `walk_loop` | `whale_pbr` |
| `assets/demo/` | 18 files: `courtyard`, `column`, `crate`, metal/stone spheres, `statue`; four 256–512² PNGs; `scene.json`; `manifest.json` | M14 content; no sample loads the set as a scene yet |

`assets/README.md` documents the cube and character. `docs/demo-assets.md` documents the demo set: 24 entities, 37,936 instanced triangles, 1.08 MiB, CC0, generated by `scripts/generate_demo_assets.py` with seed 1407. `assets/demo/scene.json` is placement metadata for a future game/editor loader; the current engine does not read it. The glTF loader takes one mesh referenced by one node, so the demo keeps one mesh per file and places instances with TRS.

At build time the `whale_assets` target copies the whole `assets/` directory to `build/<preset>/bin/assets`. `whale_mesh` and `whale_pbr` resolve assets next to the executable first and fall back to the source directory through `WHALE_M4_ASSET_DIR` and `WHALE_PBR_ASSET_DIR`; `whale_editor` uses `WHALE_EDITOR_ASSET_DIR`. Do not add generated build output under `assets/`.

## Shaders

`shaders/glsl/` holds the forward PBR, skinning, shadow, sky, IBL, bloom, exposure, TAA, tonemap, and UI-composite shaders plus shared includes under `shaders/glsl/include/` (`brdf.glsl`, `material.glsl`, `shadow.glsl`, `skinning.glsl`, `sky.glsl`, `ibl.glsl`). The M2/M4 sample shaders live beside their samples: `samples/clear/shaders/` and `samples/mesh/shaders/`.

`glslangValidator -V --target-env vulkan1.2` compiles every shader at build time. Output goes to `build/<preset>/bin/shaders`. The PBR fragment shader is built in eight permutations: bits for alpha mask, normal map, and double-sided. The `whale_shaders` custom target builds all of them. Editing GLSL and rebuilding `whale_shaders` triggers hot reload in the running samples that watch bytecode timestamps.

## Samples

| Directory | Executable | Demonstrates |
|---|---|---|
| `samples/clear` | `whale_clear` | Window, clear, triangle, shader hot reload |
| `samples/framegraph` | `whale_framegraph` | Offscreen clear, blit, triangle, dead-pass culling, DOT dump |
| `samples/mesh` | `whale_mesh` | glTF, texture upload, depth, directional light, free-fly camera |
| `samples/pbr` | `whale_pbr` | PBR, IBL, cascaded shadows, bloom/exposure/TAA, skinned character |
| `samples/input` | `whale_input` | Action map, scripted and windowed input |
| `samples/editor` | `whale_editor` | Docking editor shell, viewport, hierarchy, inspector, asset browser |

`whale_input_sample` is the CMake target name; its output is renamed to `whale_input.exe`. `whale_editor` links `whale_editor_app`, `whale_platform`, and `whale_rhi`; the editor's internal targets are documented in `docs/editor.md`.

## Tests, scripts, docs, resources

- `tests/unit/` contains deterministic tests for core, math, scene/ECS, physics, shadow math, audio, animation, input, joints, scripting, reflection, and undo. `tests/data/` holds test fixtures; `tests/scripting/Smoke/` is the `net10.0` managed assembly.
- `scripts/dev-build.ps1` is the CMake-less core/test fallback. `scripts/build-with-lock.ps1` serializes parallel builds from multiple shells. `generate_character_gltf.py`, `generate_demo_assets.py`, and `validate_demo_assets.py` regenerate or validate content.
- `docs/` contains the binding documents: `architecture.md`, `conventions.md`, module notes (`animation.md`, `input.md`, `physics.md`, `audio.md`, `editor.md`, `scripting-host.md`), ADRs/design notes, screenshots, and this guide set.
- `resources/` is a read-only reference library (kohi, WickedEngine, godot, imgui, Jolt, etc.). Nothing under it is compiled into whale. `resources/ANALYSIS.md` records what each tree is used for. Do not modify or copy it.

## Build tree

After a successful `windows-x64` build:

```
build/windows-x64/
  bin/
    whale_clear.exe
    whale_framegraph.exe
    whale_mesh.exe
    whale_pbr.exe
    whale_input.exe
    whale_editor.exe
    whale_tests.exe
    assets/                 copied by whale_assets
    shaders/                SPIR-V output of whale_shaders
    framegraph.dot          written by whale_framegraph at runtime
    .whale/editor-v2.ini   created by whale_editor
  lib/
  _deps/                    FetchContent sources and builds
  CMakeCache.txt
```

`framegraph.dot` is regenerated when `whale_framegraph` rebuilds its graph; render it with Graphviz if you want to inspect pass culling and resource edges. PPM dumps from `--dump-frame` and `--screenshot` land wherever you point them, normally the working directory.

## Where to add code

1. Put implementation in the owning module's `src/`; put the public contract in `include/whale/<module>/`. Do not add a new top-level directory for a feature that belongs to an existing module.
2. If you add a new module, create `engine/<name>/CMakeLists.txt` and add `add_subdirectory` in `engine/CMakeLists.txt` at a position consistent with the dependency direction. Link only lower modules.
3. If a feature crosses a module boundary, prefer a plain data struct or handle over passing a higher-level object downward. `scene::RenderPacket` is intentionally renderer-neutral for this reason.
4. Add a sample only when the feature needs a visible check; otherwise add a unit test. Tests are registered through `tests/CMakeLists.txt`.
5. Keep platform/compiler flags in CMake, not in source. Samples use `/W4 /permissive- /Zc:__cplusplus /utf-8` on MSVC and `-Wall -Wextra -Wpedantic -Werror` elsewhere.

The editor is M12 and still under integration; gizmos and play-in-editor are M13. Do not assume editor panels are a stable plugin API. Prefer the public module headers and samples when learning the engine.

## References read

Repository sources: `CMakeLists.txt`, `CMakePresets.json`, `engine/CMakeLists.txt`, `samples/CMakeLists.txt`, `assets/README.md`, `docs/architecture.md`, `docs/conventions.md`, `docs/demo-assets.md`, `docs/editor.md`, `docs/scripting-host.md`, `docs/hardware-matrix.md`, `README.md`, `scripts/dev-build.ps1`, and `scripts/build-with-lock.ps1`.

Reference behavior read for lifecycle and asset layout: `resources/kohi/kohi.runtime/src/core/engine.c`, `resources/kohi/kohi.core/src/assets/kasset_types.h` and `resources/kohi/kohi.core/src/assets/kasset_utils.c`, `resources/WickedEngine/Editor/Editor.cpp`, `resources/WickedEngine/WickedEngine/wiApplication.cpp`, `resources/godot/main/main.cpp`, `resources/godot/scene/main/scene_tree.cpp`, and `resources/imgui/imgui.cpp`. No code was copied.
