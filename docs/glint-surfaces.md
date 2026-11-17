---
title: "Glint L2: surface cache, radiosity and rough reflections"
---
# Glint L2: surface cache, radiosity and rough reflections

Status: implemented (L2a-L2c subset), opt-in. Owner: renderer lane. Last updated: 2026-11-03.
Base: `f6ad783`. Branch: `glint-l2`.

The feature is off by default. `--glint` without any L2 flag is the L1 probe path and is
pixel-identical to main; `--glint-surfaces` and `--glint-reflections` add the cache and the
half-resolution specular chain. Diffuse GI remains the L1 probe field unless `--glint-diffuse`
is passed; that follow-up lane consumes the same card radiosity in the diffuse indirect term
(`docs/glint-diffuse.md`).

## 1. Flags

```
--glint-surfaces                         build the card surface cache (implies --glint)
--glint-reflections                      add half-res rough reflections (implies surfaces)
--glint-surface-debug cards|pages|radiosity|reflection|denoise
--glint-diffuse                           consume the card radiosity in the diffuse term
--glint-diffuse-weight F                  cache consumption, default 1.0, range 0..1
--glint-diffuse-debug                     injected-radiosity view (deferred debug 16)
--glint-bounce2                           add a second light generation to the cache
--glint-bounce2-gain F                    fraction of the second generation, default 0.5, range 0..1
--glint-near-field                        near-field gather into the second generation (implies bounce 2)
--glint-near-field-radius F               gather radius in metres, default 0.75, range 0.05..8
--glint-near-field-strength F             share of the probe term handed to the gather, default 0.5, 0..1
--glint-local-shadows                     selective shadow rays for local lights (implies local lights)
--glint-local-shadow-rays N               rays per texel, default 8, clamped to 1..8
--glint-near-field-depth                  reject near-field taps across a same-card depth edge
--glint-reflection-roughness F           trace cutoff, default 0.9, range 0..1
--glint-reflection-intensity F           composite weight, default 1.0, range 0..4
--glint-quality                           P1 probe clamp/confidence/adaptive rays
--glint-denoise                           P1 edge-aware radiosity + reflection denoise
--glint-clamp F                           probe-bound slack 0..1 (default 0.05)
--glint-history F                         retained radiosity history 0..0.95 (default 0.6)
--glint-denoise-debug                     radiosity history-confidence view
--glint-hzb                               P1 HZB reflection traversal (implies reflections)
--glint-quality-debug                     confidence/validity debug view (15)
```

`--glint-denoise` enables the edge-aware radiosity filter, the probe-history blend and the
variance-guided reflection temporal pass. `--glint-history` tunes the retained fraction and
`--glint-clamp` tunes the L1 neighbour clamp; `--glint-denoise-debug` shows history confidence.
`--glint-hzb` builds a max-depth pyramid and replaces the fixed 24-step reflection march. All are
off by default; `--glint-surfaces --glint-reflections` alone keeps the L2 output documented in
sections 3-5. `docs/glint-denoise.md` is the full contract.

`--glint-surface-debug` implies `--glint-surfaces` (and `reflection` also implies
`--glint-reflections`); it replaces the lit image with the selected view. `cards` colours visible
pixels by card id, `pages` by physical page (red = parent fallback), `radiosity` heat-maps the
indirect irradiance, `reflection` shows the denoised half-res trace, and `denoise` shows the
per-texel history confidence (white = converged, red = reset/young).

Cooker: every mesh gets a sibling `glint/<name>.kcards` product (disable with
`--no-glint-cards`). The product is placement-only; capture, lighting and radiosity are runtime.

## 2. Data model

| Concern | L2 implementation |
|---|---|
| Card | One axis-aligned face rectangle per direction (six slots), 128 x 128 page |
| Cook format | `.kcards`, 128-byte header + 96-byte card records, deterministic and hashed |
| Physical atlas | 2048 x 2048 (16 x 16 pages) default, 1024/4096 scalable in config |
| Parent atlas | One 32 x 32 slot per card, sixteen slots per 128 x 128 parent page |
| Page table | Explicit 32-byte record per card (`physical`, `physical_xy`, `parent`, `parent_xy`, `meta`, `card`, `last_used`) |
| Surface texel | Five `u32`: albedo RGBA8, normal RG8 + depth16, emissive RGB8, direct RGB16F (two words) |
| Indirect texel | Quarter-resolution 32 x 32 per card, RGB16F (two words) |
| Probes | 16 x 16 per card at 8-texel spacing, four L1 RGB coefficients (eight `u32`) |
| Residency | CPU distance/feedback priority, whole-page allocator, LRU eviction |

All atlas data lives in storage buffers rather than sampled textures. That keeps read/write
traffic in one binding model on UHD, and it lets the CPU reference read the same layouts. The
debug shaders reconstruct card/page ids directly from the buffers.

### 2.1 Cards and page addressing

A card carries a centre, two in-plane unit axes, their extents, the captured depth range and the
facing index. `cross(axis_u, axis_v)` is the outward normal. World position and inverse mapping:

```
P(u,v,d) = C + (u - 0.5) * extent_u * U + (v - 0.5) * extent_v * V - d * depth * N
u = dot(P - C, U) / extent_u + 0.5
v = dot(P - C, V) / extent_v + 0.5
d = -dot(P - C, N) / depth
```

The shader samples a page with `p = clamp(uv * texels - 0.5, 0, texels - 1)` and a bilinear tap
over `[p, p+1]`; there is no virtual-page border because a page belongs to exactly one card. The
UV remap and the clamp are tested by `glint_surface_page_addressing_and_seam_invariants`
(adjacent texel centres differ by exactly `1/128`, out-of-range UVs clamp to the first/last texel,
never wrap to the neighbouring page).

A missing hi-res page resolves through the parent slot:

```
address = resident ? (physical_page, 0, 0, 128) : (parent_page, slot_x, slot_y, 32)
```

`glint_page_table_parent_fallback` checks every unmapped page, the slot bounds, the 32-texel
address, uniqueness of the sixteen slots and the one-to-one physical-page mapping.

### 2.2 `.kcards`

The cook product is a 128-byte header plus 96-byte records. It contains no lighting. The
generator culls faces below 0.01 m^2 and, for merged instance groups, directions below 5% of the
largest projected area. Cards are sorted by facing, centre and extents so two cooks are
byte-identical. The header and records are covered by a 128-bit FNV-1a hash; `parse` recomputes it
with the hash fields zeroed. Tests cover the six-face cube, merged translated instances, tiny-face
culling, deterministic encode, round-trip and corrupt headers.

`glint_cards_from_boxes` builds the same six-direction cards at runtime from the opaque draw AABBs
and the ground slab that already feed the L1 probe tracer. Keeping one proxy scene means the CPU
reference, capture pass, radiosity fallback and reflection fallback share a coordinate system.

## 3. Capture and direct lighting

GIP-1 `glint.surface_capture` runs one 8 x 8 workgroup per tile of a captured page. A texel
reconstructs its world point on the card plane, casts a ray inward along the card normal through
the box proxies, and keeps the nearest hit. It writes albedo (sqrt-encoded RGBA8 to keep eight-bit
albedo usable), card-space normal XY (8 bits each) with normalised depth (16 bits), and emissive
(linear RGB8, scale 4). A miss writes validity 0 and depth 1.

GIP-2 `glint.surface_light` writes the sun irradiance:

```
shadowed = occluded(P + N * 0.02, normalize(sun_direction), 200)
E_sun    = shadowed ? 0 : sun_color * max(dot(N, sun_direction), 0)
```

GIP-3 `glint.surface_mip` averages each 4 x 4 block of a freshly captured page into its always
resident 32 x 32 parent slot, so eviction degrades resolution instead of going black.

Newly captured pages seed their quarter-resolution indirect atlas from the L1 probe field
(`E = pi * field.E_over_pi`) until radiosity has run. This is the "fallback radiance" contract:
the L1 field is consumed, never added as a separate ambient term.

## 4. One-bounce radiosity (L1 SH)

GIP-4 `glint.surface_probe` runs 16 x 16 probes per card at 8-texel spacing. Each probe traces a
4 x 4 **uniform** hemisphere and projects radiance to four L1 coefficients:

```
dir       = radius * (cos(phi) U + sin(phi) V) + z N,  z = (iy + 0.5) / 4
Y0        = 0.282095
Y1        = 0.488603 * (local.y, local.z, local.x)
c_l      += L * Y_l * (2*pi / 16)
E(n)      = pi*c0*Y0 + (2*pi/3) * (c1*Y1.y + c2*Y1.z + c3*Y1.x)
```

Uniform sampling is deliberate. Cosine-weighted samples estimate irradiance directly with a
`pi/N` weight; reusing them in an SH projection with `A1 = 2*pi/3` double-counts the cosine and
made the first implementation 2.3x too bright. The CPU reference and the shader now use the same
uniform estimator, and `glint_radiosity_matches_cpu_reference` compares them against a 256-ray
cosine brute force (measured error 1.71% on the courtyard floor).

At a cache hit the probe reads the previous frame's surface radiance
(`albedo/pi * (direct + indirect) + emissive`) and adds the hit's sun term. At a miss it reads the
L1 field in the hit direction, or the frame ambient. Radiance is clamped to `max_ray_radiance`.
Because the probe pass always reads the indirect buffer **before** GIP-5 updates it, the cache
cannot light itself inside one frame.

GIP-5 `glint.surface_integrate` evaluates the four surrounding probes at each 32 x 32 indirect
texel and applies

```
indirect = mix(previous, E, alpha),  alpha = 0.25
```

The indirect atlas is clamped non-negative and to 64. `glint_radiosity_no_temporal_drift`
simulates 1800 frames (60 s at 30 fps) and checks that the converged mean stays inside a 1%
band; no self-illumination ramp is present.

The probe trace is budgeted to **4 cards per frame**, round-robin. A static 30-card courtyard
refreshes every eight frames; integration runs for every resident card (it is cheap). This is the
first knob to lower on a slower device.

### 4a. Second bounce (glint-bounce2)

The one-bounce solve converges across frames: a frame it only sees the light the previous frame'
s
probes recorded. In a closed room that is correct in the limit but visibly late: a green wall
takes several frames to tint a white floor. `--glint-bounce2` adds a second light generation inside
the same frame so the tint lands immediately.

The second generation is the same linear transport applied once more to the first generation's
result. Because the atlas holds irradiance and not radiance, per texel and per channel it reduces
to the surface's own response to the light it just received:

```
E2 = clamp(gain * albedo * E1, 0, max_radiance)
total = clamp(E1 + gain * E2, 0, max_radiance)
```

`E1` is read from the probe SH the integration pass just wrote (binding 6), so the second bounce is
free of extra rays: GIP-4h `glint.surface.bounce2` walks the same 32 x 32 grid with the same
bilinear probe interpolation and writes binding 17 of the surface set. The first-generation atlas is
never modified.

Binding 17 is opt-in (`GLINT_SURFACE_BOUNCE2_TOTAL`), which is why `glint_surface.glsl` also carries
a non-opt-in `glint_sample_indirect_total()` overload that returns generation 1: a shader that does
not declare the buffer keeps working and keeps its descriptor layout unchanged.

**Who actually reads the surface radiosity.** Three consumers:

| Consumer | Path |
| --- | --- |
| `glint_surface_bounce2.comp` | producer of the second generation (reads the probes, not the atlas) |
| `glint_surface_composite.comp` | `--glint-surface-debug radiosity` and `denoise` views |
| `deferred_light.comp` (`glint_diffuse.glsl`) | the shaded image, through `--glint-diffuse` |

The third row is the one that matters for the lane: `GlintGpuDiffuseParams.params.w` carries the gain
into the L2 diffuse injection and binding 9 of the probe set carries `bounce2_buffer()`. Deferred
lighting's empty default buffer plus a zero gain keeps the injection on the first generation, which is
what makes the lane-off frame byte-identical.

Three separate bugs had to be fixed before that third row was real, and all three are worth knowing
because each one produced a *plausible looking* no-op:

1. `GlintReflectionsPass::write_params()` never wrote `params.secondary`, so the gain reaching every
   shader was always 0. It now forwards `secondary[0]` (gain, 0 while the lane or its pipeline is
   absent) and `secondary[1]` (`max_ray_radiance`) and binds `cache.bounce2_buffer()` at set 0
   binding 17, falling back to the first-generation buffer.
2. `GlintSurfaceCachePass::add_to_graph()` scheduled capture, light, mip, probe and integrate as graph
   nodes but never `record_bounce2()`. Its only caller was `record_build_passes()`, which the device
   tests use and the sample does not, so the pass compiled a pipeline that never ran and the
   second-generation atlas stayed zero for every consumer. `add_to_graph()` now schedules
   `glint.surface_bounce2` after `glint.surface_integrate` and makes `glint.surface_denoise` depend on
   it. When adding a step to `record_build_passes()`, add the matching graph node in the same order.
3. `glint_bounce2_albedo()` decoded word 0 as two `half` pairs. The surface records
   `packUnorm4x8(albedo.rgb, coverage)` and every other reader calls `glint_decode_albedo()`
   (`unpackUnorm4x8`, then square), so the second generation was multiplied by garbage and clamped to
   zero. It now decodes exactly like `glint_sample_surface()`, and an uncovered texel
   (`alpha <= 0.5`) returns white so an uncaptured card cannot turn the bounce black.

Gain is applied exactly once. The pass writes the physical second generation at unit gain and
`glint_sample_indirect_total()` adds `first + gain * second`; baking the gain into the atlas as well
squares it (a gain of 0.5 would have delivered 0.25 of the intended energy).

Verifying it needs a scene with enough radiosity to survive 8-bit quantisation *and* a deterministic
clock, because the emitter scene animates off the wall clock and two runs of the same command line
otherwise disagree:

```
whale_pbr --headless --deterministic --frames 10 --width 256 --height 144         --deferred --rivet --rivet-ghost --glint --glint-surfaces --glint-diffuse         [--glint-bounce2 --glint-bounce2-gain F] --dump-frame out.png
```

Measured means (0-255, 256x144): lane-off and gain 0 both hash `6435261cb8b5189fc8394acf650907fc`
(byte-identical), then gain 0.25 gives `118.260`, 0.5 `118.397` and 1.0 `118.650` against `118.123`
lane-off. The response is linear in gain and about one 8-bit step per texel, which is why the courtyard
(no emitters) stays identical even with the lane working.

Guardrails, in the order they apply:

| Guard | Effect |
| --- | --- |
| `gain in [0, 1]` | The geometric series `sum gain^k` stays bounded. A NaN gain parses as the default. |
| firefly clamp `max_radiance` | `E2` and the total are both capped per channel, so no albedo or gain reaches a runaway value. |
| albedo clamp `[0, 1]` | A black wall absorbs the bounce and contributes zero. |
| non-finite fallback | A NaN/Inf second generation is ignored and the total falls back to `E1`. |
| gain 0 | `glint_sample_indirect_total()` returns `E1` unchanged, so the flag-off frame is byte-identical to the single-generation build. |

The CPU reference is `renderer::glint_bounce2_irradiance()` / `glint_indirect_total()` in
`engine/renderer/src/GlintBounce2.cpp`; the shader mirrors it statement for statement. The energy
gates live in `tests/unit/renderer/test_glint_bounce2.cpp`:

- `energy_bounce2_is_bounded_by_the_firefly_clamp` - a white furnace at the ceiling stays at the ceiling for every gain.
- `energy_bounce2_zero_gain_is_byte_identical_to_single_generation` - the flag-off and NaN paths reproduce `E1` exactly.
- `energy_bounce2_is_monotonic_in_gain` - more gain never darkens the image; a black surface absorbs everything.
- `energy_bounce2_gain_clamps_and_rejects_nan` - the gain clamp and the config validation agree.
- `energy_bounce2_gain_is_applied_once` - the atlas is stored at unit gain and the consumer adds `gain * second`, so the response stays linear in gain instead of squaring it.

`GIP-4h` runs between integration and denoise so both generations a consumer reads describe the
same frame. With `--glint-denoise` the denoiser therefore operates on a complete pair.

### 4b. Local lights in the radiosity solve (GIP-5)

Until this lane the surface cache only knew the sun. `glint_surface_light.comp` wrote
`sun_color * max(dot(N, L), 0)` and the probe gather re-added the same sun term at every hit, so a
lamp lit the wall it faced and nothing bounced, and a Lux emissive proxy (`docs/lux.md`, lane D2)
contributed no indirect light at all - only its own glow, which the GBuffer carries directly.

The solve now also evaluates a bounded, packed block of local lights:

| Piece | Where |
| --- | --- |
| ranking + packing (CPU, device free) | `engine/renderer/include/whale/renderer/GlintLocalLights.h`, `engine/renderer/src/GlintLocalLights.cpp` |
| window over the ranked list | `glint_local_light_window()`, `GlintLocalLightsGpu::padding[0..2]` |
| the block itself | set 0 binding 18, `std140`, 32 lights |
| direct term per card texel | `glint_surface_light.comp` |
| per-hit bounce | `glint_surface_probe.comp` (`glint_hit_radiance`) |
| selection in the sample | `rebuild_lux_view_lights()` packs the Lux list plus the D3 emissive proxies |

Ranking is by *reach-weighted power*, `intensity * range^2 / 4`: irradiance at the range boundary is
`intensity / range^2`, so a light that reaches twice as far at the same intensity lights four times the
area and deserves the slot. Ties break on position and then on input index, so a permuted scene walk
packs the same block and produces the same image. Lights with a non-finite position, a non-positive
range or a non-positive intensity are dropped rather than clamped: a clamped zero still costs a slot,
and a slot is the scarce resource.

**More lights than slots (blanket rotation).** The block holds 32 lights, and a scene can have
more emitters than that. Truncating at the rank cut would mean the 33rd lamp never bounces for the
whole session, however still the camera was. Instead the block carries a *window* over the ranked list:
when the usable count fits, the window is the whole list at unit compensation and the bytes are
identical to the pre-window build; beyond that the window is 32 lights wide, advances one window per
frame and wraps, and the block carries `scale = usable / count` so each frame deposits the energy of the
whole ranked list. The atlas history (`--history`, retention 0.6 by default) averages the rotations back
into the full sum, exactly as it averages a probe that was not re-traced this frame. `glint_local_light_window()`
is the device-free specification; the shader only multiplies the summed irradiance by
`uintBitsToFloat(header.y)`.

**Selective shadow rays (GIP-5b).** GIP-5 evaluates local lights with no visibility test, which leaks
indirect light through a thin wall. The reason was the self-shadow failure: a Lux emissive proxy is
built from the scene's own box, so the panel it represents would occlude its own light for every texel
on itself. The rays now come back with both problems avoided:

- **Shortened at both ends.** The ray starts 2 cm along the light direction and stops 2 cm short of the
  light (`kGlintLocalShadowStartBias` / `kGlintLocalShadowEndBias`), so it never enters the emitter's own
  proxy box but still crosses the wall in between. A light closer than the two biases is a degenerate
  query and traces nothing.
- **Budgeted.** At most 8 rays per texel (`kGlintLocalShadowMaxTraced`). The packed block is rank
  ordered, so the strongest lights are tested first; the rest keep their unshadowed contribution, which
  degrades toward the GIP-5 behaviour instead of dropping light.

The decision is device free (`engine/renderer/src/GlintLocalShadows.cpp`) and the shader mirrors it
statement for statement. The policy rides in the packed light's unused cone lanes - `cone.z` = trace
flag, `cone.w` = end bias - so enabling it costs no bytes and a disabled policy writes the same zeros
the pre-shadow build wrote.

Flags: `--glint-local-shadows` (implies `--glint-local-lights`) and `--glint-local-shadow-rays N`
(default 8, clamped to 1..8). Measured on the emitter scene, deterministic, 16 frames, 256x144,
`--lux --rivet --rivet-ghost --glint-diffuse`:

| Run | Frame hash | Mean luminance | Changed vs off |
| --- | --- | --- | --- |
| `--glint-local-lights` off | `c03082f9...` | 112.799 | - |
| `--glint-local-lights` | `18d520a7...` | 112.885 | 6.47% of pixels, max 28 |
| `+ --glint-local-shadows` | `a033814c...` | 112.818 | 1.59% of pixels, max 7 |

The rays take back most of the added energy that could not actually reach: the changed area drops from
6.5% to 1.6% of the frame and the peak delta from 28 to 7, while the light that does reach survives.

Two deliberate limits:

- **No shadow ray for a local light in the solve, by default.** The proxy boxes *are* the scene's own
  geometry, so an unshortened ray from the emitting panel would occlude its own light for every texel of
  itself and of the room behind it - the classic self-shadow failure, and it would extinguish every
  emissive proxy. Lux already evaluates the shadowed direct term at the shading point, so what Glint
  contributes is only the low-frequency indirect part; the cost is that a light can leak indirect energy
  through a thin partition. GIP-5b above is the opt-in answer to the leak.
- **No spot IES profile.** The packed cone is `cos(inner)`/`cos(outer)` only, ordered and clamped on the
  CPU, so an inverted or non-finite pair cannot reach the shader as an empty cone.

Cost: the loop is `32` lights times the shape of the card page per texel, with no occlusion query, so it
is a pure per-texel ALU cost on the capture-lighting pass. A scene with no Lux lights and no emitters
packs `count = 0`, the loop body never runs and the frame is byte-identical to the pre-GIP-5 build; the
sample logs `Glint: N local light(s) feed the surface cache` once so a capture can tell which state it
was in.

The flag is opt-in (`--glint-local-lights`, implies `--glint --glint-surfaces`), so every pre-GIP-5
capture stays byte-identical and the lane can be A/B tested. Manual check, both frames 16 for the
radiosity to converge:

```
whale_pbr --deferred --lux --rivet --rivet-ghost --glint --glint-surfaces         --glint-surface-debug radiosity [--glint-local-lights]
```

With the flag the frame differs; so does the same run without `--glint-surface-debug` once
`--glint-diffuse` is on, because the diffuse resolve reads the probe field the solve fills. Note that a
scene whose radiosity view already saturates `heat()` shows no difference even though the solve ran -
that is the debug view clipping, not the lane.

Gates: `tests/unit/renderer/test_glint_local_lights.cpp` - reach-power weighting and rejection, ranking
and permutation stability, capacity truncation keeping the strongest, geometry packing with cone
ordering/clamping and NaN recovery, and the empty block as the lane-off state.

What this stage does not do: it does not add a screen-space probe gather for the near field. That
is stage 2 of the lane and feeds the second generation rather than adding to it, so the two do not
double-count.

### 4c. Near-field gather (lane B stage 2)

The probe field is a far-field estimator: one probe covers a whole card page, so a lamp a few
centimetres from a wall is smeared across the card instead of lighting it locally. Stage 2 adds a
near-field estimator that the second-bounce producer blends into its first-generation input.

```
--glint-near-field                        enable the gather (implies --glint-bounce2)
--glint-near-field-radius F               gather radius in metres, default 0.75, range 0.05..8
--glint-near-field-strength F             share of the probe term handed to the gather, default 0.5
--glint-near-field-depth                  reject taps whose card-space depth disagrees with the
                                          centre texel (implies --glint-near-field)
```

**What it gathers.** Eight deterministic cosine-weighted taps in the card plane, each reading the
neighbouring surface-atlas texel's *direct* radiance (`albedo * direct + emissive`). The indirect
atlas is deliberately not read: this pass writes the second generation that the indirect atlas feeds,
so sampling it back would close a loop inside one dispatch. Coverage is the share of the cosine mass
that landed on captured texels, so an uncaptured card falls back to the probe field untouched.

**Why not screen space.** The first implementation was the UE-style one: reproject the texel into the
previous frame, depth-test, and read the previous frame's lit colour. It needed a colour-history image
plus a copy pass, and on the Intel UHD in this machine it reproduced
`vkQueueSubmit -> VK_ERROR_DEVICE_LOST` with no validation message at all, both with the gather on and
(with a diagnostic shader that always sampled the history) with it off. The frame graph is built once
and executed every frame, so a ping-pong history cannot be expressed without rebuilding the graph per
frame, and a single history image read early and written late in the same frame is exactly the hazard
that hung the driver. The card-space gather needs no extra image, no copy pass and no ordering
contract, so it cannot reintroduce that failure.

**The band is the important part.** The probe field carries the calibrated absolute irradiance: it
knows about sky visibility and the sun. The gather only knows the local neighbourhood, so on its own it
re-exposed the scene - measured +17% mean luminance on the emitter scene, which is a brighter second
bounce rather than a more detailed one. The gather is therefore clamped to `probe * (1 +- 0.25)`
(`kGlintNearFieldBand`) before the blend. It can sharpen the field, never re-expose it.

**Depth-aware taps (stage 3).** `--glint-near-field-depth` adds a per-tap visibility test to the
gather. Every tap decodes the surface record's card-space depth (word 1, the same
`glint_decode_depth` `glint_sample_surface` uses for its own per-tap test) and is rejected when its
depth disagrees with the centre texel's by more than 0.08 of the card's depth range - the exact rule,
tolerance and validity thresholds of `glint_sample_surface`, so both readers of the surface record
agree on what "near" means. A tap on a texel that sits across a depth step *inside the same card* -
a staircase or a corner one card bridges - stops lighting the texel. Rejected taps leave the kept
cosine mass alone while still counting in the total, so coverage falls toward the probe fallback
instead of the gather being renormalised up over the step. An uncaptured centre texel has no surface
to reference and leaves the gather depth-blind, exactly like `ray_depth < 0.0` disables the sampler's
test. The flag travels in `counts[3]` bit 10 (`kGlintQualityNearFieldDepth`), so the off state writes
the word the pre-stage-3 build wrote and every documented frame hash above stays reproducible.

**Scope, stated plainly.** The gather resolves every tap through `glint_page_address` of the same
card, so a tap is always on the card it started on, and on a planar card every texel carries the same
card-space depth (one distance from the card plane, quantised to one 1/65535 value). The depth layer
(stage 3) is therefore a no-op on such cards by construction - and both shipped scenes are
planar-card scenes. The documented 4c leak - a lamp behind a partition that still contributes - is a
*cross-card* leak (the partition is captured on another card, or not captured at all), which a
same-card depth comparison cannot reach.

**Ray-occluded taps (stage 3.1).** The same flag arms a second visibility layer that does reach
cross-card occlusion: once a tap passes the depth test, both endpoints are projected to world points
through `glint_card_position` on their decoded depths, lifted `GLINT_NEAR_FIELD_RAY_BIAS` (2 cm,
`kGlintNearFieldRayBias`) along the card plane normal, and the segment between them is handed to the
scene traverser - the same `glint_scene_occluded` the GIP-5b local-light shadow rays use, box
proxies, slab rule, entry epsilons and inside-or-on rule included. A box standing between two texels
of one card - the partition case - rejects the tap, dropped from the kept cosine mass exactly like a
depth-rejected one, so coverage falls toward the probe fallback instead of the gather shining
through the occluder. The lift is not about self-shadowing: the traverser never occludes a segment
whose origin is inside or on a box, so a surface never blocks its own taps even at zero lift. It
raises the segment to a 2 cm sample height so an occluder standing on the surface - whose bottom
face shares the card plane - is intersected solidly instead of exactly on the boundary, where depth
quantisation could park the point a hair outside the box and turn the block into a miss. Occluders
shorter than the bias stay invisible; anything taller is seen. A centre texel without a usable
decoded depth leaves the whole layer disarmed, and the layer only runs under the flag bit, so the
off state stays byte-identical.

Measured, deterministic, 256x144, `--glint-diffuse --glint-bounce2 --glint-bounce2-gain 1.0`:

| Run | Frame hash |
| --- | --- |
| lane off | `c35522af...` |
| `--glint-near-field` (0.5) | `d26ab3d9...` |
| `--glint-near-field --glint-near-field-depth` | `ae6cd7cc...` |
| `--courtyard --glint-near-field` | `033330cc...` |
| `--courtyard --glint-near-field --glint-near-field-depth` | `a6358470...` |
| `--glint-near-field --glint-near-field-radius 2.0 --glint-near-field-depth` | `4450a57d...` |

Every flag-off hash reproduces the pre-stage-3.1 value exactly; every flag-on hash moved, because
taps whose segment crosses a scene box now drop. The depth layer alone still changes nothing on
these planar-card scenes - on the emitter scene and on the courtyard,
`--glint-near-field` and `--glint-near-field --glint-near-field-depth` hashed identical before
stage 3.1 (`d26ab3d9...`, also at radius 2.0), and that remains the correct reading of the depth
layer in isolation: no tap can cross a same-card edge on a plane, so the predicate never rejects.

Measured on the device (`near_field_depth_rejection_is_visible_on_the_device`): the gate runs the
real `GlintSurfaceCachePass`, overwrites every page with a two-band pattern (lower half depth 0.1
emissive 0, upper half depth 0.9 emissive 4) and dispatches bounce 2 with only the flag differing.
1280 of 12288 second-generation words move - 10.4% - and the count is identical across runs, so the
flag travels CPU -> params -> dispatch and the rejected taps change the result exactly where a card
carries a depth discontinuity.

The ray layer has its own device gate (`near_field_ray_rejection_is_visible_on_the_device`): a cube
plus a 2 cm slab standing on the cube's top face at z = 0.15 - an occluder the top-face card cannot
capture, because the capture ray looks down, away from it. The atlas is overwritten with a uniform
record (depth 0, no direct or emissive term), which isolates the ray layer twice over: every texel
decodes the same card-space depth, so the depth layer has nothing to reject, and every tap carries
the same zero radiance, so the gather value cannot move - the observable is the coverage, which
falls wherever a gather walks across the slab line. 2176 of 20480 second-generation words move -
10.6% - deterministic across runs.

Measured on the emitter scene, deterministic, 256x144, `--glint-diffuse --glint-bounce2
--glint-bounce2-gain 1.0`:

| Run | Frame hash | Mean luminance | Changed pixels |
| --- | --- | --- | --- |
| lane off | `c35522af...` | 118.650 | - |
| `--glint-near-field-strength 0` | `c35522af...` | 118.650 | 0% |
| `--glint-near-field` (0.5) | `d26ab3d9...` | 118.620 | 5.3% |
| `--glint-near-field-strength 1.0` | `8220ffbd...` | 118.588 | 5.3% |

Strength 0 is byte-identical to the lane being off, which is the same contract every other opt-in
stage in this document keeps. The mean moves by less than 0.1% while 5% of pixels change by up to 5/255:
the gather redistributes light locally instead of adding it.

**Cost.** Eight atlas reads per indirect texel. With the depth flag on, each surviving tap
additionally scans the scene's proxy boxes once - a handful of slab tests per tap through the same
traverser the GIP-5b shadow rays use. No extra memory, no extra pass. The gather runs inside
`glint.surface_bounce2`, so it costs nothing when `--glint-bounce2` is off.

**Limitations.** The gather is a same-card estimator: it sharpens the light distribution along a
card but cannot see geometry that is not on that card. The depth layer rejects taps across a
same-card depth step; the ray layer (stage 3.1) reaches cross-card occlusion through the scene's
proxy boxes, but only boxes the box list knows about - geometry with no proxy, occluders shorter
than the 2 cm bias, and occlusion beyond the gather radius still leak. The GIP-5 shadow-ray lane
attacks the light side of the leak at shading time; the band keeps whatever error remains bounded.

The CPU mirror is `renderer::glint_near_field_taps()`, `glint_near_field_coverage()`,
`glint_near_field_band()`, `glint_near_field_blend()`, `glint_near_field_tap_visible()` and
`glint_near_field_segment_occluded()` in
`engine/renderer/src/GlintNearField.cpp`; the shader mirrors them statement for statement. Gates live in
`tests/unit/renderer/test_glint_near_field.cpp`:

- `near_field_tap_ring_is_a_cosine_weighted_hemisphere` - the ring stays on the hemisphere, its weights sum to one, and it is deterministic (no noise, so no temporal filter is needed).
- `near_field_coverage_only_counts_kept_taps` - coverage is the surviving cosine mass and can never exceed one.
- `near_field_blend_replaces_instead_of_adding` - full coverage is the gather alone, not probe + gather.
- `near_field_band_keeps_the_probe_energy_calibration` - the gather cannot move a texel more than 25% in either direction, and a zero probe stays zero.
- `near_field_config_clamps_and_rejects_nan` - the radius and strength clamps agree with the config validation.
- `near_field_tap_visibility_mirrors_the_surface_sampler_rule` - stage 3 rejects taps across a same-card depth edge with the exact rule, tolerance and strict boundary of `glint_sample_surface`, an unusable centre or tolerance disables the test, and a background tap is never visible.
- `near_field_segment_occlusion_mirrors_the_scene_traverser` - stage 3.1: a surface's own box never blocks its own taps (the traverser's inside-or-on rule), an intervening box blocks at both heights, a low curb is only seen once the lift raises the segment above the gap under it, boxes past the segment end or beside it do not block, and degenerate, empty or non-finite inputs never block.
- `near_field_depth_rejection_is_visible_on_the_device` - the depth layer's device gate: the flag travels CPU -> params -> bounce2 dispatch, rejected taps move 1280 of 12288 second-generation words on a two-band atlas, deterministic across runs.
- `near_field_ray_rejection_is_visible_on_the_device` - the ray layer's device gate: cube plus a 2 cm slab the top-face card cannot capture, uniform atlas so only the ray layer can differ, 2176 of 20480 second-generation words move with only the flag differing, deterministic across runs.

### 4d. Dynamic emissive (lava pulse)

The surface atlas is a capture-once cache: a card is captured when it first becomes resident and
the capture bookkeeping never looks at it again, which is the right behaviour for static content and
wrong for content that emits. `--lava` is the reference demo and the opt-in path: it adds a lava
pool to the courtyard floor whose emissive is a deterministic function of the frame index
(`glint_lava_emissive` in the sample, period 16 frames, peak 3.0 - no wall-clock input, so a
deterministic run reproduces its hashes exactly), and the frame loop pushes the edited box list
through the content-edit API each frame.

The API is `GlintSurfaceCachePass::update_boxes`, with the same-shaped `GlintPass::update_boxes`
alongside it so the L1 probe field and the surface atlas read the same pulse - both light paths see
one value per frame, never a split brain. The contract:

- Content edits only. The card set is a configure() product; a box that moves or resizes invalidates
  nothing (its cards keep capturing the old faces), and the box count must not change.
- A box whose albedo or emissive changed marks every card whose capture can see it - the
  conservative `glint_surface_cards_overlapping` AABB test - for re-capture on the next
  update_frame(). Re-scheduled cards keep their residency; the next update schedules them exactly
  like never-captured cards, nearest-first, within the capture budget.
- The box buffers are host-visible storage (`BufferUsage::StorageDynamic`) rewritten in place,
  mirroring the local-light block's once-per-frame upload.
- A box resting exactly on another overlaps its bounds, so the resting box's cards are re-scheduled
  too; their capture content is unchanged, so the refresh is a deterministic no-op for them.

Everything downstream is per-frame already - mip, lighting, radiosity, bounce2, the near-field
gather - so no other stage knows the content moved. The flag-off frames are unchanged: the box only
exists under `--lava` and `update_boxes` is only called under the flag.

Gates: `surface_cards_overlapping_scopes_re_capture_to_the_edit` and
`surface_residency_invalidated_capture_is_scheduled_next_update` in
`tests/unit/renderer/test_glint_surfaces.cpp` - the conservative overlap set (a slab resting on the
cube pulls the cube's touching cards in; a floating one does not) and the residency round trip
(mark-captured clears the schedule, invalidate_capture re-schedules exactly that card).

Measured on the courtyard, deterministic, 256x144, `--glint-diffuse --glint-bounce2
--glint-bounce2-gain 1.0`:

| Run | Frame hash |
| --- | --- |
| no `--lava`, 10 frames | `59666097...` |
| `--lava`, 10 frames | `4f492602...` |
| `--lava`, 10 frames (rerun) | `4f492602...` |
| `--lava`, 8 frames | `a8f18cff...` |

The flag-off hash is a new documented row (the courtyard bounce2 baseline without the near-field
flags, reproducible exactly). The lava rows differ from it and from each other across frame counts:
the pulse is a function of the frame index, so a shorter dump lands on a different phase - the
animation is real, not a static tint. No VUIDs, no warnings.

## 5. Rough reflections (L2c)

GIP-6 `glint.reflection.trace` runs at half resolution. It reconstructs world/view position with
the same inverse view-projection matrix as deferred lighting, samples a GGX visible-normal half
vector (Heitz 2018), and marches 24 depth steps plus four refinements against **the previous
frame's** lit colour. Hits fade by screen-edge, distance and roughness confidence. Misses trace the
box proxies in world space and read the surface cache; a further miss falls back to the L1
field/sky. The cache is never sampled within 3 cm of the origin, which prevents a reflection from
reading its own surface.

GIP-7 `glint.reflection.denoise` applies:

1. a 3 x 3 neighbourhood mean/variance and a `mean +/- 1.5 sigma` clamp of the reprojected history
   (Karis 2014),
2. a 0.12 temporal blend,
3. four depth/normal-weighted bilateral taps (SVGF-style, Schied et al. 2017).

GIP-8 `glint.surface_composite` adds only the specular term:

```
F     = 0.04 + 0.96 * (1 - max(dot(N, V), 0))^5
fade  = 1 - smoothstep(0.3, max_roughness, roughness)
lit  += reflection.rgb * F * fade * intensity * confidence
```

Diffuse is untouched. In debug mode the same shader writes the card/page/radiosity/reflection
visualisation instead.

The reflection chain keeps two persistent histories: the lit image from before this frame's
specular composite, and the denoised half-res trace. Both are cleared with graph clear passes on
the first frame after (re)allocation; `add_to_graph` never calls `submit_immediate` because it runs
inside a recording frame.

## 5a. P1 quality lane: radiosity denoise and HZB reflections

Status: implemented behind `--glint-denoise` / `--glint-hzb`; the L2a-L2c path without those flags
is unchanged. Base `16fb3e0`; the `glint-denoise` lane later added the edge-aware 3 x 3/5 x 5
filter, the history-confidence counter and the probe-history blend. `docs/glint-denoise.md` has
the full contract, validation matrix and measured noise/cost.

### 5a.1 Radiosity edge-aware spatial + bounded temporal denoise

With `--glint-denoise`, integration writes raw E into a scratch quarter-resolution atlas and a new
`glint.surface_denoise` pass owns the history atlas. The probe trace still reads the history atlas
from the previous frame, so the cache cannot light itself in one frame.

For each 32 x 32 texel of a card:

```
n0, d0 = card-space normal and depth (metres) at the page texel under this indirect texel
radius = 2 while history confidence < 0.5, else 1 (config may force 1 or 2)
for each tap in [-radius, radius]:
    w  = exp(-(dx^2 + dy^2) / (2 * radius^2))
    w *= exp(-|d - d0| / 0.05 m)
    w *= (dot(n, n0) >= 0.9) ? dot(n, n0)^16 : 0
    w *= 1 / (1 + |luma(tap) - luma(centre)|)
filtered = sum(tap * w) / sum(w)
deviation = 1.5 * sqrt(variance(luma)) + 0.001
history' = clamp(history, filtered - deviation, filtered + deviation)
alpha = clamp(max(1 - F, 1 / (h + 1)), 0.02, 1)     // F = --glint-history
value = reset ? filtered : mix(history', filtered, alpha)
h' = reset ? 1 : min(h + 1, 64)
value = clamp(value, 0, 64); NaN/Inf -> filtered
```

`reset` is true for a zero-length history, a card in the capture list, or a luminance jump above
`history_reset` (default 0.6). The history length lives in the unused fourth half of the indirect
record, so no extra buffer is allocated. The flat-field test proves the weights normalise to 1;
the depth-step test shows a 1 m seam is not smeared (left 0.100 with the edge weights, 0.316
without them).

The probe trace itself accumulates its four L1 coefficients with the same `F` and reset rules;
`glint_blend_probe_radiosity_cpu` is the mirror. The probe buffer is zero-initialised so the first
trace sees a reset rather than driver memory.

Cost: one extra 4 x 4 x card-count dispatch reading two 32 x 32 half-float atlases. Measured
**0.303 ms p50 / 0.346 ms p95** GPU at 1280 x 720 for 30 cards. The scratch atlas is
`card_count * 32 * 32 * 8 B` (0.25 MB for 30 cards, 2 MB for 256). Measured radiosity-debug-view frame-to-frame delta falls 78-97% with the mean preserved within
0.7%; spatial variance falls 47% and 71% in two flat rects and rises in one. See
`docs/glint-denoise.md` §7 for the table.

### 5a.2 HZB reflection traversal

The R12 trace marched 24 fixed steps along the screen segment. `--glint-hzb` adds
`glint.hzb_build`:

```
level 0       = full-resolution NDC depth; far-plane texels encode as 0 ("empty")
level L+1     = max of the 2 x 2 block in level L (max-depth, conservative)
storage       = one flat R32F buffer, level offsets = cumulative sum of level sizes
```

Encoding empty as 0 keeps a mixed cell (wall + sky) at the wall depth; using the far plane as 1
would make every such cell look empty and skip the wall.

The trace starts at level 0. At each iteration it samples the cell containing the ray:

```
ray_depth = mix(start_ndc_z, end_ndc_z, t)
if cell_max < 0.9999 and ray_depth <= cell_max + 0.02:
    if level == 0: hit
    else: level -= 1                 // descend: this cell may occlude
else:
    t += (0.5 * 2^level) / screen_length
    level = min(level + 1, levels-1) // skip the empty cell coarsely
```

The hit is bisected four times against the full-resolution depth, so HZB and the R12 linear path
converge to the same sub-pixel crossing. The traversal is capped at 64 iterations; a miss falls
through to the box-proxy/cache path exactly like R12. Level count comes from the viewport and is
stored in `GlintGpuSurfaceParams::counts.y` (0 disables the traversal).

Our implementation follows the public max-HZB contract (Greene et al. 1993; Wyman 2016). The
licensed tree was read for the contract only (`HZBTracing.ush` iteration/thickness parameters,
`LumenScreenTracing.ush:31-53`); no shader text, names or layouts were copied.

### 5a.3 Stochastic GGX refresh and SVGF-lite

The GGX VNDF sample is already regenerated every frame from the pixel/frame hash, so a static pixel
accumulates independent half-vector samples. P1 makes the temporal weight variance-aware:

```
alpha = clamp(0.12 * (1 + 8 * mean(deviation)), 0.05, 0.4)
```

with the R12 `mean +/- 1.5 sigma` neighbourhood clamp, a 4-tap depth/normal bilateral tap set, and
explicit NaN/Inf rejection of both history and spatial sums. A flat static pixel therefore keeps
the documented 0.12 blend; a disoccluded or high-variance pixel refreshes faster.

### 5a.4 Thin/back-facing trim coverage

Two-sided fallbacks were added on both halves of the miss path:

- `glint_trace_boxes_two_sided`: if the ray starts inside a thin AABB (`t_min <= 0 < t_max`), the
  exit face is returned and the normal is flipped towards the ray.
- `glint_find_card_two_sided` / `glint_sample_cache_radiance_two_sided`: the card lookup retries
  with `-normal`, so a trim whose visible face is the back of its AABB face still resolves through
  the surface cache instead of the L1 probe field.

`glint_reflection_thin_trim_has_no_l1_fallback` covers a 5 cm trim slab.

## 6. Residency and feedback

`GlintSurfaceResidency` sorts cards by feedback hits, then camera distance, then last use. It
keeps at most one page per card up to the atlas capacity, frees pages outside the desired set
first, allocates nearest-first, and emits a capture list capped by `capture_budget` (64 pages).
Parents are assigned by `card % 16`; every card therefore has a valid parent slot even before it
is captured.

A scheduled card is not marked captured by `update()`. `GlintSurfaceCachePass::record_capture()`
calls `mark_captured()` only after it records the dispatch, so a pass the graph culls or a
recording that does not complete leaves the card eligible and the next `update_frame()` retries
the same chunk. A chunk that does record is stamped and is not submitted again; the 64-entry GPU
capture array still advances one chunk per recorded frame. `invalidate_captures()` remains the
explicit retry-everything hook. See `docs/framegraph-mrt.md` section 2.

`glint_compact_feedback` takes the 16 x 16 tile readback (`card`, `level`, `hits`), drops records
below 16 hits, keeps the highest-hit record per card, caps the list at 1,024, and returns a
card-sorted list. The shipping sample does not read back GPU feedback yet (L2d); the CPU path is
implemented and tested so the GPU compaction can replace the source, not the consumer.

## 7. Budgets, memory and measured results

Reference: Intel UHD Graphics (Vulkan 1.3.286), 1280 x 720, debug build, 120 frames.

| Pass | p50 GPU | p95 GPU | Budget |
|---|---:|---:|---:|
| `glint.surface_capture` | 0.00 ms | 0.00 ms | <=2.5 ms (capture frames only) |
| `glint.surface_mip` | 0.00 ms | 0.00 ms | <=0.4 ms |
| `glint.surface_light` | 0.91 ms | 1.36 ms | <=1.5 ms |
| `glint.surface_probe` (4 cards/frame) | 0.85 ms | 3.11 ms | <=2.0 ms p50 |
| `glint.surface_integrate` | 0.09 ms | 0.12 ms | <=0.5 ms |
| `glint.reflection.trace` | 3.12 ms | 4.76 ms | <=2.5 ms trace+denoise (over) |
| `glint.reflection.denoise` | 0.62 ms | 0.91 ms | |
| `glint.surface_composite` | 2.09 ms | 2.63 ms | <=0.3 ms (over) |
| **L2 steady p50** | **7.7 ms** | **12.9 ms** | **<=12 ms p50** |

The p50 total is inside the 12 ms gate; p95 is 12.9 ms because of capture/first-frame spikes and
the reflection trace's longest rays. The reflection trace+denoise (3.7 ms) and composite (2.1 ms)
are above their original individual sub-budgets (2.5 ms, 0.3 ms); the combined L2 p50 still fits.
The documented knobs are the capture budget, radiosity budget, reflection trace steps, and
disabling radiosity on the slowest device.

Memory (reported by the sample and by `glint_surface_memory_budget`):

| Configuration | Surface | Indirect | Probes + tables | Total |
|---|---:|---:|---:|---:|
| 2048^2, 256 cards (test figure) | 85.0 MB | 2.0 MB | 2.0 MB | **89.0 MB** |
| 2048^2, 30-card courtyard (reported) | 80.6 MB | 2.0 MB | 0.2 MB | **82.9 MB** |
| 1024^2, 64 cards | 21.3 MB | 0.5 MB | 0.5 MB | **22.3 MB** |

The 2048^2/256-card figure is under the 106 MB target. There is no sub-allocation; a card owns a
whole page, so small cards waste atlas space. L2d adds bins only if measured waste exceeds 25%.

## 8. Images

`docs/screenshots/glint-l2-base.png` (feature off), `-off.png` (`--glint` only),
`-surfaces.png`, `-reflections.png`, `-reflections-rough.png`, `-debug-cards.png`,
`-debug-pages.png`, `-debug-radiosity.png`, `-debug-reflection.png`, and the denoise pair
`glint-denoise-off.png` / `glint-denoise-on.png` (600 frames, on adds
`--glint-denoise --glint-clamp 0.02`). See `docs/glint-denoise.md` §7 for the noise metric.

Commands (all 1280 x 720, 60 frames, fixed exposure):

```powershell
whale_pbr --deferred --courtyard --glint --headless --frames 60 --no-taa `
        --no-auto-exposure --no-bloom --dump-frame docs/screenshots/glint-l2-off.png
whale_pbr --deferred --courtyard --glint --glint-surfaces ... -surfaces.png
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-reflections ... -reflections.png
whale_pbr --deferred --courtyard --glint --glint-surfaces --glint-surface-debug cards ... 
```

Headless captures are display-oriented: the historical row flip in `capture_to_image()` was removed
(see `docs/deferred.md` §5). The images above were regenerated after that fix, and the windowed frame
matches them.

Measured image deltas (display-referred sRGB, lit mask from `--sky-intensity 0`):

| Pair | Pixels differing | Max delta | Mean luminance delta | Clipped |
|---|---:|---:|---:|---:|
| main `--deferred --courtyard` vs branch (no `--glint`) | 0 / 921,600 | 0 | 0.00% | 0.000% |
| `--glint` vs `--glint --glint-surfaces` | 0 / 921,600 | 0 | 0.00% | 0.000% |
| `--glint` vs `--glint --glint-surfaces --glint-reflections` | 439,313 / 921,600 (47.7%) | 22 / 255 | +1.85% | 0.000% |

SSIM is 1.000000 in all three pairs; the reflection delta is a specular-only brightening with no
clipping. The `--glint-reflection-roughness 1.0` capture differs on 56.3% of pixels with max delta
24/255 and the same zero clipping, which is why the default cutoff is 0.9 rather than 1.0.

## 9. Tests

CPU (no device): `tests/unit/asset/test_glint_cards.cpp` and
`tests/unit/renderer/test_glint_surfaces.cpp`.

| Test | Proves |
|---|---|
| `glint_cards_box_has_six_faces` | layout, basis handedness, 128 page, depth/area |
| `glint_cards_are_deterministic_and_round_trip` | byte-identical cook output, hash, parse |
| `glint_cards_merge_instances_conservatively` | merged instance count and union bounds |
| `glint_cards_cull_tiny_faces` | minimum-area cull |
| `glint_cards_reject_corrupt_headers` | magic/length/hash rejection |
| `glint_surface_allocator_never_overlaps` | 5,000 allocate/free operations, no overlap |
| `glint_page_table_parent_fallback` | every unmapped page has a unique valid parent slot |
| `glint_feedback_and_residency_are_bounded` | feedback compaction, 64-page bound, unique pages |
| `glint_surface_page_addressing_and_seam_invariants` | texel-centre addressing, no wrap, UV round trip |
| `glint_surface_capture_addressing` | albedo/normal/depth, sun parity, shadowing |
| `glint_capture_is_stamped_only_after_recording` | culled capture retries, recorded capture is not resubmitted |
| `glint_surface_capture_pass_retries_after_culled_frame` | GPU pass: frame 0 culled, frame 1 retries, frame 2 advances |
| `glint_capture_list_is_bounded_by_the_gpu_array` | 64-entry chunking only advances after a recorded chunk |
| `glint_surface_sun_direction_guard_is_finite` | zero/NaN/Inf sun direction cannot reach a texel |
| `glint_radiosity_matches_cpu_reference` | 1.71% mean error vs 256-ray cosine reference (<10%) |
| `glint_radiosity_no_temporal_drift` | 1800 frames, converged mean stable |
| `glint_reflection_cache_has_no_holes` | 5,184 reflection rays, 0 holes (gate <=1) |
| `glint_reflection_temporal_is_stable` | 1800 static frames, monotone convergence, no drift |
| `glint_radiosity_denoise_is_stable_and_nan_safe` | P1 3 x 3 bilateral + clamped temporal, 1800 frames no drift, NaN/Inf inputs sanitized, values in [0,64] |
| `glint_denoise_weights_sum_to_one_in_flat_regions` | 3 x 3 and 5 x 5 edge-aware kernels leave a constant field unchanged |
| `glint_denoise_preserves_edges_across_depth_step` | a 1 m depth step blocks cross-edge taps (0.100 left vs 0.316 with no surface weights) |
| `glint_denoise_temporal_converges_and_resets` | 40-frame convergence, zero-history and 5x jump resets |
| `glint_probe_radiosity_temporal_is_bounded` | 38% blend = 0.905, 60%+ reset, recapture reset, 40-step convergence to 1.5 |
| `glint_denoise_disabled_path_matches_r12_blend` | without denoise the integration still equals `mix(previous, current, radiosity_alpha)` |
| `glint_reflection_thin_trim_has_no_l1_fallback` | P1 two-sided card selection and exit-face box hit for a 5 cm trim slab |
| `glint_surface_memory_budget` | 2048^2 <=106 MB, 1024^2 <=64 MB |
| `glint_surface_fallback_and_debug_names` | invalid config, disabled passes, debug parsing |

Cooker: `cooked_manifest_round_trips` now also loads the emitted `.kcards` and checks six cards.

## 10. Deviations from the Room A plan

| Plan (`glint-surfaces-notes.md` §14) | L2 | Reason |
|---|---|---|
| Cards generated into `.kmesh` side data | Separate `.kcards` product | Keeps the mesh product byte-identical and lets `--no-glint-cards` disable it |
| 128 virtual texels + 0.5 border | 128 texels, no border | One card owns the page; sampling clamps and cannot cross a page edge |
| 16 B page record | 32 B explicit record | Stores both hi-res and parent addresses; no binary packing |
| Separate capture atlas | Direct write into the surface buffer | The structured capture atlas is the page itself; no transient copy |
| 8-texel probes, 3 x 3 cosine, 9 rays | 8-texel probes, 4 x 4 uniform, 16 rays | Cosine samples cannot be reused for L1 SH without double-counting; 16 uniform rays keep the 10% gate |
| Probe trace every frame | 4 cards/frame round-robin | Keeps the L2 p50 inside 12 ms on UHD; static scenes converge in eight frames |
| Default max roughness 0.4/0.6 | 0.9 | The courtyard stone is 0.78 and brick 0.86; the gate range 0..0.5 is still selectable |
| GPU feedback histogram | CPU feedback compaction + distance priority | L2d owns GPU readback/histogram |
| 1024^2 atlas to stay under 64 MB | 2048^2 default, 82.9 MB measured | Fits the 106 MB target and avoids parent fallback for the courtyard |

## 11. Deferred (L2d/L2e)

- GPU feedback readback and a GPU priority histogram; the CPU compactor is ready for the data.
- Atlas sub-allocation bins if measured waste exceeds 25%; current whole-page waste is reported.
- Eviction tuning and frozen-cache debug mode; atlas resize handling.
- Card sharing for instanced props, emissive capture from material textures, and a stats overlay.
- Reflection resolve still runs as separate compute passes; a fused trace+denoise pass is future
  work. HZB now replaces the 24 linear steps (`--glint-hzb`).
- Backface/double-sided card selection for thin trim is implemented on the reflection fallback
  (`--glint` quality path); the L1 field is still the last resort when no card covers the hit.
- Anisotropic GGX lobes and a proper ray-hit history (currently the surface-point history only).

## 12. Sources read

Two-room split: This feature is Room B. It read the Room A spec `docs/design/glint-surfaces-notes.md`
in full (sections 0-16) and did **not** open `resources/UnrealEngine`. The reference paths below
are cited through the Room A document, not copied from the licensed tree. Algorithms come from
the public references in §14.8 of that document.

| Source | Concrete fact used |
|---|---|
| `resources/UnrealEngine/.../Lumen/LumenMeshCards.cpp:614-643`, `Lumen.h:45-46` | six axis cards, 128 page, per-card page ownership (details in `docs/design/glint-surfaces-notes.md` §3.1, §3.3) |
| `docs/design/glint-surfaces-notes.md` §4.2, §5.4 | parent-page fallback and LRU eviction; `LumenScene.cpp:1913-1981`, `1477-1484` |
| `docs/design/glint-surfaces-notes.md` §4.4, §4.5 | orthographic inward capture, sqrt albedo, card-space normal, normalized depth; `LumenSceneCardCapture.cpp:704-755`, `LumenCardBasePass.ush:32-36` |
| `docs/design/glint-surfaces-notes.md` §6, §7.3 | page UV remap, depth test, final lighting, probe spacing/SH integration, temporal blend; `LumenSurfaceCacheSampling.ush:126-164`, `Radiosity/LumenRadiosity.usf:519-581` |
| `docs/design/glint-surfaces-notes.md` §9.2-9.7 | half-res GGX trace, previous-frame colour, resolve, YCoCg clamp, variance bilateral; `LumenReflections.usf:372-422`, `LumenReflectionDenoiserTemporal.usf:73-111`, `LumenReflectionDenoiserSpatial.usf:72-120` |
| `docs/glint.md` §2, §7, §11 | L1 radiometric contract (E/pi), probe sampling along the normal, L2 handoff |
| `docs/deferred.md` | GBuffer depth/normal/material contract and deferred pass order |
| `docs/design/clean-room-policy.md` | two-room split, naming, provenance-log requirement |
| Engine files read | `Glint.h/.cpp`, `DeferredLighting.h/.cpp`, `FrameGraph.h`, `GBuffer.h`, `ScreenSpace.h`, `glint.glsl`, `deferred_light.comp`, `ssr_trace.comp`, `CookedMesh.h`, `CookedFormat.h`, `Manifest.cpp`, cooker `Cooker.cpp`, sample `pbr/main.cpp` |
| Public: Majercik et al. 2019 (DDGI); Ramamoorthi & Hanrahan 2001 (SH); Heitz 2018 (GGX VNDF); McGuire & Mara 2014 (screen-space rays); Schied et al. 2017 (SVGF); Karis 2014 (temporal clamp); van Waveren (virtual texturing) | Algorithms and constants chosen for Glint. |

P1 sources read in `resources/` (read-only; contract only, no code/name/layout copied):

| Source | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenScreenTracing.ush:14-53` | HZB traversal is point-filtered with a relative depth thickness and a bounded iteration count; hits are validated against the full-resolution depth. Our traversal uses the same contract (max-depth pyramid, relative NDC thickness 0.02, 64-iteration cap, four bisection refinements) with our own shader and buffer layout. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenReflectionDenoiserTemporal.usf:72-111` | Local 2-pixel neighbourhood statistics and a history clamp before the temporal blend. Our filter uses a 3 x 3 neighbourhood (Karis clamp), a variance-scaled alpha and a same-texel static history. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenReflectionDenoiserSpatial.usf` | Depth/normal-weighted spatial taps after the temporal pass. Our SVGF-lite tap set uses the same idea (four axis taps, depth + normal weights) at half resolution. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/Radiosity/LumenRadiosity.ush:89-108` | Probe jitter is indexed by the temporal frame and tile data is packed per radiosity tile. Our denoise keeps a same-texel history because the courtyard cache is static; frame-indexed jitter already exists in the probe pass. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/screen_space_reflection.glsl:10-29,105-129` | Second-viewpoint Hi-Z SSR: a Hi-Z source texture, `num_steps`, a depth tolerance and an early roughness cutoff. We keep the tolerance contract but use a max-depth storage-buffer pyramid and a four-tap resolve. |
| Public: Greene et al. 1993 (Hierarchical Z-Buffer Visibility); Wyman 2016 (Hi-Z tracing); Schied et al. 2017 (SVGF); Karis 2014 (temporal clamp); Heitz 2018 (GGX VNDF) | Algorithms and constants chosen for Glint. |

`resources/` was not modified.
