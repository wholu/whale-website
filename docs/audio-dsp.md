---
title: "Audio DSP Graph (M31)"
---
# Audio DSP Graph (M31)

Status: implemented. Owner: audio. Scope: `engine/audio`, `tests/unit/audio`.

M31 moves audio from a flat five-bus mixer to a deterministic bus graph with
send/return routing, per-bus effect chains, a spatial attenuation/occlusion
layer, and explicit voice virtualization. It is the audio half of roadmap P4

## Graph model

The graph always has eight fixed buses, so the audio callback never allocates:

| Index | Bus | Role |
|---|---|---|
| 0 | Master | final fader, master effect chain, soft clip after the graph |
| 1 | Music | authored `AudioBus::Music` |
| 2 | SFX | authored `AudioBus::SFX` |
| 3 | UI | authored `AudioBus::UI` |
| 4 | Ambient | authored `AudioBus::Ambient` (ambience) |
| 5 | Voice | authored `AudioBus::Voice` |
| 6 | Reverb return | internal wet-only Freeverb return |
| 7 | Delay return | internal wet-only delay return |

`audio_bus_graph_index(AudioBus)` maps the authored enum to indices 1-5 without
changing serialized data. Buses 6 and 7 are return targets, not authored buses.

Edges are *downstream*: a child bus feeds its parent, and a send feeds its target.
Both edge kinds participate in the topological sort. The order is rebuilt on
every topology edit with a Kahn sort that always picks the lowest ready index,
which makes processing deterministic across runs and machines. The master bus is
a sink and is processed last.

Cycle rejection: `set_bus_parent` and `set_bus_send` apply the candidate edge,
rebuild the order, and revert the edge if the new graph is cyclic. The previous
order stays valid. Self-parent and self-send are rejected outright.

Mixing per block:

1. `begin_block` clears every bus buffer.
2. Voices render into their bus input (`AudioBus` mapping) and, if their
   per-voice send level is non-zero, into the bus's send target pre-fader.
3. `process` walks the topological order. For each bus:
   - run the effect chain in place;
   - apply the effective fader (gain, mute, solo);
   - measure the post-fader peak;
   - add the signal to the parent bus and, if configured, to the send target
     at the post-fader send level.
4. The master buffer is soft-clipped into the device buffer.

Solo semantics: when any bus is soloed, a bus is audible only if it is soloed or
is an ancestor of a soloed bus. The master is therefore still audible when a
child is soloed. Mute always wins over solo.

No locks, allocation, file I/O, or logging happens in `process()`. Command
drain, target updates, voice rendering, graph processing, and stats publishing
all use preallocated storage.

## Sends and returns

Two independent send paths exist:

- **Per-voice send** (`AudioPlayParams::send_level`, `set_voice_send`): a
  pre-fader send into the source bus's configured send target. This is the
  classic "throw this source into the reverb" control. It works even when the
  source bus is muted.
- **Per-bus send** (`set_bus_send(bus, target, level)`): post-fader, after the
  bus effect chain. It is the "send the whole bus to a return" control.

`AudioMixer::set_master_send(level)` multiplies both paths: the effective voice
send is `max(authored, zone) * master_send`, and every per-bus send level is
scaled by the same factor. It defaults to 1, is command-ring safe, and 0
suppresses all wet paths while leaving the dry mix unchanged. The bus graph
exposes the same scalar as `AudioBusGraph::set_send_scale`.

Effects that are inserts use their own `wet`/`dry` parameters. A return bus
normally has a wet-only effect (`wet = 1`, `dry = 0`), so the send level is the
only wet control needed. The graph ships with a wet-only reverb on bus 6 and a
wet-only 250 ms delay on bus 7; both are enabled but receive no signal until a
send level is raised.

## DSP nodes

All nodes process stereo interleaved `f32`, are movable but not copyable, and
are allocation-free after `prepare(sample_rate)`. Every node sanitizes NaN and
infinity to zero and flushes denormals in feedback paths.

| Type | Parameters | Notes |
|---|---|---|
| Gain | `gain_db` | linear gain from -96 to +24 dB |
| Eq3 | `eq_low_gain_db`, `eq_mid_gain_db`, `eq_high_gain_db`, `eq_low_hz`, `eq_mid_hz`, `eq_high_hz`, `eq_q` | RBJ low-shelf, peaking, high-shelf biquads in series; cutoff clamped below Nyquist |
| Compressor | `threshold_db`, `ratio`, `attack_ms`, `release_ms`, `makeup_db`, `mix` | stereo-linked peak detector, dB-domain attack/release, `gain_reduction_db()` telemetry |
| Limiter | `ceiling_db`, `limiter_release_ms` | instant attack, exponential release, hard ceiling clamp |
| Reverb | `room_size`, `damping`, `width`, `wet`, `dry` | Freeverb-lite: 8 damped combs + 4 allpasses per channel with stereo spread |
| Delay | `delay_ms`, `feedback`, `wet`, `dry` | stereo ring, up to 2 s, feedback clamped to 0.95 |
| Convolution | `gain_db`, `wet`, `dry`, `pre_delay_ms` + impulse response | direct FIR for short IRs, uniform partitioned FFT for longer ones; mono or stereo IR, up to 1 s |

Effect chains are per bus, up to `kAudioMaxBusEffects` (4) slots. Chain order is
slot order. `configure_effect` and `clear_effect` are main-thread operations
because they size reverb/delay buffers; do not call them while `process()` is
running. Gain/mute/solo/send edits can go through the mixer command ring and are
applied on the audio thread.

The Cadence graph also ships a `synth` node (`AudioSynth`) with sine/saw/noise
voicing, a linear ADSR, gain smoothing, a one-pole per-voice low-pass and a global
pitch bend, and a hard 16-voice cap. It is a graph
node, not a bus effect; `docs/audio-spatial.md` lists its parameters and the
deterministic steal policy.

## Spatial layer

`AudioAttenuationCurve` offers three distance models:

- **Inverse** (legacy): `ref / (ref + rolloff * (distance - ref))`, clamped to
  zero at `max_distance`.
- **Linear**: `1 - (distance - ref) / (max_distance - ref)`.
- **Logarithmic**: `1 - log10(1 + 9t)` where `t` is the normalized distance in
  `[0, 1]`; reaches exactly zero at `max_distance`.

`max_distance <= ref_distance` disables the cutoff for the normalized curves,
matching the legacy inverse behavior.

Occlusion is a plain input factor in `[0, 1]` (`AudioPlayParams::occlusion`,
`set_occlusion`). It does not query physics or scene queries. Occlusion maps to a
one-pole low-pass cutoff from 20 kHz (open) to about 700 Hz (fully occluded),
`occlusion_cutoff_hz`. The rear-speaker LPF from M15 still applies when enabled;
the lower of the two cutoffs wins.

### Reusable spatial source

`engine/audio/include/whale/audio/AudioSpatial.h` provides `AudioSpatialSource`
for callers that want the distance/pan/air/occlusion math without a mixer voice.
It owns listener-relative state and copies a caller-supplied list of sphere or
box `AudioOccluder` primitives; no renderer or physics header is included.
Occlusion measures the traversal thickness of the listener-to-source segment
through every primitive, turns it into an optical depth with the primitive's
material preset (a per-meter high-frequency loss and a per-meter broadband
level loss), and smooths the resulting factor and the broadband loss with
independent 0.04 s attack / 0.18 s release one-poles. The smoothed factor
drives the shared `occlusion_cutoff_hz` low-pass and the gain (-9 dB from the
config at full occlusion, minus the smoothed material level loss).
`docs/audio-spatial.md` documents the exact curves and the test evidence.

### HRTF-lite

`AudioPlayParams::hrtf` (and `AudioSourceComponent::hrtf`) switches a mono
spatial voice to `AudioHrtfLite`. It is a compact binaural model, not a measured
HRIR set:

- ITD from the Woodworth approximation, up to 0.65 ms at hard left/right;
- contralateral head-shadow gain and one-pole low-pass;
- a 6.5-8 kHz pinna peak/notch driven by elevation;
- -3 dB per ear for a centred source, matching the equal-power panner.

Direction is sampled once per render block. Stereo clips are still forced 2D and
ignore HRTF. `AudioStatsSnapshot::hrtf_voices` reports the number of real HRTF
voices. `AudioMixer::set_hrtf(source, enabled)` changes the mode at runtime.

### Baked modeled HRIR dataset

`assets/hrir/model_v1/` ships a **modeled, not measured** HRIR dataset: 72
directions (24 azimuths x 3 elevations), each with four 16-bit mono WAVs
(LL/LR/RL/RR) at 48 kHz with 256-tap IRs, plus a `manifest.json` declaring
`"provenance": "modeled"`. `whale::load_hrir_manifest` parses it with a
self-contained strict JSON reader; `AudioHrirDataset::set_nearest` installs the
nearest direction into `AudioConvolutionStereo` using the engine's existing WAV
load rules. The loader rejects `"measured"` provenance, non-finite angles and
WAV paths containing `..` or absolute components, so no third-party or measured
dataset can be ingested through it. Baked Resonance/SADIE assets were
only a read-only workflow reference; none of their data is redistributed. The
default mixer still uses `AudioHrtfLite`, so the dataset is opt-in. Regenerate it
with `whale_hrir_bake assets/hrir/model_v1` (see the directory README).

### Convolution

`AudioConvolution` has two deterministic paths selected by impulse-response
length:

- **Direct FIR, zero latency**: responses up to
  `kAudioConvolutionDirectMaxFrames` (256 frames, 5.33 ms at 48 kHz). A unit
  delta reproduces the input exactly; this is the path used by short authored
  early-reflection and click IRs.
- **Uniform partitioned overlap-save**: longer responses, split into 256-tap
  partitions. The FFT size is 512 and the hop is 256 frames; every partition is
  transformed once at upload and the input history is a frequency-domain delay
  line. This path reports 256 frames (5.33 ms at 48 kHz) of latency.

Both paths are allocation-free after `prepare()`/`set_impulse_response()`. The
hard cap is `kAudioConvolutionMaxIrFrames` (48000 frames, one second at 48 kHz);
longer or empty responses are rejected and clear the engine, so callers render
dry instead of a stale tail. Mono IRs feed both input channels; stereo IRs
convolve each channel with its matching IR channel. The engine does not
auto-normalize the IR: a delta response is unity gain and the `gain_db` control
is the explicit level trim.

At the 1 s cap the retained convolution storage is about 1.7 MiB (IR copy,
partition spectra, frequency-domain delay line, FFT scratch, and history). The
pre-delay ring adds about 94 KiB at 48 kHz. This is a fixed bound; process()
never grows it. The figure is per engine: every graph voice owns its own
`AudioDspNode` and IR copy, so a 64-voice graph with a 1 s stereo IR costs on the
order of 150 MB and 64 independent partitioned MAC streams. There is no shared
IR cache yet; `convolution_allocated_bytes()` omits the interleaved IR copy.

`AudioDspType::Convolution` wraps the same engine on bus effect slots. Its
`pre_delay_ms` control is clamped to 250 ms, quantized to whole frames, and
glided to a new value with a 20 ms one-pole; `wet`, `dry` and `gain_db` glide
over 5 ms. Pre-delay is applied before convolution, so the wet path is
`pre_delay_ms + engine latency` and the dry path stays immediate. Use
`wet = 1, dry = 0` on a reverb return, where the latency is not audible and the
dry path cannot comb with the wet path.

Configure the IR on the main thread with
`AudioDspNode::set_impulse_response` (or call it before `prepare`). The node
remembers the rate the IR was authored at and resamples it linearly when
`prepare` sees a different device rate, so a 100 ms tap stays at 100 ms instead
of becoming 50 ms or 200 ms. An over-long resampled IR is dropped to dry.
`AudioConvolution::process` reads its input before writing the output, so an
in-place caller (`input == output`) is safe on both the direct and partitioned
paths. `AudioConvolution` can also be used directly for offline analysis.

### Hot-swapping a room

`AudioConvolutionBlend` (header `whale/audio/AudioConvolutionBlend.h`) hosts two
`AudioConvolution` engines and switches the room under a running signal without
a click. The contract is deliberately narrow: prepare once, publish responses
from the main thread, call `process` from the audio thread.

| Call | Thread | Meaning |
|---|---|---|
| `prepare(rate, settings)` | main, once | allocates both engines, the fade scratch and the alignment delay lines; nothing is allocated afterwards |
| `publish_impulse_response(samples, frames, channels)` | main | queues a response for the *inactive* engine and arms the fade; returns `false` while a fade is in flight or the response is invalid |
| `publish_dry()` | main | same, but the incoming side carries no response, so the output fades to silence |
| `process(in, out, frames, channel)` | audio | mixes the two engines with an equal-power fade |

The interesting part is what a naive two-engine host gets wrong, so each of
these is a test in `tests/unit/audio/test_audio_convolution_blend.cpp`:

- **Equal-power, not linear.** The two wet signals are unrelated as far as phase
  is concerned, so the gains are `cos(πp/2)` and `sin(πp/2)`; a linear pair dips
  about 3 dB in the middle of the fade and is audible as a hole.
- **Latency alignment, primed from history.** A one-frame response convolves
  directly (zero latency) while a long one is partitioned (one block). Mixing
  them unaligned jumps the wet signal by a block and combs with itself, so each
  side is delayed by `max(latency) - its own` - and the delay stays in place
  while idle, because a delay that starts at the fade would emit its first block
  of silence and step exactly like a hard cut. The delay line is primed from a
  ring of each engine's own output, so its first sample is what that engine
  produced `delay` frames ago.
- **No alignment against silence.** A side with no response has a nominal
  latency but no signal; delaying the live side to match it would step the wet
  signal the moment the fade begins. `latency_frames()` reports the slower of the
  two only while both carry a response.
- **Energy normalization.** With `normalize_energy`, each published response is
  scaled to unit energy before it is handed over, so swapping a small room for a
  large one changes the space and not the level; `normalization_gain()` reports
  the factor for logging.
- **Poisons are refused, not averaged.** Empty, over-long, more-than-two-channel,
  and all-zero (with normalization on) responses are rejected and the response on
  air is untouched. Non-finite samples inside an otherwise valid response are
  sanitised to zero rather than rejecting the room.
- **The fade path allocates nothing.** `audio_convolution_allocation_count()` is
  unchanged across a fade, which is why the scratch, the fade counters and the
  delay lines all live in `prepare`.

### Convolution reverb graph node

The Cadence graph exposes `convolution_reverb`:

| Port | Direction | Type |
|---|---|---|
| `in` | input | audio |
| `out` | output | audio |

| Parameter | Default | Range | Meaning |
|---|---|---|---|
| `mix` | 1.0 | 0..1 | wet amount; dry is `1 - mix` |
| `pre_delay_ms` | 0 | 0..250 | wet pre-delay before convolution |
| `gain_db` | 0 | -96..24 | wet-path level |
| `bypass` | 0 | 0..1 | >= 0.5 fades to exact dry |

The IR is the node's `node_sample` URI, resolved through the existing
`GraphSampleLibrary` / `AudioClip` asset path: load the WAV (or any clip the
audio decoder accepts) with `AudioClip::load_resident`, then register it with
`GraphRuntime::set_sample(uri, clip)`. There is no second IR asset format. The
clip is expected at the graph sample rate; a different clip rate is linearly
resampled on the main thread while the voice is prepared. Missing, empty,
non-resident, over-long, or otherwise invalid IRs leave the node in dry mode and
never emit NaN. The node is deterministic for a fixed IR, input block sequence,
and seed; `tests/unit/audio/test_audio_convolution_reverb.cpp` asserts repeated
renders hash identically.

A semantic difference from `reverb_send`: `reverb_send` is a wet-only Freeverb
send, while `convolution_reverb` is a general insert. On a send/return bus use
`mix = 1`. A fractional insert mix with a long IR is **not time-aligned**: the
dry path is immediate while the wet path is delayed by the pre-delay plus the
256-frame partitioned latency, so the two paths comb (the first notch is near
93.75 Hz at 48 kHz). The engine does not add a dry-path delay. Use `mix = 1` on
a return, or keep the IR in direct mode (<=256 frames) for aligned inserts.
Bypass now short-circuits the convolution: the node copies the input to the output,
resets the tail once on the transition, and does no FFT/MAC work while bypassed.
A missing or invalid IR returns **unity dry regardless of `mix`**. This is the
settled contract, not an oversight: a broken return must stay audible even when
the insert was authored fully wet (`mix = 1`, where a `dry = 1 - mix` fallback
would go silent), and the trade-off is that a `mix < 1` insert plays louder
until its IR loads.

### Reverb volumes

`AudioReverbZoneComponent` is an authored sphere or box volume. AudioSystem
selects the enabled, highest-priority zone containing the listener (ties break
on the lower entity index), blends `send_level` with a smoothstep fade across the
`inner_fade` band, and applies it as a global floor on every voice's pre-fader
send (`max(authored send, zone send)`). The selected zone also retunes the wet
Freeverb return (`room_size`, `damping`, `width`) through an audio-thread-safe
`SetReverbParams` command. Zones do not allocate or reconfigure buffers at
runtime.

`AudioSystem::active_reverb_zone()` and `reverb_zone_send()` expose the current
selection for debug UI and tests. A reverb zone is listener-based; per-source
room assignment would need a second zone pass and is not implemented.

### Occlusion traces

`AudioSystem::set_occlusion_world(physics::PhysicsWorld*)` enables listener to
source traces in `PostPhysics`. Each spatial source is tested with three rays
(centre plus both shoulders at 0.15 m) using `AudioOcclusionTraceSettings`
(layer mask, sensor inclusion, maximum distance). The blocked fraction is written
to `AudioPlayParams::occlusion`; `source_occlusion(entity)`,
`occlusion_traces_last_update()`, and `occluded_sources_last_update()` expose the
result. The physics world must outlive the system and be queried between fixed
steps.

The trace measures blockage only, not wall thickness or material. It also
ignores the listener body; place the listener on a camera or query-only entity.
If no world is set the system keeps the authored `occlusion` value.

## Virtualization

The logical voice pool is 128 (`kAudioMaxLogicalVoices`); the real pool defaults
to 64 (`AudioMixerConfig::max_real_voices`). Voice policy is unchanged from M15
and now composes with the graph:

- a new voice takes a free real slot if one exists;
- otherwise the least valuable audible real voice is virtualized (lower
  priority, then lower current amplitude, then farther distance);
- silent/paused voices release real slots eagerly;
- virtual voices are promoted in deterministic order (priority, target gain,
  distance, slot index);
- promotion starts from zero gain and fades to target over 5 ms
  (`kAudioFadeFrames`), so promotion and distance culling do not click;
- a voice beyond `max_distance` gets zero target and releases its real slot.

## Stats

`AudioStatsSnapshot` now exposes:

- `bus_peak_db[5]`: post-fader peak for each authored bus;
- `bus_gain[5]`: effective gain including mute/solo;
- `dsp_ms_last`, `dsp_ms_peak`: time spent inside graph effect processing per
  callback (voice rendering excluded);
- `effect_nodes`: prepared and enabled effect nodes.

Timing stats are diagnostics only. Unit tests never assert wall-clock budgets;
the M28 harness owns performance gates.

## Budgets and limitations

- Maximum 8 buses and 4 effect slots per bus. Deeper trees need a larger
  `kAudioMaxBusGraphBuses` and a matching edit to the fixed arrays.
- One send target per bus. Fan-out sends would need multiple send slots.
- The bus graph is configured single-threaded. In particular,
  `configure_bus_effect` must not race the audio callback.
- Per-bus gain changes are not ramped at the bus fader; voice fades and effect
  wet/dry changes are the click-avoidance mechanisms. Bus mute/solo steps are
  intended for editor and test use, not rapid automation.
- The Freeverb-lite reverb is a stereo algorithm, not a convolution or
  geometric reverb. It has no pre-delay or per-band decay. Use a Convolution
  node on the reverb return for authored impulse responses.
- HRTF-lite is a parametric approximation with one pinna peak and no measured
  HRIR set, near-field model, or per-listener calibration.
- Convolution reverb is CPU-only and mono/stereo. It caps impulse responses at
  one second, does not auto-normalize them, and loads a static resident IR when
  the voice is created: there is no runtime IR streaming or hot swap for that
  path. The separate 2x2 `AudioConvolutionStereo` matrix does support HRTF
  convolution from the baked modeled dataset above; **no measured HRIR set
  ships**. Long IRs still add the partitioned path's 256 frames of latency;
  short IRs are direct and zero-latency.
- Convolution nodes are not partitioned for multi-channel (more than stereo)
  output.
- Reverb zones select by listener only and retune one shared Freeverb return,
  so two zones cannot overlap with independent decay.
- Occlusion traces are centre/head-width rays without thickness, material, or
  portal modelling.
- The limiter has no lookahead, so it limits peaks the moment they arrive; the
  hard clamp is the final guarantee.
- `set_device_info` reprepares the effect nodes for the new sample rate; call it
  from the main thread before starting the device, not concurrently with the
  audio callback.
- Streaming, clip residency, and ECS bridging remain in `AudioMixer`,
  `StreamSource`, and `AudioSystem`; M31 only changes how rendered voices are
  routed and processed.

## Verification

`tests/unit/audio/test_audio_dsp.cpp` covers bus routing, solo/mute, send cycles,
effect chains, compressor gain reduction and makeup, limiter ceiling, reverb tail
decay, delay echo timing, EQ band gains, attenuation curves, occlusion,
virtualization/fade, NaN/denormal safety, and a 100-source stress run that
asserts finite bounded output only.

`tests/unit/audio/test_audio_spatial.cpp` covers `AudioSpatialSource`
attenuation/pan/air, sphere/box occluder segments and smoothing, the master send
multiplier, reverb tail bounds, ADSR/voice stealing, the `synth` graph node, and
a deterministic PCM hash.

`tests/unit/audio/test_audio_advanced.cpp` covers partitioned convolution
against a direct-convolution reference, measured delta and tail behaviour, HRTF
centre/ITD/ILD/elevation cues through both the standalone renderer and the
mixer, reverb-zone selection and serialization, occlusion traces against a real
`PhysicsWorld`, and loose CPU-budget guards for convolution and 64 HRTF voices.

`tests/unit/audio/test_audio_convolution_reverb.cpp` adds the direct-mode delta
and two-tap checks, a partitioned-vs-direct reference comparison, invalid-response
fallback, retained-buffer stability, graph routing, pre-delay, bypass, missing/
over-long IR fallback, clamp/NaN fuzz, and a deterministic PCM hash. The
partitioned reference run measured **9.54e-6** maximum absolute error for a
1200-tap IR over 4096 frames with 333-frame process calls, well inside the
documented 5e-4 tolerance. The budget guards are regression detectors, not
benchmark claims; the M28 harness owns absolute numbers.

## Sources read

The Room A behavior spec is `docs/design/audio-convolution-spec.md`; it was
written retroactively. The implementation therefore did **not** follow the
policy's two-room order, which remains a recorded process deviation. The
reference tree was read for behavior only; the direct FIR and uniform
partitioned overlap-save algorithms come from public DSP practice, and no
reference code, class layout, or comment was copied. The spec exists so a Room B
review can check behavior without reading the reference tree; future changes
informed by the same sources must produce the spec update first. Read-only citations:

| Reference | Lines | What it informed |
|---|---|---|
| `resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Private/ConvolutionReverb.cpp` | 96-143, 248, 339-350, 729-757 | IR upload/resample/deinterleave, default normalization volume, gain matrix setup, block/chunk buffering |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Private/EffectConvolutionReverb.cpp` | 126-164, 168-180, 182-215 | mono/stereo/true-stereo channel routing, target-rate IR length, gain matrix |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Classes/SubmixEffects/SubmixEffectConvolutionReverb.h` | 22-38, 164-174 | normalization/wet/dry/bypass controls, block-size/latency contract |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Private/SubmixEffectConvolutionReverb.cpp` | 90-97, 116-123, 150-163 | settings conversion, wet/dry mix, 256/512/1024 block options |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Classes/SourceEffects/SourceEffectConvolutionReverb.h` | 22-38, 115-121, 128-130 | source-effect wet/dry/bypass and IR assignment |
| `docs/design/clean-room-policy.md` | 13-24 | never copy code/layout; provenance requirement |
| `docs/design/naming.md` | 9-20 | no reference-engine feature names |

A tree search found no Godot or O3DE audio convolution implementation. The only
`ConvolvedCubemap` hit is an O3DE image-processing preset
(`resources/o3de/Gems/Atom/Asset/ImageProcessingAtom/Assets/Config/ConvolvedCubemap.preset`),
unrelated to audio. Unlike the reference's per-IR normalization volume
(default -24 dB at `ConvolutionReverb.cpp:248`), this implementation deliberately
does not auto-normalize: a unit delta IR is unity gain and `gain_db` is the
explicit trim.
