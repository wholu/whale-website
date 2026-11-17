---
title: "Cadence (A1): typed audio graph"
---
# Cadence (A1): typed audio graph

Status: implemented. Owner: audio. Scope: `engine/audio/graph`,
`tests/unit/audio/test_audio_graph.cpp`, `samples/audio-graph`.

A1 adds **Cadence**, an audio-rate node graph above the M15/M31 mixer: typed
audio, control and trigger ports; a compiled execution plan; per-voice
parameter buses with smoothing; deterministic seeded sources; a pooled runtime;
and an offline demo that renders the layered footstep and weapon graphs used by
the gate.

Cadence is the feature name. The module lives under `engine/audio/graph`, the
public include root is `whale/audio/graph`, and the CLI surfaces are `--cadence`,
`--cadence-graph <file>` and `--cadence-debug`. The internal namespace remains
`whale::sgraph`. Benchmark-engine names are not used as feature names; only the
explicit reference citations in [Sources read](#10-sources-read) mention them.
No reference source, node name, serialized layout, or comment was copied.

## 1. Model

```text
GraphAsset
  name
  parameters[]     name, default, min, max, smoothing seconds
  nodes[]          authored name, built-in type, literal params, sample/target
  connections[]    from node.port -> to node.port

GraphProgram        compiled, immutable: dense node indices, Kahn order, slots
GraphInstance       one playing graph: node states, scratch buffers, parameter bus
GraphRuntime        program table, voice pool, command ring, retire ring
```

Ports are one of:

| Type | Payload | Rate |
|---|---|---|
| `Audio` | stereo interleaved `f32` block (2 x 128 frames) | audio |
| `Control` | one scalar per block | control |
| `Trigger` | one `{active, frame}` event per block | event |

Audio buffers are stereo interleaved to match the mixer boundary and avoid a
copy at the graph output. Nodes are fixed-state objects created by a registry
factory; the execution plan calls them in topological order and never allocates
while rendering.

The graph is compiled once on the game thread. `validate()` checks names,
node types, parameter names, sample/target usage, port existence, port type
equality, and single-source inputs. The compiler then builds a deterministic
Kahn order (lowest ready node index first) and rejects cycles. Type mismatches
and duplicate sources are rejected before sorting.

## 2. Nodes

Twenty-three built-ins are registered. Parameter order is part of the contract;
literal parameters are clamped to their declared range at compile time.

| Type | Inputs | Outputs | Parameters | Role |
|---|---|---|---|---|
| `osc_sine` | `freq` control, `sync` trigger | `out` | frequency, amplitude, phase | sine oscillator, Nyquist clamp, sync resets phase |
| `osc_noise` | - | `out` | amplitude, pink, seed | deterministic white/pink noise, independent L/R streams |
| `gain` | `in`, `gain` control (dB) | `out` | gain_db, smoothing_ms | dB gain with sample-based smoothing |
| `vca` | `in`, `gain` control (linear) | `out` | gain, smoothing_ms | linear amplifier used by envelopes |
| `mix` | `in1`..`in4` | `out` | gain1_db..gain4_db | four-input mixer |
| `submix` | `in1`..`in4` | `out` | gain1_db..gain4_db, master_db | grouped bus with master trim |
| `env_adsr` | `trigger`, `release`, `gate` | `out` audio, `level` control, `done` trigger | attack, decay, sustain, release, curve | sample-accurate ADSR |
| `synth` | `gate` control, `note` control, `trigger` trigger | `out` | waveform, gain_db, attack, decay, sustain, release, max_voices, smoothing_ms, filter_cutoff_hz, pitch_bend_semitones | polyphonic sine/saw/noise voice bank with ADSR, a per-voice one-pole low-pass, global pitch bend and deterministic voice stealing |
| `filter_svf` | `in`, `cutoff` control, `resonance` control | `out` | cutoff_hz, resonance, mode | TPT state-variable filter (LP/HP/BP), clamped below Nyquist |
| `delay` | `in` | `out` | time_ms, feedback, wet, dry | interpolated stereo delay, max 2 s |
| `reverb_send` | `in` | `out` | room, damping, width, send, wet | wet-only send into the existing Freeverb-lite DSP node |
| `convolution_reverb` | `in` | `out` | mix, pre_delay_ms, gain_db, bypass + `node_sample` IR | direct/partitioned convolution against an authored clip; dry fallback when the IR is missing or invalid |
| `sample_player` | `play` trigger, `stop` trigger | `out`, `done` trigger | gain_db, pitch, loop, start_seconds | resident clip player with linear interpolation |
| `pitch_shift` | `in` | `out` | semitones, mix, window_ms | two-tap granular pitch shifter |
| `random` | `trigger` | `value` control, `pulse` trigger | min, max, rate_hz, seed | deterministic seeded random control |
| `param_get` | - | `value` control | scale, offset + target parameter | reads a graph parameter |
| `param_set` | `value` control | `value` control | scale, offset + target parameter | writes a graph parameter target |
| `trigger_gate` | `trigger` | `trigger`, `end` trigger, `open` control | interval, length, auto_start | sample-scheduled gate/clock |
| `limiter` | `in` | `out` | ceiling_db, release_ms, input_gain_db | instant-attack, exponential-release ceiling |
| `spatializer` | `in`, `azimuth`, `distance`, `occlusion` | `out` | ref_distance, max_distance, rolloff, gain_db | equal-power pan, inverse attenuation, occlusion low-pass |
| `control_value` | - | `value` control | value | authored control constant |
| `dc` | - | `out` | value | constant audio, used by tests/offsets |
| `graph_out` | `in` | - | - | required single output sink |

`sample_player` clips and `convolution_reverb` impulse responses are resolved
by URI from `GraphSampleLibrary` when a voice is created. `param_get` and
`param_set` resolve their target parameter to a dense index at compile time.
`reverb_send` composes the existing `AudioDspNode` reverb and
`convolution_reverb` composes the existing convolution node, so graph and bus
effects share one algorithm rather than duplicating state.

## 3. Execution

`GraphInstance::render()` accepts any frame count and chunks it to
`max_block_frames` (64 or 128 in The feature). For each block:

1. **Parameter curves.** Every graph parameter reads its atomic target once
   and writes a per-sample curve into a flat scratch array:
   `current += (target - current) * (1 - exp(-1 / (tau * fs)))` per sample.
   The accumulator carries into the next block, so 64- and 128-frame renders
   follow the same exponential. `smoothing_seconds == 0` snaps.
2. **Gather inputs.** Each node input audio slot is zeroed, then source
   outputs are summed into it. Control inputs sum; trigger inputs take the
   first active event. The plan enforces one source per input, so summing is
   only a safety net for future fan-in.
3. **Process in plan order.** Nodes see a `GraphNodeContext` with fixed-size
   pointer arrays, the current parameter curves, their literal params, the
   resolved sample, the voice seed, and `first_block`.
4. **Copy the output sink.** `graph_out.input` is sanitized (NaN/denormal) and
   copied to the instance output. The runtime then sums voices and clamps the
   final mix to [-1, 1].

No step allocates, locks, logs, or touches the filesystem. Node state is
created and prepared before the instance is published to the audio thread.

Determinism rules:

- Kahn order breaks ties on the lowest node index, so the plan does not depend
  on hash order or unrelated file order.
- `GraphRng` is splitmix64 seeded from `voice seed ^ (node index * phi) ^ node
  seed`. Noise, random and sample variation therefore replay identically for a
  given seed and block size.
- Every source advances per sample, not per block. Trigger events carry a
  frame offset, and `trigger_gate` schedules against an absolute sample clock.
- Parameter smoothing is a per-sample one-pole, not a block ramp.

## 4. Runtime and threading

```text
game thread                                  audio thread
-----------                                  ------------
add_program / reload_program (compile)       process()
play -> claim slot, build GraphInstance      drain command ring
set_parameter -> atomic target               render active voices
stop -> command ring                         retire stopped instances
collect -> free retired instances
```

- **Voices.** `GraphRuntime` owns a fixed slot pool (`max_voices`, up to 64).
  A slot is claimed on the game thread, prepared there, and published with a
  `Play` command. `Stop` is a command, so the audio thread never frees. Stopped
  instances go to a 256-entry retire ring and are deleted by `collect()` on
  the game thread. The pool refuses rather than steals when full; the demo
  keeps its schedule below the limit.
- **Parameter updates.** `GraphInstance` stores one `std::atomic<f32>` per
  graph parameter. `set_parameter` clamps to the authored range and stores
  relaxed; the audio thread reads relaxed at the top of a block. This is a
  lock-free game-to-audio path with no queue entry per parameter.
- **Handles.** A voice handle is `{slot, generation}`. A stale handle is
  ignored after slot reuse, so a late gameplay write cannot hit the next
  sound.
- **Hot reload.** `reload_program` compiles a new immutable program and swaps
  the table entry. Active voices keep the old program pointer until they end;
  new voices use the new program. Retired programs stay alive until runtime
  destruction, which keeps the render path free of cross-thread frees. This is
  a "new voices" reload, not a mid-block graph mutation.
- **Gameplay bindings.** `GraphGameplayBindingSet` maps `speed`, `surface`,
  `weapon`, `intensity`, `distance`, `azimuth` and `occlusion` into graph
  parameters with input/output ranges. It writes through the same atomic
  target path.

## 5. Text asset

`.whalegraph` is a line-oriented, deterministic text format. It is deliberately
ours, not a reference-engine format.

```text
whalegraph 1
name "footstep"
parameter "surface" 0 0 3 0.05
node "noise" "osc_noise" 0 0
node_param "noise" "amplitude" 0.55
node "surface_get" "param_get" 0 0
node_target "surface_get" "surface"
connect "noise" "out" "noise_vca" "in"
end
```

Commands: `name`, `parameter`, `node`, `node_param`, `node_sample`,
`node_target`, `connect`, `end`. Unknown commands, bad numbers, duplicate
names, malformed quotes and trailing data after `end` are errors with a line
number. `save_graph_asset`/`load_graph_asset` are the file wrappers; the demo
uses `load_graph_asset` for `--cadence-graph`.

## 6. Demo

`whale_audio_graph` (source `samples/audio-graph`) implements the Cadence demo.
It is headless: no window, no audio device, no shader.

```powershell
build\windows-x64\bin\whale_audio_graph.exe --cadence --block 128 --out demo.wav
build\windows-x64\bin\whale_audio_graph.exe --cadence-graph assets\footstep.whalegraph --frames 96000
build\windows-x64\bin\whale_audio_graph.exe --cadence --stress --out stress.wav
build\windows-x64\bin\whale_audio_graph.exe --cadence --cadence-debug --frames 48000
```

The built-in demo graph is layered:

- noise burst -> surface-controlled low-pass -> envelope VCA;
- 85 Hz sine thump -> short envelope VCA;
- both layers -> submix -> reverb send -> dry/wet submix;
- intensity gain -> spatializer (azimuth, distance, occlusion) -> limiter ->
  graph output.

Weapon graph: noise crack -> high-pass (weapon class controls cutoff) ->
envelope VCA, plus a low sine body; both feed the same send/spatial/limiter
chain. Footsteps are scheduled every 0.5 s across four surface values; shots
every 1.5 s across three weapon classes. Gameplay bindings map surface to the
filter cutoff/reverb and weapon class to the crack cutoff.

The demo reserves 32 voice slots so the scheduled footsteps and shots are not
dropped. It prints average, p99 and peak block CPU, plus the output peak, and
writes a 16-bit PCM WAV (`write_wav_file`) for listening or offline analysis.
`--cadence-debug` prints the compiled node order and slot counts before the
render.

## 7. Budgets

| Limit | Value |
|---|---|
| max block | 128 frames (64 supported; block invariance is tested) |
| max nodes per program | 128 |
| max parameters per program | 32 |
| max ports per node | 8 per direction |
| max voices | 64 (demo/test use 32) |
| command ring | 256 commands |
| retire ring | 256 instances |
| delay | 2 s per delay node |
| pitch shift ring | 8192 frames stereo |

The feature gate is **< 1 ms per 128-frame block for 32 voices**. The stress graph
is noise -> filter -> envelope VCA -> delay -> reverb send -> mix -> limiter
with 10 nodes per voice. Measured on The feature machine (see the report; the
test prints the number) is well below 1 ms. The unit test asserts the budget;
the demo prints the same metric with percentiles.

## 8. Tests

`tests/unit/audio/test_audio_graph.cpp` covers:

- deterministic topological compile, output sink selection and order;
- cycle rejection (error contains "cycle");
- port type mismatch rejection;
- block-size invariance (64 vs 128) through oscillator, filter and gain;
- deterministic seeded noise, same-seed identity and different-seed divergence,
  plus block invariance;
- ADSR attack/decay/sustain/release timing at sample positions;
- state-variable filter stability at 0.49 * sample rate with Q = 20;
- limiter ceiling (-6.02 dB -> peak <= 0.5001);
- parameter smoothing monotonicity, plus 64/128 envelope agreement within the
  documented control-rate sampling tolerance;
- text save/load round-trip and identical rendering;
- runtime voice pool, gameplay binding, stop/retire accounting;
- hot reload selects a new program for new voices;
- 32-voice CPU budget (< 1 ms per 128-frame block).

Run through the standard suite:

```powershell
scripts/build-with-lock.ps1 -Lane cadence -Priority normal -Configure -Parallel 2
build\windows-x64\bin\whale_tests.exe
```

## 9. Limitations

- The graph runtime is not yet an `AudioMixer` voice source. It renders a
  stereo bus offline; wiring it into `AudioSystem` as a graph component is a
  separate ECS task.
- Control ports are one scalar per block. There is no audio-rate control-rate
  distinction beyond the explicit audio port, and no sub-block automation.
  Audio-rate paths are exactly block-invariant; a control-rate consumer can
  only agree between 64- and 128-frame renders to within the sampling-phase
  tolerance tested for parameter smoothing.
- A trigger port carries one event per block. `trigger_gate` can only emit one
  open and one close per block; higher rates need a multi-event trigger list.
- `spatializer` folds the input to mono before panning. Stereo panning and
  HRTF remain mixer features.
- Hot reload applies to new voices; active voices finish on the previous
  program. There is no dynamic graph surgery or crossfade at the swap.
- Voice pool exhaustion returns an invalid handle; there is no stealing policy.
- The text format is the only asset form. There is no cooker product, editor,
  binary serialization, or version migration beyond the `whalegraph 1` header.
- `sample_player` uses resident clips. Streamed clips are not attached.
- `reverb_send` composes the existing bus reverb, which is a stereo Freeverb
  approximation, not convolution and not a geometric room.
- The runtime clamps the summed master to [-1, 1]; per-graph limiting should
  still be authored with the `limiter` node.

## 10. Sources read

Two-room split: **used**. Room A read the reference tree and produced the
behavior notes cited below; Room B wrote this module from the notes plus public
DSP references (RBJ/TPT state-variable filters, Freeverb, equal-power panning,
Woodworth ITD as already used by M31, splitmix64). No reference code, node
class, serialized layout, or comment was copied. `resources/` was read
read-only from `C:\Users\Niaow\whale`; the worktree has no `resources/` copy.

| Path | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/README.md:23` | Connection compatibility is a castability check, not exact type-name equality. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/README.md:26` | Operator settings (sample rate, block rate) are fixed for an operator's lifetime. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/README.md:27` | Operators are pooled and reused; per-voice state must reset explicitly. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/README.md:36` | A new general-purpose node belongs in the node library, not the execution core. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/README.md:51` | Execute runs once per audio block under a hard deadline with no allocation, locks, or UObject access. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Public/MetasoundAudioBuffer.h:37-47` | Audio buffers are fixed block-sized views; an absent buffer is an empty view, not zeros. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Public/MetasoundAudioBuffer.h:65-66` | Buffers are constructed from `FOperatorSettings::GetNumFramesPerBlock()`. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Public/MetasoundAudioBuffer.h:85-95` | Reads use `GetView()`, writes `GetOrCreateView()`, with a silence path for stateful DSP. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Private/MetasoundOperatorBuilder.cpp:180-206` | Build validates vertices exist, edge data types match, and each input has one source. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Private/MetasoundOperatorBuilder.cpp:250-265` | A cached topology is reused; only a cycle prevents topology creation and sorting reports it. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Private/MetasoundGraphAlgo.cpp:245-262` | Direct graph algorithm exposes depth-first and Kahn topological sorts. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundFrontend/Public/MetasoundTrigger.h` (via Frontend README:36) | A trigger carries a frame index inside the block; consumers must handle coincident/edge indices. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/Private/MetasoundGenerator.cpp:771-869` | `OnGenerateAudio` applies pending updates, executes whole blocks, interleaves output, and zero-fills a finishing block. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/Private/MetasoundGenerator.cpp:791` | Pending graph updates are checked at the top of each render. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/Private/MetasoundGenerator.cpp:394-427` | A pending graph is built off-thread and installed by `UpdateGraphIfPending`. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/Private/MetasoundGenerator.cpp:1070-1104` | Parameter queues are drained into setters at the top of a block. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/README.md:10` | Parameter changes cross into a running generator through SPSC/MPSC queues; there is no live game-thread operator access. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/README.md:13` | Graph construction is expensive and not absorbed on the game thread; a voice is silent rather than late before its graph arrives. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/README.md:14` | A pooled operator can be shared across voices and assets; per-voice state must be reset. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGenerator/README.md:40` | The generator path is allocation-free, non-blocking and deadline-bound per block. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/README.md:9` | General-purpose built-in nodes are registered in the standard node library. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/README.md:11` | Every registered node is swept by an automated build/bind/reset/output test. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundADSREnvelopeNode.cpp:49-80` | Envelope state keeps sample counts for attack/decay/release, sustain, and a release flag. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundADSREnvelopeNode.cpp:113-162` | There are block-rate and audio-rate envelope variants; sample counts drive stage transitions. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundADSREnvelopeNode.cpp:205-221` | Release interpolates from the value at release start down to zero. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundBasicFilters.cpp:130-151` | The ladder filter's maximum cutoff is 0.5 * sample rate. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundBasicFilters.cpp:179-190` | Filter interface exposes audio in, cutoff, resonance and audio out with defaults. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundMixerNode.cpp:27-39` | Mixer ramps each input gain from previous to next value across the block. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundDelayNode.cpp:24-36` | Delay exposes reset, delay time, dry/wet, feedback and max delay; max delay is bounded. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundDelayNode.cpp:212-226` | Delay time is clamped to the max and the buffer is initialized once. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundLimiterNode.cpp:24-26` | Limiter exposes input gain, threshold and release. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundLimiterNode.cpp:160-168` | The limiter clamps input gain and release before updating its state. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundNoiseGenerator.cpp:25-34` | Noise types include pink and white. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundNoiseGenerator.cpp:40-47` | Noise exposes a seed input and a default seed sentinel. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundNoiseGenerator.cpp:66-69` | Changing the seed reseeds the generator. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundOscillatorNodes.cpp:32-35` | Oscillator exposes frequency, FM input, phase-reset trigger and phase offset. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundOscillatorNodes.cpp:136-153` | Oscillator clamps frequency to Nyquist and handles phase reset inside the block. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundStereoPannerNode.cpp:26-30` | Panner exposes pan amount and left/right outputs. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundStandardNodes/Private/MetasoundStereoPannerNode.cpp:42-45` | Equal-power and linear panning laws are offered. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/MetasoundExperimental/Source/MetasoundExperimentalRuntime/Private/MetasoundCatPointSourceNode.cpp:26` | Point-source azimuth is degrees from front, positive right. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/MetasoundExperimental/Source/MetasoundExperimentalRuntime/Private/MetasoundCatPointSourceNode.cpp:187-234` | Per-block target gains are ramped from previous gains rather than stepped. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/MetasoundExperimental/Source/MetasoundExperimentalEngineRuntime/Private/MetasoundCatWavePlayerNode.cpp:59-80` | Wave player exposes play/stop, start time, pitch shift, loop, loop range, and play/done/loop triggers. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Toolsets/MetaSoundToolset/Source/MetaSoundToolset/Private/MetaSoundToolsetSubsystem.cpp:13-35` | Toolset builders are attached to assets by name and marked dirty through a subsystem. |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Toolsets/MetaSoundToolset/Source/MetaSoundToolset/Private/MetaSoundAuthoringToolset.cpp:408-429` | Authored node records are read back from the finished graph instead of being cached at the call site. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundGraphCore/Private/MetasoundDynamicOperatorAudioFade.cpp:84-121` | A graph swap fades input/output buffers and tracks FadingIn/FullVolume/FadingOut/Silence. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundFrontend/README.md:26` | Document entities are identified by GUID, never by name; matching by name/type is a bug. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundFrontend/README.md:36` | A trigger carries a frame index and consumers must handle zero/multiple/edge cases. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundFrontend/README.md:43` | Runtime parameter traffic does not travel on graph edges; parameters use the transmission path. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundEngine/README.md:17` | Builders and document mutation are game-thread only. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundEngine/README.md:22` | Precache builds operators before playback; the asset must not change between precache and play. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/Metasound/Source/MetasoundEngine/README.md:25` | Sample rate/block rate are authored project settings; per-platform variation is supported. |
| `resources/godot/servers/audio/effects/audio_effect_delay.cpp:76-101` | A delay keeps a ring buffer with two taps and a low-passed feedback path. |
| `resources/godot/servers/audio/effects/audio_effect_reverb.cpp:36-47` | Reverb instantiates two stereo reverbs with room size, damping, spread, wet and dry controls. |
| `resources/godot/servers/audio/effects/audio_effect_limiter.cpp:35-96` | The limiter applies a threshold before a ceiling and exposes a soft-clip stage. |
| `resources/godot/servers/audio/effects/audio_effect_panner.cpp:35-49` | Pan is interpolated across the block to avoid clicks on fast changes. |
| `resources/godot/servers/audio/effects/audio_effect_filter.cpp:71-78` | The filter instance applies cutoff, gain, resonance and mode for each process call. |
| `resources/godot/scene/audio/audio_stream_player_internal.cpp:71-95` | Finished playback instances are pruned and polyphony is capped by stopping the oldest playback. |
| `resources/UnrealEngine/Engine/Plugins/AudioGameplay/Source/AudioGameplay/Private/AudioParameterComponent.cpp:12-16` | A parameter component only forwards a value when it has changed. |
| `resources/UnrealEngine/Engine/Plugins/AudioGameplay/Source/AudioGameplay/Private/AudioComponentGroup.cpp` | Component groups aggregate parameters and triggers for a set of audio components. |
| `docs/audio.md` | M15 mixer contract: stereo 48 kHz, 5 ms ramps, buses, SPSC command ring, no allocation in the callback. |
| `docs/audio-dsp.md` | M31 bus graph, sends, Freeverb/limiter/convolution nodes, HRTF-lite, and virtualization contract. |
