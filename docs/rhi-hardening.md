---
title: "RHI hardening: capture sizing, readback visibility, async waits, RT accounting"
---
# RHI hardening: capture sizing, readback visibility, async waits, RT accounting

Status: implemented. Lane: `rhi-hardening`. Scope: `engine/rhi/**`,
`engine/renderer/src/FrameGraph.cpp` (backbuffer usage only), `tests/unit/rhi/**` and this
document. No asset, `resources/` or staging changes were made.

This feature closes the strict RHI review findings. Every change either rejects an invalid
call before a Vulkan command is recorded, or adds a dependency the validation layer cannot
infer across a queue/host boundary.

## 1. `capture_texture` sizes staging from the real format

Finding: the destination buffer was sized as `width * height * 4`. `vkCmdCopyImageToBuffer`
writes the image's actual texel or block size: RGBA16F is 8 B/texel, R16F is 2 B/texel, and a
BC7/ASTC image is 16 B per 4x4 (or 6x6) block. A 2x2 RGBA16F capture therefore wrote 32 bytes
into a 16-byte staging buffer.

Fix: `Device::capture_texture()` resolves the checked `TextureFormat` from the `VkFormat`
(`to_texture_format`, which returns false for an unknown format instead of defaulting to BGRA8),
derives the tight row pitch from `texture_pitch_info()`, computes
`row_pitch * ceil(height / block_height)` with overflow checks, and rejects a staging buffer
that is too small before recording the copy. It also requires `VK_BUFFER_USAGE_TRANSFER_DST_BIT`
on the staging buffer and `TextureUsage::TransferSrc` on the texture. The copy remains tightly
packed (`bufferRowLength = 0`).

Test: `rhi_capture_texture_rgba16f_staging_size` uploads a 2x2 RGBA16F image, rejects a
24-byte staging buffer, captures into a 32-byte buffer, and checks all eight half-float
components of every texel. Skips when RGBA16F is unsupported.

## 2. Readback has an explicit transfer-to-host dependency

Finding: `capture_texture` and `vkCmdCopyQueryPoolResults` wrote host-visible buffers without a
`TRANSFER -> HOST` buffer barrier. `Buffer::read()` had no documented synchronization contract.

Fix:
- `capture_texture` records a `VkBufferMemoryBarrier` with `srcAccessMask = TRANSFER_WRITE`,
  `dstAccessMask = HOST_READ`, `TRANSFER -> HOST`, covering the exact capture span. The image
  layout is restored after the barrier.
- `end_frame()` records the same barrier for each query-pool staging buffer immediately after
  `vkCmdCopyQueryPoolResults`.
- `Buffer::read()` documents that the producing submission must have completed and that a
  transfer writer must record `buffer_barrier(..., TransferWrite, HostRead)` (or use a readback
  helper that does). The queue fence/wait itself does not create the memory dependency, and no
  validation layer can see a host read racing the device.

Tests: the capture test above runs with validation enabled and exercises the new buffer barrier.
The existing timestamp suite (`rhi_timestamps`) exercises the query-pool barrier on every
timestamped frame.

## 3. Async-compute wait stage covers every consumer

Finding: the graphics submission waited on `compute_done` only at
`FRAGMENT_SHADER | COMPUTE_SHADER`. A transfer copy, vertex fetch or indirect argument read can
consume memory the async submission wrote, so it could execute before the semaphore signalled.

Fix: `Device::end_frame()` waits at
`ALL_GRAPHICS | TRANSFER | DRAW_INDIRECT | COMPUTE_SHADER`. `ALL_GRAPHICS` covers vertex input,
vertex/tessellation/geometry/fragment and attachment stages; the other bits cover transfer,
indirect and compute consumers. The comment previously claiming that vertex/indirect transfer
work is "free to run" is removed from the header.

Test: `rhi_async_compute_ownership_transfer_bookkeeping` now records the compute dispatch and the
graphics transfer copy in the same frame. The copy reads the storage image on the transfer stage,
which is exactly the consumer the old mask left ungated. It still verifies the release/acquire
pair and the 64/128/191/255 pixel values.

## 4. RT tracked bytes are paired and exact

Finding: `create_rt_device_buffer()` and `create_rt_host_buffer()` called
`profiling::note_allocation(requirements.size)`, but:
- AS storage stored `sizes.accelerationStructureSize` as `allocation_size` while the allocation
  used `VkMemoryRequirements::size`;
- build scratch was freed without `note_deallocation`;
- the TLAS instance table was freed (destructor and grow path) without `note_deallocation`.

Fix: both helpers return the exact `VkMemoryRequirements::size` through an out parameter.
`AccelerationStructure::Impl` stores that value for AS storage and for the instance table.
Every free path now calls `note_deallocation` with the stored size: AS storage, instance table
(destructor and reallocation), and the per-build scratch buffer.

Test: `rhi_rt_tracked_bytes_round_trip` snapshots `profiling::tracked_bytes()`, creates and
builds a BLAS, creates and builds a TLAS with an instance, checks that bytes grew, and checks
that the counter returns exactly to the snapshot after both structures are destroyed. Skips
(and counts a GPU skip) when ray tracing is unavailable.

## 5. Swapchain depth creation fails cleanly and the backbuffer carries real usage

Finding: `create_swapchain()` pushed the result of `create_texture_internal(Depth32Float)`
without checking it. A device that cannot create D32 depth returned a null entry that was
dereferenced by the framebuffer loop and by `Device::depth_buffer()`. Separately,
`Texture::set_native_image()` hardcoded `COLOR | TRANSFER_SRC | TRANSFER_DST` even when the
surface did not advertise a transfer bit, and `FrameGraph::import_backbuffer()` reported the
same hardcoded set. A clear/copy/capture on such a swapchain recorded an invalid command.

Fix:
- Each depth texture is checked; a null fails `create_swapchain()` with a log naming the image
  index and the D32 depth-attachment requirement.
- `Device::Impl::swapchain_usage` records the TextureUsage subset actually requested on the
  images. `Device::swapchain_usage()` exposes it, and `set_native_image()` takes it and maps only
  those bits to `VkImageUsageFlags`.
- `FrameGraph::import_backbuffer()` reports `device_.swapchain_usage()`.
- `clear_color`, `copy_texture`, `copy_texture_to_buffer`, `copy_buffer_to_texture` and
  `copy_buffer` reject a missing transfer bit with a release log instead of recording the
  command.

Tests: the full `rhi` and `frame_graph` suites run on a validation-enabled swapchain and exercise
the backbuffer import. The capture test exercises the new staging/transfer checks. A device
without D32 depth attachment cannot be simulated on this host; the null path is a direct guard.

## 6. Frame-gated capture readback

Finding: `capture_texture` recorded the image-to-buffer copy and a transfer-to-host barrier on
the producing frame's command buffer, but exposed no completion token. The host barrier made the
bytes visible to a host read; it did not make `Buffer::read()` safe while the GPU still owned the
staging buffer. Callers therefore had to call `end_frame()` and then `wait_idle()` (or poll
`frame_completed()` for the producing frame). There was no per-slot readback fence or automatic
retirement.

Fix:
- `ReadbackTicket` is filled by `capture_texture(..., ReadbackTicket*)` on success. The existing
  `capture_texture(Texture&, Buffer&, u32 layer = 0)` signature still compiles and behaves as
  before; a null ticket asks for no token. A failed capture leaves `ticket->valid == false`.
- The ticket stores the producing frame index, submission-ring slot and depth, plus stable
  Device and Buffer identities. It names the submission, not the slot, so it survives slot wrap.
- `Device::readback_status()` is the non-blocking query: `Ok`, `Pending`,
  `NotSubmitted`, `InvalidTicket`, `DeviceLost` or `Error`. It calls `vkGetFenceStatus`, never
  `vkWaitForFences`.
- `Device::wait_readback(ticket, timeout_ns)` reuses the slot's existing per-frame graphics fence
  (`in_flight[slot]`) and issues one bounded `vkWaitForFences`. It never calls
  `vkDeviceWaitIdle()`. `timeout_ns` is clamped to `kReadbackMaxTimeoutNs` (5 s); there is no
  unbounded mode. Expiry returns `Timeout` and leaves the ticket usable.
- Slot reuse is handled without a stale fence read. If the slot's newest submitted frame is newer
  than the ticket, `begin_frame()` already waited that slot's fence before resetting it, so the
  producing submission must have retired. If the slot has not been reused, the fence still belongs
  to the ticket's frame and is waited directly. Waiting a ticket twice is idempotent because a
  successful wait advances the submission watermark used by `frame_completed()` as well.
- `VK_ERROR_DEVICE_LOST` latches an `Impl::device_lost` flag and all later waits return
  `DeviceLost` without touching Vulkan.
- `Device::read_buffer(buffer, ticket, data, size, offset, timeout)` is the checked read: it
  validates the device and buffer identities, waits for the ticket, and only then calls
  `Buffer::read()`. `Buffer::read()`'s documentation now states the exact contract: it performs no
  synchronization and requires `wait_idle()`, `frame_completed(producer)`, or a successful ticket
  wait first.

Tests (`tests/unit/rhi/test_rhi_readback.cpp`, validation enabled, 2 and 3 frames in flight):
- `rhi_readback_ticket_survives_later_frames_without_wait_idle` captures in frame N, checks
  `NotSubmitted` before `end_frame()`, submits frames N+1 and N+2 without `wait_idle()`, waits the
  ticket, and compares every RGBA16F texel exactly. It also waits twice, rejects a pre-submission
  read, and rejects a ticket passed with the wrong staging buffer.
- `rhi_readback_ticket_survives_slot_wrap` captures in frame N, advances to N+R where the same slot
  is reused by a second capture, then waits both tickets and compares both images exactly.
- `rhi_readback_wait_timeout_is_bounded_and_recoverable` queues 256 MiB of transfer work in frame
  N-1, captures in frame N, and observes `Timeout` from a zero-budget wait (`Timeout` and `Ok` are
  the only permitted outcomes), then recovers with the 5 s bound. The measured run printed
  `zero-budget wait: Timeout` / `bounded recovery wait: Ok`. Passing a timeout four times the cap
  is clamped and returns immediately once retired.
- `rhi_readback_rejects_invalid_tickets` rejects empty, foreign-device, wrong-ring and wrong-slot
  tickets without reading memory.
- `rhi_capture_texture_rgba16f_staging_size` keeps the old `end_frame()` + `wait_idle()` path
  working.

## Validation

Commands:

```
scripts/build-with-lock.ps1 -Lane rhi-readback -Priority normal -Parallel 2 -Configure -Target whale_tests
scripts/build-with-lock.ps1 -Lane rhi-readback -Priority normal -Parallel 2 -Target whale_tests
build/windows-x64/bin/whale_tests.exe --filter rhi
build/windows-x64/bin/whale_tests.exe --filter frame_graph
build/windows-x64/bin/whale_tests.exe --filter gpu
build/windows-x64/bin/whale_tests.exe --filter screen_space_ssr_courtyard
build/windows-x64/bin/whale_tests.exe --filter screen_space_ssr_no_temporal_capture_is_byte_identical
build/windows-x64/bin/whale_tests.exe --filter clearcoat_deferred_courtyard_validation_clean_1280x720
```

Results on Intel UHD Graphics (api 1.3.286, validation layer on), 2026-11-06 UTC:

| Run | Tests | Failures | Skipped | Validation errors / VUID lines |
|---|---|---|---|---|
| `--filter rhi` | 39 | 0 | 2 | 0 |
| `--filter frame_graph` | 5 | 0 | 0 | 0 |
| `--filter gpu` | 107 | 0 | 2 | 0 |
| `--filter screen_space_ssr_courtyard` | 4 | 0 | 0 | 0 |
| `--filter screen_space_ssr_no_temporal_capture_is_byte_identical` | 1 | 0 | 0 | 0 |
| `--filter clearcoat_deferred_courtyard_validation_clean_1280x720` | 1 | 0 | 0 | 0 |

The two RHI skips are the ray-tracing cases (no `VK_KHR_acceleration_structure` on this host);
the two GPU skips are the ray-query and perf-gated cloth-cost cases. The SSR captures use
`--ssr-readback` / `--dump-frame` with `--validation` and the clearcoat capture uses
`--dump-frame` with `--validation`; no log contained a `VUID-` line or `validation error`.

## Resources read

Fence/readback patterns were checked, not staged:

- `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` — `frame_fence[fr][queue]`
  creation (3076-3097) and the per-buffer-index wait/reset path (6870-6905): a frame slot's fence
  is waited only when that slot is reused.
- `resources/WickedEngine/WickedEngine/Jolt/Compute/VK/ComputeQueueVK.cpp` — readback queue fence
  (169-181) and `Wait()` (274-281), the pattern of one fence per queued readback.
- `resources/VulkanEngine_Izana/Renderer/code/sources/Present_Sync.cpp` — bounded
  `vkWaitForFences(..., PRESENT_FENCE_TIMEOUT_NS)` (125-157) with an explicit timeout/device-loss
  branch instead of an unbounded wait.
- `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/TimelineSemaphoreFence.cpp` —
  `WaitOnCpuInternal` waiting a pending fence value (142-158), the general "name the submission,
  not the slot" retirement model.

No `resources/` or `assets/` file was modified or staged.
