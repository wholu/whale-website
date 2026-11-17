---
title: "Trellis behavior notes (Room A: reference reading only)"
---
# Trellis behavior notes (Room A: reference reading only)

Status: behavior spec. Owner: engine. Scope: the clean-room design of `whale_trellis`,
whale's hierarchical, data-driven state machine runtime.

**Two-room split:** this document is Room A, produced by reading the licensed
checkout under `resources/UnrealEngine` (read-only, never committed); it records
behavior contracts only. Room B (the implementation under `engine/trellis`) is
written from this spec and permissive public references, never from the
reference source. The module is named **Trellis** under `docs/design/naming.md`;
no reference mark appears in any identifier, flag, or file name.

## What the reference feature does (contract only)

A state tree asset is compiled into a flat runtime form: one array of states
(root at index 0, children referenced by index range), one array of nodes
(tasks, conditions, evaluators referenced by per-state index windows), one
array of transitions, and templates for per-instance data. A caller creates one
execution context per instance, then `Start()` → `Tick()` → `Stop()`. The
runtime orchestrates only: selection, lifecycle callbacks, and data flow. Node
behavior (tasks/conditions/evaluators) is supplied by consumers; the runtime
module ships no behavior. It does not tick itself (the owner calls Tick), does
not bind properties itself (batches baked at compile time), and ships no
component.

## Resources read (read-only, never committed)

All paths are under `resources/UnrealEngine` at checkout `d96bbd2a6`
(2026-11-06, reference branch). Every excerpt was re-read from the file at the
cited range before this document was committed; nothing is paraphrased.

| File | Lines | Verbatim excerpt | What was learned (contract only) |
|---|---|---|---|
| `Engine/Plugins/Runtime/StateTree/Source/StateTreeModule/README.md` | 12 | `Use \`FStateTreeExecutionContext\` for running an asset. Callers start it with \`Start()\`, tick with \`RunTick()\`, and stop with \`Stop()\`.` | The execution contract is an explicit start/tick/stop lifecycle owned by the caller; the runtime never self-ticks. |
| `.../StateTreeModule/README.md` | 14 | `Enter conditions are evaluated during state *selection*, before \`EnterState\` is called and before per-instance data is allocated. If any enter condition fails the state is skipped and selection continues; they cannot read instance data.` | Enter conditions gate *selection*, run before instance data exists, and a failure skips the state instead of failing the tree. |
| `.../StateTreeModule/README.md` | 16 | `Transitions are evaluated each tick after all tasks tick, bottom-up across the active state stack. Buffered \`RequestTransition\` calls take priority first; then completion (\`OnStateCompleted\`/\`OnStateSucceeded\`/\`OnStateFailed\`), tick, event, and delegate triggers are evaluated in that order. When multiple transitions fire, the one with the highest \`EStateTreeTransitionPriority\` wins.` | The per-tick transition order: tasks first, then a fixed trigger order bottom-up, resolving conflicts by highest priority. |
| `.../StateTreeModule/README.md` | 17 | `Node structs are \`const\` and shared across all running instances. All mutable per-instance state must live in the node's \`FInstanceDataType\`. Never store mutable state on the struct itself.` | Node templates are immutable and shared; mutable state is per instance, which is what makes multiple concurrent instances safe. |
| `.../StateTreeModule/README.md` | 41 | `\`FStateTreeExecutionContext\` is not thread-safe. Some schemas (e.g. Mass) can run the execution of an instance on any thread. Schemas that accept Blueprint tasks need to run on the Game Thread.` | Single-threaded execution is the documented default contract. |
| `.../StateTreeModule/Public/StateTree.h` | 454-456 | `/** Runtime states, root state at index 0 */` `TArray<FCompactStateTreeState> States;` | The runtime form is a flat state array with a fixed root index. |
| `.../StateTreeModule/Public/StateTree.h` | 462-464 | `/** Evaluators, Tasks, Condition and Consideration nodes. */` `FInstancedStructContainer Nodes;` | One flat, index-addressed node array shared by all node kinds. |
| `.../StateTreeModule/Public/StateTree.h` | 466-468 | `/** Default node instance data (e.g. evaluators, tasks). */` `FStateTreeInstanceData DefaultInstanceData;` | Instance data is a per-instance copy of a compiled template, not per-node authored storage. |
| `.../StateTreeModule/Public/StateTreeTypes.h` | 242 | `/** Transition priority. When multiple transitions trigger at the same time, the first transition of highest priority is selected. */` | Transition conflicts resolve to the highest priority; collection order breaks ties. |
| `.../StateTreeModule/Public/StateTreeTypes.h` | 325-330 | `enum class EStateTreeDataSourceType : uint8` `{` `None UMETA(Hidden),` / `/** Global Tasks, Evaluators. */` `GlobalInstanceData,` | Storage has documented *categories* (global vs active vs shared vs scope vs runtime) because different node kinds have different lifetimes. |
| `.../StateTreeModule/Public/StateTreeSchema.h` | 19-22 | `* Schema describing which inputs, evaluators, and tasks a StateTree can contain.` `* Each StateTree asset saves the schema class name in asset data tags, which can be` `* used to limit which StatTree assets can be selected per use case, i.e.:` | A schema constrains the asset's node vocabulary; the tag is part of the asset identity. |
| `.../StateTreeModule/Public/StateTreeExecutionContext.h` | 68-72 | `* Read-only execution context to interact with the state tree instance data. Only const and read accesses are available.` `* Multiple FStateTreeReadOnlyExecutionContext can coexist on different threads as long no other (minimal, weak, regular) execution context exists.` | Read-only observation is allowed concurrently only when no mutating context exists. |
| `.../StateTreeModule/Public/StateTreeExecutionContext.h` | 1049-1053 | `* Handles logic for entering State. EnterState is called on new active Evaluators and Tasks that are part of the re-planned tree.` `* Re-planned tree is from the transition target up to the leaf state. States that are parent to the transition target state` `* and still active after the transition will remain intact.` | A transition is a re-plan from the target upward: the active prefix is preserved, only the suffix is replaced. |
| `.../StateTree/uplugin` | 17-22 | `"Modules": [` / `{` / `"Name": "StateTreeModule",` / `"Type": "Runtime",` / `"LoadingPhase": "PreDefault"` / `},` | The execution engine is a runtime module loaded early, separate from editor/test modules. |

## Contract rules for the whale implementation

1. **The asset is baked and flat, not interpreted.** States, transitions and
   nodes live in arrays addressed by index; the root state is index 0 and
   children are an index range. Validation happens on the asset, once.
2. **Node templates are immutable and shared.** Tasks, conditions and
   evaluators are `const` objects shared by all instances; every mutable value
   lives in a per-instance slot, which is what allows many instances of one
   asset.
3. **Three lifetimes of node data, kept separate:** evaluators live
   start→stop, task data lives while its state is active, and no shared
   per-thread scratch exists at all (the reference deprecated its shared
   scratch as a memory leak; whale simply does not ship it).
4. **Selection precedes activation.** Enter conditions run during selection,
   before instance data exists; a failing enter condition skips the state and
   selection continues, and it does not fail the transition.
5. **A transition is a re-plan, not a stack pop.** States shared between the
   current path and the target path stay active; only the changed suffix is
   exited (leaf first) and entered (root first).
6. **Transitions are re-evaluated every tick in a fixed order.** Tasks tick
   first (root→leaf; a failed task stops the later tasks in that state), then
   transitions bottom-up: buffered forced transitions first, then
   tick/event/delegate triggers, then completion transitions only if nothing
   else fired. Highest priority wins; collection order breaks ties.
7. **Completion transitions walk upward from the completed state**, test only
   transitions whose trigger matches the completion status, are forced to
   normal priority, and cannot be delayed. If none exists the tree requests the
   root state, and failing that it stops with `Failed`.
8. **A state with no enabled taskable work completes as `Succeeded`** so
   completion transitions can fire and empty trees terminate.
9. **Task status is a lattice with dominance**: `Failed > Succeeded > Stopped >
   Running`. A state's completion control is `Any` (first non-Running) or `All`
   (every considered task finished). Failure outranks success either way.
10. **Fail-fast with bounded re-entry.** A failed task `ExitState` breaks the
    state's remaining tasks; a failed enter aborts that state's remaining
    tasks; the transition phase re-runs selection up to a fixed iteration
    budget (5) so event chains converge in one tick.
11. **Lifecycle calls are phase-guarded.** `Start`/`Stop`/`Tick` refuse to run
    while a phase is open; a `Stop()` requested during a phase is deferred and
    applied in the postlude of the same tick.
12. **Randomness is centralized and seedable.** Random and utility-weighted
    selection draw from one per-instance seeded stream, so an instance with a
    fixed seed is reproducible; the default seed is deterministic, not
    time-based, because tests must not flake.
13. **The runtime publishes a tick request; it does not own time.** The
    caller passes the delta time. The runtime reports whether it wants ticks
    every frame, only on events, or after a delay (armed transitions), so a
    caller can schedule cheaply.
14. **Single-threaded contract**, matching the reference's default: no internal
    locking, no background work. A debug observer API (active state path, last
    status) is provided for tests and tooling.
15. **Events are first-class.** `send_event(tag)` queues an event consumed by
    transition checks on the next tick; event transitions carry the tag they
    require and may consume it.

## Scope cut for whale (documented limits)

- No property-binding batches, parameter bags, or external-data linking (the
  reference delegates those to a separate plugin). Tasks and conditions read
  their instance data plus a caller-provided context pointer.
- No linked subtrees or linked assets, no parallel-tree task, no delegates:
  one tree, event and tick triggers only.
- No editor, no compiler, no asset serialization: the tree is built in code
  and validated (`validate()`), like the reference's own test suite builds
  assets in code.
- Task-completion masks are collected per state as a status list rather than
  packed bit masks; the observable semantics (`All`/`Any`, dominance) are the
  same and tested.

## Edge cases the tests must cover

- Enter on start, tick-driven state change in one tick, no tick after the tree
  completes; a completed tree refuses further ticks.
- Priority conflict between two completing states; a completion transition
  chosen only when no tick transition fired.
- Delayed transition arming (including a zero delay firing on the same tick).
- Enter-condition failure skipping a state and falling back to the next
  selectable sibling.
- `Any` vs `All` state completion, and failure outranking success.
- Deferred stop requested from inside enter/tick/exit.
- Deterministic seeded random selection across two instances with one seed.
- Event transitions, including consumption and priority suppression of a
  lower-priority transition when a higher one is armed in the same tick.
- The iteration bound: an event chain converging within one tick.
- Reentrancy: `Start`/`Tick` refused during an open phase.
- An empty state completing as `Succeeded`.
- Asset validation rejecting: no root state, dangling child/task/transition
  references, a state cycle, an empty task list on a state that must complete.
