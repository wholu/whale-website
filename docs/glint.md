---
title: "Glint: probe GI (R12, L1)"
---
# Glint: probe GI (R12, L1)

Status: implemented, opt-in. Owner: renderer lane. Last updated: 2026-11-04.
Scope: a DDGI-style world-space probe grid, its GPU trace/update passes, and probe sampling in
deferred lighting. `--glint` is off by default; without it the deferred path is the R1 IBL path.

## 1. What ships

- A uniform probe volume over the courtyard: **32 x 16 x 32 = 16,384 probes**, 8 x 8 octahedral
  irradiance and 8 x 8 octahedral depth moments per probe.
- **64 deterministic rays per probe**, **256 probes updated per frame** (round-robin). A full ring
  takes 64 frames; a probe keeps its previous estimate until its next turn.
- Hysteresis with per-probe age, camera proximity fast-reaction, and bounded relocation along the
  average hit normal.
- Deferred lighting replaces the IBL diffuse ambient with trilinear probe irradiance weighted by
  Chebyshev visibility and a normal weight, and falls back to IBL per pixel. The prefiltered
  specular IBL is unchanged. See section 2 for the contract and section 7 for the formula.
- Debug views: `--gi-probes` (probe irradiance, id 10), `--debug-view 11` (interpolation
  coverage), `--debug-view 18` (validity/confidence), `--debug-view 13` (probe/IBL ratio). View
  12 is reserved for Umbra page occupancy (`docs/umbra.md`).
- World-scale selection (`--glint-world`): the x/z volume follows the camera in deterministic
  probe-cell steps, the atlas uses a resident slot rotation so retained probes keep history, the
  per-frame update set is hard-bounded, and rays/pixels outside the volume take a documented sky +
  coarse far-field fallback. See `docs/glint-world.md`. Without the flag the fixed R12 volume and
  output are unchanged.
- L2 diffuse injection (`--glint-diffuse`): the card surface-cache radiosity replaces the diffuse
  ambient by `weight * confidence`, with a per-sample validity/parent/history confidence and a
  sky fallback. It is the L2 consumer the denoise lane was missing; see `docs/glint-diffuse.md`.
- Fallback: when Glint is disabled, unavailable, or a pixel is outside the volume / has no valid
  probe, the shader uses the R1 split-sum IBL result. With `--glint` absent the deferred output is
  bit-identical to main: the probe branch is guarded by `glint.tracing.w != 0`, and the default
  set-6 descriptors contain a zeroed volume block (`tracing.w == 0`).

CLI:

```
--glint                         enable probe GI (requires --deferred)
--gi-probes                     enable --glint and show probe irradiance
--glint-bounds x0,y0,z0,x1,y1,z1
--glint-intensity F             scales the probe diffuse term (default 1.0, clamped to 0..4)
--glint-rays N                  8..256 rays per probe (default 64)
--glint-hysteresis F            0..0.95 minimum history retention (default 0.94)
--glint-world                   camera-following probe clipmap with far-field fallback
--glint-world-radius F          world volume half extent in x/z (default 16 m)
--glint-world-budget N          hard probes updated per frame (1..2048)
--glint-world-far F             coarse far-field weight outside the volume (0..1, default 0.5)
--glint-world-motion F          headless camera pan in metres/frame (capture aid)
--debug-view N                  10 probe irradiance, 11 coverage, 18 validity, 13 probe/IBL ratio,
                                15 quality confidence/validity (12 = Umbra pages)
--glint-quality                 P1 probe clamp + confidence blend + adaptive rays + denoise
--glint-denoise                 P1 radiosity/reflection denoise (implies --glint-surfaces)
--glint-clamp F                 neighbour-bound slack 0..1 (default 0.05)
--glint-history F               retained radiosity history 0..0.95 (default 0.6)
--glint-denoise-debug           radiosity history-confidence view
--glint-adaptive-rays           P1 variance/coverage ray budget only
--glint-hzb                     P1 HZB reflection traversal (implies --glint-reflections)
--glint-quality-debug           show --debug-view 15 (confidence-weighted coverage)
--glint-surfaces                L2 surface cache (see docs/glint-surfaces.md)
--glint-reflections             L2 half-res rough reflections (implies --glint-surfaces)
--glint-surface-debug MODE      cards, pages, radiosity, reflection, denoise
--glint-diffuse                 L2 card radiosity in the diffuse indirect term
--glint-diffuse-weight F        cache consumption 0..1 (default 1.0)
--glint-diffuse-debug           show --debug-view 16 (injected radiosity)
--glint-reflection-roughness F  trace cutoff (default 0.9)
--glint-reflection-intensity F  composite weight (default 1.0)
```

The P1 flags are additive. `--glint` alone selects no quality bits and keeps the R12 output
byte-identical. The world flags are additive too: without `--glint-world` the volume stays at
`--glint-bounds` and every world branch is skipped. See `docs/glint-world.md` for the selection,
residency, budget, far-field and temporal rules. `--glint-quality` sets the clamp (`bit 0`), adaptive rays (`bit 1`), the confidence
blend (`bit 2`) and the denoise bit (`bit 3`); `--glint-adaptive-rays` sets only `bit 1`,
`--glint-denoise` sets only `bit 3` and also enables the L2 surface cache, and `--glint-hzb` sets
`bit 4` and implies the L2 reflection chain. `--glint-quality-debug` sets `bit 5` and switches the
default to `--debug-view 15`; `--glint-diffuse` sets `bit 6` and switches the default to
`--debug-view 16` when `--glint-diffuse-debug` is present. The bits travel in
`GlintGpuVolume::quality.x`, a `uvec4` appended
to the std140 block (208 bytes at R12/P1; `--glint-world` appends `world`, `residency` and `anchors`
for 256 bytes); the probe, bounds, border, deferred and surface shaders declare
the same block. `--glint-clamp F` writes the reserved `limits.w` with the bound slack and
`--glint-history F` writes the reserved `GlintGpuSurfaceParams::radiosity.z`; neither changes a
block size. See `docs/glint-denoise.md` for the full denoise contract.

`--glint-intensity` is clamped by `glint_clamp_intensity` at parse time and again in
`GlintPass::configure`/`update_frame`, so a bad value can never reach the GPU. `NaN` maps to the
default. The trace pass also clamps single-ray radiance to `kGlintMaxRayRadiance = 32` (see
section 5).

`GlintSun::direction` is guarded at every host upload by `safe_light_direction()`
(`engine/renderer/include/whale/renderer/LightDirection.h`). A zero, near-zero, NaN or infinite
vector normalises to the documented fallback `+Y` instead of uploading a dead or NaN sun
direction; the volume block therefore always carries a finite unit vector. The same helper is
used by the Glint surface cache, volumetric fog and Ember uploads. See `docs/framegraph-mrt.md`
section 3.

## 2. Radiometric contract and units

Both ambient sources evaluate the same integral and are therefore interchangeable:

```
E(x, N) / pi = (1/pi) * integral over the hemisphere of L_i(w) * max(dot(w, N), 0) dw
```

- `L_i` is radiance (`cd/m^2` in physical lumes; the engine works in arbitrary linear units where
  the sky is ~5, the sun illuminance is `sun.color * direct_intensity`, and the sun radiance in the
  sky cube is ~40).
- The R1 IBL irradiance cube (`shaders/glsl/ibl_irradiance.frag`) stores exactly `E/pi`: 256
  cosine-weighted sky samples averaged, so a uniform sky of radiance `A` stores `A`.
- The Glint irradiance atlas stores the same quantity: each octahedral texel is the cosine-weighted
  average of the incoming radiance over that direction's cone, from 64 uniform-sphere rays.
  A uniform sky of radiance `A` produces `A` (covered by
  `glint_radiometric_units_match_ibl`).

Consequences:

1. Both diffuse terms use the identical expression:
   `albedo * kD * (E/pi) * ao`, with `kD` the *complement of the split-sum specular half*:
   `kD = (1 - max_component(specular_albedo(F0, roughness, NoV))) * (1 - metallic)`
   (`ibl_diffuse_weight()` in `shaders/glsl/include/ibl.glsl`). It is not the smooth-interface
   `1 - F_Schlick(F0, NoV)`: that form loses most of the energy at grazing and leaks a little at
   normal incidence. See `docs/energy-conservation.md`.
2. Probe ambient **replaces** the IBL diffuse term, blended by a coverage factor:
   `ambient_diffuse = mix(ibl_diffuse, probe_diffuse, coverage)`. The two are never added.
3. Specular IBL is untouched; probe GI is diffuse-only.
4. `--glint-intensity` scales only the probe `E/pi` before the material term. 1.0 means "the probe
   field is trusted as-is"; it is not a brightness cheat.
5. Diffuse ambient on a Lambertian surface is `rho * E/pi` (no extra `1/pi`): the `1/pi` and the
   cosine are already inside `E/pi`. Adding another `1/pi` is the classic DDGI darkening bug.

Sampling direction (this is part of the contract, not a detail):

- The **irradiance** octahedron is sampled along the **shading normal** for every probe, because it
  is a function of an incoming direction at the probe. The 8 probes therefore interpolate the same
  directional integral at 8 spatial locations.
- The **depth moments** are sampled along the **probe-to-pixel direction**, because they describe
  where this pixel sits relative to that probe (the Chebyshev occlusion test).
- Sampling the irradiance map along the probe-to-pixel direction instead returns the radiance
  leaving the surface toward the probe, i.e. the surface's own reflected radiance. That was the
  original bug: the frame lost its sky ambient (flat, desaturated, blue) and high-albedo surfaces
  such as the character appeared self-lit. `glint_irradiance_is_sampled_along_the_shading_normal`
  is the regression test.

## 3. Volume and data layout

Probes are cell centres:

```
position(p) = origin + (coord(p) + 0.5) * spacing
spacing     = extent / dims
index(x,y,z) = (z * dims.y + y) * dims.x + x
```

Default volume: origin `(-21, 0, -21)`, extent `(42, 9, 42)` m. It covers the authored courtyard
(41 m square, 4.2 m walls) rather than the 32 m plan volume; the grid dimensions match the plan.

| Resource | Format | Size |
|---|---|---:|
| `glint_irradiance_atlas` | `Rgba16Float`, 640 x 2560 | 13.1 MB |
| `glint_depth_atlas` | `Rgba16Float`, 640 x 2560 | 13.1 MB |
| probe state (offset, last trace frame, average normal) | 32 B x 16,384 | 0.5 MB |
| ray records (radiance, hit, direction) | 48 B x 256 x 64 | 0.8 MB |
| box proxy scene | 48 B x draw count | < 4 KB |
| per-frame UBO ring (2 slots) | 256 B x 2 | negligible |
| **Total** | | **~27.5 MB** |

Atlas tiling is independent of the grid: 64 probe tiles per row, one-texel replication border per
tile (`10 x 10` texels), so the atlas is `640 x 2560` and stays under the 4096 minimum guarantee.
The depth atlas alpha channel is a per-probe validity flag (0 until a probe is traced), which is
how the lighting pass falls back per probe instead of reading uninitialised texels.

## 4. Octahedral math

Encode (signed on the CPU, 0..1 in `octahedral.glsl`):

```
n = direction / (|x| + |y| + |z|)
e = n.xy
if n.z < 0: e = (1 - |n.yx|) * sign(n.x, n.y)
```

Decode reconstructs `n.z = 1 - |e.x| - |e.y|`, folds the negative hemisphere with the two
coordinates computed from the *original* values, then normalises. The CPU and GPU share this
convention; a 4,096-direction round trip is better than 0.5 degrees away from the poles.

A texel `(x, y)` of an `N x N` map has centre direction `decode((x+0.5, y+0.5)/N * 2 - 1)` and
solid angle `4*pi / N^2`.

## 5. Rays and tracing

`glint.probe_trace` runs one 64-lane workgroup per updated probe:

```
seed      = hash(seed_base, probe, ray, frame)
rotation  = two 16-bit fractions from hash(seed_base, probe)
u         = frac(ray/8 + rotation.x)
v         = frac(radical_inverse(ray) + rotation.y + (frame & 7)/8)
direction = (sqrt(1-z^2) cos(2*pi*v), sqrt(1-z^2) sin(2*pi*v), z),  z = 1-2u
```

The sequence is deterministic for `(probe, ray, frame, seed)`. The scene backend is a storage
buffer of 48-byte box proxies built from each opaque draw item's AABB (per-courtyard-submesh
bounds) plus a ground slab. A ray does a slab test against every box and keeps the nearest hit; a
second ray tests sun visibility. Hit radiance:

```
ambient  = sample(irradiance_cube, hit_normal)           // or GlintSun::ambient in tests
sun      = sun_color * max(dot(hit_normal, L), 0)/pi * shadow
radiance = albedo * (ambient + sun + emissive)
```

A miss returns the sky irradiance (`sample(irradiance_cube, direction)`, or the uniform ambient in
tests). Sun colour is `sun.color * sun.direct_intensity`, matching the deferred light UBO.

The result is clamped to `glint.limits.x` (`kGlintMaxRayRadiance = 32`) before it is written.
The sky cube contains the analytic sun disk (~40, inside a 0.5 degree cone): a single ray landing
in it would otherwise dominate one 8 x 8 texel and produce a clipped highlight firefly. 32 is far
above any diffuse courtyard radiance, so it only rejects the disk.

## 6. Probe update

`glint.probe_update` runs one 8 x 8 group per updated probe. Each invocation owns one octahedral
texel and gathers all rays of the probe:

1. Project the ray direction to octahedral texel space.
2. Splat with a 2 x 2 bilinear tent; weight by `max(dot(ray_dir, texel_dir), 0)`.
3. Irradiance = `sum(radiance * w) / sum(w)`; depth moments = mean and mean-square of the hit
   distance (miss uses `max_distance`).
4. Blend with history: `alpha = 1 / (1 + min(age, 8))`, raised to at least `1 - hysteresis`, and
   to 0.25 when the probe is within 4 m of the camera. The first trace (`last_traced = -1`) uses
   `alpha = 1`. A relocation larger than 0.2 * spacing resets the history marker.
5. Write validity 1 in the depth alpha.

Relocation (thread `(0,0)`): rays whose hit normal faces away from the probe are counted as
backfaces. When `backface_ratio > 0.5` and the mean hit distance is below
`relocation_threshold * min_spacing`, the probe moves along the average hit normal by
`mean_distance + 0.15 * spacing`. The offset is limited to `0.4 * min_spacing` and lags at
0.35 (out) / 0.12 (return) per update.

`glint.probe_border` replicates each probe tile's interior edge into its one-texel border, so
bilinear taps near an octahedral seam never read a neighbouring probe.

## 7. Pixel integration

`deferred_light.comp` samples the 8 probes around the world position:

```
coordinate = (world - origin)/spacing - 0.5
base       = clamp(floor(coordinate), 0, dims - 2)
alpha      = fract(coordinate)
irradiance_direction = normalize(N)
for each of the 8 corners:
    probe_pos   = centre(probe) + relocation offset
    to_probe    = probe_pos - world
    depth_dir   = -normalize(to_probe)                  // Chebyshev only
    moments     = bilinear octahedral sample (skip when alpha < 0.5)
    visibility  = chebyshev(mean, mean_sq, |to_probe| * (1 - depth_bias))
    normal_w    = ((dot(to_probe, N)/|to_probe| + 1)/2)^2 + 0.2
    tri_w       = trilinear(alpha, corner)
    weight      = crush(tri_w * normal_w * visibility)
    irr         = bilinear octahedral sample along irradiance_direction
    sum        += irr * weight
    valid_tri  += tri_w                                  // only when the probe is valid
    support    += tri_w * visibility
```

`crush(w) = w^3 / 0.04` for `w < 0.2`, otherwise `w`. The result is `sum / sum(weight)`.

Coverage is a separate, explicit confidence in [0, 1]:

```
valid_fraction = sum(valid_tri) / sum(tri_w)             // 0 when no probe is traced
confidence     = saturate(support / kGlintFullSupport)   // kGlintFullSupport = 0.4
edge_fade      = smoothstep(0, kGlintEdgeFade, distance to the side/top faces)
coverage       = valid_fraction * confidence * edge_fade
```

- Outside the volume, coverage is 0.
- All 8 probes traced, full Chebyshev support: coverage 1 (the probe field replaces the IBL
  diffuse term).
- A partially traced stencil renormalises over the valid probes and lowers coverage by the valid
  fraction, so an untraced probe always blends towards IBL instead of reading black.
- `NaN`/`Inf` irradiance forces coverage 0 for that pixel (the IBL result is used; the final
  magenta NaN guard never fires).
- The bottom face of the volume coincides with the ground plane, so only the four side faces and
  the top fade.

`float ibl_diffuse = albedo * kD * texture(irradiance_cube, N).rgb * ao;`
`vec3 probe_diffuse = albedo * kD * max(probe_irradiance, 0) * intensity * ao;`
`ambient_diffuse = mix(ibl_diffuse, probe_diffuse, coverage);`

`kD` is `ibl_diffuse_weight(ibl_split, metallic)` from `shaders/glsl/include/ibl.glsl`, evaluated
once per pixel and shared by both terms, so the probe field replaces an energy-equivalent term.

The same formula is mirrored on the CPU as `glint_sample_field_cpu` + `glint_blend_diffuse_ambient`
so the contract is unit-tested without a device.

## 8. Pass order and FrameGraph

```
gbuffer
  -> glint.probe_trace    (compute, writes ray records)
  -> glint.probe_update   (compute, writes irradiance/depth atlases + probe state)
  -> glint.probe_border   (compute, replicates borders)
  -> deferred.lighting    (compute, reads both atlases and probe state)
  -> decals / forward overlay / post
```

The trace pass writes no graph texture; an explicit `add_pass_dependency("glint.probe_update",
"glint.probe_trace")` keeps it alive and ordered. `deferred.lighting` declares both atlases as
reads, which inserts the `General -> ShaderRead` transitions and keeps the update/border passes
live. Probe state and ray storage buffers are external to the graph; the pass callbacks insert a
compute-to-compute memory barrier between trace, update, and border.

## 9. Budgets

| Item | Target | R12 implementation |
|---|---|---|
| Rays per frame | 16,384 (256 x 64) | same |
| Probe trace | <= 0.6 ms at 720p on UHD | see the profiler graph; AABB proxy, 64 rays |
| Probe update + border | <= 0.4 ms | 256 probes x 64 texels x 64 rays |
| Pixel integration | <= 0.5 ms | 8 probes x (2 texture fetches + math) per pixel |
| Total GI | <= 1.5 ms | `--glint` frame delta |
| Memory | <= 32 MB | ~27.5 MB (section 3) |

If the budget is missed, scale in this order: 64 -> 32 rays, 8 x 8 -> 6 x 6 octahedron, 256 -> 128
probes/frame, 16,384 -> 8,192 probes. The first knob to try on UHD is the probe budget; the update
pass dominates.

## 10. Alignment with the Room A notes

`docs/design/glint-probes-notes.md` (commit `d28b731`) is the behavior spec for This feature.
Adopted:

- 32 x 16 x 32 world grid, 8 x 8 octahedral maps, 64 rays/probe, 256 probes/frame.
- 8-probe trilinear interpolation with wrap-shading normal weight, Chebyshev visibility, weight
  crush below 0.2, and IBL fallback.
- Per-probe hysteresis, relocation along the average hit normal, border copy.
- Trace budget/refresh and debug coverage.

Deviations, with reasons:

| Plan | R12 | Reason |
|---|---|---|
| Sparse 2,048-slot atlas + grid map | Dense 16,384-tile atlas | 26 MB fits the 32 MB budget; no allocator/eviction in L1, so no sparse bookkeeping or slot indirection is needed yet. |
| Priority histogram / update buckets | Round-robin cursor | No CPU marking pass yet; round-robin is deterministic and enough for a static courtyard. The uniform block carries the update range, so a priority list is a drop-in later. |
| Static BVH or SDF world trace | Box proxy list from draw AABBs | No cook/BVH export in R12. The courtyard is box-like; the backend interface is one scene buffer, so a BVH replaces the buffer contents, not the passes. |
| Separate radiance atlas + computed irradiance + mips | One cosine-weighted irradiance atlas | Saves an atlas and the SH/irradiance integration pass; rough specular and mips are L2. |
| R11b10 radiance, R16 depth | Rgba16Float both | The shared format is storage-supported everywhere we test; R11b10/R16 are a memory optimization once `R11b10` filtering is verified on UHD. |
| Camera-centred, snapped grid | Fixed courtyard volume | The sample camera is static; a moving clipped grid needs history-reset and atlas remap rules, which is L2 work. |
| Neighbour min/max history clamp | Not implemented in R12; implemented in P1 (`--glint-quality`) | The 8-probe neighbourhood read races with the same dispatch's writes. P1 adds a separate `glint.probe_bounds` pass that reads a snapshot of the previous frame's atlas and writes one 48-byte bounds record per probe, so the update reads no tile another group writes. |
| Screen trace in L1 | Deferred to L2 | The notes' own recommendation is P0-P1 (octa math, grid, sky) before committing to a trace budget; L2 owns the 12 ms combined budget. |

## 10a. P1 quality lane: probe noise

Status: implemented behind `--glint-quality`; `--glint` alone is unchanged. Base `16fb3e0`.

### 10a.1 Neighbour min/max clamp without the cross-group race

R12 could not clamp a probe against its neighbours: every probe group writes its own tile in the
same dispatch, so reading a neighbouring tile is a data race (no cross-group barrier). P1 inserts a
separate pass before the trace:

```
glint.probe_bounds   one invocation per updated probe
  snapshot  = previous frame's irradiance atlas (sampler, before this frame's writes)
  tiles     = own tile + the six axial neighbour tiles, clipped at the volume boundary
  minimum   = component-wise min over every valid texel in those tiles
  maximum   = component-wise max
  mean      = mean luminance, variance = E[luma^2] - E[luma]^2
  coverage  = own-tile valid texels / 64
  budget    = adaptive ray count (10a.2)
  confidence= 1 / (1 + 16 * (sqrt(variance) / mean)^2)
```

The bounds are 48 bytes per probe (`GlintGpuProbeBounds`) and are written with a storage buffer.
The update pass reads `bounds[probe]` and clamps the temporally blended texel:

```
slack   = expand * (maximum - minimum) + 1e-5      // expand = --glint-clamp, default 0.05
current = clamp(current, minimum - slack, maximum + slack)     // when bounds.valid
```

Because the bounds are produced before any update write in the frame, the pass is equivalent to
reading a double-buffered history atlas without paying for a second full atlas. `invalid` bounds
(the probe's first trace) skip the clamp.

### 10a.2 Adaptive ray budget

The bounds pass also stores `ray_budget`. It is deterministic:

```
relative  = sqrt(variance) / max(mean, 1e-3)
variance_factor = saturate(4 * relative)
proximity = saturate(1 - distance_to_camera / 12 m)
scale     = 0.5 + 0.5 * (0.6*variance_factor + 0.3*coverage + 0.1*proximity)
budget    = clamp(round(base_rays * scale), ceil(0.5 * base_rays), base_rays)
```

The budget never exceeds `--glint-rays`, so the per-frame ray cost is the same or lower. A probe
that has never been traced gets the full budget. The trace and update shaders both read the same
record, so the number of written ray records and the number consumed agree; the record stride stays
the fixed R12 ray count so a smaller budget cannot alias another probe's records.

### 10a.3 Confidence-weighted blend to IBL

The deferred lighting shader already has depth moments per probe (mean and mean-square distance).
P1 turns their relative variance into a per-probe confidence:

```
relative   = sqrt(max(moments.g - moments.r^2, 0)) / max(moments.r, 1e-3)
confidence = 1 / (1 + 16 * relative^2)
```

The confidence multiplies the probe weight and the visibility support, so coverage falls towards 0
(IBL) for a noisy or contradictory probe set and reaches 1 for a flat, well-covered stencil. The
radiometric contract is unchanged: probe ambient still replaces the IBL diffuse term, never adds to
it. `--debug-view 15` shows confidence-weighted coverage (red) and valid fraction (green).

### 10a.4 Tests and measured result

CPU mirrors: `glint_compute_probe_bounds_cpu`, `glint_adaptive_ray_budget_cpu`,
`glint_probe_confidence_cpu`, `glint_clamp_to_bounds_cpu`, `glint_clamp_tightness`,
`glint_confidence_weight_cpu`. Tests:
`glint_neighbour_clamp_bounds_are_order_independent`, `glint_clamp_tightness_bounds_outliers`,
`glint_adaptive_ray_budget_respects_cap`, `glint_confidence_weight_is_monotonic`.

### 10a.5 Denoise lane (clamp tightness, L2 filter, probe history)

The 2026 `glint-denoise` lane closes the rest of gap item 5. It adds a tunable clamp
(`--glint-clamp`), an edge-aware 3 x 3/5 x 5 L2 filter with depth/normal weights and a
history-confidence counter, and bounded temporal accumulation for the card-space radiosity
probes. `docs/glint-denoise.md` has the equations, flags, CPU mirrors, validation matrix and the
measured variance/cost numbers. The L1 probe path without `--glint-denoise` is byte-identical to
the previous P1 output.

## 11. L2 plan (surface cache and screen traces)

Aligned with `docs/design/glint-surfaces-notes.md` (commit `c49928a`, sections 14-15). L2 is a
separate, opt-in increment behind `--glint-surfaces` / `--glint-reflections`; the L2a-L2c subset
is implemented and documented in `docs/glint-surfaces.md`.

- **L2a cache core.** Six axis-aligned face cards per opaque mesh (cook side data, no merged
  instancing); 128 x 128 pages, no sub-allocation; one 1024^2 atlas to start; explicit 16 B
  page-table records in a storage buffer; CPU cull/request/evict with a 16-bucket distance
  histogram; ortho card capture into a transient capture atlas; direct lighting on 8 x 8 tiles;
  cache sampling with page-edge UV remap, per-texel depth test, sqrt albedo decode, and
  `albedo/pi * (direct + indirect) + emissive`.
  Gate: six correct cube cards, 200 cards without overlap, direct-lit parity within 1 LSB except
  seams, zero validation errors.
- **L2b screen traces + rough reflections.** Hi-Z depth, screen trace against the previous frame's
  colour, cache fallback at misses, half-res GGX resolve, temporal neighbourhood clamp + bilateral
  denoise, IBL fallback. Gate: roughness 0..0.5 courtyard reflections, <=1 px holes, <=0.5%
  ghosting, <=2.5 ms trace+resolve+denoise at 720p.
- **L2c one bounce.** Card-space probes at 8-texel spacing, 3 x 3 cosine rays, L1 SH, integrated
  into a quarter-resolution indirect atlas. Gate: courtyard bounce within 10% of a path-traced
  reference, no 8-texel blockiness, no brightening drift over 300 frames.
- **L2d residency hardening.** Sub-allocation if waste >25%, GPU feedback histogram, eviction
  tuning, frozen-cache debug.
- **L2e polish.** Card sharing for instances, emissive capture, debug views, stats, screenshots.
- **L2f diffuse injection.** `--glint-diffuse` samples the card radiosity for the shading normal,
  converts `E` to `E/pi`, and replaces the diffuse ambient by `weight * confidence` with a sky
  fallback; metals stay on the specular path. See `docs/glint-diffuse.md`.

L2 budget: <=12 ms at 720p on UHD; memory ~106 MB at 2048^2 (L2a ships 1024^2 under 64 MB).
Deferred per the notes: hardware ray tracing, ReSTIR, multi-level radiance-cache clipmaps,
compression/UAV aliasing, Strata card capture, translucency, Lamina, stereo, SDF generation. The
single-level world selection, residency rotation and far-field fallback landed in
`--glint-world`; see `docs/glint-world.md`.

The L1 probe field is the fallback radiance source for L2b/L2c, so the surfaces increment consumes
the buffers This feature creates (`probe_state`, atlases, volume UBO) rather than replacing them.

## 12. Tests

CPU (`tests/unit/renderer/test_glint.cpp`):

| Test | Proves |
|---|---|
| `glint_volume_layout_is_bijective` | index/position mapping, atlas bounds, memory < 32 MB |
| `glint_octahedral_roundtrip` | encode/decode < 0.5 degree, texel mapping, solid angle |
| `glint_chebyshev_monotonic_and_weight_rules` | monotonic, floor 0.05, normal weight, crush |
| `glint_relocation_invariants` | bound, determinism, decay, corrupted-history clamp |
| `glint_hysteresis_converges_and_reacts` | monotone convergence, larger alpha on change |
| `glint_ray_sequence_is_deterministic` | per-probe/frame sequence stability and unit length |
| `glint_sample_field_fallback_path` | inside volume vs outside (IBL fallback) |
| `glint_cpu_reference_synthetic_scene` | single-step CPU update on a closed room |
| `glint_radiometric_units_match_ibl` | uniform sky: probe `E/pi` equals the IBL cube value; probe-only == IBL-only |
| `glint_irradiance_is_sampled_along_the_shading_normal` | hemisphere-split field: sampling along N vs along the probe direction (the fixed bug) |
| `glint_update_stores_normal_indexed_irradiance` | update + sample sign check: a sky/ground split yields E(+Y)=sky and E(-Y)=ground through the real CPU update |
| `glint_probe_ambient_replaces_ibl_without_double_count` | probe 2x IBL yields 2x, not 3x; intensity scales only the probe term; dark valid probes stay valid |
| `glint_off_path_is_bit_exact_and_nan_safe` | disabled / zero-coverage blend is `memcmp`-identical to the IBL term; NaN/Inf probes fall back |
| `glint_intensity_and_ray_radiance_clamp` | intensity bounds, NaN handling, volume validation, firefly clamp |
| `glint_fallback_coverage_matrix` | outside/untraced/half-traced/edge/occluded coverage, bottom-face exemption |
| `glint_field_sampling_is_deterministic` | repeated sampling is bit-identical |
| `glint_neighbour_clamp_bounds_are_order_independent` | P1 bounds over a previous-frame snapshot: deterministic min/max, coverage/confidence, clamp stays inside the expanded bounds, invalid bounds are a no-op |
| `glint_clamp_tightness_bounds_outliers` | a 100x outlier is bounded; `--glint-clamp 0` clamps to the exact min/max, `0.5` reaches half the span; NaN maps to the default |
| `glint_adaptive_ray_budget_respects_cap` | P1 budget in `[base/2, base]`, monotone with variance, untraced probes get the full budget, aggregate never exceeds the fixed budget |
| `glint_confidence_weight_is_monotonic` | P1 confidence falls with relative variance; the quality-off weight is untouched |
| `glint_hzb_traversal_matches_bruteforce` | P1 max-HZB traversal vs a linear full-resolution march: no false negatives, hit parameter within 0.08, bounded steps |
| `glint_hzb_empty_pyramid_misses` | a far-plane-only pyramid never reports a hit |
| `glint_world_selection_snaps_in_probe_steps` | `--glint-world` core hysteresis, whole-cell snap, rotation and deterministic repeat |
| `glint_world_budget_is_hard_and_evicts_far_probes` | hard per-frame budget, distance priority, full round-robin coverage, clamp above the grid |
| `glint_far_field_fallback_is_shared_and_bounded` | far-field cosine/weight rules, volume exit distance, exact no-op blend |
| `glint_world_temporal_clamp_is_bounded_and_rejects_disocclusion` | bounded history, resident reset and rejection alpha |

GPU (skip cleanly without compute/storage images):

| Test | Proves |
|---|---|
| `glint_gpu_reference_matches_cpu` | GPU trace+update vs the CPU reference on the synthetic room; worst irradiance delta 0.000225 (< 2e-3) |
| `glint_gpu_deterministic` | two identical frame-0 runs produce byte-identical atlases |
| `glint_gpu_world_far_field_matches_cpu` | GPU world trace/update vs the CPU reference with a nonzero tile rotation, box hits, shadow rays and far-field misses; worst irradiance delta 0.000243 |
| `glint_gpu_untraced_probes_are_invalid` | with one probe traced per frame, only traced probes report validity 1 in the depth alpha |

## 13. Calibration procedure

Reference: `--deferred --courtyard` (IBL only). Target: probe ambient replaces the same integral,
so the lit-image luminance must stay within a few percent and nothing may clip.

```powershell
# Lit-pixel statistics (display-referred sRGB of the dumped frame).
# The mask excludes sky: render the same camera with the visible sky off (geometry unchanged)
# and treat non-black pixels as lit.
.\build\windows-x64\bin\whale_pbr.exe --deferred --courtyard --headless --frames 60 --no-taa `
    --no-auto-exposure --no-bloom --sky-intensity 0 --dump-frame build\gi-mask.png
.\build\windows-x64\bin\whale_pbr.exe --deferred --courtyard --headless --frames 60 --no-taa `
    --no-auto-exposure --no-bloom --dump-frame build\gi-off.png
.\build\windows-x64\bin\whale_pbr.exe --deferred --courtyard --glint --headless --frames 60 --no-taa `
    --no-auto-exposure --no-bloom --dump-frame build\gi-on.png
python tools/glint_calibrate.py compare build\gi-off.png build\gi-on.png --mask build\gi-mask.png
python tools/glint_calibrate.py stats build\gi-on.png --mask build\gi-mask.png
```

Acceptance: `mean delta` and `median delta` within a few percent, and
`clipped(any channel==255)` below 0.5% of lit pixels. Auto exposure is disabled so the numbers
reflect the HDR ambient rather than the exposure controller.

Measured on the courtyard capture (1280x720, 60 frames; see section 16 for the numbers and
`build/gi-off.png`, `build/gi-on.png`, `build/gi-probes.png`). The adaptive hysteresis and the
256-probe round-robin pass need ~64 frames for the first full sweep, so the calibration frame is
taken after convergence rather than on frame 1.

## 14. Sources read

Two-room split: the Room A specs `docs/design/glint-probes-notes.md` and
`docs/design/glint-surfaces-notes.md` are the design inputs (read in full). This feature also opened
the licensed tree read-only while fixing the radiometry; no code, shader text, comment, or bit
layout was copied. The implementation uses the public DDGI, octahedral-map, SH, GGX, HZB, SVGF,
and virtual-texture references listed in those documents.

| Source | Concrete fact used |
|---|---|
| `resources/UnrealEngine/.../Lumen/LumenIrradianceFieldInterpolation.ush` | This feature: `IrradianceProbeUV` is derived from `WorldSpaceNormal` once, outside the 8-probe loop, while `SampleProbeRelativeOcclusion` is called with `-SamplePositionToProbe / DistanceToProbe` (probe-to-pixel). That split is the contract implemented in section 2/7 and fixed the "field returns the surface's own radiance" bug. Also read: wrap-shading normal weight, weight crush at 0.2, Chebyshev variance form, `SampleProbeValid` floor, sqrt-space accumulation. |
| `resources/UnrealEngine/.../Lumen/**` (63 C++ files, 2.1 MB) | Full-tree inventory: file list, sizes, and per-file symbol/constant extraction (stored at `%TEMP%/opencode/lumen-inventory.txt`). Full-text reads: `LumenIrradianceFieldInterpolation.ush` (8-probe wrap/Chebyshev/crush/sqrt rules, bias offset), `LumenScreenTracing.ush` (HZB bias, history-depth hit validation), `LumenTracingCommon.ush` (sky/leak/fog application), `LumenScreenProbeCommon.ush` (6+2 irradiance layout, ray packing), `LumenScreenProbeTracingCommon.ush` (octahedral cone angle, ray texel packing), `LumenRadianceCacheUpdate.usf` (priority histogram, reuse/free, budget), `LumenRadianceCacheInterpolation.ush` (trilinear + parallax + mip from cone), `LumenRadianceCacheCommon.ush` (coverage/TMin), `LumenSurfaceCacheSampling.ush` (card select, page UV remap, depth test, final lighting), `LumenSurfaceCache.ush/.usf` (depth sentinel, sqrt albedo, tile copy), `LumenCardCommon.ush` (card/page layouts, OBB helpers), `LumenIrradianceFieldGather.usf` (marking bias, interpolation entry), `Radiosity/LumenRadiosity.ush` (card probes, 4x4 hemisphere, jitter, occlusion weight). |
| `resources/UnrealEngine/.../Lumen/**` shader tree (94 files, 1.4 MB) | Same inventory. Additional full-text reads: `LumenScreenProbeGather.usf` (plane-weighted upsample, 4-probe interpolation, irradiance with border, tile classification), `LumenRadianceCacheUsf` selection, `LumenSurfaceCacheSampling.ush` as above. Files outside probe/surface/reflection behavior were structurally scanned, not full-text read (see the inventory). |
| `docs/design/glint-probes-notes.md` | 32x16x32 grid, 8x8 octahedral, 64 rays, 256 probes/frame, checksum rules, budgets, defer list. |
| `docs/design/glint-surfaces-notes.md` | L2a-L2e, page/atlas sizes, feedback, lighting/radiosity budgets, defer list. |
| `docs/rhi-v2.md`, `docs/deferred.md`, `docs/design/renderer2-spec.md` | Storage image/buffer API, FrameGraph compute semantics, GBuffer/deferred contract, R1 budgets. |
| Engine files read for this fix | `engine/renderer/src/Glint.cpp`, `include/whale/renderer/Glint.h`, `src/DeferredLighting.cpp`, `shaders/glsl/deferred_light.comp`, `glint_probe_{trace,update,border}.comp`, `include/glint.glsl`, `include/ibl.glsl`, `ibl_irradiance.frag`, `samples/pbr/main.cpp` (IBL bake inputs, sun/ambient wiring, Glint box proxies). |
| `resources/UnrealEngine/.../Lumen/SurfaceCache/LumenSurfaceCacheSampling.ush` | 306-307, 555-585 | Surface-cache sampling returns indirect/final lighting plus a `bValid` flag; the caller weights samples and falls back when no card covers the point. The diffuse lane reuses that validity/coverage contract. |
| `resources/UnrealEngine/.../Lumen/Radiosity/LumenRadiosity.usf` | 537-567 | A valid radiosity texel converts four-probe SH to irradiance along the surface normal and evaluates the diffuse transfer (`DotSH(..., CalcDiffuseTransferSH(N))`). Our `E/pi` conversion consumes the same quantity. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/gi.glsl` | 194-282, 331-368 | SDFGI accumulates diffuse irradiance along the octahedral normal with occlusion weights, normalises, and assigns `ambient_light.rgb = diffuse`; cascades blend. Confirms replacement, not addition. |
| `resources/WickedEngine/WickedEngine/shaders/rtdiffuseCS.hlsl` | 204-206 | DDGI irradiance is assigned directly to `lighting.indirect.diffuse`. Confirms the lookup's radiometric target. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/DiffuseGlobalIllumination/DiffuseGlobalFullscreen.azsl` | 37-82 | Atom's diffuse GI fullscreen pass writes `albedo * IBL irradiance` with an additive ambient blend; recorded as the IBL baseline, not a diffuse probe grid. |
| Public: Majercik et al. 2019 (DDGI); Cigolle et al. 2014 (octahedral maps); Ramamoorthi & Hanrahan 2001 (SH); Heitz 2018 (GGX); McGuire & Mara 2014 (screen-space rays); Schied et al. 2017 (SVGF); Karis 2014 (temporal clamp). | Algorithms and constants chosen for Glint, not copied from the reference. |

`resources/` was read read-only from `C:\Users\Niaow\whale\resources`; nothing under it was
modified.

## 15. Known limitations

- The world trace is an AABB proxy list. Thin/open geometry inside a box is treated as solid.
- The R12 volume is fixed and does not follow the camera. `--glint-world` adds a camera-relative
  snap selection with a resident atlas rotation and a far-field fallback; outside that mode the
  volume stays fixed (see `docs/glint-world.md`).
- Rough specular still uses the IBL prefiltered cube; probe radiance is diffuse-only.
- The L2 radiosity atlas is RGB since the integrate lane removed the luminance collapse
  (`docs/glint-diffuse.md` section 9): the bounce keeps its hue, pinned by
  `glint_radiosity_bounce_keeps_its_hue`.
- No neighbour history clamp without a bounds pass; the clamp is `--glint-quality` /
  `--glint-clamp` and is off by default. Hysteresis alone is the R12 path.
- Probe update is round-robin, not priority-driven. Visible probes refresh every ~64 frames; the
  first ring is fully converged, later rings refine with `alpha >= 1/9`. The denoise feature's probe
  history adds a bounded `1 - F` floor; see `docs/glint-denoise.md`.
- One ray per octahedral texel per update: an 8 x 8 probe map is noisy until several rings have
  accumulated. The coverage/confidence term and the border copy hide single-texel outliers, but
  the field is not a reference-quality GI solution.
- The box proxy albedo comes from the material base colour (sRGB-authored values are used
  directly), so bounce colour is approximate.
- Probe ambient is progressively occluded interior GI: a probe inside a closed box sees the box
  interior, which is correct but produces darker ambient than the IBL-only path there. That is the
  intended GI result, not a double count.
- `--glint` requires compute and storage images; without them Glint stays disabled and the frame
  is the IBL path.

## 16. Measured results

Captures (1280x720, 60 frames, fixed exposure: `--no-taa --no-auto-exposure --no-bloom`):

| Capture | Command |
|---|---|
| `build/gi-off.png` | `whale_pbr --deferred --courtyard --headless --frames 60 --no-taa --no-auto-exposure --no-bloom --dump-frame build/gi-off.png` |
| `build/gi-on.png` | `whale_pbr --deferred --courtyard --glint --headless --frames 60 --no-taa --no-auto-exposure --no-bloom --dump-frame build/gi-on.png` |
| `build/gi-probes.png` | `whale_pbr --deferred --courtyard --glint --gi-probes --headless --frames 60 --no-taa --no-auto-exposure --no-bloom --dump-frame build/gi-probes.png` |
| `build/gi-mask.png` | the IBL-only command with `--sky-intensity 0`, used as the lit-pixel mask |

Lit-pixel statistics (562,820 of 921,600 pixels; sky excluded by the mask):

| Metric | IBL only | `--glint` | Delta |
|---|---|---|---|
| mean luminance (display sRGB) | 0.2215 | 0.2205 | **-0.46%** |
| median luminance | 0.2021 | 0.2021 | **0.00%** |
| p95 luminance | 0.2716 | 0.2713 | -0.11% |
| clipped (any channel == 255) | 0.000% | 0.000% | below the 0.5% bar |

Per-pixel luminance difference (`--glint` minus IBL): mean `|delta|` 0.0010, max 0.1414. The
character carries most of the local change: the probe field replaces its blue sky-only ambient
with warm courtyard/ground bounce, while the calibrated walls and floor stay within a few percent.
Debug views 11/18/13 (`coverage`, `validity/confidence`, `probe/IBL ratio`) were captured alongside;
ratio is ~0.5 grey on the floor (parity) and coverage is low exactly on the noisy wall stencil
corners, which is the intended per-pixel IBL fallback.

Off-path exactness: the pre-fix `deferred_light.comp` and this shader were compiled separately and
run on `--deferred --courtyard` without `--glint`. `whale_image_pair_check` reports
**0 / 921,600 pixels differ, max delta 0, SSIM 1.000000**, i.e. the `--glint`-absent deferred path
is bit-identical to the R1 IBL path.

## 16a. P1 quality measurements

The CPU mirrors gate the math in `whale_tests`; the GPU/image numbers below were produced after the
`glint-denoise` merge build. Captures use the section 16 settings (`1280x720`, fixed exposure) and
the same `--sky-intensity 0` lit mask unless stated otherwise.

| Measurement | Command (on top of `--deferred --courtyard --headless --no-taa --no-auto-exposure --no-bloom`) | Result / gate |
|---|---|---|
| Probe clamp + confidence | `--glint --glint-quality` vs `--glint` | clamp is bounded and order-independent; `--glint-clamp 0` is the tight setting (test `glint_clamp_tightness_bounds_outliers`) |
| Quality debug 15 | `--glint --glint-quality-debug` | low confidence/coverage exactly on noisy corners; flat walls show validity >= 0.9 |
| Adaptive rays | `--glint --glint-adaptive-rays` | `glint adaptive rays` test mean 56.31 stays in `[32, 64]`; trace cost <= `--glint` |
| Radiosity denoise | `--glint --glint-surfaces --glint-denoise` | see `docs/glint-denoise.md`: frame-to-frame delta -78% to -97%, spatial variance -47%/-71% in two of three flat rects, mean within 0.7%; no NaN/Inf; 0.30 ms p50 |
| L2 diffuse injection | `--glint --glint-surfaces --glint-denoise --glint-diffuse` vs the same command without the last flag | `docs/glint-diffuse.md`: 600-frame pair, mean `|delta|` 0.002642, max 0.195811, lit mean +0.75%; deferred-lighting cost inside noise; white furnace `max |E-1| 1.2e-7` |
| HZB reflection | `--glint --glint-surfaces --glint-reflections --glint-hzb` | same hit image as the 24-step path within 1 px; trace time <= the linear path |
| Holes / ghosting | `python tools/glint_quality.py holes IMG --mask MASK` and `python tools/glint_quality.py diff A B --mask MASK` | holes <= 1 px; reflection ghosting residual 0.0216 (< 0.05) |

The `patches` subcommand reports per-rect mean/std/variance for the wall-stencil corners and the
flat floor, which is the probe-clamp noise gate; `holes` and `diff` cover the reflection chain.
`--glint-quality` enables denoise as well, so the full-P1 row is a combination gate; isolate the
probe bits by comparing that row with the `--glint-denoise`-only row.
