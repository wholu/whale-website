---
title: "Ember: GPU particle system"
---
# Ember: GPU particle system

Ember is the engine's GPU particle system. It keeps a deterministic emitter
state machine on the CPU, simulates particles in ping-pong storage buffers with
compute shaders, sorts them with a bitonic depth network, and renders sprites,
instanced meshes, ribbons and additive light billboards through indirect draws.
The default render path is unchanged; Ember is opt-in with `--ember`.

## Flags

| Flag | Effect |
|---|---|
| `--ember` | Enable Ember. The demo spawns 100k sparks, 20k ribbon trails, soft smoke and a 512-particle light field. |
| `--ember-debug` | Enable Ember and switch the sprite/ribbon shaders to the sort-order ramp (debug view 1). |
| `--ember-lit` | Enable Ember and the lit sprite permutation: sun, split-sum IBL, shadow-map sampling and the per-emitter lit/emissive mix. |
| `--ember-shadow-debug` | Enable the lit path and write the shadow factor as a grey ramp (debug view 3). |

There is no alias for these flags. The old working names are not accepted.

## Modules

| Path | Responsibility |
|---|---|
| `engine/ember/include/whale/ember/GpuParticle.h` | Tightly packed emitter/particle layout, counter RNG, CPU reference simulator, bitonic sort and indirect-argument model. Graphics-free. |
| `engine/ember/src/GpuParticle.cpp` | CPU implementation of the same contract the shaders use. This is the fallback and the parity oracle. |
| `engine/renderer/ember/Ember.h` | Renderer pass: authoring instances, per-frame stats, FrameGraph integration. |
| `engine/renderer/ember/Ember.cpp` | Buffer allocation, compute dispatches, descriptor sets, CPU fallback upload and indirect raster passes. |
| `shaders/glsl/particles_*.comp` | Reset, clear, spawn, update, sort, finalize and indirect-argument generation. |
| `shaders/glsl/particles_*.vert/frag` | Sprite, mesh, ribbon and light renderers. `particles_sprite_lit*.frag.spv` are the CSM/Umbra lit sprite permutations. |
| `shaders/glsl/include/particles_common.glsl` | Byte-identical mirror of the C++ layouts, integer RNG and curve sampling. |
| `tests/unit/ember/test_ember.cpp` | Emitter state, RNG, slot math, sort network, collision, argument and determinism tests. |
| `tests/unit/renderer/test_ember_lighting.cpp` | Lit/unlit energy bounds, shadow factor, soft-depth monotonicity, SDF push-out and CPU reference parity. |

## Frame pipeline

1. **Emitter state (CPU).** `plan_step()` advances one fixed 1/60 s step for each
   emitter and returns spawn batches. Phases are `idle`, `delay`, `emitting`,
   `draining` and `complete`; bursts and rate emission share the same serial
   counter. The state machine is the single source of truth for both the compute
   and CPU paths.
2. **Reset / clear.** A one-thread reset clears counters and indirect arguments;
   a parallel clear fills the sort keys with sentinels.
3. **Spawn.** The spawn shader maps a global invocation to `(batch, serial)` and
   writes `slot = first_slot + serial % capacity`. Attribute sampling uses the
   same integer counter RNG as the CPU reference, seeded by `(seed_lo, seed_hi,
   serial)`, so spawning never depends on scheduling.
4. **Update.** The update shader integrates one fixed step, applies gravity/drag,
   plane, depth and SDF collision with restitution and tangential friction,
   enforces a hard near-plane guard, evaluates lifetime curves, culling and NaN
   guards, then writes a dense `(depth key, slot)` record and bumps the alive
   counter.
5. **Bitonic sort.** Keys are `~floatBits(distance)`, so ascending key order is
   far-to-near. The network runs one dispatch per `(stage, stride)` pair and
   ping-pongs two key buffers through two descriptor sets.
6. **Finalize.** Sorted slots are appended to per-kind lists with atomics; the
   light list is capped by the light budget.
7. **Indirect arguments and raster.** A one-thread pass writes four
   `VkDrawIndirectCommand` records (sprite, mesh, ribbon, light). Sprite, mesh and
   ribbon use standard alpha blending; light billboards are additive. Each
   fragment shader performs the opaque-depth test manually and applies the soft
   particle fade from the scene depth buffer. With `--ember-lit` the sprite draw
   binds the lit permutation, the scene IBL set 2 and the active shadow set 3;
   otherwise the original unlit pipeline and single-set layout are used.

## Data layout

`GpuParticle` is 80 bytes: position/age, velocity/lifetime, colour, size/rotation/
angular-velocity/seed and four IDs (serial, emitter, flags, base-size bits).
`GpuEmitterDesc` is 1104 bytes: transform, ranges, curves, bursts, slot range and
collision controls (`restitution` plus the instance-level `friction` and three
padding floats). Both are `static_assert`ed against the shader mirror; the
emitter block is std430 compatible.

Liveness is a per-slot flag, so dead particles stay in their slots and the GPU
never needs a compaction pass. The demo's 128,512 slots round to a 131,072-entry
sort network.

## Collision and soft depth

| Mode | Behaviour |
|---|---|
| `plane-kill` | Kill below `plane_y`. |
| `plane-bounce` | Clamp to the plane and reflect Y with restitution. |
| `depth-kill` | Kill when the particle is behind the sampled opaque depth. |
| `depth-bounce` | Push the particle in front of the surface and reflect along the view ray. |
| `sdf-plane` | Treat `y < plane_y` as solid and push the particle to the plane. |
| `sdf-box` | Treat an axis-aligned box at the emitter translation (half extents = shape extents) as solid and push to the nearest face. |
| `sdf-mesh` | Sample a bounded local-space mesh SDF volume trilinearly and push along its gradient. |
| near plane | After collision, kill any particle whose projected `clip.w` is below the camera near plane. |

Bounces reflect the normal component with `restitution` and damp the tangent by
`1 - friction`; both values are clamped to `[0, 1]`, so a response cannot add
energy. The depth response reflects with `(1 + restitution)` along the view ray,
then applies the same tangential friction. Depth is sampled from the frame
graph's opaque depth target after projection to UV space. Both the update shader
and the CPU probe use linear view depth. SDF plane/box collision uses the
analytic point-plane/point-box field in `particles_update.comp` and the CPU
mirror in `GpuParticle.cpp`; no extra descriptor or texture is needed. Mesh SDF
collision uses one descriptor per emitter plus a shared voxel array (compute
bindings 13/14), built by `build_mesh_sdf()` in `engine/ember/src/MeshSdf.cpp`.
See `docs/ember-lighting.md` for the equations and the lit/shadow path, and
`docs/particles-gpu.md` for the full collision, mesh-SDF and near-plane contract.

## Lighting and shadows

`--ember-lit` selects the lit sprite permutation. It evaluates the shared
`brdf.glsl` sun lobe, split-sum IBL from the scene set 2 and `sample_shadow()`
from the active CSM/Umbra set 3, then blends with the per-emitter `lit_weight`
and additive `emissive`:

```
rgb = albedo * (1 - lit_weight) + lit_radiance * lit_weight + albedo * emissive
```

The shadow factor is faded by the same soft-particle depth term. `--ember-lit`
without `--umbra` uses the four-cascade receiver; `--umbra` selects the paged
receiver. Full equations, flags, measured cost and the reference table live in
`docs/ember-lighting.md`.

## CPU fallback

When the device lacks compute support, `EmberPass` runs `GpuParticleSim`, builds
the same per-kind lists, stages a complete particle-state upload and writes the
same indirect records. `gpu_path()` reports `false`, and `stats()` reads the CPU
simulator. The fallback has no separate emitter logic; it shares `plan_step()`,
`spawn_particle()`, `bitonic_sort_cpu()` and `build_draw_args()` with the tests.

## Determinism

* Fixed 1/60 s step, capped at eight substeps per frame.
* Counter RNG keyed by `(seed, serial)`; no shared RNG stream.
* Slot assignment is `serial % capacity`; GPU scheduling cannot move a particle.
* Atomics only build dense render lists, never particle positions.
* The CPU reference and shaders use the same integer mix, curve sampling and
  depth-key encoding.

## Debug view

`--ember-debug` sets `debug_view = 1`. The sprite fragment shader replaces the
particle colour with a near/far ramp derived from the sorted list position; the
ribbon renderer uses a matching cool ramp. `--ember-shadow-debug` selects view
3, which enables the lit path and writes the shadow factor as a grey ramp. This
makes sort or shadow-receiver mistakes visible without a GPU debugger.

## Captures and measured status

Captures at 1280x720 (`--headless --deterministic --frames 240`):

| Capture | File |
|---|---|
| Default path, no Ember | `docs/screenshots/ember-baseline.png` |
| `--ember` | `docs/screenshots/ember-particles.png` |
| `--ember-debug` | `docs/screenshots/ember-debug.png` |
| `--ember --ember-lit` | `docs/screenshots/ember-lit.png` |
| `--ember` (depth-pass evidence) | `docs/screenshots/particles-gpu.png` |
| `--ember-debug` (translucent sort ramp) | `docs/screenshots/particles-gpu-sort.png` |

At frame 120 the demo reported:

```
alive 109969 / 128512 slots
sprite 90969  mesh 0  ribbon 18741  light 64
spawned 225987
sort 153 stages / 131072 pairs
dispatches 159
path compute
```

The `particles-gpu*.png` captures ran with validation enabled
(`validation=true`) and completed 240 frames with no `VUID-*` errors, no
validation errors and no leaked objects; the runs are detailed in
`docs/particles-gpu.md`. The earlier default, `--ember` and `--ember-debug`
captures in the table were recorded before this documentation pass and remain
the reference images for those paths; the default path is unchanged when the
flag is absent (see `docs/ember-lighting.md` for the base-commit parity check).

Frame time on the development Intel UHD (debug build, validation on, 1280x720):
default 4.71 s / 240 frames (~19.6 ms/frame); `--ember` 58.96 s / 240 frames
(~245.7 ms/frame); `--ember-debug` 56.67 s / 240 frames (~236.1 ms/frame). For
the lit permutation, 120-frame `--profile` runs report `particles.render` GPU
p50 2.473 ms / p95 3.603 ms unlit and p50 5.113 ms / p95 10.711 ms lit, so the
sprite shading costs about +2.6 ms p50 / +7.1 ms p95 at 1280x720 on this debug
Intel UHD. The 3 ms / 3840x2160 target is not met on this machine or build
configuration.

Approximate GPU memory: two 10.28 MB particle-state buffers, two 1.05 MB key
buffers, four 0.51 MB render lists and two small host-visible counter/argument
blocks per frame slot, about 50 MB for two frames in flight and roughly 75 MB for
three (`--frames-in-flight 3`), plus the 8.7 KB emitter block. The CPU fallback
additionally stages one state copy per frame.

## Budget and current status

The demo configuration is 100k sparks + 20k ribbons + 8k smoke + 512 lights,
capped by the light budget at 64 light draws. The compute path is selected on the
development Intel UHD device. The design target is 3 ms at 3840x2160; as measured
above, the debug build on this integrated GPU is far from that budget. A release
build and a discrete-GPU measurement are required before claiming it.

## Tests

`tests/unit/ember/test_ember.cpp` covers:

* tight layout sizes and `GpuEmitterDesc` byte size;
* RNG determinism and `[0,1)` bounds;
* rate integration, burst cycles, delay/drain/complete transitions;
* ping-pong slot overwrite order and capacity bounds;
* bitonic correctness for every count 0..257 (including duplicate keys);
* far-to-near sorted order, deterministic ties and indirect vertex counts;
* plane kill/bounce, friction tangent damping, depth kill/bounce and the
  near-plane kill guard;
* SDF plane/box push-out and the CPU simulation staying outside the field;
* lit/unlit energy bounds, shadow factor 0/1, soft-depth fade monotonicity and
  the default-unlit mix;
* budget overflow, collision replay determinism, NaN guard and CPU-reference
  determinism;
* a 131,072-pair CPU sort-cost reference (diagnostic print, no wall-clock gate).

Device-backed coverage stays in the renderer/RHI suites; the CPU reference is the
parity oracle those tests compare against.

## Sources read

Read-only study of the reference implementations. Paths are citations only; no
code, node names, formats or comments were copied.

| Area | Source |
|---|---|
| Emitter spawn/update contexts and execution state | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/Niagara/Private/NiagaraEmitterInstanceImpl.cpp:197`, `:239`; `NiagaraEmitterInstance.cpp:190` |
| GPU data buffers and allocation policy | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/Niagara/Private/NiagaraDataSet.cpp:54`, `:71`, `:118` |
| Compute entry point, thread group and indirect dispatch | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraShader/Private/NiagaraShader.cpp:337`, `:353` |
| Sort key generation and sort modes | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraSortingGPU.cpp:60` |
| Indirect draw argument generation | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraDrawIndirect.cpp:15` |
| Sprite vertex factory parameters | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraSpriteVertexFactory.cpp:14` |
| Ribbon vertex factory parameters | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraRibbonVertexFactory.cpp:16` |
| Mesh vertex factory parameters | `resources/UnrealEngine/Engine/Plugins/FX/Niagara/Source/NiagaraVertexFactories/Private/NiagaraMeshVertexFactory.cpp:18` |
| Second viewpoint: emitter on/off and one-shot lifecycle | `resources/godot/scene/3d/gpu_particles_3d.cpp:49` |
| Second viewpoint: buffers, sort modes and collision setup | `resources/godot/servers/rendering/renderer_rd/storage_rd/particles_storage.cpp:170`, `:303` |
| Second viewpoint: particle update/collision shader | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:230`, `:330` |
| Second viewpoint: indirect particle draw | `resources/WickedEngine/WickedEngine/wiEmittedParticle.cpp:884`, `:896`, `:930` |
| Second viewpoint: instance copy and sort fill | `resources/godot/servers/rendering/renderer_rd/shaders/particles_copy.glsl:93`, `:339` |
| Camera-facing spherical particle normal | `resources/UnrealEngine/Engine/Shaders/Private/ParticleVertexFactoryCommon.ush:7-28` |
| Particle SDF collider type and response | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:44`, `:496-536` |
| Lit particle and soft-depth contract | `resources/WickedEngine/WickedEngine/shaders/emittedparticlePS_soft_lighting.hlsl:96-141`, `emittedparticlePS_soft.hlsl:79-83` |

The reference engine's `Engine/Shaders/Private` tree contains
`ParticleVertexFactoryCommon.ush` in this snapshot but no full lit particle
material shader, so only the spherical-normal helper is cited from that path.
O3DE's `Gems/Atom/Feature/Common/Assets/Shaders` tree contains no particle or
soft-effect shader in this snapshot.

## Deviations

* **Lit weight is per emitter**, not a per-particle texture; sprites, ribbons,
  meshes and light billboards of one emitter share it.
* **Only sprites are lit**. Ribbons, meshes and light billboards stay on the
  unlit shader.
* **Particles do not cast shadows**; they sample the scene shadow map as
  receivers only.
* **SDF collision** supports one analytic plane or axis-aligned box per emitter,
  or one bounded voxel mesh volume per emitter (SdfMesh, 64^3 per-axis cap).
  There is no convex-hull collider, no per-frame dynamic mesh recook and no
  thin-shell guarantee.
* **Ribbons** are velocity-aligned camera-facing strips, not multi-point history
  ribbons. The record reserves a trail-history field for a later extension.
* **Mesh renderer** draws a unit cube per particle, not arbitrary cooked meshes.
* **Performance** is not validated at the 3 ms / 4K target. The measured debug
  build on Intel UHD is reported above; a release/discrete-GPU pass is needed.
* The feature is committed in no-build mode: C++ was syntax-checked with
  `scripts/check-compile.ps1` and shaders with `glslangValidator`. The last full
  link predates the final documentation-only edits, so the integrator must run
  the final build, tests and capture pass. Runtime captures above used that last
  linked binary with the final particle shader modules.
