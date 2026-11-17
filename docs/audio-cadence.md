---
title: "Cadence cues (AU1)"
---
# Cadence cues (AU1)

Status: implemented. Owner: audio. Scope: `engine/audio`, `tests/unit/audio`.

AU1 adds a parameter-driven cue layer above the M15/M31 mixer:

- layered sources, each layer a mixer voice;
- weighted `Single` / `Random` / `RandomNoRepeat` / `Sequence` variation
  containers;
- parameter bindings with linear attack/release;
- authored custom distance-attenuation curves;
- hierarchical sound classes;
- deterministic RNG seeds for containers.

The mixer remains the owner of distance attenuation, panning, Doppler,
low-pass filtering, buses, sends, virtualization, and soft clipping. The cue
player only computes per-layer play parameters and submits ordinary mixer
commands on the main thread.

## Files

| File | Role |
|---|---|
| `engine/audio/include/whale/audio/Cadence.h` | cue asset, parameters, bindings, containers, picker |
| `engine/audio/src/Cadence.cpp` | validation, weighted/deterministic selection |
| `engine/audio/include/whale/audio/SoundClass.h` | class properties, hierarchy, resolution |
| `engine/audio/src/SoundClass.cpp` | composition and cycle-safe re-parenting |
| `engine/audio/include/whale/audio/CadencePlayer.h` | cue instances and parameter evaluation |
| `engine/audio/src/CadencePlayer.cpp` | layering, live class changes, one-shot release |
| `engine/audio/include/whale/audio/AudioTypes.h` | attenuation-curve data, low-pass play field |
| `engine/audio/src/AudioMixer.cpp` | custom curve evaluation, `SetLowPass`/`SetAttenuation` |
| `tests/unit/audio/test_audio_cadence.cpp` | unit and offline-render tests |

## Cue model

```text
Cadence (asset)
  parameters[]        name -> stable 32-bit id, default, min/max
  layers[]            gain/pitch/low-pass, loop, spatial
    variations[]      clip, weight, gain/pitch/start offset
    bindings[]        parameter -> GainDb | Pitch | StartOffset | LowPassHz
  bus, gain/pitch, spatial, priority
  ref/max distance, rolloff, curve + curve points
  sound class name
```

`Cadence` is an in-memory asset. The importer/editor path is not part of
AU1; construct cues with the builder API and keep them alive for the player's
lifetime. `validate()` is the import gate: it rejects empty names, no layers,
invalid clips with positive weight, unknown binding parameters, too many
layers/bindings/parameters, and non-finite attack/release values.

Example:

```cpp
Cadence footstep("footstep");
footstep.spatial = true;
footstep.max_distance = 20.0f;
footstep.sound_class = "SFX";

footstep.add_parameter("Intensity", 0.7f, 0.0f, 1.0f);

SoundLayer accent;
accent.mode = SoundContainerMode::RandomNoRepeat;
accent.variations = {{accent_clip, 1.0f, 0.0f, 1.0f, 0.0f},
                     {accent_alt,  1.0f, 0.0f, 1.0f, 0.0f}};
SoundParameterBinding gain;
gain.parameter = sound_parameter_id("Intensity");
gain.target = SoundParameterTarget::GainDb;
gain.output_min = -18.0f;
gain.output_max = 0.0f;
accent.bindings.push_back(gain);
footstep.add_layer(accent);

CadencePlayOptions options;
options.params.spatial = true;
options.seed = 0; // 0 => derived once per cue; non-zero resets the container
player.play(voice_id, footstep, options);
player.set_transform(voice_id, entity_position, entity_velocity);
// once per frame, before mixer.process():
player.update(dt);
```

Each layer becomes its own mixer voice tagged with `kCadenceVoiceTag` in the
high 16 bits. A cue with four layers consumes four logical voices. `stop`,
`pause`, `seek`, and `set_transform` fan out to all layer voices.

### Container selection

Selection follows Godot's randomizer/playlist model:

- `Single` always uses the first valid variation.
- `Random` picks a weighted variation.
- `RandomNoRepeat` uses the weighted set minus the previously picked
  variation.
- `Sequence` cycles authored order, skipping zero-weight or invalid entries.

Container state belongs to the cue, not the instance. A sequence therefore
keeps cycling across repeated one-shot plays (footsteps), and `RandomNoRepeat`
remembers the previous shot. The picker is `splitmix64`-seeded; seed `0`
derives one seed per cue on first play, and an explicit non-zero seed resets
the container so tests and replays are reproducible. Cue state is keyed by
asset address, so assets must outlive the player.

### Parameter bindings

`SoundParameterBinding::map` normalizes the input range and lerps into the
output range. Bindings on the same layer combine as:

- `GainDb`: sum (dB is additive);
- `Pitch`: product (clamped to the mixer's `[0.25, 4]` playback range);
- `StartOffset`: sum of seconds, applied when the layer starts;
- `LowPassHz`: minimum.

Attack/release are linear ramps toward the mapped target, matching the
attack/release intent of UE's `FSoundModulationMixValue`. The player evaluates
them once per `update()`, so modulation resolution is frame-rate dependent.
Only changed gain/pitch/low-pass values are submitted, and the mixer's own
5 ms gain ramp removes steps. A fully modulated cue layer can submit up to
three commands per update while ramping; the command ring is 512 entries.

## Sound classes

`SoundClassRegistry` stores a name-keyed tree. Resolution follows the concrete
UE caching rules in `FAudioDevice::RecursivelyCacheSoundClassProperties`:

| Property | Composition |
|---|---|
| volume | linear gain multiplies down the tree (dB adds) |
| pitch | multiplies down the tree |
| `is_music`, `is_ui` | OR down the tree |
| low-pass frequency | **not** inherited; leaf value wins |
| attenuation distance scale | **not** inherited; leaf value wins |
| bus (engine extension) | nearest ancestor with `bus_override`, else SFX |

Re-parenting rejects self-parents, unknown parents, and cycles; the previous
tree survives a rejection. Authored values are sanitized at insertion.
`CadencePlayer::update` re-resolves each cue's class every frame, so a parent
volume/pitch edit, low-pass change, bus override, or distance-scale change is
applied to live instances. Distance-scale changes are pushed with a
`SetAttenuation` command; bus changes with `SetBus`.

## Attenuation curves

`AudioAttenuationCurve::Custom` uses `AudioAttenuationCurveData`, mirroring
UE's `CustomAttenuationCurve`: X is distance normalized between
`ref_distance` and `max_distance`, Y is linear gain clamped to `[0, 1]`.
Points are inserted sorted (up to eight), interpolated linearly, and the curve
holds its final value beyond `max_distance` instead of the closed-form models'
forced silence. A custom curve with no data degrades to linear rather than
muting the source.

The same curve pointer travels in the POD `AudioPlayParams` and is held in the
mixer voice. The authoring owner must keep the `AudioAttenuationCurveData`
alive while any voice references it, exactly like `AudioClip` and streaming
pointers. `AudioMixer::set_attenuation` updates the pointer and distance fields
for live class changes.

## Low-pass

`AudioPlayParams::low_pass_hz` and `AudioMixer::set_low_pass` feed the existing
one-pole filter. The effective cutoff is the minimum of the authored cue/layer
value, sound class, rear-LPF approximation, and occlusion cutoff. Unlike M15,
the filter now also applies to 2D sources so a sound-class low-pass affects
music and UI cues.

## Threading and lifetime

- `play`, `stop`, `pause`, `seek`, `set_parameter`, `set_transform`,
  `set_global_parameter`, and `update` are main-thread only.
- `update` submits POD commands through the existing SPSC ring; it never
  allocates while ramping.
- `play` allocates the instance, layer and binding tables, and may allocate
  the cue-state map entry. Do not call it from the audio callback.
- One-shot instances auto-release after `max(start + frames/(rate*pitch)) +
  50 ms`. The estimate uses the pitch at play time, so a live pitch binding can
  make it early or late; looping cues never auto-release. `update` must be
  called for release and modulation to happen.
- Voice stealing is mixer-level and can take one layer of a cue while its
  siblings keep rendering. Layers inherit the cue priority, which makes this
  unlikely but not impossible; cue-atomic stealing is future work.

## Tests

`tests/unit/audio/test_audio_cadence.cpp` covers:

- parameter id stability and binding normalization/clamping;
- container sequence order, zero-weight skipping, no-repeat, seeded random
  reproducibility, invalid-variation fallback;
- validation failures and layer caps;
- custom curve sorting/interpolation/clamping, mixer rendering at mid-distance
  and beyond max, custom-without-data fallback;
- low-pass on a 2D tone and recovery;
- sound-class composition, live parent edits, non-propagation of low-pass and
  distance scale, bus overrides, cycle rejection, value sanitization;
- layered cue level vs the analytic mix, live gain binding, pause/resume/stop,
  global parameters, one-shot auto-release;
- cross-play sequence continuity, random reproducibility for equal seeds;
- live sound-class volume/pitch/bus/low-pass changes and distance-scale
  cutoff.

Run through the standard headless suite:

```
scripts/build-with-lock.ps1 -Lane au1-cadence -Priority normal -Configure -Parallel 2
ctest --preset windows-x64 --output-on-failure
```

## Gaps

- No `.whalesound`/JSON asset format, cooker product, or editor UI. Cues are
  built in code; the validation entry point is ready for an importer.
- No ECS component or `AudioSystem` integration. `AudioSourceComponent` still
  plays one clip; a `CadenceSourceComponent` (URI, parameters, play mode)
  is the follow-up.
- Layers must be resident clips. `StreamSource` cannot be attached to a cue
  layer yet; streaming music playlists remain a gap.
- One-shot duration is estimated from the play-time pitch, not tracked from
  mixer voice state. The mixer does not expose per-source state on the main
  thread without consuming events owned by `AudioSystem`.
- Modulation is evaluated per `update()`, not per sample. No LFO, envelope
  follower, or AudioModulation-style control-bus graph.
- Layers share caller sends/occlusion/priority; per-layer send/occlusion
  authoring is not in the cue model.
- No random pitch/volume offsets per variation (Godot's randomizer has these);
  use weighted variations with authored gain/pitch.
- Cue-atomic voice stealing, live pitch changes correcting one-shot duration,
  and per-cue virtualization policy are future work.

## Sources read

| Path | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/Attenuation.h` | `EAttenuationDistanceModel` includes `Custom`; `CustomAttenuationCurve` is normalized distance to volume; `DistanceScale` evaluates attenuation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Sound/SoundAttenuation.h` | Distance attenuation has custom low-pass/high-pass/reverb/priority curves and volume attenuation at max; curve/plugin settings are authored per attenuation asset. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/AudioModulation/Source/AudioModulation/Public/SoundControlBus.h` | Control buses carry a modulation parameter and generators; bypass still computes the bus. |
| `resources/UnrealEngine/Engine/Plugins/Runtime/AudioModulation/Source/AudioModulation/Public/SoundModulationValue.h` | A mix value has a target, attack and release times, and interpolates current value toward the target. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Sound/SoundClass.h` | `FSoundClassProperties` = volume, pitch, low-pass, attenuation distance scale, routing/submix flags; runtime state separates authored from cached values. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/SoundClass.cpp` | Defaults: volume 1.0, pitch 1.0, LPF `MAX_FILTER_FREQUENCY`, distance scale 1.0; parent/child editing and distance-scale update. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/AudioDevice.cpp` | `RecursivelyCacheSoundClassProperties`: child volume and pitch multiply by parent, `bIsUISound`/`bIsMusic` OR; LPF/distance scale are not propagated. |
| `resources/godot/servers/audio/audio_server.h` | Playback list nodes have an atomic state machine (`PAUSED`, `PLAYING`, `FADE_OUT_TO_PAUSE`, `FADE_OUT_TO_DELETION`); deallocation is deferred to the main thread because it is not realtime-safe. |
| `resources/godot/servers/audio/audio_server.cpp` | Paused streams mix nothing; pause/delete fade out on the audio thread; each playback carries per-bus volumes. |
| `resources/godot/scene/resources/audio/audio_stream_randomizer.h` | Playback modes `RANDOM_NO_REPEATS`, `RANDOM`, `SEQUENTIAL`; per-entry weights; random pitch/volume offsets. |
| `resources/godot/scene/resources/audio/audio_stream_randomizer.cpp` | Weighted cumulative selection; no-repeat pool excludes `last_playback`; sequential selection. |
| `resources/godot/modules/interactive_music/audio_stream_playlist.h` | Playlist is a meta-stream of up to 64 streams with shuffle, loop, fade time, and an ordered playback cursor. |
| `resources/godot/modules/interactive_music/audio_stream_playlist.cpp` | Playback advances through `play_order` and can crossfade between consecutive streams. |
| `resources/WickedEngine/WickedEngine/wiAudio.cpp` | XAudio2 per-instance source voices (`SetVolume` per instance/submix), X3DAudio initialized with the speed of sound for 3D updates. |
| `docs/audio.md` | M15 mixer contract: attenuation/pan/Doppler, buses, voice virtualization, command ring, resource budgets. |
| `docs/audio-dsp.md` | M31 bus graph, sends/returns, effect nodes, command/thread rules. |
