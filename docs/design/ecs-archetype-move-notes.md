---
title: "ECS archetype move lane: behavior notes (Room A: reference reading only)"
---
# ECS archetype move lane: behavior notes (Room A: reference reading only)

Status: spec for whale's ECS composition-change lane - the archetype MOVE. The engine at
C:\Users\Niaow\whale ships a clean-room ECS in `engine/ecs` whose command buffer records and notifies
add/remove commands but executes no move (`engine/ecs/src/CommandBuffer.cpp:109-113`). **Two-room
split:** Room A read the licensed checkout under `resources/UnrealEngine` (read-only, never committed)
and records contracts only; Room B implements from this spec, never the reference source; no reference
mark appears in any identifier, flag, or file name. Reference paths are relative to
`resources/UnrealEngine/Engine/Source/Runtime/`, checkout `4500d1f0518dffab2494e5fe42fd296e61701b32`
(the reference tree); every excerpt is verbatim and was re-read today. Storage, command-buffer and observer contracts
from masscore-notes.md (inv. 1-11) and the scheduler's single-flush rule (ecs-scheduler-notes.md section 2.3)
are cited here, never re-derived.

## 1. Problem + boundary

A composition change is a storage operation: the entity's fragment bytes must be relocated into the
target archetype's chunk storage, the freed source slot closed by swap-remove, and the entity record
kept resolvable at the new address - with the command buffer and the observers agreeing it happened.
**Owns:** find-or-create the target archetype; the fragment-by-fragment copy / init / destroy across
the two archetypes; freeing the source slot; updating the record's (archetype, chunk, slot); the
Add/Remove notification; and routing through the command buffer whenever mutation must be deferred.
**Must NOT change:** one archetype per unique composition and the chunk budget (masscore 1, 3-4);
handle = index + serial, serial bumped only on destroy (2); the deferral gates and flush budget
(4-5); observer buffering and ordering (6-8). Sparse elements and shared-fragment *values* never
force a move and stay out of scope; only regular fragments/tags change composition.

## 2. Contract - invariants, each assertable headlessly in C++

1. **The handle survives the move.** Add/remove fragment leaves `index` and `serial` untouched;
   `is_alive()` stays true and `resolve()` returns the target archetype's chunk and a live slot: after
   the move the handle compares equal and the resolved chunk's archetype holds the new composition.
2. **Payload bytes are preserved for kept types.** For every type in both compositions the bytes at
   the new address compare equal to the old address pre-move; dropped types are destroyed (reading one
   at the new address is invalid); added types arrive zero-initialized unless the command carries values.
3. **No holes inside chunks.** The source chunk's live slots remain `0..count-1`: the moved-from slot
   receives the chunk's last slot (payload and handle), that entity's record follows it, and `--count`
   closes the chunk; after any sequence, every slot `< count` holds a handle whose record points at it.
4. **One archetype per composition is preserved.** The target is found or created by set equality on
   sorted types (`archetype_id_for` maps {A,B} and {B,A} to one id); N moves to the same new composition
   grow `archetype_count()` by at most one, and the found archetype's types are the old set +/- change.
5. **Counters stay consistent.** `live_entity_count()` is unchanged by a move; every chunk's `count`
   equals the number of records addressing it; the archetype sums equal the live count; the archetype's
   chunk list and `chunk_count_of_archetype()` agree.
6. **The move happens at the safe point, not inline.** While `mutations_must_defer()` the mutators
   refuse and the change is pushed; the move lands in `CommandBuffer::execute()` during `flush()` at the
   phase's single safe point, and a push during a flush is rejected and counted, never half-applied.
7. **Observer notification for Add/Remove.** Every actual change emits exactly one Add (resp. Remove)
   notification naming the changed type(s) and the handle; a no-op change moves and notifies nothing;
   Add precedes Remove per entity when buffered, and the record carries no payload, so a buffered
   Remove may be delivered before the data is physically gone (masscore [N]).

## 3. Budgets / guards

- **A new target chunk only when the target archetype has no room;** the reference recycles the lowest
  empty chunk first and appends last (`ArchetypeData.cpp:750-755`). A move never resizes or reorders
  existing chunks: chunk ids and capacities are stable addresses for `resolve()`.
- **Empty-chunk reclamation:** the reference trims only trailing empty chunks - a middle removal would
  shift its `EntityMap` absolute indices (`MassArchetypeData.h:1362-1364`, `ArchetypeData.cpp:795-801`);
  a drained archetype releases container slack under a byte budget (`EntityManager.cpp:3265-3270`).
  Our records hold (chunk, slot) directly, so a middle empty chunk may be reclaimed, but only while
  nothing addresses it and the chunk list, chunk count and archetype linkage update together.
- **Scheduler deferral window:** the move runs only with `mutations_must_defer() == false`; in a phase, commands buffer and flush once after the window closes (`engine/ecs/src/Scheduler.cpp:158-159`), repeating while pushed-during-flush commands keep the buffer non-empty (masscore inv. 5).
- **Placement, not growth:** a move that fills a target chunk is a placement into that archetype's next chunk; `entities_per_chunk` and the byte budget are untouched.

## 4. Resources read (read-only, never committed)

| File | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `[MassCore]/README.md` | 43 | `- Adding entity-mutation API? Provide it on the command-buffer path and check whether it must be safe during processing (it usually must).` | Module policy: the move lane ships on the command-buffer path. |
| `[MassCore]/Internal/MassArchetypeData.h` | 908-914 | `* Moves the entity from this archetype to another, will only copy all matching fragment types.` `* Uses an internally-cached fragment index mapping for the source->target archetype pair.` `void MoveEntityToAnotherArchetype(FMassEntityHandle Entity, FMassArchetypeData& NewArchetype, ...);` | The move primitive and its copy rule (inv. 2). |
| `[MassCore]/Private/ArchetypeData.cpp` | 1119-1122 | `MoveFragmentsToAnotherArchetypeInternal(NewArchetype, NewChunk, NewIndexWithinChunk, Chunk, IndexWithinChunk, /*Count=*/1);` `RemoveEntityInternal(AbsoluteIndex);` `HandleEntitiesRemoved();` | Move order: place in the target, copy fragments, then close the source (inv. 1, 3). |
| `[MassCore]/Private/ArchetypeData.cpp` | 844-848 | `const int32 IndexToSwapFrom = Chunk.GetNumInstances() - 1;` `// Remove and swap the last entry in the chunk to the location of the removed item (if it's not the same as the dying entry)` `if (IndexToSwapFrom != IndexWithinChunk)` | Swap-remove closes the freed slot; no hole (inv. 3). |
| `[MassCore]/Private/ArchetypeData.cpp` | 2456-2461 | `// Only copy if the fragment type exists in both archetypes` `if (OldFragmentIndex)` `const void* Src = FragmentConfigs[*OldFragmentIndex].GetFragmentData(Source.RawChunkMemory, Source.IndexWithinChunk);` `FMemory::Memcpy(Dst, Src, TargetFragmentConfig.GetStructSize() * ElementsNum);` | Byte-exact payload preservation for kept types only (inv. 2). |
| `[MassCore]/Private/EntityManager.cpp` | 590-595 | `TArray<TSharedPtr<FMassArchetypeData>>& HashRow = FragmentHashToArchetypeMap.FindOrAdd(TypeHash);` `for (const TSharedPtr<FMassArchetypeData>& Ptr : HashRow)` `if (Ptr->IsEquivalent(NonSparseComposition, /*Groups=*/{}))` | Target archetype found by set equality, else created (inv. 4). |
| `[MassCore]/Private/EntityManager.cpp` | 1609-1613 | `// Find overlap.  It isn't guaranteed that the old archetype has all the fragments being removed.` `ObserverManager.OnPreCompositionRemoved(EntityHandle, OldArchetype->GetCompositionBitSet().GetOverlap(FragmentsToRemove));` `// Move the entity over and its new shared fragments` | Remove notification precedes the data leaving (inv. 7). |
| `[MassCore]/Private/EntityManager.cpp` | 1314-1316 | `FMassFragmentBitSet AddedBits = InternalAddFragmentListToEntityChecked(Entity, FMassFragmentBitSet(FragmentType));` `ObserverManager.OnPostCompositionAdded(Entity, AddedBits);` | Add notification follows the move (inv. 7). |
| `[MassCore]/Public/Mass/Commands.h` | 717-719 | `* Types are template parameters - uses PushCommand for efficient cross-chunk batching (one Run() for all entities` `* across all chunks that push into this command).` `* Performs a single entity move for all non-sparse types.` | A pushed add/remove is one move, applied at Run/flush time (inv. 6). |
| `[MassCore]/Private/CommandBuffer.cpp` | 109-114 | `constexpr int32 CommandTypeOrder[static_cast<uint8>(EMassCommandOperationType::MAX)] =` `MAX_int32 - 1, // None` `0, // Create` `2, // Add` `6, // Remove` | The flush orders command groups; moves run inside it (inv. 6). |
| `[MassCore]/Public/Mass/EntityManager.h` | 1118-1121 | `* Authoritative answer to "must entity mutations be routed through the command buffer right now?". True when` `* processors are executing (IsProcessing()) or when called from any thread other than the game thread - direct` `* structural changes are only ever safe on the game thread while no processing is in flight. Synchronous mutation` `* from within command execution during FlushCommands (game thread by definition) is sanctioned and returns false.` | Sync-vs-deferred rule the move lane obeys (inv. 6). |
| `[MassCore]/Private/EntityManager.cpp` | 3265-3270 | `if (Archetype.GetNumEntities() == 0 && Archetype.IsRetired() == false && IsArchetypeMemoryReclaimEnabled()` `const int64 BudgetBytes = GetArchetypeMemoryReclaimBudgetBytes();` `const int64 SlackBytes = static_cast<int64>(Archetype.GetDrainedSlackSize());` `if (SlackBytes > BudgetBytes)` | Post-move empty-archetype reclamation is budgeted (section 3). |
| `[MassCore]/Public/Mass/ObserverManager.h` | 124-127 | `bool OnPostCompositionAdded(const FMassEntityHandle Entity, const FMassElementBitSet& CompositionBitSet)` `return OnCompositionChanged(Entity, CompositionBitSet, EMassObservedOperation::AddElement);` | Add/Remove notifications map to the two composition operations (inv. 7). |
| `[MassCore]/Public/Mass/ObserverNotificationTypes.h` | 30-34 | `* One operation performed while an FObserverLock was active, as the registered observers see it.` `* It carries what the lock needs to send the notification later: the operation, the observed types it touched, and the entities.` `* A Remove or Destroy entry exists only when the removal could not be delivered right away.` `* By the time it replays the removed data is gone, so it is not stored here either.` | The notification carries types and handles, never payload (inv. 7). |

## 5. Documented contract vs inferred from names

**Documented contract** (all re-read today): the move copies only matching fragment types via a cached
source-to-target index mapping (`MassArchetypeData.h:908-909`); the source slot closes by swap-remove and
trailing-empty-chunk trim (`ArchetypeData.cpp:844-848`, `:795-801`, `MassArchetypeData.h:1362-1364`); the
synchronous add path wraps the move with find-or-create, reclamation and the record update
(`EntityManager.cpp:1558-1563`); commands execute at flush time (`CommandBuffer.cpp:216`, `Commands.h:785-788`)
under the push gate (`CommandBuffer.h:23-25`) and the deferred rule (`EntityManager.h:1118-1121`); a stale
handle's serial mismatch is the storage's rejection (`EntityManagerStorage.cpp:396-400`).

**Inferred from names** (invariants to test, never stated): that a no-op change must skip the move - the
reference guards with `ensure(new != old)` and an `IsEquivalent` pre-check (`EntityManager.cpp:1388`,
`:2248`); that our record-held (chunk, slot) makes a middle empty chunk reclaimable where the reference
needs trailing-only; that only the record update, not chunk identity, keeps `resolve()` at the new
address; that a move during iteration is exactly what `mutations_must_defer()` excludes.
