---
title: "GPU particle simulation (Ember depth pass)"
---
# GPU particle simulation (Ember depth pass)

Ember is the engine's deterministic GPU particle simulator. One pipeline serves
the compute simulation, the depth sort, collision, indirect raster and the CPU
reference used by tests and by the no-compute fallback. The flag is opt-in
(`--ember`); without it the CPU particle packet path from
`docs/design/particles.md` is untouched.

This note records the state layout, the integer RNG, the sort and collision
contracts, the indirect draw shape, and the evidence produced for the
`particles-gpu-depth` lane. `docs/ember.md` is the feature overview and
`docs/ember-lighting.md` covers the lit/shadow permutation.

## Modules

| Path | Responsibility |
|---|---|
| `engine/ember/include/whale/ember/GpuParticle.h` | POD layouts, emitter state machine, integer RNG, CPU reference simulator, sort key and indirect-argument model. |
| `engine/ember/src/GpuParticle.cpp` | CPU implementation of the shader contract; fallback and parity oracle. |
| `engine/ember/include/whale/ember/MeshSdf.h`, `engine/ember/src/MeshSdf.cpp` | Bounded deterministic mesh-to-SDF voxelizer, trilinear sampler and push-out. |
| `engine/renderer/ember/Ember.cpp` | Buffer ring, descriptor sets, mesh-SDF upload, compute dispatch order, sort loop and indirect raster. |
| `shaders/glsl/include/particles_common.glsl` | Byte-identical mirror of the C++ layouts, RNG and depth key. |
| `shaders/glsl/include/mesh_sdf.glsl` | GPU mirror of the volume sampler, gradient and push-out. |
| `shaders/glsl/particles_{spawn,update,sort,finalize,args,clear,reset}.comp` | Simulation and list construction. |
| `shaders/glsl/particles_{sprite,mesh,ribbon,light}.{vert,frag}` | Blended renderers. |
| `tests/unit/ember/test_ember.cpp` | State, RNG, slot math, sort, collision, budget, replay and sort-cost tests. |
| `tests/unit/ember/test_mesh_sdf.cpp` | Voxelizer determinism/hash, cube sign, gradient convergence, degenerate/empty/cap/NaN handling and CPU replay. |
| `tests/unit/renderer/test_ember_sdf_mesh_gpu.cpp` | Device probe that compares the shipping mesh-SDF GLSL against the CPU mirror. |

## Particle state

`GpuParticle` is 80 bytes and is uploaded/read as one std430 record
(`GpuParticle.h:58`):

| Field | Contents |
|---|---|
| `position_age` | `xyz` world position, `w` age in seconds. |
| `velocity_life` | `xyz` velocity, `w` lifetime (clamped to >= 1e-4). |
| `color` | Straight-alpha RGBA after the lifetime gradient and tint. |
| `params` | `x` size, `y` rotation (radians), `z` angular velocity, `w` stable `[0,1)` sample. |
| `ids` | `x` serial, `y` emitter index, `z` flags (bit 0 alive), `w` base-size float bits / trail head. |

Liveness is a per-slot flag: dead particles stay in their slots, so no
compaction pass exists and a serial can never move another particle. Capacity is
`first_slot + max_particles` over all emitters, clamped to `kMaxSorted =
524,288` (`GpuParticle.h:25`). The demo allocates 128,512 slots.

`GpuEmitterDesc` is 1,104 bytes (`GpuParticle.h:79`): transform, ranges, colour
and scalar LUTs, bursts, slot range and the collision controls. The lane added
`friction` plus three padding floats after `restitution`; the block remains
16-byte aligned (`_pad_friction[3]`, `GpuParticle.h:127-128`). Friction is a
renderer instance override (`EmberInstance::friction`), not an emitter-asset
field, so existing `.whaleemitter` data is unchanged.

## Deterministic spawn and RNG

The emitter clock and spawn counts are decided on the CPU for both paths by
`plan_step()` (`GpuParticle.cpp:244`). The GPU shader only samples attributes for
the count it is given. The replay contract is:

1. Fixed step `1/60 s`, at most `kMaxSubsteps = 8` steps per frame
   (`GpuParticle.h:23`). Surplus accumulator time is dropped instead of being
   simulated later.
2. Slot assignment is `slot = first_slot + serial % capacity`; scheduling order
   cannot move a particle.
3. Every particle derives its own stream from `(seed_lo, seed_hi, serial)`
   (`GpuParticle.cpp:67`, mirror `particles_common.glsl:153`):

   ```
   mix(v):   v ^= v >> 16; v *= 0x7feb352d;
             v ^= v >> 15; v *= 0x846ca68b;
             v ^= v >> 16
   seed:     mixed = seed_lo ^ mix(seed_hi ^ mix(serial * 2 + 1));
             state = mix(mixed); state = state ? state : 0x9e3779b9
   next:     state = state * 1664525 + 1013904223; return mix(state)
   f32:      (next >> 8) * 2^-24          // [0, 1)
   ```

   `range`, sphere/hemisphere/box/disc/cone sampling use only this integer
   sequence (`GpuParticle.cpp:75-140`, `particles_common.glsl:159-235`).
4. No shared RNG stream: adding or removing a particle cannot change another
   particle's attributes.
5. Sort ties break on the slot index (below), so equal-depth particles replay in
   the same order.

`GpuRng` is deliberately a 32-bit counter RNG, distinct from the CPU-only
`particles::Pcg32`; this keeps the compute shader and the reference simulator on
the same integer operations.

## Spawn budget and overflow

`GpuParticleSim::configure()` clamps the slot count to `kMaxSorted`
(`GpuParticle.cpp:432`). A spawn batch is clamped to the emitter capacity; the
serial-to-slot modulo overwrites the oldest slot in that emitter. Draw arguments
clamp the additive light list to `settings.light_budget` (64 in the demo). Tests
`gpu_particle_memory_bounds` and `gpu_particle_budget_overflow_is_bounded` cover a
1,000,000-particle request against a 64-slot emitter and the 524,288-slot cap.

## Sorting

The update shader writes one dense `SortPair { u32 key; u32 index; }` per live
particle (`particles_update.comp:247-249`):

```
key = 0xFFFFFFFF - floatBitsToUint(distance(camera, position))
distance <= 0 or NaN maps to 0
```

Ascending key order is therefore far-to-near, which is the draw order for
straight-alpha blending. The bitonic network operates on
`next_power_of_two(slots)` records; unused records keep the `0xFFFFFFFF`
sentinel written by `particles_clear.comp`. Every compare-exchanges on
`(key, index)` (`particles_sort.comp:29-31`; CPU mirror
`GpuParticle.cpp:799`), so equal keys always resolve by ascending slot index.
The CPU network sorts any count by padding to the same power of two.

For the demo's 131,072-entry network the cost is `153` (k, j) dispatch steps
(`bitonic_stage_count`, `GpuParticle.cpp:788`). At the 524,288 cap it is `190`.
Each stage is one dispatch over `ceil(slots / 64)` workgroups, 64 invocations
each. The CPU oracle sorts the same 131,072 pairs in 148.054 ms on the
development debug build (O0, one core); the GPU stages are not individually
timestamped, so the dispatch count is the reproducible GPU-side cost metric
here.

All Ember render kinds use alpha or additive blending, so there is no opaque
particle permutation to keep out of the sort. If one is added, it should read
the unsorted alive list; the current shared list is the translucent path.

## Collision and the near plane

Collision runs after integration and before the NaN guard. Modes are selected
per emitter (`CollisionMode`, `GpuParticle.h:35`):

| Mode | Response |
|---|---|
| `none` | Integrate only. |
| `plane-kill` | Kill when `position.y < plane_y`. |
| `plane-bounce` | Clamp `y` to `plane_y`, reflect `vy` with restitution; multiply `vx` and `vz` by `1 - friction`. |
| `depth-kill` | Sample opaque linear view depth at the projected UV; kill when the particle is behind it. |
| `depth-bounce` | Push to the surface along the view ray, reflect the normal component with `(1 + restitution)`, damp the tangent by `1 - friction`. |
| `sdf-plane` | `y < plane_y` is solid: push to the plane, reflect Y, damp X/Z by `1 - friction`. |
| `sdf-box` | Axis-aligned box at the emitter translation with the shape half extents: push to the nearest face, reflect that axis, damp the other two. |
| `sdf-mesh` | A bounded local-space SDF volume built from a triangle mesh: sample trilinearly, push along the SDF gradient, reflect the normal component with restitution, damp the tangent by `1 - friction`. |

Formulas are mirrored in `particles_update.comp:18-46` and
`GpuParticle.cpp:926`; the CPU reference calls the same response for its own
simulation. `restitution` and `friction` are clamped to `[0, 1]`, so a collision
cannot add energy.

### Mesh SDF volumes (`sdf-mesh`)

`CollisionMode::SdfMesh` is value 7; values 0-6 keep their existing meaning and
response. The volume is authored in the emitter's local space:

| Property | Contract |
|---|---|
| Source | A `CookedMesh` (positions + indices), or the generic position/index span overload. |
| Grid | Cubic, `resolution` samples per axis, default and per-axis cap 64. Samples sit at voxel centres. |
| Bounds | Mesh AABB expanded by `padding` (default 5% of the largest extent) plus 1e-4, so the surface never lies on the volume boundary. |
| Distance | Exact point-triangle distance for voxels inside a `band_voxels` band (default 3); values farther than the band clamp to `+/-max_distance`. |
| Sign | Winding number (sum of signed triangle solid angles). A voxel is inside when `abs(sum) > 2*pi`, so shared edges and vertices cannot double-count. Zero-area triangles contribute nothing and are skipped. |
| Memory | `voxels <= max_voxels` is checked before allocation. Per-volume cap `64^3 = 262,144` f32 (1 MiB); total upload cap `8 * 64^3 = 2,097,152` f32 (8 MiB). |
| Determinism | Fixed z/y/x voxel order, in-order triangle iteration, f64 winding accumulation, no hash-map iteration. The content hash is FNV-1a over dims, bounds, voxel size, clamp and every f32 bit pattern. |
| Invalid input | Empty/degenerate-only meshes return `empty-mesh`; non-finite positions, invalid indices, oversized grids and an invalid resolution return their status without allocating. An invalid volume samples positive and never reports a hit. |

The CPU builder is `build_mesh_sdf()` in `engine/ember/src/MeshSdf.cpp`; the
header is `engine/ember/include/whale/ember/MeshSdf.h`. Sampling is trilinear in
local space and the gradient is a central difference. `mesh_sdf_push_out()`
transforms the particle into local space, moves it along `-distance * gradient`,
transforms the move back, then reflects the world-space normal component and
damps the tangent. A singular emitter transform disables the response instead of
producing NaN. For a non-uniform emitter scale the local-space distance is
approximate in world units; the push direction remains valid.

One descriptor per emitter (max eight) is uploaded to compute bindings 13/14:
the descriptor carries `world_to_local`, bounds, voxel size, clamp distance and
a data offset; the second binding is the shared f32 voxel array. The renderer
deduplicates identical content hashes so two emitters that reference the same
volume share one data range. Nothing re-uploads per frame; a source or transform
change calls `EmberPass::set_emitters()` again.

The GPU helper lives in `shaders/glsl/include/mesh_sdf.glsl` and is included by
`particles_update.comp`. The CPU mirror is the same file pair used by the
fallback simulator, and `tests/unit/renderer/test_ember_sdf_mesh_gpu.cpp`
compiles the shipping GLSL into a probe shader and compares sample, gradient,
position and velocity against `MeshSdf.cpp`.

After collision every particle passes a near-plane guard. A particle at or behind the
camera plane (`clip.w <= 0`) is killed; a particle in front of the camera but closer
than `near_plane` is pushed out along the camera forward axis to `near_plane` and
loses its inward normal velocity (`particles_update.comp`, CPU `GpuParticle.cpp`).
This keeps the simulation camera-independent without letting a sprite tunnel through
the projection or render behind the camera. There is no sub-frame CCD, so one step can
still jump from in front to behind the camera. Non-finite positions/velocities are
killed as well. Depth collision samples the frame graph's opaque depth target; no
separate collision texture is allocated.

## Indirect rendering

`particles_args.comp` writes four 16-byte `VkDrawIndirectCommand` records at
offsets 0, 16, 32 and 48 (`Ember.cpp:15`):

| Record | Vertex count | Blend |
|---|---|---|
| sprite | `6 * sprite_count` | straight alpha |
| mesh | `36 * mesh_count` | straight alpha |
| ribbon | `6 * ribbon_count` | straight alpha |
| light | `6 * min(light_count, light_budget)` | additive |

`finalize` appends sorted slots into four lists with atomics; the light list is
capped by the light budget. `EmberPass::record_render()` binds one pipeline per
record and calls `draw_indirect` once (`Ember.cpp:938-960`). Vertex shaders read
the particle record directly: size and rotation build the camera-facing quad,
`color` is the per-particle RGBA, and the fragment shaders reject fragments
behind opaque depth and apply the soft fade
`saturate((scene_depth - particle_depth) / soft_distance)`. Sprite, mesh and
ribbon use standard alpha blending; lights use additive blending. Opaque
particles do not exist in this pipeline; if added they should bypass the sorted
list.

## CPU reference and parity

`GpuParticleSim` (`GpuParticle.h:270`) is a complete, graphics-free simulator:
it runs the same emitter state machine, integer RNG, spawn layout, integration,
friction/restitution response, near-plane guard, depth key and bitonic network.
`EmberPass` uses it for the fallback when the device has no compute support and
uploads the resulting state, lists and arguments. Parity is structural rather
than a device readback:

* the shader mirror and the C++ header are `static_assert`ed for size/alignment;
* both use the exact integer mix above and the same clamping;
* the unit tests pin spawn counts, slot overwrite order, sort order, ties,
  collision bounds, friction and replay determinism;
* the device run is validated by the capture evidence below, not by a unit-test
  readback (the simulation buffers are private to the pass).

The mesh-SDF sampler has a direct device readback: the probe shader includes the
shipping `mesh_sdf.glsl` and compares sample, gradient and push-out against the
CPU mirror. Full particle-state readback for every simulation buffer is still
open; that limitation is explicit rather than claimed.

## Evidence

Build and tests on the lane worktree (`windows-x64`, Debug, clang 23.1.4,
Intel UHD Graphics, validation on):

```
scripts/build-with-lock.ps1 -Lane particles-gpu-depth -Priority normal -Parallel 2 -Target whale_tests
scripts/build-with-lock.ps1 -Lane particles-gpu-depth -Priority normal -Parallel 2 -Target whale_pbr
whale_tests --filter ember      -> 8 test(s), 0 failure(s)
whale_tests --filter particle   -> 61 test(s), 0 failure(s)
whale_tests --filter mesh_sdf   -> 11 test(s), 0 failure(s)
```

Captures at 1280x720, `--headless --deterministic --validation --frames 240`:

| Capture | Command | Result |
|---|---|---|
| `docs/screenshots/particles-gpu.png` | `whale_pbr --ember ... --dump-frame docs/screenshots/particles-gpu.png` | 240 frames in 57.94 s, validation clean. |
| `docs/screenshots/particles-gpu-sort.png` | `whale_pbr --ember-debug ...` | 240 frames in 66.15 s; sort-order ramp, validation clean. |
| `docs/screenshots/particles-sdf-mesh.png` | `whale_pbr --ember --ember-sdf-mesh ... --dump-frame docs/screenshots/particles-sdf-mesh.png` | 240 frames in 57.05 s, validation clean, one 32^3 demo volume. |

Both runs reported `validation=true`, `compute: true`, and no `VUID-*` or
validation errors. Frame 120 reported:

```
alive 109969 / 128512 slots
sprite 90969  mesh 0  ribbon 18741  light 64
spawned 225987
sort 153 stages / 131072 pairs
dispatches 159
path compute
```

`dispatches 159` is reset 1 + clear 1 + spawn 1 + update 1 + sort 153 + finalize
1 + args 1 for a frame with one fixed substep. Each extra substep adds one spawn
and one update dispatch, so the eight-substep cap is `4 + 8 + 8 + 153 = 173`
dispatches. The CPU reference sort cost for the 131,072-pair network is
148.054 ms (debug, O0), reported by `gpu_particle_sort_cost_is_bounded`.

The `--ember-sdf-mesh` demo voxelises a 0.9 m cube at 32^3 on the CPU at startup
(the production default is 64^3 and the per-axis cap is 64). The capture log
reports `sdf 1 volumes / 32768 voxels / 132224 B`, i.e. 128 KiB of voxel data plus
the 1,152-byte eight-entry descriptor array. The GPU probe test reports five
sample/push cases with worst sample error `1.49e-08` and bit-identical pushed
position and velocity (`0.0`).

![Ember GPU particles at 1280x720](screenshots/particles-gpu.png)

![Translucent particles in the sort-order debug ramp](screenshots/particles-gpu-sort.png)

![Particles bouncing on the mesh-SDF demo volume](screenshots/particles-sdf-mesh.png)

## Resources read

Paths are citations only. No code, shader text, comments or layouts were copied;
the implementation follows the clean-room rules in
`docs/design/clean-room-policy.md:15-24` and the Ember name map in
`docs/design/naming.md:38`.

| Area | Source and line | Fact used |
|---|---|---|
| Sort key modes | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Shaders/Private/NiagaraSortKeyGen.usf:9-14` | Sort modes include view depth and view distance; keys are generated in a compute pass. |
| Sort permutation setup | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraSortingGPU.cpp:60-65` | A dedicated key-generation shader is compiled per sort mode. |
| Indirect argument record | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Shaders/Private/NiagaraDrawIndirectArgsGen.usf:55-59` | The argument record is `NumIndicesPerInstance`, `InstanceCount`, `StartIndexLocation`, then zero base vertex/instance. |
| Indirect argument job | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraDrawIndirect.cpp:11-21` | Argument generation and instance-count reset are separate compute entry points. |
| Particle buffer set | `resources/godot/servers/rendering/renderer_rd/storage_rd/particles_storage.cpp:165-176` | Copy shader permutations fill instances, the sort buffer, or both. |
| Sort buffer lifetime | `resources/godot/servers/rendering/renderer_rd/storage_rd/particles_storage.cpp:303-306` | The sort buffer and its uniform set are owned per particle system. |
| Collider types | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:44` | SDF is one collider type among the collider set. |
| Collision state | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:329-331` | Collision produces a normal and a depth for the response. |
| SDF push-out | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:496-537` | SDF collision samples a field, computes a normal, and pushes the particle out. |
| Double-buffered alive/dead lists | `resources/WickedEngine/WickedEngine/wiEmittedParticle.h:37-39` | Two alive lists and a dead list, plus a distance buffer for sorting. |
| Particle capacity | `resources/WickedEngine/WickedEngine/wiEmittedParticle.h:66` | Particles have a fixed authored maximum (`1000` default). |
| Sort flag | `resources/WickedEngine/WickedEngine/wiEmittedParticle.h:91` | Sorting is an explicit particle-system flag. |
| Indirect draw | `resources/WickedEngine/WickedEngine/wiEmittedParticle.cpp:884` (also `:896`, `:930`) | Particles are submitted with `DrawInstancedIndirect` from an argument buffer. |
| Soft depth fade | `resources/WickedEngine/WickedEngine/shaders/emittedparticlePS_soft.hlsl:79-83` | Scene depth is gathered and used to attenuate particle opacity. |
| Deterministic seed reset | `resources/godot/scene/3d/gpu_particles_3d.cpp:49-53` | One-shot re-emission reseeds only when no fixed seed is authored. |
| Mesh SDF distance and sign | `resources/UnrealEngine/Engine/Source/Developer/MeshUtilities/Private/MeshDistanceFieldUtilities.cpp:188-209`, `:212-283` | Closest-distance point query plus backface ray voting assigns the inside sign; the volume uses expanded local bounds. |
| Mesh collider contract | `resources/JoltPhysics/Jolt/Physics/Collision/Shape/MeshShape.h:34-49`, `:81-103` | Triangles are counter-clockwise and single-sided for simulation, degenerate triangles are removed, and a mesh shape is static with zero volume. |
| Degenerate removal | `resources/JoltPhysics/Jolt/Physics/Collision/Shape/MeshShape.cpp:95-106` | Sanitisation removes degenerate and duplicate triangles before the shape is built. |
| Cooked mesh asset | `resources/o3de/Gems/PhysX/Core/Code/Include/PhysX/MeshAsset.h:58-60` | A cooked mesh stores triangle indices under a reserved triangle-mesh material index. |
| Cooked mesh validation | `resources/o3de/Gems/PhysX/Core/Code/Source/Pipeline/MeshExporter.cpp:251-257` | The exporter validates the cooked triangle mesh by creating and releasing the runtime mesh. |
| Mesh collision surface | `resources/godot/scene/resources/3d/concave_polygon_shape_3d.cpp:40-50`, `:91-104` | Faces are a flat index array whose count must be a multiple of three and are committed as shape data. |
| Clean-room rules | `docs/design/clean-room-policy.md:15-24` | Never copy code/text; use public behavior specs and citations. |
| Naming | `docs/design/naming.md:38` | GPU particles are named Ember; `--ember` is the only flag family. |

## Risks and limits

* The GPU sort has no per-stage timestamp; 153 dispatches is the measured
  structural cost, while 148.054 ms is the debug CPU reference, not a GPU time.
* There is no device readback parity test. The CPU oracle and shader mirror are
  pinned by constants and unit tests; visual parity is evidenced by captures.
* Friction is an instance override, not part of the emitter asset. Authoring it
  through `.whaleemitter` would need an asset-format version bump.
* The near-plane response kills the particle. A clamp/reflect response would keep
  more sparks near the camera but needs a deliberate camera-forward convention.
* All particle kinds are blended. There is no opaque particle permutation, so
  the "opaque stays unsorted" rule is currently vacuous.
* Mesh SDF resolution is capped at 64^3 per volume and 8 volumes. Features
  thinner than the distance band, or open meshes, can be classified from the
  winding sign alone; there is no thin-shell guarantee.
* Voxelisation is CPU-side and happens at `set_emitters()` time. A deforming or
  animated source mesh needs an explicit recook; there is no per-frame dynamic
  mesh update. Non-uniform emitter scale makes the local-space distance
  approximate in world units.
* Performance is still not validated at the 3 ms / 4K target; see
  `docs/ember.md` for the development-GPU numbers.
