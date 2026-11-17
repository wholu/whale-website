---
title: "Crowd steering and local avoidance"
---
# Crowd steering and local avoidance

Status: implemented in `engine/navigation/src/Crowd.cpp` and
`engine/navigation/src/CrowdSteering.cpp`.

## Why this exists

`NavMesh::find_path` answers "what corridor do I walk down". It does not answer "how
do I walk down it when forty other agents walk the other way". Games built on Whale
were either re-implementing that per title or letting agents interpenetrate. `Crowd`
is the missing layer: one owner of the mesh that keeps every agent on the navmesh,
steers around the others, and applies local avoidance so a corridor full of agents
stays a corridor instead of a pile.

## Shape

One `Crowd` per `NavMesh`. `init()` takes `CrowdSettings` (how many agent slots, how
many obstacle slots, the largest agent radius the mesh was built for). One `update(dt)`
per simulation tick moves every agent; a game reads `agent(id)` back and writes the
transform.

```
Crowd crowd;
crowd.init(navmesh, settings);
const u32 id = crowd.add_agent(position, params);
crowd.move_target(id, goal);
crowd.update(dt);
const CrowdAgentView view = crowd.agent(id);
```

Ids are packed `(generation << 16) | slot`, so an id that has been removed and later
reused is rejected instead of silently steering a different agent. The slot field
bounds the crowd to 65535 slots.

## Local avoidance

Avoidance is velocity-obstacle sampling: from the agent's position, sample candidate
velocities over a grid, reject those that collide with a neighbour's predicted
position (each neighbour contributes a circle with radius `r_self + r_other`), and
score the survivors by (a) how close they are to the desired velocity, (b) how much
they change the current velocity, (c) whether they pass behind a neighbour rather than
in front of it, and (d) time-to-collision. The sample count is what the four
`CrowdAvoidanceProfile` presets control — `Coarse` 11 samples, `Balanced` 22,
`Fine` 45, `Exhaustive` 66 — because the cost of avoidance is almost entirely the
number of samples times the number of neighbours.

This is the same family of algorithm as Recast's `dtObstacleAvoidanceQuery` and
Godot's RVO2 port: sampling a velocity obstacle, not solving an ORCA half-plane
LP. Whale links Detour for the mesh, the corridor, and the sampling solver, and owns
the layer above it: ids, parameter sanitising, determinism, obstacle slots, and the
stats a game needs to budget frames.

## Dynamic obstacles

A dynamic obstacle is a circular blocker a game can add, move, and remove at runtime
(a cart, a pillar that fell, a player-built wall). It is represented as a crowd slot
with `max_speed = 0`, no update flags, and no separation, so it never moves itself
but still appears in every neighbour query within range. Movers therefore treat it as
a zero-velocity circle obstacle — the same trick a crowd manager uses for a
non-moving agent, and the reason obstacles and agents share the slot pool.

An obstacle whose centre does not project onto the navmesh is rejected: an obstacle
that no agent can see is worse than a failed call, because it looks placed on screen.

## Determinism

`update` is single-threaded and takes an explicit `dt`; the same agent insertion
order, targets, obstacles, and `dt` sequence produce the same `state_hash()`. The
generator-free determinism is what lets a replay, a soak, or a capture be compared
byte for byte. Two rules follow:

1. `dt` must be finite and positive; zero, negative, NaN and infinite values are
   inert (the previous state is kept) instead of half-stepping the solver.
2. Parameters are sanitised on the way in (radius, height, speed, ranges, weights),
   so a NaN from a gameplay data table cannot produce a non-finite transform.

## Bounds

- One crowd per mesh, updated from one thread. Two threads calling `update` on the
  same mesh is a data race, same as `NavMesh` queries.
- `max_agents + max_obstacles` slots are allocated at `init()`; the pool does not
  grow. A full crowd reports "crowd capacity is exhausted" instead of returning a
  half-added agent.
- Detour reserves the agent slot on `addAgent` and recycles it on `removeAgent`;
  a removed slot is reused by the next `add_*` call, which is why ids carry a
  generation.
- Off-mesh traversal uses the crowd's own corridor; a link the agent cannot take
  ends in `CrowdTargetState::Failed`, not a stall.

## Verification

`tests/unit/navigation/test_crowd.cpp` covers two-agent crossing without
interpenetration, a twelve-agent doorway, determinism across runs, dynamic obstacle
deflection and removal, stale-id rejection, degenerate `dt` and NaN targets, an
unbuilt mesh, capacity bounds, parameter changes taking effect, velocity targets, off
mesh spawn rejection, and a 200-agent frame budget.
