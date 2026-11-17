---
title: "Audio spatial layer, reverb sends and procedural synth"
---
# Audio spatial layer, reverb sends and procedural synth

Status: implemented. Owner: audio. Scope: `engine/audio`, `engine/audio/graph`,
`tests/unit/audio`, `samples/audio-graph`.

This document extends the bus graph in `docs/audio-dsp.md`. It adds a reusable
`AudioSpatialSource`, caller-supplied occluder tests, a master send multiplier,
and a polyphonic `synth` graph node. The existing mixer and graph are the only
mixers; nothing here creates a second one.

## Spatial source

`AudioSpatialSource` (`engine/audio/include/whale/audio/AudioSpatial.h`) is a
small, allocation-free state machine for one mono source. The caller sets the
listener, position, velocity, attenuation config and occluder list, then calls
`update(delta_seconds)` once per render block. The type is not internally
synchronised: either call `update()` and read `state()` on the same thread, or
publish the returned `AudioSpatialState` through the caller's own lock-free
handoff before the audio callback reads it. Do not read `state()` across threads
without that handoff.

The update is listener-relative: distance is `|source - listener|`, azimuth is
measured from the listener forward/right basis, and Doppler uses
`dot(source_velocity - listener_velocity, normalize(source - listener))`.

### Distance curve

The default is the legacy inverse curve used by `AudioMixer`:

```
d <= ref_distance                    -> 1
d >= max_distance (max > ref)        -> 0
otherwise                            -> ref / (ref + rolloff * (d - ref))
```

`AudioAttenuationCurve::Linear` and `Logarithmic` use the existing normalized
curves in `AudioTypes.h`; `Custom` can evaluate an authored
`AudioAttenuationCurveData`. `AudioSpatialSource` passes `nullptr` for custom
data, so custom falls back to linear, matching the mixer's null-data rule.

### Panning

Equal-power pan from azimuth:

```
right = normalize(cross(listener_forward, listener_up))
theta = atan2(dot(direction, right), abs(dot(direction, listener_forward)))
gl = cos(pi/4 + theta/2)
gr = sin(pi/4 + theta/2)
```

A centred source is `0.7071` per channel; hard right is `(0, 1)`. Rear sources
fold through `abs(front)` exactly like the mixer, so gains never go negative.

### Air absorption

Air absorption is a distance-driven one-pole cutoff:

```
cutoff_air = 20000 * exp(-max(0, d - ref) / air_absorption_distance)
             clamped to [air_absorption_min_hz, 20000]
```

Defaults are 120 m and 1.5 kHz. The mixer's occlusion low-pass and this air
cutoff are combined by taking the minimum. There is no per-material absorption,
humidity, or temperature term.

### Occlusion rule

The caller supplies `AudioOccluder` primitives (`Sphere` or axis-aligned `Box`)
in a fixed list (`kAudioMaxOccluders = 32`). `update` measures how far the
listener-to-source segment travels *inside* each primitive and turns the
traversal into an optical depth. The primitive carries a transmission material,
so the same geometry attenuates differently per material.

#### Traversal thickness

Two static helpers expose the geometry, in meters:

```
segment_thickness_sphere(a, b, center, radius)   // chord length through the sphere
segment_thickness_box(a, b, center, half_extents) // slab interval along the segment
```

Both return `0` for a miss, for a grazing contact (the segment only touches the
surface), for a degenerate primitive (zero radius or zero extent) and for a
zero-length segment. The existing boolean helpers `segment_hits_sphere` and
`segment_hits_box` keep their original meaning: a grazing or degenerate
primitive is still a hit. `AudioSpatialState::occluded` reports that geometric
hit, while `AudioSpatialState::occlusion` reports the smoothed transmission
factor, so a zero-thickness primitive can be `occluded` with `occlusion == 0`.

#### Materials

`AudioOccluderMaterial` is a small preset table. Each preset defines the
high-frequency loss per meter of traversed material and the broadband level
loss per meter of the same material:

| Preset | `hf_loss_db_per_meter` | `level_loss_db_per_meter` |
|---|---|---|
| `Generic` | 6.0 | 2.0 |
| `Fabric` | 4.0 | 1.0 |
| `Wood` | 9.0 | 4.0 |
| `Concrete` | 14.0 | 7.0 |
| `Glass` | 5.0 | 2.0 |
| `Metal` | 24.0 | 12.0 |

Both channels are per meter, so an occluder stack adds up: a light wall in front
of a heavy wall attenuates *more* than the heavy wall alone, never less.
`AudioOccluder::attenuation_db_per_meter` and
`AudioOccluder::level_loss_db_per_meter` override their own channel per
occluder: a negative value (the default) selects the preset, `0` makes the
primitive transparent on that channel only, and any other value is the explicit
loss per meter. A primitive is acoustically transparent when both overrides are
zero. `AudioSpatialSource::occluder_material_info(material)` returns the table
values; an unknown preset falls back to `Generic`.

The source does not include the renderer or physics headers. A scene may copy
simplified collision shapes or trace results into this list; the mixer's
physics-based trace path in `docs/audio-dsp.md` remains independent.

#### Optical depth, factor and derived values

Every primitive on the path contributes its traversal thickness multiplied by
its material attenuation:

```
depth_db = sum(thickness_m * attenuation_db_per_meter)              // optical depth
level_db = sum(thickness_m * level_loss_db_per_meter)               // broadband loss
```

The depth drives a saturating factor that can never leave `[0, 1)`:

```
raw_factor = 1 - exp(-depth_db / occlusion_depth_reference_db)
```

`occlusion_depth_reference_db` defaults to 2 dB: the raw factor reaches
`1 - 1/e` at that depth and saturates towards 1 for a deep path.

The factor and the broadband loss are smoothed by **two independent** one-pole
filters with the same attack/release semantics:

```
if target > current: tau = occlusion_attack_seconds  (default 0.04 s)
else:                tau = occlusion_release_seconds (default 0.18 s)
```

`delta_seconds` is clamped to `[0, 0.25]`. Zero keeps the current occlusion,
except that clearing the occluder list resets it to zero even without a time
step (there is nothing left to occlude with). The broadband filter uses
`occlusion_level_attack_seconds` / `occlusion_level_release_seconds` with the
same defaults. Each channel follows its own target, so neither one can drag the
other: the factor saturates with depth while the level loss keeps adding per
meter.

The smoothed values drive:

- volume: `gain *= 10^(occlusion_gain_db / 20)` with
  `occlusion_gain_db = clamp(config.occlusion_gain_db * occlusion - level_db, -96, 24)`.
  The default config contributes -9 dB at full occlusion and the material adds
  its own broadband loss;
- low-pass: `occlusion_cutoff_hz(occlusion)` from 20 kHz open to about 700 Hz
  fully blocked, the same curve as the mixer, clamped to
  `[occlusion_min_cutoff_hz, 20000]` (default lower bound 200 Hz).

`AudioSpatialState::low_pass_hz` is `min(air_cutoff_hz, occlusion_cutoff_hz)`.
With no occluders the target is zero and the open gain is unchanged.
`AudioSpatialState` also publishes `occlusion_depth_db` (the raw, unsmoothed
optical depth), `occlusion_level_loss_db` (the *smoothed* broadband loss) and
`occlusion_gain_db` (the final occlusion-only gain). Because the broadband
channel is smoothed independently, a wall appearing or leaving the path can
never step the gain by its whole material loss, which was the behaviour of the
first draft of this model.

Every derived value is finite: non-finite config fields are clamped in
`set_config`, non-finite occluder fields are dropped or reset to the preset in
`set_occluders`, and the depth reference is clamped away from zero so the
saturating curve can never divide by zero.

## Sends and reverb topology

The graph is the eight-bus topology in `docs/audio-dsp.md`: five authored buses
feed Master; buses 6 and 7 are wet-only Reverb and Delay returns. Two send paths
exist:

1. per-voice pre-fader send (`AudioPlayParams::send_level`, `set_voice_send`);
2. per-bus post-fader send (`set_bus_send`).

The source's effective send is:

```
send = max(authored_send, reverb_zone_send) * master_send
```

`AudioMixer::set_master_send(level)` is new. It defaults to 1 and is a global
multiplier over every send: per-voice `max(authored, zone)` and every per-bus
send. An options menu can fade or mute all wet paths without rewriting authored
values. A value of 0 disables every send while leaving the dry mix bit-identical
to a graph whose bus sends are zero; the `audio_master_send_parity_and_nan_guard`
test asserts that parity.

The reverb return is the deterministic Freeverb-lite `AudioDspNode` already used
by M31: eight damped combs and four allpasses per channel, fixed tunings, input
gain 0.015, bounded feedback, and NaN/denormal sanitising. It has no pre-delay
and is not convolution. The output tail is finite and bounded; the test renders
2 s after a unit impulse and checks early-vs-late RMS decay.

## Procedural synth

`AudioSynth` (`engine/audio/include/whale/audio/AudioSynth.h`) renders up to 16
voices. The graph node is `synth`:

| Kind | Ports | Parameters |
|---|---|---|
| node | `gate` (control), `note` (control), `trigger` (trigger), `out` (audio) | see below |

Parameters, in order:

| Parameter | Range | Default |
|---|---|---|
| `waveform` | 0 sine, 1 saw, 2 noise | 0 |
| `gain_db` | -96..24 | -12 |
| `attack` | 0..10 s | 0.01 |
| `decay` | 0..10 s | 0.10 |
| `sustain` | 0..1 | 0.70 |
| `release` | 0..10 s | 0.20 |
| `max_voices` | 1..16 | 8 |
| `smoothing_ms` | 0..100 ms | 5 |
| `filter_cutoff_hz` | 0 (bypass) .. 21600 | 0 |
| `pitch_bend_semitones` | -24..24 | 0 |

The envelope is linear: attack from the current level to 1, decay to sustain,
hold, then release to 0. Note frequency is 12-TET with A4 = 440 Hz, multiplied by
the global pitch bend (`2^(semitones/12)`); a bend change retunes voices that are
already sounding. Sine is a
phase accumulator, saw uses two-sample polyBLEP, and noise is a per-voice
xorshift stream seeded from the voice serial and note. A non-zero
`filter_cutoff_hz` adds a one-pole low-pass with per-voice state
(`y += (x - y) * (1 - exp(-2*pi*fc/sample_rate))`); zero keeps the pre-filter
output bit-identical. The summed voice output
passes the mixer's cubic soft clip, so it is bounded to +/-2/3.

Design references (read-only, no code copied):
`resources/godot/servers/audio/audio_filter_sw.cpp:39-63` (cutoff clamp and
biquad/SVF coefficient preparation; the engine's one-pole is a deliberate
simplification of that filter),
`resources/godot/servers/audio/effects/audio_effect_filter.cpp:113-118,158`
(cutoff range and property hint),
`resources/godot/scene/audio/audio_stream_player.cpp:94-99` (pitch-scale control),
and
`resources/UnrealEngine/Engine/Plugins/Runtime/Synthesis/Source/Synthesis/Classes/SynthComponents/EpicSynth1Component.h:83,207-221`
(portamento and filter frequency/Q/type/algorithm fields).

Parameter smoothing is a one-pole on master gain (`smoothing_ms`). The gate
input opens a note on a rising edge and releases it on a falling edge or note
change. A trigger event starts a new voice, which is how polyphony is driven
from the graph. With neither gate nor trigger connected, the node starts its
note control value (default MIDI 60) on the first block.

Voice stealing is deterministic:

1. prefer a voice in Release;
2. then the lowest envelope level;
3. then the oldest voice serial.

A stolen voice resumes its attack from the stolen level instead of snapping to
zero, avoiding a click. The cap is hard: `max_voices` voices are allocated and
no more.

## Tests and evidence

`tests/unit/audio/test_audio_spatial.cpp` covers:

- inverse/linear/log attenuation values, centred/left/right pan, air cutoff
  monotonicity, receding Doppler;
- sphere and box segment hits, off-axis miss, attack/release smoothing, no
  occluder case, NaN inputs;
- occluder traversal thickness for spheres and boxes: full diameter, off-centre
  chord, miss, grazing contact, corner contact, zero-radius and zero-extent
  primitives, an occluder behind the listener, a zero-length segment and
  non-finite input;
- material presets ordered light-to-dense in both channels, an unknown preset
  falling back to `Generic`, the explicit per-occluder coefficient overrides,
  a fully transparent primitive, a light wall in front of a heavy one
  attenuating *more* than the heavy wall alone (the per-meter sum that replaced
  the first draft's weighted average), and the broadband loss reaching its
  settled value;
- the level loss following its own smoothing so a wall leaving the path cannot
  step the gain by its whole material loss;
- multi-occluder aggregation (depths and level losses add) and the saturating
  factor ceiling;
- the attack and release one-poles against the closed-form step, with the
  derived cutoff and gain following the smoothed values;
- zero and extreme parameters: a source at the listener, a degenerate
  primitive, an occluder behind the listener, non-finite config and occluder
  fields, and a 1 km distance;
- a seeded fuzz run over random occluder stacks that checks every derived value
  stays finite and that the same seed reproduces the same state;
- reverb impulse tail finiteness, bound and decay;
- ADSR attack/sustain/release and voice stealing at caps 4 and 2;
- `synth` graph-node registration/output and gain smoothing;
- pitch bend octave scaling and retuning a held note, one-pole filter attenuation and bypass,
  filter-state priming when a cutoff is enabled mid-note, stolen-voice filter continuity, and
  non-finite bend/cutoff clamping;
- master-send 0 vs bus-send 0 bit parity;
- deterministic PCM hash of a 4096-frame saw note.

The PCM hash table is generated by `audio_synth_pcm_hash`:

| Signal | Frames | FNV-1a | Peak |
|---|---|---|---|
| Saw, MIDI 69, gain -6 dB, attack 0, decay 20 ms, sustain 0.6, release 100 ms, one voice | 4096 | `0x2b569f5d` | 0.352238 |

Audio has no rendered image, so a GPU capture is not applicable: the evidence is
the deterministic CPU PCM stream, its hash, and the offline WAV path in
`samples/audio-graph` (which never opens a device).

## Resources read

Citations below quote the reference source verbatim (short excerpts, for
review evidence only). Per `docs/design/clean-room-policy.md` §3 the UE files
were read in "Room A" to extract a behavior spec; nothing is copied into the
engine, and every number below is justified from the excerpt, not from the
reference implementation.

| Path | Lines | Excerpt | What informed this change |
|---|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Sound/SoundAttenuation.h` | 343-353 | `float OcclusionLowPassFilterFrequency;` … `float OcclusionVolumeAttenuation;` … `float OcclusionInterpolationTime;` | occlusion is a traced binary factor expressed as a target low-pass cutoff in Hz, a volume attenuation, and an interpolation time. There is **no** material, thickness or transmission-spectrum term, so the optical-depth model here is original. Our `occlusion_cutoff_hz` curve and the config gain are the same *shape* of contract |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/ActiveSound.cpp` | 1750-1769 | `CurrentOcclusionFilterFrequency.Set(AttenuationSettingsPtr->OcclusionLowPassFilterFrequency, InterpolationTime);` … `CurrentOcclusionVolumeAttenuation.Set(1.0f, InterpolationTime);` … `Update(DeltaTime);` | both the cutoff **and** the volume attenuation are interpolated over `InterpolationTime` toward the target rather than stepped. This is the direct evidence for smoothing the broadband loss on its own one-pole here |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/Attenuation.h` | 59-107 | `struct FBaseAttenuationSettings { … EAttenuationDistanceModel DistanceAlgorithm; … TEnumAsByte<enum EAttenuationShape::Type> AttenuationShape;` (the distance algorithm and the attenuation shape are fields of one base settings struct) | the distance model, sphere/box shape, falloff and the custom curve are a contract **separate** from occlusion; kept `AudioSpatialSource`'s attenuation curve independent from the occlusion path |
| `resources/UnrealEngine/Engine/Source/Runtime/AudioMixer/Private/AudioMixerSource.cpp` | 1556-1559 | `void FMixerSource::UpdateVolume()` `{` `// TODO: investigate if occlusion should be split from raw distance attenuation` `MixerSourceVoice->SetDistanceAttenuation(WaveInstance->GetDistanceAndOcclusionAttenuation());` | distance and occlusion attenuation are still combined into one scalar at the source, so the thickness model publishes a factor and not a spectrum |
| `resources/godot/servers/audio/audio_server.cpp` | 457-470 | `void AudioServer::_mix_step_for_channel(... float p_attenuation_filter_cutoff_hz, ...)` `{ ... filter.set_cutoff(p_attenuation_filter_cutoff_hz); ... }` | the per-channel attenuation cutoff is an input to the filter stage; the server has no occlusion concept at all, so nothing there constrains a material model |
| `resources/WickedEngine/WickedEngine/wiAudio.cpp` | 905-916 | `X3DAUDIO_EMITTER emitter = {};` `emitter.Position = instance3D.emitterPos;` `emitter.OrientFront = instance3D.emitterFront;` `emitter.Velocity = instance3D.emitterVelocity;` | the spatializer interface carries position/orientation/velocity only; there is no material, thickness or diffraction model to copy |

The reference engines were read for contracts and behavior only. No code,
comments, layouts, or identifiers were copied into the engine; the excerpts
above are citations, not implementation.

## Limitations

- Occlusion in `AudioSpatialSource` is thickness- and material-aware: the
  traversal length through a primitive becomes an optical depth, a material
  preset adds high-frequency loss per meter and a broadband level loss, and two
  independent one-pole filters smooth the factor and the level loss. The
  transmission response is still one low-pass plus one gain: no per-band
  spectrum, no diffraction, no multipath/refraction.
- Material values are a monotone preset table, not measured acoustic data; the
  high-frequency and broadband coefficients are not calibrated to real
  fabrics, wood, concrete, glass or metal.
- Only sphere and axis-aligned box primitives; no capsules, cones, or meshes.
- One listener; per-source room zones are still listener-selected.
- Reverb is Freeverb-lite, not convolution; use a Convolution node for an
  authored impulse response.
- The synth has one oscillator per voice, a one-pole low-pass (no resonance or
  multi-pole ladder), a global pitch bend (no per-note glide/portamento), and no
  sample-accurate sub-block note scheduling (one trigger per block).
- Air absorption is an exponential cutoff approximation, not a physical
  atmospheric model.
