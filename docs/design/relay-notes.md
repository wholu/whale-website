---
title: "Relay behavior notes (Room A: reference reading only)"
---
# Relay behavior notes (Room A: reference reading only)

Status: behavior spec. Owner: engine. Scope: the clean-room design of `whale_relay`,
whale's deferred producer→consumer state handoff.

**Two-room split:** this document is Room A, produced by reading the licensed
checkout under `resources/UnrealEngine` (read-only, never committed) and records
behavior contracts only. Room B (the implementation under `engine/relay`) is
written from this spec and permissive public references, never from the
reference source. The module is named **Relay** under `docs/design/naming.md`;
no reference mark appears in any identifier, flag, or file name.

## What the reference feature does (contract only)

A producer writes mutable state into an **open tick**; closing the tick
publishes an immutable snapshot handed to consumers under a lock, so a stream
can be created or destroyed between being chosen and being called. Each stream
belongs to exactly one lane, each lane has exactly one producer, so the
producer side is single-writer and runs without locks. Consumers read published
snapshots without locks, interpolate toward the **slowest lane they read**, and
reclaim retired ticks only below the oldest tick any live consumer still
retains. Handles are move-only and refcount the stream so entity data outlives
the manager. Streams are created lazily when the first consumer subscribes, so
nothing is produced that nobody reads.

## Resources read (read-only, never committed)

All paths are under `resources/UnrealEngine` at checkout `3dd900fba`
(2026-11-06, reference branch). Every excerpt below was re-read from the file
at the cited range on 2026-11-07 after the checkout refresh; nothing is
paraphrased. The module ships no README; the contract lives in header doc
comments (verified: the module tree contains no `.md` file).

| File | Lines | Verbatim excerpt | What was learned (contract only) |
|---|---|---|---|
| `Engine/Source/Runtime/StateStream/Public/StateStreamInterface.h` | 16, 20-24 | `/** One closed snapshot of a state stream, shared by its producer's chain and the consumer reading it. */` … `/** Time the producer closed this tick at, which interpolation targets */` `StateStreamTime TickTime = 0;` `/** Monotonic index of this tick within its stream */` `uint32 TickIndex = 0;` | A closed tick is an immutable shared snapshot with a producer close time (the interpolation target) and a monotonic index. |
| `.../StateStreamInterface.h` | 37-38 | `/** Free the ticks, entities and component data older than what the consumer still retains */` `virtual void ReclaimRetiredTicks() {}` | Memory is reclaimed below the consumer floor, not by the producer's schedule. |
| `.../StateStream/Public/StateStreamProducer.h` | 15-17 | `/** Drives one lane's ticks. One producer per lane and one lane per stream keep every stream single-writer,` ` * so a producer can run on any thread without locks. A declared stream is created when a consumer first` ` * subscribes to it, so the producer writes only what something reads: until then GetStateStream is null. */` | Single-writer lanes; lazy stream creation; unread streams are never produced. |
| `.../StateStreamProducer.h` | 56-58 | `/** Create an entity inside a tick, unless OutHandle already holds one. ... Released by TStateStreamHandle::ReleaseEntityData, which needs` ` * no producer: removal must still work at teardown and for handles from another world's stream. */` | Entity release is producer-independent: teardown and cross-world handles must still work. |
| `.../StateStream/Public/StateStreamConsumer.h` | 25-31 | `/** Which entities a query visits. Created/Deleted are one-shot: a query sees each entity once per window. */` `enum class EFilterDataState : uint8` `Valid,` `Dirty,` `Created,` `Deleted` | The query window has four states, with created/deleted delivered exactly once per window. |
| `.../StateStreamConsumer.h` | 55-58 | `/** Interpolates the streams it subscribes to ... A stream's lane stays the unit of time: the target waits for the slowest lane read. Subscribing` ` * to a stream nothing read yet has its producer start writing it. PublishProducerTicks runs on producer` ` * threads, everything else on this one's. */` | The interpolation target is the slowest subscribed lane; publishing is producer-side, everything else is consumer-side. |
| `.../StateStream/Public/StateStreamCreator.h` | 19-20 | `/** Static declaration of one state stream type ... The manager creates` ` * the stream when a consumer first subscribes to it, so a stream nobody reads is never produced. */` | Declaration is static; instantiation is consumer-driven. |
| `.../StateStream/Public/Entity/EntityStreamHandle.h` | 25-26 | `/** Move-only: an entity has exactly one owning handle, so copying would let two owners race to` ` * release the same entity. Pass by const reference to use an entity; move to transfer ownership. */` | Handle ownership: exactly one owner, pass by reference, move to transfer. |
| `.../Entity/EntityStreamHandle.h` | 78-79 | `/** Get the game entity data. Only in the tick that created the entity: consumers read entity data` ` * lock-free once it is published, so per-tick data belongs in a component. */` | Per-entity game data is only guaranteed in the creating tick; per-tick data belongs in components. |
| `.../Entity/EntityStateStream.h` | 49-51 | `/** Retained ticks at which the lane stops closing ticks and fuses later writes into the open one, which` ` * bounds memory while the consumer stops advancing (normally single digits). */` `static constexpr int32 MaxRetainedTicks = 256;` | Past the retained cap the lane fuses into the open tick instead of closing, bounding memory. |
| `.../StateStream/Public/StateStreamLane.h` | 41-43 | `/** Hard cap on lanes. The manager presizes its lane table to this once so it never reallocates,` ` * which is what lets producers on different threads read the table without a lock. */` `inline constexpr uint32 MaxLanes = 64;` | Fixed presized lane table is what makes lock-free producer reads possible. |
| `.../StateStream/Public/StateStreamManager.h` | 65-67 | `/** Close this lane's tick and hand each consumer the part of Batch on the streams it reads, under` ` * ConsumerLock so none can be destroyed between being chosen and being called. */` | The handoff is atomic with respect to consumer destruction. |
| `.../StateStreamManager.h` | 73-76 | `/** Bind a consumer to streams, and release them again. ... A stream no consumer read` ` * yet is created here, but produced only from its producer's next tick: reserve it first to have it produced` ` * at once. ... */` | Subscribe creates; a separate reserve path makes it produce immediately. |

## Contract rules for the whale implementation

1. **One stream, one lane, one producer.** The lane table is presized and never
   reallocates, so a stream's identity is stable for its lifetime.
2. **Writes land in an open tick; reads happen on closed ticks.** A closed tick
   is immutable and shared: a `(time, index)` pair plus the stream deltas that
   were written during the tick.
3. **Closing is atomic with respect to consumers.** In whale this is the
   single-threaded contract: `end_tick()` closes, then consumers adopt. No
   consumer can read a half-closed lane.
4. **Streams are created lazily on first subscription.** Until a consumer
   subscribes, the producer sees no stream and writes nothing.
5. **Reserve vs subscribe is a real distinction.** Subscribing creates the
   stream but leaves production to the producer's next tick; a reservation
   makes it produce at once.
6. **Handles are move-only and refcount their stream.** Passing is by const
   reference; ownership transfers by move. The refcount keeps stream memory
   alive past manager teardown.
7. **Entity release needs no producer.** Releasing works at teardown and for
   handles that belong to another world's stream.
8. **The query window is Valid / Dirty / Created / Deleted, one-shot.**
   Created and Deleted are delivered to each consumer exactly once per window;
   Valid is present in both the previous and current tick; Dirty means a
   component was written in the current tick.
9. **The interpolation target waits for the slowest lane.** A consumer that
   reads two lanes interpolates to the older of the two delivered times, not to
   the newest.
10. **Reclaim is below the consumer floor.** Retired ticks, entities and
    component data are freed only beneath the oldest tick any live consumer
    still retains; a consumer that has not collected pins the floor at zero.
11. **Fuse past the retained cap.** Once a lane holds `kMaxRetainedTicks`, it
    stops closing and fuses further writes into the open tick (bounded memory,
    stalled consumer tolerated); a forced close exists only for teardown.
12. **Entity data is creating-tick data.** The entity's own payload is only
    readable in the tick that created it; anything a consumer needs across
    ticks belongs in a component slot.
13. **Budget and identity rules.** Entity slots recycle with a generation
    counter so stale handles are rejected; entity and stream ids are monotonic
    within a manager; per-entity payloads are capped (bounded per-entity
    bytes), component types are an id the caller mints, and handles validate
    their stream, slot, and generation before any use.

## Scope cut for whale (documented limits)

- Single producer and single consumer thread per lane (no cross-thread
  publishing); the fixed presized tables and the atomic handoff exist but are
  documented as "single-threaded by contract", exactly like Trellis.
- No interpolation math (targets only): the consumer receives the oldest and
  newest delivered times and the per-tick component values; the caller blends.
- No query-system functions, no tag data: streams, entities, components, ticks,
  handles, frames, reclaim, fuse, budgets.
- Component payloads are plain value types with a caller-minted `TypeId`.

## Edge cases the tests must cover

- Produce, close, consume: data readable, tick time/index match.
- Lazy creation: a stream with no consumer is never produced.
- Reserve vs subscribe production timing.
- Move-only handle: compile-time non-copyable (static_assert), stale generation
  rejected, release with no producer and after teardown.
- One-shot created/deleted windows across two frames.
- Dirty detection by version, including no-write ticks staying clean.
- Slowest-lane target with two lanes at different depths.
- Reclaim floor: nothing is freed below a live consumer's retained window;
  after the consumer advances, older ticks are reclaimed.
- Fuse past the retained cap: the lane stops closing, one warning, forced
  close only for teardown.
- Budgets: lane cap, entity-slot recycling, monotonic ids.
- Determinism: identical produce sequences produce identical snapshots.
