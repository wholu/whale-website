---
title: "Animation"
---
# Animation

Skeletal animation is a graphics-independent core module plus a thin ECS/runtime
bridge and a GPU skinning path. This document records the spaces, ownership, and
fixed pipeline order. The implementation spec is
`resources/.analysis/specs/M10-animation.md`.

## Modules

| Module | Owns | Must not know about |
|---|---|---|
| `whale::anim` (`engine/animation`) | skeleton, bone hierarchy, pose, clips/tracks, sampling, blending, additive/layer/slot math, 1D/2D blend spaces, sync groups, composition graph, player/cross-fade, state machine, sections/notifies, montage asset, two-bone/foot/chain IK, bounded foot placement, normalized rest-pose retargeting | asset, physics, RHI, scene |
| `whale::asset` | glTF skins, inverse bind matrices, JOINTS_0/WEIGHTS_0, clips, node bindings | GPU objects, scene |
| `whale::scene` | `SkeletonComponent`, `AnimationPlayerComponent`, `AnimationSystem` (fixed-step update, root-motion delivery) | renderer/RHI |
| `whale::renderer` | `MeshVertex` skinning attributes, `SkinPalette` (8 KiB UBO), skinned PBR/shadow pipeline variants | skeleton policy |
| Samples | decode assets, upload palettes, drive the player/state machine | — |

Dependency direction: `core -> animation`, `asset -> animation`, `scene -> animation`, `renderer -> rhi`.

## Spaces and invariants

- A **local pose** is one `Transform` per skeleton bone with parents stored before
  children (`parent < index`). Sampling and blending only write local TRS.
- A **model-space global** is `global[i] = global[parent] * local[i]`; the root has
  no parent. Globals are scratch for IK and palette composition.
- A **skinning matrix** is `palette[i] = global[i] * inverse_bind[i]`. Vertices are
  authored in model space, so the shader computes `model * palette[j] * position`
  exactly once.
- `inverse_bind * bind_global ≈ I` for every bone. The importer prefers glTF
  inverse bind matrices and derives `bind_local` from them.
- Rotations are normalized; scale is finite and non-zero; there is exactly one
  root (the importer inserts a synthetic root for disjoint joint sets).
- Hard limits: **128 bones**, **4 influences per vertex**, one palette UBO per
  material. `active_bones` is reserved for LOD; M10 always uses the full set.

## glTF import

- `JOINTS_0`/`WEIGHTS_0` are read per primitive. Joint indices address
  `skin.joints` and are remapped once to skeleton bones. Negative/zero weights
  are dropped, the largest four are kept, and the remainder is renormalized.
- Non-joint ancestors are inserted so the hierarchy is connected. Joints without
  an inverse bind matrix fall back to their node world rest transform.
- A skinned primitive ignores the mesh node transform at runtime; the importer
  bakes that transform into the vertices once and sets `Model::transform` to
  identity. Static models keep the M4 single-node behavior.
- Channels become `Clip { name, duration, loop, root_bone, tracks, events }`.
  STEP, LINEAR, and CUBICSPLINE are supported; cubic keys store the glTF
  `[in, value, out]` triplets in-place. Rotations use shortest-arc slerp and are
  never blended across the loop seam.
- Clip names containing `idle`, `walk`, `run`, `loop`, or `cycle` default to
  looping; the sample generator uses `idle_loop` and `walk_loop`.

`assets/character.gltf` + `character.bin` are self-authored by
`scripts/generate_character_gltf.py`: 15 rigidly weighted bones, two looping
clips, and a single material. No external asset is copied.

## Runtime

`AnimationSystem` runs at the start of every fixed step, before `sync_in`:

```
animation.update(scene, fixed_dt)   // pose, state machine, root motion
sync_in -> characters -> physics.update -> sync_out
```

It iterates entities in ascending order. `Player` keeps two clocks so a
cross-fade samples the outgoing and incoming clips independently; the fade
weight is `clamp(elapsed / duration, 0, 1)` with zero duration meaning instant.
Speed and time scale affect clip clocks; the fade itself uses unscaled time.

The state machine table is immutable. Transitions are evaluated only from the
current state, sorted by priority descending then declaration order, and at most
one fires per step. Conditions are ANDed; triggers are consumed by the firing
transition. Parameters are a float/bool/trigger snapshot.

`BlendSpace1D` sorts samples by position, clamps outside the range, and returns
the two neighbours with a linear weight. `blend_pose` and `blend_pose_masked`
lerp translation/scale and slerp rotation per bone; masks treat missing entries
as 1. Root weight is zero for upper-body layers by convention.

### 2D blend spaces

`BlendSpace2D` places clips on an opaque `(x, y)` plane (normally forward and
lateral speed). Evaluation returns at most three weighted samples that sum to
one:

- inside a triangle, barycentric weights (zero weights dropped);
- outside the hull, the closest point on the hull, so an out-of-range input
  folds to an edge or vertex instead of extrapolating;
- degenerate/collinear authoring, the two samples that bound the projection on
  the dominant axis (or the single nearest sample).

Explicit triangles may be authored with `add_triangle`; otherwise the first
evaluation builds a Bowyer-Watson Delaunay triangulation over unique sample
positions. Points are inserted in declaration order, duplicate positions keep
the first sample, triangles are sorted by their sorted vertex indices, and
degenerate triangles are discarded. Two identical spaces therefore produce the
same triangle list and the same weights. `sample()` evaluates all weighted clips
at a shared normalized phase and blends local TRS; the graph `Blend2D` node uses
the same evaluator and can be driven by a sync group.

### Sync groups

A clip may carry named `SyncMarker`s (`time`, name hash). `sync_clip_time` maps a
leader clip-local time onto a follower by matching the surrounding named marker
segment, preserving the fractional position even when durations differ. If the
names do not match (or either clip has fewer than two markers) it falls back to
normalized phase. `SyncGroup` keeps members in declaration order, defaults the
leader to the first member, and fills one clip-local time per member.

`AnimationGraph` source nodes may join a sync group with `set_sync_group`; the
first source node carrying the group is the leader. Followers sample at the
leader's phase (normalized or marker-based), and only the leader emits notifies,
matching the UE default (`bTriggerOnFollower` off).

### Layers, additive, and slots

`set_subtree_mask` fills a per-bone mask from a bone and its descendants, which
keeps upper-body layers independent of skeleton depth. `make_additive` builds a
local delta relative to a base pose or the bind pose (translation subtracts,
rotation multiplies by the inverse, scale divides); `apply_additive` scales the
delta and post-multiplies it onto a base. An identity delta is an exact
passthrough, and alpha zero copies the base.

`MontageSlot` is the slot-lite path: one clip with its own clock, play rate,
unscaled fade-in/out, and optional loop. `Player::play_montage` layers the slot
over the cross-faded base with `blend_pose_masked`; `set_upper_body_montage_mask`
zeros the root and enables the selected spine subtree. `Player::take_events`
returns the events crossed since the previous update, collected only after the
final layered pose is composed.

`MontageAsset` adds named sections over one clip. Sections are sorted by start
time; each section's end is the next section's start (or the clip duration). A
section's `next_section` hash either jumps to that section, loops when it names
itself, or stops when zero; `MontageAsset::loop` wraps from the final section
back to the first. `MontageSlot::play_asset` starts at a section,
`jump_to_section` moves immediately and skips the events it jumped over, and
`take_section_changes` reports the entered sections in transition order. An
update that ends exactly on a boundary still reports the outgoing section; the
next update enters the next one. Event windows are recorded per advanced
segment, so a loop-back dispatches the tail of the old section and the head of
the new one exactly once.

### Notifies and notify states

Instant notifies are `AnimEvent{time, name_hash}` and fire in
`(previous_time, current_time]`, split at a loop wrap. A notify state sets a
positive `duration`; `Events.h` emits `NotifyStateBegin` at the start,
`NotifyStateTick` once per update whose window overlaps the open state, and
`NotifyStateEnd` at the clamped end. States never wrap across the loop seam.
Merged event lists are sorted by `(time, kind, declaration index)` so
Begin/Tick/End order is stable even when timestamps collide.

### Composition graph

`AnimationGraph` evaluates a small immutable DAG in node-index order, so every
input refers to an earlier node and results do not depend on allocation or hash
order. `GraphNodeType` covers `Clip`, `Sequence` (clips concatenated in time),
`Blend1D`, `Blend2D` (Delaunay-weighted locomotion plane), `Layered` (base +
masked layer), and `Additive` (base + additive input converted to a
bind-relative delta). Nodes have fixed clocks driven by a monotonic graph time;
sync-group leaders own notifies and followers stay silent. Source nodes queue
events after the final pose and the queue is sorted by time, kind, then node
declaration order. The graph owns only skeleton/pose/clip data and never
includes asset, scene, or renderer headers.

### Root motion

`Player` samples the root bone at the previous and current clip times, splitting
at a loop wrap. `AnimationSystem` delivers the delta rather than overwriting a
simulated transform:

- `CharacterComponent`: delta becomes `desired_velocity` before `sync_in`; Jolt
  remains the only writer of the character transform.
- Pure animated root with `TransformComponent`: the delta is applied to the local
  transform and marked dirty.
- `root_pinned` uses the bind-pose root when composing the palette, which keeps
  the visual skeleton planted while root motion is consumed by gameplay.

## GPU skinning

`MeshVertex` is 80 bytes: position/normal/uv/tangent (48) + joints/weights (32).
Joints are `Float4` because the RHI exposes only Float32 vertex formats.

- Set 1 binding 5 is a host-visible **8 KiB** palette UBO (128 `mat4`). Static
  materials contain an identity palette so they share the set layout.
- `ShaderPermutationSkinned` is bit 3. `ShaderLibrary` keeps two vertex modules
  (`pbr.vert.spv`, `pbr_skinned.vert.spv`) while fragment permutations mask the
  bit and remain 8 variants.
- `pbr.vert` applies `S = Σ w_i * palette[j_i]` to position, normal, and tangent,
  then `model`, `normal_matrix`, and the previous-model velocity path.
- `shadow_depth.vert` has a matching skinned module and
  `ShadowPipelineCache::get(alpha_mask, two_sided, skinned)`; without it the
  shadow would stay in bind pose.
- Static and skinned pipelines use different vertex attribute lists so driver
  validation does not report unused locations 4/5 on static draws.
- Culling uses the bind-pose AABB expanded by 0.5 m for the sample character.
  Per-bone bounds and a palette texture are later work.

## IK

`solve_two_bone` is an analytical model-space solve. It requires
`mid.parent == root` and `end.parent == mid`, clamps reach to
`[|L1-L2|+eps, L1+L2-eps]`, keeps the knee on the pole side, and slerps local
root/mid rotations by `alpha`. It never moves the root. `twist` rotates the end
bone about the root-to-target direction without moving the end origin;
`allow_stretch` scales both segments as one ratio.

`solve_two_bone_pose` and `solve_foot_ik_pose` are copy-on-write wrappers: they
return a new pose and never mutate the input. `solve_foot_ik` solves toward the
animated foot plus an offset, uses `knee + (knee - hip)` as the pole, then tilts
the foot up axis toward the ground normal by `normal_alpha` while preserving the
animated angle relative to the calf.

`FootPlacement` adds deterministic ground-driven foot placement: bounded
vertical step, bounded 3D offset, one pelvis drop/rise pre-pass, no-hit fallback
to the animated foot, and left-then-right solving. `FootGroundQuery` turns the
placement into a traced one: the caller supplies the ray query and the layer
filter, the module applies the slope limit, and `FootPlantTracker` adds the
temporal plant/lock state machine (plant, lock, replant, release) plus an
optional bounded pelvis tilt. `FullBodyIk`, FABRIK, and CCD
cover the humanoid pass and longer chains. The solver math, retarget mapping,
evidence, and source citations are in `docs/animation-ik-retarget.md`.

## Player controls and demo

`whale_pbr` now contains the animated character at the front right:

- **M** toggles idle ↔ walk (0.25 s cross-fade).
- **P** pauses/resumes the animation.
- **[** and **]** change playback speed (0.1×–4×).
- Animation advances on a fixed 1/60 s accumulator, not the frame delta.
- `--anim-foot` places the feet on synthetic ground samples; `--anim-foot-trace`
  traces an analytic ground field instead and logs the plant phase per foot.

## Limits and next steps (M10.1/M21)

- One skeleton/clip library per `AnimationSystem`; multiple libraries need the
  asset registry and skeleton handles.
- Additive blending is local-space only. Mesh-space additive, depth-order layer
  stacks, compression, motion matching, morph targets, cloth, and ragdoll remain
  out of scope.
- Montage support is slot-lite: one clip per entity slot with named sections and
  next-section links. Montage segment blend settings, time-stretch curves,
  branching-point markers, deferred slot tracks, and per-bone weight profiles are
  later work. Notifies are data only; gameplay dispatch is the caller's job.
- 2D blend spaces auto-triangulate deterministically, but per-sample play-rate
  scale, input smoothing/spring-damper filtering, and editor-authored triangles
  in the graph are not wired yet.
- The graph is C++-authored, immutable after construction, and has no editor or
  expression parser. Node inputs must reference earlier nodes.
- IK has no joint-angle limits. Foot placement can trace the ground through the
  `FootGroundQuery` seam, but the animation module owns no collision world and
  the built-in field only knows spheres, boxes and planes; the plant lock is a
  point lock without a phase curve. Retarget
  normalization maps bones, not curves or morph targets.
- No per-bone LOD bounds; `active_bones` is reserved.
- No non-uniform bone scale in normal/tangent skinning; bake it out.
