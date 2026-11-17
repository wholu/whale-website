---
title: "Asynchronous compute"
---
# Asynchronous compute

Status: opt-in (`--async-compute`, default off). Without the flag every pass is recorded in the
single graphics command buffer, exactly as before. With the flag the Glint L1 probe update moves to
a second command ring and the graphics submission waits for it before the stages that sample the
probe atlases.

![Glint probe field updated on the async compute ring](screenshots/async-compute.png)

Captured with
`whale_pbr --deferred --glint --async-compute --deterministic --width 1280 --height 720 --frames 60 --dump-frame docs/screenshots/async-compute.png`,
validation enabled, 0 VUID messages.

## What moved

`GlintPass::record_probe_passes()` records `glint.probe_bounds` (only with `--glint-quality`),
`glint.probe_trace`, `glint.probe_update` and `glint.probe_border`. In the default path those four
dispatches are FrameGraph compute passes inside the graphics command buffer. With `--async-compute`
they are recorded into the ring's command buffer instead and submitted before the graphics
submission.

Nothing else moved. The deferred lighting pass, the L2 surface cache and the reflection passes stay
on the graphics queue; they consume the atlases through the semaphore described below.

The probe work is a good candidate: it reads the previous frame's atlases and the host-written
volume/box/IBL data, writes the atlases and the probe-state/bounds/ray buffers, and the only
graphics consumer is deferred lighting.

## Queue model

At device creation the RHI resolves the request once (the queue has to be part of
`VkDeviceCreateInfo`):

| Mode | When | `overlaps` | Behaviour |
|---|---|---|---|
| `Dedicated` | a queue family has `VK_QUEUE_COMPUTE_BIT` without `VK_QUEUE_GRAPHICS_BIT` | true | a real second timeline; graphics and compute submissions can run concurrently |
| `Overlay` | no compute-only family; a second queue of the graphics family, or the family's only queue | false | identical command recording, semaphores and ownership code; the driver serialises the submissions, so there is no overlap |
| `Disabled` | `enable_async_compute` is false | false | the pre-existing single-queue device |

`Device::async_compute_support()` reports the resolution, the selected family and a reason string;
`DeviceCapabilities`/`NativeDeviceHandles` are unchanged. On the Intel UHD validation host the
driver exposes one queue family (`GRAPHICS|COMPUTE|TRANSFER`, one queue), so the ring runs in
**Overlay** mode: the feature is fully exercised but no overlap is possible. The `Dedicated` path
compiles and is covered by the same code, but this machine cannot demonstrate it — see
[Limits](#limits-and-follow-ups).

`DeviceDesc::enable_async_compute` requests the ring. The RHI allocates, per frame slot:

* a command pool and primary command buffer on the async family,
* a fence (the completion query),
* `compute_done[slot]`, signalled by the compute submission and waited by graphics,
* `graphics_done[slot]`, signalled by the graphics submission and waited by the next compute
  submission,
* and one `CommandList` whose `queue_family` is the async family.

### Per-frame sequence

```text
frame F (R = Device::frames_in_flight(); slot s = F % R)

  begin_frame()                 waits in_flight[s] (graphics F-R), acquires the swapchain image
  compute_command_list()        begins the ring command buffer for slot s
      acquire_texture(atlas, graphics_family -> General)   // ownership transfer, see below
      glint.probe_trace / update / border
      release_texture(atlas, graphics_family)
  submit_compute()              waits graphics_done[(s+R-1)%R]  (graphics F-1)
                                signals compute_done[s]
  graphics list
      acquire_texture(atlas, compute_family -> ShaderRead)
      <frame graph: shadow, GBuffer, deferred lighting, post>
      release_texture(atlas, compute_family)
  end_frame()                   graphics submission:
                                  waits image_available[s]  at ALL_GRAPHICS | TRANSFER
                                  waits compute_done[s]     at FRAGMENT | COMPUTE
                                  signals render_finished[image], graphics_done[s]
```

`submit_compute()` is called by the sample right after recording the probe passes, before it records
the graphics command buffer, so the CPU can keep recording while the GPU is already busy. When the
ring is enabled but a frame records no compute work (for example `--async-compute` without
`--glint`), `end_frame()` still submits an empty command buffer: that consumes both semaphores
exactly once per frame, which is what makes re-signalling them legal.

### Why the fragment/compute stages

The compute semaphore gates only `VK_PIPELINE_STAGE_FRAGMENT_SHADER_BIT |
VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT`. Everything earlier in the graphics submission — vertex and
index fetch, indirect arguments, depth-only shadow raster — may run while the async queue is still
computing. The compute stage is included because deferred lighting and the Glint surface-cache
passes are compute dispatches recorded through the FrameGraph, not fragment work.

With a single submission per frame the wait cannot be narrowed further: gating at, say,
`COLOR_ATTACHMENT_OUTPUT` would not order a compute (storage-image) consumer. Splitting the frame
into pre/post submissions is the next step if the overlap needs to cover GBuffer fragment work.

## Ownership transfer and barriers

The probe atlases are persistent and created `EXCLUSIVE`, so a queue-family transfer is required in
Dedicated mode. `CommandList` gained two helpers:

| Call | Recorded on | Effect |
|---|---|---|
| `release_texture(texture, destination_family)` | the family that currently owns it | image barrier `srcQueueFamilyIndex = current`, `dstQueueFamilyIndex = destination`, layout unchanged, `srcAccessMask` = the writes of the current layout (`SHADER_WRITE` for `General`), `dstAccessMask = 0`, source stage = the layout's stage, destination stage `BOTTOM_OF_PIPE` |
| `acquire_texture(texture, source_family, new_layout)` | the receiving family | image barrier `srcQueueFamilyIndex = source`, `dstQueueFamilyIndex = current`, `srcAccessMask = 0`, `dstAccessMask` = the new layout's access, source stage `TOP_OF_PIPE`, destination stage = the new layout's stage; the tracked layout becomes `new_layout` |

Both are no-ops when the families match (Overlay), so the same sample code is correct in both modes.

The pair is ordered by the semaphores: the graphics submission that releases the atlas also signals
`graphics_done`, and the next compute submission waits for it before recording its acquire. In the
other direction the compute submission signals `compute_done` after its release and the graphics
submission waits at `FRAGMENT|COMPUTE` before its acquire. A texture is never used between its
release and its acquire.

Shared buffers need no ownership transfer. `probe_state` is written by the compute queue and read by
deferred lighting; the binary semaphore signal/wait is the memory dependency that makes those writes
visible to the gated stages, and the compute→graphics direction is the same wait. `volume`,
`probe_bounds` and `rays` are written and read by the compute queue only.

Layout tracking (`Texture::Impl::layout`) is global to the texture as before; the acquire applies the
transition so the graph's later `transition(ShaderRead)` is a no-op read-only barrier.

## Fallback

The workload selection is a single condition, `async_compute_enabled && glint_enabled`, computed
from the device support and the flag:

* no `--async-compute`: `GlintPass::add_to_graph()` runs as before; the frame is byte-identical to
  the build without the flag;
* `--async-compute` on a device whose ring could not be created: the sample logs the reason and
  keeps the graphics-queue path;
* `--async-compute` without `--deferred`/`--glint`: the ring is created and submits empty command
  buffers, the frame is unchanged.

Parity is by construction (same shaders, same descriptor sets, same dispatch order) and is checked
by the tests below.

## Flags

| Flag | Default | Effect |
|---|---|---|
| `--async-compute` | off | requests the ring and moves the Glint probe passes onto it |

## Tests

`whale_tests --filter async_compute` = **8/8**:

| Test | What it pins |
|---|---|
| `rhi_async_compute_capability_gate_is_clean_when_not_requested` | a default device reports `Disabled`, a non-empty reason, and resolves both queue-family queries to graphics |
| `rhi_async_compute_queue_selection` | `Dedicated` iff a compute-only family exists; Overlay family equals graphics; `overlaps` matches the mode |
| `rhi_async_compute_submit_semaphore_smoke` | record → `submit_compute()` → `end_frame()`; the storage readback is visible after the frame; a second submit in one frame is rejected |
| `rhi_async_compute_output_parity_over_frames` | 6 frames of the same dispatch on the async ring vs the graphics list produce identical buffers |
| `rhi_async_compute_ownership_transfer_bookkeeping` | release keeps the layout, acquire applies it, the compute-written storage image is readable on the graphics queue |
| `rhi_async_compute_fence_reuse` | 5 frames with more submissions than slots, non-blocking completion queries, no host wait between frames |
| `rhi_async_compute_resize` | a swapchain rebuild mid-run does not strand the ring |
| `async_compute_glint_sample_matches_graphics_queue` | spawns `whale_pbr` twice (320x180, 6 deterministic frames) and requires a 0-delta image |

`--filter rhi` = **15/15**, `--filter glint` = **51/51**.

## Validation matrix

Every row ran with `VK_LAYER_KHRONOS_validation` enabled; the logs were grepped for `VUID-` and
`[vulkan]`.

| Run | Result |
|---|---|
| `whale_pbr --headless --deferred --glint --async-compute --deterministic 320x180 --frames 6` | clean |
| same with `--glint-quality` (bounds pass on the ring) | clean |
| same with `--glint-surfaces --glint-reflections` (graphics-queue compute consumers of the atlas) | clean |
| `whale_pbr --headless --async-compute --deterministic 320x180 --frames 6` (ring with no compute work) | clean |
| `whale_pbr --headless --deferred --glint --async-compute --deterministic 1280x720 --frames 60 --dump-frame` | clean |
| `whale_pbr --headless --deferred --glint --deterministic 1280x720 --frames 60` (fallback) | clean |

An early build emitted `VUID-vkQueueSubmit-pSignalSemaphores-00067` on the no-work path (a graphics
semaphore re-signalled before the compute submission consumed it). The fix is the empty compute
submission described above; it is pinned by the no-work row.

## Parity

| Pair | Resolution / frames | Result |
|---|---|---|
| graphics queue vs async ring | 320x180, 6 deterministic | 0 bad px / 57600, max delta 0, MAE 0, SSIM 1.000000 |
| graphics queue vs async ring | 1280x720, 60 deterministic | 0 bad px / 921600, max delta 0, MAE 0, SSIM 1.000000 |

The 1280x720 pair is the captured frame (`docs/screenshots/async-compute.png`) against the same
command without `--async-compute`.

## Cost

Host: Intel UHD Graphics (Vulkan 1.3.286), **Debug** build (`windows-x64`), 1280x720, quality medium.
`whale_pbr --bench --frames 120 --warmup 30`, three runs, medians. The bench `graph` scope is the
graphics submission, so in async mode it does not include the probe passes; the sync column includes
them.

| Metric | Graphics only | Async ring | Delta |
|---|---:|---:|---:|
| `graph` GPU p50 | 27.13 ms | 23.05 ms | -4.08 ms (scope change, see below) |
| `graph` GPU p95 | 30.86 ms | 28.91 ms | -1.95 ms |
| probe trace GPU p50 / p95 | 0.527 / 0.567 ms | — | moved off the graphics submission |
| probe update GPU p50 / p95 | 1.216 / 2.367 ms | — | moved |
| probe border GPU p50 / p95 | 0.023 / 0.033 ms | — | moved |
| probe passes, p50 sum | 1.77 ms | — | the work the ring carries |

Run-to-run spread on this host is ±2.3 ms for the graph scope (sync runs: 25.56 / 27.13 / 27.87 p50),
so the 4.08 ms graph-scope delta is *not* a frame-time win: the graphics submission is shorter by
the probe passes (~1.77 ms) plus noise, and the ring carries those 1.77 ms on another submission.
Adding them back gives 24.8 ms vs 27.1 ms, still inside the spread.

End-to-end, which includes both submissions and present (`--headless --deterministic`, 240 frames at
1280x720, three runs each):

| Run | Graphics only | Async ring |
|---|---:|---:|
| 1 | 4.97 s (20.7 ms/frame) | 4.87 s (20.3 ms/frame) |
| 2 | 4.85 s (20.2 ms/frame) | 4.84 s (20.2 ms/frame) |
| 3 | 4.92 s (20.5 ms/frame) | 4.84 s (20.2 ms/frame) |
| median | 20.5 ms/frame | 20.2 ms/frame (-0.4%) |

Honest reading: on this host the ring is **Overlay**, so the submissions are serialised and the
expected win is zero; the measured difference is inside noise. The feature's value is structural — the
queue, the semaphores, the ownership transfer, the completion query and the workload split — not a
frame-time win on an integrated GPU with one queue family. A dedicated compute family (discrete
GPU) is where the 1.77 ms of probe work can be hidden behind geometry; that configuration is not
available for measurement here.

## Limits and follow-ups

* **Overlay only on this host.** Intel UHD exposes one queue family with one queue, so no measured
  overlap and no hardware exercise of the release/acquire ownership path. Run the same tests on a
  discrete GPU to validate `Dedicated`; the mode is selected automatically.
* **One graphics submission per frame.** The compute wait gates fragment and compute stages of the
  whole submission, so GBuffer fragment work cannot overlap. Splitting the graph into pre/post
  submissions is the next lever.
* **No compute-side timestamps.** `QueryPool` readback is copied by the graphics command buffer at
  `end_frame()`, so the moved passes are no longer inside any GPU scope. A per-slot pool owned by the
  ring would need its own reset/readback path; until then the async pass cost is reported from the
  synchronous run, which executes the same shaders.
* **The wait is conservative.** Gating at `FRAGMENT|COMPUTE` also gates every fragment shader in
  the frame, not just the consumers of the atlases. Per-pass fences (timeline semaphores) would
  narrow it.
* Ember particles were considered and remain on the graphics queue: their update writes the sprite
  vertex buffers directly, so the same split would add a wait in the vertex stage without a
  different ownership story.
* Three frames in flight landed on `frame3`; the compute ring
  is sized from `Device::frames_in_flight()` and the previous-graphics wait follows the ring depth
  (`docs/frames-in-flight.md`). The async-compute three-frame test covers it.

## Resources read

Behaviour and technique only; no source, identifiers, comment text or shader text were copied.
`docs/design/clean-room-policy.md` and `docs/design/naming.md` were followed; "async compute",
"queue family ownership transfer" and "binary semaphore" are generic Vulkan terms.

| Path | Used for |
|---|---|
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandQueueContext.cpp` | queue-class → family selection order (graphics first, then a compute/copy family), one queue per family budget |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandQueue.cpp` | submit shape: one fence per submission, empty work batch with only a fence, semaphore list per submit |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Device.cpp` | queue family property query and device-level queue ownership |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp` | `VkQueueFlags` filtering, per-family queue count clamping before `VkDeviceQueueCreateInfo`, `VK_QUEUE_FAMILY_IGNORED` barrier defaults |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | family scan order and `vkQueueSubmit2`/wait-semaphore submission shape |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI` | queue contract only; not read for implementation |

Engine files read first and changed: `engine/rhi/include/whale/rhi/Device.h`,
`engine/rhi/include/whale/rhi/Resources.h`, `engine/rhi/src/VulkanDevice.cpp`,
`engine/renderer/src/Glint.cpp`, `engine/renderer/src/FrameGraph.cpp`,
`engine/renderer/src/DeferredLighting.cpp`, `samples/pbr/main.cpp`,
`tests/unit/rhi/gpu_test_context.h`, `tests/CMakeLists.txt`.
