---
title: "RHI v2: compute, storage, indirect, timestamps (R0)"
---
# RHI v2: compute, storage, indirect, timestamps (R0)

Status: implemented.
Scope: the R0 RHI foundation for the deferred renderer. No existing raster pass changed
behavior; the forward path renders identically.

## 1. Capabilities

`rhi::Device::capabilities()` reports the feature set discovered at device creation:

| Capability | Field | Intel UHD (reference) |
|---|---|---|
| Compute pipeline + dispatch | `compute` | true, groups 65536³, 1024 invocations, 32 KiB shared |
| Storage buffers / storage images | `storage_image`, `DescriptorType` | true (RGBA8 storage image) |
| Indirect draw | `indirect_draw` | true |
| Multi-draw indirect | `multi_draw_indirect`, `max_draw_indirect_count` | true, limit 4294967295 (`VkPhysicalDeviceFeatures::multiDrawIndirect`) |
| Indirect draw first instance | `draw_indirect_first_instance` | true (`VkPhysicalDeviceFeatures::drawIndirectFirstInstance`) |
| Indirect draw count | `indirect_draw_count` | true (`VkPhysicalDeviceVulkan12Features::drawIndirectCount`) |
| Indirect dispatch | `indirect_dispatch` | true |
| Timestamps | `timestamps`, `timestamp_period_ns` | true, 52.083 ns per tick |

The device still uses one graphics+compute queue. Compute is recorded into the same command
buffer as graphics; there is no async compute or queue ownership transfer in R0.

`DeviceDesc::max_api_version` caps the core version used by the RHI (`Vulkan11`, `Vulkan12`,
`Vulkan13`, or `Latest`). The instance version, feature chains, extensions and indirect-count
command are gated together; `DeviceCapabilities::api_version` reports the selected version and
`physical_device_api_version` the driver version. See `docs/rhi-v11.md`.

### Resource surface

- `BufferUsage::Storage`: `STORAGE_BUFFER | TRANSFER_DST | TRANSFER_SRC`.
- `BufferUsage::Indirect`: `STORAGE_BUFFER | INDIRECT_BUFFER | TRANSFER_DST | TRANSFER_SRC`.
  A culling compute pass can fill draw/dispatch arguments in place.
- `TextureUsage::Storage`: adds `VK_IMAGE_USAGE_STORAGE_BIT`; creation rejects formats without
  `VK_FORMAT_FEATURE_STORAGE_IMAGE_BIT`.
- `TextureDesc::arrayed`: forces a 2D array view even when `layers == 1`, for shaders that declare
  `sampler2DArray`/an arrayed image. Multi-layer textures already expose an array view; `layers`
  alone still selects 2D below two layers. `Texture::is_arrayed()` reports the default view.
- `TextureLayout::General`: read/write storage image layout.
- `DescriptorType::StorageBuffer` and `DescriptorType::StorageImage`.
- `ShaderStage::Compute`.
- `PipelineDesc::push_constant_size` and `ComputePipelineDesc::push_constant_size`.

## 2. Usage

### Compute pipeline and dispatch

```cpp
const rhi::DescriptorBinding binding{
    0, rhi::DescriptorType::StorageBuffer, rhi::ShaderStage::Compute};
auto layout = device.create_descriptor_set_layout({&binding, 1});
auto set = device.create_descriptor_set(*layout);
set->write_storage_buffer(0, storage_buffer);

const rhi::DescriptorSetLayout* layouts[] = {layout.get()};
rhi::ComputePipelineDesc desc;
desc.spirv = compute_spirv;
desc.descriptor_layouts = layouts;
desc.push_constant_size = sizeof(u32);
auto pipeline = device.create_compute_pipeline(desc);

device.command_list().bind_compute_pipeline(*pipeline);
device.command_list().bind_compute_descriptor_set(0, *set);
device.command_list().push_compute_constants(&count, sizeof(count));
device.command_list().dispatch(groups_x, groups_y, groups_z);
```

`push_constants()` targets the bound graphics pipeline; `push_compute_constants()` targets the
bound compute pipeline. Both use one range starting at offset 0.

### Storage images

```cpp
rhi::TextureDesc desc;
desc.width = 1280; desc.height = 720;
desc.format = rhi::TextureFormat::Rgba16Float;
desc.usage = rhi::TextureUsage::Storage | rhi::TextureUsage::Sampled |
             rhi::TextureUsage::TransferSrc;
auto image = device.create_texture(desc);

set->write_storage_image(0, *image);

commands.transition(*image, rhi::TextureLayout::General);
// dispatch that writes the image
commands.transition(*image, rhi::TextureLayout::ShaderRead);
```

### Indirect draws and dispatches

```cpp
// Compute culling fills these in place; BufferUsage::Indirect carries storage+indirect usage.
commands.bind_compute_pipeline(*cull_pipeline);
commands.bind_compute_descriptor_set(0, *cull_set);
commands.push_compute_constants(&visible_count, sizeof(visible_count));
commands.dispatch(1);
commands.compute_to_graphics_barrier();

commands.bind_pipeline(*raster);
commands.bind_vertex_buffer(*vertices);
commands.bind_index_buffer(*indices);
commands.draw_indexed_indirect_count(*args, 0, *count, 0, max_draws);
// dispatch_indirect(), draw_indirect(), draw_indexed_indirect() and
// draw_indirect_count() are also available.
```

Argument layouts are the native Vulkan records (`VkDrawIndirectCommand`,
`VkDrawIndexedIndirectCommand`, `VkDispatchIndirectCommand`). Stride `0` selects the tightly
packed record size.

### Synchronization

`CommandList::buffer_barrier(buffer, source, destination)` covers storage hazards:

```cpp
// Storage readback
commands.buffer_barrier(*storage, rhi::BufferAccess::ShaderWrite,
                        rhi::BufferAccess::TransferRead);
// Culling output consumed by an indirect draw
commands.buffer_barrier(*args, rhi::BufferAccess::ShaderWrite,
                        rhi::BufferAccess::IndirectRead);
```

Global helpers exist for the common cases: `compute_to_graphics_barrier()` (shader writes to
shader reads, indirect/vertex/index reads, attachment output) and
`graphics_to_compute_barrier()` (attachment/uniform/indirect reads to shader writes). The
generic `memory_barrier(MemoryScope, MemoryScope)` takes `All`, `Compute`, `Graphics`, or
`Transfer`.

### Timestamps

The existing query-pool path is unchanged and is the R0 timestamp mechanism:

```cpp
auto pool = device.create_query_pool(2);          // nullptr when unsupported
commands.write_timestamp(*pool, 0);               // begin pass
// record pass
commands.write_timestamp(*pool, 1);               // end pass
// Device::end_frame() copies results into the slot staging buffer.
// After begin_frame() retires that slot's fence:
std::array<u64, 2> ticks;
if (device.query_pool_results(*pool, ticks)) {
    const f64 ms = double(ticks[1] - ticks[0]) * device.timestamp_period_ns() / 1e6;
}
```

Results are never waited on: the copy is part of the frame command buffer and becomes readable
when the frame slot fence retires, `Device::frames_in_flight()` frames later (two by default,
three with `DeviceDesc::frames_in_flight = 3`). The renderer's `Profiler` already brackets the
graph and every live pass through this API and keeps an eight-frame record ring.

### FrameGraph

```cpp
renderer::TextureHandle reads[] = {depth};
renderer::TextureHandle writes[] = {lighting_target};
graph.add_compute_pass("r0_compute", reads, writes,
                       [&](rhi::CommandList& commands) { /* dispatch */ });
graph.add_read("gbuffer", gbuffer_a);

renderer::FrameGraph::RasterTargets targets;
targets.color = scene_color;
graph.add_indirect_pass("gbuffer_indirect", targets,
                        [&](rhi::CommandList& commands) { commands.draw_indexed_indirect_count(...); });
graph.add_pass_dependency("gbuffer_indirect", "r0_compute");
```

Compute passes transition reads to `ShaderRead` and writes to `General`; their texture writes
join the existing RAW/WAW/WAR versioning. `add_pass_dependency()` orders passes that only share
a storage buffer (compute culling before an indirect raster pass) and keeps the producer live
even when it declares no graph texture. Raster pass semantics are unchanged;
`add_indirect_pass()` is a labeled raster pass. Storage buffers are not graph-owned resources in
R0, so the callback owns their barriers.

## 3. Tests

`tests/unit/rhi/` runs against a real hidden-window device; every test skips cleanly when no
Vulkan device is available.

| Test | What it proves |
|---|---|
| `rhi_compute_storage_buffer_increment` | compute pipeline from SPIR-V, push constants, storage buffer descriptor, dispatch, readback |
| `rhi_compute_storage_image_write` | RGBA8 storage image, Undefined→General→TransferSrc transitions, readback |
| `rhi_framegraph_compute_pass_registration` | compute pass registration, storage write versioning, culling with a side effect |
| `rhi_indirect_dispatch_reads_argument_buffer` | `vkCmdDispatchIndirect` from a storage/indirect buffer |
| `rhi_indirect_draw_count_zero_draws_nothing` | GPU-filled arguments + count: count 0 leaves the clear color, count 1 draws |
| `rhi_indirect_draw_plain_record` | `vkCmdDrawIndirect` with a host-initialized record |
| `rhi_timestamps_non_decreasing_and_non_blocking` | query pool creation, two-frame delayed read, non-decreasing ticks |

Shader sources live in `tests/shaders/` and are compiled by CMake with `glslangValidator`
(`VULKAN_SDK`). The tests read SPIR-V from `build/windows-x64/bin/shaders`.

## 4. Limitations (R0)

- One queue. Compute and graphics are interleaved in one command buffer; async compute is out
  of scope until it wins at least 5% with no added hazards.
- No descriptor indexing, bindless arrays, or timeline semaphores.
- Storage images always use `VK_IMAGE_LAYOUT_GENERAL`; storage-specific optimal layouts are not
  used.
- Push constants use a single range at offset 0. Separate vertex/fragment/compute ranges would
  need a new field.
- FrameGraph still owns textures only. Storage buffers, indirect argument buffers, and query
  pools are external; buffer hazards are explicit in pass callbacks.
- Indirect count is enabled only when `drawIndirectCount` is present (core 1.2). A
  `max_api_version` of `Vulkan11` disables it and `draw_*_indirect_count()` rejects the call. The
  caller must check `capabilities().indirect_draw_count`.
- Query pools are reset once per frame slot and share one pool across the two in-flight frames.
  Results are valid for the most recently retired frame only.
- No pipeline cache or mesh shaders. Multi-draw indirect is enabled when
  `multiDrawIndirect` is present, with a per-record fallback below the device limit or when the
  feature is absent (`docs/rhi-v11.md`).
- Format additions deferred to their consumer milestones: `R8_UNORM`, `R8G8_UNORM`, and
  `D24S8` are not in `TextureFormat` yet.

### R1 extension: four color attachments

R1 updated one RHI surface that was previously capped at two color attachments. This is a required
capability of the GBuffer, not a semantic change to existing passes:

- `PipelineDesc::color_format2` and `color_format3` were added; `color_attachment_count` accepts
  1-4.
- `CommandList::begin_rendering_mrt(std::span<Texture* const> colors, ...)` was added; the
  two-texture overload delegates to it.
- Render-pass fallback (`force_render_pass`) creates cached passes and framebuffers for up to four
  color attachments.

The forward path still records one or two attachments exactly as in R0.

## 5. What R1 (GBuffer / clustered lights) needs

1. **GBuffer pass**: use the existing `Rgba8Srgb`, `Rg16Float`, `Rgba8Unorm`, `Rg11b10Float`
   formats and add an octahedral normal encode; no new RHI API is required.
   (R1 implementation note: it uses four attachments, so the MRT extension above is required. The
   normal target is RGBA16F world-space rather than octahedral; see `docs/deferred.md`.)
2. **Deferred lighting compute**: create one `ComputePipelineDesc` per permutation, bind
   GBufferA-D and depth as combined samplers, write `Rgba16Float` through `write_storage_image`,
   and use `add_compute_pass` with reads = GBuffer/depth and writes = lighting.
3. **Cluster culling**: storage buffers for cluster ranges (`uint2`) and light index lists;
   `BufferUsage::Storage` input and output. Emit indirect argument records into
   `BufferUsage::Indirect`, then `add_pass_dependency("lighting", "cluster_cull")` or use
   `compute_to_graphics_barrier()` in the callback.
4. **Depth prepass**: raster pass with the existing `D32_SFLOAT` target and `depth_write=true`.
5. **Forward+ toon/transparency**: keep the forward pass, read the same cluster buffers, and
   call `graphics_to_compute_barrier()` only if compute consumes raster output in the same
   frame.
6. **FrameGraph**: R1 should add buffer handles (or a buffer-resource registration path) so
   cluster and indirect buffers are versioned by the graph instead of by hand. Aliasing stays
   off until the disjoint-lifetime proof exists.
7. **Formats**: add `R8_UNORM` / `R8G8_UNORM` for SSAO and `D24S8` if a stencil consumer appears;
   both are format-table additions plus feature checks, not new synchronization.
8. **Timestamps**: keep the per-pass `Profiler` scopes; lighting and cluster cull become two
   more named passes. Validate p95 against the R1 budget (7.5 ms GPU at 720p).

## 6. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRHI.cpp` | `GRHIMaxDispatchThreadGroupsPerDimension` is clamped from `limits.maxComputeWorkGroupCount` (lines 1059-1061), and timestamp support is gated on a non-zero `timestampPeriod` (line 900). |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h` | `FRHIComputePipelineState` owns an `FRHIComputeShader` (lines 1116-1137), so compute pipelines are first-class resources rather than a graphics-pipeline flag. |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | GPU-driven draws call `vkCmdDrawIndexedIndirectCount(commandlist, args, args_offset, count, count_offset, max_count, sizeof(VkDrawIndexedIndirectCommand))` (line 8029); indirect dispatch is a separate `vkCmdDispatchIndirect` path (line 8042). |
| `resources/godot/servers/rendering/rendering_device.cpp` | `storage_buffer_create()` always sets `BUFFER_USAGE_STORAGE_BIT`, and `STORAGE_BUFFER_USAGE_DISPATCH_INDIRECT` promotes the same buffer to a dispatch argument buffer (lines 1513-1528). |
| `resources/VulkanEngine_Izana/Renderer/code/sources/Renderer_Passes.cpp` | Cluster culling records one `vkCmdDrawIndexedIndirect` per run of commands sharing argument buffers (lines 446-461) and uses one compute-to-consumer barrier to publish the cluster lists to fragment shading (lines 199-205). |

`resources/` was read read-only from `C:\Users\Niaow\whale`; nothing under it was modified.
