---
title: "Limb IK, foot placement, and retargeting"
---
# Limb IK, foot placement, and retargeting

This document records the deterministic CPU animation rules added after the
motion-matching editor: analytical two-bone IK, bounded foot placement on
sampled ground, and normalized rest-pose retargeting. The implementation stays
inside `whale::anim` (`engine/animation`) and reuses the existing skeleton, pose,
and sampler types. There is no second animation runtime.

## Two-bone IK

`solve_two_bone()` requires `mid.parent == root` and `end.parent == mid`. All
positions are model space. With

```text
R, M, E   root, mid, end joint positions
l1 = |M-R|, l2 = |E-M|
T         target, P pole point
d = clamp(|T-R|, |l1-l2| + 1e-4, l1+l2 - 1e-4)
cos(a) = (l1^2 + d^2 - l2^2) / (2*l1*d)
axis = normalize(cross(normalize(T-R), normalize(P-R)))
M' = R + rotate(axis, acos(cos(a))) * normalize(T-R) * l1
E' = R + normalize(T-R) * d
```

The root local rotation is the delta from `M-R` to `M'-R`, applied to the old
global root rotation. The mid local rotation is the delta from the recomposed
end direction to `E'-M'`. Rotations are slerped from the input local rotations
by `alpha`, so `alpha = 0` is an exact no-op and `alpha = 1` reaches the target
when it is inside the reach band. The end translation never changes, which
preserves authored limb lengths.

- **Pole:** `cross(to_target, pole_vector)` selects the bend plane. A
  degenerate pole falls back to the pose's current bend direction, then +Y.
- **Reach clamp:** an overreach stops at `l1+l2-1e-4`; a target inside the
  inner circle stops at `|l1-l2|+1e-4`. The returned pose therefore never
  stretches a limb unless stretch is explicitly enabled.
- **Stretch:** `allow_stretch` scales both segments by one factor outside the
  natural band, clamped by `stretch_min`/`stretch_max`. The factor is one inside
  the band, so a reachable target has no numeric creep.
- **Twist:** after the solve, a rotation about the root-to-target direction is
  applied to the end bone's global orientation. The end origin is unchanged
  because the end translation is not touched; the roll and children change.
- **Copy API:** `solve_two_bone_pose()` and `solve_foot_ik_pose()` copy the
  input pose, solve on the copy, and return it. The caller's pose is `const`;
  `solved` reports the same status as the in-place solver.

Degenerate chains fail without writing: invalid parent links, coincident
segments, or a target on the root all return `false`.

## Foot placement

`FootPlacement` binds a pelvis and two optional thigh/calf/foot chains by name
(conventional names plus a `FootPlacementRig` override). `solve()` takes a
const pose and two `FootGroundSample`s and returns a `FootPlacementReport`
containing a new pose, per-foot hit/solve flags, offsets, and the applied pelvis
drop. Ground samples are model space; the caller owns the raycast or height
sample. A miss never invents ground: that leg keeps its animated pose.

For each hit foot:

```text
correction = ground_point + (0, sole_height, 0) - animated_foot
correction.y = clamp(correction.y, -max_step_down, max_step_up)
if |correction| > max_target_offset:
    correction *= max_target_offset / |correction|
target = animated_foot + correction
```

`max_step_up`/`max_step_down` are the documented max step height. They bound
the correction, not the ground sample, so a very tall step clips at the limit
instead of teleporting the foot. `max_target_offset` bounds the whole 3D
correction and keeps a bad raycast from folding the leg across the body.

Pelvis compensation is one pre-pass over both feet before either leg solves:

```text
reach = |hip - knee| + |knee - foot|
excess = |hip - target| - reach + 1e-3
drop = clamp(max(excess), 0, pelvis_max_drop)
rise = clamp(max(-min(excess)), 0, pelvis_max_rise)
apply one pelvis translation by (rise - drop) along model Y
```

The drop is applied once in the pelvis parent frame, then both legs solve in
fixed left-then-right order. Choosing the maximum drop before solving makes the
result independent of op order. `pelvis_max_rise` is zero by default: a
character sinks to reach low ground but is not lifted to chase high ground.

The foot solve reuses `solve_foot_ik()`: the animated knee direction is the
pole, and the foot up axis is slerped toward the sampled normal by
`normal_alpha`. `alpha` slerps the whole correction from the input pose.

### Ground query

`FootPlacement::solve()` still takes two samples, but the samples can now come
from a trace. `FootGroundQuery` is the seam: the animation module never links
the physics world, so the scene (or a test) supplies a trace callback.

```text
trace(user, origin, direction, max_distance, collision_mask) -> hit or miss
```

- `origin` is the animated foot bone, `direction` is model `-Y`, and
  `max_distance` is `query.trace_distance`.
- `collision_mask` is passed through unchanged. The trace implementation owns
  the layer filtering; a zero mask disables the query.
- A hit whose normal is steeper than `query.max_slope_degrees` (against the
  model up axis) is a wall, not ground: it counts as a miss.
- A miss never invents ground. The foot keeps its animated pose.

`FootGroundField` is the built-in implementation: a fixed-capacity (64) array
of analytic spheres, axis-aligned boxes and infinite planes, each with its own
collision mask. The trace is closed form; the closest hit wins and a tie keeps
the lower primitive index, so the same field always returns the same sample.
`FootGroundField::trace_field` adapts the field to the query seam.

### Plant and lock

`FootPlantTracker` adds temporal foot locking. It is stateful, so
`FootPlacement::solve()` stays a pure function of its samples.

```text
plant   : speed <= plant_speed and ground within plant_height below the foot
lock    : the locked point is kept while the foot is planted
release : the foot rises more than release_height above the locked point,
          drifts more than release_distance from it, or the lock times out
replant : the sampled ground moves more than replant_distance from the lock
```

- The plant phase is reported per foot: `Unplanted`, `Planted` or `Replanted`.
- A planted foot keeps its ground point, so it does not slide when the ground
  moves under it. A ground that moves past `replant_distance` moves the lock.
- The lift release is measured relative to the height the foot had when it
  planted, so a rig with a tall ankle does not release its lock every frame.
- A released lock needs a fresh contact: the foot follows the sampled ground
  until it leaves the ground again, then it can plant.
- `delta_seconds` is clamped to [0, 0.25]. A non-finite pose, an unbound
  placement or an invalid query leaves the state untouched.

### Pelvis tilt

`pelvis_max_tilt_degrees` (zero by default) tilts the pelvis toward the
average normal of the two sampled feet. The tilt is a model-space rotation of
the pelvis bone, bounded by the setting, and it runs before the leg solves so
the legs see the tilted hips. The applied angle is reported in
`FootPlacementReport::pelvis_tilt_degrees`.

## Retargeting

`RetargetMap::build_normalized()` maps source to target bones without relying
on a shared asset. The rule is a normalized rest pose, not a raw transform copy:

1. **Exact hash.** A matching `name_hash` is always preferred.
2. **Folded name.** Names are lowercased, the namespace before `:`/`|` is
   dropped, separators are removed, CamelCase boundaries are split, and common
   humanoid segment names are unified:
   `pelvis -> hips`, `forearm/lower arm -> lowerarm`, bare `arm -> upperarm`,
   `up leg -> thigh`, `shin/bare leg -> calf`, `shoulder -> clavicle`, and
   `ToeBase -> toe`. Side tokens (`left/l`, `right/r`) become a trailing
   `l`/`r`.
3. **Hierarchy fallback.** Under an already-mapped parent, a source child maps
   to the target child with the same sibling ordinal when the target parent has
   the same child count or exactly one unused child.
4. **Root fallback.** If nothing else matched, the source root maps to the
   target root.

The first target wins a folded-name collision, so declaration order is part of
the determinism contract. Target bones with no source counterpart stay at the
target bind pose. Source bones with no target counterpart are skipped; the
build report records `mapped`, `exact_name`, `normalized_name`,
`hierarchy_fallback`, and `unmapped`. A target with more or fewer bones than the
source is therefore valid.

### Rotations

For a mapped pair, let `S` be the source local transform, `Bs` its source bind
local, and `Bt` the target bind local:

```text
delta       = S.rotation * inverse(Bs.rotation)
T.rotation  = slerp(Bt.rotation, delta * Bt.rotation, weight)
```

The source rotation is expressed relative to the source rest and re-applied in
the target rest frame. With weight 1 this is independent of the source bind
orientation, which is what makes a source-to-target-to-source round trip
return the source rotation.

### Translations and root motion

`copy_bone_translation` (off by default) maps local bind-relative translation:

```text
R_rel       = Bt.rotation * inverse(Bs.rotation)
ratio       = |Bt.position| / |Bs.position|      (clamped to [0.01, 100])
T.delta     = R_rel.rotate(S.position - Bs.position) * ratio
T.position  = Bt.position + T.delta * weight
```

Root and hips translation are handled separately so root motion is explicit:

```text
height = height_scale * (bind_pose_height_scale ? target_stature/source_stature : 1)
XZ     = source_delta.xz * root_motion_scale
Y      = source_delta.y  * height
```

`target_stature/source_stature` is the bind-pose height ratio (maximum bind Y
minus minimum bind Y). `RetargetOptions::height_scale` is an explicit override;
`bind_pose_height_scale` folds in the skeleton ratio. `root_motion_scale`
scales horizontal root motion independently. Foot contact preservation applies
one global vertical correction to the target root, as documented in
`docs/control-rig.md`.

`RetargetMap::apply()` resets the target pose to the target bind pose, rejects a
non-finite source pose, skips non-finite individual entries, and verifies the
final target pose with `Pose::finite()`. A failed guard restores the target bind
pose and returns `false`, so callers never receive NaN/Inf output.

## Evidence

CPU tests in `tests/unit/animation/test_ik_retarget.cpp`:

| Rule | Test |
|---|---|
| Copy API leaves input untouched; alpha 0 exact | `ik_copy_solve_never_mutates_the_input_pose` |
| Reach clamp, pole side, twist, degenerate target | `ik_two_bone_reach_pole_twist_and_degenerate_cases` |
| Flat ground, slope normal, step clip, no-hit fallback | `anim_foot_placement_flat_slope_step_and_no_hit` |
| Pelvis drop reaches low ground | `anim_foot_placement_pelvis_drop_and_low_ground` |
| Repeat determinism and NaN guards | `anim_foot_placement_is_deterministic_and_guards_nan` |
| Mixed naming, extra target bone, round trip | `anim_retarget_normalized_names_and_round_trip` |
| Missing bones, fail-closed on NaN | `anim_retarget_missing_bones_and_nan_guard` |
| Root motion scale and bind-translation ratio | `anim_retarget_root_motion_scale_and_bind_translation_ratio` |

CPU tests in `tests/unit/animation/test_foot_ground.cpp`:

| Rule | Test |
|---|---|
| Sphere, box and plane traces: hit point, entry normal, closest hit, distance bound, mask filter, degenerate and full-field rejection | `anim_foot_ground_field_traces_spheres_boxes_and_planes` |
| Plant, lock (no slide), replant, lift release, slope rejection, lock timeout, reset | `anim_foot_plant_tracker_plants_locks_and_releases` |
| Two trackers agree frame by frame; a non-finite pose, an invalid query and an unbound placement are no-ops | `anim_foot_plant_tracker_is_deterministic_and_guards_nan` |
| The pelvis tilt is bounded by the setting, leans toward the ground normal and is off by default | `anim_foot_placement_pelvis_tilt_is_bounded` |

Commands and observed results:

```text
whale_tests.exe --filter anim     62 executed, 0 failure
whale_tests.exe --filter ik       24 executed, 0 failure
whale_tests.exe --filter motion   31 executed, 0 failure
whale_tests.exe --filter retarget  9 executed, 0 failure
```

Visual capture: `docs/screenshots/animation-ik.png` is a deterministic
1280x720 `whale_pbr` frame with `--anim-ik --anim-foot`. The sample raises the
left hand with `solve_hand_ik` and places the left foot on a synthetic 18 cm
step while the right foot stays on flat ground. The camera is moved only when
one of those flags is present, so existing captures are unchanged.

`--anim-foot-trace` replaces the synthetic samples with the traced path: the
sample builds an analytic ground field (a floor plane plus the 18 cm step box
under the left foot) and hands it to the plant tracker.

```powershell
whale_pbr --anim-foot-trace --headless --deterministic --frames 60 `
        --width 1280 --height 720 --validation --no-taa --no-auto-exposure `
        --dump-frame <out.png>
```

Observed:

```text
--anim-foot-trace: ground field with 2 primitive(s)
foot plant: left=planted right=planted traced 2/2 planted 2/2
foot plant: left=planted right=replanted traced 2/2 planted 2/2
foot plant: left=replanted right=replanted traced 2/2 planted 2/2
foot plant: left=replanted right=unplanted traced 2/2 planted 1/2
```

Exit 0, 0 VUIDs, 0 validation errors, PNG 483,781 B, SHA-256
`6330B5A88F5B3DAFDB27D39EFED206CBA205322F85DC3EE10512717637BB06F5`. The
default `--anim-foot` path is byte-identical to the pre-lane binary at the same
flags and extent (SHA-256 `5F3DE9DB…F2CD5E`, 481,945 B).

## Limits

- Two-bone IK is analytical and has no joint-angle limits; FABRIK/CCD remain the
  options for longer chains.
- Foot placement can trace the ground through `FootGroundQuery`, but the
  animation module still owns no collision world: the trace, the layer filter
  and the ground representation belong to the scene/physics caller. The
  built-in `FootGroundField` only knows spheres, boxes and planes.
- The plant lock is a model-space point lock. It does not use a plant phase
  curve, it does not roll the foot on slopes, and it does not predict the next
  contact.
- Pelvis compensation is a translation plus an optional bounded tilt. It does
  not rebalance the upper body or rotate the spine.
- The pelvis tilt rotates the whole body, so a foot that missed the ground
  follows the tilted pelvis instead of keeping its animated world position.
  The tilt is off by default.
- Normalized retargeting maps local rotations and optional translations. It does
  not transfer curves, morph targets, or IK goals; `IkRetargeter` covers goal
  chains.
- A hierarchy fallback can be wrong for a skeleton with a different topology.
  The build report exposes the fallback count so a tool can require an explicit
  map instead.

## Sources read

| Source | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/AnimationCore/Public/TwoBoneIK.h:25-29` | The public two-bone API exposes start-stretch ratio and max-stretch scale, confirming stretch is a ratio around the natural limb length. |
| `resources/UnrealEngine/Engine/Source/Runtime/AnimationCore/Private/TwoBoneIK.cpp:77-168` | The solver derives upper/lower limb lengths, clamps the reach, computes the joint angle with the cosine rule, and applies stretch as a scaling factor. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Rig/Solvers/LimbSolver.cpp:623-712` | FABRIK alternates backward and forward reach passes with a reach precision and max-iteration bound; 3-link limbs take the two-bone path at line 761. |
| `resources/UnrealEngine/Engine/Plugins/Animation/AnimationWarping/Source/Runtime/Private/BoneControllers/AnimNode_FootPlacement.cpp:141-183` | Foot placement traces from the foot and falls back to a plane intersection plus an upward normal when the trace misses. |
| `resources/UnrealEngine/Engine/Plugins/Animation/AnimationWarping/Source/Runtime/Public/BoneControllers/AnimNode_FootPlacement.h:27-31,79-129` | The plant state is a three-way enum (unplanted, planted, replanted); the plant data keeps a plant plane in root space, unplant/replant radii and the foot lock offsets. |
| `resources/WickedEngine/WickedEngine/wiScene.cpp:3393-3420` | The character casts one downward ray per foot with a layer filter (navigation mesh or collider) and offsets the root toward the lower foot. |
| `resources/UnrealEngine/Engine/Plugins/Animation/AnimationWarping/Source/Runtime/Private/BoneControllers/AnimNode_FootPlacement.cpp:280-390` | The pelvis offset range is computed from leg extension and bounded by pelvis settings; min/max extension separate desired and maximum plant locations. |
| `resources/UnrealEngine/Engine/Plugins/Animation/AnimationWarping/Source/Runtime/Private/BoneControllers/AnimNode_FootPlacement.cpp:1235-1252` | The runtime gathers both legs and the pelvis, solves one pelvis transform, then applies the leg IK in a fixed pass. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/IKChainsOp.cpp:40-62` | IK retarget caches the initial source chain length, inverse source length, and initial target chain length before generating goals. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/IKChainsOp.cpp:81-153` | Goal rotation is source end delta times target initial end rotation; goal position uses normalized source extension times target initial length plus a static offset. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/CopyBasePoseOp.cpp:57-75,140-170` | The base-pose copy is optional per start bone, warns on a missing source/target root, and copies the pose in local space before converting back to global. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/RetargetOps/ScaleSourceOp.cpp:9-23` | Source scaling scales every global translation around a pivot by one factor; it is disabled when the factor is 1. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/IKRetargetProcessor.cpp:31-91` | The resolved retarget pose starts from the reference local pose, converts to global, strips scale, applies pelvis/root deltas, then optionally scales the global pose. |
| `resources/UnrealEngine/Engine/Plugins/Animation/IKRig/Source/IKRig/Private/Retargeter/IKRetargetChainMapping.cpp:12-64` | Chain mapping removes null/unavailable targets, adds missing target chains as unmapped, clears missing source chains, and orders the map deterministically. |
| `resources/godot/scene/3d/skeleton_3d.cpp:597-630` | `get_bone_global_pose` composes a bone pose down the parent chain from the local pose; rest and pose are separate accessors (lines 611, 828, 995). |
| `resources/godot/scene/resources/skeleton_profile.cpp:36-78` | A skeleton profile stores named bones with parent/tail/group metadata, which is the normalization contract used before name matching. |
| `resources/godot/editor/import/3d/post_import_plugin_skeleton_renamer.cpp:48-62` | The import renamer maps bone names through an explicit rename table before retargeting. |
| `resources/godot/editor/import/3d/post_import_plugin_skeleton_rest_fixer.cpp:41-58` | The rest fixer exposes retarget rest normalization/scale options and warns that skeleton profiles retarget by name matching. |
| `docs/design/clean-room-policy.md:15-24` | Never copy; prefer public sources; use the two-room split for UE-informed work; record provenance; no UE names in code or docs. |
| `docs/design/naming.md:3-19` | UE marks are benchmarks only; UE source paths may appear in references but not in feature names, flags, or modules. |

No UE source code, serialized layout, or comment was copied. The implementation
was written from the cited behavioral facts and the public/Godot references. The
UE-informed items were reduced to contracts above before implementation; no
two-room artifact was needed beyond this table.
