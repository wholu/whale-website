---
title: "GPU skin cache"
---
# GPU skin cache

Status: implemented (compute pass + CPU fallback + parity tests) and wired into
the forward/deferred PBR and shadow draw paths behind `--gpu-skin` in
`whale_pbr`. See `docs/gpu-skin-draw.md` for the consumer-side data flow,
descriptor sets, barriers and measured numbers.

## Goal

Keep skinned meshes on the GPU between animation and raster. A compute pass
transforms a bind-pose vertex stream into position/normal/tangent cache arrays,
and the raster path can read those arrays instead of re-skinning every draw. A
per-instance storage-buffer palette lets many instances share one input stream.
When compute is unavailable the facade evaluates the same math on the CPU and
uploads the result into the same cache buffers.

## Buffer layout

Input vertex (`GpuSkinVertex`, std430, 80 bytes):

| Offset | Type | Meaning |
|---:|---|---|
| 0 | `vec4` | bind-pose position; `w` is ignored |
| 16 | `vec4` | bind-pose normal; `xyz` used |
| 32 | `vec4` | bind-pose tangent; `xyz` + `w` handedness (+1/-1) |
| 48 | `uvec4` | four joint indices into the palette |
| 64 | `vec4` | four influence weights |

Palette: a `mat4[256]` storage array, column-major, 64 bytes per matrix. Entry
`i` is the bind-pose-relative skinning matrix (`animated_global * inverse_bind`).
Entries past the uploaded bone count are identity, and a joint index outside the
uploaded count reads identity.

Outputs: three `vec4` storage arrays of `vertex_count` entries.

| Buffer | Value |
|---|---|
| positions | `vec4(position, 1)` |
| normals | `vec4(normalize(blended_normal), 0)` |
| tangents | `vec4(normalize(blended_tangent), source_handedness * sign(det(palette_rotation)))` |

Weights are clamped to non-negative and normalised by their sum. A vertex whose
weights sum to zero is passed through: position unchanged, normal/tangent
normalised, handedness preserved. The palette is assumed rigid or uniformly
scaled, so normals use the upper 3x3 directly; inverse-transpose is not needed.

## Dispatch

`GpuSkinCache::record()` binds `shaders/glsl/gpu_skin_cache.comp` (set 0,
bindings 0-4) and pushes 16 bytes:

```
u32 vertex_offset;
u32 vertex_count;
u32 bone_count;
u32 reserved;
```

One invocation per vertex, 64 vertices per workgroup. A 10k-vertex mesh is 157
groups. `record()` leaves a compute-to-graphics barrier, so a vertex shader can
read `position_buffer()`, `normal_buffer()`, and `tangent_buffer()` afterwards.
Call `update_palette(instance, matrices)` before recording that instance.

Per-instance state is one palette buffer, three cache buffers, and one
descriptor set. The input vertex buffer and pipeline are shared. Instances are
independent, so one cache can hold several poses of the same mesh.

## Raster consumers

The cache descriptor set is a normal graphics descriptor set. Its output
bindings (2-4) are visible to the vertex stage; the input stream and palette
bindings (0-1) stay compute-only, which keeps the vertex stage at three storage
buffers. `GpuSkinCache::descriptor_layout()` and `descriptor_set(instance)` let a
pipeline layout bind one slot:

```glsl
#include "skin_cache.glsl" // WHALE_SKIN_CACHE_SET selects the set number
vec4 local_position = whale_skin_cache_position(); // position[gl_VertexIndex]
```

`shaders/glsl/pbr.vert` and `shadow_depth.vert` select this under `SKIN_CACHE`;
`SKINNING` remains the palette fallback. The cache is indexed 1:1 by the mesh
vertex index, so it works with an indexed draw or an indirect indexed draw whose
index buffer is the bind-pose mesh index buffer. One dispatch per frame can feed
several passes; the forward, deferred GBuffer and shadow pipelines all bind the
same instance slot (see `docs/gpu-skin-draw.md`).

## CPU fallback

`evaluate_skin_cpu()` is a deterministic mirror of the shader and is tested
without a device. If the device has no compute queue, or pipeline creation
fails, `record()` evaluates the requested vertex range on the CPU, writes the
three host-visible cache buffers, and records host-write-to-shader-read
barriers. `uses_cpu_fallback()` reports the active path. The fallback is a
correctness path, not a throughput path; rotate one cache per frame slot if a
renderer records CPU fallbacks while earlier frames are in flight. The sample
does exactly that: `instance_capacity = kFramesInFlight`, and the palette for a
slot is uploaded only after `begin_frame()` has waited on that slot's fence.

`update_palette()` writes only the new bones plus any tail a previous, longer
palette wrote, so a 15-bone character uploads 960 bytes per frame rather than the
full 16 KiB array. Entries past the uploaded count remain identity.

## Cost

Expected steady-state cost for one dispatch, not yet benchmarked on this host:

| Mesh | Groups (64 verts) | Traffic (read 80 B + write 48 B per vertex) | Expected GPU time |
|---:|---:|---:|---:|
| 1k vertices | 16 | 128 KB | < 10 us |
| 10k vertices | 157 | 1.28 MB | ~20-50 us discrete, ~0.1-0.2 ms integrated |
| 100k vertices | 1563 | 12.8 MB | ~0.15-0.4 ms discrete |

The pass is bandwidth-bound. Palette upload is 16 KB per instance per update,
not per vertex, and is unchanged when the mesh is static in bind pose. GPU test
`gpu_skin_cache_matches_cpu_reference` checks the output against the CPU mirror
within 2e-4; the CPU cases are exact within 1e-5.

Measured on the 360-vertex demo character (Intel UHD, Debug, 1280x720): the
dispatch is 0.137 ms GPU p50, `pbr.opaque` drops 0.21 ms and the graph total is
+0.22 ms (+1.4%) because the removed per-draw palette work is smaller than the
dispatch. See `docs/gpu-skin-draw.md` for the full table and the honest reading.

## Resources read

Behavior and technique only; no source, identifiers, shader text, or asset
layouts were copied.

| Path | Used for |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometry.ush` | skin-cache source contract: position/previous-position/tangent read set |
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometryCommon.ush` | cache-source fallback semantics, tangent packing idea |
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometryRead.usf` | vertex-index dispatch guard and readback shape |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteSkinningUpdateViewData.usf` | per-instance work expansion and validity guards |
| `resources/UnrealEngine/Engine/Plugins/Animation/DeformerGraph/Shaders/Private/DataInterfaceSkinnedMesh.ush` | skinned-mesh data-interface inputs (positions/tangents) |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/Mesh` | mesh feature processor dispatch item and per-draw compute setup |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | GPU skinning render-path placement |
| `resources/WickedEngine/WickedEngine/shaders/skinningCS.hlsl` | per-vertex influence loop, normalize-after-blend technique |
| `resources/godot/servers/rendering/renderer_rd/shaders/skeleton.glsl` | storage-buffer bone palette and vertex-index dispatch convention |

Clean-room note: This feature used the public/permissive sources for the
implementation and read the licensed sources only as behavior references. No
two-room spec file was produced because no UE-derived code or data layout was
used; the palette and vertex layouts here are new and documented above.
