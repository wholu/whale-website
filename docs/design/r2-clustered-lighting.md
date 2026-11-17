---
title: "R2 Clustered Light Culling"
---
# R2 Clustered Light Culling

Status: module and tests implemented, GPU path behind the cluster interface. Last updated: 2026-11-01.

## Scope and layout

| File | Role |
|---|---|
| `engine/renderer/cluster/ClusterGrid.h/.cpp` | 16x9x24 cluster grid, exponential slice mapping, view-space cluster AABBs, CPU reference assignment, std430/std140 records |
| `engine/renderer/cluster/ClusterCuller.h/.cpp` | GPU storage buffers, light-grid uniform, compute dispatch, readback helper |
| `engine/renderer/cluster/ShadowAtlas.h/.cpp` | 2048-slot local-shadow atlas tile allocator (stub for the shadow pass) |
| `shaders/glsl/cluster_light_assign.comp` | one invocation per cluster, two-pass count/write, atomic reservation, overflow accounting |
| `tests/unit/renderer/test_cluster.cpp` | CPU oracle, grid math, 200-light assignment, layout pins, atlas |
| `tests/unit/renderer/test_cluster_gpu.cpp` | GPU dispatch compared with the CPU oracle, per-cluster cap, empty frame |

## Grid contract

- 16x9 tiles x 24 exponential slices = 3,456 clusters. Tiles are 120x120 px at 1080p, 80x80 px at
  720p; the tile count, not the pixel size, is fixed.
- Slice k starts at `near * (200/near)^(k/24)` with near 0.1 m. The last slice covers
  `last_slice_far_distance` (default 1000 m), which must be at least the camera far plane.
- Cluster index is `tile_x + tile_y * 16 + slice * 144`, with `tile_y` growing down like
  `gl_FragCoord.y`. The renderer's forward pass uses a negative viewport height, so NDC +Y is the
  top row; the AABB builder follows that convention.
- Per cluster: `ClusterRange { u32 offset, u32 count }` (8 B). The index list is
  `3456 * 64 * 4 B = 884 KB` by default. Overflow (per-cluster cap or list exhaustion) is dropped
  and counted in `ClusterStats`, never written past the end.
- `ClusterLight` is 64 B in view space: position+range, spot axis+kind, colour+intensity, and
  cone/shadow parameters. Spot lights are culled with the range sphere; the lighting pass applies
  the cone.

## Interface for R1/R2 integration

`ClusterCuller` exposes `uniform_buffer()`, `light_buffer()`, `aabb_buffer()`, `range_buffer()`,
`index_buffer()`, `stats_buffer()` and `descriptor_layout()`. A deferred or forward+ lighting pass
can build its own descriptor layout (read-only bindings 0-4 are enough) and bind those buffers; it
must not depend on R2 header types beyond `ClusterGridUniforms`, `ClusterLight`, `ClusterRange`.
`record()` uploads through staging buffers and issues the transfer/compute barriers; the caller only
needs to call it inside a command list before its lighting pass.

`build_cluster_aabbs()` needs the view projection and `last_slice_far_distance`; R1/R2 owns when the
grid is rebuilt (projection or near plane change only). `assign_lights_cpu()` is the fallback when
compute is unavailable and the test oracle.

Known integration gap: `ClusterCuller` owns one staging slot and one output set, while the eventual
renderer runs two frames in flight. R1 integration should create one culler per frame slot (or add
per-slot staging), matching the 2-frame cluster-buffer budget in the renderer spec. `readback()` is
a debug/test helper that submits and waits; it is not on the frame path.

## Tests and gates

| Gate | Test |
|---|---|
| 3,456 clusters / 1080p tiles / exponential slices | `cluster_grid_shape_and_slice_mapping`, `cluster_grid_slices_match_boundaries` |
| Boxes contain every point the mapping sends to them | `cluster_aabbs_contain_cluster_centres` |
| Counts match brute force, 200 lights | `cluster_light_assignment_matches_bruteforce`, `cluster_light_assignment_without_capacity_pressure_is_exact` |
| GPU assignment equals the CPU oracle | `cluster_gpu_assignment_matches_cpu` |
| Per-cluster cap and dropped accounting | `cluster_gpu_per_cluster_cap_reports_drops` |
| Empty light set | `cluster_gpu_empty_frame` |
| std430/std140 sizes | `cluster_struct_layout_contract` |
| Local shadow atlas caps | `shadow_atlas_stub_layout` |

GPU tests create the fixture with validation enabled and skip when no compute device exists, so the
headless CI lane stays green. The 12 ms p95 / 0.25 ms cull budget is an M28 harness measurement, not
a unit test.

## Rebase / unmerged dependency

R1 GBuffer is not merged. This feature adds files only under `engine/renderer/cluster/**`,
`shaders/glsl/cluster_light_assign.comp`, two test files, and build-rule lines in
`engine/renderer/CMakeLists.txt`, `samples/CMakeLists.txt`, and `tests/CMakeLists.txt`. It does not
touch `engine/renderer/include`, `src/FrameGraph.cpp`, `samples/pbr/main.cpp`, or any R1 GBuffer
type. Rebasing onto R1 is a matter of resolving the three CMake lists (R1 also appends renderer
sources/tests) and wiring the lighting pass to the accessors above; no cluster source needs to
change. The shadow-atlas allocator is deliberately CPU-only until the R2 shadow pass binds the
2048^2 D32 atlas.

## Sources read

See the "Sources read" table in The feature commit/report; the design constants come from
`resources/VulkanEngine_Izana/.../Renderer_Limits.hpp` (16x9x24, 200 m, 64 average lights),
`Cluster_Grid.cpp` (inverse-projection AABBs, slice mapping), `cluster_lights.comp` (count/write,
atomic reservation), and
`resources/UnrealEngine/.../LightGridInjection.cpp` (GetLightGridZParams, 32 max lights per cell,
per-cell offset/count grid).
