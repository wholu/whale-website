---
title: "AmbientVolume (local ambient zones)"
---
# AmbientVolume (local ambient zones)

AmbientVolume is whale's ambient-light volume feature:
box or sphere zones that modulate the ambient (indirect) lighting of the geometry inside them,
with a soft transition ramp, priority resolve, cull distance/fade and a compact per-voxel culling
grid. It complements the global split-sum IBL (`docs/glint.md`, `docs/energy-conservation.md`)
and works in both the forward PBR/toon path and the deferred compute path.

The feature is **off by default**. `--ambient-volume-demo` builds two overlapping zones for the
courtyard; `--ambient-volumes <file>` loads the text format below; `--ambient-volumes-debug`
selects debug view 17. When off, the pass binds an `enabled = 0` header and the identity sample,
so the frame is unchanged.

## Clean-room statement

Only contracts, layouts at the conceptual level and behaviour were read. No engine source,
shader text, identifier, constant or buffer format is copied. The naming rules are in
`docs/design/naming.md`; the policy is in `docs/design/clean-room-policy.md`.

### Resources read (read-only, never committed)

All paths are under `resources/UnrealEngine` at checkout `c7ba8aa3d` (2026-11-02).

| File | Lines | What was learned (contract only) |
|---|---|---|
| `Engine/Shaders/Private/AmbientLightingVolumes/AmbientLightingVolumeCommon.ush` | 18-26 | per-instance data: world-to-unit transform rows, per-axis falloff scale, shape flag, alpha/multiply flag |
| same | 54-62 | world-culling volume is a 3D grid; block 0 holds per-voxel counts, later blocks hold instance indices |
| same | 85-123 | box and sphere soft-transition falloff geometry |
| same | 128-140 | sample defaults are neutral white tints (the fallback is the sky ambient) |
| same | 270-299 | position -> unit-volume coverage, including outside-is-zero without an inside branch |
| same | 301-328 | multiply vs alpha blend of the diffuse/specular tints, faded by distance |
| same | 335-414 | grid lookup, voxel-coordinate clamp, descending-priority list walk |
| `Engine/Shaders/Private/AmbientLightingVolumes/AmbientLightingVolumeCulling.usf` | 16-89 | one thread per voxel, sphere-vs-voxel-plane test, per-voxel cap, priority-ordered list |
| `Engine/Shaders/Private/AmbientLightingVolumes/AmbientLightingVolumeVis.usf` | 17-52 | debug view: coverage and overlapping-volume count |
| `Engine/Shaders/Shared/AmbientLightingVolumeDefinitions.h` | 11-17 | 64 instances per view, fixed per-instance storage |
| `Engine/Source/Runtime/Engine/Classes/Components/AmbientLightingVolumeComponent.h` | 13-24 | box/sphere shapes, multiply/alpha blend modes |
| same | 53-54 | soft transition distance |
| same | 59-64 | cull distance and the fade range in front of it |
| same | 72-96 | diffuse/specular tints, priority range, sky-lighting tint toggle |
| `Engine/Source/Runtime/Renderer/Private/AmbientLightingVolumeRendering.cpp` | 930-941 | conservative bounding radius for culling |
| same | 993-997 | volumes whose distance fade is zero are dropped before the grid AABB grows |
| same | 1029-1050 | unit-volume rows, falloff scale, non-negative tints, shape/blend flags, distance fade |
| same | 1064-1067 | sort key packs priority inverted so an ascending sort puts the highest priority first |
| same | 1085-1100 | priority first, then distance; instance budget truncates the tail |
| same | 1101-1130 | packed instances, culling spheres and the union AABB |
| `Engine/Source/Runtime/Renderer/Private/AmbientLightingVolumeRendering.h` | 24-40 | per-view uniform block: instance count, grid resolution, grid AABB, grid texture |
| same | 42-60 | GPU instance layout and the priority/distance sort key |

### Two-room split and public references

This feature used the two-room convention in `docs/design/clean-room-policy.md`: the tables above
are the Room A behaviour spec (inputs, outputs, invariants, edge cases and `path:line` citations);
the implementation was written against that spec. Because one agent executed The feature, the split
is documentary rather than organisational, and the read table is the provenance log.

The algorithms themselves are standard and are backed by public material, not engine source:

* soft box/ellipsoid coverage is the signed distance to the oriented box (Inigo Quilez,
  "Distance functions", iquilezles.org) clamped into a world-unit ramp;
* front-to-back priority compositing is the standard "over" operator;
* the per-voxel grid is a uniform spatial hash/bucket list (Teschner et al., "Optimized Spatial
  Hashing for Collision Detection of Deformable Objects", VMV 2003), built on the CPU;
* split-sum IBL and the diffuse complement weight are already documented in
  `docs/energy-conservation.md`.

No engine source, identifier, constant, shader text or serialized layout is used.

Our implementation differs deliberately where the contract is silent or where a simpler
deterministic choice is better for this engine:

* We build the culling grid on the CPU (deterministic, unit-testable) and upload it as a plain
  SSBO. The reference builds it in a compute pass and stores it in a 3D texture.
* Our falloff is a linear ramp in world units from an inset surface; the reference's sphere
  variant uses a quadratic direction term. Both are monotone and reach 0 at the surface.
* We use a float priority (the reference uses a signed integer range) and a distance-then-authored
  index tiebreak, which makes the sort total and stable.
* We do not implement scene-capture cubemaps in This feature. Content is analytic RGB radiance
  (E/pi) and/or a tint multiplier; see "Content slice" below.

## Data model

`engine/renderer/include/whale/renderer/AmbientVolume.h`

```
AmbientVolume
  center, half_extent, rotation_euler (XYZ, R = Rz*Ry*Rx)
  diffuse_tint, specular_tint          // multipliers of the existing ambient
  radiance (E/pi), use_radiance        // replaces the diffuse ambient by weight
  shape      = Box | Sphere           // sphere = ellipsoid under non-uniform extents
  blend      = Multiply | Alpha
  soft_transition                     // world units
  priority                            // larger wins
  cull_distance, cull_fade_range      // camera distance cull and fade band
  visible
```

### Content slice

This feature keeps the content contract complete without a cubemap capture path:

| Content | Supported | Notes |
|---|---|---|
| Diffuse/specular tint | yes | multiplies the sky IBL or the Glint result |
| Constant RGB radiance (E/pi) | yes | replaces the diffuse ambient at `radiance_weight` |
| Small cubemap / SH | no | follow-up; the analytic radiance is the L0 term of the same SH contract |

The radiance is the same quantity as the IBL irradiance cube (`E/pi`, cosine-weighted average
radiance), so `albedo * kD * radiance * ao` has exactly the same units as the sky diffuse term.
It is mixed **instead of** added, which is why the volume cannot double count the sky.

### Blend and priority

The grid stores lists in descending priority. The consumer walks each list backwards, so the
lowest priority volume is applied first and the highest priority volume lands on top. With
`Multiply`:

```
tint = tint * mix(1, volume_tint, coverage * distance_fade)
```

With `Alpha`:

```
tint = mix(tint, volume_tint, coverage * distance_fade)
```

Radiance content composits front-to-back:

```
radiance        = mix(radiance, volume_radiance, weight)
radiance_weight = radiance_weight + (1 - radiance_weight) * weight
```

so `radiance_weight` stays in `[0, 1]` and the shader's `mix(ambient, radiance, weight)` keeps
the ambient energy bounded by `max(sky, volume)` before the tint multiplier. No path adds a
volume term to the sky/Glint term.

## GPU layout

One 112-byte record per volume, std140-compatible:

| Offset | Row | Contents |
|---|---|---|
| 0 | 0-2 | world -> unit volume rows: `(axis_i / half_extent_i, -dot(axis_i / half, center))` |
| 48 | 3 | `xyz = half_extent / soft_transition`, `w = flags` (bit 0 sphere, bit 1 alpha, bit 2 radiance) |
| 64 | 4 | `rgb = diffuse tint`, `w = per-view distance fade` |
| 80 | 5 | `rgb = specular tint`, `w = priority` |
| 96 | 6 | `rgb = radiance E/pi`, `w = soft transition` |

The parameter block is `64 + 64 * 112 = 7232` bytes: four 16-byte header rows (grid min/max,
grid resolution, counts) plus 448 flattened `vec4` record rows. The flattening is deliberate:
a driver cannot insert a different std140 array stride between structs.

| Binding | Resource | Layout |
|---|---|---|
| 0 | `AmbientVolumeParams` | std140 UBO, 7232 B |
| 1 | culling grid | std430 `uint[]` SSBO, `voxels * (max_per_voxel + 1) * 4` B |

Set indices: **8** in `deferred_light.comp`, **6** in `pbr.frag` (all forward PBR/toon
permuations, including UMBRA, bindless, VTEX and skin-cache families).

## Culling grid

The grid is a flat storage buffer, not a 3D texture:

* a 3D texture would require a new RHI texture dimension/upload path, while this grid is a
  handful of KB and is prepared from at most 64 volumes;
* a storage buffer is available in fragment and compute stages on every Vulkan 1.2 target this
  engine supports;
* the CPU builder is deterministic and unit-tested, and the exact same `voxel_for()` clamp is
  mirrored in the shader.

Layout: `voxel * stride + 0` is the entry count; slots `1..count` are volume indices in
descending priority. `stride = max_per_voxel + 1`. Voxel linearisation is X-fastest:

```
index = x + y * res.x + z * res.x * res.y
```

Bounds are the union of the surviving volumes' conservative world AABBs (oriented-box AABB for
both shapes; the ellipsoid AABB is `center +/- sum |axis_i| * half_i`). A voxel list is filled by
testing each volume's bounding sphere against the voxel AABB, stopping at `max_per_voxel`; because
the volume order is priority-descending, the cap drops the lowest priority candidates first.

Sampling clamps:

```
uv     = (world - grid_min) / max(grid_max - grid_min, 1e-6)
voxel  = min(uvec3(clamp(uv, 0, 0.999999) * resolution), resolution - 1)
```

A point outside the grid AABB returns the identity sample. A point outside on one axis only is
clamped to the border voxel; the per-volume coverage test then rejects volumes it is not inside.
The clamp is what keeps a bilinear-free integer lookup safe at the border.

Default configuration is `32 x 16 x 32` voxels, `4` volumes per voxel, capped at `64 x 64 x 64`
and `8` per voxel. The demo file directives are `grid X Y Z` and `max_per_voxel N`.

## Falloff math

`u = (world - center)` in volume-local units, surface at `|u| = 1` on every axis. `falloff` is
`half_extent / soft_transition`.

Box:

```
coverage = saturate(min_i((1 - |u_i|) * falloff_i))
```

Sphere/ellipsoid:

```
coverage = saturate((1 - |u|) * length(falloff * u) / max(|u|, 1e-5))
```

Both are world-unit ramps: entering the volume, coverage rises linearly from 0 at the surface to
1 at `soft_transition` inside it. Because `falloff` cancels the direction in the sphere case,
the uniform sphere reduces to `(1 - |u|) * radius / soft`, which is monotone. At the exact centre
the sphere branch uses `saturate(min(falloff))` to avoid a 0/0 direction. `distance_fade` from
the cull band multiplies the result.

Cull distance: `0` disables culling. Otherwise a volume is dropped when
`distance > cull_distance`; the fade is
`clamp((cull_distance - distance) / cull_fade_range, 0, 1)` (or 1 when the range is 0). This is
distance to the volume centre, matching the reference contract.

## File format

```
# comments are allowed after '#'
grid 32 16 32
max_per_voxel 4
volume
  shape box                 # box | sphere
  center 0 2 0
  half_extent 3 2 3
  rotation 0 0 0            # XYZ radians
  diffuse_tint 1.18 0.86 0.62
  specular_tint 1.06 0.94 0.82
  radiance 0 0 0
  use_radiance 0
  blend multiply            # multiply | alpha
  soft_transition 2.0
  priority 4
  cull_distance 0
  cull_fade_range 0
  visible 1
end
```

Unknown keys and malformed values fail with a 1-based line number. An empty file is valid and
means "no volumes" (the sky/Glint fallback). The loader is covered by
`tests/unit/renderer/test_ambient_volumes.cpp`.

## Integration

Deferred (`deferred_light.comp`):

1. Split-sum IBL diffuse/specular and the optional Glint L1/L2 replacement run exactly as
   before.
2. `sample_ambient_volumes(world)` reads the grid, composites tints and content.
3. If `radiance_weight > 0`, the diffuse ambient is replaced by
   `albedo * kD * radiance * ao` at that weight.
4. The diffuse ambient is multiplied by `diffuse_tint`, the specular ambient by `specular_tint`.
5. The result is added to the direct lighting, so a volume never adds a second ambient term.

Forward (`pbr.frag`): the same order, with the split-sum terms computed explicitly instead of
through the `evaluate_ibl` wrapper. TOON uses the same sample but applies the tint to the flat
ambient and the specular tint to its prefiltered reflection term.

Glint interaction: Glint runs first (it replaces the diffuse IBL where probes are valid), then a
volume tints/replaces that result. With no volumes the identity sample multiplies by exactly 1
and mixes by exactly 0, so `--glint` output is bit-identical.

Debug view 17 (`--ambient-volumes-debug`):

* R = highest local coverage,
* G = grid entries at the pixel's voxel / `max_per_voxel`,
* B = radiance replacement weight.

Black means the sky/Glint fallback.

## Tests

```
build/windows-x64/bin/whale_tests.exe --filter ambient
```

Covers box/sphere coverage and monotone falloff, soft-transition widening, priority resolve
(multiply, alpha, deterministic ties), cull distance/fade, grid voxel clamp and border counts,
empty/missing file fallback, energy bounds and exact off-path identity, loader round-trip and the
demo scene. Measured: `--filter ambient` runs 11 cases (0 failures; includes the pre-existing
`glint_probe_ambient_replaces_ibl_without_double_count`), and `--filter energy` runs 21 cases
(0 failures, including `ambient_volume_energy_bounds`).

## Measured cost

1280x720 courtyard, Intel UHD Graphics, Debug build, 120 measured frames after 20 warm-up frames.
`--no-taa` isolates the lighting pass (the default run also includes 4.5 ms of TAA in both arms).

| Run | deferred.lighting GPU p50 / p95 | frame GPU p50 / p95 |
|---|---|---|
| `--deferred` (off) | 26.62 / 29.69 ms | 46.09 / 51.90 ms |
| `--deferred --ambient-volume-demo` | 29.17 / 33.58 ms | 49.00 / 55.59 ms |
| delta | +2.55 / +3.89 ms (+9.6% / +13.1%) | +2.92 / +3.69 ms (+6.3% / +7.1%) |

The default-TAA pair measured 46.61 → 48.20 ms GPU p50 (+3.4%) and 51.29 → 56.81 ms p95
(+10.8%). This is a 2-volume demo; the shader early-outs on `counts.y == 0`, and the off-path
capture is pixel-identical, so the cost exists only when the feature is enabled. The pass is
dominated by one UBO fetch plus one grid fetch per shaded pixel on this bandwidth-limited iGPU;
a GPU culling pass or a smaller per-view volume limit would reduce it (follow-up).

## Shader validation matrix

All modules compile with the shared `shaders/glsl/include/ambient_volume.glsl` and were rebuilt
after the include's last edit (timestamps 14:04-14:05, 384 `.spv` files total).

| Variant | Modules | Compile | Runtime smoke |
|---|---|---|---|
| deferred | `deferred_light.comp` | 1/1 | `deferred-on` / `deferred-off`: exit 0, 0 VUID |
| deferred + UMBRA | `deferred_light.comp -DUMBRA=1` | 1/1 | `--deferred --umbra --ambient-volume-demo`: exit 0, 0 VUID |
| forward PBR (32 perms) | `pbr.*.frag` | 32/32 | `forward-on` / `forward-off`: exit 0, 0 VUID |
| forward PBR UMBRA | `umbra/pbr.*.frag` | 32/32 | covered by the deferred UMBRA run + shader compile |
| forward bindless | `bindless/pbr.*.frag` | 32/32 | `--bindless --ambient-volume-demo`: exit 0, 0 VUID |
| forward bindless UMBRA | `bindless_umbra/pbr.*.frag` | 32/32 | compile only |
| forward bindless VTEX | `bindless_vtex/pbr.*.frag` | 32/32 | compile only (no VTEX product in the smoke scene) |
| forward bindless VTEX UMBRA | `bindless_vtex_umbra/pbr.*.frag` | 32/32 | compile only |
| forward VTEX | `pbr_vtex.*.frag` | 32/32 | compile only |
| forward VTEX UMBRA | `pbr_vtex_umbra.*.frag` | 32/32 | compile only |
| GPU skin cache | `pbr_skincache.vert` + forward fragments | n/a (fragment shared) | same forward runs |
| TOON forward | `pbr.*.frag -DTOON=1` | inside the 32 perms | `--toon --ambient-volume-demo`: exit 0, 0 VUID |
| Glint interaction | deferred + Glint L1 | existing modules | `--deferred --glint --ambient-volume-demo`: exit 0, 0 VUID |

Validation smoke runs used `--deterministic --no-auto-exposure --courtyard --frames 10
--width 640 --height 360`; every log reports `validation=true` and grep for
`VUID-|Validation Error` returns 0 matches.

## Capture

`docs/screenshots/ambient-volumes.png`: 1280x720, `--deterministic --no-auto-exposure
--courtyard --deferred --ambient-volume-demo --frames 60`. The warm left box and cool right
sphere overlap around the character; the floor shows two distinct ambient pools. Validation is
clean (0 `VUID-`, 0 validation errors).

Before/after `whale_visual_diff` at 1280x720, baseline = the same branch before This feature (captured
from the clean `f0c5f16` tree):

| Comparison | Bad pixels | MAE (linear) | Max delta | SSIM |
|---|---|---|---|---|
| baseline vs off (parity) | 0 / 921600 (0.0000%) | 0.000000 (0.0000 LSB) | 0 | 1.000000 |
| baseline vs on (feature) | 147890 / 921600 (16.0471%) | 0.001816 (1.1761 LSB) | 48 | 0.996743 |

The strict gate reports FAIL for the feature pair only because its "ghost" metric flags any
intentional image change (14.88%); MAE and SSIM pass. The parity pair is a bit-exact PASS.

## Follow-ups

* GPU compute culling pass for >64 volumes / per-view asynchronous grid build.
* Shader include dependency tracking: `whale_compile_shader` does not emit a depfile for
  `#include`d `.glsl` files, so editing `ambient_volume.glsl` alone does not rebuild the shaders.
  This feature forced a rebuild by touching the two entry shaders; a CMake depfile is the real fix.
* CPU grid rebuild is per frame because the distance sort/fade depends on the camera; skip or
  cache it when the camera and volume set are unchanged.
* Cubemap content: runtime capture or a `.kamb` cube asset, plus the SH/irradiance path.
* Per-volume specular content (This feature tints specular but does not replace it).
* Editor authoring gizmos and a scene-system component wrapper.
* Tighter grid occupancy (hierarchical or bricked) for open worlds.
* Mobile/deferred baked tint path (the reference has a half-resolution baked variant).
