---
title: "Keystone behavior notes (Room A: reference reading only)"
---
# Keystone behavior notes (Room A: reference reading only)

Status: behavior spec. Owner: engine. Scope: the clean-room design of `whale_keystone`,
whale's capability for registered world slots with priority-preemptive claiming.

**Two-room split:** this document is Room A. It was produced by reading the
licensed checkout under `resources/UnrealEngine` (read-only, never committed) and
records behavior contracts only. Room B (the implementation under `engine/keystone`)
was written from this spec and from permissive public references, never from the
reference source. The module is named **Keystone** under `docs/design/naming.md`;
no reference mark appears in any identifier, flag, or file name.

## What the reference feature does (contract only)

Two independent roles:

| Role | Artifact | Responsibility |
|---|---|---|
| Author | a place definition | which slots exist (offset, rotation, tags) and which behavior classes they can hand off |
| User | gameplay/AI code | finds slots by world extent + tag filter, reserves one at a priority, occupies it, releases it |

Claiming is preemptive, not first-come. The claim handle is the only release
token. Occupancy ends preemption; only teardown/invalidation clears an occupied
slot. Disable removes eligibility without aborting in-flight claims. No timeout,
cooldown, or expiry exists anywhere in the feature: release is explicit.

## Resources read (read-only, never committed)

All paths are under `resources/UnrealEngine` at checkout `d96bbd2a6` (2026-11-06,
reference branch). Every excerpt below is quoted verbatim from the file at the
cited range; nothing is paraphrased.

| File | Lines | Verbatim excerpt | What was learned (contract only) |
|---|---|---|---|
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/README.md` | 1-6 | `purpose: 'Runtime registry of smart objects and their slots: spatial queries, priority-based slot claiming, and hand-off of a behavior definition that a consumer plugin supplies.'` `status: production` | The module boundary: a registry that describes/locates/reserves slots and hands off a behavior definition; it never executes behavior itself. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/README.md` | 13 | `Claiming is preemptive, not first-come. An enabled slot can be claimed when it is free, or when it is already claimed at a strictly lower ESmartObjectClaimPriority - never once it is occupied.` | The claim gate and its strict-inequality rule; occupancy is terminal against preemption. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/README.md` | 13 | `The claim handle is the only public way to release a slot; there is no release-by-slot-handle.` | Release is handle-bound; a lost handle leaks the reservation. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/README.md` | 14 | `The subsystem is not thread-safe. WITH_SMARTOBJECT_MT_INSTANCE_LOCK (defaulted to 0 in the subsystem header, so enabling it is a target-level define) opts into a narrow subset documented in the block comment` | Default single-threaded contract; any locking is opt-in and narrow. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/README.md` | 11 | `Registration captures the component's transform once, and nothing here tracks owner movement afterwards ... A consumer with movable smart objects owns that sync and calls UpdateSmartObjectTransform itself` | Registration is a snapshot; moving owners are the consumer's responsibility via an explicit update entry point. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectTypes.h` | 42-50 | `Indicates how Tags from slots and parent object are combined to be evaluated by a TagQuery from a find request.` `Combine,` `Tags in slot (if any) will be used instead of the parent object Tags when running the TagQuery from a request. Empty Tags on a slot indicates no override.` `Override` | Activity-tag merging policy is an explicit two-valued enum with combine/override semantics and "empty slot tags = no override". |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectTypes.h` | 53-63 | `Indicates how TagQueries from slots and parent object will be processed against Tags from a find request.` `NoFilter,` `Both TagQueries (parent object and slot) will be applied to the Tags provided by a request.` `Combine,` `TagQuery in slot (if any) will be used instead of the parent object TagQuery ... EmptyTagQuery on a slot indicates no override.` `Override` | User-tag filtering is a separate independent policy axis (NoFilter/Combine/Override); it governs queries, not merging. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectTypes.h` | 78-92 | `Enum indicating the claim priority of a Smart Object slot.` `None UMETA(Hidden),` `Low,` `BelowNormal,` `Normal,` `AboveNormal,` `High,` | Claim priority is an ordered enum with a hidden minimum that can never preempt. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectRuntime.h` | 25-35 | `Enumeration to represent the runtime state of a slot` `Invalid,` `Slot is available` `Free,` `Slot is claimed but interaction is not active yet` `Claimed,` `Slot is claimed and interaction is active` `Occupied,` | Slot lifecycle is Invalid -> Free -> Claimed -> Occupied -> Free with exactly those four live states. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectRuntime.h` | 163-169 | `bool CanBeClaimed(ESmartObjectClaimPriority ClaimPriority) const` `return IsEnabled()` `&& (State == ESmartObjectSlotState::Free` `|| (State == ESmartObjectSlotState::Claimed` `&& ClaimedPriority < ClaimPriority));` | The exact claim predicate: enabled AND (Free OR Claimed-at-strictly-lower-priority). Occupied never qualifies. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Public/SmartObjectRuntime.h` | 175 | `bool IsEnabled() const { return bSlotEnabled && bObjectEnabled; }` | Effective enablement is the AND of slot-level and object-level enable flags. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Private/SmartObjectRuntime.cpp` | 134-144 | `bool FSmartObjectRuntimeSlot::Claim(const FSmartObjectUserHandle& InUser, ESmartObjectClaimPriority ClaimPriority)` `if (CanBeClaimed(ClaimPriority))` `State = ESmartObjectSlotState::Claimed;` `User = InUser;` | Claiming records the user id and the claimed priority together with the state; there is no separate reservation step. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Private/SmartObjectRuntime.cpp` | 146-164 | `bool FSmartObjectRuntimeSlot::Release(const FSmartObjectClaimHandle& ClaimHandle, const bool bAborted)` `if State != Claimed && State != Occupied: log error, not released` `else if ClaimHandle.UserHandle != User: log error, not released` | Release is an all-or-nothing gate on both state and owner id; a mismatch changes nothing. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Private/SmartObjectSubsystem.cpp` | 1450-1460 | `bool USmartObjectSubsystem::CanBeClaimed(const FSmartObjectSlotHandle& SlotHandle, ESmartObjectClaimPriority ClaimPriority) const` `ExecuteOnValidatedRuntimeAndSlot(SlotHandle, [&bOutCanBeClaimed, ClaimPriority](const FSmartObjectRuntime& SmartObjectRuntime, const FSmartObjectRuntimeSlot& Slot)` `{` `bOutCanBeClaimed = Slot.CanBeClaimed(ClaimPriority);` | The public query resolves the handle to a validated slot first; an invalid handle answers false rather than faulting. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Private/SmartObjectSubsystem.cpp` | 1474-1477 | `bool USmartObjectSubsystem::IsClaimedSmartObjectValid(const FSmartObjectClaimHandle& ClaimHandle) const` `return ClaimHandle.IsValid() && IsSmartObjectValid(ClaimHandle.SmartObjectHandle);` | Stored claim handles must be re-validated per frame; validity of the object is checked against the live runtime map. |
| `Engine/Plugins/Runtime/SmartObjects/Source/SmartObjectsModule/Private/SmartObjectHashGrid.cpp` | 9-27 | `void USmartObjectHashGrid::Add(const FSmartObjectHandle Handle, const FBox& Bounds, FInstancedStruct& OutHandle)` `GridEntryData.CellLoc = HashGrid.Add(Handle, Bounds);` `void USmartObjectHashGrid::Remove(const FSmartObjectHandle Handle, FStructView EntryData)` `void USmartObjectHashGrid::Find(const FBox& QueryBox, TArray<FSmartObjectHandle>& OutResults)` | The broad phase is a swappable hash grid keyed by world bounds with an Add/Remove/Find contract; the entry data remembers where the object landed so removal needs no reverse lookup. |

## Contract rules for the whale implementation

1. Behavior execution is out of scope. The registry describes, locates, and
   reserves slots; behavior hand-off is a lightweight class-key tag list (a slot
   can name behavior keys, occupy() returns success, a consumer maps keys to
   their own behavior structures).
2. Claim is a priority-preemptive reservation, not first-come. Free is
   claimable; Claimed is claimable only when the requester priority is strictly
   greater than the recorded claim priority; Occupied is never claimable.
3. Occupancy is a one-way ratchet against preemption: only invalidation or
   teardown clears it.
4. Release is owner-bound and handle-only: state must be Claimed or Occupied and
   the claim handle's user id must equal the recorded user id; a mismatch is a
   hard error that changes no state. There is no release-by-slot.
5. Teardown is explicit and broadcast: destroying a registered object aborts
   every Claimed/Occupied slot on it, fires the per-claim invalidation callback
   with the pre-release state, then forces all slots Free.
6. Disabling is not aborting: object/slot disable removes query eligibility and
   always succeeds, never cancelling an in-flight claim; teardown is the only
   abort path.
7. Object-level enable state is a 16-reason bitmask (gameplay reason is bit 0).
   Global enabled means "no reason bit set"; per-reason toggles own their bits,
   and a blanket enable must not clear bits set by other reasons. Overflow past
   16 reasons is rejected loudly at registration, not wrapped.
8. Empty tag queries are permissive: a query with no required tags matches
   everything, never filters.
9. Tag policies are two independent axes with explicit combine/override
   semantics (activity merging and user filtering), including "an empty slot
   container/query means no override", and a NoFilter mode that disables user
   filtering entirely.
10. Query results are unordered and unscored in the reference. Whale adds a
    deterministic guarantee instead: results are sorted by (object id, slot
    index), so a `find_one` contract can be defined as the first result.
11. The broad phase may return false positives in arbitrary order; the core
    applies an exact object-origin containment check against the query box
    afterwards. A slot's world position is the object position plus the slot
    offset.
12. Registration is validated: a definition needs at least one enabled slot,
    finite positions and offsets, at most `kMaxSlotsPerObject` slots, and at
    most `kMaxEnableReasons` reasons. Invalid input is refused with a logged
    error and an invalid handle.
13. Handles are monotonic: object ids start at 1 and never repeat within a
    registry; user ids start at 1, never repeat, and are never reused after a
    release (an aborted claim's user id stays spent).
14. Registration captures the position once. `update_position()` re-inserts the
    object under its recomputed bounds; it aborts no claim and re-parents
    nothing.
15. Single-threaded by contract. Queries and mutations run on the caller's
    thread; no internal locking. (Matches the reference's default stance.)
16. Budgets: `kMaxObjects` bounds the registry (default 65,536), object counts
    and slot counts are checked with hard caps, and `find` output is bounded by
    a `max_results` filter so a huge query cannot allocate unbounded output.

## Edge cases the tests must cover

- Claim at the same priority twice; claim with `None` priority against `None`.
- Preemption cascade: Low then Normal then High; verify each prior claim's
  invalidation callback fires with its pre-release state.
- Release by the wrong user id (foreign handle) after a preemption: the foreign
  release must fail and change no state.
- Occupied slot absent from a find at any claim priority.
- Object disabled: absent from find, existing claim still releasable and
  still returns `is_valid_claim`-valid while the object exists.
- Enable-reason bitmask algebra across multiple reasons.
- Tag policy matrix (combine/override/no-filter) with an object tag present on
  every slot and slot-local overrides, plus the empty-query permissive rule.
- Query box touching one of two objects: exact containment, not grid cell
  intersection.
- Determinism: two registries fed identical registrations produce identical
  `find` output ordering.
- Guards: non-finite position, empty definition, oversized definition, release
  of an already-free slot, release after teardown.
