---
title: "MassCore behavior notes (Room A: reference reading only)"
---
# MassCore behavior notes (Room A: reference reading only)

Status: behavior spec for whale's ECS runtime core: entity storage,
archetype/chunk layout, elements, observers, phases, command buffers.
**Two-room split:** Room A read the licensed checkout under `resources/UnrealEngine`
(read-only, never committed) and records contracts only; Room B implements from this
spec, never the reference source; no reference mark appears in any identifier, flag, or
file name. All paths below are under
`resources/UnrealEngine/Engine/Source/Runtime/Mass/MassCore`, checkout `3dd900fba`
(2026-11-06, reference branch); every excerpt is verbatim and was re-read from the
cited range on 2026-11-07 after the refresh. The contract lives in the shipped
`README.md` and in header doc comments.

## 1. Problem solved + module boundary

The runtime must stay usable from world-less programs and tools, so its
dependencies stay limited to `Core`, `CoreUObject`, `TraceLog`; anything heavier
lands on every consumer. `UWorld`, subsystem lifetimes, settings objects, and
tick/phase scheduling belong to `MassEntity`; rendering/physics/navigation bridges
belong to `MassEngine`; world- or settings-aware behavior arrives as hooks published
at `MassEntity` startup, never a module dependency. The manager itself is a
`TSharedFromThis` `FGCObject` struct, not a `UObject` (`README.md:48`).

## 2. Data model (names + responsibilities)

- **Entity** — index + serial number indexing the manager's chunked array. [[H]]
- **Element** — fragment, tag, chunk fragment, shared/const-shared umbrella. [[C2]]
- **Fragment** — per-entity trivially-copyable value; the archetype's payload. [[C2]]
- **Archetype** — unique element-type set; one per set per manager. [[A1]]
- **Chunk** — fixed memory block of one archetype; chunk fragments + shared values. [[A1]]
- **Observer** — processor per (element type, operation), fired on composition change. [[M2]][[N]]
- **Phase** — named, independently triggerable unit of processor execution. [[P2]]
- **Command buffer** — deferred structural mutations, flushed at safe points. [[B4]]

## 3. Execution/lifecycle invariants (assertable headlessly)

1. **One archetype per composition:** set-equality is the identity; element order is irrelevant and duplicates never occur. [[A1]]
2. **Handles carry a serial number:** index alone is not an entity; liveness is the manager's judgment, so stale handles must be rejected on lookup. [[H]]
3. **A chunk is a fixed-budget memory block:** an entity's address is (chunk index, index within chunk). (inferred, §6)
4. **Mutation gates:** no push while a buffer flushes, none from a non-creating thread; during processing or off the game thread, mutations route through `Defer()`. [[B4]][[E3]]
5. **Flush is drain-to-budget:** repeats while commands pushed during it keep the opened buffer non-empty, up to `MaxIterations`. [[E5]]
6. **Observers buffer FIFO under a lock,** delivered in buffer order at the last holder's release, Add before Remove per entity. [[N]][[O3]][[O4]]
7. **Create replays need no lock alive** (`LocksCount == 0`). [[O2]]
8. **Replay is index-based and ordered:** observers may append mid-replay; the same loop replays those, handing the remainder to any newly taken lock in order. [[O4]]
9. **Queries require All / Any / Optional presence;** `FExecutionLimiter` completes the current chunk before stopping and resumes from its last index. [[C3]][[Q]]
10. **Fragments are plain value types:** non-trivially-copyable payloads (FString, TArray, TMap) are static_asserted out without opt-in. [[C2]]
11. **Concurrent storage is the destination:** single-threaded storage is deprecated and must not be assumed. [[R4]]

## 4. Budgets/guards (determinism)

- **Chunk budget:** 128 KiB compiled-in default; `mass.DefaultChunkMemorySize` overrides it (a project setting pushes the value there), non-positive falls back; per-archetype `ChunkMemorySize == 0` means default. [[M1]][[A3]]
- **Entities per chunk derive** from byte budget / `TotalBytesPerEntity` (inferred, §6).
- **Query + flush budgets:** `FExecutionLimiter::EntityLimit` (chunk-atomic) and `MaxIterations`. [[Q]][[E5]]
- **Observer ordering determinism:** FIFO replay flags, per-entity Add-before-Remove, ordered hand-off; a removal may precede its data leaving the entity when the active lock's regime allows (game thread, nothing processing). [[O3]][[N]]
- **Headless tests:** `Engine/Source/Developer/MassEntityTestSuite` (UE Automation + Catch2 peers); `testableEnsureMsgf` / `FInProgressTestScope` turn checks into log-and-continue. [[T]]

## 5. Resources read (read-only, never committed)

| File | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `README.md` | 3 | `purpose: 'The Engine-free Mass ECS runtime: entity manager and storage, archetypes, queries, processors/observers, deferred command buffers, entity relations, and element expressions, plus the shared Mass vocabulary - depending only on Core, CoreUObject, and TraceLog.'` | [[R1]] Documented module identity and dependency floor. |
| `README.md` | 32 | `- Must stay limited to `Core`, `CoreUObject`, and `TraceLog`. ... A dependency on `Engine`, `MassEntity`, or any gameplay/AI Mass module reintroduces the coupling the split removed.` | [[R2]] Hard Engine-free boundary. |
| `README.md` | 12 | `Single-threaded entity storage is being removed: the single-threaded init params and storage are `UE_DEPRECATED(5.8)`; `FConcurrentEntityStorage` ... is the destination` | [[R4]] Concurrent storage is the required model. |
| `.../Public/Mass/EntityManager.h` | 1118-1121 | `* Authoritative answer to "must entity mutations be routed through the command buffer right now?". True when` `* processors are executing (IsProcessing()) or when called from any thread other than the game thread - direct` `* structural changes are only ever safe on the game thread while no processing is in flight. Synchronous mutation` `* from within command execution during FlushCommands (game thread by definition) is sanctioned and returns false.` | [[E3]] Exact deferred-vs-synchronous mutation rule. |
| `.../EntityManager.h` | 1193-1194 | `* FlushCommands with a caller-chosen budget: repeats the flush while commands pushed during it keep the opened buffer non-empty.` `* @param MaxIterations the most flushes to run.` | [[E5]] Flush is budgeted. |
| `.../Public/Mass/CommandBuffer.h` | 24-25 | `checkf(IsFlushing() == false, TEXT("Trying to push commands is not supported while the given buffer is being flushed")); \` `checkf(OwnerThreadId == FPlatformTLS::GetCurrentThreadId(), TEXT("Commands can be pushed only in the same thread where the command buffer was created."))` | [[B4]] Push gating: no flush-time push, no cross-thread push. |
| `.../Public/MassCoreTypes.h` | 23-25 | `/** Compiled-in default chunk memory size; also the fallback when the `mass.DefaultChunkMemorySize`` `*  console variable is set to a non-positive value. */` `inline constexpr uint32 DefaultChunkMemorySizeFallback = 128 * 1024;` | [[M1]] Chunk budget number + cvar name. |
| `.../MassCoreTypes.h` | 83-85 | `AddElement,	// when an element (a fragment, tag...) is added to an existing entity` `RemoveElement,	// when an element (a fragment, tag...) is removed from an existing entity` `DestroyEntity,	// when an entity is destroyed, ...` | [[M2]] Observer operation vocabulary. |
| `.../Public/MassCoreConcepts.h` | 20-22 | `std::is_trivially_copyable_v<Clean<T>> ||` `static_cast<bool>(TMassFragmentTraits<Clean<T>>::AuthorAcceptsItsNotTriviallyCopyable)` `);` | [[C2]] Fragment copyability rule (opt-out exists). |
| `.../Public/Mass/ElementAccessTypes.h` | 26-30 | `/** All the required fragments must be present */ All,` … `/** One of the required fragments must be present */ Any,` | [[C3]] Requirement presence vocabulary. |
| `.../Public/Mass/EntityHandle.h` | 24, 27 | `int32 Index = 0;` … `int32 SerialNumber = 0;` | [[H]] Handle = index + serial number. |
| `.../Public/Mass/EntityQuery.h` | 87-90 | `* Runs ExecuteFunction on entities matching Requirements up to the EntityLimit specified in the ExecutionLimiter.` `* Resumes from last index set in Limiter.` `* Will always complete the current chunk once the limit is reached.` `* Does not account for changes to entity count or organization between iterations (Entities could be skipped).` | [[Q]] Limiter is chunk-atomic and resumable. |
| `.../Internal/MassArchetypeData.h` | 476-477 | `// An archetype is defined by a collection of unique fragment types (no duplicates).` `// Order doesn't matter, there will only ever be one FMassArchetypeData per unique set of fragment types per entity manager subsystem` | [[A1]] One archetype per unique set. |
| `.../Public/Mass/ArchetypeCompositionTypes.h` | 684-685 | `/** Created archetype will have chunks of this size. 0 denotes "use default" (see UE::Mass::ChunkSize) */` `int32 ChunkMemorySize = 0;` | [[A3]] Per-archetype chunk budget override. |
| `.../Public/Mass/PhaseCoordinator.h` | 91-94 | `* Registration-time description of a processing phase: a named, independently triggerable unit of processor` `* execution. When a phase runs is its driver's business - the world driver (FMassProcessingPhaseManager in` `* MassEntity) binds the canonical phases to level-tick functions, while custom phases can be driven by` `* arbitrary code calling FPhaseCoordinator::ExecutePhase.` | [[P2]] Phases are self-contained; timing is the driver's. |
| `.../Public/Mass/ObserverNotificationTypes.h` | 30-33 | `* One operation performed while an FObserverLock was active, as the registered observers see it.` `* It carries what the lock needs to send the notification later: the operation, the observed types it touched, and the entities.` `* A Remove or Destroy entry exists only when the removal could not be delivered right away.` `* That is the buffered regime, or a removal raised while processing or off the game thread.` | [[N]] Notifications are buffered FIFO records. |
| `.../Private/ObserverManager.cpp` | 1139-1141 | `// index-based: observers run below may append to the buffer, and those entries get replayed by this same loop` `// a drain starts at its own cursor: a live creation context's Create entry keeps the release cursor at the front` `for (int32 EntryIndex = bAdditiveOnly ? Lock.DrainCursor : Lock.GetFirstUnreplayedIndex(); EntryIndex < Lock.BufferedNotifications.Num(); ++EntryIndex)` | [[O4]] FIFO index-based replay (ordering determinism). |
| `.../Private/ObserverManager.cpp` | 1159-1161 | `if (OpType == EMassObservedOperation::CreateEntity)` `{` `// Create replays only run once every lock is gone: OnCollectionsCreatedImpl checks LocksCount == 0, and the single-handle path would re-buffer.` | [[O2]] Create replay requires LocksCount == 0. |
| `.../Public/Mass/ObserverManager.h` | 343 | `* Replays Lock's buffered additive notifications ahead of a removal about to be delivered, so per entity Add(T) precedes Remove(T).` | [[O3]] Add-before-Remove drain. |
| `.../Public/Mass/TestableEnsures.h` | 5-6 | `// Self-contained testable assertion macros for Mass.` `// These allow Mass runtime checks to log-and-continue during automated tests` | [[T]] Headless-testable assertions exist. |

## 6. Documented contract vs inferred from names

**Documented contract** (the table rows plus `README.md:48`, all re-read today):
module identity and boundary [[R1]][[R2]][[R4]]; manager non-UObject identity
(`README.md:48`); deferred mutation and flush budgets [[E3]][[E5]][[B4]]; chunk
budget [[M1]][[A3]]; element and fragment rules [[C2]][[C3]]; observer vocabulary
and buffering [[M2]][[N]][[O2]][[O3]][[O4]]; phases [[P2]]; query limiter [[Q]];
headless testing [[T]].

**Inferred from names** (no doc comment states it): `SerialNumber` as a recycling
generation that manager lookup must reject when stale ([[H]] shows the fields only);
`NumEntitiesPerChunk` derives from the byte budget divided by `TotalBytesPerEntity`
(`Internal/MassArchetypeData.h:530-531`, member names); one chunk holds many
entities' fragments contiguously; the per-lock `DeliversRemovalsUnderLock` regime
decides removal timing. These are stated as invariants to test, never as documented
behavior.
