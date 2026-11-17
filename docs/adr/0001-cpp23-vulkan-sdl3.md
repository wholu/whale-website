---
title: "ADR 0001 — C++23, Vulkan 1.2 baseline, SDL3"
---
# ADR 0001 — C++23, Vulkan 1.2 baseline, SDL3

- **Status:** accepted
- **Date:** 2026-10-31
- **Milestone:** M0

## Context

The engine must run on Windows, Linux, and macOS, on both x86_64 and ARM64, across discrete, integrated, Apple, and mobile-class GPUs. It is a solo project with no deadline, and the renderer is the first milestone.

## Decision

1. **C++23** with CMake presets and Ninja.
2. **Vulkan 1.2 as the baseline**, with a Vulkan 1.3 fast path. Optional features are detected at runtime and have documented fallbacks.
3. **SDL3** for windowing and input on all platforms.
4. **MoltenVK** provides the macOS Vulkan implementation; a native Metal backend is a later option behind the RHI.
5. **No third-party math or ECS library.** Math, containers, and the ECS are implemented in-house, using the reference engines only as behavioral documentation.

## Alternatives considered

- **D3D12-only:** simplest on Windows, but not portable to Linux/macOS and would force a second backend before the first frame.
- **OpenGL:** fastest to a triangle, but does not teach modern synchronization, descriptors, or render-graph design.
- **wgpu (Rust):** attractive cross-platform abstraction, but the engine core is C++ and adding a Rust runtime would double the toolchain and debugging surface.
- **glm / EnTT as dependencies:** both are excellent, but the goal is to learn the mechanisms and own the implementation. They remain useful as behavioral references.

## Consequences

- We own synchronization and memory management, so validation layers, RenderDoc, and stress tests are mandatory from M1.
- Mobile/Apple GPUs impose limits; the renderer must be capability-driven, not vendor-driven.
- The macOS and ARM64 builds are part of CI from the start, even before the renderer exists.
- If Vulkan driver support on Windows-on-ARM proves inadequate, the RHI boundary allows a D3D12 backend to be added without touching the renderer.

## Follow-ups

- M1: create `GpuCapabilities`, enable `VK_KHR_portability_subset` on MoltenVK, and log memory heaps.
- M3: implement the render-pass fallback for devices without `VK_KHR_dynamic_rendering`.
- Before shipping: verify the chosen Vulkan baseline against the oldest supported Android/iOS devices if those platforms are added.
