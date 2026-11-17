---
title: "Deterministic replay (SaveGame + ReplayTape)"
---
# Deterministic replay (SaveGame + ReplayTape)

A save is a *progress* document: player transform, fixed-tick clock, seed, settings,
checkpoint and content id (see `engine/game/SaveGame.h`). It tells you where a
session was, not how it got there. Replay is the complement: `ReplayTape`
(`engine/game/ReplayTape.h`) records exactly the intents the fixed ticks consumed
plus a state hash at each checkpoint, so a session can be re-run and checked
bit-for-bit.

## The tape

One frame is 13 bytes and is byte-for-byte what `GameWorld::tick` received:

| bytes | meaning |
|---|---|
| 4 | float `move.x` (strafe right) |
| 4 | float `move.y` (forward) |
| 4 | float `camera_yaw` |
| 1 | action bits: sprint, jump, pause |

The camera yaw is part of the input because headless input walks toward the
player's facing and the windowed sample toward the camera's - different games,
different simulation.

On disk the tape is `WHLR` magic, a version, the header (seed, tick rate,
checkpoint interval, content id), the fixed-width frames, `(tape-tick, hash)`
checkpoints, and an FNV-1a trailer over the whole image. The checksum is checked
before any field is trusted, so a flipped byte in the frame count cannot ask the
reader to allocate an arbitrary buffer; `tests/unit/game/test_replay_tape.cpp`
asserts every truncation, a mid-image byte flip, a wrong magic, and trailing
bytes are all rejected with the right diagnosis.

Checkpoint ticks are *replay-relative*: "state after this many tape frames". A tape
recorded after restoring a save at world tick 4000 still starts its checkpoints at
60, and replays against a fresh world.

## The state hash

`hash_world_state(GameWorld&)` in `engine/game/WorldStateHash.{h,cpp}` covers the
simulated state: the fixed-tick clock, the player (position, velocity, yaw, speed,
ground/moving/running flags), the NPC, the world stats gameplay reads, the vehicle,
and the transform of every `dynamic` instance. Floats are hashed by bit pattern, so
two states that differ in the last mantissa bit - a different integration order, a
different compiler flag - hash differently. `-0.0f` and `+0.0f` are different
results. Render-facing interpolation history, bounds, and wall-clock values are
deliberately excluded, so the hash is stable across machines and frame rates.

## The verifier

`verify_replay(tape, advance, state_hash)` walks the tape: `advance` consumes one
frame (exactly one fixed tick), and each checkpoint is compared with
`state_hash()` when the tape reaches that tick. The first mismatch becomes a
`ReplayDivergence{tick, recorded, reproduced}` - a number to bisect, not a feeling
that something drifted. The test injects a change "far below anything visible"
(`velocity += 1e-6`) and requires the divergence to land on the exact next
checkpoint tick.

## Headless wiring

`run_headless` records and plays back:

- `config.recording` - every intent the tick consumed is appended, plus a hash
  every `checkpoint_interval` frames. Recording happens *before* the tick (so the
  tape holds what the tick is about to eat) but the checkpoint hash is taken
  *after* it (so it describes the state the verifier compares).
- `config.playback` - the recorded frames replace the sampled intents. Gameplay
  scripts still run during playback (they are part of the simulation) and the
  recorded intent is applied after them, because that is the value the original
  tick saw.

`HeadlessReport.final_state_hash` lets two runs be compared with one number.

## Limits

- A tape captures inputs, not RNG state. Any simulation whose RNG is seeded by a
  wall clock, or whose scripts read `DateTime.Now`-style values, will not replay;
  the divergence is reported at the first affected checkpoint.
- The world must be rebuilt from the seed + content id. A tape does not carry a
  world snapshot (that is SaveGame's job), so the seed and content id in the
  header are what make a tape usable as a reproducer.
- Two responses to the same inputs (a save that restored the player, an NPC whose
  animation is driven by `dt`-dependent code) can still diverge; the tape only
  detects it, and only where a checkpoint lands.
- SaveGame v4 adds `world_state_hash` as a *label*: the hash of the state the
  progress document was written from, `0` for the sentinel "not recorded". It
  cannot be derived back from the document, so a migrated v3 save is `0` until the
  next explicit save (`tests/unit/game/test_save_migration.cpp` keeps the whole
  v1->v4 chain green).