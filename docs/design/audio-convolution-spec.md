---
title: "Room A behavior spec: authored-IR convolution reverb"
---
# Room A behavior spec: authored-IR convolution reverb

Status: retroactive design record. Owner: audio. Last updated: 2026-11-05.

This is the Room A (behavior) specification for the convolution reverb shipped in
`engine/audio`. It was written after the implementation, which is a process
deviation recorded in `docs/known-gaps.md`; the implementation is not claimed to
have followed the two-room order. The purpose of this file is to state the
required behavior independently of any reference implementation so a Room B
implementation can be checked against it.

## 1. Source basis

The algorithm is public DSP practice:

- direct FIR for short impulse responses;
- uniform partitioned overlap-save convolution for long responses, using a
  radix-2 FFT, a frequency-domain delay line, and overlap-save reconstruction.

The licensed reference tree was read only to cross-check externally visible
behavior (wet/dry controls, IR length expectations, block latency). No reference
code, class layout, identifier, serialized format, or comment was copied. The
public POSIX/Win32 file APIs are used for persistence, unrelated to this spec.

## 2. Required behavior

1. **Input.** A mono or stereo impulse response of at most 48,000 frames per
   channel, at a known sample rate, plus an interleaved mono/stereo input stream
   at the engine rate.
2. **Short IR (<= 256 frames).** Direct convolution. Zero latency. A unit delta
   response reproduces the input exactly (unity gain, no implicit normalization).
3. **Long IR (> 256 frames).** Uniform partitions of 256 taps, FFT size 512,
   overlap-save. The wet path has 256 frames of latency; the dry path is
   immediate. The reported latency must be exact.
4. **Channels.** A mono IR feeds both input channels; a stereo IR convolves each
   input channel with its matching IR channel. No true-stereo matrix.
5. **Invalid IR.** Null, empty, over-long, malformed-channel, or non-resident
   input clears the engine. The caller renders dry; no stale tail survives.
6. **Sample-rate change.** The IR is stored with the rate it was authored at and
   linearly resampled to the new engine rate on prepare. An over-long resampled
   IR is dropped to dry. Reinterpreting taps at a new rate is not allowed.
7. **Controls.** Wet, dry, gain (dB), pre-delay (0..250 ms, whole frames, glided),
   and bypass. Bypass outputs exact dry and performs no convolution work.
   Smoothing must not click.
8. **Fallback semantics.** With no valid IR, a bus/graph effect returns unity dry
   regardless of mix (a broken return stays audible); the authored wet amount is
   not applied in that fallback.
9. **Realtime contract.** After prepare/IR upload, `process()` performs no heap
   allocation, locking, file I/O, or logging. All buffers are pre-sized and
   bounded. Retained storage at the cap is about 1.7 MiB per engine plus the
   pre-delay ring; graph voices duplicate it (no shared cache yet).
10. **Determinism.** For a fixed IR, input block sequence, rate, and parameters,
    the output is bit-identical across runs. NaN/Inf inputs and parameters must
    be clamped or sanitized to finite values.
11. **In-place safety.** `process(input, output)` with `input == output` must
    produce the same result as separate buffers on both paths.
12. **Persistence.** The IR is loaded through the existing audio asset path; this
    spec adds no second asset format.

## 3. Explicit non-goals

Runtime IR streaming/hot swap/crossfade, HRTF convolution, true-stereo, per-band
or geometric reverb, automatic IR normalization, and a shared per-clip IR cache
are not part of this contract. They are listed in `docs/known-gaps.md`.
