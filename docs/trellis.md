---
title: "Trellis"
---
# Trellis

Status: feature. Owner: engine. Scope: `whale_trellis` (`engine/trellis`), its
unit tests, and this document.

Trellis is whale's hierarchical, data-driven state machine runtime. A tree
asset is a flat array of states and a flat array of nodes; the runtime
orchestrates selection, the enter/tick/exit lifecycle, and transition order.
Behavior comes from consumer-supplied task, condition, and evaluator objects;
the runtime never executes behavior itself.

## The asset

```cpp
TrellisAsset asset;
State root;                       // root is index 0
root.tasks.push_back(&idle_task); // node structs are shared, immutable templates
root.children.push_back(1);       // children are state indices
root.transitions.push_back(completed_transition(1));
```
`validate()` refuses an empty state list, dangling child or transition
targets, over-deep children lists, and states that are their own ancestors.

## The runtime

```
            claim-free
  Free ─────────────────▶ Claimed ──────▶ Occupied      (only in Keystone; here:)
  enter ──▶ Running tasks ──▶ Succeeded / Failed / Stopped
```

- **Selection precedes activation.** Enter conditions are evaluated *during
  selection*, before instance data exists, and a failure skips the state
  instead of failing the tree. Child selection supports in-order, seeded
  random, and utility-weighted choice (`UtilityScore`), plus transition
  following and a `NextSelectableSibling` fallback.
- **Node structs are immutable and shared.** Every mutable value lives in a
  per-instance slot created by the node itself, so any number of instances of
  one asset share the templates safely.
- **Transitions are re-evaluated every tick in a fixed order.** Buffered
  forced transitions first, then tick/event/delegate triggers bottom-up, and
  completion only when nothing else fired. The highest priority wins, first
  authored breaks ties, and a lower-priority transition is skipped while a
  higher one is pending. A delayed transition arms once and re-triggering
  during the delay is ignored. Completion walks upward from the completed
  state and is evaluated once per tick.
- **A transition is a re-plan, not a stack pop.** States shared with the
  target path stay active; only the changed suffix is exited (leaf first,
  reverse task order) and re-entered (root first, task order).
- **Status is a lattice.** `Failed > Succeeded > Stopped > Running`; a state
  completes on the first non-running task (`Any`) or only when every task is
  terminal (`All`); a state with no tasks completes as `Succeeded` so empty
  trees terminate. A failed task stops the remaining tasks of its state.
- **Lifecycle is phase-guarded.** `Start`/`Stop`/`Tick` refuse to run while a
  phase is open; a `Stop()` requested from a node callback is deferred to the
  end of the phase. A completed tree refuses ticks.
- **Randomness is centralized and seedable.** Random and utility selection
  draw from one per-instance splitmix stream; the same seed replays the same
  tree run, and the default seed is deterministic rather than time-based.

## Budgets and guards

| Cap | Value |
|---|---|
| Transition iterations per tick | 5 (`kTransitionIterationBudget`) |
| Active path depth | 16 (`kMaxActiveDepth`) |

Handle and index errors are logged refusals: an invalid forced transition,
an unresolvable transition target, and an enter-condition failure at re-plan
time all leave the tree exactly where it was.

## Evidence

- Unit tests: `tests/unit/trellis/test_trellis.cpp`, 18 cases covering
  completion in one tick and the Sustained re-plan, priority conflict
  resolution, enter-condition skipping during selection, delayed transitions
  and re-arm suppression, Any/All completion, fail-fast task ordering,
  deferred stop from the start phase, seeded random determinism, event
  consumption, authored-first tie-breaking, empty-state completion, the
  completion sentinels, forced transitions skipping conditions, the
  reentrancy guard, per-instance mutable isolation, evaluator lifetimes, and
  asset validation.
  `whale_tests --filter trellis`: **18 executed, 0 failures**.
- Two-room split: the behavior spec is `docs/design/trellis-notes.md`; the
  implementation was written from it, never from the reference source.
- The module is graphics-independent and links only `whale_core` (plus its math
  helpers). Every file is inside the 1000-line module budget (largest:
  `src/TrellisTick.cpp`, 510 lines).

## Known limits

- No property-binding batches, parameter bags, or external-data linking, and
  no linked subtrees, linked assets, or parallel-tree tasks.
- No editor, no compiler, and no serialization: trees are built in code and
  validated, like the reference's own test suite.
- One transition evaluation per tick: a state that keeps completing fires its
  suppressed transition on the next evaluation.
