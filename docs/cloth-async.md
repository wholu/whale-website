---
title: "Cloth async frame-slot readback"
---
# Cloth async frame-slot readback

Status: implemented. This note documents the frame-slot path of
`renderer::GpuClothSolver` (`engine/renderer/GpuCloth.*`), which replaces the
synchronous `submit_immediate` + readback in the shipping frame loop. The
colour-batched XPBD kernel itself is unchanged; see `docs/gpu-cloth.md` for the
solver, data layout and parity measurements.

## Problem

The first GPU cloth version recorded one immediate command list, submitted it,
waited for the queue and then mapped the staging buffers before returning from
`step()`. On the reference Intel UHD machine a 5k cape costs roughly 11-17 ms of
host wall time per frame in a Debug build, almost all of it waiting for work the
host cannot overlap with the rest of the renderer. The cloth result is only
needed by the next frame's vertex upload, so that wait is avoidable.

## API

```cpp
// after Device::begin_frame(), with the same slot numbering as the device
solver.begin_frame(slot);              // adopt a retired previous result, no wait
solver.set_goal(palette);              // updates the CPU goal contract
solver.record(commands, slot, dt);     // append dispatches + staging copy
device.end_frame();                    // the renderer submits the frame
// on a later frame
solver.resolve_readback(slot);         // optional explicit poll, no wait
```

* `begin_frame(slot)` polls every pending slot, newest first.
* `record(commands, slot, dt)` uploads that slot's goal and collider buffers and
  records the whole substep loop plus the position/state staging copies into the
  frame's own `rhi::CommandList`. It never submits and never waits.
* `resolve_readback(slot)` maps one retired staging pair. It returns `false`
  when the slot has no pending submission or its fence has not retired.
* `step(dt)` remains the synchronous path for tools and `--cloth-sync`.

The slot index is a ring index `0 .. frame_slots()-1` and must match the device
frame slot (`frame_index() % frame_slots()`) so host writes happen after the
device waited on that slot's fence.

## Slot lifecycle

| Stage | Host action | GPU state |
|---|---|---|
| 1. record | upload goal/colliders for slot, record the loop and two copies | slot is marked pending with `recorded_frame = device.frame_index()` |
| 2. end_frame | device submits the frame command buffer under the frame fence | submission for the slot is in flight |
| 3. begin_frame (later) | `Device::frame_completed(recorded_frame)` is polled | if retired: staging holds the result; if not: slot stays pending |
| 4. resolve | `Buffer::read()` the staging pair, copy to `positions_/normals_/velocities_`, `Cloth::adopt_state()` | slot is free and can be recorded again |

`Device::frame_completed(frame)` is the fence abstraction. `begin_frame()`
waits on the fence of the slot it is about to reuse, so every frame older than
that fence has retired; the device keeps the newest retired index in
`completed_frame`. `wait_idle()` and a swapchain rebuild mark every submitted
frame complete. No `vkWaitForFences` or `vkQueueWaitIdle` is issued by the poll.

### Two slots (default)

`kGpuClothFrameSlots = 2`. While frame `N` records into slot `N % 2`, slot
`(N-1) % 2` is the candidate readback. On a GPU that is one frame behind, that
slot is often still in flight at the next `begin_frame()`, which is the
documented missed case: the solver keeps the last resolved state and logs once.
The result therefore has 1-2 frames of latency depending on how far the GPU has
progressed. At the start of the next frame the remaining slot's fence is known
to have retired (the device waited on it), so no staged frame is ever lost: a
stale pending slot is either resolved before it is reused or released without
adoption because a newer result is already current.

### Three slots (optional)

`GpuClothSolverDesc::frame_slots = 3` (clamped to `[2, 3]`) widens the window:
each ring slot is reused three frames later, exactly the device's three-frame
fence horizon, so the previous two frames have both retired when a slot comes
back. `whale_pbr --frames-in-flight 3` passes the device count automatically. It
costs one more goal/collider buffer pair, two more staging buffers and two more
descriptor sets. The kernel, dispatch count and GPU time are identical. Use it
when the renderer keeps an extra frame queued or when a capture must avoid the
first-frame miss. At three slots the displayed result can be up to three frames
old; it never blocks the host.

## Fences and lifetime safety

* Per-slot host-visible resources: `goal`, `colliders`, `position_staging`,
  `state_staging`. Shared GPU resources (`positions[2]`, `state`, constraints)
  are ordered by the single graphics/compute queue.
* `record()` is only valid between `Device::begin_frame()` and `end_frame()`.
  At that point the device has waited on the slot's fence, so rewriting the
  slot's goal/collider buffers cannot race an older submission.
* Descriptor sets are indexed `slot * 2 + position_parity`, because `record()`
  binds one set per position ping-pong parity and each set points at that slot's
  goal/collider buffers.
* A slot with an unresolved submission is refused by `record()`; this is the
  ring-exhaustion guard. An out-of-range slot is also refused.
* `destroy()`, a disabled solver, a teleport/reset import and the synchronous
  path wait once. `blocking_sync_count()` exposes how often; a steady async loop
  leaves it at zero. Teleport/reset discards pending readbacks immediately and
  restarts the display state from the CPU pose, then the import waits once
  before rebuilding buffers, so no pre-teleport result can reach the new history.
* Missed slots: `positions()`/`normals()`/`velocities()` keep the last resolved
  arrays. `dropped_slots()` counts them and the solver logs the first real miss
  once (a first-frame pipeline warm-up is counted but not logged because there is
  no previous state to display).

## Frame-graph integration

The dispatches and copies are appended to the frame's command list, which is the
same list the `FrameGraph` executes. The sample records the cloth pass right
after `Device::begin_frame()` and before `FrameGraph::execute()`, because the
result is read back to the CPU and uploaded into the dynamic cape mesh for the
same frame. It is therefore not a graph node yet: `FrameGraph::add_compute_pass`
only takes texture reads/writes and culls passes that do not feed a texture, and
the cloth pass is driven by host state that changes every frame.

The remaining hook, if the mesh ever consumes the GPU positions directly, is to
register `frame_graph.add_compute_pass("cloth.sim", {}, {}, record_callback)` and
order it before the skinned/cloth raster pass with `add_pass_dependency`. That
needs a stable callback object instead of the sample's per-frame lambda and a
`add_side_effect`/dependency edge for the external storage buffers. Keeping the
current record order avoids a graph rebuild every frame.

## Cost

Reference reference machine: Intel UHD Graphics, Windows, Debug build (`-O0` host;
SPIR-V is unaffected by host build type). 5k cape, 3 substeps, 5 iterations, one
plane collider, wind 20 m/s, 427 dispatches/frame. `gpu_cloth_async_cape_cost`
measures the synchronous `step()` and the asynchronous host work in one process:

| Path | Host time / frame | What it includes |
|---|---:|---|
| Synchronous `step()` (old) | 10.4-17.8 | record, `submit_immediate`, `vkQueueWaitIdle`, both staging reads |
| Async `record()+resolve()` | 5.5-7.4 | goal/collider upload, command recording, staging map/copy, `adopt_state` |
| Sample `--cloth` | 7.3-10.6 vs 20.6 | the sample's own per-frame cloth counter, async vs `--cloth-sync` |

The measured win is entirely on the CPU side. The GPU still runs the same 427
dispatches and the same two staging copies; no shader was changed. The readback
itself is not free (about 3.2-4.5 ms in this Debug build, dominated by the copy
and `Cloth::adopt_state()`'s CPU normal recompute); the saving is the removed
queue wait and the ability to overlap cloth work with the rest of the frame. A
release build reduces the resolve cost but not the GPU work.

An async readback can miss a fence when the GPU is more than one frame behind.
The solver then reuses the last result for the visible frame, which is why the
latency contract is "1-2 frames, never a host stall".

## Tests

`--filter gpu_cloth` covers 12 cases. The async cases are:

| Case | Contract |
|---|---|
| `gpu_cloth_async_previous_frame_matches_cpu` | 30 frames vs the CPU reference at the resolved frame index; worst delta, zero drops/waites on a deterministic harness |
| `gpu_cloth_async_dropped_slot_keeps_last_state` | resolving an unsubmitted frame reports a miss, keeps the previous arrays, counts once |
| `gpu_cloth_async_teleport_and_reset_clear_history` | teleport, reset and swapchain resize import the new pose, discard pending slots, bounded stretch |
| `gpu_cloth_async_slot_capacity_and_fence_exhaustion` | three-slot clamp, out-of-range refusal, double-record refusal |
| `gpu_cloth_async_matches_sync_path` | async result equals the synchronous GPU path after 30 frames |
| `gpu_cloth_async_cape_cost` | prints the host cost table above |

The existing synchronous cases (`one_step_matches_cpu`, `sixty_steps_stay_bounded`,
zero-constraint, pinned, 5k benchmark) are unchanged and still pass.

## Validation and capture

`whale_pbr --headless --frames 90 --width 1280 --height 720 --cloth
--dump-frame docs/screenshots/cloth-async.png` runs the async path with Vulkan
validation enabled. No VUID or object-lifetime message is printed; the 5k cape
mesh is visible and the run exits 0. `--cloth-sync` runs the old path with the
same scene.

## Resources read

| Path | Contract or technique used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/ClothingSystemRuntimeCommon/Private/ClothingSimulation.cpp` | Bounded delta/teleport contract: a requested reset is applied atomically, and a result that arrives for an older simulation step must not overwrite the post-reset state. Used for the teleport epoch/discard rule. |
| `resources/UnrealEngine/Engine/Plugins/Animation/DeformerGraph/Shaders/Private/DataInterfaceCloth.ush` | GPU consumer streams: positions and normals are separate GPU-readable streams; the async path copies the position and vertex-state streams per slot. |
| `resources/WickedEngine/WickedEngine/Jolt/Physics/SoftBody/SoftBodyMotionProperties.cpp` | Substep/velocity contract: velocity is reconstructed from the position delta, so the staging copy must be taken after the final substep and the final normals pass. |
| `resources/godot/modules/godot_physics_3d/godot_soft_body_3d.cpp` | Pins/stiffness: pinned vertices snap to the animated goal, so a teleport must invalidate in-flight readbacks rather than blend them. |
| `docs/design/clean-room-policy.md` | Contract-only reading; no reference source, identifiers or serialized layout copied. |
| `docs/design/naming.md` | C++ naming for the frame-slot API. |
| `docs/gpu-cloth.md`, `docs/cloth.md` | Existing kernel, data layout, CPU fallback and teleport rules. |

The reference reading was limited to the contracts listed above. No code,
comments, shader text or data layout was copied; the slot/fence design follows
the in-tree `GpuSkinCache` frame-slot pattern and the RHI's existing two-frame
submission loop.
