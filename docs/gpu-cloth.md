---
title: "GPU cloth (XPBD compute path)"
---
# GPU cloth (XPBD compute path)

Status: working v1. `engine/cloth` remains the authoritative CPU XPBD solver.
`engine/renderer/GpuCloth` adds an optional compute path for the hot constraint
loop on a 5k-vertex cape. The feature is off unless the caller passes a compute
device and leaves the solver enabled.

## Modules

| Path | Responsibility |
|---|---|
| `engine/cloth/include/whale/cloth/Cloth.h` | CPU solver contract: mesh, constraints, pins, tethers, goal, colliders, stats. Graphics-free. |
| `engine/renderer/include/whale/renderer/GpuCloth.h` | `GpuClothSolver` facade. Owns the CPU fallback and the GPU resources. |
| `engine/renderer/src/GpuCloth.cpp` | Buffer upload, colour-batch build, dispatch loop, frame-slot readback and CPU fallback. |
| `shaders/glsl/cloth_sim.comp` | Per-vertex and per-constraint XPBD passes. |
| `tests/unit/renderer/test_gpu_cloth.cpp` | CPU/GPU parity, stability, frame-slot async, teleport, capacity and cost cases. |
| `docs/cloth-async.md` | Slot lifecycle, fences, fallback, measured cost and validation. |

## Data layout

| Block | Size | Contents |
|---|---:|---|
| `VertexState` | 80 B | `previous`, `velocity`, `goal`, `normal` (four `vec4`), then `uvec4` meta: pin flag, animation-weight bits, tether anchor, tether-length bits. |
| `Constraint` | 32 B | `a`, `b`, rest length, compliance, XPBD lambda, last delta, family, pad. |
| `Collider` | 64 B | `a_radius`, `b_offset` (plane offset in `w`), `normal_kind`, `misc`. Sphere, capsule and plane. |
| `TriangleRange` | 8 B | first/end offset into the triangle entry table. |
| `ClothPush` | 80 B | pass id, invocation count, collider count, colour offset, gravity/dt, wind/drag, tunables, collision/anim tunables. |

Positions are `vec4` arrays so the layout is shared by every storage buffer. Two
position buffers are used: the integrate pass reads one and writes the other, and
all remaining passes update the current buffer in place.

## Constraint colouring

A naive per-particle Jacobi sum over incident springs over-relaxes (a grid vertex
touches four to six edges after shear and bend are added) and pumps energy over
many frames. `GpuClothSolver` therefore colours the constraints on the CPU with a
greedy graph colour: two constraints that share a vertex never share a colour.
Each colour batch is one dispatch and writes both endpoints in place, so no
atomics and no read/write race exists inside a batch. Batches run in sequence,
which reproduces the Gauss-Seidel character of the CPU solver closely enough for
one-step parity (measured max position delta below 1 mm on a 9x7 grid).

Edge and shear colour batches double as the stretch-clamp schedule. Bend batches
only participate in the solve.

## Substep loop

Per substep, with `dt_sub = dt / substeps`:

1. `Normals`: one invocation per vertex, gathers incident triangles and writes
   the unit vertex normal to the state buffer.
2. `Integrate`: pinned vertices snap to the animated goal; free vertices apply
   gravity, wind/air drag, damping, acceleration/speed clamps and integrate into
   the opposite position buffer.
3. `ResetLambda`: one invocation per constraint zeroes XPBD lambda.
4. For each iteration: `Solve` over every colour batch, then `Collide` per
   vertex.
5. `Tether`, then `AnimDrive` (with `dt_sub * iterations`, matching the CPU
   solver's once-per-substep projection).
6. Two `Clamp` rounds over the edge/shear colour batches.
7. `Collide` again, then `Velocity` reconstructs velocity from
   `(position - previous) / dt_sub` and applies contact friction.

A frame runs `substeps` of the above. The facade then runs one final `Normals`
pass, copies the final positions and state to host-visible staging buffers, and
either reads them back immediately (`step()`, synchronous) or leaves them for a
later frame (`record()`, asynchronous). The async path is the shipping one; see
`docs/cloth-async.md`.

## Synchronous and asynchronous paths

`step(dt)` is the original path: one `Device::submit_immediate`, a queue wait,
then a staging read. It is still used by tools and by `--cloth-sync`.

The frame-slot path is:

```cpp
solver.begin_frame(slot);          // poll, adopt a retired previous result
solver.set_goal(palette);
solver.record(commands, slot, dt); // record into the frame's command list
// renderer submits the frame
```

`record()` uploads the slot's own goal/collider buffers (safe because
`Device::begin_frame()` waited on that slot's fence), appends every dispatch and
both staging copies, and returns without submitting or waiting. `begin_frame()`
and `resolve_readback()` poll `Device::frame_completed()` and map only a retired
slot. A missed fence leaves the last resolved arrays in place and is logged
once. Two slots are the default; `GpuClothSolverDesc::frame_slots = 3` is the
documented option when the renderer keeps an extra frame queued. Teleport and
reset discard pending slots before rebuilding buffers, so pre-teleport results
cannot enter the new history.

The dispatches are recorded into the frame's own `rhi::CommandList`, but the
pass is not a `FrameGraph` node yet because its output is consumed by the CPU
mesh upload. `docs/cloth-async.md` documents the remaining `add_compute_pass` +
`add_pass_dependency` hook.

## Barriers

Every dispatch is followed by `CommandList::memory_barrier(Compute, Compute)`.
Colour batches depend on the previous batch because adjacent colours share
vertices; solve depends on integrate; collide depends on solve; the next solve
depends on collide; tether/animation/clamp/velocity depend on the preceding
positions; and the next substep's integrate depends on velocity. The readback
adds explicit `ShaderWrite -> TransferRead` buffer barriers before the staging
copies.

## CPU fallback

`GpuClothSolver::create(nullptr, ...)` builds only the CPU `Cloth`. The same
happens when the device lacks compute, shader creation fails, or the caller
calls `set_enabled(false)`. `step()` then calls `Cloth::step(dt)` directly and
`positions()`/`normals()`/`velocities()` forward to the CPU arrays.

Toggling from GPU back to CPU calls `Cloth::adopt_state()` with the last readback,
so the CPU solver resumes from the GPU result instead of snapping to an older
pose. A teleport or explicit `reset()` marks the next GPU step for a fresh
upload.

## Measured cost

Reference reference machine: Intel UHD Graphics, Windows, Debug build (`-O0` host,
`whale_tests.exe --filter gpu_cloth`, 100x50 cape, 3 substeps, 5 iterations, one
plane collider, wind 20 m/s). Values are from the benchmark case in
`tests/unit/renderer/test_gpu_cloth.cpp`; they include submission, all
dispatches and the synchronous readback.

| Path | ms/frame | Notes |
|---|---:|---|
| CPU `Cloth::step` | 43.41 | Debug build; the existing `cloth_5k_cape_perf_budget` case measures ~11 ms in Release on the same machine. |
| GPU `GpuClothSolver::step` (synchronous) | 11.38 | 427 dispatches/frame, 22 solve colour batches plus 10 clamp batches. The submit+readback portion is essentially the whole step. |
| Speed-up | 3.8x | Debug-to-Debug; the GPU passes are not compiled differently by host build type. |

Frame-slot measurements from `gpu_cloth_async_cape_cost` (same mesh and params,
one process):

| Path | Host ms/frame | Notes |
|---|---:|---|
| Synchronous `step()` | 10.4-17.8 | Includes `vkQueueWaitIdle` and both staging reads. |
| Async `record()` + `resolve()` | 5.5-7.4 | Recording 2.3-2.9 ms, mapping/copy/adopt 3.2-4.5 ms (Debug CPU normals). |
| Sample `--cloth` vs `--cloth-sync` | 7.3-10.6 vs 20.6 | The sample's own cloth counter over 90 headless frames. |

The win is CPU-side: the GPU still runs 427 dispatches, the same two staging
copies and the same shader. The async path removes the queue stall and lets the
cloth result arrive one or two frames later; a missed fence reuses the previous
result instead of blocking. See `docs/cloth-async.md`.

Correctness measurements from the same run:

- One substep, 9x7 grid, 5 iterations: max CPU/GPU position delta 0.00076 m;
  max stretch 1.00401 (CPU) vs 1.00489 (GPU).
- 60 frames, 20x12 grid, 2 substeps, 3 iterations, wind 6 m/s: worst stretch
  1.0315; worst CPU/GPU position delta 0.0237 m.
- Async 30 frames, same grid, one-frame-lagged comparison: worst CPU delta
  0.0136 m, zero drops and zero explicit waits with a per-frame `wait_idle()`
  test harness; async and synchronous GPU paths agree to 0.000000 m.

## Tests

`--filter gpu_cloth` runs twelve cases: CPU fallback without a device, one-step
parity, 60-step stability, zero-constraint free fall, pinned vertices following
the goal, the 5k benchmark, async previous-frame parity, dropped-slot fallback,
teleport/reset history clearing, slot capacity/fence exhaustion, async/sync
equality and the async cost report. GPU cases skip when no Vulkan device is
present.

## Follow-ups

- Register the pass as a `FrameGraph` compute node once the cloth mesh consumes
  the GPU positions directly (see `docs/cloth-async.md`).
- Per-slot staging is two buffers today; a single interleaved staging block or a
  persistently mapped buffer would remove the second `Buffer::read` call.
- `Cloth::adopt_state()` recomputes normals on the CPU. A lightweight
  position/velocity adoption would cut the Debug resolve cost without changing
  the kernel.
- Three-slot mode is implemented and tested but the sample keeps the default two
  slots; measure it on a renderer that queues three frames before choosing it as
  the default.

## Resources read

| Path | Contract or technique used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/ClothingSystemRuntimeCommon/Public/ClothConfig.h` | Separate edge/bend/area stiffness, long-range attachment, thickness/friction, aerodynamic wind and animation drive are independent material controls. |
| `resources/UnrealEngine/Engine/Source/Runtime/ClothingSystemRuntimeCommon/Private/ClothingSimulation.cpp` | Simulation delta is bounded and an excessive step is treated as a teleport; used to keep the existing CPU teleport guard authoritative. |
| `resources/UnrealEngine/Engine/Source/Runtime/ClothingSystemRuntimeInterface/Public/ClothCollisionPrim.h` | Sphere, capsule and plane collision proxies with a radius/thickness and one-sided plane normal; matched by the GPU `Collider` block. |
| `resources/UnrealEngine/Engine/Plugins/Animation/DeformerGraph/Shaders/Private/DataInterfaceCloth.ush` | Deformer consumption contract: simulated positions and normals are separate GPU-readable streams; the facade exposes both after readback. |
| `resources/WickedEngine/WickedEngine/Jolt/Physics/SoftBody/SoftBodyMotionProperties.cpp` | XPBD edge/dihedral compliance uses `compliance / dt^2`; substep delta is `delta / iterations`; velocity is reconstructed from the position delta. |
| `resources/o3de/Gems/NvCloth/Code/Include/NvCloth/ISolver.h` | Solver enable/disable is a runtime state; iteration count is a solver-level knob; simulation completion is a blocking boundary. |
| `resources/godot/modules/godot_physics_3d/godot_soft_body_3d.cpp` | Pinned vertices are an explicit per-point set and linear stiffness is a separate scalar; supported the pin mask and compliance mapping. |
| `docs/design/cloth-c1-behavior-spec.md` | Room-A behavior spec and budgets for the existing CPU solver. |
| `docs/cloth.md` | Existing CPU solver contract, substep loop, clamping and teleport rules. |

No source code, headers, comments, shader text, serialized layouts or identifiers
were copied from the reference engines. The GPU kernel was written from the
public XPBD papers listed in the C1 behavior spec and from the existing in-tree
CPU contract. A two-room split was not needed for This feature because the reference
reading was limited to contracts already summarised in the C1 spec.
