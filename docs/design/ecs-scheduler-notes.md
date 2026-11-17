---
title: "ECS multi-thread phase scheduler: behavior notes (Room A: reference reading only)"
---
# ECS multi-thread phase scheduler: behavior notes (Room A: reference reading only)

Status: spec for whale's next ECS capability - a multi-thread phase scheduler running `PhaseCoordinator` processors
(`engine/ecs/include/whale/ecs/Phases.h`) over the archetype chunk storage, preserving determinism, no data races, and the same
result as a single-threaded run. **Two-room split:** Room A read the licensed checkout under `resources/UnrealEngine`
(read-only, never committed) and records contracts only - no reference mark in any identifier, flag, or file name; Room B
implements from this spec, never the reference source. Reference paths below are relative to
`resources/UnrealEngine/Engine/Source/Runtime/`, checkout `4500d1f0518dffab2494e5fe42fd296e61701b32` (2026-11-07,
the reference tree), refreshing the range cited by masscore-notes.md; every excerpt is verbatim and was re-read today.
That file's storage, command-buffer and observer contracts are cited here, never re-derived.

## 1. Problem + boundary

Today the core is single-threaded by contract: mutations run on the game thread and the only cross-thread story is "not
the game thread => defer" (`Ecs.h:13-14`). Going wide must not change what a run produces, so the scheduler is a
dispatch layer, not a new owner of anything. **Owns:** building the job list once on the game thread before dispatch;
worker count and split policy; per-worker command buffers and their merge order; the sequencing that puts exactly one
flush at one safe point per phase; the observer lock scope spanning the whole parallel phase. **Must NOT own:**
structural mutation (`mutations_must_defer()` + the command buffer, masscore invariants 4-5); observer delivery and
lock lifetime (6-8); archetype/query caching and graph rebuild; chunk layout and budget (3); world ticking - the
driver decides *when* a phase runs.

## 2. Contract - invariants, each assertable headlessly in C++

1. **Determinism regardless of worker count.** Output bytes, handles/serials, and the command stream applied at the flush
   are identical for every width 1..N. Check: two runs (forced width 1, then N); hash live count, records, payloads,
   merged stream; equal.
2. **No structural change on a worker thread.** The processing window is open for the whole parallel phase, so
   `mutations_must_defer()` is true on every worker. Check: fail storage mutators called with
   `processing_depth() > 0`; expect zero direct changes.
3. **One flush, one safe point, in order.** Exactly one flush per phase, after every worker is done and before any
   end-of-phase notification; the merged stream is the job-ordered concatenation of the per-worker buffers, matching
   single-threaded order. Check: flush count == 1; streams equal.
4. **Chunk-atomic iteration.** A job is one (archetype, entity-range) pair; a worker never splits a chunk and visits a
   chunk's slots ascending. Check: no chunk in two jobs; slots contiguous per job.
5. **Observers during a parallel phase.** One lock before dispatch, released after the last worker; workers only append to
   the locked buffer, never run the delivery path; replay happens once, in buffer order, at release. Check: a composition
   change on a worker must buffer; replay order matches the single-threaded run.
6. **One phase at a time, never nested in a flush.** A phase requested while another executes defers to that phase's
   boundary; the busy flag stays set across the phase-end flush, so a request from a command lambda or an observer
   defers rather than starting inside it.
7. **Pause transitions, budget bounds.** A paused phase fires events and applies pending processor operations but runs
   no graph, so pausing cannot reorder; the phase-end flush repeats while it keeps pushing commands, under its budget.
8. **Buffers have a single owner.** A worker's buffer is created on that worker, pushed to only by that worker, and moved
   (never shared) into the phase buffer at the merge.

## 3. Budgets / guards

- **Thread count source:** not a scheduler constant. The reference derives it as `min(NumWorkers, ceil(Num / MinBatchSize))`
  clamped to core count, plus one for the calling named thread. Ours: platform cores less one reserved for the caller,
  clamped to `[1, job_count]`, read once per phase, with a forced width of 1 for tests.
- **Work stealing vs static split:** default is a static contiguous split over job index - it is what makes merge order
  equal job order; a dynamic atomic claim sits behind a flag for wildly varying cost. Jobs are order-independent, so
  determinism is unaffected either way.
- **Per-worker command buffers, not one shared buffer:** one per job, lazily created on the worker that uses it, moved at
  the merge. A shared buffer would need a lock on the hot path; disable per-worker buffers only for read-only phases,
  and make a push a hard failure.
- **Parallel intent is per phase, gated by one global:** a phase registered single-threaded stays single-threaded; the
  global switch can only downgrade.

## 4. Resources read (read-only, never committed; `[MassCore]` = `Mass/MassCore`, `[MassEntity]` = `MassEntity`)

| File | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `[MassCore]/README.md` | 20 | `- Prefer deferred mutation: structural changes during processing go through the command buffer (`FMassEntityManager::Defer()`); synchronous mutators exist but are unsafe mid-iteration.` | Deferred mutation during processing is module policy (inv. 2). |
| `[MassCore]/Mass/PhaseCoordinator.h` | 177-181 | `* Hosts a set of registered processing phases: ... The coordinator owns everything` `* about WHAT a phase executes; WHEN a phase executes belongs to its driver - the coordinator's only` | Boundary: scheduling is the driver's, so the scheduler owns when/how wide. |
| `[MassCore]/Mass/PhaseCoordinator.h` | 116-121 | `* Whether the phase's processor graph may get dispatched through the parallel path. Phases registered` ... `* `mass.FullyParallel` console variable.` | Parallel intent is per-phase plus one global switch. |
| `[MassCore]/Mass/PhaseCoordinator.h` | 193-195 | `* Registers all given phases (in order - handles are issued sequentially from 0).` | Registration order is the canonical ordering. |
| `[MassEntity]/Private/MassProcessingPhaseManager.cpp` | 37-44 | `ETickingGroup PhaseToTickingGroup[static_cast<int32>(EMassProcessingPhase::MAX)]` ... `ETickingGroup::TG_PrePhysics, // EMassProcessingPhase::PrePhysics` ... `ETickingGroup::TG_LastDemotable, // EMassProcessingPhase::FrameEnd` | Driver order follows enum declaration order, index-aligned. |
| `[MassCore]/Private/PhaseCoordinator.cpp` | 1956-1959 | `if (GetEntityManagerRef().Defer().HasPendingCommands())` `{` `GetEntityManagerRef().FlushCommands();` `}` | The single flush point is the phase end (inv. 3). |
| `[MassCore]/Private/PhaseCoordinator.cpp` | 1961-1962 | `// CurrentPhaseIndex stays set across the flush above on purpose: command lambdas and observer processors run arbitrary game code,` `// and an ExecutePhase call from any of it has to defer like every other mid-phase call rather than start a nested phase inside the flush` | No nested phase inside the flush (inv. 6). |
| `[MassCore]/Private/PhaseCoordinator.cpp` | 1687-1690 | `auto OnPreCommandFlush = [&PhaseState]()` `{` `PhaseState.ObserversLockPtr = nullptr;` `};` | The observer lock is dropped just before the flush (inv. 5). |
| `[MassCore]/Private/Executor.cpp` | 169-177 | `Window.Reset();` ... `// FMassEntityManager::FlushCommands refuses to run while IsProcessing() is true.` ... `ExecutionContext.SetFlushDeferredCommands(true);` `ExecutionContext.FlushDeferred();` | Flush happens only after the processing window closes (inv. 3). |
| `[MassCore]/Private/EntityQuery.cpp` | 616-621 | `struct FChunkJob` `{` `FMassArchetypeData& Archetype;` `const int32 ArchetypeIndex;` `const FMassArchetypeEntityCollection::FArchetypeEntityRange EntityRange;` | One job = one archetype + one range, so a worker never splits a chunk (inv. 4). |
| `[MassCore]/Private/EntityQuery.cpp` | 715-719 | `if (!CommandBuffer)` `{` `// lazily creating the command buffer to ensure we create it in the same thread it's going to be used in` `CommandBuffer = MakeShared<FMassCommandBuffer>();` | Per-worker buffers, created on their owning worker (inv. 8). |
| `[MassCore]/Private/EntityQuery.cpp` | 748-755 | `// merge all command buffers; the guard keeps GetCommandBuffer from materializing a buffer for contexts that never ran` ... `ExecutionContext.Defer().MoveAppend(*CommandContext.GetCommandBuffer());` | Merge walks jobs in index order, so merge order is deterministic (inv. 3). |
| `[MassCore]/Mass/EntityQuery.h` | 349-350 | `* Controls whether ParallelForEachEntityChunk created dedicated command buffer for each job. This is required` `* to ensure thread safety. Disable by calling SetParallelCommandBufferEnabled(false) if execution function doesn't` | Per-job buffers are documented as the thread-safety requirement. |
| `[MassCore]/Mass/CommandBuffer.h` | 383-387 | `* Updates the OwnerThreadId which indicates that the given command buffer instance is being` ... `* moved to another thread (like in ParallelFor).` | The per-buffer thread gate is relocatable, one owner at a time (inv. 8). |
| `[MassCore]/Mass/ObserverManager.h` | 351-353 | `* Never access directly, use GetOrMakeObserverLock or GetOrMakeCreationContext instead.` `* The Mass Processing Phase synchronously creates a lock before dispatching parallel mass tasks` `* Lock should be thread-safe for creation, fetching, and adding items.` | The phase, not the worker, owns the lock; workers only add (inv. 5). |
| `[Core]/Private/Async/ParallelFor.cpp` | 32 | `NumThreadTasks = FMath::Min(int32(LowLevelTasks::FScheduler::Get().GetNumWorkers()), (Num + (MinBatchSize/2))/MinBatchSize);` | Worker-count formula and job batching (section 3). |

## 5. Documented contract vs inferred from names

**Documented contract:** coordinator/driver boundary, registration order and driver phase order
(`PhaseCoordinator.h:177-181`, `:193-195`, `MassProcessingPhaseManager.cpp:37-44`); per-phase parallel intent plus one
global (`:116-121`); the single flush point and no-nested-phase rule (`PhaseCoordinator.cpp:1956-1959`, `:1961-1962`);
flush-after-window (`Executor.cpp:169-177`); one job per (archetype, range) (`EntityQuery.cpp:616-621`); per-job
buffers required for thread safety, lazily created on their own thread and merged in job order
(`EntityQuery.cpp:715-719`, `:748-755`); the phase-level observer lock taken before dispatch, dropped before the
flush (`ObserverManager.h:351-353`, `PhaseCoordinator.cpp:1687-1690`); the worker-count formula (`ParallelFor.cpp:32`).

**Read from code, not prose:** the merge iterating `TaskContext` in job index order (`EntityQuery.cpp:748-755`) -
implied by the loop, never stated; the flush gated on `HasPendingCommands()` (`PhaseCoordinator.cpp:1956`);
`OnPreCommandFlush`'s name asserts pre-flush ordering, but only its call site (`Executor.cpp:171-174`) proves it.

**Inferred from names** (invariants to test, never stated behavior): that the per-worker
merge order is the only ordering the single-threaded result depends on; that a worker never
needs another worker's buffer contents; that a chunk is never split precisely because a job
carries a whole entity range; that the scheduler's worker pool is the right sizing source.
