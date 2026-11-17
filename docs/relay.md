---
title: "Relay"
---
# Relay

Status: feature. Owner: engine. Scope: `whale_relay` (`engine/relay`), its unit
tests, and this document.

Relay is whale's deferred producer → consumer state handoff. A producer
writes component data into a lane's **open tick** and closes it; the closed
tick is an immutable **snapshot** the consumer reads. Nothing blocks: the
consumer pins one tick per lane, walks entity windows, and retires ticks only
below what any live consumer still holds. The module never runs behavior and
owns no rendering, ECS, or asset content.

## The model

```
lane 0 ── stream "transform" ── [tick 1][tick 2][tick 3] ...   (closed snapshots)
                                     ▲ producer writes into the open tick, closes it
lane 1 ── stream "animation" ── ...
        consumer ── subscribe ── pins one tick per lane ── Valid / Dirty / Created / Deleted
```

- **Lanes and streams.** A stream is a named data channel on a lane. The lane
  table is presized once and never reallocates, so stream identity is stable
  for the manager's lifetime. `subscribe()` creates a stream lazily — an
  unread stream is never produced — and `reserve()` additionally makes it
  take part in the close that is already running.
- **Ticks.** `begin_tick()` opens an accumulator; `end_tick(time)` closes an
  immutable snapshot into every stream on the lane. A closed tick is a
  `(time, index)` pair: the producer's close time (the value interpolation
  targets) and a monotonic index per stream.
- **Handles.** `EntityHandle` is move-only and refcounts its stream, so the
  records outlive the manager: `release()` works with no producer and after
  teardown. Slots recycle with a generation counter, so a stale handle can
  never address the new occupant.
- **Windows.** A consumer frame visits `Valid` (present now), `Dirty` (a
  component was written in the pinned tick), `Created` and `Deleted`
  (one-shot: each is delivered exactly once per window).
- **The target waits for the slowest lane.** `ConsumerFrame::target()`
  returns the oldest pinned time across subscriptions, so a consumer reading
  two lanes interpolates to the slower one, not to the newest.
- **Reclaim is below the consumer floor.** `end_frame()` pins the consumer's
  floor; ticks, records and component data below the oldest floor any live
  consumer holds are retired. A consumer that never collected pins the floor
  at zero, so nothing is reclaimed — a stalled consumer never loses data it
  has not read.
- **Fuse past the retained cap.** Once a lane has closed
  `kMaxRetainedTicks` (256) ticks it stops closing and fuses further writes
  into the open tick (one logged warning per lane); `end_tick(time, true)`
  force-closes, and that is the teardown path.

## Budgets and guards

| Cap | Value |
|---|---|
| Lanes per manager | 64 (`kMaxLanes`) |
| Streams per lane | 1024 (`kMaxStreamsPerLane`) |
| Consumers per lane | 64 (`kMaxConsumersPerLane`) |
| Retained ticks per stream | 256 (`kMaxRetainedTicks`) |
| Component payload | 256 bytes per write (`kMaxComponentBytes`) |

Overflow is refused with a logged error, never truncated. Writes outside an
open tick, a second close of a closed tick, a foreign or stale handle, and a
non-writable component all return false and log; nothing asserts and nothing
is silently queued.

## Evidence

- Unit tests: `tests/unit/relay/test_relay.cpp`, 13 cases covering
  produce/close/consume, lazy stream creation, reserve timing, move-only
  handles with generation guards, the refcount surviving the manager,
  one-shot created/deleted windows, write-driven dirty detection, the
  slowest-lane target, reclaim floors, the retained-cap fuse, the budget
  matrix, refused writes, and snapshot determinism.
  `whale_tests --filter relay`: **14 executed, 0 failures** (13 relay cases).
- Two-room split: the behavior spec is `docs/design/relay-notes.md`; the
  implementation was written from it and from the permissive public sources,
  never from the reference source.
- The module is graphics-independent and links only `whale_core`, so the
  headless CI lane covers it. Every file is inside the 1000-line module
  budget (largest: `src/Relay.cpp`, 709 lines).

## Known limits

- Single-threaded by contract: one producer and one consumer per lane, no
  internal locking. The presized tables and atomic handoff exist, but the
  documented stance matches Trellis and Keystone.
- No interpolation math: the consumer receives tick times and per-component
  values and blends them itself.
- No query-system functions, no tag data, no cross-world routing: streams,
  entities, components, ticks, handles, frames, reclaim, and fuse.
- Component payloads are plain value types with a caller-minted `TypeId`;
  the relay never interprets them.
