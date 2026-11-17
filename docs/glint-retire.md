---
title: "Glint surface-cache retirement: stable page table and slot-keyed retire ring"
---
# Glint surface-cache retirement: stable page table and slot-keyed retire ring

Status: implemented. Base `8f1e775`. Lane `glint-retire`, 2026-11-03 UTC. All numbers were
produced on the Intel UHD validation device with the validation layer enabled.

This fixes the Glint surface-cache residency defect:
`GlintSurfaceCachePass::update_frame()` replaced `cards_`/`pages_`/`boxes_` and recreated every
descriptor set whenever the page table changed. `rhi::Buffer` destroys its Vulkan handle in its
destructor (`engine/rhi/src/VulkanDevice.cpp:456-467`), while the previous submissions could still
read the buffer (the RHI only waits the fence of the slot it is about to reuse,
`engine/rhi/src/VulkanDevice.cpp:3347-3357`). A moving camera that remapped pages could therefore
free GPU resources still in flight.

## 1. What changed

There were two hazards, not one:

1. **The cache's own resources.** The old path destroyed the card, page and box tables and the
   per-slot descriptor sets on the frame of a residency change.
2. **Downstream bindings.** `DeferredLighting` (`engine/renderer/src/DeferredLighting.cpp:466-468`)
   and `GlintReflectionsPass` (`engine/renderer/src/GlintReflections.cpp:481-486`) bind
   `pages_buffer()` once, when the graph is built. Replacing that buffer on a later residency
   change left those descriptor sets pointing at the old allocation.

The fix removes the reallocation for the common path and adds a fence-checked retire ring for the
paths that genuinely replace objects.

### 1.1 Stable page table with a per-slot staged copy

`pages_` is now a single device-local storage buffer allocated by `configure()`. A residency
change never touches it:

- `GlintSurfaceResidency` still produces the page plan, and `set_residency()` increments
  `page_table_version_` when the table changes.
- `stage_page_table()` converts the CPU records and writes them into the current frame slot's
  host-visible `page_staging` buffer. This is safe because `begin_frame()` already waited that
  slot's fence, so the previous use of the staging buffer has retired.
- `record_page_table_upload()` records `copy_buffer(staging -> pages_)` plus explicit barriers at
  the start of the frame (`HostWrite -> TransferRead`, `TransferWrite -> ShaderRead`, then a
  `Transfer -> Compute` memory barrier). The copy is ordered with the frame that recorded it, so
  older submissions keep reading the older contents.
- `glint.surface_pages` is the first graph pass (it depends on `glint.probe_border`, and
  `glint.surface_capture` depends on it). The direct-recording path
  (`record_build_passes`) records the same copy first.

Because the table address is stable, the deferred-lighting and reflection descriptor sets stay
valid for the life of a configure. No `vkQueueWaitIdle` is issued: the page table is created with
`create_buffer(nullptr, ...)`, avoiding the staging-copy path in
`Device::create_buffer` that waits the queue (`engine/rhi/src/VulkanDevice.cpp:3727`).

### 1.2 Slot-keyed retire ring for replaced objects

`GlintSurfaceRetireRing` holds `GlintRetiredBatch` records in one bucket per frame slot:

```
bucket   = recorded_frame % frames_in_flight
batch    = { recorded_frame, buffers, sets }
destroy  when Device::frame_completed(batch.recorded_frame)
```

`collect()` is a non-blocking fence poll; it never waits. `recorded_frame` is the last frame the
pass accepted (`frame_index_`), which may already have been recorded when `configure()` or
`set_probe_resources()` is called. That is conservative: the batch is destroyed once that frame's
slot fence has retired, at the next `update_frame()`. The queue is in order, so
`frame_completed(k)` is monotonic (`engine/rhi/src/VulkanDevice.cpp:4862-4864`).

The ring is used by:

| Path | Objects retired |
|---|---|
| `configure()` (reconfigure, card-count change) | cards, page table, boxes, surface atlas, indirect and scratch atlases, probe atlas, every slot's descriptor sets |
| `set_probe_resources()` | every slot's descriptor sets (the tables/atlases are unchanged) |
| staging-buffer size change | the old per-slot page staging buffer |

A normal residency change retires nothing: only the page-table contents change.

### 1.3 Teardown, resize and device loss

- `destroy()` calls `retire_.clear()` after the device is idle (the sample calls
  `Device::wait_idle()` before the teardown block); this is the only unconditional destruction
  path and it also covers device-loss teardown.
- A swapchain rebuild marks every submitted frame complete inside
  `Device::Impl::recreate_swapchain` (`engine/rhi/src/VulkanDevice.cpp:3175-3180`), so the next
  `update_frame()` drains the ring without a wait.
- A lost device never reaches the ring again; `destroy()` clears it.

## 2. Regression tests

`whale_tests --filter glint`: **64 tests, 0 failures**. The lane adds:

| Test | Gate |
|---|---|
| `glint_retire_ring_waits_for_the_recording_slot_fence` | Simulated RHI fence timeline for 2 and 3 slots. Every batch retired at frame N is destroyed exactly at frame N+R (one extra frame for R=2, two for R=3); no batch is destroyed at the retirement frame; each destroy observes `frame_completed(recorded_frame)`. 23 batches per depth, bytes balanced. |
| `glint_retire_ring_repeated_changes_resize_and_teardown` | Three batches per frame for 20 frames; a simulated swapchain rebuild (`idle()` + collect) drains everything; no early destroy; `clear()` on teardown drops the remaining buckets; counters balance. Prints the host bookkeeping cost. |
| `glint_surface_residency_change_is_retire_safe` | GPU, 2 and 3 frames in flight, validation enabled. 432 cards over two clusters 400 m apart with a 64-page atlas; the camera alternates clusters for 18 frames, so the page table is remapped almost every frame. Checks: page-table uploads occurred; **no** buffer or descriptor set was replaced and `cards_buffer()/pages_buffer()/surface_buffer()/indirect_buffer()` stayed at the same addresses; a mid-flight `set_probe_resources()` retires the descriptor sets through the ring; a resize at frame 8; the ring drains to zero after idle; teardown balances retired/destroyed. |

Measured test output (Intel UHD, debug build; the timing lines are noisy on the shared host):

```
    glint retire ring: 2 slots, 23 batches, destroy delay 1 frame(s)
    glint retire ring: 3 slots, 23 batches, destroy delay 2 frame(s)
    glint retire ring: 2 slots, 60 batches, resize drained, teardown ok
    glint retire ring: 3.6-12.7 us per retire+poll cycle (synthetic 32-batch average)
    glint retire ring: 3 slots, 60 batches, resize drained, teardown ok
    glint surface retire: 2 slots, 20 table uploads, 1 generations, 0 bytes, 0.26-0.41 ms/frame residency update
    glint surface retire: 3 slots, 22 table uploads, 1 generations, 0 bytes, 0.33-0.81 ms/frame residency update
```

`--filter frames_in_flight`: **6 tests, 0 failures**, including the 2-vs-3-frame deterministic
capture parity.

Validation: zero `VUID-` and zero `[vulkan]` lines in both filter logs and in the capture logs
below.

## 3. Visual parity and capture

The fix changes when resources are destroyed, not what is rendered. A 120-frame 1280 x 720
capture with the requested flags:

```powershell
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-diffuse `
        --deterministic --headless --frames 120 --width 1280 --height 720 `
        --no-auto-exposure --no-taa --frames-in-flight 2 --dump-frame build/glint-retire-2.png
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-diffuse `
        --deterministic --headless --frames 120 --width 1280 --height 720 `
        --no-auto-exposure --no-taa --frames-in-flight 3 --dump-frame build/glint-retire-3.png
```

| Capture | SHA-256 |
|---|---|
| pre-fix binary (`C:\Users\Niaow\whale`, base `8f1e775`), 2 frames | `F987EF56986B5EB3173BF07340FD05B96F3B4217323D77BF2C6138D741BF9725` |
| this lane, 2 frames | `F987EF56986B5EB3173BF07340FD05B96F3B4217323D77BF2C6138D741BF9725` |
| this lane, 3 frames | `F987EF56986B5EB3173BF07340FD05B96F3B4217323D77BF2C6138D741BF9725` |

The three images are byte-identical. `docs/screenshots/glint-retire.png` is the 1280 x 720
2-frame capture.

### 3.1 Camera motion

`whale_pbr` has no headless camera-motion flag and its courtyard has 30 cards against 256 hi-res
pages, so a static sample run cannot remap a page even when the camera moves. Adding a sample
camera sweep was outside this lane's scope. Moving-camera residency churn is exercised instead by
`glint_surface_residency_change_is_retire_safe`, which drives the real pass and a real Vulkan
device (validation on) with a two-cluster scene and alternating camera positions under 2 and 3
frames in flight. The sample captures above cover the requested flag set, teardown and
validation cleanliness.

## 4. Cost

Before the redesign, a residency change called `Device::create_buffer(pages, data)`, which uploads
through a staging buffer and **waits the queue** (`engine/rhi/src/VulkanDevice.cpp:3727`). On this
host that measured 23-37 ms per churn frame and serialised the CPU with the GPU.

After the redesign:

| Path | Host cost | GPU cost |
|---|---|---|
| Steady frame, unchanged table | one `pending_batches()` check (returns immediately) | none |
| Residency-change frame | rebuild the 432-entry record array, host memcpy 13.8 KB into the slot staging buffer, one ring bump | one 13.8 KB `vkCmdCopyBuffer` + barriers at the start of the frame |
| `configure()` / `set_probe_resources()` | one vector move per replaced object + fence poll; no wait added by the ring | none |

Measured residency-update (`update_frame`) cost in the churn test: **0.26-0.41 ms/frame (2 slots)**
and **0.33-0.81 ms/frame (3 slots)** across runs, the same order as the static update (0.22-1.75 ms
on the shared host). The ring itself adds one fence poll per pending bucket; the synthetic
32-batch worst case measures 3.6-12.7 us per retire+poll in the debug test build, and steady-state
churn has no pending batches.

Pending memory is bounded by the ring depth: at most one page-table staging buffer per slot
(`cards * 32` bytes: 13.8 KB at 432 cards, 128 KB at 4096) plus the retired generation count
(<= frames in flight). A batch with only descriptor sets holds no buffer bytes.

## 5. Resources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was modified or
committed. Only residency/retire and buffer-lifetime contracts were used; no code, identifiers,
shader text or formats were copied. A two-room split was not needed: the implementation follows
the RHI's own fence contract plus the public/permissive references below, and no UE source was
translated.

| Path | Lines / role | Contract used |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenScene.cpp` | 1625-1645 | A page returned to the free heap is keyed by the frame index in which it was last used. Our `recorded_frame` watermark serves the same role. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenScene.cpp` | 2159-2178 | Eviction only proceeds when `LastFrameUsed + MaxFramesSinceLastUsed <= current frame`; reuse is delayed by a frame budget rather than an immediate free. Our ring destroys a batch only after `frame_completed(recorded_frame)`. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/ReleaseQueue.h` | 16-24 | Vulkan objects are queued for deferred release and a reference is held until the GPU has flushed the last frame that used them. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Device.cpp` | 633-635, 959-961 | The release queue's collect latency is `frameCountMax - 1`, and collection happens at the begin-frame boundary. Our per-slot buckets and `update_frame()` collect follow the same boundary rule. |
| `resources/godot/servers/rendering/renderer_rd/environment/gi.cpp` | 462-470, 1155-1160 | A two/three-deep ping-pong set is allocated up front and freed only when the feature is disabled; per-frame work swaps targets instead of reallocating. This is the pattern behind the per-slot staging buffers. |
| `resources/WickedEngine/WickedEngine/wiScene.cpp` | 630-704 | DDGI buffers are recreated only when the resource is invalid (grid/serialization change) and dropped on disable, not per frame. Confirms that the resource set should be tied to configuration, not to residency. |

Internal contracts read (not third-party resources): `engine/rhi/src/VulkanDevice.cpp:3347-3357`
(slot fence before reuse), `:3727` (create-buffer upload wait), `:4862-4864` (`frame_completed`),
`:3175-3180` (swapchain rebuild marks all frames complete).

## 6. Risks and follow-ups

- **`configure()` still reallocates and uploads synchronously.** It is a configuration-time path
  (the sample calls it once at startup), and the ring keeps the old generation alive across the
  transition, but a runtime reconfigure will still pay `Device::create_buffer`'s upload wait. A
  caller that reconfigures mid-run must also rebuild the frame graph so its descriptors bind the
  new tables. Moving the uploads to the same staged-copy path is a separate, smaller lane.
- **A begun frame is assumed to be submitted.** `record_page_table_upload()` clears the slot's
  pending flag when the copy is recorded. The RHI always submits a recorded frame in
  `end_frame()`; an aborted frame between record and submit would leave the shared table one
  version behind until the next residency change. No current caller does that.
- **The page table is now host-visible staging + one device-local copy.** The copy is 13.8 KB at
  432 cards (128 KB at 4096) and is only recorded on a table change, so it is far cheaper than the
  old reallocation, but it is not free. A future merge of several remaps per frame could skip
  versions that are superseded before recording.
- **Only the sample's consumers were audited.** Any future pass that caches `pages_buffer()` or
  the atlases at graph-build time is safe as long as it does not call `configure()`; the stable
  address guarantee is documented on the accessor.
