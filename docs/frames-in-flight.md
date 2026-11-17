---
title: "Frames in flight (2 or 3)"
---
# Frames in flight (2 or 3)

`DeviceDesc::frames_in_flight` selects the depth of the RHI submission ring. It is
clamped to `[2, 3]`; the default stays **2**, so existing captures and goldens are
unchanged. `whale_pbr --frames-in-flight 3` opts into the three-frame path and logs
both the requested and the resolved count:

```
[rhi] device ready: 3 frames in flight
[app] frames in flight: 3 (requested 3)
```

The async-compute ring follows the same count. `Device::frames_in_flight()` is the
single source of truth for every caller-owned ring (camera/material UBOs, TAA/Rivet
parameters, Glint probe state, skin palettes, cloth slots, virtual-texture feedback,
Ember simulation state, Strata cull uniforms/HZB, decal and outline parameters).

## Ring map

With `R = Device::frames_in_flight()` and `s(N) = N % R`:

| Resource | Owner | Sized by | Reused by |
|---|---|---|---|
| `command_pools[s]`, `command_buffers[s]` | device | `R` | frame `N + R` |
| `image_available[s]` semaphore | device | `R` | frame `N + R` |
| `in_flight[s]` fence | device | `R` | frame `N + R` |
| `submitted[s]`, `submitted_frame[s]` | device | `R` | frame `N + R` |
| `ReadbackTicket` | caller | frame index + Device/Buffer token | never; names the submission, not the slot |
| query-pool readback buffers `[s]` | each `QueryPool` | `R` | frame `N + R` |
| compute pool/buffer/fence `[s]` | device (async ring) | `R` | frame `N + R` |
| `compute_done[s]` semaphore | device (async ring) | `R` | compute→graphics |
| `graphics_done[s]` semaphore | device (async ring) | `R` | graphics→compute |
| `render_finished[image]` semaphore | device | swapchain images | presentation |
| backbuffer/depth/framebuffer `[image]` | device | swapchain images | acquired image |
| camera, light, view, shadow UBOs `[s]` | `whale_pbr` `FrameResources` | `R` | frame `N + R` |
| per-frame descriptor sets `[s]` | `whale_pbr` | `R` | frame `N + R` |
| TAA/Rivet params and sets `[s]` | pass | 3 | frame index `% 3` |
| Decal and outline params `[s]` | pass | 3 | frame index `% 3` |
| Glint volume block and sets `[s]` | `GlintPass` | `R` | frame index `% R` |
| Glint L2 slots `[s]` | `GlintSurfaceCachePass` | `R` | frame index `% R` |
| Glint reflection slots `[s]` | `GlintReflectionsPass` | `R` | frame index `% R` |
| skin palette/cache instance `[s]` | `GpuSkinCache` | `R` | frame `N + R` |
| cloth solver slots `[s]` | `GpuClothSolver` | `R` | frame `N + R` |
| volumetric-fog uniforms/sets `[s]` | `VolumetricFogPass` | 3 (active prefix used) | frame index `% R` |
| deferred-lighting slots `[s]` | `DeferredLightingPass` | span length (`R`) | frame index `% R` |
| Lux slots `[s]` | `LuxPass` | span length (`R`) | frame index `% R` |
| Strata cull uniforms + HZB `[s]` | `StrataCuller` / `StrataHzbPass` | `R` | frame `N + R` |
| virtual-texture feedback/staging `[s]` | `VirtualTexture` | `R` | frame `N + R` |
| Ember per-frame simulation `[s]` | `EmberPass` | `R` | frame `N + R` |

Visual history is a different concept from the submission ring. The ring holds
state the CPU writes (uniform blocks, descriptor sets, command buffers); history
holds state the GPU reads and writes (TAA colour, probe atlases, HZB depth).

## Synchronization contract

`begin_frame()` waits **only** `in_flight[s(N)]`. Frames older than that fence are
complete because the graphics queue is in-order and every frame submits one graphics
command buffer. The fence retirement publishes:

* `Device::frame_completed()` up to `N - R` (deferred readbacks),
* that slot's timestamp readback,
* the slot's command pool, command buffer and `image_available` semaphore,
* the slot's host-written uniform rings,
* a successful `Device::wait_readback(ticket)` for a `capture_texture()` recorded on that frame.

Capture readback no longer needs a device-wide idle. `capture_texture(..., ReadbackTicket*)`
stores the producing frame index and slot; `wait_readback()` waits that slot's `in_flight` fence
once with a finite timeout (5 s cap) and `read_buffer()` validates the ticket against the Device
and staging Buffer before calling `Buffer::read()`. A ticket survives slot reuse because it names
the frame submission: if a newer frame has already reused the slot, `begin_frame()` waited the
old fence before resetting it. Waiting twice is idempotent, and `VK_ERROR_DEVICE_LOST` latches
`ReadbackStatus::DeviceLost` instead of hanging. The raw `Buffer::read()` path is still unchecked;
its documentation states the exact contract.

`end_frame()` waits `image_available[s(N)]` at all graphics/transfer stages and,
when async compute submitted this frame, `compute_done[s(N)]` at `ALL_GRAPHICS`,
`TRANSFER`, `DRAW_INDIRECT` and `COMPUTE_SHADER`, the stages that can consume
compute output. It signals `render_finished[image]` for present and
`graphics_done[s(N)]` for the compute ring.

The compute submission for frame `N` waits `graphics_done[s(N-1)]` — the previous
graphics submission, not the oldest queued one. With two slots this is the other
slot; with three it is `(s + R - 1) % R`. This is the only place where the old
two-slot parity assumption was encoded, and it now follows `R`.

A swapchain rebuild calls `vkDeviceWaitIdle`, destroys/recreates image-owned objects
and keeps the per-slot submission ring. Every slot fence is signalled at that point,
so the next `begin_frame()` reuses a retired slot.

## History rules

* **Frame `N` reads visual history from `N - 1`.** TAA/Rivet history, the Lux
  resolve history and the Strata HZB cut are previous-frame inputs. They live in
  persistent textures/buffers; the graphics queue orders frame `N-1`'s writes before
  frame `N`'s reads even when both are queued.
* **Frame `N` reuses host state written by `N - R`.** That is the slot whose fence
  `begin_frame()` waited on. Any CPU write before that fence is a race.
* **GPU history rings may stay two deep when no host write is involved.** TAA/Rivet
  use one history texture plus a copy pass; Lux writes both of its two history
  textures every frame and reads `N % 2` (a GPU-ordered ping-pong). These are not
  frame-in-flight rings; widening them buys nothing and costs memory.
* **Virtual-texture feedback reads `N - R`.** With two frames in flight this is the
  historical two-frame readback. With three it becomes three frames, because the
  `N - 2` fence is *not* necessarily retired when `begin_frame()` waits only
  `N - 3`. The ring depth and the read distance are the same value.
* **Strata HZB is previous/current.** Frame `N` culls against the pyramid frame
  `N - 1` built and then writes its own slot. The HZB storage ring follows `R`;
  the cull uniform ring follows `R`; both use `(s + R - 1) % R` for the previous
  slot.
* **Cloth adopts the newest retired slot.** The solver polls
  `Device::frame_completed()` and never waits; a slot that has not retired keeps the
  last resolved state. With `R = 3` the display result can be up to three frames
  old, but no host write can race an in-flight read.
* **Glint probe atlases are persistent and GPU-ordered.** Only the small per-frame
  volume uniform block and descriptor sets are ringed. The L2 radiosity history is
  an atlas written/read by the compute passes in submission order.
* **Skin palettes are one instance per frame slot.** `GpuSkinCache` is created with
  `instance_capacity = Device::frames_in_flight()`; frame `N` writes instance
  `s(N)` after its fence retired.

## Tests

| Test | File | Covers |
|---|---|---|
| `rhi_frames_in_flight_reports_requested_depth` | `tests/unit/rhi/test_rhi_frames_in_flight.cpp` | 2 and 3 resolve as requested |
| `rhi_frames_in_flight_clamps_out_of_range` | same | 0/1 → 2, 4/99 → 3 |
| `rhi_frames_in_flight_slot_cycle_and_fence_reuse` | same | frame `N` reads slot `N-1`; slot reuse only at `N-R`; 2 and 3 |
| `rhi_frames_in_flight_resize_keeps_the_ring` | same | swapchain rebuild keeps depth 3 |
| `rhi_readback_ticket_survives_later_frames_without_wait_idle` | `tests/unit/rhi/test_rhi_readback.cpp` | capture in N, frames N+1/N+2 without idle, exact texels; twice-waited ticket |
| `rhi_readback_ticket_survives_slot_wrap` | same | ticket from N is exact after slot reuse at N+R |
| `rhi_readback_wait_timeout_is_bounded_and_recoverable` | same | zero-budget wait times out, 5 s bound recovers |
| `rhi_readback_rejects_invalid_tickets` | same | foreign, wrong-ring, wrong-slot and empty tickets rejected |
| `rhi_async_compute_three_frame_ring` | `tests/unit/rhi/test_rhi_async_compute.cpp` | compute ring creates 3 slots and matches graphics output |
| `frames_in_flight_forward_capture_parity` | `tests/unit/renderer/test_frames_in_flight.cpp` | deterministic sample, 2 vs 3, pixel-exact |
| `frames_in_flight_deferred_glint_capture_parity` | same | deferred + Glint, 2 vs 3, pixel-exact |
| `lux_shadow_*_validation_clean_*` | `tests/unit/renderer/test_lux_vuid.cpp` | deferred + Lux at ring 2 and 3, with and without local pages, zero `VUID-` |

Deterministic mode disables TAA, Rivet and auto-exposure, and drives animation from
the frame index, so the only difference between the legs is the ring depth.

## Measurements (Intel UHD Graphics, Windows 11, 1280x720)

`whale_pbr --bench --frames 240 --warmup 60 --width 1280 --height 720 --quality medium
--scene pbr --frames-in-flight {2,3}`; three runs per leg, 240 GPU samples each.

| Leg | CPU p50 (ms) | CPU p95 (ms) | GPU p50 (ms) | GPU p95 (ms) |
|---|---|---|---|---|
| 2 frames | 29.50 / 29.66 / 29.56 | 50.16 / 47.08 / 46.54 | 28.49 / 28.82 / 28.37 | 45.96 / 45.82 / 43.74 |
| 3 frames | 27.77 / 27.28 / 29.21 | 57.59 / 57.00 / 58.85 | 28.45 / 27.37 / 28.85 | 45.51 / 45.09 / 47.37 |

**Result: neutral on the GPU, no throughput win on this host.** GPU p50 and p95
overlap run-to-run (p50 spread ≈ 1.5 ms, p95 spread ≈ 2 ms). CPU p50 is ~1.8 ms
lower on two of three three-frame runs, but CPU p95 is ~9 ms worse on all three,
i.e. the extra queued frame moves work off the median and into the tail rather than
doing less work. The capture path is unaffected. The reason is the same as the
async-compute result: Intel UHD is a single graphics/compute family and the sample
is GPU-bound; a third slot can only hide CPU submission spikes, and this scene does
not have enough of them. The default stays 2. On a discrete GPU with a CPU-bound
frame this ring is the expected place to recover it; that measurement is still open.

Latency cost is structural: with three slots the CPU may queue one more frame, so
input-to-photon latency can grow by up to one frame unless the application keeps its
own pacing. The engine does not add any pacing.

## Capture

```
whale_pbr --headless --deferred --glint --deterministic --width 1280 --height 720 \
  --frames 60 --frames-in-flight 3 --dump-frame docs/screenshots/frame3.png
```

The command runs with the validation layer enabled and reports no `VUID-` or
`[vulkan]` messages. ![Three frames in flight](screenshots/frame3.png)

## Resources read (contracts and technique only)

| Path | What was taken |
|---|---|
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI` | Per-frame command-list/fence ownership, swapchain acquire/present semaphore ownership, and the rule that a slot's CPU-written state is reused only after its fence retires. |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp` | Frames-in-flight concept and per-frame command pool/fence/semaphore construction. |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | Queue submission and per-frame resource rotation structure. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI` | Public RHI contracts for frame counts and submission ordering. No implementation copied. |

See `docs/design/clean-room-policy.md` and `docs/design/naming.md`.

## Known limits / follow-ups

- The default remains 2. Three-frame mode is verified but not faster on the UHD
  host; re-measure on a CPU-bound discrete-GPU scene before changing the default.
- `--frames-in-flight 3` costs one more command pool/buffer, one fence, two
  semaphores, one query-pool staging row, one set of camera/material UBOs and one
  set of every per-frame pass slot. The measured VRAM delta is inside the bench
  report's 0.1 MB resolution.
- The virtual-texture feedback latency grows from two to three frames at depth 3;
  that is a correctness requirement of reading only a retired slot, not a bug.
- Cloth's display latency grows from one to two frames at depth 3 (it adopts the
  newest retired slot). `docs/cloth-async.md` describes the rule.
- Timestamp results now become readable up to three frames later; the profiler
  already keeps an eight-frame record ring and resolves by frame id.
- Mesh shaders remain the only open item in the structural roadmap lane.
