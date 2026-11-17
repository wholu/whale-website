---
title: "Landscape demo graphics stack"
---
# Landscape demo graphics stack

Status: technical note. Owner: engine. Last updated: 2026-11-15.

Scope: the `whale_landscape` sample's rendering stack as wired in this lane — analytic sky,
volumetric cloud slab, cascaded shadow maps, Gerstner water, curl-noise particle flow, and the
final composite. Engine systems with their own docs (Landscape LOD, Ember, cloud shadows R12b)
keep those docs; this note covers the sample-level shaders and the performance contract.

## Additions by file

| File | What |
|---|---|
| `shaders/glsl/include/sky_gradient.glsl` | analytic sky: zenith/horizon gradient, forward-scatter glow, art-sized sun disk; one function shared by the sky pass and the water mirror |
| `shaders/glsl/include/cloud_slab.glsl` | single cloud slab 1300–1900 m: coverage+shape fBm from `include/noise.glsl`, vertical profile, 4-step sun-ray shadow march |
| `shaders/glsl/landscape_sky.frag` | fullscreen sky + adaptive 18–40 step energy-conserving cloud raymarch, per-pixel jitter |
| `shaders/glsl/landscape_post.frag` | radial chromatic aberration + vignette composite |
| `shaders/glsl/include/particle_flow.glsl` | divergence-free curl-noise flow (Bridson construction) for GPU particles |
| `shaders/glsl/water.vert/frag` | Gerstner slab (docs/water-waves.md), depth-tested, foam ring |
| `shaders/glsl/landscape.frag` | cloud shadows + CSM shadows + aerial perspective |

## Shadow integration

Set 3 carries the engine cascade contract (`include/shadow.glsl`): bindings 0–2 cascades, 4–5 the
cloud-shadow receiver in its disabled state (1×1 white map, zeroed strength block). The scene
shaders use sets 0, 1 and 3; set 2 is an empty padding layout so the pipeline-layout array stays
dense. Terrain is the only caster (depth-only pipeline, world-space vertices, identity model
block); foliage and water receive. Four 2048² D32 layers, PCSS on.

## Performance contract

Three parameter-preserving optimizations, each verified image-identical or guard-banded:

1. **Sky early-z**: the sky draws after terrain and foliage, depth-tested with writes off —
   occluded pixels fail early-z and never run the cloud raymarch.
2. **Cascade frustum culling**: the shadow pass skips chunks outside each cascade's
   guard-banded `cull_frustum` (the builder computes it for exactly this purpose).
3. **Cascade cache**: the builder snaps each cascade centre to the texel grid, so a static
   camera and light reproduce identical centres frame after frame; unchanged layers LOAD their
   previous map and draw nothing (the pbr sample's lane-E3 pattern). A moving camera re-renders
   exactly as before.

Measured: 33.2 → 44.2 fps average (vsync, 1280×720) with identical visual parameters; the cached
frame was pixel-compared against a forced-re-render frame (0 differing pixels).

## Verification

* `whale_landscape --frames N --validation` runs the stack with 0 VUID and 0 leaked objects.
* `--no-shadows`, `--no-water`, `--no-foliage`, `--camera x y z look-x look-y look-z` toggle
  features for before/after captures.
* `tests/unit/renderer/test_noise_library.cpp`, `test_water_waves.cpp` and the GPU probe
  `tests/shaders/noise_water_probe.comp` pin the math libraries the shaders share.

## Known limits

* Cascade 0's ortho box is fitted to the camera slice and does not reach the ground for aerial
  cameras; near-camera terrain in cascade 0 stays lit. The establishing camera sits at 45 m so
  cascades 1–3 cover the visible terrain.
* Foliage does not cast (an instanced depth variant is deferred); it receives.
* Cloud shadows are analytic (short march), not the R12b texture path.
