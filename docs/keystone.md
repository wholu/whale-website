---
title: "Keystone"
---
# Keystone

Status: feature. Owner: engine. Scope: `whale_keystone` (`engine/keystone`), its unit
tests, and this document.

Keystone is whale's registry of authored world slots: a place definition is
registered at a world position, and gameplay code finds, reserves, occupies and
releases its slots. Two roles are deliberately separate, exactly as the
reference model in `docs/design/keystone-notes.md` describes:

- The **author** decides what a place is: how many slots it has, where each slot
  sits relative to the place, which tags the place and its slots carry, and
  which behavior keys a slot can hand off.
- The **user** (AI, gameplay, UI) asks the registry for slots in a world extent
  that match a tag filter and a behavior key, reserves one at a priority,
  occupies it, and later releases it.

The registry describes, locates and reserves slots. It never executes behavior:
`occupy()` only records that the interaction is active and stops preemption;
mapping a slot's behavior keys to an actual behavior is the consumer's job.

## The claim state machine

```
            claim(priority)                 occupy(claim_handle)
  Free ─────────────────────────▶ Claimed ───────────────────────▶ Occupied
    ▲                               │                                │
    │        release(claim_handle)  │      release(claim_handle)      │
    └───────────────────────────────┴────────────────────────────────┘
                    teardown / higher-priority preemption
                          (invalidation callback fires, then Free)
```

- **A claim is a priority-preemptive reservation, not first-come.** A free slot
  is claimable; a claimed slot is claimable only when the requester's priority
  is strictly greater than the recorded claim priority; an occupied slot is
  never claimable. A second claim at the same priority fails.
- **A claim handle is the only release token.** Release requires the handle's
  object, slot index and user id all to match the slot. A foreign handle is a
  hard error that changes no state. There is no release-by-slot.
- **User ids never repeat.** Every successful claim mints a new id, even after
  a release, so a stale handle can never accidentally release a later claim.
- **Occupancy ends preemption but not invalidation.** Destroying a registered
  place aborts every claim on it, occupied included, firing each slot's
  invalidation callback with the pre-release state before the slot resets.
- **Disabling is not aborting.** Disabling a place (per reason) or a slot
  removes it from future queries and never cancels an in-flight claim.
- There is no timeout, cooldown, or expiry anywhere in the module: release is
  explicit.

## Tag policies

Tags are two independent axes, because the reference contract separates what a
place *is* from what a requester *must be*:

| Axis | Owner | Request side | Policies |
|---|---|---|---|
| Activity tags | place and slot tag lists | `SlotQuery::activity_requirements` | `Combine` (union), `Override` (slot tags replace object tags only when the slot has any) |
| User tags | place and slot tag *queries* | `SlotQuery::user_tags` | `NoFilter` (ignored), `Combine` (both queries must pass), `Override` (slot query when non-empty, else the object query) |

An empty query is permissive: it matches everything and never filters. A
non-empty slot query still runs against the request's tags, so a requester
without the tag cannot claim a slot that demands it.

## Queries

- `find(box, filter)` walks a uniform XZ grid keyed by each place's world
  bounds. The grid is a broad phase: it may report a cell overlap, so the
  registry then requires the place's origin to be inside the query box.
- `find_all(filter)` scans every place in id order and skips the grid.
- `find_slots(id, filter)` filters one place's slots.
- Results are **sorted by (object id, slot index)** and bounded by
  `kMaxQueryResults` (4,096); a truncated query logs a warning. The reference
  model returns results in partition order with no score; whale adds the
  deterministic order so a "first result" contract is well defined and tests
  are reproducible.
- A slot's world position is the place's position plus the slot's offset.
- Registration captures the position once. Moving a place is the caller's job:
  `update_position()` re-inserts it under its recomputed bounds, aborts no
  claim, and the old box stops reporting it.

## Budgets and guards

| Cap | Value |
|---|---|
| Slots per place | 255 (`kMaxSlotsPerObject`) |
| Places per registry | 65,536 (`kMaxObjects`) |
| Enable/disable reasons | 16-bit mask (`kMaxEnableReasons`) |
| Tag query terms | 64 per query (`kMaxTagQueryTerms`) |
| Behavior keys per slot | 64 (`kMaxBehaviorKeys`) |
| Query results | 4,096 (`kMaxQueryResults`) |

Registration refuses, with a logged error and `kInvalidObjectId`: a definition
with no slots or over the slot cap, non-finite slot offsets or bounds extent,
or a non-finite position. Invalid handles behave like missing data everywhere:
queries return nothing, state queries return `std::nullopt`, mutations return
false. Nothing asserts.

## Evidence

- Unit tests: `tests/unit/keystone/test_keystone.cpp`, 19 cases covering
  registration and find ordering, claim/release availability, same-priority
  and `None` preemption failures, priority override with invalidation,
  the find priority gate, occupancy ending preemption, teardown abort states,
  disable vs abort, the reason bitmask algebra, both tag-policy axes, behavior
  keys, instance tags, slot enable toggles, grid exactness, position updates,
  cross-registry determinism, user-id monotonicity, the query output bound, and
  the guard matrix. `whale_tests --filter keystone`: **19 executed, 0 failures**.
- Two-room split: the behavior spec is `docs/design/keystone-notes.md`; the
  implementation was written from it and never from the reference source.
- The module is graphics-independent and links only `whale_core`, so the
  headless CI lane covers it.

## Known limits

- No behavior execution, no entrance/approach points, and no selection
  preconditions: a claim hands back a handle, and the consumer validates the
  world itself.
- No persistence, replication, or editor surface: registrations live in the
  process that made them.
- Single-threaded contract: there is no internal locking, matching the
  reference's default stance. Queries and mutations run on the caller's thread.
- Tags are plain string sets, not a gameplay-tag registry: no tag assets, no
  hierarchical matching.
