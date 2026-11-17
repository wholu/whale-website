---
title: "Ragdolls (G5)"
---
# Ragdolls (G5)

Skeleton-driven ragdolls built on the existing `PhysicsWorld` (Jolt) wrapper.
The module is graphics-independent and lives in `engine/ragdoll`
(`whale_ragdoll`), linking `whale_animation` and `whale_physics`.

## Scope

- One rigid body per enabled skeleton bone, with a capsule collider that spans
  the bind-pose bone segment.
- One swing-twist constraint from each non-root body to its nearest enabled
  ancestor, with twist / swing-plane / swing-normal limits.
- Hit reactions with distance falloff and point-applied impulses.
- Blend back to animation (ragdoll snapshot -> animation pose over time).
- Automatic and explicit sleep, wake on hit.
- Deterministic fall, hit, and recovery tests.

## Profile generation

`build_profile(skeleton, config)` is a pure function:

1. Bind globals come from `Skeleton::bind_global`; each enabled bone produces a
   body whose origin is the bone joint and whose rotation is the bind global
   rotation.
2. The capsule axis points from the bone joint toward the average enabled child
   joint (or back toward the parent for a leaf). The capsule is baked into the
   body with `ShapeDesc::offset` + `ShapeDesc::rotation`, so the body origin
   stays on the joint.
3. Capsule volume weights are normalized to `RagdollBuildConfig::total_mass`,
   with a per-bone floor (`min_mass_fraction`).
4. Parent/child mass ratios are clamped to `[min_mass_ratio, max_mass_ratio]`
   (defaults 0.8/1.2) while preserving total mass. This mirrors
   `RagdollSettings::Stabilize()`; the engine wrapper does not yet expose a
   per-body inertia override, so only the mass part is replicated.
5. Joint limits default to 40 degrees of twist and 60 degrees of swing.
   `joint_overrides` can replace them per bone. `bone_mask` can drop bones
   (fingers, twist bones); joints then attach to the nearest enabled ancestor.

`Ragdoll::create()` turns the profile into deferred `BodyDesc`/`JointDesc`
objects. Bodies are kinematic in the default `Animated` mode, so an unpossessed
ragdoll follows animation instead of falling.

## Runtime states

```
Animated --enter_physics(pose)--> Physics --begin_recovery(anim)--> Recovering --timer--> Animated
    ^                                  |                                      |
    +---------- apply_hit(...) --------+ (starts from the rendered pose) -----+
```

- `Animated`: bodies are kinematic and follow the animation pose passed to
  `update(dt, pose)`. `apply_to_pose` returns the animation pose unchanged.
- `Physics`: bodies are dynamic. `apply_to_pose` converts body transforms back
  to bone-local space and returns the ragdoll pose. Unmapped bones keep the
  animation pose.
- `Recovering`: `begin_recovery` snapshots the current ragdoll pose, switches
  bodies to kinematic, and blends the snapshot toward the animation pose with a
  smoothstep curve over `options.recovery_duration`. At the end the ragdoll is
  `Animated` again and the bodies track animation.

`apply_hit` enters Physics if needed. Each body gets
`1 / (1 + (distance / radius)^2)` of the impulse, applied at the hit point with
`PhysicsWorld::add_impulse_at_point`, so off-center hits create spin. A named
bone always receives full strength. The world's activation flags are reset.

## Sleep

`update` accumulates rest time while every body is below
`linear_sleep_threshold` / `angular_sleep_threshold`. After `sleep_delay` the
ragdoll calls `deactivate_body` on every part and reports `is_sleeping()`.
`apply_hit`/`wake()` activate the bodies again. Jolt's own sleep timer still
runs; the explicit path makes the behaviour observable in fixed-step tests.

## Determinism

- Bodies are created in bone order with `user_data = base + bone`.
- Joints are created in bone order with `user_data = base + body_count + bone`.
- Hits iterate bones in order; no random numbers, hash maps, or wall clock.
- The profile builder is a pure function of the skeleton and config.
- Tests use the existing `physics_test::fast_config()` (one worker thread) and
  compare two independent runs to 1e-6.

Performance budgets are not part of This feature; the M28 harness owns them.

## Tests

`tests/unit/physics/test_ragdoll.cpp`:

| Test | Gate |
| --- | --- |
| `ragdoll_profile_maps_skeleton` | one capsule per bone, total mass, ratio bounds |
| `ragdoll_build_mask_skips_bodies` | partial skeleton / nearest ancestor |
| `ragdoll_creates_bodies_and_constraints` | bodies + swing-twist joints after flush |
| `ragdoll_fall_is_deterministic` | two runs match, pelvis falls |
| `ragdoll_hit_is_deterministic_and_changes_the_fall` | hit replay + visible change |
| `ragdoll_joint_limits_clamp_twist` | twist stays inside the authored limit |
| `ragdoll_hit_wakes_sleeping_bodies_and_recovers` | sleep -> hit -> recover to idle |
| `ragdoll_auto_sleeps_when_at_rest` | auto sleep, wake on hit |
| `ragdoll_partial_mask_reads_and_writes_poses` | unmapped bone keeps pose |

## Sources read

| Path | Fact used |
| --- | --- |
| `resources/JoltPhysics/Jolt/Physics/Ragdoll/Ragdoll.h` | `RagdollSettings::Part` is a `BodyCreationSettings` plus `mToParent`; parts are one-per-skeleton-joint; runtime has `SetPose`, `GetPose`, `DriveToPoseUsingMotors`, `IsActive`, `AddToPhysicsSystem`. |
| `resources/JoltPhysics/Jolt/Physics/Ragdoll/Ragdoll.cpp` | `Stabilize()` clamps parent/child mass ratios to 0.8/1.2 while preserving total mass and raises parent inertia; `CalculateConstraintPriorities`; `DisableParentChildCollisions` uses a `GroupFilterTable`; `GetPose` builds joint matrices from body world transforms. |
| `resources/JoltPhysics/Samples/Utils/RagdollLoader.cpp` | Reference humanoid uses capsules per limb and `SwingTwistConstraintSettings` with `mTwistAxis`, `mPlaneAxis`, twist min/max, normal/plane half-cone angles; calls `Stabilize`, `CalculateConstraintPriorities`, `DisableParentChildCollisions`. |
| `resources/JoltPhysics/UnitTests/Physics/RagdollTests.cpp` | Stabilize preserves total mass and enforces 0.8-1.2 ratios; parent-child collision filter disables only direct parent/child pairs. |
| `resources/godot/scene/3d/physics/physical_bone_3d.cpp` | Godot clamps the joint origin to the body offset (`_fix_joint_offset`), switches body mode rigid when simulation starts and kinematic/static when it stops (`_start_physics_simulation`, `_stop_physics_simulation`), and syncs the skeleton from body transforms. The brief's `resources/godot/modules/jolt_physics/objects/jolt_ragdoll*` does not exist at this commit; the Godot core physical-bone implementation is the available equivalent. |
| `docs/physics.md` | Existing wrapper contract: deterministic creation order, deferred lifecycle, `BodyDesc` mass override but no exposed inertia override. |
| `docs/animation.md` | Skeleton/Pose local-space conventions and `blend_pose` contract; ragdolls were previously out of scope. |

## Gaps / follow-ups

- No per-body inertia override, so `Stabilize()`'s inertia redistribution and
  constraint priorities are not replicated yet. Mass-ratio clamping is.
- `collide_connected=false` uses the engine's shared 1024-subgroup filter. That
  covers parent/child pairs, not the full Jolt pose-based overlap filtering.
- Recovery uses kinematic following, not Jolt motor-driven poses
  (`DriveToPoseUsingMotors`). Motors would give a physically constrained blend
  and are a natural follow-up.
- No ECS `RagdollComponent` or `RagdollSyncSystem`; the module exposes the
  runtime type for a later scene integration.
- No authored ragdoll asset (per-bone collider overrides, hit zones, damping
  curves) and no network serialization of ragdoll state.
- No active-LOD or joint-priority tuning. High bone-count skeletons are capped
  by `anim::kMaxBones` (128 bodies) and by `PhysicsConfig`.
