---
title: "Stream ring concurrency (audio-race)"
---
# Stream ring concurrency (audio-race)

Status: fixed on branch `audio-race`. Scope: `engine/audio/src/StreamSource.cpp`,
`engine/audio/include/whale/audio/StreamSource.h`,
`engine/audio/src/AudioMixer.cpp`, the streaming tests in
`tests/unit/audio/test_audio_stream.cpp`, and the behavior-tree root bounds
(`engine/ai`).

## Defect

`StreamSource` had one decoder worker (producer) and the audio callback
(consumer) sharing a fixed ring of floating-point frames. The consumer only
looked at frames below `write_frame_`, but the producer's chunk crossfade at
`StreamSource.cpp:211-218` (before this change) read and rewrote ring slots at
`write - 480 + frame`, i.e. frames that were **already published** and could
still be inside `[read_frame_, write_frame_)`. `peek()` read the same slots
(`StreamSource.cpp:247`), so the write was a real data race and a torn stereo
pair was possible. `read_frame_` was also written from both threads (the
producer stored it on seek and the consumer in `set_read_frame`), which made
the published index ambiguous.

The old "the producer never runs more than 4 chunks ahead" comment was not an
invariant: the producer only checked `write - read < capacity`, which says
nothing about rewrites below `write`.

## Chosen model: single-producer / single-consumer linear ring

Frames are addressed by an **absolute source frame**. The ring is
`kCapacityFrames = 1024 * 4 = 4096` stereo frames. A frame `f` lives at slot
`f % 4096`, and only frames in `[read_frame_, write_frame_)` are visible.

Ownership:

| State | Owner | Publisher | Reader |
|---|---|---|---|
| `ring_[]`, `fade_history_[]`, decoder | producer (worker) | `write_frame_` release store | consumer via `peek` |
| `read_frame_` | consumer (audio callback) | release store in `set_read_frame`/`request_seek` | producer space check |
| `seek_requested_`, `seek_target_` | consumer | release store / release RMW | producer acquire load |
| `seek_applied_` | producer | release store | consumer acquire load |

Memory ordering:

- Producer writes `[write, write + n)` as ordinary stores, then
  `write_frame_.store(write + n, release)`. The consumer's
  `write_frame_.load(acquire)` in `peek()` makes those samples visible.
- Consumer finishes a block, then
  `read_frame_.store(read, release)`. The producer's
  `read_frame_.load(acquire)` before deciding how many frames it may overwrite
  makes the "slots below this index are free" fact visible. This release/acquire
  pair is the only hand-off needed; there is no lock and no fence.
- `seek_target_.store(relaxed)` is ordered by the `seek_requested_` release
  RMW; the producer's acquire load of `seek_requested_` is the synchronizes-with
  edge for the target. `seek_applied_` is published with release and read with
  acquire by `seek_complete()`.

Why the ring is safe:

1. The producer only writes slots for absolute frames `>= write_frame_`
   (the currently published value), and publishes the new value afterwards.
2. `peek()` only reads frames `< write_frame_` (acquire) and `>= read_frame_`.
3. The producer bounds `n` by `capacity - (write - read)` using the published
   read index. For a consumer frame `f >= read`, the largest slot written is
   `<= read + capacity - 1`, so `f + capacity` is strictly greater than every
   written slot; two indices that collide modulo 4096 would have to differ by
   4096. Therefore a published frame can never be recycled underneath `peek()`.
4. Both samples of a frame are written before the release store of
   `write_frame_`, and a frame is only read after the acquire load, so a stereo
   pair is never torn.

### Crossfade without rewriting published frames

The chunk-boundary fade used to read the previous tail out of the shared ring.
It now uses a producer-private `fade_history_` (the last 480 post-fade frames,
oldest first, `std::array<f32, 480 * 2>`, 3840 bytes). For each new chunk the
producer snapshots that history, blends the first `min(480, available)` frames
into the new tail, writes the blended tail, and only then publishes
`write_frame_`. The history is advanced with the values just written. Because
the history is private to the worker, no synchronization is needed and no
consumer-visible frame is ever modified. The history is reset on `open()` and
on seek so a discontinuity is not crossfaded.

### Seek handshake

`request_seek(frame)` is called on the consumer thread. It stores the target,
publishes `read_frame_ = frame` (release), and then bumps `seek_requested_`
(release). The producer sees the request, seeks the decoder, publishes
`write_frame_ = frame` (release), resets the crossfade history, and publishes
`seek_applied_` (release). The producer never stores `read_frame_`.

`set_read_frame` deliberately does **not** clamp to `write_frame_`. A seek
target can legitimately be ahead of the old write index until the worker
applies it, and an underrun can leave the consumer cursor ahead of the producer.
Clamping used to pull `read_frame_` back to the stale write index, after which
the producer saw a full ring and never applied the seek (a deadlock). With the
clamp removed, `read > write` means "nothing is buffered yet"; `peek()` already
rejects frames at or above `write`, and the producer treats the difference as
zero used space. The mixer freezes `voice.cursor` while a stream seek is pending
(`AudioMixer.cpp`, `stream_seek_pending`) so a multi-block seek cannot advance
the read index past the target.

### Backpressure / wakeups

The producer does not wait on a condition variable: notifying one from the
audio callback would be a non-realtime syscall. When the ring is full, idle, or
at EOF it sleeps for 2 ms / 1 ms / 5 ms respectively and re-checks the same
condition. This is a bounded poll, not a spin, and no wakeup can be lost because
every wake re-evaluates the predicate. `stop()` is checked once per iteration,
so `stop()` + `join()` completes within one backoff period.

## Tests and evidence

New file: `tests/unit/audio/test_audio_stream.cpp` (registered in
`tests/CMakeLists.txt`). Build and run (build lock script, Ninja, ccache):

```powershell
scripts/build-with-lock.ps1 -Lane audio-race -Priority normal -Parallel 2 -Target whale_tests -Configure
build/windows-x64/bin/whale_tests.exe --filter stream
```

Evidence from the final tree (2026-11-03 UTC):

```text
--filter audio_stream : 8 tests, 0 failures (3 consecutive runs; 8/8 each)
--filter stream       : 18 tests, 0 failures
--filter audio        : 75 tests, 0 failures
--filter behavior     : 3 tests, 0 failures
--filter ai           : 155 tests, 0 failures
```

Regression coverage:

- `audio_stream_published_frames_are_immutable` — fills the ring, lets the
  producer block, snapshots every visible frame, frees two chunks, then requires
  all snapshotted frames to be bit-identical. Under the old crossfade the 480
  frames before the next chunk start changed.
- `audio_stream_crossfade_is_applied_before_publish` — deterministic (prefill
  only, no worker) check that chunk 1's first 480 frames equal
  `raw(f-480)*(1-i/480) + raw(f)*(i/480)` from the consumer's point of view.
- `audio_stream_concurrent_peek_stress` — producer thread, consumer thread
  peeking and publishing read, two observer threads touching the published
  indices, stalls (full ring), drains (underrun), wrap-around, and a re-peek of
  visible frames to catch rewrites. Every accepted frame must be finite and
  satisfy `left == -right` (the source is written stereo anti-correlated, so a
  torn pair fails).
- `audio_stream_sample_rate_mismatch` — 44.1 kHz source decoded at the 48 kHz
  device rate, finite and non-silent.
- `audio_stream_seek_underrun_and_restart` — consumer-driven seek, drain, stop,
  restart, and `read <= write` after the refill.
- `audio_stream_mixer_seek_resumes` — with the worker stopped, a pending seek
  must hold `read_frame_ == 2000` for six blocks (deterministic cursor-freeze
  check); then the worker applies it, playback resumes, a forward seek to 96000
  refills, and the read index catches up.

### TSAN note

TSAN is not available on this host. The toolchain is
`clang version 23.1.4`, target `x86_64-pc-windows-msvc`
(`C:\Program Files\LLVM\bin\clang++.exe`). `C:\Program Files\LLVM\lib\clang\23\lib\windows`
ships ASan, UBSan and fuzzer runtimes but no `clang_rt.tsan-*` library, and
upstream ThreadSanitizer does not support the MSVC ABI on Windows. The project's
`WHALE_SANITIZE` option is ASan + UBSan only and cannot detect data races. The
race was therefore closed by construction (no published writes, explicit
release/acquire pairs) and pinned with deterministic window tests plus the
threaded stress test above; a Linux/TSAN run remains a follow-up if CI adds it.

## Cost

- Memory: +3840 bytes of crossfade history per active `StreamSource`
  (max 8 streams by `kAudioMaxStreams`, so +30 KiB worst case). The ring itself
  is unchanged.
- Producer: one 3840-byte stack snapshot and one history copy per chunk. At
  1024 frames per chunk and 48 kHz that is one copy every 21.3 ms; the copy is
  ~3.8 KiB (~180 KiB/s per stream), negligible against decode.
- Consumer: `peek()` is unchanged apart from the acquire load it already
  needed; still two `f32` loads and the two index checks. `set_read_frame` is a
  single release store. No allocation, lock, syscall, or logging is added to
  the audio path.
- Producer backoff is unchanged in spirit (2 ms full, 1 ms idle, 5 ms EOF).

## Resources read

Read-only reference trees; no code, headers or comments were copied.

| Path | Lines | Contract learned |
|---|---|---|
| `resources/godot/servers/audio/audio_rb_resampler.h` | 40-58, 78-114, 117-172 | Bounded ring with separate published read/write positions (`SafeNumeric`); writer writes frames and publishes `rb_write_pos` once; reader space/writer space derived from the two indices. Confirms the separate-published-index model. |
| `resources/godot/servers/audio/audio_driver.h` | 58, 100-101 | `audio_server_process` is the driver-thread mix entry; `lock`/`unlock` exist for the non-realtime side. Confirms the callback is the consumer. |
| `resources/godot/servers/audio/audio_server.h` | 150-160 | Playback state is atomically replaced cross-thread; a small lookahead buffer holds the last mixed frames for fades. Inspired the private-history fade and the "no cross-thread object mutation" rule. |
| `resources/godot/servers/audio/audio_server.cpp` | 219-224 | The mixer copies the last mixed frames into its own lookahead after mixing, instead of reading back shared output. |
| `resources/WickedEngine/WickedEngine/wiAudio.cpp` | 126-127, 546-552 | Sample rate is capped/clamped for device compatibility; a platform buffer is filled, `Unlock()`ed and then submitted with `SetCurrentLength`, never mutated while playing. Confirms the "write then publish" hand-off. |
| `resources/UnrealEngine/Engine/Source/Runtime/AudioMixer/Private/AudioMixerSourceBuffer.h` | 14, 20-29 | `MAX_BUFFERS_QUEUED = 3` and `GetNextBuffer` describe a bounded queue of source buffers consumed by the mixer; the mixer does not rewrite a buffer that has been handed over. Contract only; no code copied. |
| `docs/design/clean-room-policy.md` | Rules 1-4 | No copying of code/comments/layouts; public permissive references and behavior specs only. |
| `docs/design/naming.md` | Name map | Audio feature naming (`Cadence`); the stream ring is not a named benchmark feature. |

## Follow-ups

1. **Loop-boundary discontinuity.** The crossfade history is reset on seek but
   a loop re-seek inside `thread_main` keeps the history from the end of the
   file. For a seamless loop the tail and head should be crossfaded explicitly;
   the current behaviour is finite and race-free but can click at the loop
   point.
2. **Chunk-granular seek.** A seek discards up to one decoded chunk and the
   mixer renders silence for the seek span. A sample-accurate seek would decode
   from `target` and publish exactly from `target`; the ring already supports it
   but the producer waits for the worker iteration.
3. **Sample-rate mismatch loop length.** The decoder resamples to 48 kHz, but
   `loop_begin/loop_end` come from the source-rate `AudioClip::frames()`. Looping
   a 44.1 kHz stream therefore cuts the loop short. Resolve loop frames in the
   decoder's output rate at `open()`.
4. **Single consumer.** `peek()`/`set_read_frame()` are documented as
   audio-thread-only. A second reader would need a hazard/epoch mechanism
   because a stale `read_frame_` snapshot could name a recycled slot.
5. **Linux/TSAN.** Add a `linux-tsan` CI job once a TSan runtime is available;
   no new atomics were added, but the producer/consumer edges should be
   machine-checked.
