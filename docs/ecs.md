---
title: "ECS"
---
# ECS

Status: feature. Owner: engine. Scope: `whale_ecs` (`engine/ecs`), its unit
tests, and this document.

ECS is whale's archetype chunk storage for high-count simulation: entities in
generation-checked handles, one archetype per unique composition, fixed-budget
chunks, deferred structural change through a command buffer, buffered observers
and independently triggerable processing phases. It is storage and a mutation
ordering contract; the gameplay hierarchy stays in scene.

The behavior contract comes from `docs/design/masscore-notes.md` (Room A of the
two-room clean-room split); this module implements from that spec only.

## The model

```
composition {Position, Velocity}   ->  one archetype, always
                                      stride = sizeof(Position) + sizeof(Velocity)
archetype -> [ chunk 0: 64 entities ][ chunk 1: 64 entities ] ...
                                        handle table + payload block per chunk
EntityHandle { index, serial }      ->  (chunk, slot) while alive, never after
```

- **Handles carry a serial number.** A destroyed entity's record is recycled and
  its generation bumped, so an index alone is never an identity. Stale handles,
  out-of-range indices and zero serials all fail `is_alive()`.
- **One archetype per composition.** Types are stored sorted and lookups sort
  first, so `{A, B}` and `{B, A}` resolve to the same archetype and duplicates
  never appear within one.
- **Chunks are fixed-budget blocks.** The budget covers the per-entity handle
  plus the payload, so `entities_per_chunk = chunk_memory / (handle + stride)`.
  The default is 128 KiB; a per-archetype budget of 0 means "use the default".
- **Slot addresses are stable.** `destroy_entity()` swap-removes inside its
  chunk (the last live slot takes the freed slot, and the moved entity's record
  follows), so no hole is ever left in the middle of a chunk and every live
  entity keeps a valid `(chunk, slot)`.

## Mutation ordering

- **Deferral gate.** `EntityManager::mutations_must_defer()` is true while a
  processing window is open or off the game thread. While it is true, structural
  change goes through `CommandBuffer`; on the game thread with no window open,
  direct calls are sanctioned.
- **Command buffer.** `push_create/destroy/add/remove` while deferring, then
  `flush(max_iterations)`. A push is rejected while the buffer is flushing or
  from a thread other than the creating one (`rejected_pushes` counts them).
  Flush repeats while commands pushed during a flush keep the buffer non-empty,
  up to `max_iterations`; whatever the last iteration pushes stays pending.
- **Observers.** `ObserverManager` registers callbacks per `(type, operation)`
  over the four operations `AddFragment`, `RemoveFragment`, `CreateEntity`,
  `DestroyEntity`. While an `ObserverManager::Lock` is alive everything is
  buffered. At the last holder's release the buffer drains additive entries
  first — so per entity `Add(T)` precedes `Remove(T)` — then the removals.
  `CreateEntity` replays only when no lock is alive (`LocksCount == 0`).
- **Phases.** `PhaseCoordinator` owns named phases and per-phase processors.
  Triggering one phase runs its processors in registration order and leaves the
  others untouched; an unknown phase is a no-op. *When* a phase runs is the
  driver's decision — the coordinator only owns the trigger.

## Queries

`Query` selects archetypes by requirement presence and visits every matching
entity:

- **All** (`require_all`) — every listed type must be present.
- **Any** (`require_any`) — at least one of the listed types must be present.
- **None** (`require_none`) — none of the listed types may be present.
- **Optional** — an unmentioned type never constrains a match.

`for_each(manager, visitor)` visits everything in one deterministic pass and
returns the visit count. `for_each_limited(manager, limiter, visitor)` adds a
chunk-atomic budget: when the limit is reached mid-chunk the rest of **that
chunk still runs**, the limiter keeps its running count, and a later pass
resumes from it (`Limiter::reset()` replays from the start). As in the
reference contract, the iteration does not account for structural changes made
between passes — entities added or destroyed after the enumeration started may
be skipped or visited late, and that caveat is part of the contract rather than
a bug to fix here.

- `whale_tests` on this lane: **2126 executed, 0 failures, 11 skipped** — the
  baseline 2078 plus 48 ECS cases across six files (`test_ecs.cpp`,
  `test_ecs_query.cpp`, `test_ecs_scheduler.cpp`, `test_ecs_move.cpp`,
  `test_ecs_reclaim.cpp`, `test_ecs_concurrent.cpp` and the shared
  invariants), one per
  contract invariant (archetype identity, handle generations, chunk budgets,
  slot stability under destroy, the deferral gate, flush budgeting, push
  guards, observer FIFO/lock delivery, Create-at-LocksCount-0, Add-before-
  Remove, payload copyability with opt-in, phase independence, composition
  moves, empty-chunk reclamation, concurrent reserve/release publication).
- Naming gate: `scripts/check-names.ps1` exits 0.
- Sample still runs with the module linked: `whale_pbr --headless --courtyard`
  and `--deferred --glint` captured 1280x720 frames after the build
  (reproduce with the commands below).

```
whale_pbr --headless --courtyard --frames 30 --width 1280 --height 720 --dump-frame courtyard.png
whale_pbr --headless --deferred --glint --frames 30 --width 1280 --height 720 --dump-frame glint.png
```

## The phase scheduler

`PhaseScheduler` runs a phase's processors over the storage across worker
threads, and what a run produces does not depend on how many workers ran it:

- **One job is one chunk.** The job list is built once on the game thread; a
  worker never splits a chunk and visits its slots ascending.
- **Static contiguous split.** Worker `k` takes a contiguous share of the job
  index, so the merge walk is job order - the flushed stream is byte-for-byte
  the stream a single-threaded run produces.
- **One buffer per worker, created on that worker.** A buffer's creating-thread
  gate then accepts exactly that worker's pushes; the game thread adopts the
  collected commands in job order.
- **One lock, one window, one flush.** The processing window and the observer
  lock span the whole phase, so every worker defers its structural change and
  only appends notifications; the window closes, the lock drops, and exactly one
  flush runs at that single safe point.

Evidence: `tests/unit/ecs/test_ecs_scheduler.cpp` runs the same world at widths
1, 2, 3, 4 and 8 and compares a payload hash, the merged stream fingerprint and
the live count - identical every time - plus mutation-deferral, job-count,
one-flush and observer-replay cases. Two real defects were caught by those cases
and fixed: per-worker buffers created on the game thread (so every worker push
was rejected by the thread gate), and notifications applied at flush time
instead of at push time (so they escaped the phase's observer lock).

## Known gaps against the reference contract

- **Concurrent storage is opt-in and handle-only.** `ConcurrentStore` makes
  reserve/release safe from any thread, but the archetype and chunk table still
  mutates on the owner thread only — the reference's own boundary
  (`docs/design/ecs-concurrent-notes.md` section 1).
- **No drained-archetype memory reclaim.** A move can leave a drained chunk
  behind; `release_empty_chunks()` parks its id and recycles it, but a fully
  drained archetype still keeps its chunk list and container slack (the
  reference trims it under a byte budget).
- **Concurrent readers of storage.** The handle table is concurrent
  (`ConcurrentStore`), but a reader still walks one archetype/chunk table
  on one thread; a pass that spans threads reads its own snapshot.

## Concurrent storage: the handle table goes wide

`ConcurrentStore` is the handle table the manager routes reserve/release
through when `enable_concurrent_handles()` is on. It is opt-in, and the
default is off, because the single-thread record table is still the cheaper
path for a game that never spawns a worker:

- **Publication is one release store.** A page is published by a pointer
  store into its slot, and the page count is stored after it, so an acquire
  load of the count publishes every counted slot (spec invariant 1). The
  table is sized once and never reallocated, so a reader that loads a slot
  by index keeps a valid base address.
- **A slot's generation is the stale-use guard.** `reserve()` publishes a
  generation, `release()` makes the slot invisible and only re-enters it
  into the free list with the *next* generation, so a handle from a previous
  life can never resolve again (invariant 2).
- **Free list and page allocation share one mutex, in a fixed order.**
  Hand-out, return and page allocation run under it; nothing on the read
  path takes a lock (invariant 3).
- **Creation stays serialized.** Archetype and chunk structures are
  manager-wide, so composition runs on the owner thread exactly as before;
  what went wide is the handle table only (invariant 8).

Evidence: `tests/unit/ecs/test_ecs_concurrent.cpp` (10 cases, one per
invariant, of which the ones already proven elsewhere - flush budget,
deferral, the phase window and lock - are asserted through the new
configuration instead of duplicated). The storm case reserves 8,229 slots
across 9 pages from 8 concurrent threads and proves every index was handed
out exactly once, then releases them all from the same 8 threads.

One real bug this lane caught in itself: the published-page table was
declared without an initializer after a rename, and the crash surfaced as
an access violation on the very first `reserve()` - caught by the store's
own first case, not by a reviewer.

## Query invalidation: one enumeration per pass

A pass no longer re-reads the archetype table. The manager owns a monotonic
`archetype_table_version()` that moves **only** where an archetype is created,
and every `Query` records the version it last enumerated at:

- **unchanged** - one counter compare, no scan, no per-archetype work;
- **grown** - only the archetypes newer than the recorded count are scanned,
  because ids are append-only, and the cached list stays in id order;
- **requirements mutated** - an explicit full rebuild, the other invalidation
  path (`require_all` / `require_any` / `require_none` / `clear`).

`PhaseScheduler::build_jobs` builds its job list from that same enumeration, so
a phase enumerates exactly once, on the dispatching thread, before any worker
starts. Population growth - entities added to an archetype that already exists -
is deliberately *not* a table change: `is_stale()` stays false, the stale count
stays 0, and the next pass sees them anyway, because the chunk list is read when
the job list is built.

Evidence: `tests/unit/ecs/test_ecs_query_invalidation.cpp` (9 cases, one per
invariant). The snapshot case queues a creation and a move during a pass and
asserts the visit count still equals the count captured at entry; the staleness
case asserts `is_stale()` is false for population growth and true (with a stale
count of exactly 1, not the table) for table growth; the worker-count case
asserts the visited multiset is identical for widths 1/2/3/4/8. Spec:
`docs/design/ecs-query-invalidation-notes.md` (Room A, 62 lines, 16 citations
re-read today at checkout `cf138d3c7`).
