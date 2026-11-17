---
title: "Sky atmosphere, height fog, and time of day (R10)"
---
# Sky atmosphere, height fog, and time of day (R10)

The PBR sample's sky is a physically based single-scattering atmosphere with a sun disk, followed
by an exponential height-fog composite with a low-resolution volumetric froxel volume. Time of day
drives the sun direction, the directional light, the sky, and the fog from one model.

The three golden captures (`tests/golden/sky_sunrise.png`, `sky_noon.png`, `sky_sunset.png`)
are generated on the target device with `cmake --build --target whale_golden_update`; they are not
committed by the implementation lane because they are device-dependent.

## Model

| Layer | Implementation | Resolution / cost |
|---|---|---|
| Atmosphere | Rayleigh + Mie + ozone single scattering, Earth radii, Bruneton transmittance LUT | 256x64 LUT, baked once |
| Sky view | Sun-relative zenith/azimuth LUT (UE4 parameterisation) | 192x104, baked per frame |
| Sun disk | Analytic disk with limb darkening and transmittance reddening | per pixel |
| Height fog | Exponential density `density * exp(-y / scale_height)` | analytic fallback |
| Volumetric fog | Cumulative in-scattering/transmittance per froxel slice, value-noise modulated | 160x90x64, 8x8 atlas = 1280x720 |
| Time of day | Solar hour angle + latitude + declination | CPU, per frame |

The atmosphere constants live in `shaders/glsl/include/atmosphere.glsl` and are mirrored in
`engine/renderer/include/whale/renderer/Atmosphere.h`. The CPU side is unit tested; the GPU side is
covered by the sky golden captures.

Atmosphere LUTs:

- **Transmittance** is baked once because it only depends on the static atmosphere parameters.
  It stores `sqrt(transmittance)` in RGBA16F so the horizon keeps precision in the low-value
  range; the shader squares it on read. The parameterisation is Bruneton 2017, the same one used
  by UE4's `SkyAtmosphere.usf` and WickedEngine's `skyAtmosphere.hlsli`.
- **Sky view** is rebaked every frame from the transmittance LUT and the current sun. Its `u`
  axis is the azimuth *relative to the sun*, so the wrap seam always sits at the anti-sun
  azimuth; its `v` axis follows UE4's horizon-weighted mapping. It does not depend on camera
  orientation, only on camera height and sun direction.
- The **sun disk** is not stored in the LUT (0.53 degrees does not survive 192x104); it is added
  analytically with a limb-darkened profile and the same ground-level transmittance.

Fog:

- The volume is one invocation per 160x90 screen froxel column. Each invocation marches the
  visible ray once, accumulates in-scattering and transmittance at each of 64 exponential depth
  slices, and writes cumulative values into an 8x8 atlas of 2D tiles. The engine's RHI has no 3D
  textures, so the atlas is the volume.
- The composite reconstructs the view ray from the camera basis, linearises depth, blends the two
  slices that bracket the fragment distance, and applies `scene * T + scatter`. Sky pixels are
  skipped because the atmosphere already covers them.
- Devices without RGBA16F storage images fall back to the analytic height-fog integral inside the
  same composite shader. `--no-volumetric-fog` selects the fallback explicitly.
- A sub-LSB interleaved-gradient dither is applied to the fog and sky colour. The sky LUTs are
  RGBA16F; the dither exists to keep the final 8-bit swapchain gradient free of banding.

## Controls

Interactive: `[` and `]` move time of day by 15 minutes. The sky-view LUT and uniforms update
without a graph rebuild. The IBL cube is baked once at startup, so a scrubbed sun keeps the
startup ambient; restart with the new `--time-of-day` for a matching bake.

Command line:

| Flag | Default | Meaning |
|---|---|---|
| `--time-of-day H` | `10` | Solar hours in `[0, 24)`, 12 = noon |
| `--latitude DEG` | `35` | Latitude, degrees north |
| `--sky-intensity F` | `1` | Multiplier on the atmosphere sun illuminance |
| `--no-fog` | off | Disable the fog composite entirely |
| `--no-volumetric-fog` | off | Keep height fog, skip the froxel volume |
| `--fog-density F` | `0.0025` | Extinction per metre at y = 0 |
| `--fog-height M` | `120` | Exponential scale height, metres |
| `--fog-distance M` | `300` | Maximum fog distance, metres |
| `--fog-anisotropy F` | `0.6` | Cornette-Shanks Mie `g` for the fog |

Capture the three reference times:

```sh
./build/windows-x64/bin/whale_pbr --headless --frames 30 --time-of-day 6.4  --dump-frame tests/golden/sky_sunrise.png
./build/windows-x64/bin/whale_pbr --headless --frames 30 --time-of-day 12   --dump-frame tests/golden/sky_noon.png
./build/windows-x64/bin/whale_pbr --headless --frames 30 --time-of-day 17.4 --dump-frame tests/golden/sky_sunset.png
```

## Validation

- `tests/unit/renderer/test_atmosphere.cpp` covers transmittance bounds and ordering, LUT
  round-trips, phase functions, sunrise/noon/sunset geometry and intensity, froxel slice mapping,
  height-fog optical depth, and a second-difference banding check on the reference integration.
- `tests/unit/renderer/test_energy_conservation.cpp` (`--filter energy`) closes the energy gate for
  this sky, the IBL split, the sun disk and the tonemap; measured numbers and the IBL calibration
  fix are in `docs/energy-conservation.md`.
- Golden captures: `sky_sunrise.png`, `sky_noon.png`, `sky_sunset.png` under `tests/golden/`
  (captured at 1280x720, 30 deterministic frames, TAA and auto exposure off). The CTest names are
  `whale_golden_sky_sunrise`, `whale_golden_sky_noon`, and `whale_golden_sky_sunset`.
- GPU validation is expected to report zero errors/warnings with the default validation layer.

## Limitations

- Runtime IBL rebake: the [ / ] time-of-day scrub now re-renders the sky/irradiance/prefiltered
  images in place (same textures, matching UE's state-versioned atmosphere LUT re-evaluation,
  SkyAtmosphereRendering.cpp:1688-1701), so the stale-startup-sun limitation is closed.
- The volumetric volume is a screen-aligned froxel grid, not a world-space 3D texture; off-screen
  froxels are not simulated. This is the standard froxel trade-off and matches the R10 scope.
- Multiple scattering uses the single-scattering integral plus the ozone layer, scaled by the
  multi-scattering LUT bake (`AtmosphereMultiScatterPass`, see docs/cloud-sky-ao.md - the
  "no multi-scattering LUT" limitation above is closed).
- The froxel noise is static (no wind animation) to keep headless captures deterministic.

## Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphere.usf` | `UvToSkyViewLutParams` maps `u` to a zenith/azimuth direction and `v` to a horizon-weighted zenith angle; `SkyViewLutParamsToUv` inverts it; the sky-view pass integrates with `MieRayPhase` and the transmittance LUT. |
| `resources/UnrealEngine/Engine/Shaders/Private/SkyAtmosphereCommon.ush` | `fromTransmittanceLutUVs`/`getTransmittanceLutUvs` define the Bruneton mapping (`H = sqrt(top^2 - bottom^2)`); transmittance is sqrt-encoded to avoid horizon banding; `GetLightDiskLuminance` adds the sun disk analytically from the LUT. |
| `resources/WickedEngine/WickedEngine/shaders/skyAtmosphere.hlsli` | LUT sizes (transmittance 256x64, sky view 192x104, camera volume 32^3); `RayleighPhase = 3/(16pi)(1+cos^2)`; `CornetteShanksMiePhaseFunction`; `SampleMediumRGB` uses `exp(scale * height)` for Rayleigh/Mie and a triangular ozone layer. |
| `resources/WickedEngine/WickedEngine/shaders/skyAtmosphere_skyLuminanceLutCS.hlsl` | Sky luminance pass integrates 64 directions and uses `sampleCountIni = 10` with `multiScatteringApprox`; horizon-weighted sampling is used for the sky-view LUT. |
| `resources/B3DFramework/Data/Shaders/Skybox.bsl` | Skybox pass samples a prepared environment with the inverse view-projection and writes HDR colour; sun disk is part of the environment radiance. |
