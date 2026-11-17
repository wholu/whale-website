---
title: "Physics destruction depth (deterministic fracture, damage, fields, budget)"
---
# Physics destruction depth (deterministic fracture, damage, fields, budget)

This page documents the depth pass over the M33 fracture-lite system. The
implementation stays in the single existing physics world: `DestructionSystem`
still owns every debris body, and no second `PhysicsWorld` is created.

Scope:

- deterministic box fracture generation (slab and Voronoi) with stable chunk
  ids, convex hull point sets, mass from volume, and a bounded chunk count;
- multi-level authored chunk hierarchies and recursive secondary fracture down
  to `kMaxFractureDepth`;
- per-body health and impulse damage with a documented accumulation rule;
- physics contact-event ingestion with a documented impulse threshold and
  deterministic ordering;
- radial impulse/damage fields with deterministic target ordering, including
  same-tick kicks on debris whose body is still pending creation;
- per-destructible and global debris budgets with oldest/smallest eviction,
  sleep and lifetime cleanup.

Dependency direction is unchanged:

```
core <- physics <- scene
```

## 1. Fracture data

### 1.1 Chunk record

`FractureChunk` (`engine/physics/include/whale/physics/FractureAsset.h`) carries:

| Field | Meaning |
|---|---|
| `id` | Stable identity, unique per asset. Authoring defaults it to the array index. |
| `parent` | `kNoChunkParent` for a root, otherwise the parent chunk id. |
| `depth` | 0 for a root, parent depth + 1 for a child. |
| `local_position`, `local_rotation` | Relative to the parent chunk for children, to the intact body for roots. |
| `half_extents` | Fallback box half extents; ignored when `hull_points` forms a valid hull. |
| `box_offset` | Centre of the fallback box in the chunk frame; ignored by a hull. |
| `volume` | Source convex-cell volume in m3, when known. |
| `mass` | Kilograms, derived from `volume * density`. |
| `health` | Optional debris health; 0 derives from mass. |
| `hull_points` | Convex vertices relative to the chunk origin (Voronoi output; drives the hull collider when valid). |

`FractureAsset::root_count` and `max_depth` are derived by the loader and the
generator. `total_mass` is the sum of *root* chunk masses; child masses
partition their parent, so switching to children never creates or destroys
mass. A declared total that disagrees with the roots is rejected, as is a child
set that does not sum to its parent.

### 1.2 Deterministic generator

`engine/physics/src/FractureGenerator.cpp` exposes
`generate_fracture(FractureGenerationParams)`.

Both patterns use a splitmix64 stream keyed only by `seed`. There is no wall
clock, thread id, address, or hash-map iteration in the result. The chunk list
is sorted by centroid `(x, y, z)` before ids are assigned, so allocation order
cannot change identity.

**Slab.** Start with the source box. Repeatedly pick the largest-volume cell
(tie: lowest array index), split it on its longest axis (tie: X, then Y, then
Z), and choose the split fraction `f = 0.35 + 0.30 * u`, `u` in `[0,1)` from
the stream. Both children are non-degenerate. Continue until the effective
budget is reached or no axis can be split.

**Voronoi.** Generate `N` sites inside the box: `X` is stratified, `Y` and `Z`
are jittered, all with an 18% margin. For site `i`, start from the six box
half-spaces and add one bisector per other site:

```
normal = normalize(s_j - s_i)
offset = dot(normal, (s_i + s_j) / 2)     // inside: dot(normal, p) <= offset
```

Vertices are every triple-plane intersection that satisfies all half-spaces.
The cell volume and centroid come from a face fan evaluated with the divergence
theorem; hull points are the vertices relative to the centroid. A valid cell
spawns with a true `ConvexHullShape`; the stored `half_extents` (maximum
absolute coordinate on each axis) is the fallback box used when the point set
is degenerate, non-finite, or above the Jolt 256-point cap.

Bounds:

| Item | Bound |
|---|---|
| Asset chunks | `kMaxFractureChunks = 256` |
| Voronoi cells | `kMaxVoronoiChunks = 32` |
| Slab split fraction | `0.35 .. 0.65` |
| Voronoi margin | 18% of each half extent |

Mass is `volume * density`. The generator renormalizes the final masses to
`density * source_box_volume`, absorbing floating-point drift. Degenerate
Voronoi cells are dropped and the remaining cells are renormalized, so the
asset still conserves the authored mass. A zero budget becomes one chunk.

### 1.3 Chunk hierarchy

`hierarchy_children = N > 0` produces `hierarchy_levels` child levels (default
1, clamped to `1..kMaxFractureDepth`):

- roots are generated first with the remaining budget;
- a complete family has `1 + N + N^2 + ... + N^levels` nodes. The generator
  lowers `levels` until that family fits the chunk budget, then allocates
  `root_budget = budget / family`; if even one level does not fit, it degrades
  to the single-level allocation;
- generation is breadth-first. Every node at a level is split into up to `N`
  children before the next level starts, so parent ids always precede child ids;
- each child split uses the same volume-proportional mass partition as before,
  and the last child absorbs the floating-point remainder. Every parent's
  children therefore sum exactly to the parent mass;
- child positions are relative to the parent chunk origin, at every level.

`root_count`, `max_depth`, and parent links are stored in the asset and hash.
The runtime spawns only roots on a break. A live chunk with authored children
can split again when its debris health reaches zero, recursively, down to
`kMaxFractureDepth` (section 4).

Single-level output is byte-for-byte unchanged: the level-1 seed and append
order match the original implementation, and the CPU state table hash below is
still `389402880596601638`.

## 2. Damage rule

Per destructible:

```
health        = max_health - accumulated_damage
max_health    = settings.health > 0 ? settings.health : asset.break_threshold
```

A direct point impact is:

```
D = max(0, |J| - J_threshold) * k_damage
```

where `|J|` is the impulse magnitude in N*s, `J_threshold` is
`DestructibleSettings::impact_threshold`, and `k_damage` is
`damage_per_impulse`. An impulse at or below the threshold is ignored. The
contact point is recorded and used as the break origin, which controls the
radial ejection direction of the spawned roots. Crossing zero breaks exactly
once; later damage and break calls are no-ops. Non-finite or non-positive
damage is ignored.

A radial field uses the same conversion after falloff (section 3), so the
contact point and the field radius are both part of the damage rule rather than
a separate damage model.

### 2.1 Contact ingestion

`PhysicsWorld::take_contact_events()` is the single contact stream; no second
`PhysicsWorld` is created. `ContactEvent` carries the body user-data pair, the
begin/exit phase, the strongest manifold point, a canonical normal, and the
summed estimated normal impulse. Jolt exposes no solver impulse in the contact
listener, so `ContactQueue::OnContactAdded` calls
`JPH::EstimateCollisionResponse` on the pre-solve velocities. The estimate is
exact enough for two-body impacts and conservative when more than two bodies
meet at one point.

`DestructionSystem::ingest_contact_events(batch)` consumes a drained batch:

```
event.phase      == Added
0 < event.impulse (finite)          // N*s
system_gate      = contact_impulse_threshold      // default 0
target_gate      = max(system_gate, target.impact_threshold)
D                = max(0, event.impulse - target.impact_threshold)
                   * target.damage_per_impulse
```

- an impulse at or below `target_gate` applies no damage and counts as
  `rejected`;
- intact bodies route through `apply_impact` with the normal-oriented impulse
  vector and the manifold point, so the point becomes the break origin;
- debris routes through the debris damage path, so a contact can trigger
  recursive fracture;
- both sides of a pair are routed independently when they match destructibles.
  A pair event is therefore two impacts, not one shared impulse split by mass.
  This keeps the rule identical for a prop hit by the world and two props
  hitting each other;
- user data `0` is reserved for world geometry and never routes; a debris user
  data value routes by its encoded serial;
- non-finite impulse, point, or normal values are rejected before any damage.

The batch is copied and sorted by

```
(user_a, user_b, phase, point.x, point.y, point.z, impulse, contact_points, normal.x, normal.y, normal.z)
```

before routing. `PhysicsWorld::drain()` already sorts its own stream by the
same key, so worker-thread callback order and caller array order cannot change
which impact crosses zero, the break origin, debris serials, or event counts.
`ContactIngestionResult` reports scanned, routed, intact/debris hits, breaks,
debris fractures, rejected events, applied damage, and applied impulse.

## 3. Radial fields

`DestructionSystem::apply_radial_field(RadialField)`:

```
d       = distance(target_center, field.center)
w       = (1 - d / radius)^2          // 0 outside the radius
J_eff   = field.impulse * w
D       = max(0, J_eff - J_threshold) * k_damage * field.damage_scale
```

The same `J_eff` is applied as a world-space impulse at `field.center` (so the
lever arm can add spin), then converted to damage. `upward_bias` blends the
radial direction toward +Y before normalization. `max_targets` keeps only the
nearest N candidates.

Target gathering includes live intact destructibles and live debris. Ordering
is:

```
(distance_squared, kind, slot_index, serial, debris_index)
```

where `kind` is 0 for intact bodies and 1 for debris. This is a total order for
the state the system can hold, so replay applies the same impulses and the same
damage to the same bodies. Debris created *by this field call* (a root splitting
into children) is not re-hit by that same call; a later call sees it.

### 3.1 Same-tick kick timing

Breaking a prop and then calling `apply_radial_field` in the same tick works:
the roots already exist in the destruction record when the field gathers
targets, even though their Jolt bodies are still in the deferred create queue.
`PhysicsWorld::add_impulse_at_point` and `add_linear_impulse` cache the impulse
on the pending `BodySlot`; `flush_before_step()` replays the cached impulses in
call order immediately after `CreateBody`. The body therefore starts the next
step with the field kick, not with only its inherited break velocity.

This is the documented boundary: an impulse submitted before the create flush
is visible in `get_body_state()` only after `flush_before_step()`. A body that
is split or evicted before that flush drops its cached impulses with the slot.
`apply_radial_field` still reports the queued impulse in `total_impulse`, so the
result reflects the kick that will be applied.

`RadialFieldResult` reports `intact_targets`, `debris_targets`,
`debris_fractured`, and the sum of applied peak impulse magnitudes.
`debris_fractured` is the actual `split_debris()` result returned by the damage
path, not inferred from a second `find_debris` lookup, so a budget eviction or a
missing authored child cannot inflate the count.

## 4. Secondary fracture and phase-out

Every spawned debris record stores its chunk id, depth, mass, health, and
damage. Health is `chunk.health` when authored, otherwise
`mass * chunk_health_per_kg`.

When `damage_debris(serial, damage, point)` reduces health to zero:

1. the parent body is destroyed and removed from the live set;
2. a `DebrisFadeEvent` with `reason = Fractured` keeps its last transform;
3. each child chunk is spawned at the parent transform composed with the
   child local transform;
4. child linear velocity inherits the parent linear velocity, the parent
   angular velocity at the child offset, and a deterministic radial separation;
5. `ChunkFractureEvent` reports the parent serial/chunk, child count/mass,
   `parent_depth`, `child_depth`, and the hard `depth_limit`;
6. per-destructible and global budgets are enforced immediately.

The split targets chunks whose `parent` equals the live chunk and whose depth is
exactly `parent.depth + 1`, in asset chunk order. Because every child is a
normal debris record, the same rule applies recursively: a child or grandchild
whose health reaches zero splits again. The loop stops when a chunk has no
authored children, `allow_secondary_fracture` is false, or
`parent.depth >= kMaxFractureDepth`. The depth check runs before the parent is
evicted, so a forged depth-16 node cannot disappear without a replacement.

Mass is conserved at every level: each split removes the parent and appends
children whose masses partition the parent, and serials remain monotonically
increasing in parent-before-child order.

Leaf chunks have no children; `fracture_debris()` is a no-op for them. The
generator can author up to `kMaxFractureDepth` levels subject to the chunk
budget, and authored assets use the same runtime path.

## 5. Debris budget, sleep, and cleanup

Two caps apply:

- `DestructibleSettings::max_live_debris` per destructible (0 disables);
- `DestructionSystem::global_debris_budget` across the system (0 disables).

Eviction policy:

| Policy | Victim |
|---|---|
| `OldestFirst` | Lowest live serial. |
| `SmallestFirst` | Lowest mass; ties use the lowest serial. |

The same policy enum is used for the global cap
(`set_global_eviction_policy`). Every eviction emits a `DebrisFadeEvent` with
one of `Lifetime`, `Distance`, `Sleep`, `Budget`, `BodyLost`, `Removed`, or
`Fractured`.

`update(dt, focus)` ages debris in creation order and applies, in order:

1. body-lost cleanup for externally destroyed bodies;
2. lifetime (`debris_lifetime > 0` and `age >= lifetime`);
3. distance (`eviction_distance > 0` and `distance(focus) > radius`);
4. sleep (`evict_when_asleep`, `sleep_grace > 0`, and continuous inactive time);
5. per-destructible budget;
6. global budget.

Serials are monotonically increasing and never reused. Child chunks receive
new serials after their parent, so a long-running test can always audit the
birth/death order. Sleep time resets when a body becomes active again.

## 6. Determinism and replay

Contract:

- fracture generation is a pure function of `(pattern, seed, extents, budget,
  density, hierarchy_children, hierarchy_levels, break_threshold)`;
- chunk ids follow sorted centroids, breadth-first levels, and parent links;
- destructible slots iterate in slot order and debris in serial order;
- fields sort candidates by the documented total order;
- contact batches sort by pair, phase, point, impulse, contact count and normal before routing;
- budget victims use policy + serial tie-breaks;
- no random numbers, wall clock, or unordered containers are used at runtime
  (the contact listener's hash map is only an active-pair membership test; the
  drained stream is sorted);
- the same seed, body creation order, impacts, contacts, and fields produce the
  same chunk ids, serials, transforms, velocities, and event counts.

The replay test runs the chained engine (`break -> fields -> secondary
fracture`) three extra times and compares serials, chunk ids, depths, positions,
velocities, masses, and event counts exactly. Contact order is additionally
tested by feeding the same two impacts in opposite array orders and comparing
every spawned body's serial, position, and velocity exactly.

## 7. ECS integration

`DestructibleComponent` is now version 2 (49-byte payload). New authored fields:

| Field | Default | Meaning |
|---|---|---|
| `eviction_policy` | `OldestFirst` | Per-destructible budget policy. |
| `allow_secondary_fracture` | `true` | Allows a live chunk to split recursively. |
| `chunk_health_per_kg` | `40` | Derived debris health for chunks without authored health. |

`DestructionSyncSystem` copies these into `DestructibleSettings`. Runtime state
still resets on load. `PhysicsSyncSystem` still skips tagged debris bodies, so
the ECS never owns a chunk.

## 8. Evidence

Build and tests (UTC+0000, lane `destruction-contact-depth`):

```
scripts/build-with-lock.ps1 -Lane destruction-contact-depth -Priority normal -Parallel 2 -Target whale_tests
build/windows-x64/tests/whale_tests.exe --filter destruction
build/windows-x64/tests/whale_tests.exe --filter physics
```

`--filter destruction` covers the M33 suite plus the new cases:

| Test | Contract |
|---|---|
| `destruction_generator_slab_is_deterministic_bounded_and_mass_conserving` | Same seed/hash; ids; mass = density * volume; 256 cap; zero budget; NaN inputs rejected. |
| `destruction_generator_voronoi_cells_are_bounded_convex_and_conservative` | Deterministic hash; >=4 hull points and within AABB; volume sum; 32-cell cap. |
| `destruction_chunk_hierarchy_conserves_mass_and_splits_once` | Parent/child mass; roots spawn first; split event; child depth; leaf no-op. |
| `destruction_damage_threshold_nan_guards_and_field_rule` | Threshold boundary; NaN/Inf rejection; field damage conversion. |
| `destruction_radial_field_falloff_order_and_target_cap_are_deterministic` | `(1-d/r)^2` ordering; exact replay; nearest-N cap. |
| `destruction_debris_budget_oldest_and_smallest_eviction` | Per-destructible policies evict the expected serials. |
| `destruction_global_budget_and_long_run_stay_bounded` | 120 break cycles at global cap 10; no growth; lifetime clears. |
| `destruction_sleep_grace_removes_settled_debris` | Deactivated bodies evict with reason `Sleep`. |
| `destruction_replay_matches_for_generator_fields_and_secondary_fracture` | Chained replay is exact. |
| `destruction_cpu_state_table_evidence` | Prints the deterministic asset/break/field state used above. |
| `destruction_contact_ingestion_threshold_order_and_overflow` | Threshold gate; NaN/Inf rejection; system gate; canonical pair/point order; exact shuffled-batch replay. |
| `destruction_recursive_fracture_generates_and_splits_to_authored_depth` | Depth-3 mass partition; recursive serial/depth events; depth-16 hard cap. |
| `destruction_same_tick_field_kicks_pending_debris_and_counts_splits` | Pending body kick after flush; exact kick replay; true split counts with and without authored children. |
| `destruction_event_queues_are_hard_capped` | 4800 fades across 300 breaks leave 4096 queued and 704 counted as dropped. |
| `destruction_contact_depth_state_table_evidence` | Prints the contact/recursive/kick state below. |
| `destruction_hierarchy_json_validation_and_component_roundtrip` | Parent/id/depth validation; v2 component round-trip. |

### CPU state table (deterministic fixture)

The sample renderer has no destruction demo and no debris render binding, so a
GPU capture would be misleading. The state table below is produced by the same
fixed-step CPU path the tests exercise; a renderer capture is deferred to the
lane that adds a debris mesh/presentation binding.

Fixture: `FractureGenerationParams{ half_extents=(1,0.5,0.5), seed=99,
chunk_budget=12, density=120, hierarchy_children=2, pattern=Slab }`, one body at
`(0,2,0)`, one break, one field (`radius=4`, `impulse=90`,
`upward_bias=0.15`), fixed step 1/60. Serial/child order is exact.

Asset (root chunks; asset hash `389402880596601638`, total mass 240 kg):

| id | mass (kg) | volume (m3) | position before break |
|---:|---:|---:|---|
| 0 | 50.829563 | 0.423580 | (-0.5879, -0.2431, 0.0000) |
| 1 | 48.082966 | 0.400691 | (-0.5879, 0.2569, 0.0000) |
| 2 | 70.785835 | 0.589882 | (0.1192, 0.0000, 0.0000) |
| 3 | 70.301636 | 0.585847 | (0.7071, 0.0000, 0.0000) |

After the break (roots only, depths 0):

| serial | chunk | depth | mass (kg) |
|---:|---:|---:|---:|
| 1 | 0 | 0 | 50.829563 |
| 2 | 1 | 0 | 48.082966 |
| 3 | 2 | 0 | 70.785835 |
| 4 | 3 | 0 | 70.301636 |

Field result: `intact=0 debris=4 fractured=4 impulse=272.804474`. Every root
split once; children receive serials 5..12 and depths 1:

| serial | chunk | depth | age | position |
|---:|---:|---:|---:|---|
| 5 | 8 | 1 | 0.000 | (0.1192, 1.6855, 0.0000) |
| 6 | 9 | 1 | 0.000 | (0.1192, 2.1855, 0.0000) |
| 7 | 4 | 1 | 0.000 | (-0.5879, 1.7569, -0.1873) |
| 8 | 5 | 1 | 0.000 | (-0.5879, 1.7569, 0.3127) |
| 9 | 6 | 1 | 0.000 | (-0.5879, 2.2569, -0.2221) |
| 10 | 7 | 1 | 0.000 | (-0.5879, 2.2569, 0.2779) |
| 11 | 10 | 1 | 0.000 | (0.7071, 1.7070, 0.0000) |
| 12 | 11 | 1 | 0.000 | (0.7071, 2.2070, 0.0000) |

### Contact, recursive fracture, and same-tick kick table

Second fixture:
`FractureGenerationParams{ half_extents=(1,1,1), seed=137, chunk_budget=30,
density=100, hierarchy_children=2, hierarchy_levels=3, break_threshold=1000 }`.
The intact body is at `(0,2,0)` with `health=100`, `impact_threshold=2`,
`damage_per_impulse=1`, `break_impulse=0`. The contact batch contains two
60 N*s events at `(0,2,0)` and `(0,2,1)`, fed in reverse array order.

Asset: roots 2, chunks 30, `max_depth=3`, total mass 800, hash
`13511041086099004997`.

Contact result: `scanned=2 routed=2 intact=2 breaks=1 damage=116 impulse=120
rejected=0`. The batch sorts the `z=0` point first, so the `z=1` impact crosses
zero and becomes the break origin.

Immediately after the break, field `radius=4 impulse=90 upward_bias=0.15`:
`intact=0 debris=2 fractured=0 impulse=137.875580`. The roots are still pending
bodies; after `flush_before_step()` they have:

| serial | chunk | depth | velocity after flush |
|---:|---:|---:|---|
| 1 | 0 | 0 | (-0.153929, 0.027164, 0.000000) |
| 2 | 1 | 0 | (0.191078, 0.033720, 0.000000) |

Recursive fracture, each step from a `1e9` damage call at `(0,2,0)`:

| level | parent serial | parent chunk | parent depth | child depth | children | child mass (kg) |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 0 | 0 | 1 | 2 | 459.899994 |
| 2 | 3 | 2 | 1 | 2 | 2 | 253.717636 |
| 3 | 5 | 6 | 2 | 3 | 2 | 108.593903 |

After three levels: 5 live debris, live mass `799.999939` (the `0.000061`
difference is float accumulation across partitions; the authored total is 800).

No screenshot is produced because the PBR sample has no fracture asset, no
debris mesh instance path, and no debris material binding; the debris are
physics-only bodies. A visual capture would require a presentation lane, not a
physics change.

Filtered run results on 2026-11-06 UTC (the destruction filter now includes the
convex-hull cases):

```
--filter destruction : 37 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
--filter physics     : 46 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
--filter fracture    :  4 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
--filter joint       : 10 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
```

## 9. Limitations

- Voronoi chunks use a true convex-hull collider when their points form a
  valid 3D set. The hull is registered per debris spawn (not cached across
  instances), and degenerate, non-finite, or over-256-point sets fall back to
  the box approximation. There is no point decimation or hull repair.
- The generator produces box-shaped source props. Arbitrary triangle meshes are
  not supported, and deeper generated trees are budget-limited: the generator
  lowers `hierarchy_levels` until the complete family fits the chunk budget.
- Contact impulse is an estimate from pre-solve velocities, not the solver's
  post-step impulse. It is conservative for multi-body piles and invisible to
  contacts that persist without a new begin event.
- Contact ingestion routes each side independently. Two destructibles in one
  pair each receive the full event impulse rather than a mass-weighted share;
  the impact point is the strongest manifold point, not a per-point impulse.
- Contact ingestion is damage-only. The solver has already applied the physical
  contact response, so the destruction path does not add a second impulse.
- Damage propagation between neighbouring chunks/connective clusters is not
  modelled; fields and contacts target bodies directly.
- Debris bodies are physics-only. The PBR sample has no fracture asset, no
  debris mesh instance path, and no material binding, so this lane records CPU
  state instead of a screenshot.
- No cooker product, audio, decals, or particle hooks.

## 10. Resources read

Read-only review; no source was copied. The implementation uses public
convex-polyhedron clipping and divergence-theorem volume, splitmix64, and the
engine's existing Jolt wrapper. The table records the contract terms that
informed the design.

| Resource | Lines | What was learned |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Experimental/Chaos/Public/GeometryCollection/GeometryCollectionSimulationCoreTypes.h` | 66-80 | Size-specific simulation data pairs a maximum size with a damage threshold. |
| same | 179-228 | Simulation parameters expose damage threshold arrays, cluster group indices, damage propagation, and optional breaking data. Confirms the capability set, not a format or API. |
| `resources/UnrealEngine/Engine/Source/Runtime/Experimental/Chaos/Public/GeometryCollection/GeometryCollection.h` | 100-130 | A collection separates geometry, breaking, and material attribute groups; transform-index and bounding-box attributes are the per-piece identity contract. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/GeometryCollectionPlugin/Source/GeometryCollectionNodes/Public/Dataflow/GeometryCollectionFracturingNodes.h` | 240-278 | Authoring scatters Voronoi sites with radial/angular/axial variability and a seed. |
| same | 411-425 | The Voronoi fracture authoring node is driven by a point set and a transform selection. |
| `resources/o3de/Gems/PhysX/Core/Code/Source/RigidBody.h` | 82-84, 119-120 | Public rigid-body impulse-at-world-point and sleep-threshold contract. |
| `resources/o3de/Gems/PhysX/Core/Code/Source/RigidBodyComponent.h` | 101-103, 122-123 | The component mirrors linear/angular impulse and sleep-threshold controls. |
| `resources/godot/servers/physics_3d/physics_server_3d.h` | 209-214 | Body state readback and impulse-at-position conventions. |
| `resources/godot/servers/physics_3d/physics_server_3d_enums.h` | 119-125 | Canonical body state set: transform, linear/angular velocity, sleeping, can-sleep. |
| `resources/JoltPhysics/Jolt/Physics/Collision/ContactListener.h` | 97-109, 124-144 | Contact begin reports the manifold but not the solver impulse; the pre-solve velocities are the sanctioned estimate input. Exit callbacks cannot read body state safely. |
| `resources/JoltPhysics/Jolt/Physics/Collision/EstimateCollisionResponse.h` | 11-37 | `CollisionEstimationResult::mContactImpulse` is the per-point normal impulse in kg m/s; the estimate is accurate for two bodies and approximate for piles. |
| `resources/JoltPhysics/Jolt/Physics/Collision/EstimateCollisionResponse.h` | 37 | Signature contract. The tree pins a Jolt revision whose exported function also takes combined friction and restitution explicitly; the implementation passes `ContactSettings::mCombinedFriction` and `mCombinedRestitution` rather than assuming the newer resource signature. |
| `docs/design/clean-room-policy.md` | 1-80 | Two-room rule, no UE names/formats, provenance table requirement. |
| `docs/design/naming.md` | 1-60 | Forbidden benchmark names; destruction is a generic capability name. |

Two-room status: the behavior specification is sections 1-6 of this page;
implementation used the public algorithms listed above. No UE header, format,
or comment was copied, and no UE name is used as a feature name, flag, or path.
