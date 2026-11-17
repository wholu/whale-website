---
title: "Audio (M15)"
---
# Audio (M15)

`engine/audio` is a graphics-independent module that owns the device boundary,
the voice mixer, clip loading/streaming, and the ECS bridge. It depends on
`whale_core` and `whale_scene`; neither `rhi` nor `platform` is linked. The CMake
target is added unconditionally after `scene`, so audio builds with
`WHALE_BUILD_GRAPHICS=OFF`.

## Dependency

[miniaudio](https://github.com/mackron/miniaudio) 0.11.26 is pinned through
`cmake/AudioDependencies.cmake` and fetched as a single translation unit
compiled as C++. Only `ma_device`, `ma_decoder`, and the built-in WAV/FLAC/OGG
decoders are used. `ma_engine`, `ma_sound`, and `ma_resource_manager` are
explicitly disabled: voice policy, buses, virtualization, spatialization, and
tests are engine code. miniaudio is MIT-0 / public domain; OGG decoding uses
the bundled stb_vorbis (public domain / MIT). See `THIRD_PARTY_NOTICES.txt`.

No SDL audio subsystem is initialized.

## Device

Canonical format is **float32, stereo, 48 000 Hz interleaved** at the mixer
boundary. The default device config is a 480-frame period (10 ms) with three
periods (~30 ms nominal latency). `AudioDeviceConfig` exposes the period and
period count for competitive presets; never go below two periods.

`create_audio_device` selects miniaudio unless `config.null_backend` is set.
Initialization retries with the native endpoint rate, then four periods, then
both. If hardware still fails and `allow_null_fallback` is true, it logs once
and returns the null backend. The mixer is told the actual endpoint rate and
period so stats remain truthful; miniaudio converts to the hardware rate.

```cpp
whale::AudioMixer mixer;
whale::AudioDeviceConfig config;
config.period_frames = 480;
config.periods = 3;
config.null_backend = false; // true for CI / --audio-null
auto device = whale::create_audio_device(mixer, config);
device->start();
```

Device notifications (`stopped`, `rerouted`, interruption) set an atomic flag.
The main thread polls `consume_device_lost()`, stops the device, and calls
`restart()`. The callback never reopens a device. Restarting preserves mixer
voices and fades them back in over 5 ms.

### Null and offline backends

`NullAudioDevice` uses no thread and no hardware. `start()` advances a
simulated state; `render_offline(frames, out)` runs exactly `frames` through
the mixer, producing bit-identical output for the same command sequence. The
test suite uses this path, and applications should expose `--audio-null` as a
shortcut to `AudioDeviceConfig::null_backend = true`.

The real miniaudio backend is compiled, linked, and initialized through the
same interface. It was verified by build only for M15 (no hardware endpoint
loss test was run in this environment); endpoint loss is covered by the null
device state machine.

### Shutdown order

1. Stop gameplay command submission.
2. `device->stop()`.
3. Join decoder threads (`AudioSystem::shutdown()` / `StreamSource::join`).
4. Destroy the mixer and clip store.
5. Shut down the window/platform layer (`SDL_Quit` when applicable).

Never tear the device down after `SDL_Quit`.

## Mixer graph

```
Source voice (mono/stereo, resident or stream)
  -> gain (clip * distance * user) -> equal-power pan -> optional rear LPF
  -> bus (Music | SFX | UI | Ambient | Voice)
  -> per-bus effects -> bus fader -> master (or send/return)
  -> master effects -> master gain -> cubic soft clip -> device
```

In M15 bus gains are fixed linear gains with no sends. The later M31 bus graph
adds per-voice/pre-fader and per-bus/post-fader sends, an internal reverb return,
a delay return, and per-bus effect chains; see `docs/audio-dsp.md` and
`docs/audio-spatial.md`. `AudioMixer::set_master_send` scales all voice sends
without changing the dry path. Master multiplies all buses. All gain changes are
block-ramped over 5 ms (240 frames at 48 kHz); start, stop, pause, and resume use
the same ramp.

Attenuation for distance `d`:

```
d <= ref_distance                          -> 1
d >= max_distance (when max > ref)         -> 0 (voice becomes virtual)
otherwise                                  -> ref / (ref + rolloff * (d - ref))
```

Equal-power pan from azimuth:

```
right = normalize(cross(listener_forward, listener_up))
theta = atan2(dot(dir, right), abs(dot(dir, forward)))
gl = cos(pi/4 + theta/2)
gr = sin(pi/4 + theta/2)
```

Mono spatial sources use the pan gains. Stereo assets are forced 2D and apply
gain to both channels. 2D mono uses the same -3 dB per-channel level as a
centered 3D source (`0.7071` each). Rear sources fold toward the side axis
(`abs(front)`) so the equal-power formula never produces negative gains; there
is no HRTF, occlusion, elevation filter, or reverb in M15. `config.rear_lpf`
can enable a one-pole low-pass approximation for rear sources.

Doppler uses the relative radial velocity:

```
radial = dot(emitter_velocity - listener_velocity, normalize(emitter - listener))
rate = clamp(343 / (343 + radial), 0.5, 2) * pitch
```

Positive radial velocity (receding) lowers pitch. The same fractional cursor
implements pitch and Doppler with linear interpolation, so resident clips are
sample-accurate.

Master output is summed from five bus buffers, soft-clipped with
`x - x^3/3` (bounded to +/-2/3 for |x|>=1), then denormals and NaNs are
flushed once per block. There is no dither on float output.

### Voices, virtualization, stealing

The pool holds 128 logical voices, of which at most 64 are real (rendered).
100+ sources are supported. A source beyond the real capacity stays alive as a
virtual voice: it keeps its position, state, and loop cursor, but renders no
samples. When a real slot frees, the highest-priority/quietest/farthest virtual
voices are promoted deterministically. Logical slots are only reclaimed when
the 128-slot pool is exhausted; then the quietest/lowest-priority/farthest
voice is reused. Global stop/pause/seek and user gains are honored for virtual
voices.

## Assets and streaming

Accepted formats: **WAV** (PCM 16/24/32 and float32), **OGG Vorbis**, **FLAC**.
MP3 is intentionally not enabled. Decoding is always to float32 at 48 kHz;
mono assets stay mono and remain spatializable, stereo is forced 2D, and more
than two channels is rejected.

`AudioClipStore` is main-thread only:

- `Resident`: whole PCM in RAM; sample-accurate seek and loop. Default for
  clips up to 5 s and 8 MiB.
- `Stream`: metadata only; `StreamSource` runs one decoder thread per active
  stream (maximum 8) into a 4 x 1024-frame ring. Playback is chunk-granular
  with a 10 ms crossfade at chunk boundaries and loop re-seek.
- Resident budget: 32 MiB total, 8 MiB per clip. Exhaustion logs and refuses
  the load; clips are never freed from the callback and stay alive until the
  store is destroyed. `RetireClip` exists and reports `ClipRetired` after the
  last voice fades, but M15 keeps resident clips cached.
- Stream seek is coarse and may render up to one chunk of silence while the
  decoder re-seeks. Resident seek is exact.

## ECS integration

Components live in `engine/scene/include/whale/scene/AudioComponents.h` and are
registered in `register_scene_components` with serializers:

- `AudioSourceComponent`: clip URI, bus, gain dB, pitch, loop,
  `play_on_awake`, spatial flag, reference/max distance, rolloff, authored cone
  fields (not applied in M15), start offset, HRTF flag, and runtime state/voice
  (runtime fields are not serialized).
- `AudioListenerComponent`: gain dB, priority, active. One listener wins by
  highest priority, then lowest entity index. Put it on the camera entity. For
  a non-ECS camera call `AudioSystem::set_listener(position, forward, up,
  velocity)` after camera update.
- `AudioReverbZoneComponent`: sphere/box volume, `inner_fade`, `send_level`,
  Freeverb room/damping/width, priority, enabled. The listener selects the
  highest-priority containing zone; the send is a floor on every voice's
  pre-fader reverb send. See `docs/audio-dsp.md`.

`register_audio_system(scene, system)` adds `AudioSystem` to
`SystemStage::PostPhysics`. It resolves dirty transforms, snapshots positions,
derives velocity from `RigidBodyComponent` (`curr - prev` over the fixed step;
sleeping bodies have zero velocity) or from the previous snapshot for
non-physics entities, pushes commands, and drains events back into the
component's runtime state. Destroyed entities are detected by the next update
(missing/invalid component), which enqueues `Stop`; no second
`Registry` destroy hook is installed.

Do not run audio in `FrameStart` (stale transforms) or after extraction.

## Threading

```
main thread                         audio callback
-----------                         --------------
scene update                        drain <=256 commands
  build AudioCommand[]      ---->   update targets, render block
  push command ring                 push VoiceEnded / Stats
  drain event ring          <----
```

`SpscRing<T, N>` is a fixed power-of-two array with cache-line-separated
acquire/release indices. Commands and events are trivially copyable PODs: no
strings, `std::function`, `shared_ptr`, mutex, allocation, file I/O, or logging
on the callback path. A full command ring drops commands and increments
`dropped_commands()`; the main thread logs once rather than blocking.

Stream decoder threads are the only other producers of audio data; they write
PCM into their own SPSC ring and never touch the mixer.

## Debug and stats

`AudioStatsSnapshot` is published once per callback and read by the editor:

- logical/real/virtual/active voices
- cumulative underruns
- frames rendered
- callback ms last / p50 / p99 / peak (wall clock; p99 includes scheduler noise
  in debug CI)
- per-bus peak dB and gain
- resident/stream bytes, device rate, period, device-lost flag

Debug visualization (listener-to-source lines, distance circles, cone arcs,
labels) is expected to use the existing debug-draw path; M15 exposes the data
through `AudioSystem::stats()` and the component side table rather than
adding a renderer dependency.

## Tests

Graphics-independent tests live in `tests/unit/audio/`:

- `test_audio_mixer.cpp`: attenuation/pan/Doppler/soft-clip math, play/stop,
  pause/resume, loop, exact resident seek, 3D pan vs distance, buses/master,
  stereo forced 2D, click-free start/stop, 100-source offline stress.
- `test_audio_commands.cpp`: SPSC ring order/wrap and a two-thread stress,
  command-ring backpressure, event ordering, clip retirement.
- `test_audio_assets.cpp`: generated WAV decode/probe, stereo, >2ch rejection,
  store cache/budget, stream decode/loop, mixer streaming, auto storage,
  component serialization round-trip.
- `test_audio_device_loss.cpp`: null device lifecycle and latency, device
  loss/restart with preserved voices, null factory, ECS source/listener
  integration, external listener, destroy path.
- `test_audio_spatial.cpp`: spatial attenuation/pan/air, caller-supplied sphere
  and box occlusion with smoothing, bounded reverb tail, ADSR and deterministic
  voice stealing, `synth` graph output, master-send parity, NaN guards, PCM hash.
- `test_audio_convolution_reverb.cpp`: direct delta/two-tap convolution,
  partitioned-vs-direct reference error, invalid-response dry fallback,
  retained-buffer stability, the `convolution_reverb` graph node (routing,
  pre-delay, bypass, missing/over-long IR, clamp/NaN fuzz), and a deterministic
  PCM hash.

Run with:

```
cmake --preset windows-x64 -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF
cmake --build --preset windows-x64
ctest --preset windows-x64 --output-on-failure
```

## Cadence cues (AU1)

`docs/audio-cadence.md` describes the AU1 cue layer: layered `Cadence` cue
assets, weighted random/sequence containers, parameter bindings with
attack/release, custom attenuation curves, and hierarchical sound classes. It
sits above this mixer and drives ordinary voices through
`CadencePlayer::update`; the M15 mixer contract above is unchanged.

## Cadence audio graph (A1)

`docs/cadence.md` describes **Cadence**, the typed audio-rate graph layered on
the same mixer boundary. It compiles authored node graphs into a flat
allocation-free plan, carries audio, control and trigger ports, smooths graph
parameters through lock-free buses, and pools voices in `engine/audio/graph`.
The graph also provides `convolution_reverb`, which convolves an authored
impulse response loaded through the normal audio clip path (`node_sample` plus
`GraphRuntime::set_sample`) and supports mix, pre-delay, gain, and bypass. See
`docs/audio-dsp.md` for the IR limits and fallback rules.
The offline sample uses `--cadence`, `--cadence-graph <file>` and
`--cadence-debug`; it never opens an audio device.

## M15 limitations

This section records the original M15 scope. Later layers supersede several
items: M31 (`docs/audio-dsp.md`) adds HRTF-lite, the bus graph, sends/returns,
reverb/delay/convolution effects, virtualization, and physics-based occlusion
traces; `docs/audio-spatial.md` adds `AudioSpatialSource`, caller-supplied
occluder tests, the master send multiplier, and the `synth` graph node.

- Stereo only; 5.1 via miniaudio's channel converter is a later task.
- Cone attenuation and elevation filtering remain authored-only.
- Stream loops and seeks are chunk-granular; only resident clips are
  sample-accurate.
- Resident clips are cached until store destruction; LRU eviction is future
  work.
- The real miniaudio endpoint path is build-verified, not hardware-tested in
  this environment.

### Synth resonance (v2, provenance)

`AudioSynthParams::filter_resonance` adds a damped two-pole state-variable path
to the per-voice low-pass; zero keeps the original one-pole coefficient and its
bit-identical output (the PCM hash gate is unchanged). The coefficient and
damping are derived from cutoff and resonance with a stability cap; non-finite
resonance is clamped.

No file under `resources/` was read for this change: a resonant low-pass is a
standard DSP construction, not a behavior borrowed from a licensed engine.
Verification: `audio_synth_filter_resonance_boosts_the_cutoff_band` measures a
higher RMS at the cutoff with resonance 0.9 than with the v1 path, and the
existing PCM-hash / cutoff-bypass / no-step gates still pass (18/18 audio
spatial tests).

### IR from file (provenance)

`set_impulse_response_file()` reuses the project's own `AudioClip::load_resident`
decoder and the existing `set_impulse_response()` validation path; no `resources/`
file was read and no licensed behavior was borrowed. Linear resampling and the
one-second frame cap come from the documented engine contract. Verification:
`audio_convolution_ir_loads_from_wav_file` loads a WAV, checks frames/channels,
compares processed output with a reference convolution built from the decoded
IR, and verifies a failed load clears the engine (17/17 convolution tests pass,
headless).

### True-stereo matrix (provenance)

No `resources/` file was read: a 2x2 impulse-response matrix is standard signal
processing, not licensed behavior. `AudioConvolutionStereo` composes four ordinary
`AudioConvolution` engines, each with a mono response, as
`out_L = in_L * h_LL + in_R * h_LR` and `out_R = in_L * h_RL + in_R * h_RR`. The
audio thread deinterleaves into reused scratch buffers (no allocation after
`prepare()`), and an unset slot renders silence for that cross-path.
Verification: `audio_stereo_convolution_matrix_routes_channels` uses unit deltas
to prove diagonal routing and both cross-feeds (1.0/0.5 → 1.0/0.5 → 1.5/0.5 →
1.5/1.5); `..._deinterleaves_input` catches feeding interleaved data straight
into a mono engine; `..._realtime_safe` proves zero allocations across 16 passes;
`..._clear_and_invalid` covers slot clearing and invalid input (4/4 tests pass,
release, five consecutive runs). A standalone ASan reproducer ran 200 prepare/set/
process/destroy cycles clean. An early version of the test helper advanced its
block offset in interleaved floats instead of frames, reading one float past the
buffer on the last block; ASan found it and the helper now counts frames.
Measurement (release, 20k x 256-frame blocks, four 1-tap matrix slots): 19.5 ns/frame
(0.005 ms per block), well inside a realtime audio callback; the audio thread
allocates zero times after `prepare()`.

### Background IR streaming (provenance)

`AudioIrStream` combines two existing project pieces — `AudioClip::load_resident`
and `AudioConvolutionBlend`'s crossfade — with a generic worker/mutex handoff. No
`resources/` file was read and no licensed behavior was borrowed. The fade advances
only while `process()` runs, so a caller must pump both `update()` and the audio
callback; `audio_ir_stream_decodes_in_background_and_crossfades` does exactly that
and verifies `wet` plus one completed crossfade. A first version of the test failed
because it pumped only `update()` — fixed by rendering silent blocks in the loop.
