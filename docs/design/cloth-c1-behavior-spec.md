---
title: "C1 Cloth - Behavior Spec (Room A)"
---
# C1 Cloth - Behavior Spec (Room A)

Status: room-A artifact, written before `engine/cloth` was implemented. This file records
observable behavior only: inputs, outputs, invariants, budgets, and edge cases. It contains no
implementation code or source-derived names. The implementer used this spec plus the public
papers and permissively licensed references listed at the end.

## Purpose

Give a character a CPU-simulated cape or skirt that follows a skeleton, collides with simple
body proxies, reacts to gravity and wind, and survives teleports without exploding. The renderer
receives deformed model-space vertices each frame.

## Inputs

| Input | Shape | Notes |
|---|---|---|
| Rest mesh | vertices + triangle indices | Model space, metres, +Y up. Triangles are non-degenerate; winding is expected counter-clockwise. |
| Pin mask | one flag per vertex | A pinned vertex follows its animated goal exactly. |
| Skin binding | up to 4 joint indices + weights per vertex | Used to evaluate the animated goal and an optional per-vertex animation blend. |
| Animation weights | one scalar per vertex, 0..1 | 0 = free, 1 = fully driven by the animated goal. |
| Colliders | spheres, capsules, planes | Each carries a radius/thickness; planes treat the positive normal side as free space. |
| Material parameters | edge/shear/bend compliance, damping, wind, gravity, thickness, friction, tether scale, max stretch | All tunables are scalar or vector values. |
| Stepping parameters | frame dt, fixed substeps, solver iterations, sleep thresholds | Substep count and iteration count do not depend on wall-clock time. |
| Goal | one skinning matrix per joint | Recomputed from the animated pose. |

## Outputs

- Deformed model-space positions, one per vertex, finite for every frame.
- Recomputed smooth vertex normals.
- Per-step statistics: vertex/constraint counts, maximum stretch ratio, maximum speed,
  reset count, substeps used, sleeping flag, elapsed step time.
- A deterministic 64-bit fingerprint of positions and velocities for replay checks.

## Simulated behavior

1. Integrate free vertices with gravity, wind, air drag, and global damping.
2. Solve edge length constraints, shear constraints, and bending constraints in a fixed order.
3. Clamp long-range attachment distance to the nearest pinned vertex.
4. Blend vertices toward their animated goal by the per-vertex animation weight.
5. Resolve collisions against spheres, capsules, and planes. A collision pushes the particle
   surface out by the collider radius plus the cloth thickness.
6. Update velocity from the position change, then clamp the maximum stretch ratio.
7. Sleep when the free vertices stay below a small speed for a fixed number of frames.

The solver is position-based with per-constraint compliance scaled by the substep time. Stiffness
therefore does not depend on the iteration count, which is what makes a fixed iteration budget
usable on a 5k-vertex cape.

## Invariants

- **Pinned vertices do not move.** Their position equals the animated goal at the start and end
  of every step, within 1e-6 m.
- **Collision non-penetration.** After a step, no free vertex is inside a collider by more than
  1e-3 m (for static colliders).
- **Finite state.** No position or velocity is NaN or infinite. If a non-finite value appears,
  the state resets to the animated goal and velocities become zero.
- **Stretch bound.** Free edge/shear lengths stay below `rest_length * max_stretch` after the
  clamp, unless both endpoints are pinned or collision makes the target unreachable.
- **Determinism.** Identical inputs, dt, substep count, iteration count, and constraint order
  produce bit-identical state on the same binary.
- **Teleport safety.** A goal displacement above the teleport threshold resets positions to the
  new goal and zeroes velocities instead of injecting that displacement into the solver.
- **Sleep safety.** Any goal change, wind change, parameter change, collider change, or explicit
  wake request resumes simulation.
- **Fixed work.** Per step the solver runs exactly `substeps * iterations` constraint passes.
  Render frame rate never changes the amount of simulated time or the iteration count.

## Budgets

| Item | Budget |
|---|---|
| Vertices | 5000 (100 x 50 cape grid) |
| Substeps | 4 |
| Iterations | 8 |
| CPU step | <= 16.6 ms per frame on The feature machine (target < 8 ms) |
| Memory | < 8 MB for solver arrays |
| Longest stable run | 600 frames at 20 m/s wind with finite state and bounded stretch |

## Edge cases

- Empty mesh, fewer than 3 vertices, or no triangles: build fails; the caller keeps its fallback.
- Degenerate triangle (repeated index, zero area): ignored in constraint generation.
- No pins: the cape is free; long-range attachment is disabled.
- Pin mask shorter than the vertex count: unspecified entries are treated as free.
- Zero or negative dt: no simulation, no state change.
- Very large dt: clamp to a fixed maximum (1/30 s) before substepping.
- Collider radius <= 0: collider is ignored.
- Duplicate or non-manifold shared edges: shear/bend generation skips the ambiguous pair.
- Goal matrices missing or non-finite: keep the previous goal and wake the solver.
- Vertex count above the budget: build succeeds but logs a warning; the gate only promises
  the 5k budget.

## Fallback

When cloth is disabled, the character renders its baked skinned mesh exactly as before. When the
cloth module is unavailable or build fails, the sample logs a warning and draws the character
without a cape. No other renderer path depends on cloth.

## Sources read (room A)

| Path | Behavior learned |
|---|---|
| `resources/UnrealEngine/Engine/Plugins/ChaosCloth/Source/ChaosCloth/Public/ChaosCloth/ChaosClothConfig.h:126-183` | Edge, bending, area stiffness are separate weighted material controls; bending may use elements or cross-edge springs. |
| `.../ChaosClothConfig.h:189-219` | Long-range attachment connects particles to the closest fixed point and may use geodesic distance; tether scale bounds it. |
| `.../ChaosClothConfig.h:225-298` | Collision thickness extends the collider surface; friction and global/local damping are separate controls. |
| `.../ChaosClothConfig.h:300-358` | Aerodynamic wind uses drag/lift on particles, unlike a point-based wind model. |
| `.../ChaosClothConfig.h:382-400` | An animation-drive stiffness pulls vertices toward the animated goal, with damping. |
| `.../ChaosClothConfig.h:568-587` | Solver exposes iteration count and subdivision (substep) count as independent settings. |
| `resources/UnrealEngine/Engine/Plugins/ChaosCloth/Source/ChaosCloth/Private/ChaosCloth/ChaosClothingSimulationSolver.cpp:2259-2313` | Substep count is clamped, dt is divided evenly across substeps, and iteration count is made time-dependent at 60 Hz. |
| `.../ChaosClothingSimulationSolver.cpp:2341-2371` | Extreme deformation triggers a reset to the animated start pose. |
| `resources/JoltPhysics/Jolt/Physics/SoftBody/SoftBodySharedSettings.h:20-58` | Soft bodies offer edge, shear, and bend constraints (distance or dihedral); constraints are generated from faces with per-vertex compliance. |
| `.../SoftBodySharedSettings.h:156-205` | Edge springs keep a rest length; dihedral bending keeps the angle between two triangles sharing an edge. |
| `.../SoftBodySharedSettings.h:252-303` | Skinned vertices are interpolated from joint weights and clamped to a maximum distance from the animated position; long-range attachment clamps distance to a kinematic vertex. |
| `resources/JoltPhysics/Jolt/Physics/SoftBody/SoftBodyMotionProperties.cpp:325-350` | Positions integrate gravity and damping, then previous positions are stored for velocity reconstruction. |
| `.../SoftBodyMotionProperties.cpp:573-600` | Edge solving divides the correction by inverse masses plus compliance over dt squared. |
| `.../SoftBodyMotionProperties.cpp:679-697` | Long-range attachment is a hard maximum-distance clamp. |
| `.../SoftBodyMotionProperties.cpp:700-733` | Velocity is reconstructed from position delta; collision pushes the particle out along the contact normal. |
| `resources/UnrealEngine/Engine/Plugins/ChaosClothAsset/Source/ChaosClothAsset/Internal/ChaosClothAsset/SpringConstructionTools.h:24-42` | Springs are canonically paired as (min,max) on one mesh so duplicates collapse. |
| `.../SpringConstructionTools.h:99-108` | Vertex-to-face/vertex pairing uses a search radius and can skip nearby rings on the same mesh. |
| `resources/godot/scene/3d/physics/soft_body_3d.cpp:190-224` | Pinned points are an explicit per-point index list with add/remove semantics. |
| `.../soft_body_3d.cpp:643-666` | Simulation precision, total mass, linear stiffness, and shrinking are exposed as separate soft-body controls. |
| `docs/physics.md:98-112` | Fixed-step accumulator and the graphics-free physics/ECS direction. |
| `docs/animation.md` | Skeleton palette convention used to evaluate animated goals. |

No source code, headers, comments, serialized layouts, or identifiers were copied. The
implementer used the XPBD position-based formulation from the public papers below.

## Public algorithm references

- M. Muller, M. Macklin, N. Chentanez, T.-Y. Kim, "Detailed Rigid Body Simulation with Extended
  Position Based Dynamics", 2020 (compliance scaled by dt squared, velocity from position delta).
- M. Muller, N. Chentanez, T.-Y. Kim, M. Macklin, "Air Meshes for Robust Collision Handling",
  2015, and the XPBD constraint formulation it builds on.
- T.-Y. Kim, N. Chentanez, M. Muller-Fischer, "Long Range Attachments - A Method to Simulate
  Inextensible Clothing in Computer Games", 2012.
- R. Bridson, S. Marino, R. Fedkiw, "Simulation of Clothing with Folds and Wrinkles", 2003.
- M. Muller, B. Heidelberger, M. Hennix, J. Ratcliff, "Position Based Dynamics", 2007.
