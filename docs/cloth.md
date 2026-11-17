---
title: "Cloth (C1)"
---
# Cloth (C1)

Status: working v1. `engine/cloth` is a CPU XPBD cloth solver used by the PBR sample
for a 5,000-vertex character cape. It is graphics-independent and exports deformed
model-space vertices; the renderer uploads them through the existing skinned draw
path with an identity palette.

The cloth behavior spec calls this C1 and gates it on "5k-vertex cape at 60 fps".
The room-A behavior spec is `docs/design/cloth-c1-behavior-spec.md`; it was written
before the implementation and contains only behavior and `path:line` citations.
No source code, headers, comments, serialized layouts, or identifiers were copied.

## Model

Particles are model-space points `x_i` with unit inverse mass. A vertex is either
free or pinned. Pinned vertices are kinematic: they are copied from the animated
goal every substep and never receive constraint corrections.

The solver is XPBD (extended position-based dynamics):

```
v_i += a_i * dt                 (gravity, wind, air drag)
v_i *= 1 / (1 + damping * dt)
x_i^prev = x_i
x_i += v_i * dt
repeat iterations:
    solve edge distance constraints
    solve shear distance constraints
    solve bend distance constraints
    resolve colliders
clamp long-range attachment
blend toward the animated goal
clamp maximum stretch (4 fixed-point passes)
resolve colliders again
v_i = (x_i - x_i^prev) / dt
```

Each frame is split into a fixed `substeps` count (shipping default 3), and each
substep runs a fixed `iterations` count (shipping default 5). Neither depends on
wall-clock time or on render frame rate. The public parameters still support the
behavior spec's 4/8 work budget; 3/5 is the measured 60 fps configuration on the
reference machine (see BUDGETS and DEVIATIONS).

## Constraints

Distance (edge, shear, and bend) correction for particles `a`, `b`:

```
C  = |x_b - x_a| - rest_length
w  = w_a + w_b + compliance / dt^2
dl = (-C - (compliance / dt^2) * lambda) / w
lambda += dl
x_a -= (w_a / w) * dl * n
x_b += (w_b / w) * dl * n
```

The compliance term makes stiffness independent of the iteration count. Lambda is
reset at the start of every substep. Edge compliance defaults to 0 (inextensible),
shear to `1e-5`, and bending to `8e-4`. Edge constraints use a rigid fast path that
skips the compliance/lambda bookkeeping.

**Edges** are the unique mesh edges. **Shear** is the longer diagonal of each
triangle pair that shares an edge; the side-sharing pairs of a regular grid are
skipped because adding their opposite pair would nearly triple the shear count
without adding stiffness. **Bend** is a cross-edge distance spring between vertices
two straight edges apart (for example two rows or two columns down the cape). It is
the stable distance form of a bend constraint. A dihedral-angle gradient is not
used because its derivative is singular at the flat rest pose (the unsigned angle
is exactly pi), which made the first implementation inject energy.

Edge/shear/bend records are generated in a deterministic order (edges sorted by
canonical `(min,max)` key, then group order); no hash map is used in the solve path.
On the 100 x 50 cape the counts are 14,701 edge, 4,851 shear, and 14,404 bend
constraints.

Long-range attachment (LRA) is a hard distance clamp from each free vertex to its
nearest pinned vertex. The anchor is found by a breadth-first walk over the edge
graph from all pins in index order, so it is deterministic and cheap. The maximum
distance is the rest distance to the anchor times `tether_scale` (default 1.04).
This is what keeps a low-iteration cape from stretching like rubber.

## Animation integration

`ClothDesc` carries an optional 4-joint skin binding and a per-vertex animation
weight. `Cloth::set_goal(palette)` evaluates:

```
goal_i = sum_k weight_ik * palette[joint_ik] * rest_i
```

`pinned` vertices are snapped to their goal. Free vertices with animation weight
`w` are blended toward the goal by `min(1, w * stiffness * dt * iterations)` once
per substep after the iterative solve. Scaling by the iteration count keeps the
total pull per substep the same as the one-pass-per-iteration form while costing a
fraction of it. The cape uses this for its top `blend_rows` rows (default 7) so the
garment hands over smoothly from the skeleton to physics instead of starting with a
visible seam. The goal is also used by the teleport guard.

## Collision

Applied after each iteration and once more after the stretch clamp:

| Shape | Test |
|---|---|
| Sphere | `|p - c| >= radius + thickness` |
| Capsule | `|p - closest_point(a, b)| >= radius + thickness` |
| Plane | `dot(normal, p) - offset >= thickness` |

A particle radius (`thickness`, default 0.015 m) extends the surface. Contacts
remove inward normal velocity and damp tangential velocity by `friction`
(default 0.35). Colliders are static in v1; moving collider velocity is not
accounted for, which is called out under limitations.

## Wind, gravity, damping

Gravity is an acceleration vector (default `(0,-9.81,0)`).

Wind is a linear aerodynamic drag on the air-relative velocity, scaled by the
projected area factor `|dot(vertex_normal, wind_direction)|`:

```
a_wind = (wind - v) * (wind_drag * |dot(n, wind_dir)| + air_drag)
```

`wind_drag` defaults to 1.1 1/s; `air_drag` to 0.04 1/s. Acceleration is clamped
to `max_acceleration` (250 m/s^2) and speed to `max_speed` (45 m/s). Normals are
recomputed from the current positions at the start of every substep. Unlike a
point-force wind model, a particle whose surface faces away from the wind
receives little force, so the cape can flutter and turn edge-on. Wind exactly
parallel to a flat cape is therefore nearly silent; the demo and tests use a
perpendicular component.

Global damping is a first-order decay `1 / (1 + damping * dt)` (default 0.15
1/s; the sample uses 0.18 1/s). Damping applies to free particles only.

## Determinism and stability

- Fixed substep and iteration counts; single-threaded sequential solve.
- Constraint order is explicit and independent of container iteration order.
- Fixed `dt` only (the caller should pass 1/60; `step` clamps to 1/30).
- Lamda arrays are reset per substep; no global solver state leaks across frames.
- Positions/velocities are validated after every step. NaN, Inf, or a stretch
  ratio above `max(8, max_stretch*4)` resets the state to the animated goal and
  zeroes velocities. The threshold is deliberately above the normal 1.10 target:
  a cape that starts inside a collider can transiently stretch while the push-out
  propagates, and resetting every frame would prevent it from ever converging.
- The stretch clamp runs four fixed-point passes; one pass can re-stretch an
  earlier constraint when a later correction moves a shared vertex.
- A goal jump above `teleport_threshold` (0.6 m) or an explicit teleport resets
  positions to the new goal instead of feeding the jump through constraints.
- `state_hash()` hashes all position and velocity bits for replay tests.
- Sleep: after `sleep_frames` (30) consecutive frames below `sleep_speed`
  (0.02 m/s) the solver zeros velocities and skips work. A goal change, any
  parameter change, collider change, or `wake()` resumes it. `set_params()`
  refreshes cached compliances and tether lengths, so live material edits are not
  silently ignored.

## Renderer export

`positions()`, `normals()`, and `indices()` are plain CPU arrays. The PBR sample
creates a `renderer::Mesh` with `create_dynamic()` (host-visible vertex buffer)
and calls `update_vertices()` every frame. The draw item uses the existing
skinned pipeline and the material's identity palette: every cape vertex has
joint 0 / weight 1, so the vertex shader passes the already-deformed
model-space position through. Shadows, forward, and deferred passes therefore
see the same deformed geometry without a second cloth path.

`--cloth-debug` additionally builds a dynamic emissive mesh with sampled
constraints and pin crosses. This is a debug overlay, not a production path.

## Budgets

| Item | Value |
|---|---|
| Cape grid | 100 x 50 = 5,000 vertices, 9,702 triangles |
| Edge constraints | 14,701 |
| Shear constraints | 4,851 |
| Bend constraints | 14,404 (cross-edge distance springs) |
| Substeps / iterations (shipping) | 3 / 5 |
| Stretch clamp passes | 4 |
| Perf target | <= 16.6 ms CPU per frame |
| Solver memory | rest/positions/previous/velocity/goal/normals plus ~34k constraints, < 2 MB |

Measured on the reference Windows x64 / Intel UHD machine, `windows-x64-release`,
1280x720, 600 deterministic frames, Vulkan validation on:

| Run | ms/frame | max stretch | max speed | resets |
|---|---|---|---|---|
| `--cloth`, no wind | 11.002 | 1.0744 | 0.588 m/s | 0 |
| `--cloth --cloth-wind 0,0,-20` | 13.241 | 1.2564 | 9.142 m/s | 0 |

A standalone release probe that drives the same 5k cape with a plane and a torso
capsule, 20 m/s perpendicular wind, measured 12.9-14.9 ms/frame across runs. The
Debug unit test measures 58-87 ms/frame; its threshold is 500 ms so the Debug gate
only catches catastrophic regressions, while the Release build enforces 16.6 ms.
The behavior spec's 4/8 configuration is still supported and runs in about
20-27 ms/frame; it is not the shipping default because it misses 60 fps.

## Test coverage

`tests/unit/cloth/test_cloth.cpp` (the full suite size is recorded in the README):

| Test | What it checks |
|---|---|
| `cloth_single_triangle_stretch` | edge lengths return to rest under gravity |
| `cloth_pinned_vertices_follow_goal` | pinned vertices are immobile in goal space |
| `cloth_gravity_equilibrium_and_sleep` | settling, sleep, wake on perpendicular wind |
| `cloth_collision_non_penetration` | plane, sphere, capsule surfaces |
| `cloth_determinism_across_runs` | bit-identical positions across two runs |
| `cloth_teleport_resets_without_exploding` | 5 m goal jump resets safely |
| `cloth_wind_energy_and_stretch_bound` | 600 frames at 20 m/s perpendicular wind |
| `cloth_parameter_change_wakes_and_zero_dt_is_inert` | live param refresh, zero/negative/NaN dt, bad palette |
| `cloth_short_pin_mask_and_degenerate_triangle` | short pin masks, degenerate triangles, over-budget build |
| `cloth_skinned_goal_follows_bones` | upper/lower joint weights in the animated goal |
| `cloth_5k_cape_perf_budget` | 5k cape, 600 frames, ms/frame, finite state, collision stretch ceiling |
| `cloth_cape_and_invalid_input` | cape layout, counts, invalid meshes, capsule helper |

## Flags

| Flag | Effect |
|---|---|
| `--cloth` | builds and draws the 5k cape, and starts the demo camera behind the character |
| `--cloth-wind X,Y,Z` | wind velocity in m/s (implies `--cloth`) |
| `--cloth-debug` | enables the cape plus the constraint/pin debug overlay and logs counts |

The sample logs a summary at exit:

```
cloth: 600 simulated frames, X.XXX ms/frame, max stretch S, max speed V m/s, resets N
```

### Reproduction

```sh
# before wind
./build/windows-x64-release/bin/whale_pbr --headless --deterministic --validation \
  --frames 600 --width 1280 --height 720 --cloth \
  --dump-frame docs/screenshots/cloth-before-wind.png

# after a 20 m/s gust, perpendicular to the cape
./build/windows-x64-release/bin/whale_pbr --headless --deterministic --validation \
  --frames 600 --width 1280 --height 720 --cloth --cloth-wind 0,0,-20 \
  --dump-frame docs/screenshots/cloth-after-wind.png
```

The screenshots are direct `--dump-frame` output after the capture-orientation fix
on `main` (commit `5fd9033`): the historical extra row flip was removed, and the
windowed frame matches the PNG. No post-processing was applied to these images.

## Limitations / fallback

- Colliders are static proxies. The sample rebuilds a torso capsule from the
  animated hips/head bones each frame, but collider velocity is not used for
  friction or restitution. Fast-moving props do not push the cloth.
- No self-collision, no cloth-cloth collision, no tearing, no pressure, no
  aerodynamic lift. The cape can pass through itself in extreme folds.
- Uniform particle mass; no density/area-based mass, no strain limiting beyond
  the max-stretch clamp.
- Bending is a cross-edge distance spring, not a full finite-element plate model.
  It is stable and cheap but less stiff than an authored bend element.
- No network serialization or ECS component. The sample owns the `Cloth`
  instance directly; the module exposes a renderer-neutral API for a later
  `ClothComponent`/`ClothSystem`.
- The renderer's dynamic vertex buffer is host-visible and updated synchronously;
  a production path would use a ring of device-local buffers.
- Fallback: `--cloth` is opt-in. Without it the character renders exactly as
  before, and a failed build logs a warning and leaves the cape undrawn.

## Deviations from The feature brief / behavior spec

- XPBD was chosen over Jolt soft bodies. Jolt's current public soft-body surface
  has no cloth-specific pin mask / animation-drive blend and would require a
  parallel skinning path; the XPBD solver keeps the character integration and
  the 5k budget in one deterministic CPU module.
- The behavior spec's budget is 4 substeps / 8 iterations. Shipping defaults are
  3 / 5 because 4/8 measured above 16.6 ms/frame on the reference machine. Both
  counts remain public parameters and 4/8 still passes the stability tests.
- Bending is a cross-edge distance spring instead of a four-particle dihedral
  angle constraint. The dihedral derivative is singular at the flat rest angle
  and made the solver inject energy; the distance form is the stable, cheaper
  equivalent used here.
- The cape is drawn through the skinned pipeline with an identity palette rather
  than a new per-vertex skinning palette. The deformation is baked into the
  dynamic vertex stream; this reuses the existing shadow/forward/deferred code.
- No `samples/cloth` executable. The PBR sample is the demo host and the unit
  suite is graphics-free, matching how other lanes avoid a second window.
- The full Release `whale_tests` target is currently blocked by an unrelated
  pre-existing bindgen expected-layout static assert (`sizeof(DemoCharacter)`
  is 120 under the release layout, expected 128). Release evidence for This feature
  was taken from the release-built sample and a standalone release harness that
  links `whale_cloth` directly. Debug `whale_tests` is green.

## Sources read

| Path | Fact used |
|---|---|
| `docs/design/clean-room-policy.md:18-27` | Two-room split, no copied code, provenance table. |
| `docs/physics.md:98-112` | Fixed-step loop and the graphics-free module direction. |
| `resources/UnrealEngine/Engine/Plugins/ChaosCloth/Source/ChaosCloth/Public/ChaosCloth/ChaosClothConfig.h:126-183` | Edge, bending, and area stiffness are separate material controls. |
| `.../ChaosClothConfig.h:189-219` | Long-range attachment to the closest fixed point; geodesic option; tether scale. |
| `.../ChaosClothConfig.h:225-298` | Collision thickness, friction, global/local damping. |
| `.../ChaosClothConfig.h:300-358` | Aerodynamic drag/lift rather than point-based wind. |
| `.../ChaosClothConfig.h:382-400` | Animation-drive stiffness/damping toward the animated goal. |
| `.../ChaosClothConfig.h:568-587` | Iteration count and subdivision count are independent settings. |
| `resources/UnrealEngine/Engine/Plugins/ChaosCloth/Source/ChaosCloth/Private/ChaosCloth/ChaosClothingSimulationSolver.cpp:2259-2313` | Fixed substeps divide dt; iteration count is time-normalized at 60 Hz. |
| `.../ChaosClothingSimulationSolver.cpp:2341-2371` | Extreme deformation resets to the animated start pose. |
| `resources/JoltPhysics/Jolt/Physics/SoftBody/SoftBodySharedSettings.h:20-58` | Edge/shear/bend constraint families and per-vertex compliance generation. |
| `.../SoftBodySharedSettings.h:156-205` | Edge rest length; dihedral bend over a shared edge. |
| `.../SoftBodySharedSettings.h:252-303` | Skinned vertices clamp to the animated position; long-range attachment. |
| `resources/JoltPhysics/Jolt/Physics/SoftBody/SoftBodyMotionProperties.cpp:325-350` | Gravity/damping integration and previous-position storage. |
| `.../SoftBodyMotionProperties.cpp:573-600` | XPBD edge correction with compliance/dt^2. |
| `.../SoftBodyMotionProperties.cpp:679-697` | Hard LRA distance clamp. |
| `.../SoftBodyMotionProperties.cpp:700-733` | Velocity from position delta; contact push-out. |
| `resources/UnrealEngine/Engine/Plugins/ChaosClothAsset/Source/ChaosClothAsset/Internal/ChaosClothAsset/SpringConstructionTools.h:24-42` | Canonical (min,max) springs collapse duplicates. |
| `.../SpringConstructionTools.h:99-108` | Radius-based pairing and same-mesh neighbor exclusion. |
| `resources/godot/scene/3d/physics/soft_body_3d.cpp:190-224` | Pinned points are an explicit per-point index list. |
| `.../soft_body_3d.cpp:643-666` | Simulation precision, mass, stiffness, and shrink are separate controls. |

Public algorithm references: XPBD (Muller et al. 2020), Position Based Dynamics
(Muller et al. 2007), Long Range Attachments (Kim et al. 2012), and
"Simulation of Clothing with Folds and Wrinkles" (Bridson et al. 2003).
