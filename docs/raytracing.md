---
title: "Ray tracing R1: reference BVH, acceleration structures, fallback"
---
# Ray tracing R1: reference BVH, acceleration structures, fallback

Status: partial, opt-in. Owner: raytracing lane. Last updated: 2026-11-11.
Scope: the CPU reference scene and BVH, the RHI bottom/top-level acceleration-structure build,
capability gating, the raster fallback on devices without `VK_KHR_ray_query` (the Intel UHD
verification machine), and the GPU shadow/reflection/composite effect passes that consume the
acceleration structures when the device supports ray query.

## 1. What ships

- Deterministic binned SAH-lite BVH (`kRtLeafSize = 4`, `kRtBinCount = 12`) over indexed
  triangles. The same triangle order produces the same node array, leaf order, primitive
  permutation and `RtSceneStats::build_hash`.
- A CPU scene (`CpuRayTracingScene`) with per-mesh BLAS equivalents and an instance BVH (TLAS
  equivalent). Instances carry an affine transform, an inverse transform, an 8-bit visibility
  mask and an application instance id.
- Closest-hit and any-hit traversal, including back-face culling, per-instance masks and
  non-uniform scale. The ray parameter `t` is affine-invariant; positions are transformed back to
  world space and normals use the inverse-transpose.
- Cone-jittered shadow visibility and GGX half-vector reflection sampling, plus a small
  edge-aware reflection denoiser. All are CPU reference implementations the shader mirror can be
  checked against later.
- RHI acceleration structures: `rhi::AccelerationStructure` (BLAS/TLAS), one build entry point
  (`Device::build_acceleration_structure`), descriptor support for
  `VK_DESCRIPTOR_TYPE_ACCELERATION_STRUCTURE_KHR`, and a guarded GPU test.
- `renderer::RayTracedEffects::create()` uploads the CPU scene to vertex/index buffers, builds one
  BLAS per non-empty mesh and a TLAS over the scene instances. On a non-RT device it returns false
  before touching the device.
- Regression tests: `tests/unit/renderer/test_raytracing.cpp` (BVH vs brute force, determinism,
  masks, transforms, degenerate input, shadow/GGX sample sanity, denoise, capability fallback) and
  a guarded `r1_ray_query.comp` GPU test.

CLI flags `--rt-shadows` / `--rt-reflections` are reserved by `docs/design/naming.md` but are not
added to `whale_pbr` yet. No default run changes.

## 2. BLAS / TLAS layout

| Item | Value |
|---|---|
| BLAS geometry | One indexed triangle geometry per non-empty `RtMesh` |
| Vertex stream | Tight `float3` positions, stride 12 B, uploaded from `RayTriangle` |
| Index stream | `uint32`, 3 per triangle |
| Geometry flags | Opaque |
| TLAS capacity | Exactly the number of instances that reference a non-empty BLAS |
| Instance transform | Column-major local-to-world `Mat4`, converted to the row-major 3x4 native record |
| Instance mask | Low 8 bits of `RtInstance::visibility_mask` |
| Custom index | `RtInstance::instance_id & 0x00FFFFFF` |
| Hit group offset | 0 (no hit shaders in the ray-query path) |
| Culling | `disable_triangle_culling` mirrors `!RtInstance::cull_back_faces` |
| Scratch | `max(minAccelerationStructureScratchOffsetAlignment, 1)` aligned, padded by alignment + 16 B |

Build sequence (`engine/rhi/src/VulkanDevice.cpp`):

1. `vkGetAccelerationStructureBuildSizesKHR` on the stored geometry and primitive counts.
2. Device-local storage buffer with `ACCELERATION_STRUCTURE_STORAGE_BIT_KHR` and a device address.
3. `vkCreateAccelerationStructureKHR`.
4. A transient device-local scratch buffer, aligned and device-addressed.
5. `vkCmdBuildAccelerationStructuresKHR` on the immediate command list, then a memory barrier
   from `ACCELERATION_STRUCTURE_WRITE` to `ACCELERATION_STRUCTURE_READ | SHADER_READ`.
6. `vkQueueWaitIdle`, then the scratch buffer is freed. The result is marked built only after the
   submit succeeds.

The CPU scene is copied on `add_mesh()`, so the GPU upload is a snapshot and the caller can release
its source buffers. `RayTracedEffects` keeps the vertex/index buffers alive for the lifetime of
its acceleration structures.

## 3. Capability gates and fallback

| Gate | Meaning |
|---|---|
| `DeviceCapabilities::ray_tracing` | `VK_KHR_acceleration_structure` + `VK_KHR_deferred_host_operations` + `bufferDeviceAddress` + feature bit |
| `DeviceCapabilities::ray_query` | `VK_KHR_ray_query` + `rayQuery` feature bit |
| `Device::ray_tracing_support()` | `{build, query, max_instances, scratch_alignment, reason}` |
| `renderer::query_ray_tracing_state()` | `supported = build && query && ray_tracing && ray_query` |
| `RayTracedEffects::create()` | Returns false with a log line when either capability or the CPU scene is absent |
| `RayTracedEffects::add_to_graph()` | Returns `FrameGraph::kInvalid` in R1; callers keep CSM/SSR |

The RHI entry points are no-ops, not assertions, on a device without the features:

- `create_acceleration_structure()` returns `nullptr` before any Vulkan call.
- `build_acceleration_structure()` returns false.
- `create_descriptor_set_layout()` with `DescriptorType::AccelerationStructure` returns `nullptr`.
- `create_buffer()` with any `Acceleration*` usage returns `nullptr`.
- The descriptor pool only adds `VK_DESCRIPTOR_TYPE_ACCELERATION_STRUCTURE_KHR` when ray query is
  enabled, so a non-RT device sees the same pool as main.

`tests/unit/renderer/test_raytracing.cpp::raytracing_capability_fallback_is_safe` exercises the
null-device path. On this Intel UHD the GPU test prints a clean `SKIP` line with the
`VK_KHR_acceleration_structure not supported` reason; the CPU path is the verified one.

## 4. CPU reference contracts

### Build

- Primitive order is the input triangle order. Bins sweep 12 buckets per axis; the winning split
  minimises `left_surface_area * left_count + right_surface_area * right_count`.
- Ties resolve to the lowest axis, then the lowest split. The partition is `std::stable_partition`,
  so equal centroids keep input order. If no split is possible, a stable centroid sort and a
  median index split are used.
- Children are allocated as a pair. A node with `count > 0` is a leaf (`first` indexes
  `primitive_indices`); otherwise `first` is the left child and `first + 1` is the right child.
- Empty input returns an empty BVH. Zero-area triangles are accepted and never hit (the
  determinant test rejects them). Empty meshes stay addressable as instances but are omitted from
  the TLAS so their sentinel AABB cannot poison ancestor bounds.
- `RtSceneStats::build_hash` is FNV-1a over every node bound, child index and count, including
  the instance BVH. It is the determinism fingerprint.

### Query

- Ray `direction` is expected to be normalized for `t` to equal world distance. Inside an
  instance, the ray is transformed by `inverse_transform`; because
  `P_local(t) = M^-1 O + t M^-1 D`, the parameter `t` is unchanged. Do not re-normalize the local
  direction or scaled instances report a distance off by their scale.
- Hit position is `M * P_local(t)`; the normal is `normalize(transpose(M^-1) * n_local)`.
- `visibility_mask` is compared as `(instance_mask & query_mask & 0xFF) != 0`.
- Traversal uses a depth-bounded dynamic stack reserved from `max_depth`; a fixed 64-entry array
  would silently drop nodes on an adversarial 1|N-1 SAH split.

### Shadows and reflections

- `rt_shadow_visibility()` traces `samples` rays inside a cone of half-angle `cone_angle`
  (Fibonacci disk, golden angle, deterministic for `sample_index`, `sample_count`,
  `sequence_offset`). The origin is offset along the normal by `normal_bias`; `t` spans
  `[1e-3, max_distance]`.
- `importance_sample_ggx()` samples the Trowbridge-Reitz NDF half-vector (Karis 2013) in a
  tangent frame. It is view-independent, not the Heitz VNDF. `rt_reflection_ray()` reflects the
  view direction as `2 dot(v, h) h - v`, rejects directions below the surface, returns
  `valid = false` above `max_roughness`, and traces a closest hit with the mask.
- `rt_denoise_reflections()` is a 3x3/5x5 edge-aware blur. It rejects samples with a hit-distance
  difference above `distance_threshold` and weights by `exp(-|dz| * depth_sigma)` and
  `dot(n0, n1)^normal_power`. Background samples (`hit_distance < 0`) are skipped and preserved.

## 5. Resources read

Read-only reference material; no code, names or formats were copied. The implementation is the
public technique plus the contracts below.

| Path | What was learned |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Internal/RayTracingInstanceBuffer.h` | Instance streams keep referenced geometries alive and distinguish CPU/GPU groups; our scene mirrors the lifetime rule, not the buffer format. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ScreenSpaceRayTracing.h` | A screen-space tracer still needs a capability/quality fallback path; R1 keeps the existing SSR as that fallback. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ScreenSpaceRayTracing.cpp` | Screen-space reflection pass structure and roughness cutoff; confirms the raster fallback is a separate pass. No code reused. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenReflectionHardwareRayTracing.usf` | Contract shape for hardware reflection dispatch (TLAS binding, ray flags, committed-hit test); no shader text copied. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Device.cpp` | Feature-chain order and extension opt-in pattern for acceleration structures and ray-query pipelines. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/CommandList.cpp` | Acceleration-structure build barrier placement is a build-time write consumed by ray queries. |
| `resources/WickedEngine/WickedEngine/wiRenderer.h` | Separate acceleration-structure update, ray-traced shadow toggle and DDGI entry points; capability-gated renderer toggles. |
| `resources/WickedEngine/WickedEngine/wiRenderer.cpp` | Build/update timing and opaque-instance setup contracts. |
| `resources/godot/servers/rendering/renderer_rd/environment/gi.cpp` | SDFGI/GI module split (GI state separated from scene rendering); no hardware ray-query code copied. |
| `resources/godot/servers/rendering/renderer_rd/renderer_scene_render_rd.cpp` | Scene-level SDFGI toggles and debug views; capability selection is renderer-level, matching our gate. |

## 6. GPU effect passes: wired (lane A)

R1 originally stopped before the GPU effect passes. They are now recorded, split across four units
so no single file owns the feature:

| File | Role |
|---|---|
| `engine/renderer/include/whale/renderer/RtGpuParams.h` | std140 parameter blocks shared with the shaders |
| `engine/renderer/src/RtGpuShadows.cpp` | shadow-visibility compute pass (`rt_shadow.comp`) |
| `engine/renderer/src/RtGpuReflections.cpp` | reflection-trace compute pass (`rt_reflection.comp`) |
| `engine/renderer/src/RtGpuComposite.cpp` | full-screen composite (`rt_composite.frag`) |
| `engine/renderer/src/RtGpuShaderIo.cpp` | the shared SPIR-V reader |
| `engine/renderer/src/RtGpuPasses.h` | the pass classes `RayTracing.cpp` owns |

`RayTracedEffects::add_to_graph()` now creates the passes when the device reports ray query, binds
them every frame, and records `rt.shadow`, `rt.reflection` and `rt.composite`. It returns a fresh
`rt.lit` target (Rgba16Float) the caller feeds to exposure/TAA/tonemap, or `FrameGraph::kInvalid`
when the device, a shader, or an input GBuffer target is missing — in that case the raster CSM/SSR
path is untouched, exactly as before.

The shaders are the GPU twin of the CPU reference. `rt_shadow.comp` rebuilds the same
Fibonacci-disk / golden-angle cone samples `rt_shadow_ray_direction()` uses; `rt_reflection.comp`
rebuilds the Karis-2013 Trowbridge-Reitz half-vector `importance_sample_ggx()` uses. The
parameter blocks are pinned by `static_assert(offsetof(...))` in `RtGpuParams.h`, and the
device-free halves are covered by `tests/unit/renderer/test_rt_gpu.cpp`.

Whale-native behaviour (deliberately not copied from a reference engine):

- the shadow pass writes an *unoccluded fraction* in `r`, never a shadow mask, so the composite
  multiplies it in;
- the reflection pass writes the world-space *hit position* in `rgb` and a confidence in `a`;
  the composite resolves the shaded colour from the lit image, so a hit costs no second shading
  site;
- a miss writes confidence 0 and never clears a lit pixel, so the soft IBL specular survives;
- the composite writes a new target rather than the backbuffer, which keeps the caller's post
  chain (exposure/TAA/tonemap) byte-compatible with the deferred path.

## 7. Verification

Commands:

```
.\build\windows-x64\bin\whale_tests.exe --filter ray
.\build\windows-x64\bin\whale_tests.exe --filter bvh
```

Measured on this worktree (Windows x64, clang 23, debug, Intel UHD):

- `--filter bvh`: `BVH report: 32768 triangles, 16383 nodes, 8192 leaves, depth 13,
  2228192 B, 201063 us` (a second run: `219813 us`). The 2,228,192 B figure is the allocated
  node/primitive-index capacity, not just the live 655,328 B of node records and indices.
  Build time varies with machine load; 201-368 ms across four debug runs, single-threaded.
- `--filter ray`: `27 test(s) executed, 0 failure(s)`. The GPU test prints
  `SKIP raytracing_gpu_ray_query_triangle: VK_KHR_acceleration_structure not supported` and the
  device log shows `ray tracing: build=false ray_query=false (0 instances, scratch alignment 0)`.
- Validation is enabled for the GPU context (`validation=true`); no validation error appeared
  during device creation or the skipped RT test. The CPU tests are the verified path.

The test shader is compiled by the project test-shader target
(`whale_compile_test_shader("r1_ray_query.comp.spv" ...)`) with the same
`glslangValidator -V --target-env vulkan1.2` invocation as the other RHI tests.

## 8. Remaining risk

- No ray-query hardware on the verification machine. The BLAS/TLAS build compiles and is wired,
  but its runtime path is exercised only on a supporting device by the guarded test.
- The GPU shadow/reflection passes and `--rt-shadows` / `--rt-reflections` sample integration are
  deferred (section 6). The renderer facade builds acceleration structures but does not composite.
- The CPU BVH is a reference, not the shipping traversal: it allocates a small stack per query and
  does not use SIMD/wide nodes. It is deterministic and correct, not fast.
- Instances with non-affine transforms are rejected by determinant/finite checks. Mirrored
  transforms (negative determinant) are accepted and flip the geometric normal through the
  inverse-transpose; back-face culling then follows the transformed normal.
