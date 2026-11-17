---
title: "Particles (R5, CPU first)"
---
# Particles (R5, CPU first)

CPU particle simulation with authored emitter assets, deterministic spawn/burst
scheduling, life-time curves, billboard and mesh render data, per-emitter
depth sorting, and a global render budget. The module is renderer-free and
builds in the headless configuration:

```
core <- scene <- particles
```

`engine/particles` owns emitter assets, curves, the PCG32 stream, the runtime
`ParticleSystem`, render-packet generation, the budget allocator, and the ECS
bridge. It never includes an RHI or Vulkan type. A renderer consumes
`ParticleRenderPacket`; the GPU pass is a later integration step.

## Asset format

`EmitterAsset` is serialized as a versioned little-endian binary product:

```
header  { u32 magic "WHALEP", u16 major, u16 minor, u32 payload_size }
payload { name, emission, shapes, curves, look, budget fields }
```

`encode_emitter_asset` / `decode_emitter_asset` are deterministic and exact:
decoding an encoded asset produces an asset that compares equal field-by-field.
The decoder bounds every count before allocation (4096 curve keys, 256 bursts,
4096-byte names), rejects unknown major versions and payload-size mismatches,
and runs `validate_emitter_asset` before returning.

| Field | Meaning |
|---|---|
| `duration`, `looping`, `start_delay` | Emission clock. `duration = 0` runs forever. A looping emitter resets its emission clock (not live particles) at `duration`. |
| `emission_rate` (`ScalarRange`) | Particles per second, multiplied by an optional curve over the emission cycle. |
| `bursts[]` | `{ time, count_min, count_max, cycles, interval }`. `cycles = 0` repeats until the emitter stops; repeating bursts require a positive interval. |
| `lifetime`, `initial_speed`, `initial_size`, `rotation`, `angular_velocity` | Per-particle ranges sampled once at spawn from the particle's stream. |
| `gravity`, `drag` | Constant acceleration and exponential damping (`1/s`). |
| `shape`, `direction`, `shape_extents`, `shape_radius`, `cone_angle_deg`, `spread_deg` | Point, sphere volume, hemisphere, box, cone, and circle emission. `spread_deg` adds a second cone around the sampled direction. |
| `size_over_life`, `color_over_life`, `tint` | Scalar curve and RGBA gradient evaluated on normalized life; tint multiplies the gradient. |
| `render_mode`, `mesh`, `material` | Billboard quads or instanced mesh particles. Mesh mode requires a non-zero mesh handle. |
| `sort_mode` | `None`, `BackToFront`, `FrontToBack`, `ByMaterial`. |
| `cull_distance`, `max_particles`, `priority`, `random_seed` | Per-emitter distance culling, hard capacity, budget priority, and authoring seed. |

`normalize_emitter_asset` sorts bursts and curve keys, and duplicate-time curve
keys follow the "last key wins" rule. Curves evaluate clamped on `[0, 1]`; an
empty curve returns `1.0` (multiplicative identity). Scalar keys support
constant, linear, and cubic Hermite interpolation. Colour gradients interpolate
straight-alpha RGBA without clamping, so emissive values may exceed 1.

## Determinism

The replay contract is:

1. Particle state is stored in spawn order. Dead particles are compacted with a
   stable erase, preserving order.
2. Emission uses a fixed-step accumulator (`1/60 s` by default) guarded by
   `kMaxParticleSubsteps = 8`. `advance(delta)` retains the remainder; a long
   hitch drops surplus time instead of simulating an unbounded backlog.
3. Emission drains a fixed-order PCG32 stream for rate samples and burst
   counts.
4. Each particle derives its own PCG32 stream from `(effective_seed, serial)`.
   The per-particle samples therefore do not depend on how many random values
   other particles consumed, or on shape rejection loops.
5. `effective_seed` mixes the instance seed with the asset seed. `set_seed`
   restarts the emitter; `restart(keep_seed = true)` is the deterministic path.
6. Sorts include a deterministic tie-break (particle serial, then entity for
   emitters).

`advance` applies `time_scale`; `step` is the raw fixed step and is intended for
tests and custom clocks.

## Spawn and burst schedule

`step(dt)` integrates live particles, compacts expired ones, then emits. Rate
emission uses `accumulator += rate(dt) * dt` and spawns `floor(accumulator)`.
Bursts fire when their trigger time `burst.time + cycles_fired * interval`
falls inside the stepped interval, including multiple cycles crossed by one
step. When `duration` ends, a looping emitter wraps the emission clock and
resets burst cycle counters, while live particles keep aging. A non-looping
emitter stops emitting but continues integrating until its particles expire.

The emitter capacity is `min(asset.max_particles, component
max_particles_override)` when the override is non-zero. A full emitter drops new
spawns and counts them in `ParticleSystemStats::dropped` rather than evicting
live particles.

## Render packets, sorting, and budget

`build_particle_render_data` takes a span of particles plus the asset and emits:

- billboards: six vertices per particle, camera-facing from the view matrix's
  rows 0/1, with UVs and per-vertex colour;
- meshes: one `Mat4` world transform per particle (`translation * rotation_y *
  scale`) and a colour;
- exactly one `ParticleDrawBatch` per emitter/material, with a vertex or
  instance range, so the renderer submits one draw per material.

Sorting runs before the budget cut. `BackToFront` is the default for blending.
Emitter-level frustum culling uses the union of particle bounds; per-particle
distance culling uses `cull_distance`. Zero-size particles are dropped. Budget
clipping is deterministic because sorting happened first.

`ParticleBudget` allocates a frame-wide limit across emitters by descending
priority, then input order. It grants best-effort floors in a first pass so a
high-priority emitter cannot starve every lower-priority emitter, then
distributes the remaining budget by priority. Per-emitter caps clamp the
allocation. `ParticleSceneSystem::collect_render_data` applies that allocation
and merges packets; emitters are ordered furthest-first for coarse transparent
draw ordering.

## ECS bridge

`ParticleEmitterComponent` stores only instance state: `asset_id`, `seed`,
`playing`, `time_scale`, `priority`, and `max_particles_override`. The host
registers it with `register_particle_components`, then registers assets with
`ParticleSceneSystem::set_asset`. `update` resolves transforms, syncs component
state, and advances each instance by the fixed step. Destroyed entities and
removed components are pruned. Hot-reloading an asset id restarts matching
instances with the new description and preserves their seeds.

Scene's built-in registration does not depend on this module, so hosts that
save or load scenes containing emitters must call
`register_particle_components(scene.components())` before
`save_scene`/`load_scene`.

## Validation and tests

`tests/unit/particles` covers:

- curve interpolation, clamping, normalization, range sampling, and validation;
- asset defaults, every validation rejection path, exact binary round-trip, and
  malformed-header rejection;
- emission rate, bursts, start delay, looping/non-looping duration, capacity and
  drop accounting, manual bursts, transforms, all six shapes, restart/seed
  behaviour, fixed-step equivalence, pause, and time scale;
- billboard geometry/rotation/colour, mesh transforms, all sort modes and
  tie-breaks, distance and frustum culling, budget clipping, packet merging;
- budget priority/floors/caps;
- ECS transform propagation, determinism across scenes, component
  serialization round-trip, pause/time scale/override, hot reload, collection,
  and pruning;
- a 10,000-particle CPU frame test that prints p50/p95 simulation and render
  packet timings and asserts determinism and capacity, not wall time (the M28
  harness owns performance gates).

Measured on the integrator's debug (`-O0`) clang build: 10,000 active particles,
simulation p50 1.62 ms, p95 5.90 ms across 180 fixed steps, and a 60,000-vertex
render packet in 48.0 ms. These are unoptimised diagnostic numbers; the 60 fps
UHD gate still needs the M28 Release harness and a GPU draw pass.

Set `WHALE_PARTICLE_PREVIEW=<path>.png` before running `whale_tests` to make the
10k test CPU-rasterise a billboard packet (960x540, painter order) into a
diagnostic PNG. This is a render-packet preview, not an RHI capture.

![CPU-rasterised billboard particle preview](../screenshots/particles.png)

*The committed preview is produced by the deterministic 1,400/s cone fountain
in the preview branch of the 10k test. No GPU pass exists yet; the image
validates billboard orientation, size/colour curves, sorting order, and the
CPU raster path.*

## Current gaps

- The GPU path lives in Ember (`docs/ember.md`, `docs/particles-gpu.md`): compute
  spawn/update, bitonic depth sort, indirect raster, soft depth, plane/depth/SDF
  collision and a CPU fallback. This module remains the CPU authoring and
  render-packet reference path; it does not link the RHI.
- The 10k gate is measured on the CPU simulation and packet build only. Ember's
  GPU cost is reported in `docs/ember.md`; the Intel UHD 3 ms / 4K target is not
  met.
- The CPU packet path has no soft particles, depth collision, turbulence,
  sub-emitters, trails, sprite sheet animation, lit billboards, or local-space
  simulation. Ember implements soft depth and plane/depth/SDF collision for its
  GPU path.
- Emission shapes are a subset of Godot's: no sphere surface, point/directed
  point lists, ring, or mesh/skinned mesh emission.
- Cumulus/velocity stretch and per-particle 3D scale are not implemented; size
  is uniform.
- Cross-emitter ordering is a coarse bounds-distance sort; a fully correct
  transparent pass may need global particle sorting by material group.
- Burst `cycles` is counted from emitter start; there is no separate "at
  collision/at death" trigger.

## Sources read

| File | Concrete fact used |
|---|---|
| `resources/godot/scene/3d/gpu_particles_3d.cpp` | `set_emitting` reseeds with `Math::rand()` only when `!use_fixed_seed && one_shot`; a one-shot restart sets `emission_time = lifetime` and `active_time = lifetime * (2 - explosiveness_ratio)`. |
| `resources/godot/scene/resources/particle_process_material.h` | Emission shape enum is point, sphere, sphere surface, box, points, directed points, ring; the material stores `direction`, `spread`, `gravity`, `lifetime_randomness`, min/max parameter arrays, `color_ramp`, and separate 3D scale/rotation ranges. |
| `resources/WickedEngine/WickedEngine/wiEmittedParticle.h` | `aliveList[2]` + `deadList` are double-buffered; `distanceBuffer` exists for sorting; `MAX_PARTICLES` defaults to 1000; flags include `FLAG_SORTING`; `Burst(int num)`, `random_life`, `drag`, and `FIXED_TIMESTEP` are authored fields. |
| `resources/WickedEngine/WickedEngine/wiEmittedParticle.cpp` | `UpdateCPU` keeps `emit = max(0, emit - floor(emit))`, adds `count * dt`, flushes `burst`, and swaps the current/new alive lists; `Burst` appends to an emit location. |
| `resources/B3DFramework/Source/Engine/Core/Particles/B3DParticleEmitter.h` | `ParticleBurst` is `{ Time, Count distribution, Cycles, Interval }`; `ParticleEmitter` exposes emission rate, initial lifetime, initial speed, and initial size distributions, all evaluated through evolvers. |
| `resources/B3DFramework/Source/Engine/Core/Particles/B3DParticleEvolver.h` | `ParticleColor` and `ParticleSize` evaluate authored distributions over particle lifetime; `ParticleSize` supports uniform or 3D size. |
| `resources/B3DFramework/Source/Engine/Core/Private/Particles/B3DParticleSet.h` | `ParticleSetData` stores per-particle `Seed`, `Indices`, `PrevPosition`, `Position`, `Velocity`, `Size`, `Rotation`, `Lifetime`, and `Color` arrays; capacity grows by 20%. |
| `docs/design/renderer2-spec.md` (section 5) | CPU simulation first, 2,000 quads, one draw per material, depth-sorted; GPU particles wait for R5 and must beat CPU by at least 2x at equal ms. |
