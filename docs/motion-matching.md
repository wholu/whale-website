---
title: "Motion matching"
---
# Motion matching

Motion matching (MM0/MM1) is a selector, not a pose pipeline. A baked database
answers "which clip and time best continues the pose this character is in right
now"; the M10 `Player` still owns clocks, fades, root motion, and evaluation.
This keeps one fade owner and one place where root motion is consumed.

The implementation is `whale::anim` only (`engine/animation`): `MotionDatabase`,
`MotionQuery`, and `MotionMatcher`. It never includes asset, scene, renderer,
physics, or RHI headers. The spec is
`resources/.analysis/specs/M29-motion-matching.md`; M32 covers MM0 and MM1, not
the control-rig-lite half (MM2).

## Schema

A schema is a flat ordered list of feature groups:

```text
MotionFeatureSpec { kind, component_count, bone, sample_offset, user_weight, dimension }
MotionSchema      { sample_rate, features, feature_weight[], dimension_count, sum_weights, source_hash }
```

`MotionSchema::finalize()` assigns dimensions in declaration order. Every frame
is a contiguous `dimension_count` float vector. The default locomotion schema is:

| Group | Samples | Dimensions | User weight |
|---|---|---|---|
| Trajectory | future 0.0, 0.25, 0.5, 1.0 s | XY position + XY facing, 4 x 4 | 1.0 |
| Pose | pelvis, head, both hands, both feet | character-space XYZ, 6 x 3 | 0.7 |
| Foot | both feet | XYZ + XY velocity, 2 x 5 | 1.2 |
| Velocity | root | character-space XY | 1.0 |

The source table's own rows sum to **46**, not the 42 stated in its prose
(16 + 18 + 10 + 2). This implementation keeps the layout dynamic and uses 46
default dimensions; `docs` records the discrepancy instead of silently dropping
two channels. Missing named bones are kept as zero-weight groups so switching to
a skeleton without, say, hands does not renumber every later dimension.

Sampling is 30 Hz. A looping clip of duration `D` gets `round(D * 30)` frames at
`t = i / 30`; a non-looping clip gets one extra endpoint frame. Assets and
frames are sorted by `(clip name hash, clip name, source index)` so the bake is
reproducible. Each asset stores a contiguous `first_pose/pose_count` range, a
loop flag, and its mean horizontal root speed.

### Character space and features

All comparisons remove root translation and yaw: `q = R_yaw^-1 * (p - root)`.
The ground plane is XZ because the engine is Y-up; "XY" in the source maps to XZ
here. Facing is a unit XZ vector.

- **Trajectory** is sampled from the clip's actual future root transform at
  `t + offset` (clamped for non-looping clips, wrapped for looping ones). The
  runtime query extrapolates the controller intent instead: position is
  `root + clamp(desired_velocity) * offset` and facing uses
  `clamp(yaw_rate, +/-max_turn_rate) * offset`.
- **Pose** is a model-space bone position from `compose_global`, transformed
  into character space.
- **Foot** is the same position plus a world-space XY finite difference,
  transformed into character space.
- **Velocity** is the root's finite-difference or controller velocity in
  character space.

The query pose is the **pre-IK** continuing pose. IK corrections are never fed
back into search; doing so oscillates.

### Normalization

The bake computes per-dimension population variance `sigma^2`, then

```text
w_i = user_i^2 / (sigma_i^2 + 1e-6)      (sigma_i^2 >= 1e-8)
w_i = 0                                   (effectively constant dimension)
x'_i = x_i * sqrt(w_i)
```

`sum_weights` is `sum(w_i)` and the stored frame is already weighted, so the cost
is one squared difference divided by `sum_weights`. Thresholds therefore survive
weight edits. Zero-variance dimensions contribute nothing; `sum_weights` is
clamped to 1 for the degenerate all-constant database.

## Database and `.kmm` v1

`bake_motion_database(skeleton, clips, schema, options)` does the 30 Hz pass,
finite-difference velocities, variance accumulation, normalization, frame dedup,
and (optionally) the KD-tree. Identical normalized frames share one
`value_offset`.

The binary is deterministic and follows the cooked-mesh pattern:

```text
header: magic "KMM1", major/minor, header size, flags,
        skeleton hash, schema hash, baker hash,
        sample rate, dimension count, feature/weight/value/pose/asset/kd counts,
        section offsets, file size, 64-bit payload hash
sections: features, weights, values, poses, assets, kd nodes, kd indices
```

All sections are 16-byte aligned, padding is zero, and the FNV-1a 128 payload
hash covers the header (with the hash field zeroed) plus every section. Parse
rejects bad magic, newer major/minor, truncated sections, non-contiguous feature
dimensions, non-finite or negative weights, out-of-range poses/assets/KD nodes,
and a hash mismatch. Any skeleton, schema, or baker change invalidates the image;
there is no stale-data fallback.

A baked database and a file loaded from `encode_motion_database()` have the same
`motion_database_hash()`, and two encodes of the same database are byte-identical.

## Cost and filters

```text
cost(q, c)  = (1 / sum_w) * sum_i (q'_i - c'_i)^2
total       = cost + continuing_pose_bias (non-continuing candidates) + pose.cost_addend
```

The bias is added, not multiplied. It is charged only when switching away from
the continuing pose, so the current selection wins exact ties while a pose that
is better by more than the bias still wins. Tie-break is lower pose index.

Filters run before scoring:

- allowed clip list (empty means every clip);
- looping-only;
- block-transition assets;
- speed gate `|asset.speed - query.speed| <= max_speed_error`;
- play-rate window (the rate is `asset.speed / query.speed`, clamped to
  `[0.75, 1.25]`; 1.0 when either speed is zero);
- pose jump: same asset within 0.3 s of the continuing sample;
- reselect history: the same `(asset, sample)` selected within 0.3 s.

The continuing pose always stays a candidate (with no switching bias), even if a
filter would otherwise reject it.

## Search backends

**Brute force** is the reference and the fallback. It walks every pose in index
order with fixed accumulation order. **KD-tree** is an exact median-split tree
over every schema dimension, leaf 16, split on the widest axis. It returns up to
32 nearest feature vectors, then re-ranks those plus the continuing pose with
the full cost and filters. If no candidate survives filtering, it falls back to
brute force. The tree is deterministic because ranges are `stable_sort`ed by
`(axis value, pose index)`. A 46-D tree degrades toward brute force; it is never
claimed to be logarithmic, and a PCA projection is deliberately not the only
path.

## Runtime

`MotionMatcher` stores the database, skeleton, player, selection, history,
previous pose, throttle, and blend time. `update(dt, intent)` runs before
`Player::update` in the same fixed step:

1. Build a query from `Player::pose()` (pre-IK) and the controller intent.
   Foot velocity comes from the previous query pose when available.
2. Advance the throttle. Search every step by default; interval 0 searches only
   when there is no valid continuing selection.
3. On a changed selection, set the play rate and call
   `Player::play_at(clip, sample / 30, 0.2 s)`.
4. If the same pose wins, do not call `play_at`; the player clock keeps running.

`Player::play_at(clip, time, fade)` seeks to a baked sample and cross-fades. If
the same clip is already playing within half a sample of the requested time it
is a no-op, which prevents restart chatter. `Player::play()` is unchanged.

The matcher does not own a clock, root motion, or fades. It does not sample clips
at runtime; only the bake and the player do.

## Budgets

Targets are desktop, scalar, release. They are budget statements, not measured
claims for this commit:

- 10k poses x 46 dims, brute force: under 0.08 ms;
- KD-tree: under 0.02 ms; eight searching characters under 1.0 ms total;
- 10 minutes of clips bake in under 2 s;
- 180 B/pose (46 floats + metadata) is about 1.8 MiB per 10k poses and 7.2 MiB
  for four databases; KD nodes add roughly 0.2 MiB.

Above eight characters, search round-robin; non-searching characters keep their
continuing pose. There is no frame allocation in the query path; the matcher
reuses its `MotionQuery` vectors.

## Limitations

- No graph editor, state-machine `motion_database` field, or `AnimationSystem`
  wiring yet. `MotionMatcher` is a library type; M14b/M29 gate integration adds
  those in scene/sample code. The bake pipeline, editor panel, orbit preview,
  cost overlay, presets, and live reload live in `docs/mm-editor.md`.
- No root-motion opt-in, motion warping, inertialization, mirroring,
  parkour/ragdoll, learned controllers, GPU search, or PCA.
- The KD-tree is exact in the feature space. Filters are applied at re-rank, so a
  filtered-out top-32 can force a brute-force fallback; this is correct but not
  the fastest path. The tree is rebuilt if weights change.
- Foot sliding still appears when the play-rate clamp, missing speeds, or root
  motion off. Add clips, not IK.
- Bake determinism is per binary/platform: no fast-math, fixed accumulation
  order, ordered containers only.
- The default trajectory extrapolates in a straight line from controller
  velocity; curved intent is approximated by the yaw term.

## Path to control-rig-lite (MM2)

MM2 adds `RigAsset` as a flat ordered op list, not a graph: chains validated at
bake, then ops evaluated in order against one `Pose` and scratch matrices. The
existing `solve_two_bone` and `solve_foot_ik` math are the first two ops; add
stretch/pole/axes, foot ground queries, look-at clamping, and parent/aim/
transform constraints. Ordering is `MM -> constraints -> two-bone -> foot ->
look-at -> root pin`, with foot rays using the previous fixed-step pose. Names
resolve to indices at bake; a missing bone fails the bake, never the frame.

## M14b integration notes

The scene/state-machine layer should:

1. Add `u16 motion_database = kInvalidDatabase` to `State` and a database
   registry next to the clip library.
2. On state entry, reset the matcher (selection, history, previous pose) and
   keep the state transition's fade as the only fade.
3. Run `MotionMatcher::update(fixed_dt, intent)` before `Player::update` when the
   state has a valid database; otherwise sample the ordinary `clip`.
4. Keep one root-motion owner. MM clips are in place by default; if
   `root_motion` is enabled, split the clip delta at the loop wrap once.
5. Expose `selection()`, `query()`, `play_rate()`, and `search_count()` to the
   debug overlay; do not expose mutable matcher internals to samples.
