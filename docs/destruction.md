---
title: "Destruction (M33)"
---
# Destruction (M33)

Fracture-lite destruction on Jolt: pre-fractured props accumulate damage, break
once, and release a bounded set of debris bodies. The module is deliberately
renderer-free. It produces body snapshots and fade events; presentation is a
later milestone.

The destruction depth pass extends this baseline with a deterministic slab and
Voronoi generator, multi-level chunk hierarchies and recursive secondary
fracture, radial fields, contact-impulse ingestion, and selectable budget
eviction. The rules, evidence, and resource citations live in
[`physics-destruction-depth.md`](/whale-website/physics-destruction-depth/).

Dependency direction is unchanged:

```
core <- physics <- scene
```

`engine/physics` owns `FractureAsset`, `DestructibleComponent`, and the runtime
`DestructionSystem`. `engine/scene` adds `DestructionSyncSystem` for ECS
registration and runs it after the fixed physics step.

## Asset format

Authored files are UTF-8 JSON pages with `format: "whale.fracture"` and
`version: 1`. Loading is lightweight: no cooker product is required yet.

```json
{
  "format": "whale.fracture",
  "version": 1,
  "name": "crate_a",
  "break_threshold": 120.0,
  "total_mass": 12.0,
  "chunks": [
    {
      "position": [-0.25, 0.25, -0.25],
      "rotation": [0.0, 0.0, 0.0, 1.0],
      "half_extents": [0.25, 0.25, 0.25],
      "mass": 3.0,
      "break_threshold": 0.5
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `format` | no | Must be `whale.fracture` when present. |
| `version` | no | Must be `1` when present. |
| `name` | no | Debug name; defaults to `unnamed`. |
| `break_threshold` | no | Damage capacity of the intact body; default `100`. |
| `total_mass` | no | If present it must match the chunk mass sum within 0.1%. |
| `chunks` | yes | 1..256 chunks. |
| `chunks[].id` | no | Stable unique id; defaults to the array index. |
| `chunks[].parent` | no | Parent chunk id; absent means a root. Must reference an earlier chunk. |
| `chunks[].depth` | no | 0 for roots, parent depth + 1 for children. Checked when present. |
| `chunks[].position` | no | Chunk origin in the parent's local space (intact body space for roots). |
| `chunks[].rotation` | no | Local rotation, normalized on load. |
| `chunks[].half_extents` | no* | Box half extents. *Required unless `points` is present. |
| `chunks[].points` | no | Convex hull vertices in the chunk's local frame. A valid 3D set becomes a `ConvexHullShape`; rejected sets use the box fallback. |
| `chunks[].box_offset` | no | Centre of the box fallback in the chunk frame. Derived from the point AABB when `points` is present and `half_extents` is omitted; ignored by a hull collider. |
| `chunks[].mass` | yes | Positive kilograms. |
| `chunks[].volume` | no | Source volume (m3), used by generated assets for mass audits. |
| `chunks[].health` | no | Debris health; 0 or absent derives from mass. |
| `chunks[].break_threshold` | no | Minimum ejection speed for this chunk (m/s), used as a floor for the break impulse. |

`FractureAsset::total_mass` is always recomputed from the root chunks, and
child masses must partition their parent. A declared `total_mass` that
disagrees is rejected rather than silently normalized, so mass conservation is
a loader invariant.

`FractureAsset::hash` is an FNV-1a 64 digest over canonical little-endian
fields (name, thresholds, chunk order, transforms, masses, hull points, box
offsets, ids, parent links, depths, volumes, and chunk health).
Whitespace, key order, and numeric formatting do not affect it. The hash is the
only asset identity stored by `DestructibleComponent`.

## Procedural fracture

`whale/physics/FractureGenerator.h` generates assets from a box, a seed, a chunk
budget, and a density:

```cpp
FractureGenerationParams params;
params.half_extents = Vec3{1.0f, 1.0f, 1.0f};
params.seed = 42;
params.chunk_budget = 16;
params.hierarchy_children = 2;         // 0 = flat
params.hierarchy_levels = 2;           // 1 = roots + one child level
params.pattern = FracturePattern::Voronoi;
FractureGenerationResult result = generate_fracture(params);
```

- Slab splits the largest cell on its longest axis with a seeded fraction in
  `[0.35, 0.65]`.
- Voronoi clips the box by bisector half-spaces, computes each cell volume and
  centroid, and stores relative hull points. A valid cell spawns with its true
  convex-hull collider; the stored `half_extents` (maximum absolute coordinate
  on each axis) remains the fallback box for a rejected point set.
- Mass is `volume * density`, renormalized to the source box volume.
- Ids are assigned after a centroid sort; the count is bounded by
  `kMaxFractureChunks` (256) and `kMaxVoronoiChunks` (32).
- `hierarchy_children > 0` adds `hierarchy_levels` child levels. Generation is
  breadth-first and every split partitions the parent mass exactly; the
  generator lowers the level count until the complete family fits the chunk
  budget. `hierarchy_levels = 1` preserves the original output.

The full algorithms and bounds are in
[`physics-destruction-depth.md`](/whale-website/physics-destruction-depth/).

## Runtime model

`DestructionSystem` wraps an intact `BodyHandle` and owns the debris bodies it
creates. The intact body is destroyed by the system, not by the ECS body owner.

```cpp
DestructionSystem destruction(world);
const u64 asset = destruction.register_asset(load_fracture_asset_file(path));
DestructibleHandle handle = destruction.create(intact_body, asset, settings, entity_id);
destruction.apply_impact(handle, impulse_vector, world_hit_point);
```

Damage rules:

- `apply_damage(handle, damage)` adds directly to accumulated damage.
- `apply_impact(handle, impulse, point)` computes
  `damage = (|impulse| - impact_threshold) * damage_per_impulse` and records the
  hit point for chunk spread. An impulse at or below the threshold is ignored.
- `apply_radial_field(field)` computes
  `falloff = (1 - distance / radius)^2`, applies
  `impulse * falloff` at the field center, and converts the effective impulse
  with the same threshold/scale rule. Targets are ordered by distance, kind, and
  creation order. A field called after a break in the same tick queues its kick
  on the pending debris bodies; `PhysicsWorld::flush_before_step()` replays it
  after body creation.
- `ingest_contact_events(events)` consumes a `PhysicsWorld::take_contact_events()`
  batch. It sorts the batch canonically, gates on
  `max(contact_impulse_threshold, impact_threshold)`, and routes each matching
  side into the same damage rule. Intact bodies use `apply_impact`; debris use
  the debris damage path, so a contact can trigger recursive fracture.
- Health is `max_health - accumulated_damage`.
- Crossing zero breaks exactly once. Additional damage or break calls are
  no-ops and produce no second `BreakEvent`.
- `break_now()` is the explicit gameplay path. It is also idempotent.
- A live debris chunk has its own health (`chunk.health`, else
  `mass * chunk_health_per_kg`). Reaching zero splits it into its authored
  children, emits `ChunkFractureEvent`, and keeps the parent transform in a
  `Fractured` fade event. Children can split again recursively until
  `kMaxFractureDepth` or until a leaf has no authored children.

On break the system:

1. caches the intact body transform and velocities;
2. destroys the intact body (Jolt constraints attached to it die with it);
3. spawns one dynamic body per root chunk on `Layer::Debris`, with explicit
   chunk mass, inherited linear/angular velocity, and a deterministic ejection
   vector; child chunks wait for a secondary fracture;
4. enforces per-destructible and global debris budgets;
5. queues a `BreakEvent` and returns.

Debris bodies use tagged user data (`make_debris_user_data(serial)`), are not
ECS entities, and are skipped by `PhysicsSyncSystem`.

### Debris colliders

`DestructionSystem` uses the authored point set when it can build a real hull:

- `FractureChunk::hull_points` are in the chunk's local frame, the same frame
  as `local_position`. They are never shifted by the point AABB.
- A set is accepted when it has 4..`kMaxFractureHullPoints` (256) finite points
  with full affine rank. The affine-rank check is scale-relative and rejects
  duplicate, collinear, degenerate, and coplanar sets.
- A rejected non-empty set spawns the box approximation and increments
  `HullColliderStats::hull_fallbacks` (with `degenerate_fallbacks`,
  `overflow_fallbacks`, `non_finite_fallbacks`, or `registration_fallbacks`).
  A plain box chunk (no points) is not counted as a fallback.
- The loader derives `half_extents` and `box_offset` from the point AABB when
  `half_extents` is omitted. `box_offset` is the fallback box centre in the
  chunk frame; the hull path ignores it. Both paths therefore keep the same
  body origin (`local_position`), while the box's geometry is correctly placed
  by `ShapeDesc::offset`.
- Hull geometry is registered per debris spawn and released on every eviction
  path (budget, lifetime, distance, sleep, body-lost, explicit removal, and
  parent fracture). `PhysicsWorld::geometry_count()` returns to its pre-spawn
  value after the fade, and `ShapeFactory::release()` also purges the
  resolved-shape cache entry for that id.
- `BodyDesc::mass` is the authored chunk mass. `PhysicsWorld` uses Jolt's
  `CalculateInertia`, which takes the hull's density-based mass properties and
  scales them to that mass; `center_of_mass_offset` stays zero so the hull's own
  centre of mass is not applied twice.

`DestructionSystem::hull_collider_stats()` reports hull/box spawn counts,
fallback reasons, live geometry, and the peak live geometry count. The
`DebrisSnapshot` and `DebrisFadeEvent` carry `box_offset` so a presentation
consumer can place a box fallback without assuming it is centred on the body
origin.

## Budgets and cleanup

`DestructibleSettings` provides:

| Setting | Default | Effect |
|---|---|---|
| `max_live_debris` | 64 | Per-destructible cap; 0 disables it. |
| `debris_lifetime` | 10 s | Age limit; 0 disables time eviction. |
| `eviction_distance` | 100 m | Distance from the system focus; 0 disables. |
| `sleep_grace` | 2 s | Time asleep before cleanup. |
| `eviction_policy` | `OldestFirst` | Budget victim: lowest serial or smallest mass. |
| `inherit_velocity` | true | Inherit the intact body's linear/angular velocity. |
| `break_impulse` | 2 m/s | Radial separation speed added on break. |
| `allow_secondary_fracture` | true | Allows a live chunk to split into its authored children, recursively. |
| `chunk_health_per_kg` | 40 | Derived health for chunks without authored health. |

`DestructionSystem` also has a global budget (`set_global_debris_budget`) and a
global eviction policy (`set_global_eviction_policy`). Each
`update(dt, focus)` ages debris, reads Jolt sleep state, applies budget caps,
and emits `DebrisFadeEvent`s for removed bodies. `OldestFirst` removes the
lowest live serial; `SmallestFirst` removes the lowest mass and breaks ties by
serial. A replay with the same inputs therefore evicts the same bodies in the
same order. `DebrisEvictionReason` distinguishes lifetime, distance, sleep,
budget, lost-body, fractured, and explicit removal.

`BreakEvent.chunk_count` reports chunks that remain live after the initial
budget pass; `spawned_debris_mass()` reports the mass actually created before
that pass, so total authored mass is still auditable.

The fade event is the renderer hook: it carries the last position, rotation,
half extents, and box offset. No renderer or GPU work happens here, and
snapshots have no alpha ramp beyond a boolean live state.

## ECS integration

`DestructibleComponent` is registered as `DestructibleComponent` version 1.

Serialized fields: `asset_hash`, `health`, `max_health`, `impact_threshold`,
`damage_per_impulse`, `break_impulse`, `max_live_debris`, `debris_lifetime`,
`eviction_distance`, `eviction_policy`, `inherit_velocity`,
`evict_when_asleep`, `allow_secondary_fracture`, `chunk_health_per_kg`,
`enabled`.
Runtime state (`destructible`, `broken`, `debris_count`, pending requests,
`live_debris_mass`) is rebuilt after load. Authored `health` below `max_health`
is re-applied as damage on the first update; `health == 0` breaks immediately,
so a saved destroyed prop does not come back intact.

Gameplay can either:

- set `pending_damage` / `pending_impulse` (+ `pending_impact_point`) or
  `request_break`, which `DestructionSyncSystem` drains after physics; or
- call `DestructionSystem` directly through `component.destructible` during a
  gameplay callback and let the next update mirror the result.

`SimulationLoop::set_destruction_system()` adds the post-physics stage:

```
navigation -> animation -> sync_in -> flush_before -> characters -> update
-> sync_out -> flush_after -> destruction.update -> next flush
```

A broken prop keeps its entity and component (health 0, `broken = true`) but
`PhysicsSyncSystem` stops recreating an intact body. Debris remains owned by
`DestructionSystem`; destroying the entity or calling `remove()` destroys the
wrapper and all of its debris at the next flush.

## Tests

`tests/unit/physics/test_destruction.cpp` covers:

- JSON loading, canonical hash stability, and rejection of bad mass/schema;
- threshold triggering exactly once, including post-break no-ops;
- chunk count and mass conservation (authored and Jolt-reported mass);
- velocity inheritance plus deterministic break impulse;
- per-destructible budget, time, and distance eviction order;
- fixed-step replay determinism over three runs;
- component serialization round-trip and runtime-state reset;
- stale/dead body handling and slot reuse;
- ECS sync, debris survival across the stale-entity sweep, and entity cleanup;
- a pyramid hull and the same-AABB box resting on a floor with different body
  origins and +Y contact normals;
- fallback reason accounting for too-few, coplanar, duplicate, over-256-point,
  and non-finite point sets;
- authored points keeping the local frame while the derived box offset carries
  only the AABB centre;
- geometry counts returning to baseline across eight break/fade cycles;
- a generated Voronoi hull pile settling with finite state and bounded floor
  penetration;
- two independent hull runs matching serials, transforms, velocities, and mass
  exactly.

`tests/unit/physics/test_destruction_depth.cpp` adds:

- slab/Voronoi generation determinism, bounds, hull validity, and mass;
- hierarchy parent/child mass conservation and one secondary split;
- threshold boundaries and NaN/Inf rejection for damage and fields;
- radial falloff ordering, nearest-N cap, and exact field replay;
- oldest/smallest per-destructible budget eviction;
- a 120-cycle global-budget run with no growth, plus sleep cleanup;
- chained generator/field/fracture replay;
- contact threshold/order/overflow routing with shuffled-batch replay;
- authored depth-3 recursive fracture, exact mass partition, and the depth-16
  hard cap;
- same-tick field kicks on pending debris and accurate `debris_fractured`
  counts;
- the 4096-event queue cap and dropped-event accounting;
- JSON parent/id/depth validation and the v2 component round-trip.

## Limitations

- Convex hulls are rebuilt and registered per debris spawn rather than cached
  across instances of the same chunk. Repeated break/fade cycles are bounded
  and leak-free, but they still pay the Jolt hull build cost per spawn.
- Point sets above the 256-point Jolt cap use the box fallback; there is no
  decimation to a legal hull. Non-finite and degenerate authored sets also fall
  back rather than being repaired.
- The generator covers box-shaped source props. Multi-level hierarchies are
  honoured, but the generated level count is reduced until the complete family
  fits `chunk_budget`; arbitrary mesh fracturing is not supported.
- Contact impulse is an estimated pre-solve normal impulse, not the solver's
  stored impulse. Two destructibles in one contact pair each receive the full
  event impulse rather than a mass-weighted share; ingestion is damage-only
  because the solver already applied the physical response.
- No GPU debris, instancing, particles, decals, or audio hooks. The PBR sample
  has no fracture asset or debris render binding, so this lane records CPU
  state instead of a screenshot.
- No cooked fracture product. Assets are source JSON or generated at load; the
  cooker integration is deferred.
- Debris bodies do not carry `RigidBodyComponent`s, so they are not inspected,
  selected, or serialized by the editor.
- `DestructibleComponent` serializes its authored tuning and health, but
  `RigidBodyComponent` is still runtime-created in this baseline. A loaded scene
  must rebuild the intact body through the normal body-authoring path before a
  destruction wrapper can be created.
- Fade events are presentation hints, not a tween system.

## Integration notes

For M14b / `whale_game`:

1. Load fracture pages at level load and call
   `DestructionSystem::register_asset()` once per content hash. Registration
   also validates hand-built assets with the loader's structural rules
   (`validate_fracture_structure`: positive finite masses and half-extents,
   parent-before-child links, child masses partitioning their parent) and
   recomputes the derived aggregates, so a malformed in-memory set is refused
   with a warning instead of breaking conservation at runtime.
2. Author `DestructibleComponent.asset_hash` alongside the prop's rigid body.
3. Feed weapon/explosion impulses through `pending_impulse` (entity-relative
   point in world space) or call `apply_impact` / `apply_radial_field` directly.
   For physical collisions, drain `PhysicsWorld::take_contact_events()` after
   the step and pass the batch to `DestructionSystem::ingest_contact_events()`;
   do not drain that stream twice in one tick.
4. Set `DestructionSyncSystem::set_focus()` to the player/camera each frame so
   distance eviction is meaningful.
5. Consume `take_break_events()`, `take_fade_events()`, and `snapshots()` from
   the presentation layer. Do not create or destroy debris bodies elsewhere.
6. Treat the intact `RigidBodyComponent` handle as invalid after `broken`; the
   sync system enforces this.

## Sources read

Read-only review; no source was copied. The implementation uses Jolt's public
`ConvexHullShapeSettings` and the existing `PhysicsWorld` shape registry. The v2
`snapshots(Array<DebrisSnapshot>&)` overload needed no new reference reading: reusing a
caller-owned buffer is a generic allocation-avoidance pattern, not engine-specific behavior.
`destruction_snapshots_can_reuse_a_caller_buffer` verifies identical content and no
reallocation on refill (19/19 destruction tests pass, headless).

| Resource | Lines | What was learned |
|---|---|---|
| `resources/JoltPhysics/Jolt/Physics/Collision/Shape/ConvexHullShape.h` | 17-47 | `ConvexHullShapeSettings` accepts an arbitrary point cloud (interior points are allowed), `cMaxPointsInHull` is 256, and `Create()` reports an error when the point count or hull build is invalid. |
| `resources/JoltPhysics/Jolt/Physics/Collision/Shape/ConvexHullShape.cpp` | 42-83 | The builder rejects degenerate/coplanar sets and too many vertices, and derives the hull's centre of mass and volume from the accepted hull. |
| `resources/JoltPhysics/Jolt/Physics/Collision/Shape/ConvexHullShape.cpp` | 96-123, 153-163 | Hull points are stored relative to the computed centre of mass while the shape keeps that COM as `GetCenterOfMass()`. |
| `resources/JoltPhysics/Jolt/Physics/Collision/Shape/ConvexHullShape.cpp` | 356-370 | `GetMassProperties()` is `density * volume` and `density * inertia`; the density is 1 by default. |
| `resources/JoltPhysics/Jolt/Physics/Body/BodyCreationSettings.cpp` | 196-218 | `CalculateInertia` takes the shape's mass properties and calls `ScaleToMass(mMassPropertiesOverride.mMass)`, which is the path used for chunk mass. |
| `resources/JoltPhysics/Jolt/Physics/Body/MassProperties.cpp` | 73-92 | `ScaleToMass` preserves the centre of mass and scales the inertia tensor. |
| `resources/JoltPhysics/Jolt/Physics/Body/BodyCreationSettings.h` | 84 | `mPosition` is the body position, not the centre of mass. |
| `resources/JoltPhysics/Jolt/Physics/Body/Body.cpp` | 104-107 | `SetPositionAndRotationInternal` stores `mPosition = body position + rotation * shape COM`, so a hull's authored COM is applied exactly once. |
| `resources/JoltPhysics/Jolt/Physics/Collision/Shape/RotatedTranslatedShape.cpp` | 33-66 | A translated shape's centre of mass is `position + rotation * inner COM`; this is why the fallback box can use `ShapeDesc::offset` without an additional COM offset. |
| `resources/JoltPhysics/Jolt/Physics/Body/MotionProperties.h` | 114-124 | The solver stores inverse inertia as a diagonal plus rotation, so scaling the shape mass properties is the only mass step needed. |
