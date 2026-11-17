---
title: "Hardware Matrix"
---
# Hardware Matrix

Hardware and drivers on which the engine has actually been built or run. Update this file whenever a new configuration is tested. CI-only software Vulkan runs are marked separately.

## Build / test status

| OS | Arch | Compiler | CPU | GPU | Driver | Status |
|---|---|---|---|---|---|---|
| Windows 11 Pro (10.0.26200) | x86_64 | clang 23.1.4 | Intel Core i3-N305 (8C/8T) | Intel UHD Graphics (Vulkan 1.3.286) | 32.0.101.5763 | **build + 190 unit tests + editor + triangle + frame graph + textured glTF mesh + PBR/IBL + CSM + bloom/exposure/TAA + ECS + Jolt + joints + audio + animation/skinning + input + reflection + cooker + navigation + asset hot reload + C# host; dynamic/render-pass paths, resize stress, validation clean** (M0-M12, M15-M19, M23, H1) |
| Linux | x86_64 | clang 18+ | CI runner | SwiftShader / lavapipe | — | planned (M0 CI) |
| macOS 13+ | arm64 | Apple clang | Apple Silicon | Apple GPU (MoltenVK) | — | planned (M1) |
| Windows 11 | arm64 | clang (MSVC target) | Snapdragon X class | Qualcomm Adreno | — | planned (M1); requires MSVC ARM64 libs (not installed locally) |
| Linux | arm64 | clang | ARM server / SBC | Mesa PanVK / Asahi | — | planned (M1) |

## GPU capability tiers

| Tier | Target examples | Required features | Notes |
|---|---|---|---|
| A | NVIDIA RTX, AMD RDNA, Intel Arc | Vulkan 1.2 baseline; optional 1.3 | all MVP effects |
| B | Intel Iris/Xe, AMD APU | Vulkan 1.2 baseline | bandwidth-limited |
| C | Apple M-series, Adreno, Mali | Vulkan 1.2 baseline, portability subset on MoltenVK | tile-based, UMA, no geometry/tessellation |

## Rules

- A configuration counts as "tested" only after `WHALE_ASSERT` builds, unit tests pass, and a frame is presented (from M1 onward).
- Record the exact driver version. "Latest" is not a version.
- Software Vulkan (SwiftShader/lavapipe) is valid for correctness CI, not for performance claims.
- When a driver bug is found, add it to this file with the workaround and the affected version range.
