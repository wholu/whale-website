---
title: "Lux importance sampling and bounded clusters"
---
# Lux importance sampling and bounded clusters

Status: implemented in the `lux-importance` lane, default off. Extends `docs/lux.md`; the
feature-off pipeline is unchanged. Owner: Lux lane.

This document specifies the two additions that take Lux from a budgeted stochastic many-light
pass to a many-light path with a bounded, deterministic cluster index list and a documented
importance-sampling ladder:

1. the Lux cluster plan (`engine/renderer/lux/LuxClusterPlan.{h,cpp}`) and its memory budget;
2. the canonical/permutation-invariant estimator (`engine/renderer/lux/Lux.{h,cpp}`) and the
   1/2/4/8 sample tiers.

The existing R2 grid, the `lux.lighting`/`lux.resolve` passes and the local-shadow pages are the
only lighting path. This lane adds a CPU builder and the estimator contract; it does not add a
second deferred pipeline.

## 1. Cluster and tile grid

Lux consumes the R2 grid contract without change (`engine/renderer/cluster/ClusterGrid.h:24-41`):

| Property | Value |
|---|---|
| Tiles | 16 x 9 |
| Depth slices | 24 exponential |
| Clusters | 3,456 |
| Tile size | 80 x 80 px at 1280x720, 120 x 120 px at 1920x1080 |
| Slice range | 0.1 m .. `max_distance`, last slice to `last_slice_far_distance` |
| Sample camera | `max_distance = min(120, far * 0.75)`, last slice = far plane |
| Index | `tile_x + tile_y * 16 + slice * 144` |

The grid is screen tiles x depth slices; it is not a 2D tile list with a separate Z bin. A
fragment at `(x, y, view_depth)` uses truncating tile math and
`floor(log(depth) * scale + bias)` (`engine/renderer/cluster/ClusterGrid.cpp:75-98`). The shader's
`cluster_index_for()` is the twin (`shaders/glsl/lux_lighting.comp:97-106`).

### Index format

The GPU-visible layout is the same one the R2 compute culler writes:

```
ClusterRange ranges[cluster_count];   // std430, 8 B: u32 offset, u32 count
u32          indices[index_capacity]; // flat list, ascending light key inside a cluster
```

`ClusterRange` and `ClusterLight` are validated at compile time
(`engine/renderer/cluster/ClusterGrid.cpp:280-300`). `ClusterPlan` emits exactly this pair of
arrays, so the shader and descriptor layout do not branch between a CPU-built and a GPU-culled
list.

### CPU builder

`lux::build_cluster_plan()` (`engine/renderer/lux/LuxClusterPlan.cpp:105-195`) runs three passes:

1. **Cull and rank.** For every cluster, test each view-space light with the shared sphere/AABB
   test (`cluster::light_reaches_aabb`). Rank the overlaps by
   `importance = luminance(colour) * intensity * radial^2 / distance^2`, where distance is from
   the light to the closest point of the cluster box. Ties resolve by stable light key, then
   light index.
2. **Per-cluster cap.** Keep at most `max_lights_per_cluster` (default 64, the shader's
   `kMaxLightsPerCluster`). Count the rest in `per_cluster_dropped`.
3. **Global memory budget.** The list capacity is `index_budget_bytes / 4`. If the kept pairs
   exceed it, keep the globally highest-importance pairs (ties by key, then cluster) and count the
   rest in `budget_dropped`. The default budget is `3,456 * 64 * 4 B = 884,736 B` (864 KiB).

The emitted list is sorted by `light_key` inside each cluster. Combined with the sample's
canonical light upload (`samples/pbr/main.cpp`, `rebuild_lux_view_lights`), a GPU cull writes the
same order, so the CPU and GPU lists agree entry for entry when no budget eviction occurs and no
cluster exceeds its per-cluster cap. The GPU cull keeps the first `max_lights_per_cluster` overlaps
in buffer order; the CPU plan keeps the highest-importance ones. With the default cap of 64 and a
stress scene (1024-4096 lights), clusters routinely exceed 64 overlaps, so the two lists diverge
there by design. The parity test therefore raises the cap above the overlap count; the capped
divergence is a documented CPU-oracle limitation, not a shader contract.

`ClusterPlanStats` exposes `candidate_pairs`, `per_cluster_dropped`, `budget_dropped`,
`stored_indices`, `index_capacity`, `peak_cluster_size` and `index_bytes`. Nothing is written past
`capacity`: the builder and the shader both cap at 64 entries per cluster.

### Deterministic order

`lux::light_key()` is an FNV-1a fold over the light's own fields. It never reads the array index.
`canonical_light_order()` returns indices sorted by key, and the sample uploads the light buffer in
that order. `canonical_candidate_order()` does the same for an arbitrary candidate span. A
permuted light array therefore produces the same key sequence, the same cluster list and the same
RNG stream. The tests pin the reverse-array case for the plan and the estimator.

## 2. Importance sampling

For each pixel the shader reconstructs world position, finds the cluster, and reads
`range_buffer.ranges[cluster]` plus `index_buffer.indices[]`
(`shaders/glsl/lux_lighting.comp:246-259`). Candidates get the existing importance target:

```
illuminance = colour * intensity * radial_falloff * spot_cone / distance^2
weight      = luminance(illuminance) * max(N.L, 0)
              * (albedo_luminance * (1 - metallic) / PI + 0.25 * (1 + luminance(F0)))
```

This is the same formula in `lux::light_weight()` (`engine/renderer/lux/Lux.cpp`) and
`light_weight()` in the shader. It is a loose upper estimate of the radiance a light adds, so the
sample/PDF ratio stays near one.

Sampling depends on the candidate count:

- **count <= budget**: every candidate is evaluated exactly, in canonical order. No noise; this is
  bit-identical to the analytic sum and is the parity reference.
- **count > budget**: exactly `budget` samples are drawn by **systematic stratified inverse-CDF
  sampling** over the canonical order. One uniform offset per equal-mass stratum is generated from
  `(seed, frame, pixel, stratum)`; a single CDF walk emits all samples. The estimator is

  ```
  scale_i = total_weight / (sample_count * weight_i)
  sample_i = visibility_i * evaluate_light(i) * scale_i
  sample_i = clamp_luminance(sample_i, firefly_clamp * total_weight / sample_count)
  result   = sum_i sample_i
  ```

  and is unbiased for the stratified distribution before the firefly clamp.

The stratum offsets use the canonical position, not the caller's list position. `select_importance_samples()`
is the CPU twin of the shader's loop and is what the parity tests drive.

### 1/2/4/8 tiers

`lux::SampleTier` and `lux::sample_tier_cost()` document the supported quality ladder. The
existing `--lux-budget` accepts 1..32; `--lux-samples N` rounds N down to the nearest tier so a
capture cannot silently run an undocumented count.

| Tier | Samples / px / frame | Max light evaluations | Relative cost | Relative error (1/sqrt n) | Intended use |
|---|---|---|---|---|---|
| 1 | 1 | 1 | 1.0x | 1.000 | preview, low-end, shadow-only checks |
| 2 | 2 | 2 | 2.0x | 0.707 | 720p playable |
| 4 | 4 | 4 | 4.0x | 0.500 | default stress capture |
| 8 | 8 | 8 | 8.0x | 0.354 | 1280x720 quality reference |

Cost is measured in light evaluations in the over-budget branch; clusters that fit the budget cost
their candidate count, not the tier. The cost is therefore an upper bound. Relative error is the
Monte-Carlo standard error of the mean, normalised to the one-sample tier; it is a guide, not a
pixel-error guarantee, because the temporal resolve also filters the signal.

## 3. Shadow interaction

Local shadows stay on the existing path: `ClusterLight.spot.z` carries a packed local page record,
and `apply_local_shadow()` multiplies the contribution of the light that owns the record
(`shaders/glsl/lux_lighting.comp:205-216`). Sampling changes only *which* light is evaluated; the
visibility lookup is applied per selected light after the BRDF, not to the aggregate.

`estimate_stochastic()` mirrors this with an optional `visibility` span parallel to the light
array. Visibility is not folded into the importance weight, so a shadowed and an unshadowed light
have the same selection probability; a sampled light keeps its own visibility, and a fully blocked
light contributes exactly zero. `lux_sampled_light_preserves_shadow_visibility` drives the CPU
shadow receiver against a synthetic depth page and checks both cases for 256 one-sample frames.

## 4. Evidence

| Gate | Test | What is pinned |
|---|---|---|
| Stable content key | `lux_light_key_is_content_stable` | field changes change the key; `-0.0`/`+0.0` do not |
| Permutation-invariant order | `lux_canonical_order_is_permutation_invariant` | reversed array produces the same key sequence |
| Permutation-invariant estimate | `lux_estimator_is_permutation_invariant` | 16 frames, reversed lights and candidates, same RGB |
| Tier table | `lux_sample_tier_quality_cost_table` | 1/2/4/8 counts, cost, error, clamping |
| Sampled shadow preservation | `lux_sampled_light_preserves_shadow_visibility` | selected light keeps its own visibility; blocked light is zero |
| Plan matches assignment | `lux_cluster_plan_matches_bruteforce_assignment` | per-cluster key sets equal `assign_lights_cpu` |
| Plan bounds and ordering | `lux_cluster_plan_bounds_and_ordering` | indices reach the box, unique, ascending key, in range |
| Per-cluster cap and budget | `lux_cluster_plan_per_cluster_cap_and_budget` | 8-entry cap, 16-entry budget, deterministic drops |
| Importance eviction | `lux_cluster_plan_evicts_by_importance` | a one-entry budget keeps the highest-energy overlap |
| Plan permutation | `lux_cluster_plan_is_permutation_invariant` | reversed lights/keys produce the same per-cluster keys |
| Empty/invalid input | `lux_cluster_plan_empty_and_invalid_inputs` | fail closed, no out-of-range reads |
| GPU/CPU parity | `lux_cluster_gpu_matches_cpu_plan` | R2 GPU list equals the CPU plan (skips without compute) |

`--filter lux` covers all CPU cases plus the GPU parity case when a compute device exists. The
existing `--filter deferred` and `--filter shadow` suites remain the regression gate for the
feature-off/deferred path and the local shadow pages.

Captures (1280x720, deterministic, validation on):

| Image | Command | Content |
|---|---|---|
| `docs/screenshots/lux-importance.png` | `--headless --deterministic --courtyard --lux --lux-samples 8 --frames 60 --width 1280 --height 720 --validation --dump-frame docs/screenshots/lux-importance.png` | courtyard, 1,024 animated lights + the two key lights |
| `docs/screenshots/lux-importance-stress.png` | the same with `--lux-count 4096 --dump-frame docs/screenshots/lux-importance-stress.png` | 4,096-light stress frame |

Both runs finished with `Vulkan instance created (validation=true)` and zero `VUID-` lines. The
engine reports the expected tiers (`Lux: 1024 demo lights, budget 8 per pixel` and
`Lux: 4096 demo lights, budget 8 per pixel`). If validation is unavailable the sample logs the
same warning path as `docs/lux-vuid.md`.

## 5. Limitations

- The CPU plan is the deterministic reference and budget oracle. The live sample path uses the R2
  GPU cull with the same canonical upload order; the plan is not uploaded every frame because the
  CPU cost is not on the target frame path.
- Global budget eviction is energy-ranked, not an optimal per-cluster allocation. A very small
  budget can leave near clusters complete and far clusters empty; that is the documented
  coverage trade-off.
- The estimator's relative-error figures are standard errors, not measured image error. The
  temporal resolve changes the observed variance.
- Clusters that fit the budget are evaluated exactly; the tier cost is an upper bound, not a
  guarantee that every pixel performs `tier` evaluations.
- The engine has no forward local-light path today: `--lux` is a deferred extension, and
  `--toon`/`--strata` keep their existing forward path. `select_importance_samples()` is
  renderer-agnostic and can be consumed by a future forward+ pass, but this lane does not add a
  second lighting pipeline to wire one.

## 6. Sources read

`resources/` was read read-only in the main checkout. No code, identifiers, comments or file
formats were copied. The implementation uses our R2 grid, our GLSL, and the public sampling math
already in `shaders/glsl/include/brdf.glsl`.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/LightGridCommon.ush:40-51` | A grid cell is `(pixel >> pixel_size_shift, clamp(log2(depth * z.x + z.y) * z.z))`, and the flat index is `(z * grid.y + y) * grid.x + x`. Confirms our truncating tile + log-slice mapping and flat `tile + tile_y * tiles_x + slice * tiles_x * tiles_y` index. |
| `resources/UnrealEngine/Engine/Shaders/Private/LightGridInjection.usf:42-46` | The cull grid carries `MaxCulledLightsPerCell`, `CulledGridSize`, `LightGridZParams` and slice/pixel shifts as explicit uniforms. We keep the same knobs in `ClusterGridUniforms` (`engine/renderer/cluster/ClusterGrid.h:155-169`). |
| `resources/UnrealEngine/Engine/Shaders/Private/LightGridInjection.usf:327-351` | A cell writes a compact light-index list from a link/offset header, with the per-cell count capped. Our `ClusterRange` offset/count plus bounded `u32[]` is the same header/list shape. |
| `resources/UnrealEngine/Engine/Shaders/Private/LightGridInjection.usf:414-417,466-468` | The number of writable entries is `min(capacity - start, ...)` and a cell stops at `MaxCulledLightsPerCell`. Our builder caps at the per-cluster cap and the global index capacity and counts every dropped overlap. |
| `resources/godot/servers/rendering/renderer_rd/cluster_builder_rd.cpp:290-305` | The cluster screen size is `ceil(screen / cluster_size)` and the cluster buffer size is computed from screen tiles x per-element budget before allocation. Our plan computes capacity from a byte budget before writing, rather than growing a list at runtime. |
| `resources/godot/servers/rendering/renderer_rd/cluster_builder_rd.cpp:459-461,529-533` | The cluster data size is `depth_offset + render_element_max` and the per-element budget travels as a push constant. We expose the equivalent as `max_lights_per_cluster` + `index_budget_bytes`. |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/CoreLights/LightCullingConstants.h:17-20` | Tile size 16x16 and 32 bins per tile. We use a 16x9 tile grid at 720p plus exponential depth slices instead of 32 Z bins, which keeps the same "tile x depth" decomposition with a different depth partition. |
| `docs/design/clean-room-policy.md:13-24` | Two-room split and provenance rules: this file is the behaviour spec; the implementation was written from it and the public references below. |
| `docs/design/naming.md:32-33` | The feature name is **Lux** and the documented flags are `--lux*`; no reference-engine names appear in the code or CLI. |
| Bitterli et al., "Spatiotemporal Reservoir Resampling for Real-Time Ray Tracing with Dynamic Direct Lighting", ACM TOG 39(4), 2020 | Public target-PDF/resampling formulation behind importance-weighted light selection; this lane keeps the simpler stratified CDF, not reservoirs. |
| Talbot et al., "Stochastic Ray Tracing of Many Lights", HPG 2005 | Public many-light reference for sampling a light list by importance and bounding variance with a fixed sample count. |

The estimator, memory-budget algorithm and index format are our own; the references above only
confirm the grid/index/sampling contracts.
