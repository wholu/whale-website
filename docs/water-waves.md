---
title: "Water waves (Gerstner)"
---
# Water waves (Gerstner)

Status: technical note. Owner: engine. Last updated: 2026-11-13.

Scope: `shaders/glsl/include/water.glsl` — the shared Gerstner wave model for water
surfaces (vertex displacement, reconstructed normal, depth attenuation, foam mask) and
its CPU mirror in `tests/unit/renderer/test_water_waves.cpp`. The wave parameter table
is GPU-resident storage, matching the engine's no-per-frame-CPU contract: the host
uploads the wave list once at water-body setup, and every frame the shader resolves
everything from the buffer.

## Model

### Conventions

The engine is **Y-up** (docs/conventions.md). The reference water math is written
Z-up, so every mapping below swaps the roles: horizontal displacement and wave phase
live in XZ, vertical displacement in Y, and the reconstructed normal's up slot is the
second component. Gravity is `9.81 m/s^2` (the reference hard-codes `980 cm/s^2`
because its units are centimetres; the physical relation is identical, the constant is
re-scaled to our metre convention).

### Wave parameter buffer

One storage buffer of vec4 words, two words per wave (`data[w * 2]`, `data[w * 2 + 1]`):

| Slot | Contents |
|---|---|
| `data[w*2+0].xy` | wave direction in XZ, unit length |
| `data[w*2+0].z` | wavelength λ (metres), > 0 |
| `data[w*2+0].w` | amplitude A (metres) |
| `data[w*2+1].x` | steepness parameter S ∈ [0, 1] scale — per-wave q is derived, see below |
| `data[w*2+1].y` | frequency band id: 0 low, 1 middle, 2 high |
| `data[w*2+1].zw` | reserved, must be 0 |

The per-wave `q` (horizontal pinch) is `S / (k·A)` with `k = 2π/λ`, exactly as the
reference derives it from its per-wave steepness. The count of active waves and the
gravity constant come in as scalar arguments, never as buffer fields, so a frame never
reads a host-updated count from the same buffer it iterates (no CPU readback in the
water path).

### Single wave

For wave direction `D` (unit, XZ), wave number `k = 2π/λ`, deep-water phase speed
`ω = sqrt(k·g)` (the deep-water dispersion relation; the reference derives the same
quantity as `sqrt(dispersion * Gravity)`):

```
phase φ      = k · dot(D, P.xz) − ω · t
horizontal   = −q · sin(φ) · D · A        (XZ displacement)
vertical     =  cos(φ) · A                (Y displacement)
slope_xz     =  sin(φ) · k · A · D        (accumulated before reconstruction)
slope_up     += cos(φ) · S · saturate(A · 50 / λ)   (steepness-threshold scaled)
```

The `50` is the steepness threshold the reference uses to keep the vertical slope
term bounded for short waves; it enters as `saturate(A·50/λ)` on the S multiplier.
`slope_up` accumulates per wave; the horizontal slopes accumulate in the two XZ lanes.

### Normal reconstruction

After all waves are summed:

```
N = normalize(vec3(slope_xz.x, 1.0 − slope_up, slope_xz.z))
```

The `1 − slope_up` up-slot is the reference's combine-then-normalize step (its
Z-up `1 − n.z` becomes our `1 − n.y`). A flat sea (A = 0 or no waves) reconstructs to
`(0, 1, 0)` exactly, which the CPU mirror pins.

### Depth attenuation

Waves erase near the shore as a function of water depth, not distance:

```
attenuation = saturate(1 − exp(−max(depth, 0) / (mask_depth · 0.5))) · saturate(wave_count)
```

`mask_depth` is the water body's "waves fade to zero at this depth" mask; the halving
matches the reference. The `saturate(wave_count)` factor erases the waves entirely for
a body with none (a pool), so an empty wave list is a flat surface, not a NaN path.
Displacement and slopes are both scaled by the factor.

### Frequency bands

The wave list is ordered low → middle → high frequency. `water_gerstner_waves()`
takes a band filter and folds only the matching contiguous range, so a segmented
water mesh can take the low-frequency set in the coarse pass and the full set near
the camera. Summing all three band results equals summing the unfiltered list —
linearity the CPU mirror checks.

### Foam mask

The crest foam mask is original (no water foam contract was adopted from the
reference tree; its foam masks are runtime-rendered body outlines, not wave-crest
math). Two crest proxies are provided:

* `water_foam_crest(sample)` — a sharpness measure per summed sample: the fraction of
  horizontal pinch `q·A·k` actually accumulated relative to the wave count, i.e. how
  close the summed waves are to a looping crest (q·A·k = 1 is a cusp).
* `water_foam_mask(sample, threshold, smoothness)` — `smoothstep(threshold −
  smoothness, threshold + smoothness, crest)` multiplied by a `noise_fbm` breakup
  term from `noise.glsl` so the mask breaks into filaments instead of flooding the
  whole crest ring.

## Consumer contract

* The include needs `include/noise.glsl` for the foam breakup only; the wave math
  itself is dependency-free.
* Everything is a pure function of (position, time, buffer contents): no frame state,
  no host readback, no atomics — the water path never stalls on CPU data, matching the
  GPU-residency rule the cull/streaming stack follows.
* The vertex stage calls `water_gerstner_waves()` once per vertex; the fragment stage
  re-derives the normal detail from the same buffer via the slope fields and adds the
  foam mask. Both stages must pass the same wave count and band filter or the
  displacement and shading disagree.

## Validation

`tests/unit/renderer/test_water_waves.cpp` mirrors the model statement for statement
in double precision and pins:

* dispersion `k = 2π/λ` and phase speed `ω = sqrt(k·g)` for reference wavelengths,
* vertical displacement `A·cos(φ)` and horizontal `-q·A·sin(φ)·D` at sampled phases,
* the steepness-threshold saturate on the vertical slope term,
* flat-sea normal `(0, 1, 0)` and unit-length normals for non-degenerate seas,
* attenuation: 0 at `depth = mask_depth` scale, → 1 deep, 0 for an empty wave list,
* band linearity: low+mid+high sums equal the unfiltered sum,
* q derivation `S/(k·A)` and the buffer stride offsets (`w*2`, `w*2+1`).

Run: `.\build\windows-x64\bin\whale_tests.exe --filter water_waves`. A second gate runs
the model on a Vulkan device — `tests/unit/renderer/test_noise_water_gpu.cpp` compiles
`tests/shaders/noise_water_probe.comp` (which includes the shipping `water.glsl` and
folds the packed wave buffer) and compares displacement, slopes, normal, crest and
attenuation against the shared mirror within `2e-4`; it skips only when no device
exists.

## Defaults

| Parameter | Default | Rationale |
|---|---|---|
| gravity | 9.81 m/s² | engine units are metres; the reference's 980 is the same constant in centimetres |
| steepness threshold | 50 | the reference's constant keeping short-wave vertical slope bounded |
| waves per body | ≤ 8 | three low, three middle, two high; 16 vec4 words of parameter storage |
| mask depth | 2.0 m | waves are ~gone one body-scale depth unit from the shore |
| foam threshold | 0.55 | crest ring without flooding at the default q distribution |
| foam smoothness | 0.25 | roughly a filament width of soft edge at typical near-shore scales |

## Consumer

* `samples/landscape/main.cpp` — the `whale_landscape` sample renders the model end to
  end: a 384×384 grid over the terrain footprint with the water-column depth baked per
  vertex at setup (the level is the height 6% of a coarse heightfield sweep falls
  below), the packed wave buffer uploaded once, and `shaders/glsl/water.vert` /
  `water.frag` resolving displacement, slopes, foam and the shore thin-film alpha from
  (position, time, buffer) alone. Three consumer details worth recording:
  * **Split vertex/fragment wave fold.** The table carries 8 grid-safe waves
    (wavelength above the ~5.3 m cell, displaced in the vertex stage) plus 4 sub-grid
    chop waves the fragment stage folds into the normal per pixel — there is no
    sampling grid to alias there, which is what keeps near-camera water from reading
    flat. The push constants carry both counts.
  * **Foam threshold scales with the wave table.** The crest proxy sums per-wave
    `S * max(cos, 0)`, so its scale grows with the wave count; the sample's 8-wave
    table sums to steepness ~3.0 and passes threshold 1.6 instead of the library
    default 0.55, which would flood the whole surface.
  * `--no-water` restores the pre-water capture and `--camera x y z look-x look-y
    look-z` moves the view for close-up look-dev.
  The sample pass owns a real `Depth32Float` attachment sized to the backbuffer and
  the graph rebuilds on resize (the imported backbuffer follows the device, the
  depth texture does not), so the water depth-tests against the terrain and
  foliage: blades above the water line occlude the surface per pixel.

## Deferred work

* Reflect the scene sky instead of the flat `kSkyReflection` palette (needs a sky pass in
  the sample; the fresnel tint is already shaped for it).

## Resources read

Behaviour and technique only; no source, identifiers, comment text or shader text were
copied. `docs/design/clean-room-policy.md` and `docs/design/naming.md` were followed.
Every excerpt below is verbatim from the file at the cited lines (re-read before
committing; quotes are review evidence and live only in docs).

| Path | Lines | Excerpt | What informed this change |
|---|---|---|---|
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 101-111 | `float dispersion = 2 * PI / inWaveParams.Wavelength;` `float2 wavevector = inWaveParams.Direction * dispersion;` `float wavespeed = sqrt(dispersion * Gravity);` `float wavetime = wavespeed * inWaveRenderer.Time;` `float wavepos = dot(inWaveRenderer.WorldPos, wavevector) - wavetime;` | the phase model: wave number from wavelength, wave vector = direction · k, deep-water speed `sqrt(k·g)`, phase = k·(D·P) − c·t; taken as the spec for `water_wave_position_and_dispersion()` |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 152-166 | `float wKA = CurrentWave.Amplitude * dispersion;` `float q = CurrentWave.Steepness / wKA;` `OutWave.Normal.xy = wavesin * wKA * CurrentWave.Direction;` `OutWave.Normal.z = wavecos * CurrentWave.Steepness * saturate((CurrentWave.Amplitude * SteepnessThreshold) / CurrentWave.Wavelength);` `OutWave.WPO.xy = -q * wavesin * CurrentWave.Direction * CurrentWave.Amplitude;` `OutWave.WPO.z = wavecos * CurrentWave.Amplitude;` | the single-wave contract exactly: q = steepness/(kA), horizontal slope = sin·kA·D, vertical slope scaled by steepness·saturate(A·50/λ), horizontal WPO = −q·sin·D·A, vertical WPO = cos·A; remapped Z-up → Y-up |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 180-188 | `for (int i = 0; i <= MaxWaveRange; i++)` `{` `CurrentWave = GetSingleGerstnerWave(inWaveRenderer, inWaveParamsRT, inWaveParamsRTSampler, i, inWaterBodyIndex);` `OutWaves = AddWaves(OutWaves, CurrentWave);` `}` `//The Normal B channel must be inverted after combining waves` `OutWaves.Normal = FinalizeNormal(OutWaves.Normal);` | accumulate every wave's WPO and slope sums, then reconstruct the normal once at the end (combine-then-normalize, not per wave); the per-wave loop with a final finalize is the shape `water_gerstner_waves()` keeps |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 402-415 | `Result.LowFrequency = GetRangeGerstnerWavesNew(0, LowFrequencyMaxIndex, ...);` `Result.MiddleFrequency = GetRangeGerstnerWavesNew(LowFrequencyMaxIndex + 1, MiddleFrequencyMaxIndex, ...);` `Result.HighFrequency = GetRangeGerstnerWavesNew(MiddleFrequencyMaxIndex + 1, NumWaves, ...);` `Result.AllWaves = AddWavesNew(Result.LowFrequency, AddWavesNew(Result.HighFrequency, Result.MiddleFrequency));` | the wave list is ordered low → middle → high and a pass can fold a contiguous frequency range; band filtering is a contiguous-range fold and the three band sums re-add linearly |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 423-431 | `float ComputeWaveDepthAttenuationFactorNew(int InWaterBodyIndex, float InWaterDepth)` `{` `const float TotalErasureFactor = saturate((float)WaterBodyData.NumWaves);` `const float StrengthCoefficient = exp(-max(InWaterDepth, 0.0f) / (WaterBodyData.TargetWaveMaskDepth / 2.0f));` `return saturate(1.0f - StrengthCoefficient) * TotalErasureFactor;` `}` | the depth attenuation exactly: `saturate(1 − exp(−depth/(mask/2)))` times a zero-wave erasure factor; attenuation erases waves by depth, not by camera distance |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 11-14 | `#define Gravity 980` `#define SOLVE_NORMAL_Z 1` `#define SteepnessThreshold 50` | the three compile-time constants: gravity in cm/s² (re-scaled to 9.81 for our metre units), the vertical-slope branch enabled, and the steepness threshold 50 reused in the saturate |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 323-336 | `// Fix up tile borders by blending between them` `const float2 TileBorderDist = (UE_LWC_RENDER_TILE_SIZE * 0.5f) - abs(WorldPos);` `...` `const float BlendWavePos = dot(BlendWorldPos, WaveVector) - WaveTime;` `WaveSin = lerp(sin(BlendWavePos), WaveSin, BlendAlpha);` | the reference blends wave phase near large-world tile borders; our engine has no large-world coordinate tiling, so this contract is recorded as not applicable and no border blend is implemented |
| `resources/UnrealEngine/Engine/Plugins/Experimental/Water/Shaders/Private/GerstnerWaveFunctions.ush` | 37-61 | `FWaveParams GetWaveRTData(GerstnerWaveRenderer inWaveRenderer, Texture2D inWaveParamsRT, SamplerState inWaveParamsRTSampler, int inWaveIndex, int inWaterBodyIndex)` `{` `float2 WaveUV;` `...` `OutWaveParams.Direction = inWaveParamsRT.SampleLevel(inWaveParamsRTSampler, WaveUV, 0).rg;` `float3 TempParams = inWaveParamsRT.SampleLevel(...).rgb;` | the reference reads wave parameters from a render target (two texels per wave: direction, then wavelength/amplitude/steepness); the same two-slot packing becomes our two-vec4 storage-buffer stride instead of a texture, keeping the parameter set GPU-resident |

Public sources backing the implementation: GPU Gems 1 chapter 1,
*Effective Water Simulation from Physical Models* (Gerstner wave sum, q/A/k forms);
the linear deep-water dispersion relation ω = sqrt(g·k) (standard hydrodynamics);
Iñigo Quilez' shoreline foam notes for the crest-proxy shape. The foam crest proxy,
the noise breakup and the buffer layout are original additions.

The reference tree was read for contracts and behavior only. No code, comments,
layouts, or identifiers were copied into the engine; the excerpts above are citations,
not implementation.
