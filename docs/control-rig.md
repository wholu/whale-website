---
title: "Control rig (lite)"
---
# Control rig (lite)

`whale::anim::ControlRig` is a flat, ordered post-sample rig for skeletal
animation. It is deliberately not a node graph, RigVM, or a full-body solver:
chains are named contiguous bone lists, ops are a plain array, and evaluation is
one deterministic pass per fixed step. The implementation lives in
`engine/animation` and depends only on `whale_core`; it never includes scene,
renderer, physics, RHI, or asset headers.

## Data model

```text
RigAsset { u32 skeleton_fingerprint; Array<RigChain>; Array<RigOp>; }
RigChain { string name; u8 count; BoneIndex bones[5]; f32 lengths[5]; }
RigOp    { type; chain; weight; target/pole/axis; filters; ... }
```

- A chain has **2-5 bones**. Every bone after the first must be the direct child
  of the previous one. `RigAsset::finalize()` resolves name hashes to
  `BoneIndex`, validates contiguity and non-zero bind lengths, and records a
  skeleton fingerprint. A missing bone, a non-contiguous chain, a duplicate chain
  name, or a chain outside 2-5 bones fails the bake, never the frame.
- `RigChain::lengths[i]` is the bind-pose distance from bone `i` to bone `i+1`.
- `rig_local_transform()` reads the local pose entry; `rig_global_matrix()` and
  `rig_global_position()` compose model-space transforms on demand. They do not
  cache, so callers can mutate local transforms between queries.
- `ControlRig::bind()` checks `RigAsset::compatible(skeleton)` and captures all
  constraint offsets. `ControlRig::apply(Pose&, dt)` performs no allocation.

## Two-bone IK

Given root `R`, mid `M`, end `E`, target `T`, pole point `P`, and segment lengths
`l1 = |M-R|`, `l2 = |E-M|`:

```text
d      = clamp(|T-R|, |l1-l2| + eps, l1 + l2 - eps)
cos(a) = (l1^2 + d^2 - l2^2) / (2 * l1 * d)
axis   = normalize(cross(normalize(T-R), normalize(P-R)))
M'     = R + rotate(axis, acos(cos(a))) * normalize(T-R) * l1
E'     = R + normalize(T-R) * d
```

The root local rotation is the delta from `M-R` to `M'-R` applied to the old
global rotation; the mid local rotation is the delta from the recomposed end
direction to `E'-M'`. Both are slerped from the input local rotations by
`alpha`, so `alpha = 0` is an exact no-op and `alpha = 1` lands the end effector
on a reachable target. The end bone's translation is never changed.

- **Reach clamp:** an unreachable target stops at `l1+l2-1e-4`. A target inside
  the minimum reach stops at `|l1-l2|+1e-4`.
- **Pole:** `cross(to_target, to_pole)` selects the bend plane. If the pole is
  degenerate, the current bend direction is used.
- **Stretch:** optional uniform scaling of both segments outside the natural
  reach band, clamped to `[stretch_min, stretch_max]` (default off; max 1.25).
- **Twist:** a rotation about the root->target direction applied to the end
  bone after the solve. It cannot move the end position (the end bone origin is
  unchanged), but it changes the end bone roll and any children.
- **Alpha:** root/mid/end local rotations are slerped independently; the root
  scale is lerped when stretch is active.

## Foot IK

A foot op requires a 3-bone thigh/calf/foot chain. The target comes from a
`RigGroundQuery` callback:

```cpp
bool query(void* user, const Vec3& animated_foot, u8 foot_index,
           Vec3& out_point, Vec3& out_normal);
```

The callback owns the raycast/sweep and its latency; this module has no physics
dependency. `point` is model space and `normal` points up. The desired foot
origin is `point + foot_offset`. The solve uses the animated knee direction as a
pole (`knee + (knee - hip)`), which avoids knee flips. After the leg solve the
foot keeps its animated component-space angle while its up axis is slerped
toward the ground normal by `normal_alpha`. A normal alpha of zero therefore
preserves the animated foot rotation exactly.

All enabled foot ops are queried in one pre-pass before the first foot solve.
If a foot would hyperextend, the optional pelvis bone is lowered once by the
maximum bounded drop needed by either foot, so two-foot order cannot make one
leg reach while the other is left behind. Foot ops then solve in declaration
order, which makes repeated runs and swapped declarations produce the same
planted result.

## Look-at

A look-at op is a 2-5 bone chain, usually neck -> head. The tip bone's local
`axis` is transformed into model space, and the swing to the target direction is
computed and clamped to `max_angle` radians. The clamped swing is distributed
over the chain with per-bone weights (equal by default). Each bone receives a
share of the swing in world space and converts the result back to its local
frame; the shares compose to the full clamped rotation. `weight`/alpha slerps
the total swing from identity. With `max_angle <= 0` the clamp is disabled.

## Constraints

Constraints are evaluated in op declaration order, before the IK ops if the
author declares them first. All targets are model space.

| Op | Behaviour |
|---|---|
| `Parent` | Captures `inverse(source_bind) * destination_bind` at bind. Each frame `destination = source_global * bind_offset`, then per-axis T/R/S filters and weight blend. The bind offset prevents drift. |
| `Transform` | `destination = source_global * authored_offset` with the same filters and weight. Unlike `Parent`, the offset is authored and is not captured from the bind pose. |
| `Aim` | Rotates one bone so its local `axis` points at the target, with an optional angle clamp and twist about the target direction. |
| `LookAt` | Distributed aim over a chain (above). |

Filters are `X/Y/Z` bitmasks. Unset axes keep the destination's current value.
Translation and scale filters are exact component masks. Rotation filtering is
intentionally lite: selected quaternion components come from the target, the
rest from the input, then the result is normalized. For Euler-isolated rotation
authoring, use separate ops rather than relying on this filter.

`ControlRig::set_enabled()` and `set_weight()` are runtime controls. Weight zero
skips the op entirely; disabled ops are skipped without touching the pose.

## Retarget-lite

`RetargetMap` maps source bones to target bones by name hash (explicit pairs or
all common names). `build_normalized()` additionally folds case, namespace,
separators, common humanoid segment names, then falls back to sibling ordinal
under an already-mapped parent and finally the root. A source bone with no
target is skipped; an extra target bone keeps its bind pose. It applies local
rotation deltas relative to each source bind transform:

```text
delta             = source_local * inverse(source_bind)
target_local      = slerp(target_bind, delta * target_bind, weight)
```

Root and hips translation are copied as bind-relative deltas with their Y
component multiplied by `height_scale`; XZ is copied unchanged by default.
`root_motion_scale` scales XZ, and `bind_pose_height_scale` folds in the
target/source bind-stature ratio. `copy_bone_translation` maps every matched
bone's bind-relative local translation through the relative rest orientation and
the per-bone bind-translation ratio. `retarget_time()` maps a normalized [0,1]
clip time to seconds (loop endpoint wraps to zero, non-looping clamps).
`retarget_sample_clip()` samples the source clip and then maps the pose. The
normalized rule and its tests are in `docs/animation-ik-retarget.md`.

Foot contact preservation is a **single global vertical correction**, not a
per-leg IK solve. For each registered foot pair whose source foot is at or below
`contact_height` (or whose explicit contact mask is set), the difference between
the scaled source foot height and the target foot height is averaged and applied
to the target root. This keeps a contacting foot on the ground without changing
limb proportions or solving a second IK chain.

## Chain IK (FABRIK/CCD)

`build_ik_chain()` walks the parent chain from a tip up to a root and rejects
non-contiguous bones, coincident endpoints, and chains longer than
`kIkMaxChainBones` (16). Both solvers keep the root translation pinned and
convert solved directions back to local rotations, so segment lengths never
change.

- **FABRIK:** backward pass pins the tip on the target and rebuilds toward the
  root; the forward pass pins the root and rebuilds toward the tip. Reach is
  clamped by straightening when `|target - root| >= sum(lengths)`. Defaults are
  12 iterations and a 1 mm tolerance.
- **CCD:** walks joints from `tip-1` down to the root, rotating each joint so the
  effector points at the target. `ccd_max_angle` clamps one joint's step per
  iteration (default 0.5 rad); zero disables the clamp.
- **Alpha:** the full solve runs first, then every chain bone's local rotation is
  slerped from the input pose. `alpha = 0` is an exact no-op; `alpha = 1` lands
  the effector on a reachable target.

`solve_hand_ik()` is the arm analogue of foot IK: a two-bone solve to a hand
target, an optional pole, and an optional model-space hand rotation. `alpha`
slerps both the arm solve and the hand orientation, so a half weight is halfway
between the animated arm and the target.

## Full-body IK

`FullBodyIk` binds a humanoid by conventional names (with `FullBodyIkRig`
overrides) and solves a fixed pass order: pelvis translation, spine chain,
legs, arms. Each limb is independent, so a missing arm or leg disables only that
limb. Targets are model space.

```cpp
FullBodyIkTargets targets;
targets.has_pelvis = true; targets.pelvis = ...;
targets.has_chest = true;  targets.chest = ...;
targets.has_left_foot = true;  targets.left_foot = ...;
targets.has_right_hand = true; targets.right_hand = ...;
full_body.apply(pose, targets, settings);
```

Moving the pelvis down while both feet keep fixed targets plants the feet: legs
solve after the pelvis and spine, so hip displacement is absorbed by the leg
chain. The fixed order and stateless evaluation make the pass deterministic for
the same input pose and targets.

## IK retargeting

`IkRetargeter` layers chain IK on top of `RetargetMap`'s FK base copy. Each
`IkRetargetChainPair` maps a source start/end pair to a target start/end pair;
the intermediate joints are inferred from the hierarchy. For every chain:

```text
ratio     = |source_end - source_start| / initial_source_length
goal      = target_start + normalize(source_end - source_start)
            * initial_target_length * ratio * extension + offset
goal_rot  = (source_end_rot * inverse(initial_source_end_rot))
            * initial_target_end_rot
```

Three-bone target chains use the analytic two-bone solver (with the source bend
side as the pole); longer chains use FABRIK. The target end bone then receives
the source end delta rotation. `enable_ik = false` leaves only the FK base pose,
which is useful for debugging and for LOD/cost fallbacks.

## Pipeline order and determinism

```text
motion matching select -> Player sample/blend -> ControlRig::apply
                       -> root pin -> compose_palette -> skinning
```

`Player::set_control_rig()` installs the optional hook. `Player::update()`
samples and blends, stores `pre_rig_pose()`, then runs the rig on the final pose.
`MotionMatcher` reads `pre_rig_pose()`, so the search query never sees IK
corrections and cannot feed them back into selection. `Player::pose()` is the
post-rig pose used for skinning.

Evaluation is a single pass over the op array. There is no wall clock, no hash
iteration, and no fast-math. `apply(dt)` is stateless per frame, so the same input
pose and fixed dt produce identical results. Bind-time allocations (op state,
foot samples, captured offsets) are the only allocations; scratch globals use a
fixed `Mat4[kMaxBones]` array.

## Budgets

- Per character per fixed step: one pose walk per bone access, one two-bone
  solve per arm/leg op, one ground query per foot op. No post-bind allocation.
- Target budget from the MM spec: rig + foot IK under 0.05 ms per character on
  desktop scalar release builds. The implementation keeps ops flat and avoids
  matrix inversion except for constraint local conversion.
- Chains are limited to 5 bones and ops are authored as a flat array, so a rig
  with a handful of limbs stays well inside the 128-bone pose budget.

## Limitations

- No spline IK, spring ops, motion warping, or angular joint limits on the
  chain solvers. FABRIK/CCD cover the multi-bone case; `FullBodyIk` is a fixed
  humanoid pass, not a general whole-body constraint solver.
- No graph editor, RigVM bytecode, control shapes, or per-op branching.
- Two-bone stretch is uniform; segment-specific stretch and squash are not
  modelled.
- Parent/Transform rotation filters are component masks, not Euler axis filters.
- Foot contact preservation in retarget is a global root shift, so it does not
  independently plant both feet or preserve foot orientation.
- The ground query is supplied by the caller; this module intentionally does not
  know about physics, collision channels, or the previous-step pose policy.
- Look-at uses one swing axis per op; independent primary/secondary aim targets
  and per-bone angle limits are not implemented.

## Graph-editor follow-ups

- Expose chains as named socket pairs and validate them in the editor before
  cooking a `RigAsset`.
- Add a visual op list with per-op enable/weight, target handles, pole handles,
  and foot ground-query debug spheres.
- Add per-axis Euler rotation filters if authoring needs them, keeping the
  current quaternion filter as the fast path.
- Add a debug draw pass for chain lines, solved knees/elbows, foot normals, and
  look-at limits; keep it outside `whale_animation`.
- Consider a small bake format (`RigAsset` magic/version/skeleton fingerprint)
  once the editor authors rigs outside C++.

## Sources read

| Source | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Plugins/Animation/ControlRig/Source/ControlRig/Private/Units/Highlevel/Hierarchy/RigUnit_TwoBoneIKSimple.cpp` | The simple two-bone unit computes lengths from the item transforms when not supplied, calls a basic two-bone solve with start/max stretch ratios, and weight-blends the resulting global transforms. |
| `resources/UnrealEngine/Engine/Plugins/Animation/ControlRig/Source/ControlRig/Private/Units/Highlevel/Hierarchy/RigUnit_AimBone.cpp` | Aim is a swing from the current axis to a target, with a weighted lerp toward the target before `FindQuatBetweenVectors`; a special antiparallel case rotates about the primary axis. |
| `resources/UnrealEngine/Engine/Plugins/Animation/ControlRig/Source/ControlRig/Private/Units/Highlevel/Hierarchy/RigUnit_TransformConstraint.cpp` | Transform constraints build per-target constraint data, optionally save an inverse offset for maintain-offset, and combine translation/rotation/scale filters through `AnimationCore::SolveConstraints`. |
| `resources/UnrealEngine/Engine/Source/Runtime/AnimationCore/Public/TwoBoneIK.h` | The public two-bone API exposes start-stretch ratio and max-stretch scale, confirming stretch is a ratio around the natural limb length rather than an absolute extension. |
| `resources/UnrealEngine/Engine/Plugins/Animation/AnimationWarping/Source/Runtime/Private/BoneControllers/AnimNode_FootPlacement.cpp` | Foot placement traces downward from the foot, falls back to a plane intersection when the trace misses, and reorients the foot normal to stay upward-facing. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Animation/Pose.cpp` | Its foot IK keeps the animated knee as the pole, solves two-bone to the offset foot target, then slerps the foot up axis toward the ground normal so heel lift and toe-off survive. |
| `resources/godot/scene/3d/two_bone_ik_3d.cpp` | Godot's skeleton-modifier two-bone settings are authored by root/middle/end bone names plus an explicit pole direction enum and custom pole vector. |
| `resources/godot/scene/3d/retarget_modifier_3d.cpp` | Godot retargets by caching source/target rest bases per profile bone and composing a pre/post basis around each mapped bone; missing profile bones are skipped. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Rig/Solvers/LimbSolver.cpp` | `SolveFABRIK` alternates a backward pass (pin tip, rebuild to root) and a forward pass (pin root, rebuild to tip), stops on a slop increase, and uses `ReachStepAlpha`/`PullDistribution` for compression; 3-link limbs take the analytic two-bone path. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Public/Rig/Solvers/LimbSolver.h` | Default FABRIK settings are `MaxIterations = 12`, `ReachPrecision = 0.01`, optional angle limit and pull averaging. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/IKChainsOp.cpp` | IK Retarget goal position = target chain start + normalized source chain direction * source extension ratio * target initial length; goal rotation = source end delta * target initial end rotation, then static offsets/vertical scale/extension. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/FKChainsOp.cpp` | FK retarget transfers a local delta `current * inverse(initial)` onto the target retarget-pose rotation, with an optional `FindBetweenNormals` chain-direction correction. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Public/Retargeter/IKRetargetProcessor.h` | Resolved chains cache ref-pose local/global transforms and expose `GetTransformAtChainParam`/`GetStretchAtParam`; the processor scales the source pose outside `RunRetargeter` to avoid double scaling. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/FullBodyIK/Source/PBIK/Public/Core/PBIKSolver.h` | Effectors carry position/rotation goals, chain depth, strength and pull-chain alpha; the solver exposes root behaviours (pre-pull/pin/free), per-bone limits/stiffness, and a default 20 iterations. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/FullBodyIK/Source/PBIK/Private/Core/PBIKSolver.cpp` | The solve resets bones and bodies from the incoming pose every tick, optionally pins the root by zeroing inverse mass, pre-pulls the skeleton from effector deltas, then runs sub-chain and main constraint iterations. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Animation/Pose.cpp` | `AnimPose::FABRIK` caps the chain at 32 bones, straightens when the target is beyond total length, runs backward/forward passes, then converts solved points to parent-first local rotations with `QuatFromTo`. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Animation/Pose.h` | The engine exposes `FABRIK(Pose, Skeleton, RootIdx, TipIdx, Target, Iterations, Alpha)` and `TwoBoneIK`/`FootIK` as in-place pose operations with no physics dependency. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/IKRetargetProcessor.cpp` | Retarget poses are built from the ref skeleton, pelvis deltas and per-bone delta rotations, then converted between local and global poses below a start bone; source scaling is applied outside the processor to avoid double scaling. |
