---
title: "RHI v11: API-version selection, multi-draw indirect, bindless pool lifetime"
---
# RHI v11: API-version selection, multi-draw indirect, bindless pool lifetime

Status: implemented.
Scope: `engine/rhi` device creation and descriptor pools. No renderer, editor, asset or sim
change; the default (uncapped) path keeps the existing 1.2 instance and 1.3 device behavior.

## 1. API-version selection

Vulkan has no call that lowers a physical device's reported `apiVersion`. A runtime that wants a
1.1-compatible device must therefore withhold the feature structs, extensions and core commands
introduced after 1.1. `DeviceDesc::max_api_version` does exactly that:

| `ApiVersion` | Instance `apiVersion` | Device feature chain | Core commands withheld |
|---|---|---|---|
| `Vulkan11` | 1.1 | `VkPhysicalDeviceVulkan11Features` only | `vkCmdDrawIndirectCount`, `vkCmdDrawIndexedIndirectCount`, descriptor indexing, `bufferDeviceAddress`, ray tracing |
| `Vulkan12` | 1.2 | `VkPhysicalDeviceVulkan12Features` -> `VkPhysicalDeviceVulkan11Features` | core 1.3-only behavior; 1.2 commands remain |
| `Vulkan13` | 1.3 | same 1.2/1.1 chain (1.3 features are represented by their extension structs) | none |
| `Latest` (default) | 1.2 | follows the physical device, as before | none |

`DeviceCapabilities::api_version` reports the selected version and
`physical_device_api_version` reports the driver version. Both are packed like
`VK_MAKE_API_VERSION` (`major << 22 | minor << 12 | patch`). `Device::api_version()` returns the
selected value; `NativeDeviceHandles::api_version` stays at the historical 1.2 ceiling on the
default path and reports the cap when one was requested, so the UI backend chooses the KHR or core
dynamic-rendering entry points consistently.

Selection rules:

- `create_instance()` requires a loader at least as new as the cap. A 1.1 request lowers the
  instance `apiVersion` to 1.1; `Latest` keeps 1.2.
- `pick_physical_device()` skips candidates whose `VkPhysicalDeviceProperties::apiVersion` is
  below the cap, then selects the usual discrete/integrated score. The effective version is
  `min(cap, physical)`, and every later gate reads that value, not the loader version.
- The feature query and `vkCreateDevice` chain `VkPhysicalDeviceVulkan12Features` only when the
  selected version is >= 1.2, and `VkPhysicalDeviceVulkan11Features` only when it is >= 1.1. The
  `VkPhysicalDeviceDynamicRenderingFeatures` query is chained only when dynamic rendering is core
  (1.3) or `VK_KHR_dynamic_rendering` is advertised.
- Ray tracing needs `bufferDeviceAddress` (core 1.2) and therefore stays off on a 1.1 cap even
  when the driver advertises the extensions.
- `multiDrawIndirect` and `drawIndirectFirstInstance` are core 1.0 features and remain enabled on
  every cap.

Dynamic rendering below 1.3 runs through `VK_KHR_dynamic_rendering`. That extension depends on
`VK_KHR_depth_stencil_resolve` -> `VK_KHR_create_renderpass2` -> `VK_KHR_multiview`. Those are
core in 1.1/1.2, but validation checks extension dependencies by name when the application API
version is below 1.3 (`VUID-vkCreateDevice-ppEnabledExtensionNames-01387`), so the advertised
chain is enabled explicitly on a capped device. If the chain is not advertised, dynamic rendering
is disabled and the render-pass fallback is used.

A 1.1 cap is a real 1.1 device path from the RHI's point of view, but the physical device still
executes on its native version. On the reference host the selected API is 1.1.0 while the
physical device reports 1.3.286, so 1.2-target SPIR-V remains loadable. On a host whose physical
device is genuinely 1.1, the 1.1 smoke test skips with that exact reason instead of pretending the
shader target is valid.

## 2. Multi-draw indirect

`DeviceCapabilities` now exposes:

| Field | Source |
|---|---|
| `multi_draw_indirect` | `VkPhysicalDeviceFeatures::multiDrawIndirect`, suppressed by `DeviceDesc::force_multi_draw_loop` |
| `draw_indirect_first_instance` | `VkPhysicalDeviceFeatures::drawIndirectFirstInstance` |
| `max_draw_indirect_count` | `VkPhysicalDeviceLimits::maxDrawIndirectCount` when multi-draw is enabled, otherwise 1 |

Both features are enabled at device creation when advertised. `draw_indirect()` and
`draw_indexed_indirect()` behave as follows for `draw_count > 1`:

- One `vkCmdDraw*Indirect` with `drawCount` records when `multi_draw_indirect` is true and
  `drawCount <= max_draw_indirect_count` (`VUID-vkCmdDrawIndirect-drawCount-02718/02719`,
  `VUID-vkCmdDrawIndexedIndirect-drawCount-02718/02719`).
- Otherwise one command per argument record at `offset + index * stride`. Looping is always legal
  and preserves every draw instead of truncating the count to the device limit.
- The record range is still bounded by `clamp_indirect_count()` for
  `VUID-vkCmdDrawIndirect-drawCount-00487/00488` and the indexed equivalents.

A non-zero stride must be a multiple of 4 when `drawCount > 1`
(`VUID-vkCmdDrawIndirect-drawCount-00476` and the indexed equivalent). For
`drawCount <= 1` the specification ignores the stride, so the RHI does not reject
an odd stride on the single-record path.

The device-side `firstInstance` value cannot be inspected on the host. When
`draw_indirect_first_instance` is false the caller must write zero
(`VUID-VkDrawIndirectCommand-firstInstance-00501`,
`VUID-VkDrawIndexedIndirectCommand-firstInstance-00554`); the capability is exposed for that
decision.

`draw_indirect_count()` and `draw_indexed_indirect_count()` are recorded only when
`drawIndirectCount` (core 1.2) is enabled and return with a clear error otherwise
(`VUID-vkCmdDrawIndirectCount-None-04445`, `VUID-vkCmdDrawIndexedIndirectCount-None-04445`).

`DeviceDesc::force_multi_draw_loop` keeps the per-record path covered on hardware that supports
the feature. The capability report matches the path that is actually recorded.

## 3. Bindless descriptor pool lifetime

A bindless (`VK_DESCRIPTOR_SET_LAYOUT_CREATE_UPDATE_AFTER_BIND_POOL_BIT`) layout needs a pool
sized for its descriptor counts. Pools used to be created on every growth step and kept until
`Device::destroy()`. They now have an explicit lifecycle:

| State | Meaning |
|---|---|
| active | Non-retired pool currently selected for a layout family |
| retired | Superseded by a layout whose counts it cannot serve; may still back live sets |
| spare | Retired, `live_sets == 0`, and the later of the retirement and last-release frames has completed; reusable |

Rules:

- `create_descriptor_set_layout()` computes per-type counts (`binding.count * 8` pooled sets) and
  picks the **smallest fitting** pool among the active pool and every reclaimable spare. A layout
  records the pool and counts it was sized for; if that pool is later destroyed
  or has no set capacity left, `create_descriptor_set()` re-acquires a pool from
  the recorded counts.
- A request that no live pool can satisfy retires the active pool and creates a new one. Creating
  a pool first reclaims one idle spare if the hard cap of **8 pools** would be exceeded; if no
  pool is reclaimable the layout creation fails with a logged error instead of growing without
  bound.
- A descriptor set stamps its pool's `last_release_frame` when it is destroyed (through a shared
  frame clock, so it is safe after device teardown). A retired pool is reclaimable only when
  `live_sets == 0` and the later of `retire_frame` and `last_release_frame` has completed. This
  covers a set that was allocated after retirement and freed later, so reuse cannot race a
  command buffer that still references it.
- `Device::begin_frame()` calls `collect_bindless_pools()` after the slot fence wait. Eligible
  spares beyond **2** are destroyed; the rest stay available for best-fit reuse.
- `DescriptorSet::~DescriptorSet()` frees the set and decrements the pool's live-set counter. It
  checks a weak device-lifetime token first, so destroying a set after `Device::destroy()` does
  not free into a dead `VkDevice`.
- `Device::bindless_pool_stats()` exposes `live_pools`, `active_pools`, `spare_pools`,
  `retired_pools`, `live_sets`, `pools_created`, `pools_reused`, `pools_destroyed`, which is what
  the regression test asserts.

The cap bounds descriptor memory, not the number of live sets. If eight pools exist, none is
reclaimable, and a layout needs a new size, layout creation fails cleanly instead of growing
without bound. The renderer currently uses one bindless layout family.

## 4. Tests and evidence

Host: Intel(R) UHD Graphics, driver API 1.3.286, validation layer enabled, Windows x64.

| Command | Result | Validation |
|---|---|---|
| `whale_tests.exe --filter api_version` | 5 executed, 0 failures | 0 `VUID-` lines |
| `whale_tests.exe --filter indirect` | 7 executed, 0 failures | 0 `VUID-` lines |
| `whale_tests.exe --filter bindless` | 16 executed, 0 failures | 0 `VUID-` lines |
| `whale_tests.exe --filter rhi` | 33 executed, 0 failures (1 RT skip) | 0 `VUID-` lines |
| `whale_pbr.exe --headless --frames 10 --width 320 --height 180 --validation` | 10 frames, 0 failures | 0 `VUID-` lines |

Key evidence lines:

- `device: Intel(R) UHD Graphics (type=1, api=1.1.0, physical=1.3.286)` for the capped 1.1
  context; `api=1.2.0` for the 1.2 cap; `api=1.3.286` for the default and 1.3 cap.
- `multi-draw indirect: true (max draw count 4294967295, first instance true)` on the reference
  device; the forced-loop context reports `false` and `max draw count 1`.
- `descriptor indexing: false (..., 0 bindless textures)` on 1.1 and `true (... 1048576 bindless
  textures)` on 1.2, 1.3 and default.
- `bindless pools: created=4 reused=1 destroyed=1 live=3` after four growth generations, two
  frames and a wait; the repeated-teardown phase keeps `pools_created` constant and `live_sets`
  at zero.

The API-version tests are `tests/unit/rhi/test_rhi_api_version.cpp`; multi-draw coverage lives in
`tests/unit/rhi/test_rhi_indirect.cpp`; pool lifetime coverage is
`bindless_pools_retire_and_reuse` in `tests/unit/rhi/test_rhi_bindless.cpp`.

## 5. Sources read

| File | Fact used |
|---|---|
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Device.cpp` | Enables `multiDrawIndirect` from the physical-device feature set (line 113) and reports `drawIndirectFirstInstance` as the start-instance capability (line 1450); core 1.2 features are read through `VkPhysicalDeviceVulkan12Features` only when the device is >= 1.2 (lines 336-395). |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/PhysicalDevice.cpp` | The effective Vulkan version is the minimum of the application version and `VkPhysicalDeviceProperties::apiVersion` (line 454), which is the model used for `DeviceCapabilities::api_version`. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/BindlessDescriptorPool.cpp` | Shutdown frees the descriptor set, destroys the layout, then releases the pool (lines 127-132); the dedicated pool is per bindless layout. |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp` | Requests `multiDrawIndirect`/`drawIndirectFirstInstance` only through `VK_DEVICEFEATURE_ENABLE_IF` (lines 861-862), gates the 1.2 feature struct on `physical_device_properties.apiVersion >= 1.2` (line 941), and chains `VkPhysicalDeviceVulkan11Features` only for a >= 1.1 device (lines 1486-1520). |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | The one-record fallback calls `vkCmdDrawIndexedIndirect(..., 1, sizeof(VkDrawIndexedIndirectCommand))` (line 8013); the count-buffer path uses `vkCmdDrawIndexedIndirectCount` with the record stride (line 8029). |
| `C:\VulkanSDK\1.4.363.0\share\vulkan\registry\validusage.json` | VUIDs used above: `vkCmdDrawIndirect-drawCount-02718/02719/00487/00488`, `vkCmdDrawIndexedIndirect-drawCount-02718/02719`, `VkDrawIndirectCommand-firstInstance-00501`, `VkDrawIndexedIndirectCommand-firstInstance-00554`, `vkCmdDrawIndirectCount-None-04445`, `vkCmdDrawIndexedIndirectCount-None-04445`, `vkCreateDevice-ppEnabledExtensionNames-01387`. |

`resources/` was read read-only from `C:\Users\Niaow\whale`; nothing under it was modified. The
implementation is independent C++23 written against the public Vulkan specification and the
permissive engine references above; no source was copied.

## 6. Risks and open items

- A cap cannot change what the physical device driver accepts at the SPIR-V level. The smoke test
  checks `physical_device_api_version >= 1.2` before loading 1.2-target test shaders and skips
  otherwise.
- Dynamic rendering on a capped 1.1/1.2 device depends on the four-extension chain being
  advertised. A driver that advertises `VK_KHR_dynamic_rendering` without the chain falls back to
  render passes instead of creating an invalid device.
- `maxDrawIndirectCount` is `UINT32_MAX` on the reference Intel driver; the code still treats it
  as a real bound and loops rather than relying on that value.
- The bindless pool cap is a fixed eight pools. A future renderer with many live bindless layout
  families would need a per-family allocator instead of a single best-fit pool set.
- The Intel UHD host intermittently faults during rapid device creation/destruction when another
  GPU process is active (the pre-existing churn documented in `tests/unit/rhi/gpu_test_context.h`).
  The isolated filters and a second `--filter rhi` run were clean; this is not specific to the new
  code paths.
