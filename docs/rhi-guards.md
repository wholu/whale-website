---
title: "RHI guards: device-version, lifetime, bounds and upload correctness"
---
# RHI guards: device-version, lifetime, bounds and upload correctness

Status: implemented. Lane: `rhi-guards`. Scope: `engine/rhi/**` and `tests/unit/rhi/**`.
No renderer, editor, asset or simulation code changed.

This feature closes the recorded RHI guard debt. The changes only reject
invalid input or replace a hardcoded assumption with the format/device value; every valid call
keeps the same Vulkan command stream.

## 1. Feature structs are chained only for the device API version

Finding: both feature queries chained `VkPhysicalDeviceVulkan12Features` unconditionally. The
instance requires a 1.2 loader, but a physical device may still report 1.1, for which the 1.2
feature struct is not a valid pNext member (and the 1.1 struct is not valid on a 1.0 device).

Fix: `Device::Impl::api_version` is captured from the selected physical device.
`pick_physical_device()` chains `VkPhysicalDeviceVulkan12Features` only when
`apiVersion >= VK_API_VERSION_1_2`, and `VkPhysicalDeviceVulkan11Features` only when
`apiVersion >= VK_API_VERSION_1_1`. `create_device()` applies the same gate to the
`VkDeviceCreateInfo` chain, including the acceleration-structure/ray-query chain (ray tracing
already requires the 1.2 `bufferDeviceAddress` feature). A 1.2 device is byte-for-byte the same
chain as before; a 1.1 device now enables only dynamic rendering, its extensions and the 1.1
features it actually reports.

Evidence: `engine/rhi/src/VulkanDevice.cpp`, `pick_physical_device()` (query chain) and
`create_device()` (creation chain). O3DE gates the same struct on `majorVersion >= 1 &&
minorVersion >= 2` in `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/PhysicalDevice.cpp:552-555`.

VUID: there is no dedicated VUID in the registry for the core-version rule; the constraint is in
the `VkPhysicalDeviceVulkan12Features` / `VkPhysicalDeviceVulkan11Features` validity text. The
generic pNext validity rules are `VUID-VkDeviceCreateInfo-pNext-pNext` and
`VUID-VkDeviceCreateInfo-sType-unique`.

## 2. QueryPool cannot dereference a destroyed Device

Finding: `QueryPool::~QueryPool()` dereferenced `impl_->owner` (a raw `Device::Impl*`). A pool that
outlived its Device was a host use-after-free.

Fix: `Device::Impl` owns a `std::shared_ptr<DeviceLifetimeToken>`. A `QueryPool::Impl` stores a
`std::weak_ptr` to it. `Device::destroy()` marks the token dead and detaches/destroys every pool
before releasing the implementation; the pool destructor only calls `destroy_query_pool()` when
the weak token is still alive. A late pool destructor is therefore a no-op even if a future
teardown order regresses.

Test: `rhi_query_pool_outlives_device` (`tests/unit/rhi/test_rhi_timestamps.cpp`) creates a pool,
destroys the Device, reads `count()` (stored in the pool object) and destroys the pool. Skips
cleanly when timestamp queries are unavailable.

VUID: `VUID-vkDestroyQueryPool-queryPool-00793` requires submitted commands to complete before
destroy; `Device::destroy()` already waits for the device before detaching pools. The host
lifetime was not covered by a VUID.

## 3. Indirect argument and count ranges are validated in release

Finding: `require_indirect_buffer()` only asserted `offset <= buffer_size`; release builds
compiled the assertion out. It also never bounded `offset + count * stride` or the count buffer.

Fix: `clamp_indirect_count()` validates offset alignment (4 bytes), the record/stride
relationship, and the exact spec bound for the last record:
`offset + sizeof(record)` for count 1 and `stride * (count - 1) + offset + sizeof(record)` for
count > 1. A count that does not fit is clamped to the number of whole records present, with a
release log; an invalid offset or stride rejects the command. `validate_count_buffer()` checks
`countBufferOffset` alignment and `countOffset + sizeof(u32) <= size`. `dispatch_indirect()` uses
the same helper for `offset + sizeof(VkDispatchIndirectCommand)`. Zero counts remain valid; a
zero max draw count only validates the offset.

Test: `rhi_indirect_argument_and_count_bounds_are_validated`
(`tests/unit/rhi/test_rhi_indirect.cpp`) exercises zero, `UINT32_MAX` (clamped to one), offset
equal to the buffer size with zero count, a record past the end, an overflowing offset, and a
count offset past the count buffer. Zero/failed cases leave the cleared color unchanged; the
clamped huge count draws exactly the one record.

VUIDs: `VUID-vkCmdDrawIndirect-drawCount-00487`, `-00488`, `-offset-02710`;
`VUID-vkCmdDrawIndexedIndirect-drawCount-00539`, `-00540`;
`VUID-vkCmdDrawIndirectCount-maxDrawCount-03111`, `-stride-03110`,
`-countBufferOffset-02716`, `-04129`;
`VUID-vkCmdDrawIndexedIndirectCount-maxDrawCount-03143`, `-stride-03142`;
`VUID-vkCmdDispatchIndirect-offset-00407`, `-offset-02710`.

## 4. upload_texture uses the format texel size and row pitch

Finding: the single-pointer overload hardcoded `width * 4` as the row pitch. The multi-mip
overload used the cooked-format table (`texture_block_info`) and left
`VkBufferImageCopy::bufferRowLength = 0` for every non-cooked format, ignoring a padded pitch.

Fix: the single-pointer overload derives the tight pitch from `texture_pitch_info()` (8 bytes for
RGBA16F, 4 for RG11B10F/R32F/Depth32F, 2 for R16F, block size for BC/ASTC). The multi-mip
overload uses `texture_pitch_info()` for all formats, accepts any pitch that is at least the
tight pitch and a whole number of blocks/texels, requires `size >= row_pitch * block_rows`, and
writes `bufferRowLength` in texels when the pitch is padded. Tight uploads still pass
`bufferRowLength = 0`, so existing cooked uploads are unchanged.

Tests:
- `rhi_upload_texture_uses_texel_size` (`tests/unit/rhi/test_rhi_compute.cpp`) uploads a 2x2
  RGBA16F image through the single-pointer overload, verifies all 32 bytes, and rejects a
  24-byte payload instead of reading past it.
- `rhi_upload_texture_multi_mip_honours_pitch` uploads a padded 2x2 + 1x1 RGBA16F mip chain with
  sentinel padding, verifies that row 1 comes from the real row (not the padding), verifies mip 1,
  and rejects a pitch smaller than the tight row.

VUIDs: `VUID-vkCmdCopyBufferToImage-bufferRowLength-09106` (multiple of the block width) and
`-09108` (the row stride in bytes must fit 32 bits). The texel-vs-block conversion is the same
one documented for `copy_buffer_to_texture` and cited from
`resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandList.cpp:137-146`.

## 5. Bindless descriptor pool grows for the largest layout

Finding: the update-after-bind pool was created once, sized from the first layout that requested
it. A later layout with a larger `binding.count` exhausted the pool and
`vkAllocateDescriptorSets` failed (or aborted through `VK_CHECK`).

Fix: `Device::Impl` tracks the maximum per-type descriptor capacity and keeps a vector of pools.
When a layout requests more descriptors than the current capacity, a new pool is created with the
maximum of the old and new counts. Older pools stay alive so descriptor sets already allocated
from them remain valid; `Device::destroy()` releases every pool. The newest pool is used for new
sets.

Test: `bindless_pool_grows_for_larger_layout` (`tests/unit/rhi/test_rhi_bindless.cpp`) creates a
1-descriptor update-after-bind layout and set, then a 16-descriptor layout and set, then writes
the older set to prove its pool was not destroyed. Skips when descriptor indexing or a 16-slot
bindless limit is unavailable.

VUIDs: `VUID-VkDescriptorSetAllocateInfo-pSetLayouts-03044` (update-after-bind layout requires an
update-after-bind pool); the exhausted-pool failure is `VK_ERROR_OUT_OF_POOL_MEMORY` rather than a
VUID.

## 6. BLAS geometry ranges are bounds-checked

Finding: BLAS geometry accepted `vertex_offset`, `index_offset`, `vertex_count` and
`index_count` without comparing them to the source buffers, so a bad descriptor built over
out-of-bounds device memory.

Fix: `create_acceleration_structure()` now rejects a BLAS geometry when:
- either buffer or its native handle is missing;
- `vertex_offset` is not 4-byte aligned (the build format is `R32G32B32_SFLOAT`, VUID 03711) or
  `vertex_offset + (vertex_count - 1) * vertex_stride + 12` exceeds the vertex buffer;
- `index_offset` is not aligned to the index size (VUID 03712) or
  `index_offset + index_count * index_size` exceeds the index buffer;
- the TLAS `max_instances` exceeds `maxInstanceCount`.
Primitive counts are derived from the checked `index_count`; an oversized count is rejected with
a log and `nullptr`.

Test: `rhi_blas_rejects_out_of_bounds_geometry` (`tests/unit/rhi/test_rhi_compute.cpp`) builds a
valid 3-vertex/3-index BLAS, then checks that a vertex offset at the buffer end, an index offset
at the buffer end, an index count twice the buffer capacity, and a vertex offset too close to the
end all return `nullptr`. Skips cleanly without ray tracing.

VUIDs: `VUID-vkCmdBuildAccelerationStructuresKHR-geometry-03673` (read-only build input usage),
`-pInfos-03804`/`-03806` (valid vertex/index device addresses), `-pInfos-03711`/`-03712`
(alignment). The buffer-extent bound is our own check, matching the spec's requirement that the
build read only from the queried buffer ranges. O3DE derives `maxVertex` and `primitiveCount`
from the buffer byte counts (`resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/RayTracingBlas.cpp:130-151`).

## Tests and validation

Commands (worktree `rhi-guards`, lock script; `cmake`/`ninja` come from
`C:\Users\Niaow\toolchain`):

```
scripts/build-with-lock.ps1 -Lane rhi-guards -Priority normal -Parallel 2 -Configure -Target whale_tests
scripts/build-with-lock.ps1 -Lane rhi-guards -Priority normal -Parallel 2 -Target whale_pbr
build/windows-x64/bin/whale_tests.exe --filter rhi
```

The RHI suite creates a hidden SDL window with `enable_validation = true`; validation output is
part of the run. The ray-query smoke is the existing
`raytracing_gpu_ray_query_triangle` renderer test, run with the same validation device and skipped
when `DeviceCapabilities::ray_query` is false.

Observed on Intel UHD Graphics (api 1.3.286, validation layer on):

| Run | Tests | Failures | VUID lines | Validation errors |
|---|---|---|---|---|
| Baseline `--filter rhi` (main tree, before This feature) | 21 | 0 | 0 | 0 |
| This feature `--filter rhi` | 26 | 0 | 0 | 0 |
| This feature `--filter bindless_pool_grows_for_larger_layout` | 1 | 0 | 0 | 0 |
| This feature `--filter raytracing_gpu_ray_query_triangle` | 1 | 0 | 0 | 0 (skipped: `VK_KHR_acceleration_structure` unsupported) |

The baseline could only exercise valid inputs, so its zero count is not evidence for the invalid
paths. The six new tests drive the previously untested invalid inputs (oversized indirect count,
count-buffer overrun, short upload, padded mip, larger bindless layout, out-of-range BLAS); they
produce release logs but no VUIDs because each call is rejected before Vulkan. The bindless test
name does not contain `rhi`, so it was run separately. The BLAS negative test skips on this
device. Raw logs: `build/verify-rhi.log`, `build/verify-bindless.log`, `build/verify-rt.log`
(build artefacts, not committed).

## Resources read

`resources/` was read read-only from `C:\Users\Niaow\whale` (the main tree); nothing under it was
modified or staged. Two-room split: no Unreal Engine source informed This feature; the public
reference implementations below were read directly.

| File | Concrete fact used |
|---|---|
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/PhysicalDevice.cpp:552-555` | `VkPhysicalDeviceVulkan12Features` is appended only when the physical device is 1.2; otherwise per-extension feature structs are used. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandList.cpp:137-146` | `bufferRowLength` is in texels, converted from a byte pitch with the format size/block width. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandList.cpp:368-388` | Indirect count draws pass the argument stride and a separate count-buffer offset; the count is bounded by the caller's max sequence count. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/RayTracingBlas.cpp:122-153` | BLAS `maxVertex`, vertex address, index address and `primitiveCount` are derived from buffer offsets and byte counts. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/BindlessDescriptorPool.cpp:33-39` | The bindless pool sizes each descriptor type from the bindless layout and uses one update-after-bind pool. |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp` | Vulkan resource creation/update paths follow the same create-info validation order; no additional hidden constraint found for these paths. |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | Indirect draw/dispatch calls use native records and explicit strides; confirms stride-0 means the tight record. |
| `C:\VulkanSDK\1.4.363.0\share\vulkan\registry\validusage.json` | Exact VUIDs quoted above (indirect bounds, count-buffer offset, copy row length, descriptor pool, query pool, BLAS input). |

## Follow-ups (not fixed here)

- `VkPhysicalDeviceVulkan11Features` on a 1.1 device still enables only `multiview`, and the
  device chain uses the same struct. A future feature needing another 1.1 bit should add it to
  that struct, not a standalone alias.
- Indirect count values are still produced by the GPU. The CPU validates the range of records
  and `maxDrawCount`, but cannot validate the value written by a shader; `VUID-vkCmdDrawIndirectCount-countBuffer-02717`
  remains a shader-author contract bounded by `maxDrawCount`.
- `draw_indirect`/`draw_indexed_indirect` with `draw_count > 1` also needs the
  `multiDrawIndirect` core feature (`VUID-vkCmdDrawIndirect-drawCount-02718`). Device creation
  does not enable it today, so the RHI's multi-draw surface is only safe for count 0 or 1 until a
  capability gate is added. This feature did not change that policy.
- BLAS index values are not read back on the CPU. The buffer extents are checked, but a shader or
  importer that writes an index greater than `vertex_count - 1` is still a device-side fault. A
  future debug pass could validate indices on upload.
- The bindless pool grows by allocating another pool; it never compacts old pools. A renderer that
  creates many differently sized bindless layouts should cache one layout or add a pool-retirement
  path.
- `TextureUploadMip::size` is a lower bound now (tail padding is accepted). Callers that expect a
  strict equality check should assert it on their side.
