---
title: "Physics joints (M9.1)"
---
# Physics joints (M9.1)

`whale::physics::PhysicsWorld` wraps Jolt constraints behind deferred, generation-checked
`JointHandle`s. Joints have no renderer or platform dependency; they can be built and
tested with `-DWHALE_BUILD_GRAPHICS=OFF`.

## Types

| `JointType` | Jolt constraint | Primary state |
| --- | --- | --- |
| `Fixed` | `FixedConstraint` | - |
| `Point` | `PointConstraint` | - |
| `Hinge` | `HingeConstraint` | angle (rad) |
| `Slider` | `SliderConstraint` | position (m) |
| `Distance` | `DistanceConstraint` | current distance (m) |
| `Cone` | `ConeConstraint` | - |
| `SixDOF` | `SixDOFConstraint` | - |
| `SwingTwist` | `SwingTwistConstraint` | twist angle (rad) |

Point, path, gear, rack-and-pinion and pulley constraints outside this set are not
exposed yet. `Point` is Jolt's three-DOF point constraint; `Distance` is the
one-DOF distance/range constraint.

## World API

```cpp
JointHandle create_joint(const JointDesc& desc);
void destroy_joint(JointHandle handle);
bool joint_alive(JointHandle handle) const;

void set_joint_motor(JointHandle, const JointMotorSettings&);
void set_joint_limits(JointHandle, bool enabled, f32 min, f32 max);
void set_joint_enabled(JointHandle, bool enabled);
void set_joint_break_thresholds(JointHandle, f32 force, f32 torque);

JointState get_joint_state(JointHandle) const;
u64 joint_user_data(JointHandle) const;
u32 joint_slot_count() const;
JointHandle joint_handle_at(u32 slot) const;
```

A handle is valid immediately after `create_joint()`, like `create_body()`. The Jolt
constraint is created during `flush_before_step()` after all pending bodies exist.
`destroy_joint()` invalidates the handle immediately; the Jolt constraint is removed
in `flush_after_step()`. `step()` performs both flushes.

Destroying a body invalidates every attached joint immediately and removes the
constraints before the body is destroyed. Joint slots are generation-tracked and
reused, so stale handles never alias a new joint.

## Describing a joint

Pivots and axes are local to each body. When `body_b` is invalid the joint is anchored
to the world; `pivot_b`, `axis_b` and `normal_b` are then world-space values.

```cpp
JointDesc hinge;
hinge.type = JointType::Hinge;
hinge.body_a = frame;      // static body
hinge.body_b = door;       // dynamic body
hinge.pivot_a = {0, 0, 0};
hinge.pivot_b = {-1, 0, 0}; // hinge point expressed in door space
hinge.axis_a = hinge.axis_b = Vec3::unit_y();
hinge.normal_a = hinge.normal_b = Vec3::unit_x();
hinge.limits = true;
hinge.limit_min = -1.2f;
hinge.limit_max = 1.2f;
const JointHandle joint = world.create_joint(hinge);
```

Axes are normalized and the secondary axis is orthogonalized against the primary
axis, so slightly authored frames are repaired instead of rejected.

### Limits and motors

* `limits`, `limit_min`, `limit_max`: hinge angle (rad) and slider travel (m).
* `min_distance`, `max_distance`: distance range (m) when `limits` is true.
* `half_cone_angle`: cone half angle (rad).
* `swing_normal_half_angle`, `swing_plane_half_angle`, `twist_min`, `twist_max`:
  swing-twist limits (rad).
* `dof_limit_min[6]`, `dof_limit_max[6]`: six-DOF ranges. The order is
  translation X/Y/Z then rotation X/Y/Z. `-FLT_MAX..FLT_MAX` is free;
  `FLT_MAX..-FLT_MAX` fixes an axis. Use `dof_friction[6]` for friction.
* `motor`: primary-axis motor for hinge and slider. For six-DOF, `dof_motor[6]`
  supplies one motor per axis.
* `JointMotorSettings::max_force` / `max_torque` values `<= 0` mean unlimited.
* `max_friction_force` / `max_friction_torque` apply when no motor is driving.

`JointMotorMode::Position` uses the spring settings (`frequency` in Hz and `damping`
ratio). `Velocity` ignores the spring. `PositionAndVelocity` combines both targets.

## Break thresholds

`break_force` (N) and `break_torque` (N m) are evaluated after each physics update.
Jolt reports constraint impulses, so the wrapper divides the impulse magnitude by the
fixed timestep to produce an average force/torque. When a threshold is exceeded the
constraint is disabled and `JointState::broken` becomes true; the joint and its slot
remain alive so callers can inspect or explicitly destroy it. A threshold of zero
disables breaking for that axis.

## Collide connected

`collide_connected` defaults to `true`. Setting it to `false` disables collisions
between the two directly connected bodies by assigning collision subgroups in a
shared `GroupFilterTable`. The subgroup pool holds 1024 bodies; if it is exhausted a
warning is logged and the pair keeps colliding. Pairs are re-enabled when the joint is
destroyed, and subgroups are returned when a body is destroyed.

Bodies that never participate in a filtered joint keep Jolt's default collision group
and are unaffected. As with Jolt's own samples, the filter suppresses only the direct
pair; chains may still collide with non-adjacent links.

## Queries

`JointState` reports liveness, enabled/broken flags, the type, primary value, the
linear/angular impulse magnitudes from the last step, and the derived force/torque.
Impulse values are zero before the first update.

## ECS integration

`whale::JointComponent` (in `whale/scene/PhysicsComponents.h`) references two entities and
stores a `physics::JointDesc`:

```cpp
JointComponent joint;
joint.body_a = anchor_entity;
joint.body_b = bob_entity; // kInvalidEntity anchors to the world
joint.settings.type = JointType::Distance;
scene.registry().emplace<JointComponent>(joint_entity, joint);
```

`PhysicsSyncSystem` runs joints as a second pass in `sync_in()` after all
`RigidBodyComponent`s have handles:

* If the component's joint handle is invalid, or either resolved body handle differs
  from the cached handles, the old joint is destroyed and rebuilt. This is the
  body-handle remap path after `load_scene()` or body slot recycling.
* `sync_out()` destroys joints whose owning entity no longer exists or whose component
  no longer points at that handle.
* Destroying either body entity destroys the joint through the physics flush.
* `sync_in()` also creates joints for `kInvalidEntity` in `body_b` as world anchors.

`JointComponent` is registered as scene component version 1. Serialization writes the
body entity links and settings; runtime handles, slot ids and generations are never
written and are reset on load. The component is therefore safe to save before a
`PhysicsWorld` exists.

## Tests

`tests/unit/physics/test_physics_joints.cpp` covers:

* hinge pendulum under gravity, world-anchored hinge, hinge limit stop and hinge velocity motor
* slider position motor reaching its target
* distance constraint keeping its length
* fixed/point/cone/six-DOF/swing-twist creation smoke
* break-force threshold with a high-threshold control case
* collide-connected filtering and pair re-enable on joint removal
* stale joint/body handles and slot reuse
* 100-joint chain smoke test
* ECS lifecycle, joint-entity destruction, body destruction and handle remap
* scene save/load remaps joint body entities and rebuilds handles

All tests are graphics-independent and run through `ctest`.
