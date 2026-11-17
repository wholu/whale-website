---
title: "Physics (M9)"
---
# Physics (M9)

`whale_physics` wraps Jolt Physics 5.6.0 and exposes a small, renderer-free API.
`whale_scene` owns the ECS bridge and the fixed-timestep loop. The dependency
direction is:

```
core <- physics <- scene
```

Jolt headers never reach ECS headers: `PhysicsComponents.h` includes only
`whale/physics/PhysicsTypes.h`, which is plain engine math and POD data.

## Modules

| Target | Files | Depends on |
|---|---|---|
| `whale_physics` | `engine/physics/src/*` | `whale_core`, `Jolt::Jolt` |
| `whale_scene` | adds `SimulationLoop.cpp`, `systems/PhysicsSyncSystem.cpp` | `whale_core`, `whale_physics` |

Jolt is fetched by `cmake/PhysicsDependencies.cmake`, which is included even
when `WHALE_BUILD_GRAPHICS=OFF`. `cmake/Dependencies.cmake` remains graphics-only
(Vulkan/SDL).

## Bootstrap and shutdown

`PhysicsWorld::create()` acquires a process-wide Jolt bootstrap:

1. `RegisterDefaultAllocator()` once, before any other Jolt call.
2. `Trace`/`AssertFailed` forward to the engine log.
3. `Factory::sInstance` + `RegisterTypes()` once.
4. The last destroyed world calls `UnregisterTypes()` and deletes the factory.

Each world owns a `TempAllocatorImpl` (32 MB by default), a
`JobSystemThreadPool`, the layer tables, the contact/activation listeners, the
shape cache, and the `PhysicsSystem`. Member declaration order in
`PhysicsWorld::Impl` guarantees that filter tables and listeners outlive the
system. `flush_after_step()` destroys all pending bodies before the world is
torn down.

## Layers

| Layer | Value | Broad phase | Collides with |
|---|---:|---|---|
| `Static` | 0 | NonMoving | Dynamic, Character, Debris |
| `Dynamic` | 1 | Moving | Static, Dynamic, Character, Sensor, Debris |
| `Character` | 2 | Moving | Static, Dynamic, Sensor, Debris |
| `Sensor` | 3 | Moving | Dynamic, Character |
| `Debris` | 4 | Moving | Static, Dynamic, Character |

The matrix is symmetric and exposed through `physics::layers_collide()`, so the
query layer and the Jolt pair filter cannot drift. Sensors are ordinary bodies
with `mIsSensor = true`; the layer is a convention and queries exclude sensor
layers unless `QueryFilter::include_sensors` is set.

## Deferred body lifecycle

`create_body()` returns a live `BodyHandle` immediately and queues the
`BodyDesc`. `flush_before_step()` sorts pending slots by `user_data` (then slot
index) and calls `CreateBody` + `AddBody`. `destroy_body()` invalidates the
handle at once and the Jolt body is removed/destroyed in
`flush_after_step()`. The slot is only reused after the physical teardown, so
generation checks catch stale handles.

`BodyHandle` is `{u32 index, u32 generation}`, 64 bits, with generation 0
reserved for invalid. `JPH::BodyID` never leaves the wrapper.

Shape descriptions are value types. Primitive shapes are cached by type and
quantized dimensions; convex hulls and triangle meshes are registered once and
referred to by `u64 geometry`. Mesh requests for non-static bodies resolve to
the cached convex hull instead of failing. Collider offsets bake a
`RotatedTranslatedShape`, keeping the body origin at the entity origin.

## ECS synchronization

`PhysicsComponents.h` adds:

- `RigidBodyComponent`: handle, motion type, layer, shape, material values,
  mass, CCD/sensor/sleep flags, teleport flag, and `prev`/`curr` transforms.
- `CharacterComponent`: capsule dimensions, slope/step limits, jump speed,
  gravity scale, desired velocity, jump request, and ground flags.

`PhysicsSyncSystem::sync_in()`:

- creates bodies at the entity local transform on first observation;
- applies teleports with activation and resets interpolation state;
- advances kinematic bodies with `MoveKinematic`;
- re-places changed static bodies;
- leaves dynamic transforms untouched (gameplay owns velocity/impulses);
- creates characters and forwards their desired velocity / jump request.

`sync_out()` walks the dense body slot array, writes active and sleeping
bodies back into `TransformComponent` (preserving scale), snapshots
`prev`/`curr` for rendering, and queues destruction for bodies whose entity is
gone. Character state is written back the same way. Parented bodies are
asserted against and logged: Jolt has no hierarchy in M9.

## Fixed timestep

`SimulationLoop` clamps a frame delta to 0.25 s, accumulates, and runs at most
`max_substeps` (default 4) fixed steps. One `PhysicsSystem::Update` call is
made per fixed step; ECS and character logic share the same cadence.

```
sync_in -> flush_before_step -> update_characters -> PhysicsSystem::Update
        -> sync_out -> flush_after_step
```

`alpha = accumulator / fixed_dt` is the render interpolation factor.
`interpolated_position()` / `interpolated_rotation()` (shortest-arc slerp) live
in `PhysicsComponents.h`. Pause, single-step, tab-out clamping, and dropped-time
logging are implemented; changing `fixed_dt` resets the accumulator.

## Character

`CharacterVirtual` uses an 1.8 m capsule (radius 0.3, cylinder half-height 0.6)
translated so its bottom is at the origin. Settings: up +Y, 50 degree max
slope, mass 70 kg, max strength 250 N, predictive contact distance 0.1 m,
padding 0.02 m, penetration recovery 1.0, enhanced internal edge removal on.
An inner body on the `Character` layer is enabled by default; it makes the
player visible to raycasts and prevents fast `LinearCast` props from passing
through.

The motor runs before `PhysicsSystem::Update`:

1. `UpdateGroundVelocity()`.
2. Keep ground velocity when `OnGround` and not moving away from the ground.
3. A jump sets (never adds) `jump_speed` along the up vector; it requires
   support and a non-steep ground normal.
4. Apply gravity scaled by `gravity_scale`.
5. Add horizontal desired velocity, then call
   `CancelVelocityTowardsSteepSlopes`.
6. `ExtendedUpdate` with 0.5 m stick-to-floor and `step_height` stair-up.
7. Write feet position/rotation back to `TransformComponent`.

`OnGround` walks and jumps, `OnSteepGround` cancels climbing, `NotSupported`
and `InAir` fall. Coyote time and jump buffering are deferred to M11.

## Queries and events

Queries run on the simulation thread between fixed steps:

- `raycast(origin, direction, max_distance, filter, RayHit&)`
- `sweep(shape, origin, rotation, direction, max_distance, filter, SweepHit&)`
- `overlap(shape, origin, rotation, filter) -> Array<OverlapHit>`

All take `QueryFilter { mask, ignore_user_data, ignore_user_data_b, include_sensors, back_faces }`.
The second ignore slot lets a chase camera exclude both the followed vehicle and
the player's inner body.
Stack-only broad-phase/object/body filters apply the layer mask and ignore the
given user data (used to exclude a character's own inner body). Overlap results
are deduplicated by body and sorted by `user_data`; no hash map is used in the
result path. Mesh query shapes fall back to their convex hull because Jolt
cannot cast a mesh.

Contact and activation callbacks run on Jolt workers. They push into
mutex-protected queues; `take_contact_events()` and
`take_activation_events()` drain them on the simulation thread. Contact events
are deduplicated per body pair (enter/exit once). `ContactEvent` carries:

| Field | Meaning |
|---|---|
| `user_a`, `user_b` | Canonical body user data, `user_a <= user_b`. |
| `phase` | `Added` on the first manifold of a pair, `Removed` when it ends. |
| `point` | Strongest manifold point in world space. |
| `normal` | Unit normal from side A into side B (flipped with the canonical swap). |
| `impulse` | Summed normal impulse in N*s estimated from pre-solve velocities. |
| `contact_points` | Manifold points that contributed a positive normal impulse. |

The listener calls `EstimateCollisionResponse` because Jolt does not expose the
solver impulse in `OnContactAdded`; the value is accurate for two bodies and
conservative in piles. `PhysicsWorld::drain()` sorts the queue by
`(user_a, user_b, phase, point, impulse, contact_points, normal)`, so the caller gets a
deterministic stream even though worker completion order is not deterministic.

Impulses applied before a deferred body has been flushed are cached on the body
slot and replayed immediately after `CreateBody()` in `flush_before_step()`.
This is what lets a destruction field kick debris spawned earlier in the same
tick. The cached impulses are dropped if the body is destroyed before the
flush.

## Debug draw

`debug_draw(DebugLineList&, options)` produces a neutral `DebugLine
{from, to, rgba}` list without any RHI/renderer dependency. Jolt bodies are
drawn through a local `JPH::DebugRenderer`; because Jolt primitives are
triangle batches, wireframe output expands each triangle into three segments.
Bounds and velocity can be enabled. Characters add a capsule axis, ground
normal, and velocity line. The future renderer only has to upload the list.

## Determinism and threading

- Fixed `dt` only; `PhysicsSystem::Update(dt, 1, ...)`.
- Creation/destruction and character updates use slot order; pending creation
  is insertion-sorted by `user_data`.
- Contact results are queued and sorted at drain; activation results are queued
  because worker completion order is not deterministic.
- `OptimizeBroadPhase()` is exposed for load-time use and never called per
  frame.
- The locking `BodyInterface` is used everywhere; no `NoLock` calls.
- All mutation is simulation-thread only.
- The test suite runs the same setup with 1 and 4 workers and compares final
  transforms.

## Tests

`tests/unit/physics/` covers:

- falling box rest height and sleep;
- 3x2 box stack stability;
- layer pair matrix and sensors not pushing;
- stale handle rejection and slot reuse;
- box/sphere/capsule/convex/mesh creation;
- raycast hit/miss, layer masks, ignore filter;
- sweep hit/miss and ignore filter;
- overlap sorting, sensor opt-in, mesh deduplication;
- debug line output;
- character mesh-slope walk, jump/land, wall stop at 20 m/s, crate push;
- ECS fall, teleport, destroy cleanup, character motion, interpolation;
- fixed-step accumulator, pause/single-step, tab-out clamp/drop;
- 1-vs-4-worker determinism.

The suite runs in about 2 s on Windows x64 in Debug (well under the 5 s
budget). No test needs a GPU, window, or RHI target.

## Deviations from the M9 spec

- The public query/character surface is consolidated on `PhysicsWorld` instead
  of separate `Character.h`/`Queries.h`; implementations still live in
  `Character.cpp`/`Queries.cpp`. `DebugRenderer.h` is folded into
  `PhysicsTypes.h` and `DebugRenderer.cpp`.
- `ShapeFactory.h` is an internal header under `engine/physics/src`.
- Jolt is fetched from `cmake/PhysicsDependencies.cmake`, not
  `Dependencies.cmake`, because the latter is graphics-gated and also requires
  Vulkan/SDL.
- Jolt apps/tests/viewer are disabled; `USE_ASSERTS`, debug rendering, and
  single precision are enabled. Third-party warnings are not treated as
  errors; engine code still builds with `-Wall -Wextra -Wpedantic -Werror`.
- Debug body rendering expands triangle batches into lines rather than
  uploading geometry; this keeps the neutral list contract.
- No `samples/physics` executable is added: samples require graphics, and M9
  is gated on the graphics-free build.
- No joints, vehicles, ragdolls, soft bodies, character-vs-character, or
  parented rigid bodies. The character motor omits coyote time and jump
  buffering (M11).

## Merge risks

- Top-level `CMakeLists.txt` now includes `cmake/PhysicsDependencies.cmake`
  before the graphics block, and `engine/CMakeLists.txt` adds `physics` before
  `scene`. Concurrent changes to these files should be merged by hand.
- `tests/CMakeLists.txt` gains four source entries and an include path; other
  milestones editing the same list may conflict.
- `whale_scene` now links `whale_physics` publicly. Any future attempt to make
  physics depend on scene would create a cycle.
- `PhysicsComponents.h` names are part of the ECS contract; renaming needs a
  search across gameplay code and serialization.
- The Jolt tag is pinned to `v5.6.0`. Changing it may change solver behavior
  and the determinism/stack tolerances in tests.
- Network access is required for the first configure (FetchContent). Build
  caches under `build/` make subsequent configures offline-friendly.
