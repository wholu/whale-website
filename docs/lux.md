---
title: "Lux: many-light deferred lighting"
---
# Lux: many-light deferred lighting

Status: v1 implementation, **default off**; built and tested in this tree (`whale_tests --filter lux`).
Owner: Lux lane. Base: `main` at `09305dd`. Local-light shadows: `docs/lux-shadows.md`.
Feature flag: `--lux` (implies `--deferred`). Budget: `--lux-budget N` (alias
`--lux-light-budget N`). Sample tiers: `--lux-samples 1|2|4|8`.
Debug view: `--lux-debug`. Demo density: `--lux-count N` (default 1,024).
Bounded cluster index list, deterministic ordering and the 1/2/4/8 estimator ladder:
`docs/lux-importance.md`.

This tree was renamed from the interrupted working name. C/C++ and the shader set build in this
tree; `whale_tests --filter lux` and `--filter shadow` pass, and the captures below are from the
built sample.

Lux adds a budgeted, stochastic many-light path to the R1 deferred renderer. It reuses the R2
clustered light grid instead of introducing a second culling scheme, and it leaves the base deferred
shader untouched: when the feature is off no extra pass, buffer, or descriptor is created.

Module: `engine/renderer/lux/Lux.{h,cpp}` and `engine/renderer/lux/LocalShadowAtlas.{h,cpp}`.
Shaders: `shaders/glsl/lux_{lighting,resolve}.comp`, `shaders/glsl/include/local_shadow.glsl`,
and the demo-only `lux_orb.{vert,frag}`. Tests: `tests/unit/renderer/test_lux.cpp` and
`tests/unit/renderer/test_lux_shadows.cpp`.

## 1. Pipeline

`--lux` adds three passes to the deferred frame graph:

| Pass | Type | Reads | Writes |
|---|---|---|---|
| `cluster.cull` | compute | animated light list (CPU upload) | R2 range/index/stat buffers |
| `lux.shadow_render` | depth array (opt-in) | caster meshes | local pages in the shared Umbra atlas |
| `lux.lighting` | compute | GBuffer albedo/normal/material/depth, R2 lights/ranges/indices, cluster grid UBO, local shadow records | `lux_raw` (Rgba16Float, alpha = candidate coverage) |
| `lux.resolve` | compute | raw, history, depth, normal, velocity, base lit image | `lux_resolved`, `lux_lit` |
| `lux.history0/1` | copy | resolved | two persistent history textures |
| `lux.orbs` | raster (demo only) | one instanced sphere mesh | additive into `lux_lit` |

`lux.lighting` declares `add_pass_dependency("lux.lighting", "cluster.cull")`; the graph therefore
orders the cull before the lighting even though the link is a storage buffer, not a texture. The
resolve pass reads the base deferred image and writes a *new* lit handle, which replaces the old one
for exposure/TAA/tonemap. The base deferred pass is never modified.

The demo scene is generated from a deterministic seed: 1,024 point/spot lights in a 28 x 6 x 26 m
volume around the courtyard plus the two pre-existing sample lights (1,026 total). Light positions,
intensities and the additive orb instances are animated from the frame index, not wall-clock time, so
headless captures are reproducible.

## 2. Cluster binding and culling

The R2 contract is reused as-is (`engine/renderer/cluster/ClusterGrid.h`):

- 16 x 9 x 24 = 3,456 clusters, exponential slices from 0.1 m to 120 m for the sample camera; the
  last slice reaches the camera far plane (200 m).
- One `ClusterCuller` per frame slot. The R2 culler owns a single staging slot, so two frames in
  flight require two cullers (the integration gap called out in `docs/design/r2-clustered-lighting.md`).
- The cull pass uploads the view-space light records and the cluster AABBs (rebuilt when the
  viewport or camera planes change), zeroes the counters, dispatches one invocation per cluster, and
  leaves a compute -> graphics barrier. The lighting pass only reads the resulting compact lists.

`gather_cluster_candidates()` in `Lux.h` is the CPU twin for one box: it performs the same
sphere/AABB test, writes unique indices in ascending order, and counts overflow past the per-cluster
cap. The unit tests compare it against `cluster::assign_lights_cpu()` and against brute force.

`engine/renderer/lux/LuxClusterPlan.{h,cpp}` adds the bounded contract: a per-cluster cap, a global
`index_budget_bytes` (default 884,736 B = 3,456 x 64 x 4 B), energy-ranked eviction when the budget
is exceeded, and stable light-key ordering. The plan emits the same `ClusterRange + u32[]` layout
the shader reads, so the GPU and CPU lists are comparable entry for entry. See
`docs/lux-importance.md` for the algorithm and the permutation-invariance evidence.

## 3. Importance sampling

For each shaded pixel the shader reconstructs world position from the GBuffer depth, finds the cluster
with the same truncating tile/floor-log-slice mapping as `cluster::find_cluster`, and builds the
candidate list from `ranges[cluster]` + `indices[]`.

Each candidate gets an importance target:

```
illuminance = colour * intensity * radial_falloff * spot_cone / distance^2
weight     = luminance(illuminance) * max(N.L, 0) * (albedo_luminance * (1-metallic) / PI
                                                     + 0.25 * (1 + luminance(F0)))
```

The weight is a loose estimate of the radiance the light adds, so the sample/PDF ratio stays near one.
It is the same formula in `lux::light_weight()` and `shaders/glsl/lux_lighting.comp`.

Sampling depends on the number of candidates in the cluster:

- **candidate_count <= budget**: every candidate is evaluated exactly. No randomness, no noise, and
  the frame is bit-identical to the analytic sum. Small clusters are the common case even with 1,000
  lights because the range sphere and the 3D grid keep most of them out.
- **candidate_count > budget**: exactly `budget` samples are drawn with **stratified systematic
  inverse-CDF sampling**. The CDF is split into `budget` equal-mass strata; one uniform offset per
  stratum (from a per-pixel, per-frame permuted-congruential hash) selects a candidate in a single walk over the list.
  Sample value = `contribution * total_weight / (budget * candidate_weight)`.

The offsets are reseeded every frame from `(seed, frame index, pixel index, stratum)`. A fixed seed
and frame count therefore reproduce the same image; a moving camera or animated light gets a fresh
sample set each frame. Candidates are walked in canonical light-key order (the sample uploads the
light buffer that way), so permuting the caller's light array does not change the estimate.
`docs/lux-importance.md` documents the 1/2/4/8 tier table, the bounded cluster plan and the
memory-budget eviction rule. Directional lighting stays in the base deferred pass: it is evaluated
analytically with the CSM and is not part of the stochastic budget.

Why stratified rather than K independent draws: with replacement a bright light can be drawn many
times in one frame, which is the main firefly source. One sample per CDF stratum covers the tail
deterministically in expectation and keeps variance low without a reservoir or a per-pixel sort.

## 4. Denoise and temporal stability

`lux.resolve` combines two filters in one dispatch:

1. **Spatial**: 3x3 edge-aware average of the raw estimate. Neighbours are rejected when the relative
   view-depth difference exceeds 2% or `dot(N, N_neighbour)^2` falls below the normal threshold. The
   filter is fixed in pixels, so it behaves the same at 720p, 1080p and UHD; only screen-space
   sample density changes.
2. **Temporal**: the GBuffer velocity reprojects the previous resolved image. The history is clamped
   to the min/max extent of the current 3x3 raw neighbourhood (half-extent, scale 1.0) and blended
   with `alpha = 0.10` for a valid static pixel. `alpha` rises to 0.45 on depth/normal
   disocclusion, to 1.0 when history is invalid/off-screen, and scales with motion up to 0.45.
   Both history slots are refreshed after the resolve; frame *n* reads slot `n % 2`. This is a
   GPU-only ping-pong: the graphics queue orders the previous resolve/copy before the next read,
   so no host write is involved and the two-slot history does not follow the submission ring. The
   cull uniform, cluster buffers and LuxPass slot sets do follow `Device::frames_in_flight()`.

History starts invalid (`tuning.w = 0`) on the first frame, after resize and after a manual reset, so
it never blends garbage into the first frame. The screenshot path (`--frames 60`) converges for 60
frames; a static camera at 720p or UHD reaches the same steady state because the filter is
resolution-independent and the sample count is per pixel.

## 5. Shadows and fallback

| Light | Shadow source | Behaviour |
|---|---|---|
| Directional | Cascaded shadow maps (existing 4 x 2048 path) | evaluated by the base deferred pass, pixel-identical to feature-off |
| Spot | one 128^2 page in the shared Umbra depth atlas | perspective depth, cone/frustum caster cull, 3 x 3 PCF or PCSS |
| Point | six 128^2 pages, one per cube face | face picked from the largest world-delta component, taps clamped inside the page |
| Local, feature off | none | unshadowed; the shader binds zeroed 1 x 1 defaults and returns visibility 1 |

`--lux-shadows` enables the local page provider. The pool is `--lux-shadow-pages N` (default 64
pages, 4.0 MiB). Pages are allocated with an LRU policy and a contiguous six-page run is required
for a point light, so a fragmented pool rejects points before it corrupts their face table.
`LuxResources::shadows` carries per-slot uniform/page/light records and the shared atlas; the
shader's `ClusterLight.spot.z` is a packed local record handle (0 = unshadowed). See
`docs/lux-shadows.md` for the layout, face table, budget, cost, and validation matrix.

Capability fallback is explicit. `query_capabilities()` requires compute and the R2 cluster module;
`LuxPass::create()` also fails cleanly when the shaders/pipelines are unavailable. A failure to
create the depth page array disables local shadows with a log line and keeps the unshadowed Lux
path. The sample then leaves `lux_enabled` false and keeps the plain deferred path (the two original
point lights are restored to the light UBO) when the whole Lux pass cannot be created. There is no
partially bound state.

## 6. Fireflies

A stochastic frame is bounded by construction:

- with `candidate_count <= budget` the estimate is exact;
- otherwise each of the `budget` sample values is clamped in luminance to
  `firefly_clamp * total_weight / budget`, with `firefly_clamp = 8`. The frame estimate is therefore
  at most `8 * total_weight`, where `total_weight` is the sum of the per-light importance targets
  (a loose upper estimate of the analytic local radiance).
- the resolve pass additionally clamps the history to the local 3x3 min/max, so a single hot sample
  cannot persist as a trail.

The documented bound is **8x the analytic importance estimate per frame**; the estimator test drives
a 5,000-intensity light against 31 dim lights and asserts the bound on every frame. The visual
acceptance check reports the fraction of pixels above 1.0 and the maximum channel value.

## 7. Budget and gates

| Gate | Target | Expected evidence (pending integrator build) |
|---|---|---|
| 1,000+ animated lights in the courtyard | runs and is visibly lit | 1,026 lights, budget 16 |
| Default path when off | pixel-identical to `main` | `docs/screenshots/lux-baseline.png` (captured from `main` 09305dd) vs the feature-off run |
| Budget | <= 16 light evaluations/pixel/frame | `--lux-budget` clamps 1..32, default 16 |
| Fireflies | <= 8x analytic importance estimate | estimator test; no pixel > 1.0 after tonemap on more than 0.5% of lit pixels |
| Validation | zero VUID/errors | validation enabled in the capture runs |
| Determinism | same seed + frames => byte-identical | fixed permuted-congruential hash pinned by test |
| Fallback | runs without compute/R2/paged atlas | capability test + sample warning path |
| Local shadows, off | textually identical Lux output | shader returns visibility 1 when the provider is absent |
| Local shadows, on | spot + point pages, budget bound | `--lux-shadows`, 64 pages, 14 lights, 64 faces, see `docs/lux-shadows.md` |
| Captures | 1280x720 courtyard, 1,000-light, `--lux-debug` | `docs/screenshots/lux-shadows.png` (local shadows on) |

Tuning constants live in `Lux.h`: budget 16 (max 32), seed `0x51ED2701`, firefly clamp 8,
history alpha 0.10, two history slots.

## 8. CLI

```
--lux                        enable The feature; implies --deferred
--lux-budget N               light evaluations per pixel per frame (1..32, default 16)
--lux-light-budget N         alias for --lux-budget
--lux-samples 1|2|4|8        rounds the budget down to a documented sample tier
--lux-count N                animated demo lights (1..4096, default 1024)
--lux-debug                  heat view of candidate lights per pixel (blue..red)
--lux-shadows                local spot/point shadow pages (implies --lux)
--lux-shadow-pages N         local page pool, 1..512 (default 64; implies --lux-shadows)
--lux-shadow-debug           red/green visibility heat view (implies --lux-shadows)
```

Feature-off default and every existing flag are unchanged. `--lux` with `--toon` or
`--strata` prints a warning and keeps the existing forward path.

## 9. Tests

| Test | What it pins |
|---|---|
| `lux_layout_contract` | FrameParams std140 size, budget/history constants, ClusterLight size |
| `lux_budget_clamp` | 1..32 clamp, no zero-budget lane, sample count = min(candidates, budget) |
| `lux_capability_fallback` | compute/R2 requirement, paged -> CSM -> none shadow selection |
| `lux_candidate_gathering_matches_cluster_assignment` | per-cluster CPU list equals `assign_lights_cpu` |
| `lux_candidate_list_dedup_and_overflow` | unique ascending indices, cap + dropped accounting, empty input |
| `lux_estimator_matches_analytic` | 2,048-frame mean within 2% of the analytic sum |
| `lux_estimator_exact_when_within_budget` | no-budget path is bit-exact and unclamped |
| `lux_firefly_bound` | every frame <= 8x total importance weight |
| `lux_determinism_fixed_seed` | identical (seed, frame, pixel) stream; per-frame reseed; pinned hash |
| `lux_temporal_stability` | resolved stddev < 1/3 of raw noise over 128 frames |
| `lux_temporal_reprojection_alpha` | invalid/history-miss/disocclusion alpha rules, history clamp |
| `lux_zero_candidate_and_zero_weight_paths` | empty cluster and back-facing light return black |
| `lux_light_key_is_content_stable` | content key ignores array position and sign-only zero |
| `lux_canonical_order_is_permutation_invariant` | reversed lights produce the same key sequence |
| `lux_estimator_is_permutation_invariant` | reversed lights/candidates produce the same RGB |
| `lux_sample_tier_quality_cost_table` | 1/2/4/8 tier counts, cost and standard error |
| `lux_selected_light_preserves_visibility` | visibility stays with the sampled light |
| `lux_cluster_plan_matches_bruteforce_assignment` | plan key sets equal `assign_lights_cpu` |
| `lux_cluster_plan_bounds_and_ordering` | bounds, uniqueness and ascending key order |
| `lux_cluster_plan_per_cluster_cap_and_budget` | 8-entry cap, 16-entry memory budget, drops |
| `lux_cluster_plan_evicts_by_importance` | one-entry budget keeps the highest-energy overlap |
| `lux_cluster_plan_is_permutation_invariant` | reversed lights/keys produce the same plan |
| `lux_cluster_plan_empty_and_invalid_inputs` | fail closed on missing boxes or invalid grid |
| `lux_cluster_gpu_matches_cpu_plan` | R2 GPU list equals the CPU plan (compute only) |
| `lux_shadow_layout_contract` | local page/light/uniform sizes and config validity |
| `lux_shadow_page_allocation_and_eviction` | allocation, layer offset, LRU eviction, retention |
| `lux_shadow_budget_cap` | contiguous point pages, fragmented-pool rejection |
| `lux_shadow_point_face_selection` | six cube faces, tie rule, face/layer records |
| `lux_shadow_spot_projection` | centre/outside projection, near plane, cone/AABB cull |
| `lux_shadow_invalid_page_fallback` | every missing/invalid page case returns lit |
| `lux_shadow_cpu_sampling_matches_depth` | CPU receiver against a synthetic depth map |
| `lux_sampled_light_preserves_shadow_visibility` | one-sample estimator keeps each light's own shadow visibility |
| `lux_shadow_pcss_path_reuse` | shared PCSS reference, soft edge, open/blocked maps |
| `lux_shadow_lru_is_deterministic` | identical plan/matrices across allocators |

GPU tests for the R2 grid (`test_cluster_gpu.cpp`) still cover the buffers this pass consumes. The
sample screenshot and validation run are the integration evidence for the shader.

## 10. Limitations

- Local point/spot shadows cover the selected page budget only; lights whose pages were evicted or
  rejected sample as lit. See `docs/lux-shadows.md` for the selection policy, per-frame re-render
  cost and remaining face-seam/PCSS-per-light limitations.
- Emissive materials are transported by the GBuffer since the D1 lane (`docs/deferred.md` section
  4), so a Lux-shaded surface shows its own emission. Emissive surfaces can also act as *lights*:
  `engine/renderer/lux/LuxEmissiveProxies.{h,cpp}` turns an emissive patch into a light with
  `intensity = luminance * area`, a range of `sqrt(area) * range_scale` clamped to a ceiling, and a
  colour normalised to unit luminance. Since D3 the proxy is a **wide spot along the face normal**
  (`inner 80 deg`, `outer 90 deg`, i.e. exactly the hemisphere the face radiates into) rather than a
  point light: an emissive panel must not light the wall behind it or leak through a partition.
  `EmissiveProxyConfig::one_sided = false` keeps the point-light behaviour for a genuinely
  two-sided emitter, and both cone angles are clamped and ordered so an inverted or non-finite pair
  cannot reach the shader as an empty cone. Proxies still carry no shadow index, so they never
  consume Umbra shadow pages. The proxies feed the same `cluster::ClusterLight` array Lux
  already uploads, so the cull and lighting shaders are unchanged. The sample submits patches:
  `rebuild_lux_view_lights()` turns every draw item whose material carried an emitted colour into a
  patch via `lux::emissive_patch_from_bounds()` and appends `lux::build_emissive_proxies()` to the
  same `ClusterLight` array. A scene with no emitter adds no proxy, so the light list is
  byte-identical to the pre-D2 build.
- Translucency, hair and volumes are not part of the stochastic budget; only opaque GBuffer pixels
  are shaded.
- The resolve uses a 3x3 fixed kernel. Very rough specular under high-frequency lighting can show
  residual sparkle at UHD; raising `--lux-budget` trades cost for variance.
- The demo light field is a synthetic test scene, not a content pipeline feature.

## 11. Deviations

- The feature brief suggests 16 lights per pixel per frame. That is the **evaluation budget**; the
  number of *stochastic samples* equals the budget only when the cluster has more candidates than
  the budget. Clusters that fit are evaluated exactly, which is both cheaper and noise-free.
- Directional lights are not sampled stochastically; keeping the existing CSM/sun path preserves the
  feature-off parity and avoids re-implementing the shadow-mask contract in a second pass.
- The demo uses one instanced draw for all orbs. This needed a new `PipelineDesc::additive_blend`
  flag in the RHI (default false, so existing pipelines are unchanged).
- History is refreshed in both slots every frame instead of a per-frame slot copy. Two extra
  full-screen copies per frame are cheaper and simpler than choosing a graph destination at record
  time, and they keep the two-frame pipeline correct.

## 12. Sources read

Room A read the licensed reference checkout at `C:\Users\Niaow\whale\resources\UnrealEngine`
read-only, plus the Godot and O3DE checkouts under `resources/`. No code, identifiers, file formats
or comments were copied; the implementation uses the engine's own R2 grid, GLSL, and the formulas
above. Two-room split: this document is the behaviour spec; the implementation was written from it
plus the public GGX/Smith BRDF math already in `shaders/glsl/include/brdf.glsl`.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLights.cpp:62-68` | The reference default is 4 samples per downsampled pixel; only 1, 2 and 4 are supported. We instead expose a 1..32 evaluation budget because The feature brief asks for a 16-light budget. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLights.cpp:748-762` | 1/2/4 samples map to a 1x1, 2x1 or 2x2 sample grid; sample count is a permutation, not a runtime loop. Our shader is budget-driven and loops strata, which keeps one pipeline instead of a permutation per budget. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLights.cpp:552-556` | The reference keeps a 3-pixel sample margin for the spatial filter. Our fixed 3x3 kernel matches that margin. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLights.cpp:660-683` | The sample stream is tied to a state frame index that advances per shading pass, i.e. reseeded per frame rather than per pixel lifetime. Our `(seed, frame, pixel, stratum)` hash reproduces that property. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsSampling.usf:163-175` | Local-light sampling weights come from a target-PDF estimate (`GetLocalLightTargetPDF`) and the previous frame's visibility; hidden lights are down-weighted, not dropped. Our importance weight is the same idea without a visibility hash (we have no RT/visibility buffer in v1). |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsSampling.usf:202-209` | Hidden-light PDF weight is scaled by whether valid history exists before `AddLightSample`. Our per-frame reseed plus temporal clamp covers the same "new light appears" case. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsSampling.usf:372-394` | Sampling uses a blue-noise/random sequence indexed by the state frame and pixel, and the light sample is reseeded every frame. Our permuted-congruential hash is the integer equivalent. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsTileClassification.ush:5-14` | Tiles are classified into simple/single/complex/rect/textured buckets and fast-cleared when no bucket is set. We classify implicitly from the R2 cluster list: 0 candidates and <=budget candidates take the cheap exact path. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsDenoiserSpatial.usf:37-44,61-84` | The spatial filter is a fixed-radius kernel with a depth-weight scale and history-variance threshold; the mean is computed from weighted samples. Our 3x3 depth/normal rejection follows the same structure. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsDenoiserTemporal.usf:49-54` | History size, maximum accumulated frames, and a neighbourhood clamp scale are explicit parameters of the temporal pass. Our `alpha`, two slots and min/max clamp expose the same three knobs in code. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsDenoiserTemporal.usf:122-173` | The temporal neighbourhood computes mean/variance and clamps history into `mean +/- scale * stddev`, always including the center sample so thin features keep detail. Our min/max clamp is the cheaper box analogue. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsDenoiserTemporal.usf:299-315` | History is reprojected with bilinear weights and per-tap validity; invalid taps contribute zero. We use GBuffer velocity reprojection and reject off-screen/depth/normal mismatches. |
| `resources/UnrealEngine/Engine/Shaders/Private/MegaLights/MegaLightsVisualize.usf:73-104` | The reference visualizer exposes temporal/spatial filter textures and a "frames accumulated" heat view. Our `--lux-debug` heat view uses candidate count instead, which is the quantity our budget controls. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLightsDenoising.cpp:38-46` | `r.MegaLights.Temporal.MaxFramesAccumulated` and `NeighborhoodClampScale` are the documented quality/ghosting knobs. Our `alpha` and clamp scale are the same trade-off, fixed in v1. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/MegaLights/MegaLightsResolve.cpp:82-84` | Hidden lights get a separate, smaller maximum shading weight than visible lights. Our firefly clamp applies the same "cap the hidden/tail contribution" idea to every stochastic sample. |
| `resources/UnrealEngine/Engine/Shaders/Private/StochasticLighting/StochasticLightingCommon.ush:42-120` | Per-view stochastic state packs history coordinates, sub-pixel weights, per-tap validity and a fallback flag. Our two-slot history and explicit `history_valid` bit are the same "state lives with the view, not the frame" invariant. |
| `resources/UnrealEngine/Engine/Shaders/Private/StochasticLighting/StochasticLightingTileClassification.usf` | Confirms that stochastic tiers are selected per tile and the cheap tier is skipped, mirroring our implicit 0/<=budget exact path. |
| `resources/UnrealEngine/Engine/Shaders/Private/LightFunctionAtlas/LightFunctionAtlasCommon.usf:32-54` | The atlas addresses per-light function data through a light index (`LightFunctionAtlasLightIndex`) and a fixed-size slot record. Our Lux pass uses the same "index -> per-light 80-byte record" shape at set 0 binding 6, with the 4x4-cell grayscale atlas at binding 7; see `docs/light-functions.md`. IES profiles keep their own binding 5 atlas. |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapMaskBitsCommon.ush:16-45` | A pixel's shadow mask is decoded by walking the view's culled-light grid and matching a virtual-shadow-map id, then unpacking that light's attenuation. Our optional page table mirrors the light-index -> page lookup and leaves visibility 1 when no page exists. |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapLightGrid.ush:11-32` | Local-light data is reached through a culled-light grid header plus a compact index list — the same header/range/index contract we consume from R2. |
| `resources/UnrealEngine/Engine/Shaders/Private/GPUScene/GPUSceneWriter.ush:17-60` | Instance and payload data are written as fixed-width float4 elements at computed offsets, i.e. the layout is a flat typed buffer rather than per-object descriptors. Our `ClusterLight` storage buffer is the same shape. |
| `resources/UnrealEngine/Engine/Shaders/Private/InstanceCulling/InstanceCullingCommon.ush:98-120` | Per-view batches carry instance-data offsets, dynamic ranges, occlusion flags and indirect-argument indices. We keep the same "range of indices + indirect draw count" separation for light lists. |
| `resources/godot/servers/rendering/renderer_rd/shaders/cluster_render.glsl:20-33` | The cluster path is driven by projection-derived screen-to-cluster shifts, a cluster screen width and a per-cluster data size. Our R2 grid exposes the equivalent tile counts, slice scale/bias and per-cluster cap. |
| `resources/godot/servers/rendering/renderer_rd/shaders/cluster_data_inc.glsl:1-3` | Cluster pointers and counters share one word via shift/mask packing. We keep pointer and count in separate `uvec2` ranges because our lists are capped, not packed into 20 bits. |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/CoreLights/LightCullingConstants.h:17-20` | Tile size 16x16 with 32 bins per tile. Our R2 grid uses a 16-pixel tile and exponential depth slices instead of 2D bins plus a Z bin. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/LightCulling/LightCulling.azsl:21-58` | Culling reads typed point/spot/disk/capsule arrays, tests light shape against the tile, and writes a flat light list plus a per-tile count. Our cull pass has the same inputs (typed view-space lights), test (sphere/AABB), and outputs (range + index list). |
| Bitterli et al., "Spatiotemporal Reservoir Resampling for Real-Time Ray Tracing with Dynamic Direct Lighting", ACM TOG 39(4), 2020 | The public ReSTIR paper establishes the target-PDF/resampling formulation we approximate with one stratified draw per CDF stratum; we do not implement reservoirs in v1. |
| Talbot et al., "Stochastic Ray Tracing of Many Lights", HPG 2005 | Public many-light reference for importance sampling of a light list; motivates keeping the estimator unbounded in variance only through the budget, then bounding fireflies explicitly. |

`resources/` was read read-only. Nothing under it was modified. Local-light shadow references
(cube face matrices, per-face PCF, atlas border clamping) are listed in `docs/lux-shadows.md`,
section 11.
