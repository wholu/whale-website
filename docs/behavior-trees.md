---
title: "Behavior Trees, Blackboard, and EQS-lite (M34)"
---
# Behavior Trees, Blackboard, and EQS-lite (M34)

`whale_ai` is a graphics- and ECS-independent gameplay AI runtime. It owns the
authored behavior tree, per-agent blackboard, executor, and a small environment
query implementation. `whale_scene` owns the ECS bridge:

```
core <- navigation <- ai <- scene
                          ^
                     physics (queries used by the bridge)
```

`ai` never includes scene, renderer, RHI, editor, or audio headers. It borrows a
`navigation::NavMesh` for path queries and exposes callbacks for movement,
animation, and line of sight. That keeps the executor usable in unit tests and
headless tools while the scene layer supplies world access.

| Target | Files | Depends on |
|---|---|---|
| `whale_ai` | `engine/ai/src/*` | `whale_core`, `whale_navigation` |
| `whale_scene` | adds `AiComponents.h`, `systems/BehaviorTreeSystem.cpp` | `whale_ai` (public) |

## Blackboard

A blackboard is a per-agent instance over an authored key table. Supported key
kinds are `bool`, `int` (`i64`), `float`, `vec3`, `entity` (`u64`), and
`string`. Each key has a typed default; `reset_to_defaults()` restores them.

- Values live in a flat array in definition order. That order is the
  deterministic iteration order used by reset, serialization, and debug UI.
- `set_*` rejects unknown keys and type mismatches by returning `false`; it
  never coerces.
- `is_set(name)` distinguishes "default" from "explicitly written". It is what
  the `IsSet` / `IsNotSet` condition operators use.
- Observers are invoked in registration order, and only when the stored value
  actually changes. A callback may write another key, which notifies
  recursively. Removing an observer from inside a callback affects later
  notifications, not the snapshot currently being dispatched.
- Copies are independent: values are copied, observers are not.

```cpp
ai::BlackboardDefinition definition;
definition.add("target", ai::BlackboardKeyType::Vec3);
definition.add("ready", ai::BlackboardKeyType::Bool);

ai::Blackboard blackboard(&definition);
blackboard.set_vec3("target", {4.0f, 0.0f, 2.0f});
blackboard.set_bool("ready", true);
```

The definition is usually owned by the behavior tree, so the tree must outlive
every blackboard attached to it.

## Node model

A tree is an immutable array of nodes addressed by `NodeId` (index). Four node
kinds exist:

| Kind | Children | Purpose |
|---|---|---|
| `Composite` | 1..N | `Sequence`, `Selector`, `Parallel` |
| `Task` | 0 | leaf action |
| `Decorator` | exactly 1 | condition, cooldown, inverter, loop |
| `Service` | 0 | periodic auxiliary work attached to a host node |

Composites:

- **Sequence** runs children left to right. A failure stops the sequence and
  propagates. Once a child succeeds, the cursor advances and the next child is
  evaluated in the same tick. Success only when every child succeeds.
- **Selector** returns the first success. Failed children advance the cursor.
  Selectors are **reactive with priority abort**: while a lower-priority child
  is running, earlier children are re-evaluated each tick. If one becomes
  eligible (running or success), the running lower-priority branch is aborted
  and the selector switches to the higher-priority branch. This is what lets a
  chase branch preempt a patrol branch without an event system.
- **Parallel** runs all children each tick. `RequireAll` succeeds when every
  child succeeds and fails on the first failure. `RequireOne` succeeds on the
  first success and aborts the remaining running children.

Decorators:

- **Condition** evaluates a typed blackboard comparison (`Equal`, `NotEqual`,
  ordered comparisons for int/float, `IsSet`, `IsNotSet`). While its child is
  running it re-evaluates every tick; a failing condition aborts the child and
  returns `Failure`. Set `abort_on_condition_failure = false` to check only on
  activation.
- **Cooldown** fails until `cooldown` seconds have elapsed since the child last
  succeeded. Cooldown state survives subtree resets.
- **Inverter** swaps `Success` and `Failure`; `Running` and `Aborted` pass
  through.
- **Loop** repeats its child `loops` times (0 = infinite). Repetitions run in
  the same tick and are bounded by the step budget.

Tasks:

| Task | Behavior |
|---|---|
| `MoveTo` | reads a literal target or a `Vec3` blackboard key, validates the path on the navmesh, requests movement, and succeeds within `tolerance` |
| `Wait` | accumulates fixed-step time and succeeds after `duration` |
| `PlayAnimation` | requests a named animation and optionally holds for `duration` |
| `SetBlackboard` | writes one typed value; a missing key or type mismatch fails the task |

Validation (`TreeBuilder::build()` / `BehaviorTree::validate()`) rejects:

- missing or out-of-range root/child/service ids,
- cycles and nodes reached more than once,
- orphan nodes that are not reachable from the root,
- composites without children, decorators without exactly one child, tasks or
  services with children,
- service nodes used as execution children or attached twice,
- trees deeper than 128 or larger than 4096 nodes,
- blackboard references with missing keys or wrong value types,
- non-positive service intervals and nonsensical durations/speeds.

```cpp
ai::TreeBuilder builder;
builder.add_blackboard_key("can_see", ai::BlackboardKeyType::Bool);

const ai::NodeId root = builder.add_composite(ai::CompositeType::Selector);

const ai::NodeId chase = builder.add_composite(ai::CompositeType::Sequence);
ai::DecoratorSpec gate;
gate.type = ai::DecoratorType::Condition;
gate.condition.key = "can_see";
gate.condition.op = ai::CompareOp::Equal;
gate.condition.value = ai::BlackboardValue::make_bool(true);
const ai::NodeId visible = builder.add_decorator(gate);
ai::TaskSpec move;
move.type = ai::TaskType::MoveTo;
move.target = {10.0f, 0.0f, 0.0f};
const ai::NodeId chase_move = builder.add_task(move);
builder.add_child(visible, chase_move);
builder.add_child(chase, visible);

const ai::NodeId patrol = builder.add_task(/* Wait / MoveTo patrol */);
builder.add_child(root, chase);
builder.add_child(root, patrol);
builder.set_root(root);

auto tree = std::move(builder).build();
if (!tree) { /* tree.error().message, tree.error().node */ }
```

## Execution rules

- One `BehaviorTreeRuntime` exists per agent. It owns node memory: status,
  composite cursor, wait timer, loop counter, current move target, cooldown
  timestamp, and service accumulator. The tree and blackboard are borrowed.
- `tick(context, fixed_dt)` is called once per fixed simulation step. The
  scene bridge iterates entities in ascending index order, so tick order is
  deterministic.
- The root is re-evaluated after it reaches a terminal status: the next tick
  resets the subtree and runs it again. A continuously running tree resumes
  from its running path.
- Only nodes on the active path execute. Services attached to an active node
  tick with the node; services on inactive branches do not run.
- Aborting a running task invokes the bridge's `cancel_move` for `MoveTo`.
  Descendants of an aborted branch are marked `Aborted` or reset to `Idle`.
- Statuses are `Idle`, `Running`, `Success`, `Failure`, `Aborted`.

### Budgets

`RuntimeConfig::max_steps_per_tick` defaults to 512 node visits. Every
`execute` call, loop repetition, and parallel child consumes a step. When the
budget is exhausted the runtime aborts the tree, sets the root to `Failure`,
and records `DebugSnapshot::budget_exhausted`. Infinite loops therefore fail
deterministically instead of hanging the simulation. `max_depth` (default 128)
is a second guard; validation normally makes it unreachable.

### Debug snapshot

`debug_snapshot()` is rebuilt every tick and contains:

- `active_path`: root-to-leaf ids of the currently running path,
- `statuses`: every node's status, indexed by `NodeId`,
- `tick`, `steps_last_tick`, `budget_exhausted`, `root_status`,
- cumulative `service_ticks`.

The snapshot copies plain values; it never points into the tree, so it is safe
to render while the agent continues ticking.

## Serialization

`BehaviorTree::serialize()` writes a versioned little-endian blob containing
the blackboard definition and every node field, followed by an FNV-1a checksum.
`deserialize()` verifies magic, version, length bounds, the checksum, and runs
full tree validation. Round-trips are byte-stable for the same tree.

`BehaviorTreeComponent` serializes only `tree_asset_id` and `enabled`. Runtime
state and the blackboard are not persisted; the game resolves the asset id and
calls `set_tree()` after loading.

## EQS-lite

`run_eqs(query, context)` generates candidate locations, filters them, scores
them, and returns the best N.

Generators:

- **Ring**: `points` evenly spaced positions around `center` in the XZ plane.
- **Grid**: inclusive XZ grid from `center` +/- `extent` at `spacing`.
- **NavRandom**: `count` deterministic random navmesh points. `nav_radius > 0`
  rejects points too far from `center`. The seed is part of the query.

Ring and grid candidates can be projected onto the navmesh; unprojectable
points are dropped. Generation is capped at 1024 candidates.

Tests:

| Test | Raw value |
|---|---|
| `Distance` | 3D or XZ distance from the query context |
| `Dot` | cosine between a reference direction and the direction to the item (optionally absolute) |
| `PathDistance` | navmesh path length; candidates without a complete path are removed |
| `Visibility` | 1 when the line-of-sight callback reports clear, else 0 |

Each test can `Filter`, `Score`, or `FilterAndScore`. Filtering rejects values
outside `[min_value, max_value]`; visibility additionally rejects blocked
candidates when `require_visible` is set. Scoring maps the raw value through
`[score_min, score_max]` to `[0, 1]` and applies `weight`. The item score is the
weighted average of scored tests.

Results are sorted by score descending. Differences within `1e-6` are ties and
resolve to the lower generation index, so equal-scoring rings and grids are
stable across runs. `best_n == 0` returns every passing candidate;
`EqsResult::truncated` reports whether the list was cut.

```cpp
ai::EqsQuery query;
query.generator = ai::make_ring_generator(agent_position, 8.0f, 16);
query.tests.push_back(ai::make_distance_test(12.0f));
query.tests.push_back(ai::make_visibility_test());
query.best_n = 3;

ai::EqsContext context;
context.location = agent_position;
context.navmesh = navigation.navmesh();
context.visible = [&](const Vec3& from, const Vec3& to) {
    return !physics.raycast_blocked(from, to);
};
const ai::EqsResult best = ai::run_eqs(query, context);
```

## Scene integration

`BehaviorTreeComponent` (in `whale_scene`) holds the shared tree, the per-agent
blackboard and runtime, the last status, and the last requested animation.

`BehaviorTreeSystem` runs from `SimulationLoop` after the physics step. It:

- reads the post-physics local transform,
- builds the forward vector from the local rotation,
- exposes the navigation mesh and an optional physics raycast as visibility,
- routes `request_move` / `cancel_move` to `NavAgentComponent`,
- routes `play_animation` to `BehaviorTreeComponent::requested_animation`,
- ticks the runtime and updates `last_status` / `tick_count`.

Because navigation runs earlier in the fixed step, a `MoveTo` issued by a tree
reaches `NavigationSystem` on the next fixed step: one fixed-step of latency,
which is documented and deterministic. `MoveTo` itself validates the navmesh
path and reports `Failure` immediately for unreachable targets.

Register the component with `register_scene_components()`; the scene format
stores it as `BehaviorTreeComponent` version 1.

## Limitations

- The node set is fixed; there is no plugin/virtual node registration or
  blueprint-style custom task yet.
- Parallel is symmetric fan-out. UE4's "main task + background subtree"
  variant is not modeled.
- Selector preemption is polling-based (every tick). There is no blackboard
  observer-driven abort graph for arbitrary decorator abort modes.
- Services have a fixed interval; random deviation and search-start callbacks
  are not implemented.
- EQS has no context objects, item types, async execution, or debug rendering.
  Visibility is a single callback, not a trace profile.
- Entity blackboard keys are opaque `u64`; the scene bridge does not currently
  write them.
- Animation names are recorded but not resolved to clips. The game layer maps
  `requested_animation` to `AnimationPlayerComponent` state.
- No runtime navmesh streaming hooks inside `MoveTo`; the borrowed mesh must be
  the one the agent will use.

## M14b integration notes

1. Resolve `BehaviorTreeComponent::tree_asset_id` through the asset registry and
   call `set_tree()` after `load_scene`.
2. Drive patrol routes with blackboard `Vec3` keys and `MoveTo(target_from_key)`.
3. Update perception into `can_see` / `target` keys; the reactive selector will
   preempt patrol on the next tick.
4. Run `BehaviorTreeSystem` through `SimulationLoop::set_behavior_tree_system`
   so it stays after physics and before reflection/render extraction.
5. Map `requested_animation` to animation graph states or montages.
6. Use `run_eqs` for cover/flank selection with the same physics visibility
   predicate as the perception system.
