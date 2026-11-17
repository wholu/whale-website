---
title: "ECS concurrent storage: behavior notes (Room A: reference reading only)"
---
# ECS concurrent storage: behavior notes (Room A: reference reading only)

Status: spec for whale's ECS storage lane - making the archetype/chunk entity storage safe for concurrent
readers plus deferred writers. `engine/ecs` ships single-thread storage by contract; the reference treats
concurrent entity storage as the destination model. **Two-room split:** Room A read the licensed checkout
under `resources/UnrealEngine` (read-only, never committed) and records contracts only; Room B implements
from this spec, never the reference source; no reference mark in any identifier, flag, or file name.
Reference paths are relative to `resources/UnrealEngine/Engine/Source/Runtime/`, checkout `0b2c028999`
(today, the reference tree), refreshing the range cited by ecs-scheduler-notes.md; every excerpt is verbatim
and was re-read today. masscore-notes.md (inv. 1-11), the move lane (ecs-archetype-move-notes.md inv. 1-3)
and the scheduler (ecs-scheduler-notes.md section 2) are cited, never re-derived.

## 1. Problem + boundary

The storage must let many threads read entity data at once while every structural change still happens at
exactly one safe point; `engine/ecs` mutates on the game thread only. **Owns:** concurrent reserve/release in
the handle table; snapshot-stable reads (one lookup, one address, no relocation while a reader holds it); the
deferred-writer path (no mutation outside `flush()`); serialization of archetype find-or-create and chunk
allocation; the lock/atomic split; the observer lock spanning a whole parallel phase; reclamation never
running inside a window. **Must NOT change:** one archetype per composition and the chunk budget (masscore 1,
3-4); handle = index + generation bumped on release (2); deferral gates and flush budget (4-5); observer
buffering and ordering (6-8); the scheduler's static split and single flush (scheduler 3-4, 8). **Out of
scope:** concurrent entity *creation* - the reference still excludes it (`EntityManagerStorage.h:216-221`);
payload read/write races on one chunk (the split policy forbids two jobs on a chunk); external subsystems.

## 2. Contract - invariants, each assertable headlessly in C++

1. **A slot is published by exactly one store:** visible-and-live or invisible, never half-built. Check: after a concurrent reserve/release storm every `is_valid_index` answer agrees with the slot's allocated bit and generation, and an unpublished slot reports invalid instead of asserting.
2. **Generation handles reject stale use:** an index returns to the free list only after its generation advanced and its archetype cleared. Check: reserve, release, reserve the same index - old handle dead, new handle valid, generation advanced.
3. **Free-list and page-table mutation is lock-serialized; publication is atomic:** hand-out, return and page allocation run under one mutex in a fixed order, visibility is a count/slot atomic. Check: N threads reserving concurrently hand each index out exactly once, and every page counted is constructible.
4. **A read sees a stable snapshot:** (archetype, chunk, slot) is resolved once and cannot move, be destroyed or be reordered by a deferred writer while no flush runs. Check: snapshot every chunk's id and live count at entry and exit - equal whenever the flush count did not change.
5. **Writers go only through the command buffer:** a structural mutation with a window open, or off the game thread, is refused and pushed into the calling thread's buffer instead. Check: a synchronous mutator with `processing_depth() > 0` fails and the buffer's pending count grows by one.
6. **The flush is the only mutation point:** every chunk-count delta, archetype move and destroy happens inside `flush()`, on the game thread, while no worker reads storage. Check: instrumented flush accounts for 100% of the counters; workers record zero direct deltas.
7. **The flush is budgeted, repeat-while-nonempty and never re-entered:** it repeats while commands pushed during it keep the opened buffer non-empty up to `MaxIterations`; a nested flush is refused with the commands preserved. Check: an observer push runs a second pass, over-budget logs and leaves the rest pending, a nested call is a refusal.
8. **Archetype/chunk creation is serialized:** find-or-create and chunk allocation touch manager-wide maps and lists, so they run one at a time and never while a reader holds a snapshot. Check: two threads requesting the same composition at once yield one id and `archetype_count()` +1.
9. **The observer lock spans the whole parallel phase; the flush follows its release:** one lock taken before dispatch, outliving every worker, dropped just before the phase-end flush, so replay and mutation never overlap. Check: a composition change on a worker must buffer; observers run exactly once, on the game thread, after the last worker.
10. **A processing window blocks direct mutation and reclamation:** the counter spans dispatch through the last worker and the pre-flush tail; drained-archetype release does nothing inside it. Check: `processing_depth() > 0` for the whole phase span and zero when idle; a reclaim during the phase reports zero released bytes.

## 3. Budgets / guards

- **Locked vs atomic:** one mutex guards the free list, the page table and the entity count, always in the same order (free list first, then page allocation), so no lock is touched on the hot read path. Pure atomics: page slots and the published page count, the processing-scope counter, the flushing flag, the live-handle debug count. A torn chunk counter is therefore a bug, not a benign race.
- **Per-thread buffers:** one command buffer per job, created by the worker that pushes into it; the pool hands buffers out empty and takes them back empty; a buffer is moved, never shared, into the phase buffer. A push from another thread, or while that buffer flushes, is a hard failure.
- **Serialized structural work:** archetype find-or-create and chunk allocation never overlap a reader snapshot - they run inside the single-threaded flush window, which is why "creation cannot be concurrent" stays true on the write side.
- **Reclaim timing:** empty-chunk and drained-archetype capacity release only outside a window, trimmed to the byte budget; `Num`/`GetAllocatedSize` are approximations, never gates. The generation check is the read-side guard: a stale handle must return invalid, not assert, because a retry from another thread may be in flight.

## 4. Resources read (read-only, never committed; `[MassCore]` = `Mass/MassCore`, `[MassEntity]` = `MassEntity`)

| File | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `[MassCore]/README.md` | 12 | `Single-threaded entity storage is being removed: the single-threaded init params and storage are `UE_DEPRECATED(5.8)`; `FConcurrentEntityStorage` (via `FMassEntityManager_InitParams_Concurrent`) is the destination` | Concurrent storage is the required destination (section 1). |
| `[MassCore]/Mass/EntityManagerStorage.h` | 216-221 | `* This storage backend allows for entities to be concurrently reserved. Reserved entities can also` `* be concurrently freed.` `* Creation of entities (i.e. assignment of an archetype and addition of data into chunks) cannot be done` `* concurrently with this implementation.` | Reserve/free wide, creation serialized (inv. 8, section 1). |
| `[MassCore]/Mass/EntityManagerStorage.h` | 311-315 | `* Number of allocated pages, written only in AddPage under FreeListMutex and PageAllocateMutex.` `* A bound, not the publication point: pages are published through the EntityPages slots.` `* A reader that bounds a loop by an acquire load here observes every counted slot and its page.` | Count is a bound, the slot is the publication point (inv. 1, 3). |
| `[MassCore]/Private/EntityManagerStorage.cpp` | 15-18 | `// AddPage release-stores a page pointer into its EntityPages slot; that store publishes the page. PageCount's own` `// release store is sequenced after it, so there are two ways to reach a page: test the slot for null` `// (TryLookupEntity, and IsValidIndex through it), or bound the index by an acquired PageCount snapshot and trust it` `// (ForceRelease, Num, the destructor). LookupEntity does neither and requires its caller to have done one.` | Two publication routes, reader picks one (inv. 1). |
| `[MassCore]/Private/EntityManagerStorage.cpp` | 484-486 | `EntityPages[NewPageIndex].store(Page, std::memory_order_release);` `// Sequenced after the slot store, so an acquire load of the count also publishes every counted slot` `PageCount.store(NewPageIndex + 1, std::memory_order_release);` | Single release publication, count second (inv. 1). |
| `[MassCore]/Private/EntityManagerStorage.cpp` | 506-510 | `UE::TUniqueLock FreeListLock(FreeListMutex);` `if (UNLIKELY(EntityFreeIndexList.IsEmpty()))` `{` `if (UNLIKELY(AddPage() == false))` | The whole index hand-out sits inside one lock (inv. 3). |
| `[MassCore]/Private/EntityManagerStorage.cpp` | 728-730 | `// Pointer to start of page. The caller has established that the page is published, through TryLookupEntity,` `// an acquired PageCount snapshot, or a lock` `FEntityData* PageStart = EntityPages[PageIndex].load(std::memory_order_relaxed);` | Dereference is caller-gated; slot loads may be relaxed (inv. 1). |
| `[MassCore]/Mass/CommandBuffer.h` | 23-25 | `checkf(IsFlushing() == false, TEXT("Trying to push commands is not supported while the given buffer is being flushed")); \` `checkf(OwnerThreadId == FPlatformTLS::GetCurrentThreadId(), TEXT("Commands can be pushed only in the same thread where the command buffer was created."))` | Push gate: no flush-time push, no cross-thread push (inv. 5, 7). |
| `[MassCore]/Mass/CommandBufferPool.h` | 26-28 | `* Buffers are acquired via FScopedCommandBuffer, or - for hosts that cannot merge the commands out before` `* releasing - by FAccumulatingCommandBufferPool below, which drives the private entry points directly. An` `* acquired buffer is empty and bound to the acquiring thread, and by the time it comes back it must be empty` | Per-thread buffer ownership and recycling (section 3). |
| `[MassCore]/Mass/EntityManager.h` | 1125-1128 | `bool RequiresDeferredCommands() const` `{` `return !IsInGameThread() \|\| IsProcessing();` `}` | Off-game-thread or in-window means defer (inv. 5). |
| `[MassCore]/Mass/EntityManager.h` | 1136-1140 | `bool CanMutateSynchronously() const` `{` `return RequiresDeferredCommands() == false` `&& (ObserverManager.IsLocked() == false \|\| ObserverManager.DeliversRemovalsUnderLock());` `}` | Sync mutation also depends on the observer lock (inv. 6). |
| `[MassCore]/Mass/EntityManager.h` | 126-128 | `testableEnsureMsgf(PreviousCount > 0 \|\| IsInGameThread()` `, "Opening the first Mass processing scope of a window is only supported on the game thread. "` `  "Off-thread scopes must nest inside a window opened by the game thread.");` | The window opens on the game thread; workers nest (inv. 10). |
| `[MassCore]/Mass/ProcessingTypes.h` | 35-36 | `/** Number of processing scopes currently open for the owning manager; see FMassEntityManager::IsProcessing. */` `std::atomic<int32> ProcessingScopeCount = 0;` | Window depth is an atomic every thread reads (inv. 10); the sibling flush flag sits at :38-39. |
| `[MassCore]/Private/EntityManager.cpp` | 622-623 | `ArchetypeDataPtr = HashRow.Add_GetRef(MakeShareable(NewArchetype));` `AllArchetypes.Add(ArchetypeDataPtr);` | Archetype creation happens inside the mutation window (inv. 8). |
| `[MassCore]/Private/EntityManager.cpp` | 3173-3174 | `// repeat if there were commands submitted while commands were being flushed (by observers for example)` `} while (DeferredCommandBuffers[OpenedCommandBufferIndex]->HasPendingCommands() && ++IterationCount < MaxIterations);` | Repeat-while-nonempty under a budget (inv. 7). |
| `[MassCore]/Private/EntityManager.cpp` | 3287-3288 | `if (!IsProcessing())` `{` `// Disabling keeps the list, so re-enabling trims what is still retained` | Reclamation is a no-op while processing (inv. 10). |
| `[MassCore]/Private/PhaseCoordinator.cpp` | 1676-1678, 1687-1690 | `if (PhaseState.bRunInParallelMode && UE::Mass::Tweakables::bUseProcessingQueue && IsPaused() == false)` ... `auto OnPreCommandFlush = [&PhaseState]()` `{` `PhaseState.ObserversLockPtr = nullptr;` | Lock taken before dispatch, dropped immediately before the flush (inv. 9). |
| `[MassCore]/Mass/Executor.h` | 58-61 | `*  @param OnDoneNotification will be called after all the processors are done, just after flushing the command buffer.` `*  Required to be bound: it is invoked without a validity test, unlike the optional OnPreCommandFlushNotification.` `*  Neither notification runs if Processor dispatches no tasks.` `*  @param OnPreCommandFlushNotification will be called after all the processors are done, just before flushing the command buffer.` | The flush sits between "workers done" and "phase done"; hook order is contractual (inv. 6, 9). |
| `[MassEntity]/Public/MassProcessingPhaseManager.h` | 174-176 | `* The world-bound driver of Mass processing phases. Hosts a UE::Mass::FPhaseCoordinator (which owns the` `* phases' processor graphs and execution) plus one FMassProcessingPhase tick function per EMassProcessingPhase,` `* mapped to the corresponding ETickingGroup - making phase execution part of the regular world tick.` | One phase per tick, hence one window per phase (section 1). |

## 5. Documented contract vs inferred from names

**Documented contract** (all re-read today): reserve/free are concurrent and creation is not
(`EntityManagerStorage.h:216-221`); page publication is a release slot store plus a released count under a
fixed lock order (`EntityManagerStorage.cpp:15-18`, `:440-441`, `:484-486`, `:705-709`), with the
un-validated dereference left to the caller (`:728-730`); free list and entity count are lock-guarded
(`:506-510`, `:633-636`); pushes are gated by thread and flush state (`CommandBuffer.h:23-25`) and pooled
buffers are thread-bound (`CommandBufferPool.h:26-28`); defer-vs-sync plus its observer-lock dependency
(`EntityManager.h:1125-1128`, `:1136-1140`); the first processing scope must open on the game thread
(`:126-128`) with window/flush state as atomics (`ProcessingTypes.h:36-39`); archetype creation is an
unguarded map mutation (`EntityManager.cpp:590`, `:622-623`); the flush double-buffers and repeats to a
budget (`:3164-3167`, `:3173-3174`); reclamation is skipped while processing (`:3287-3288`); the observer
lock spans dispatch and drops just before the flush (`PhaseCoordinator.cpp:1676-1678`, `:1687-1690`,
`Executor.h:58-61`).

**Inferred from names** (invariants to test, never stated): that `processing_depth()` must be one atomic
shared by every thread, since `ProcessingScopeCount` is atomic while the manager is not; that chunk counters
need no atomic because the flush is their single writer, making any concurrent write to them a bug rather
than a benign race; that a reader resolves a record once and treats the generation as the stale-use guard,
because `AdvanceGeneration` takes no lock; that our (chunk, slot) records make mid-flush reclamation safe
only outside a window; that reservation may go wide while creation may not, so whale's `create` path needs
a serialized entry point rather than a lock on the hot read path.
