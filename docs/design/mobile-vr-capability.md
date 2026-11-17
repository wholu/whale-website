---
title: "Mobile and VR Capability Stubs (P6)"
---
# Mobile and VR Capability Stubs (P6)

Status: implemented as capability-gated stubs. Owner: platform. Last updated: 2026-11-01.

This feature adds the seams a mobile or VR port needs without shipping one. The desktop
renderer, samples, and RHI submission path are unchanged unless a caller explicitly asks
for an optional capability. There is no separate mobile backend, no Android/iOS toolchain,
no OpenXR integration, and no multiview draw recording yet.

## 1. Capability flags

`engine/core/include/whale/core/Features.h` defines the shared truth table:

| Type | Purpose |
|---|---|
| `FeatureFlags` | What the caller requests: `mobile_renderer`, `vr_stereo`, `vulkan_mobile`. `desktop()` is all false. |
| `CompiledFeatures` | What this binary contains, from `WHALE_ENABLE_MOBILE_RENDERER` / `WHALE_ENABLE_VR_STEREO`. |
| `FeatureStatus` | `requested && compiled_in && device_supported`; `reason()` names the first failing gate. |

A capability is never inferred from the target alone. A phone build may compile the stubs
and still run the desktop path, and a desktop build may request the mobile path for testing.

CMake options, both default `ON`:

```text
WHALE_ENABLE_MOBILE_RENDERER   compile the forward mobile renderer stub
WHALE_ENABLE_VR_STEREO         compile the VR stereo stub
```

Constrained targets can set either to `OFF`; the stubs then report `not compiled in` and
fall back. `WHALE_TARGET_MOBILE` (or `__ANDROID__`) records the target family as
`whale::kTargetMobile`, but it does not enable a renderer.

## 2. Forward mobile renderer stub

`engine/renderer/include/whale/renderer/MobileForwardRenderer.h` provides:

- `MobileForwardConfig`: depth prepass, subpass tonemap, HDR, MSAA, one directional light
  by default, eight local lights, one shadow cascade, optional multiview.
- `MobileFramePlan` / `plan_mobile_frame()`: CPU-only pass ordering — depth prepass,
  opaque, sky, translucent, tonemap. Inline tonemap is allowed only with a single-sample,
  non-HDR target and no translucent pass that reads scene color.
- `evaluate_mobile_forward()`: combines the three-way feature gate, the Vulkan mobile
  probe, and configuration validation.
- `select_render_path()`: returns `ForwardDesktop` unless the stub is fully enabled.
- `MobileForwardRenderer`: stores the validated status, exposes the frame plan, and
  `submit_frame()` always returns false. No command buffer is touched.

Configuration limits are deliberate small numbers (1/8/1 defaults, at most 4 directional
lights, 64 local lights, 4 cascades, and MSAA 1/2/4/8). Invalid settings fail the gate with
a specific reason instead of silently starting a broken path.

## 3. Vulkan mobile probe

`engine/rhi/include/whale/rhi/MobileVulkan.h` evaluates `DeviceCapabilities` on the CPU:

- `device_class` mirrors `VkPhysicalDeviceType`.
- `astc` / `bc` report sampled, transfer-destination support for ASTC 4x4 and BC7.
- `multiview` and `max_multiview_view_count` come from the Vulkan 1.1 feature and
  `VkPhysicalDeviceMultiviewProperties`.
- `probe_mobile_vulkan()` enforces optional ASTC (the `vulkan_mobile` request) and
  multiview (stereo) requirements and returns a human-readable reason.

`VulkanDevice` reports the new fields and enables multiview at device creation when the
device advertises it. Enabling an unused core feature does not alter desktop submission.

## 4. VR stereo stub

`engine/renderer/include/whale/renderer/Stereo.h` provides:

- `StereoConfig`: interpupillary distance (64 mm default), eye height offset, mono override.
- `compute_stereo_views()`: parallel-eye cameras built from the mono camera. Both eyes keep
  the mono orientation and move ±IPD/2 along the camera right vector. No toe-in.
- `evaluate_stereo()`: requires `FeatureFlags::vr_stereo`, `CompiledFeatures::vr_stereo`,
  and a device with multiview and at least two views.

The stub has no swapchain, no compositor, no pose prediction, and no per-eye render
targets. `StereoViews` is pure math and is safe to call on a machine without a headset.

## 5. Desktop guarantee

- `FeatureFlags{}` is the default at every new call site; nothing in existing samples,
  editor, renderer, or RHI asks for a mobile or stereo path.
- The only existing-code changes are additive `DeviceCapabilities` fields, format probes,
  and multiview enablement. Frame recording, pipelines, and pass ordering are untouched.
- With both CMake switches off, the stub translation units still compile; the tests skip
  the enabled branch and assert the `not compiled in` reason.

## 6. Validation

Unit coverage:

| Test file | Asserts |
|---|---|
| `tests/unit/core/test_features.cpp` | default/desktop flags, presets, truth table and reasons, compiled constants |
| `tests/unit/rhi/test_mobile_vulkan.cpp` | ASTC/BC selection, strict ASTC profile, multiview and view-count failures |
| `tests/unit/renderer/test_mobile_forward.cpp` | desktop fallback, request/compile/device gates, config validation, pass order, subpass rules, stub lifecycle |
| `tests/unit/renderer/test_stereo.cpp` | disabled reasons, compile/multiview gates, eye symmetry, IPD distance, parallel orientation, mono fallback, determinism |

Gate evidence: build and full `whale_tests` run with both switches ON and OFF; RHI validation
stays clean because the stubs record no commands.

## 7. Non-goals and next steps

Not in This feature: Android/iOS windowing or storage, a real forward mobile shader permutation,
tile-based render pass/subpass creation, ASTC cooking, OpenXR, per-eye projections with
asymmetric frusta, late-latching, and compositor handoff. Those require a real device and a
separate renderer path. The intended integration order is: mobile forward pass behind
`RenderPath::ForwardMobile`, then stereo submission through multiview, then platform
windowing.

## 8. Sources read

| Source | Concrete fact used |
|---|---|
| `resources/godot/servers/rendering/renderer_rd/forward_mobile/render_forward_mobile.cpp` | `is_multiview = rb->get_view_count() > 1`; subpass post-process is disabled for scaling, post effects, screen-space AA, and screen/depth texture reads; opaque/alpha/secondary render lists; `FEATURE_MULTIVIEW_BIT` enables the multiview shader group. |
| `resources/godot/servers/rendering/renderer_rd/forward_mobile/render_forward_mobile.h` | `RenderForwardMobile` is a forward renderer with `MAX_RDL_CULL = 8` and a 4096-entry instance data buffer. |
| `resources/godot/servers/rendering/renderer_rd/renderer_compositor_rd.cpp` | Selecting `"mobile"`, or fewer than 48 textures per stage, falls back to `RenderForwardMobile`. |
| `resources/godot/servers/rendering/renderer_rd/framebuffer_cache_rd.h` | `get_cache_multiview(views, ...)` keys framebuffers by view count. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MobileShadingRenderer.cpp` | Mobile path targets `ES3_1`; default MSAA comes from the ES3.1 feature level; inline tonemap subpass requires Vulkan, resolved scene color, and `bRequireMultiView`; instanced stereo switches instance culling to stereo; full depth prepass follows `DDM_AllOpaque`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MobileBasePassRendering.h` | Mobile base pass has an explicit `DepthPrePass` variant and forward light/planar-reflection uniform blocks. |
| `docs/design/platform-build-spec.md` | Capability gating and graceful degradation are expected; mobile and VR are outside the shipping scope. |
