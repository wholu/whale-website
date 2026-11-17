---
title: "Strata Runtime Notes: Cluster Geometry Pipeline"
---
# Strata Runtime Notes: Cluster Geometry Pipeline

Status: research complete (Room A behavior spec, implementation-ready for Room B).
Owner: lane r11-strata. Base commit: `8295cbe`. Last updated: 2026-11-01.
Scope: read the complete licensed cluster-geometry runtime in `resources/UnrealEngine`
(55 shader files, 8 runtime C++ files) and extract the behaviour our **Strata** runtime needs.
No code is copied, no engine is built, no resources are modified. This is the Room A half of a
two-room split; see [Provenance](#provenance) and `docs/design/clean-room-policy.md`.

Citation format: `Name.ush:12-34`. Shader paths are relative to
`resources/UnrealEngine/Engine/Shaders/Private/Nanite/`, runtime paths to
`resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Nanite/`. One supporting header
outside the two directories is cited as `Shared/NaniteDefinitions.h:12`, which lives in
`Engine/Shaders/Shared/`.

---

## 1. What the runtime is

A GPU-driven geometry pipeline for a virtualized, cluster-based scene. There is no per-object
draw and no CPU LOD choice: a compute-resident **tree** over precomputed **cluster** pages is
walked every frame against the actual view, producing a screen-space-error-bounded *cut*. The cut
lands in a **visibility buffer**, and materials are shaded from that buffer by bucket. One
pipeline serves the camera pass, paged shadow render targets (a virtual-texture variant), ray
tracing (a separate cut that emits ray-tracing geometry), translucency via froxel accumulation,
and voxel/curve/tessellated geometry as parallel micro-pipelines.

Three facts drive everything else:

1. **Geometry is hierarchical and page-resident.** Leaves are clusters of ≤128 triangles; the tree
   is 4-wide; pages are 32 KiB (always-resident tier) or 128 KiB (streamed tier).
   (`NaniteDataDecode.ush:499-641`, `Shared/NaniteDefinitions.h:21-26,56-69`)
2. **Visibility is decided at two granularities per frame, twice.** Instance-level culling
   (`NaniteInstanceCulling.usf:179-474`) then node-level cut traversal
   (`NaniteHierarchyTraversal.ush:66-217`), each run in a *main* pass against last frame's depth
   and a *post* pass against this frame's depth (`NaniteCulling.ush:8-17`).
3. **Rasterization is bucketed and indirect.** Clusters are sorted into material buckets by
   compute, bucket sizes drive indirect draws/dispatches, and the raster itself is either a
   compute micropolygon rasterizer or hardware mesh/vertex shading
   (`NaniteRasterBinning.usf:385-483,509-793`, `NaniteRasterizer.usf:2477-2496,3081-3212`).

## 2. Inventory

63 files, 29,514 lines including the six `Voxel/` files (1,949 lines) that are physically in the
tree but outside the 55 requested: `AutoVoxel.usf` (201), `Brick.ush` (157),
`RasterizeBricks.usf` (259), `ScatterBricks.usf` (176), `TileBricks.usf` (310), `Voxel.ush` (846).
They implement the voxel micro-pipeline (brick scatter, per-brick DDA raster) and are summarised in
[§5.5](#55-voxel-and-curve-micro-pipelines) only.

### 2.1 Culling and traversal

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteCulling.ush` | 131 | Pass ids (no-occlusion / main / post / explicit list), pass index, candidate-node record packing, candidate-cluster record size, store/load helpers | :8-17, :29-37, :66-100 |
| `NaniteCullingCommon.ush` | 701 | Per-node bounding volume, deformation/assembly transforms, projected edge scale, and the staged box-cull object (distance, WPO/pixel-programmable fallback, global clip plane, frustum, Hi-Z) | :112-159, :211-226, :490-545, :547-576, :620-688 |
| `NaniteCullingQueue.ush` | 285 | Wave-cooperative allocators for frontier nodes and candidate clusters; 32-cluster range headers; logical→physical record resolution; class-1 streams grow downward | :63-85, :94-183, :186-256, :264-285 |
| `NaniteHierarchyTraversalCommon.ush` | 67 | Indirect-arg record init, adaptive fan-out group-count and depth-split math, atomic arg updates | :14-19, :21-57, :59-67 |
| `NaniteHierarchyTraversal.ush` | 232 | Generic node/cluster traversal kernel: multi-level unrolled descent, frontier test, output allocation, post-pass LOD deferral, occluded-node coalescing | :57-64, :66-143, :145-196, :198-216, :219-232 |
| `NaniteInstanceCulling.usf` | 475 | Instance cull: show/list/ownership/lighting-channel filters, per-view box cull + Hi-Z, occluded-instance list, complex/simple node classification, frontier-node emit | :29-132, :171-177, :179-474 |
| `NaniteInstanceHierarchyCulling.usf` | 366 | Pre-cull of world-cell instance chunks into work groups (the "instance hierarchy" tier above per-instance culling) | :52-80, :106-200 |
| `NaniteHZBCull.ush` | 704 | Hi-Z screen-rect + mip selection, 4×4 min gather, box/sphere frustum cull, plane-projected visibility, cube-face helpers | :40-107, :135-201, :273-332, :414-563, :588-704 |
| `NanitePrimitiveFilter.usf` | 73 | Builds a hidden-primitive bitmask from show flags, hidden lists, show-only lists | :26-72 |
| `NaniteSceneCommon.ush` | 60 | Per-instance dynamic data (current/previous transform), material displacement and WPO extents | :22-38, :40-60 |
| `NanitePackedNaniteView.ush` | 69 | GPU view record: 9 matrices + previous-frame set, rects, LOD scales, cull factors, Hi-Z rect, streaming category, first-person transform, lighting channels | :6-69 |

### 2.2 Data decode and formats

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteDataDecode.ush` | 1394 | The format core: view struct + unpack, page header, cluster record, hierarchy node slice, visible-cluster pack/unpack, page→pool offset math, depth-bucket and shading-bin packing, vis-pixel packing, 24-bit helper, indirect-args writers, assembly transforms | :72-155, :177-194, :376-436, :499-641, :705-742, :1009-1031, :1280-1324 |
| `NaniteAttributeDecode.ush` | 990 | Vertex attribute bitstream decode (normal/tangent/color/UV/bones), UV-float decode, implicit tangent reconstruction, material range table, per-primitive material slots, bucket/shade-bucket resolution, UV densities, hit-proxy lookup | :92-176, :194-266, :312-399, :412-443, :743-888 |
| `NaniteVertexFetch.ush` | 166 | Vertex fetch: cluster decode → local vertex, assembly-part transform, batched N-vertex fetch | :41-108, :126-154 |
| `NaniteVertexDeformation.ush` | 653 | Fixed-function deformation: linear-blend skinning from per-vertex bone streams, curve skinning, spline deform, per-brick voxel skinning, cluster-bounds skinning, velocity encode | :93-184, :217-291, :293 |
| `NaniteVertexFactory.ush` | 1564 | Material-side vertex-factory shim: pixel-attribute reconstruction from the visibility buffer, tangent frame, material parameter fetch (the entry point used by both raster and shading), ray-hit shading path | :670-771, :840-1123, :1210-1254, :1263-1284 |
| `NaniteAssemblyTransform.ush` | 69 | Orthonormalization and skinned assembly-part transform | :8-20, :22-55 |
| `NaniteWritePixel.ush` | 110 | The 64-bit packed pixel: atomic-max write, early-Z test, overdraw counter | :20-35, :37-96 |

### 2.3 Rasterization

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteRasterizer.ush` | 332 | Triangle setup in 16.8 sub-pixel fixed point, top-left fill rule, rect / scanline / adaptive raster loops | :47-162, :164-321, :323-332 |
| `NaniteRasterizationCommon.ush` | 866 | Raster write functor (depth, early-Z, per-fragment material eval), software material shader object (WPO, displacement, domain eval, masked/PDO), page-table cache for paged targets | :344-402, :466-700, :703-730, :775-820 |
| `NaniteRasterizer.usf` | 3590 | The raster entry points: software cluster raster (1 group per cluster), patch raster, voxel brick trace, curve raster, `MicropolyRasterize`, hardware mesh shader, hardware vertex-shader fallback | :500-911, :915-1146, :2477-2496, :3081-3212, :3218-3279 |
| `NaniteRasterBinning.usf` | 795 | Bucket build in five passes (count / reserve / scatter / depth-block prefix / finalize); material-range merging; per-cluster software-vs-hardware decision; bucket overflow clamp | :125-151, :160-214, :220-242, :290-483, :509-793 |
| `NaniteRasterClear.usf` | 62 | Visibility-buffer (or depth) clear, tiled or per-pixel | :17-28, :30-47 |
| `NaniteTessellation.ush` | 357 | Tessellation factor computation from view-space edge length, split factors, patch table lookup, barycentric encode/decode, displacement low-tess distance | :13-43, :49-101, :103-120 |
| `NaniteDice.ush` | 356 | Immediate dicing of small patches inside the cluster's work group (LDS-cached patch) | :12-50, :52-135 |
| `NaniteSplit.usf` | 444 | Split work queue: child-patch bounds with displacement cone, per-level indirect args, queue clear | :22-42, :60-120, :304-348, :349-350 |
| `NaniteCurve.usf` | 566 | Curve tile pipeline: tile clear / count cap / indirect args / offset scan / offset merge / resolve / translate | :10-11, :37-38, :77-78, :95-96, :158-159, :279-280, :421-422 |
| `NaniteCurveCommon.ush` | 1476 | Curve segment decode, tile binning structures, segment rasterization in tile space | :42-57, :62-90, :81-100 |
| `NaniteTranslucency.usf` | 61 | Translucent-pass bucket-args transcode | :12-20 |
| `NaniteTranslucencyFactory.ush` | 611 | Material factory for translucency (hardware raster, no visibility buffer), reused across translucent and extinction passes | :11-61 |

### 2.4 Visibility buffer, shading, export

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteShadeBinning.usf` | 1181 | Shade-bucket build over 8×8 pixel tiles: per-quad bucket vote, pixel/quad scatter, reserve, group count/reserve, validate, CMask clear; VRS write-mask merging | :125-141, :184-210, :715-939, :941-954, :956-1044, :1119-1180 |
| `NaniteShadeCommon.ush` | 31 | Material thread-group size (32/64) and quad-mask pack | :12-31 |
| `NaniteShadeDebug.usf` | 4 | Include-only stub | :1-4 |
| `NaniteDepthExport.usf` | 240 | 8×8 tile depth/stencil export with Hi-Z-equivalent tile min/max re-encode; shading mask and velocity export | :49-68, :70-224 |
| `NaniteDepthDecode.usf` | 69 | Tile-encoding decode for debug visualisation | :27-60 |
| `NaniteExportGBuffer.usf` | 514 | Full-screen passes that turn the visibility buffer into depth/stencil/shading-mask/velocity, custom depth-stencil, shadow-map depth, hit-proxy id, editor selection/overlay | :46-68, :70-157, :159-173, :229-260, :262-336, :343-514 |
| `NaniteEmitShadow.usf` | 112 | Depth-buffer → shadow-map depth emit (standard/ortho/perspective) and cubemap face emit | :15-48, :50-112 |
| `NaniteFastClear.usf` | 60 | CMask "clear tile" heat map for visualisation | :20-59 |
| `NaniteVisualize.usf` | 1049 | Debug visualisation compute (overview/triangles/clusters/pages/raster mode/z-decoded/material/…) and picking feedback | :271-374, :828-829 |
| `NaniteDebugViews.usf` | 336 | Debug-view export pixel shader (wireframe with Sobel fallback, material instruction/LWC complexity) | :39-104, :116-133, :135-167 |
| `NanitePrintStats.usf` | 762 | Stats aggregation and on-screen print; cluster/raster/shade counters; paged-shadow feedback extraction | :75-76, :446-471, :474-563, :565-588, :607, :705 |
| `NaniteEditorCommon.ush` | 57 | Hit-proxy / selection tests used by the editor export passes | :15-56 |

### 2.5 Streaming, ray tracing, misc

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteStreaming.ush` | 49 | Streaming-request record and range-key-filtered push (count kept in element 0) | :9-49 |
| `NaniteStreaming.usf` | 30 | Request-count clear; block copy helper | :11-15, :21-30 |
| `NaniteTranscode.usf` | 721 | Disk→GPU page transcode: disk headers, strip-index expansion, zig-zag delta streams, reference-vertex re-basing, independent and parent-dependent passes | :28-50, :199-297, :421-462, :611-691, :697-720 |
| `NaniteScatterUpdates.usf` | 40 | Ordered dword scatter (OR / AND / WRITE) applying CPU-batched buffer patches | :14-39 |
| `NaniteRayTracing.usf` | 458 | Ray-tracing cut traversal for streaming requests; queue init | :174-304, :305, :318 |
| `NaniteClusterRayTracing.usf` | 1367 | Ray-tracing cut → cluster-accelerator leaf emission, per-leaf geometry build | :164-263, :327-328 |
| `NaniteRayTracingInstances.usf` | 298 | Instance/assembly buffers for ray tracing, indirect args, feedback append | :57-103, :105, :183, :262 |
| `NaniteClusterRayTracingStats.ush` | 51 | Optional RT counter helpers (compiled out by default) | :8-43 |
| `NaniteRayTrace.ush` | 328 | Ray-hit triangle edge fetch in local space and watertight intersection | :13-79, :90-98 |
| `NaniteStreamOut.usf` | 691 | Ray-tracing geometry build: candidate cut → vertex/index/auxiliary streams per material range | :105-114, :277-330 |
| `NaniteSVO.ush` | 218 | Sparse-voxel-octree DDA traversal used by the voxel path | :7-9, :54-100 |
| `NaniteSkinningUpdateViewData.usf` | 211 | Skinning chunk cull → instance work groups + animation-slot usage | :24-60, :61-133, :134 |

### 2.6 Runtime (C++)

| File | Ln | Role | Anchor |
|---|---:|---|---|
| `NaniteReadbackManager.h` | 64 | Ring of readback buffers, latest-buffer lock, growing/shrinking size manager | :31-61 |
| `NaniteReadbackManager.cpp` | 230 | Request buffer creation + clear pass, non-blocking latest pick, `EnqueueCopy` readback pass, clear-after-copy, size hysteresis (grow after 2 over-budget frames, shrink 2%/frame after 30 under-budget) | :50-68, :76-92, :94-130, :140-181, :193-223 |
| `NaniteStreamingPageUploader.h` | 61 | Page install record: source/destination offsets, dependency slice, cluster range, install pass index | :17-33, :37-42 |
| `NaniteStreamingPageUploader.cpp` | 385 | Locked upload buffer for page payloads, install-info + dependency buffers, naive multi-pass topological sort of pages by dependency, one independent transcode pass then one pass per dependency level, wave-size permutation choice | :111-130, :137-193, :203-296, :314-368 |
| `NaniteStreamingShared.h` | 38 | GPU streaming-request record; significant-bit round-up used for buffer sizing | :12-29, :31-36 |
| `NaniteOrderedScatterUpdater.h` | 87 | Patch encoding (operation in the low two bits of the address dword) and write-mask semantics | :14-19, :27-37, :47-85 |
| `NaniteOrderedScatterUpdater.cpp` | 127 | Hash-deduplicated last-write-wins resolve, then one compute pass to apply all patches | :32-58, :69-113, :115-125 |
| `NaniteEngineUtilities.cpp` | 26 | Editor-only predicate: is the fallback mesh potentially reduced (skeletal mesh, no cloth/morph unless assembly) | :12-21 |

## 3. Data model and constants

Values below are what the runtime actually uses; names are ours. Where the source encodes a
bit width, that width is quoted because our formats must make the same budget trade-off.

### 3.1 Hard limits

| Our name | Value | Consequence | Source |
|---|---:|---|---|
| Cluster triangle cap | 128 | 7-bit triangle index inside a cluster; shade and raster ranges fit one byte | `Shared/NaniteDefinitions.h:21-23` |
| Cluster vertex cap | 256 | 8-bit vertex index; the software raster vertex cache is 256 entries | `Shared/NaniteDefinitions.h:24-26`, `NaniteRasterizer.usf:310` |
| Tree fan-out | 4 | Node records hold 4 child slices; traversal descends 4-way | `Shared/NaniteDefinitions.h:107-110` |
| Hierarchy node record | 60 dwords / 240 B | 4 children × 15 dwords (sphere, box+errors, extent+reference, tail) | `Shared/NaniteDefinitions.h:116`, `NaniteDataDecode.ush:749-760` |
| Page GPU header | 16 B (first 4 bytes used) | cluster count (16b), max cluster bone influences (8b), max voxel bone influences (8b) | `Shared/NaniteDefinitions.h:158`, `NaniteDataDecode.ush:649-656` |
| Cluster record | 128 B (8 × 16 B), structure-of-arrays across clusters | one 16 B load per field group for every cluster in a page | `Shared/NaniteDefinitions.h:157`, `NaniteDataDecode.ush:668-696` |
| Resident page tier | 32 KiB, ≤64 clusters | upper tree levels always resident | `Shared/NaniteDefinitions.h:56-59` |
| Streamed page tier | 128 KiB, ≤256 clusters | leaves arrive on demand | `Shared/NaniteDefinitions.h:61-69` |
| Max clusters per page | 256 (8 bits) | cluster index inside a page is at most 8 bits; 6 in the resident tier | `Shared/NaniteDefinitions.h:67-69` |
| Pool cluster reference | 23 bits | page (biased) + cluster index; 8-bit cluster field for streamed pages, 6-bit for resident pages, with the resident range starting at `maxStreamedPages * 256` | `Shared/NaniteDefinitions.h:76`, `NaniteDataDecode.ush:351-374` |
| Culling flag bits | 5 | test-LOD, use-HW, cache-as-static, WPO, fallback-raster | `Shared/NaniteDefinitions.h:201-206` |
| Frontier node record | 2 dwords (3 in post pass, +1 with assembly data) | flags+instance, view+node index | `NaniteCulling.ush:29-37,66-100` |
| Candidate cluster record | 2 dwords (3 with assembly/voxel data) | flags, view, instance, pool ref | `NaniteDataDecode.ush:25-30,376-402` |
| Visible cluster record | 2 dwords (3 extended) (+1 for paged shadow targets) | +13/13/3/3 bits of page rect for the paged variant | `NaniteDataDecode.ush:376-436` |
| Node-cull group | 64 lanes, ≤3 tree levels per dispatch | 16 / 4 / 1 roots per lane-group at depth 1 / 2 / 3 | `Shared/NaniteDefinitions.h:112-114`, `NaniteHierarchyTraversalCommon.ush:31-57` |
| Indirect-arg record | 8 uints | software args in [0..3], hardware args in [4..7] | `Shared/NaniteDefinitions.h:308-314` |
| Depth buckets | 256 per block, log2-distributed between a min and max Z | order clusters front-to-back inside a bucket | `Shared/NaniteDefinitions.h:16-17`, `NaniteClusterCulling.usf:313-326` |
| Max materials per cluster | 64 | 6-bit material index | `Shared/NaniteDefinitions.h:31` |
| Max UV sets | 4 | fixed array in attribute decode | `Shared/NaniteDefinitions.h:29` |
| Sub-pixel bits | 8 (256 samples) | vertex positions snapped to 1/256 px | `Shared/NaniteDefinitions.h:5-8` |
| Cluster bone influences | 16 | 5-bit count field, per-cluster bone index list | `Shared/NaniteDefinitions.h:33-36` |

Quantization: position precision is a signed exponent in [-20, 43] with per-axis bit widths
(≤21 bits per axis); the normal is a ≤15-bit two-component octahedral encoding; tangents are 12 bits
plus a sign; UVs are a 5-bit-exponent, 14-bit-mantissa float.
(`Shared/NaniteDefinitions.h:169-197`, `NaniteAttributeDecode.ush:148-176`)

### 3.2 Scene and view records

The view record is a flat, GPU-only struct: 5 view matrices and 4 previous-frame matrices (plus
two clip→world double-float pairs), view rect and size, clip-space scale/offset, two
paged-target unwrap fields, high/low pre-view translation (double float), view origin, forward
vector, near plane, two LOD scales (general and hardware-raster), culling-view factors, streaming
category and flags packed into one word, target layer/mip/prev-layer, Hi-Z test rect, range
culling distance, occlusion-query mask, lighting-channel mask, first-person 3×3 transforms
(current/previous/inverse) and frame index.
(`NanitePackedNaniteView.ush:6-69`, `NaniteDataDecode.ush:203-255,1085-1149`)

Two LOD scales matter: `LODScale` drives the cut, `LODScaleHW` drives the software/hardware
raster decision. They are deliberately separable so a hardware raster pass can use a different
error tolerance. (`NaniteDataDecode.ush:1124-1125`)

### 3.3 Cluster record contents

Per cluster: vertex count + position offset, triangle count + index offset, bits-per-index,
position start + per-axis bit widths + precision, normal/tangent precision, LOD sphere (center +
radius), bounding box, LOD error and edge length (both 16-bit floats), flags, attribute offset and
bits-per-attribute, decode-info offset, tangent/skinning/voxel/curve bits, UV count, color mode,
per-UV bit offsets, color min + per-component bits, material encoding, per-cluster bone influence
address/stride, and (for curve/voxel) brick/curve fields.
(`NaniteDataDecode.ush:499-641`)

**Material encoding is a two-format union.** A 32-bit word either holds up to three inline
`{index, length}` ranges (fast path: 6-bit indices, 7-bit lengths, first length biased by one) or
`{table offset, table length}` into the page (slow path, ≤64 entries of 8-bit start / 8-bit length /
6-bit material index). The fast path covers the common case and avoids a page load per cluster.
(`NaniteDataDecode.ush:571-619`, `NaniteAttributeDecode.ush:194-204`)

**Indices are compressed against a base.** Each triangle stores one base index (bits-per-index) and
two 5-bit forward deltas, so all three indices must be ≥ the base and within 31 of it; the
transcoder rotates every triangle so the smallest index is first. (`NaniteDataDecode.ush:796-816`,
`NaniteTranscode.usf:450-461`)

### 3.4 Hierarchy node contents

Per node slice: LOD sphere (center + radius), box center, box extent, min LOD error, max parent LOD
error (16-bit floats packed in one word), child start reference, child count, page-range key (leaf
only), hierarchy assembly-transform index, ray-tracing-loaded bit, bone count + bone-index offset.
A leaf is flagged by a sentinel in the page-range word; "loaded" is flagged by a sentinel in the
reference word, so an unloaded subtree simply reads as a leaf and stops descent.
(`NaniteDataDecode.ush:705-742`)

The page-range key is 5-bit count + 25-bit index, with two flags: multi-range and
has-streaming-pages. `0` means empty. (`Shared/NaniteDefinitions.h:97-105`)

## 4. Culling

### 4.1 Pass structure

Four cull passes exist; only three are used in the camera path.

| Id | Name | Depth source | Candidate stream |
|---:|---|---|---|
| 0 | no occlusion | none | main |
| 1 | occlusion main | previous frame Hi-Z | main; occluded nodes/clusters spill to post stream |
| 2 | occlusion post | current frame Hi-Z | post (index 1) |
| 3 | explicit list | caller list | main |

The pass id selects a compile-time pass index: post ⇒ 1, else 0. That index selects which
candidate-node and candidate-cluster stream to read and write. (`NaniteCulling.ush:8-17`)

### 4.2 Instance culling

One lane per instance, 64 lanes per group. Two modes: a flat mode where dispatch index is the
instance id, and a work-group mode where an indirect buffer of "instance chunks" is consumed; the
chunk path carries a view-group id and an active-view mask so one dispatch serves several views.
(`NaniteInstanceCulling.usf:193-242`)

Per instance, in order: reject invalid/hidden instance, reject non-cluster instances, reject
filtered primitives (hidden/show-only bitmask), reject primitives not shown in this pass
(main/shadow/lumen/scene-capture/editor rules), then per view: reject owner-no-see/only-owner-see,
reject lighting-channel mismatch, build the cull box, run distance + global-clip +
frustum + Hi-Z, and finally classify the instance as *complex* or *simple* (static, no WPO, no
skinning, no assembly, no displacement, not updated this frame) and push a frontier node into the
matching class stream. Occluded instances are appended to a list for the post pass.
(`NaniteInstanceCulling.usf:274-474`, `NaniteCullingCommon.ush:211-226`)

The simple/complex split exists so the hot path can compile out WPO, spline, skinning, first
person, assembly and displacement work. It is decided per instance, so a subtree never changes
class during traversal. (`NaniteHierarchyTraversal.ush:19-25`)

### 4.3 Node and cluster traversal

A single generic kernel parameterised by a callback runs either as node cull or cluster cull,
selected by an indirect dispatch argument. Node cull reads its input from
`{class, level}`-indexed argument records and writes the next level's records plus the cluster-cull
records. (`NaniteHierarchyTraversal.ush:44-64,67-90`)

Fan-out is adaptive. For a given node count and a target group budget:

- If `count ≤ budget*4`: base depth 2 (4 roots per group), and `(budget*4 − count)/3` groups are
  promoted to depth 3 (1 root per group).
- Otherwise: base depth 1 (16 roots per group), and `(budget*16 − count)/12` groups are promoted.

Each group therefore processes one root node and descends 1–3 levels before writing a frontier,
which trades dispatch count against per-group work. The constants are asserted at compile time so
the arithmetic cannot silently drift. (`NaniteHierarchyTraversalCommon.ush:27-57`)

Descent is unrolled and predicated rather than looping with breaks, because divergent breaks
regress codegen. The walk fetches a child slice per level, keeps the child index derived from lane
and group indices (bit-sliced), and stops early when: the slice is not loaded, the slice is a leaf,
or the slice introduces an assembly transform (the next dispatch continues from there with carried
assembly state). (`NaniteHierarchyTraversal.ush:110-143`)

LOD tests are deferred to the frontier. The comment states the reason: bounds and errors are
monotonic by construction, and following a loaded internal node has no external side effects, so
LOD/visibility tests are evaluated once per frontier instead of once per level. This is the single
most important invariant of the design; if our tree builder does not guarantee monotonic error and
bounds containment, deferred testing produces wrong cuts. (`NaniteHierarchyTraversal.ush:132`)

At the frontier: evaluate `bEnabled`, then the callback's visit test; request streaming for the
slice; and if it should be output either allocate a candidate cluster range (leaf) or a candidate
frontier node (interior). Cluster ranges are stored either one record per cluster or as a
32-cluster range header with an implicit run, chosen at build time.
(`NaniteHierarchyTraversal.ush:145-196`, `NaniteCullingQueue.ush:94-183`)

Allocation is wave-cooperative: the first lane reserves a block, all lanes get the base via a wave
broadcast, and only The features within the granted capacity store. Overflow is silently truncated,
never written past the end. Class-1 (simple) streams grow downward from the top of the buffer and
class-0 upward from the bottom, so the two classes cannot collide until the buffer is genuinely
full. (`NaniteCullingQueue.ush:63-85`, `NaniteCulling.ush:39`)

### 4.4 The cut: error math

For a bounding sphere at view-space depth `z` with radius `r` and near plane `zn`, the runtime
computes a **projected edge scale**: the world-space length that one pixel spans at the node's
depth. It is a screen-to-world conversion factor, not a screen extent. The routine returns a
(min, max) pair taken from the sphere's near and far tangents, so the pair brackets the conversion
over the sphere's depth range; the orthographic case returns 1 (no perspective division), and the
near-plane crossing case clamps the tangents to the near plane.
(`NaniteCullingCommon.ush:112-159`)

That makes the LOD test dimensionally simple — compare a world-space error against the world size
of a pixel:

```
uniform    = meshMinDeformScale * min(instanceNonUniformScale.xyz)
descend    if projectedMin <= LODScale * uniform * parentMaxLODError    // error exceeds a pixel
accept leaf if projectedMax >= LODScale * uniform * minLODError         // error fits inside a pixel
draw cluster if projectedMin >  uniform * clusterLODError * LODScale    // cluster is fine enough
```

Descend while the error still exceeds a pixel; stop once a leaf's error fits inside a pixel. That
is "find the coarsest antichain that keeps screen-space error under one pixel". The min/max bracket
makes both tests conservative: descent uses the near tangent (smallest pixel footprint, so it
descends earlier) and leaf acceptance uses the far tangent (largest footprint, so it accepts
later), leaving a band where the decision is ambiguous and the algorithm keeps descending. Using a
single value would accept or reject nodes whose error is within a factor of the depth range.
(`NaniteClusterCulling.usf:253-280,282-311`)

Streaming priority is `threshold / projectedMin`: a near node has a small pixel footprint, so the
ratio is large and the node is requested first. (`NaniteClusterCulling.usf:267`)

The software/hardware decision reuses the same conversion with the *box* diagonal instead of the
sphere: hardware is chosen when the pixel footprint is smaller than the cluster's edge length, i.e.
when its triangles cover more than a pixel and the software rasterizer's fixed-point setup would be
wasted. A cluster that needs near-plane clipping is forced to hardware, and curves are always
software. (`NaniteClusterCulling.usf:296-311,806-817`)

### 4.5 Cluster acceptance

At cluster granularity the runtime re-tests bounds (cluster bounds may be deformed by assembly,
skinning, spline, WPO, displacement), recomputes the draw test, marks fallback-raster buckets
(material-driven pixel-programmable distance, WPO disable distance, displacement fade-out), and
only then runs the Hi-Z test. Clusters that fail the size test are still drawn if the cluster is a
*streaming leaf* — i.e. the finer data is not resident, so the coarser cluster must cover the hole.
That is the practical definition of a cut over partially resident data.
(`NaniteClusterCulling.usf:735-790`)

Depth bucketing assigns a per-cluster bucket from the view-space Z of the cluster center,
log-distributed between a min and max Z; buckets let the rasterizer order work front-to-back
without a per-frame sort. (`NaniteClusterCulling.usf:313-326,792-795`)

### 4.6 Occlusion: main pass, post pass

**Main pass.** After the frontier test, the runtime needs to know which nodes were *occluded*, not
just invisible, so the post pass can revisit them. A wave ballot collects the per-lane occluded
flags; when The features are walking a common parent (`childIndex == 0`) the ballot bits can be
coalesced into one enabled-mask per parent, so one occluded-node record covers up to 4 children.
Otherwise each occluded child records its own single-bit mask. (`NaniteHierarchyTraversal.ush:198-216`)

Occluded clusters are appended to the post-pass candidate stream with the "test LOD" flag cleared,
which means the post pass will skip re-testing their LOD (their size is already known) and only
re-test occlusion. (`NaniteClusterCulling.usf:890-906`, `NaniteHierarchyTraversal.ush:137-139`)

**Post pass.** Same kernels, pass index 1, reading the occluded instance list and the post
candidate streams, testing against the *current* frame's Hi-Z. It skips frustum and global-clip
tests (both already passed this frame) and tests occlusion only, except for nodes that were never
tested. Visible clusters are appended after the main pass's counts so the per-frame draw list is a
single contiguous range, indexed by two offsets (software count, hardware count).
(`NaniteInstanceCulling.usf:361-365`, `NaniteCullingCommon.ush:671-687`, `NaniteClusterCulling.usf:821-824`)

This two-pass scheme is the standard "test against last frame, repair against this frame" loop.
Its cost is one extra cull of the occluded set; its benefit is that only the repair set needs to
wait on this frame's depth, so the main pass overlaps the previous frame's tail.

### 4.7 Hi-Z

Hi-Z is consumed, not built, in these files: a half-typed 2D texture and a 2D array (for paged
targets), plus size/view-size uniforms. Construction belongs to the renderer's depth pipeline. Our
implementation must therefore pin the consumption contract:

- Mip 0 is half resolution: `(x,y)` at mip 0 covers a 2×2 pixel block. Texel coordinates are
  shifted right once before mip selection. (`NaniteHZBCull.ush:97-99`)
- The chain is a power-of-two min reduction in inverted-Z. Texel size is computed by integer
  exponent arithmetic rather than a divide, which assumes power-of-two dimensions.
  (`NaniteHZBCull.ush:137-139`)
- The screen rect is built by projecting the cull rect to NDC, mapping to pixel centers with a
  0.5-pixel bias, and clipping to the view rect. A rect that misses every pixel center is treated
  as invisible, which is measurably tighter than floor/ceil bounds. (`NaniteHZBCull.ush:71-107`)
- Mip selection picks the coarsest level whose two texels still cover the rect footprint, with a
  desired footprint of 4 texels, then steps one level coarser if alignment would drop coverage.
  (`NaniteHZBCull.ush:40-69,101-104`)
- The visibility test is `nearDepth >= min(4×4 taps)`: only the **farthest** depth in the footprint
  is compared against, so an object is culled only when it is behind every pixel it covers. This
  is the conservative direction; anything else produces false occlusion on silhouettes.
  (`NaniteHZBCull.ush:135-201`)
- A plane-projected variant exists for flat geometry: it intersects the cluster's dominant cube
  face with the screen and evaluates a plane depth per tap, so large flat surfaces are not
  rejected by their own far corner. (`NaniteHZBCull.ush:273-332,387-412`)
- Paged-target rendering clamps the rect to the mapped page rect and additionally tests a page
  flag mask, which is how per-page caching stays conservative.
  (`NaniteCullingCommon.ush:620-688`)

### 4.8 Streaming requests from culling

When a leaf is visited and visible, the culler pushes a request containing runtime resource id,
page-range key, and a packed priority (2-bit category in the high bits, float priority shifted into
the rest, clamped so a parent-request sentinel is never reached). Requests are filtered by the
"has streaming pages" key flag and by a render flag. The buffer's element 0 holds the count, so
the producer needs one atomic per wave, not per node.
(`NaniteStreaming.ush:19-49`, `Shared/NaniteDefinitions.h:126-128`)

## 5. Rasterization

### 5.1 Bucket build (five passes)

Clusters are not drawn; **buckets** are. A bucket is a (material, pass, fallback) group with a
contiguous run of cluster/triangle-range records. Building it takes five dispatches:

1. **Count** — one thread per visible cluster. Resolve the material for each range, map it to a
   bucket id, and atomically add the number of batches (one batch per triangle batch if the
   material is vertex-programmable, else one) to the bucket's software or hardware counter.
   Atomics are reduced per unique bucket within a wave first, because per-lane atomics dominate
   otherwise. (`NaniteRasterBinning.usf:290-331`)
2. **Reserve** — one thread per bucket group. Prefix-allocate each group's cluster range, write the
   group offset, and zero its indirect args. (`NaniteRasterBinning.usf:125-151`)
3. **Scatter** — one thread per visible cluster again. Slots within a group are split: software fills
   `[0, swCount)` from the top down and hardware fills `[swCount, swCount+hwCount)` from the bottom
   up, then each batch writes `(visibleIndex, bucket<<16 | start<<8 | count)`. Overflow past the
   global indirection cap is trimmed and dropped, not written.
   (`NaniteRasterBinning.usf:332-382,460-482`)
4. **Depth block prefix** — one wave per 256-bucket block computes an exclusive prefix sum of
   per-bucket counts across the block, turning bucket ids into absolute ranges.
   (`NaniteRasterBinning.usf:220-242`)
5. **Finalize** — clamp each group's software/hardware counts to the indirection cap, write the
   software count into arg 0, and encode hardware args in the format the platform needs: wrapped
   XYZ group counts for mesh shaders (to dodge the 64K-per-dimension limit), a two-word
   `(count, first)` for the NV mesh-shader extension, or `(vertexCount, instanceCount)` for the
   vertex-shader path. (`NaniteRasterBinning.usf:160-214`)

Material-range merging happens during count/scatter: adjacent ranges that resolve to the same
bucket are merged, but never when the material uses displacement (tessellation requires uniform UV
densities). The fast path handles the three inline ranges with an explicit merge tree; the slow
path walks the material table and coalesces contiguous runs.
(`NaniteRasterBinning.usf:645-790`, `NaniteAttributeDecode.ush:206-222`)

The software/hardware split is decided per cluster-range during culling and then constrained per
bucket by material rules: forced to hardware for materials that need finite differences, for
translucency (unless the extinction splat path), when the guaranteed wave size is below 32 and the
material is pixel-programmable, and for any cluster needing clipping; forced to software for
displacement, voxels, curves, and the force-software flag.
(`NaniteRasterBinning.usf:394-447`)

### 5.2 Software raster

**Work shape.** One work group per cluster, 64 lanes, 256-entry group-shared vertex cache.
Lanes 0..N-1 transform vertex N to sub-pixel coordinates; a barrier; then lanes iterate triangles
in strides of 64, set up, and rasterize. The vertex cache exists because a 128-triangle cluster
touches far fewer than 128×3 vertices and a cluster is small enough to fit in LDS.
(`NaniteRasterizer.usf:313-330,437-498,855-906`)

**Vertex path.** Decode → deform (skinning/spline/curve) → local-to-translated-world → optional
WPO → optional first-person lerp → clip → sub-pixel snap. Sub-pixel coordinates are
`floor((clip.xy/clip.w) * viewportScale + viewportBias)` with scale/bias already multiplied by 256
and biased by 0.5, so all downstream raster math is in fixed point.
(`NaniteRasterizer.usf:251-305,477-490`, `NaniteRasterizationCommon.ush:91-102`)

**Setup.** Edges are 4.8 fixed point; the bounding rect is derived from sub-pixel min/max with a
round-to-nearest-center rule (not floor/ceil), clipped to the scissor, and clamped to 64 pixels per
axis as a guard — the expected maximum for a software-rasterized cluster triangle is ~7×7 px, and
the source notes larger triangles still seem to work. Edge functions are 8.16 fixed point with a
top-left fill rule applied by nudging the three edge constants. Depth is a plane in barycentric
space. (`NaniteRasterizer.ush:47-162`)

**Raster loops.** Three variants: rect (walk the bounding box), scanline (solve per-row x spans from
the edge functions — used for wide triangles), and adaptive (scanline if any feature's triangle is
wider than 4 pixels or the material is pixel-programmable, else rect). The choice matters because
rect is branch-free for tiny triangles and scanline is much cheaper for wide ones.
(`NaniteRasterizer.ush:164-332`)

**Write.** Per pixel: interpolate device Z, pack the pixel value, optional early-Z reject against
the existing buffer, optional per-fragment material evaluation (masked alpha, pixel depth offset),
then one 64-bit atomic max. The atomic-max on the packed value is the depth test: the value is laid
out so the depth occupies the high word, so a single max resolves depth and payload together.
(`NaniteRasterizationCommon.ush:344-402`, `NaniteWritePixel.ush:20-35,79-95`)

### 5.3 Hardware raster

Three shapes, chosen by render flags: mesh shader, primitive shader, or vertex shader with
instancing. All three share the same per-cluster vertex function (decode → deform → WPO → clip)
and the same per-primitive attribute export.

- Mesh shader: one work group per cluster; exports up to 256 vertices, 128 triangles, and one
  packed attribute word per triangle; the group may also emit vertex→triangle masks so the pixel
  shader can recover barycentrics without hardware derivatives.
- Vertex shader fallback: `vertexCount = 128*3`, `instanceCount = clusterCount`, triangle index
  derived from `SV_VertexID/3`, packed attributes carried per vertex.
- Barycentrics are obtained from hardware intrinsics when available, from `SV_Barycentrics`, or by
  explicit export, in that order of preference. (`NaniteRasterizer.usf:2498-2513,2828-2841,3071-3212,3218-3279`)

The per-primitive attribute payload is one `uint4` holding the vis-pixel value, view id, a
V/W-swap flag for reversed winding, and the target rect (or page rect, packed to 13/13/3/3 bits in
the paged variant), plus an optional second `uint4` with the material constant-buffer index under
descriptor indexing. Packing the rect into the same word is what keeps the vertex-shader fallback
to a single interpolator. (`NaniteRasterizer.usf:2582-2610`)

**Group order is reversed for hardware.** Within a group the software entries are stored in reverse
export order and consumed forward; the hardware entries are stored forward but their visible-cluster
indices descend (the visible buffer is filled from the top for hardware), so the hardware fetch
inverts its bucket index to recover emission order. The source notes the software reversal improves
early-z rejection for masked and voxel clusters.
(`NaniteRasterizer.usf:161-187`, `NaniteRasterBinning.usf:371-379`, `NaniteClusterCulling.usf:620-633`)

### 5.4 Paged (shadow) variant

The variant renders into a page pool instead of the frame buffer. Differences that matter:

- The rect is a page rect (start/end page), so one cluster may be emitted once per page window;
  large rects are walked in windows (one page for software, 8×8 pages for hardware) and clipped to
  valid, non-cached pages. (`NaniteClusterCulling.usf:826-885`)
- Rasterizer setup converts virtual pages to physical page addresses, adjusting viewport bias and
  scissor; multi-page clusters rasterize in one local page-space rect and translate per pixel via a
  group-shared page-table cache. (`NaniteRasterizer.usf:262-296`, `NaniteRasterizationCommon.ush:775-820`)
- Only depth is written, into a page array; the "pixel" carries a physical position instead of a
  screen position. (`NaniteWritePixel.ush:55-58,86-88`)
- Culling consults per-page flags and marks pages dirty instead of writing color, and static
  geometry may render into a static array layer. (`NaniteCullingCommon.ush:631-642,366-374`)

### 5.5 Voxel and curve micro-pipelines

Voxels replace triangle raster with a per-brick DDA ray march inside the cluster: compute a local
ray from the sub-pixel position, transform into voxel space, walk bricks with a 64-bit occupancy
mask, and write depth on first hit. Brick payloads carry per-brick start, extent, and a bone index,
so skinning is per brick. (`NaniteRasterizer.usf:1305-1400,1523-1690`, `NaniteSVO.ush:54-100`)

Curves bin segments into screen tiles with a separate count/scan/merge pipeline, then rasterize
segments (2 vertices + radii) per tile with a sorted insertion; a segment whose endpoints project
to the same point is skipped explicitly to avoid a divide-by-zero producing NaN spans.
(`NaniteCurve.usf:10-11,279-280`, `NaniteCurveCommon.ush:81-100`, `NaniteRasterizer.usf:2440-2448`)

Tessellation dices small patches immediately inside the cluster group and pushes larger patches to
a split queue that is re-rasterized in a later pass; patch split levels are bounded to 6 and the
split factors derive from projected edge length divided by a fixed table size.
(`NaniteRasterizer.usf:561-669`, `NaniteTessellation.ush:62-120`, `NaniteSplit.usf:304-348`)

## 6. Visibility buffer, shading mask, material resolve

### 6.1 Pixel layout

One 64-bit word per pixel:

```
bits  0..7   triangle index inside the cluster (8 bits)
bits  8..31  visible-cluster index + 1 (24 bits, 0 means "empty")
bits 32..63  device Z as uint (inverted Z)
```

The `+1` makes the clear value (zero) decode to a sentinel cluster index, so a cleared buffer needs
no separate valid bit. Because depth is the high word, a single 64-bit atomic max performs
depth-test-and-store. (`NaniteDataDecode.ush:1009-1031`, `NaniteWritePixel.ush:20-35`)

Depth-only passes use a 32-bit depth target with the same atomic-max. Paged targets use a depth
page array. A debug 64-bit buffer and a 32-bit overdraw counter are optional.
(`NaniteWritePixel.ush:27-34,67-77`)

Limits encoded: 24-bit cluster index caps a frame at 16.7M drawn clusters; 8-bit triangle index is
exactly the cluster triangle cap.

### 6.2 Shading mask

A second 32-bit per-pixel target carries everything the deferred shading pass needs that is not in
the visibility buffer: `1` nanite bit, 3 lighting-channel bits, 16 shade-bucket bits, decal-receiver,
has-ray-tracing-representation, cast-shadow, and 4 VRS-rate bits.
(`NaniteDataDecode.ush:942-995`)

This exists so the shading pass never has to re-derive material identity per pixel. It also makes
the bucket id readable for debug views and VSM feedback. The mask is written unconditionally for
every pixel (including non-Nanite zero) to avoid a separate clear.

### 6.3 Shade buckets

Shading is reorganized from "pixels" to "buckets of pixels sharing a material and a shading path".

- Work unit: one group covers an 8×8 tile of 2×2 quads (16×16 pixels), one lane per quad, tile
  index Z-ordered. One *material thread group* (32 or 64 pixels) is therefore 8 or 16 quads, i.e. an
  8×8 pixel tile at 64-wide groups; that tile is the unit a shading dispatch consumes.
  (`NaniteShadeBinning.usf:33-42,941-954`, `NaniteShadeCommon.ush:12-18`)
- Per quad: read 4 shading masks, drop non-Nanite and out-of-rect pixels, then vote on buckets.
  Bucket ids are made distinct by adding a per-pixel invalid offset, so invalid pixels never
  compare equal to each other. (`NaniteShadeBinning.usf:715-843`)
- Buckets are split into "derivative-capable" (quad path) and "no-derivative" (pixel path) because
  materials that avoid derivatives can be shaded one pixel per lane. The material flag decides.
  (`NaniteShadeBinning.usf:826-839`)
- Two allocation classes per bucket: **full tiles** (every quad of one material thread group belongs
  to the bucket, so the shading pass can omit the element list entirely) and **loose** elements (a
  pixel or quad list). This is the main bandwidth trick: opaque scenes are mostly full tiles.
  (`NaniteShadeBinning.usf:451-473,614-664`)
- Passes mirror bucket build: count (vote + atomic add) → reserve (prefix allocate ranges and
  dispatch args) → scatter (write packed pixel/quad descriptors) → group count → group reserve →
  optional validate → optional CMask clear. (`NaniteShadeBinning.usf:956-1180`)

Packed pixel descriptor: VRS shift in the top two bits, write mask below it, and the coarse pixel
top-left packed into 13–14 bits per axis. Packed quad descriptor: two words, coordinate + write
mask, so the shading pass knows which of 4 pixels to write. (`NaniteShadeBinning.usf:184-210`)

The write mask is how variable-rate shading is reconciled with a per-pixel visibility buffer: one
shaded result is written to several pixels, and pixels that are skipped inherit the writer's mask.
(`NaniteShadeBinning.usf:220-239`)

### 6.4 Material resolve

Two independent lookups must agree:

1. **Bucket id from cluster.** Cluster → relative material index (inline ranges or page table) →
   per-primitive material slot (offset = primitive's material base + mesh-pass-strided slot +
   material index) → bucket id (with a fallback bucket substituted for distance-based fallback
   raster, and a fixed-function remap for two-sided/spline/skinned/cast-shadow/voxel/curve).
   (`NaniteAttributeDecode.ush:224-266,347-364,412-443,466-492`)
2. **Material constants from bucket.** Bucket meta holds vertex/pixel/compute constant-buffer
   indices (plus compact variants), material flags, and displacement parameters. With descriptor
   indexing the raster chooses the right constants per cluster; without it, buckets become the
   batching key. (`Shared/NaniteDefinitions.h:653-666`)

At shading time the pixel gives cluster index + triangle index; the shader loads the cluster,
decodes the triangle, fetches and deforms vertices, interpolates attributes, builds the tangent
frame, and produces material pixel parameters. Derivatives come from analytic barycentric
derivatives (or from the per-quad write mask for VRS). Masked and pixel-depth-offset materials run
their material graph inside the rasterizer, before the atomic write, so occluded pixels are never
shaded. (`NaniteVertexFactory.ush:840-1123,1210-1254`, `NaniteRasterizationCommon.ush:375-398`)

UV derivatives are forced to a uniform density derived from the material's UV density table rather
than from screen-space derivatives of the interpolated UV, which removes seams between clusters.
(`NaniteRasterizationCommon.ush:626-637`)

## 7. Depth export

The visibility buffer is not the depth buffer. A separate pass resolves it:

- 8×8 pixel tiles, 64 threads per tile matching one 64-wide wave, thread index swizzled to a
  tile-local order. The tile min/max reduction is a single wave operation on that platform; our
  implementation must define the reduction over the whole tile explicitly, because on a 32-wide wave
  the same code would reduce half a tile at a time. (`NaniteDepthExport.usf:70-74,206-218`)
- Read the vis pixel; if the cluster index is valid and the depth is in front of the scene depth,
  the pixel wins: write depth, stencil (decal-receiver value or custom stencil), and shade-mask.
  (`NaniteDepthExport.usf:111-199`)
- Re-encode the tile's min/max depth in the platform's compressed depth encoding only if any Nanite
  pixel survived, otherwise leave the existing encoding untouched. That preserves the compressor's
  plane equations for tiles Nanite never touched, which is both faster and avoids re-expanding
  tiles that hardware compressed well. The tile min/max comes from a wave-wide reduction and the
  tile write is one lane. (`NaniteDepthExport.usf:202-219`)
- Optional velocity export uses the same path but must not be authoritative for WPO clusters
  (their velocity is computed in the material pass); a static-vs-dynamic decision is recorded in
  the cluster flags. (`NaniteDepthExport.usf:168-187`)

The same "read vis buffer, discard when not the winner" pattern implements shadow-map emit,
custom depth/stencil, hit-proxy id, and editor overlay — each is a full-screen pass over the
visibility buffer, not part of the raster. (`NaniteExportGBuffer.usf:46-157,229-260`,
`NaniteEmitShadow.usf:15-48`)

## 8. Streaming and residency

### 8.1 Page sizes and addressing

Two page tiers share one pool buffer. Pages below `maxStreamingPages` are 128 KiB with an 8-bit
cluster field; pages at or above it are 32 KiB with a 6-bit cluster field. The packed reference is
piecewise: streamed range is `page*256 + cluster`, and the resident range continues from
`maxStreamingPages*256` at 64-cluster strides, so a single `>>`/`&` pair decodes either tier.
Pool byte offset is a matching branchless expression, so no shader stores a byte offset per cluster.
(`NaniteDataDecode.ush:643-647,351-374`)

The root tier is permanently resident and holds the coarse levels, so a cut always exists even with
nothing streamed; streaming leaves are what make the cut temporarily coarser than the ideal.

### 8.2 Requests

The GPU writes requests into a structured buffer whose element 0 is the count, then a CPU readback
drains it. The readback manager:

- Sizes the buffer from a smoothed request count (start at a 64K-element floor, 1M ceiling), keeps
  25% headroom, grows only after two consecutive over-budget frames, and shrinks 2% per frame only
  after 30 consecutive under-budget frames. (`NaniteReadbackManager.cpp:193-223`)
- Uses a ring of readback buffers, never blocks the render thread: it picks the *latest ready*
  buffer, and skips queueing when the ring is full rather than enqueueing onto a buffer with a
  pending copy. (`NaniteReadbackManager.cpp:94-130,140-181`)
- Clears the count after enqueueing the copy, on all GPUs. (`NaniteReadbackManager.cpp:50-68`)

### 8.3 Upload and transcode

CPU side, pages are copied into a locked upload buffer (one lock per frame, one contiguous region
per page), and a per-cluster "install info" record is built: destination page/cluster, source page
offset, and a slice into a flattened dependency list. (`NaniteStreamingPageUploader.cpp:137-193`)

Because a cluster's vertices may reference vertices in its parent page, installs must be ordered.
The uploader does a naive multi-pass topological sort over the batch: each pass installs every page
whose dependencies are already installed, and the pass count is small in practice. That yields a
list of passes, each with a cluster range. (`NaniteStreamingPageUploader.cpp:237-296`)

GPU side, transcode runs twice:

1. **Independent** for all clusters: decode the disk page (page header, per-cluster disk header,
   strip-index bitmasks, zig-zag byte-plane deltas for position/normal/tangent/color/UV), re-encode
   into the GPU page layout, and build the reference table. (`NaniteTranscode.usf:421-462,479-592`)
2. **Parent-dependent**, once per dependency level: for each vertex that references a parent page,
   read the already-transcoded parent value, re-base it against this cluster's origin, and write it.
   (`NaniteTranscode.usf:595-691`)

Index compression is the interesting part: the disk format stores strips as three bitmasks per
32 triangles (start / left / new-vertex) rather than explicit indices; the transcoder reconstructs
each triangle's three indices from the masks and the per-dword prefix counts, then optionally
searches backwards for the third vertex of a continuing strip. This is what keeps index data near
1 byte/triangle. (`NaniteTranscode.usf:199-297`)

Vertex attributes are stored as byte-planes of zig-zag deltas with wave-wide inclusive prefix sums,
so a wave decodes 32 vertices with one prefix-sum chain per component. The transcoder preserves
that layout and only re-bases values. (`NaniteTranscode.usf:159-188,522-590`)

The transcode shader is permuted on wave size 4/8/16/32/64/128, chosen at runtime (Intel prefers
16, otherwise the device maximum), and is dispatched async-compute when available and not MGPU.
(`NaniteStreamingPageUploader.cpp:111-130,304-368`)

### 8.4 Small buffer patches

Runtime bookkeeping (page table entries, cluster flags, per-page counters) is applied as an ordered
list of dword updates rather than a shader per case. Each update is `(offset | op, value)` with op
in the low two bits (OR / AND / WRITE). The CPU deduplicates by address with a hash table keeping
the last update, and asserts that the new write mask covers the old one; then one compute pass
applies the list. (`NaniteScatterUpdates.usf:14-39`, `NaniteOrderedScatterUpdater.cpp:69-113`,
`NaniteOrderedScatterUpdater.h:47-85`)

## 9. Pass order

The kernels imply the following order. Everything is per view-set; "main" and "post" are separate
cull+raster rounds sharing one draw list. Steps marked *(inferred)* are sequenced by the shader
interfaces; the C++ orchestrator that encodes them is outside the two directories read here, so the
exact interleaving should be confirmed before we freeze our graph.

| # | Stage | Work shape | Consumes | Produces |
|---:|---|---|---|---|
| 1 | Clear request count | 1 thread | — | request count = 0 (`NaniteStreaming.usf:11-15`) |
| 2 | Init args | 64 threads | — | node-cull arg records, cluster-cull args, bucket-build args, queue counters, rasterizer args (`NaniteClusterCulling.usf:940-1022`) |
| 3 | Instance chunk pre-cull *(inferred, optional)* | 64 lanes/chunk | world-cell instance chunks | instance work groups + indirect args (`NaniteInstanceHierarchyCulling.usf:52-80`) |
| 4 | Instance cull (main) | 1 lane/instance, 64/group, or indirect chunk count | instances, views, prev-frame Hi-Z | frontier nodes (main), occluded instances, node-cull args (`NaniteInstanceCulling.usf:179-474`) |
| 5 | Init node-cull args | 34 threads | node counters | per-level arg records (`NaniteClusterCulling.usf:1028-1040`) |
| 6 | Node cull (main) | indirect, one dispatch per level, ≤3 levels each | frontier nodes, hierarchy | next-level frontier nodes, candidate clusters, cluster-cull args (`NaniteHierarchyTraversal.ush:67-217`) |
| 7 | Cluster cull (main) | indirect, 64 lanes/group | candidate clusters | visible clusters (append), occluded clusters → post stream, bucket-build args (`NaniteHierarchyTraversal.ush:219-232`) |
| 8 | Bucket build (main) | 5 dispatches | visible clusters, material tables | bucket ranges, group meta, indirect args (`NaniteRasterBinning.usf:125-242,509-793`) |
| 9 | Raster (main, software) | indirect dispatch, 1 group/cluster | bucket records | visibility buffer, overdraw (`NaniteRasterizer.usf:2477-2496`) |
| 10 | Raster (main, hardware) | indirect mesh-task / indirect instanced draw | bucket records | visibility buffer (`NaniteRasterizer.usf:3081-3212,3218-3279`) |
| 11 | Depth + mask + velocity export (main) | 8×8 tiles | visibility buffer, scene depth | depth, stencil, tile encoding, shading mask (`NaniteDepthExport.usf:70-224`) |
| 12 | Instance cull (post) | occluded instance list | current-frame Hi-Z | frontier nodes (post), post node-cull args (`NaniteInstanceCulling.usf:244-262`) |
| 13 | Node cull + cluster cull (post) | as 6–7, pass index 1 | post streams, current-frame Hi-Z | visible clusters appended at main counts (`NaniteClusterCulling.usf:808-824`) |
| 14 | Bucket build (post) | as 8, separate args | post visible clusters | post bucket ranges (`NaniteClusterCulling.usf:928,1011-1015`) |
| 15 | Raster (post) + depth export (post) | as 9–11 | post buckets | visibility buffer tail, depth (`NaniteRasterBinning.usf:609-616`) |
| 16 | Shade-bucket build | 8×8 tiles, 1 lane/quad | shading mask, bucket meta | bucket counts, ranges, dispatch args (`NaniteShadeBinning.usf:941-1180`) |
| 17 | Shade (buckets) | indirect, one dispatch per bucket or group | bucket pixel/quad lists, visibility buffer | GBuffer / material outputs (`NaniteVertexFactory.ush:1263-1284`) |
| 18 | Debug/picking/stats | optional | visibility buffer | overlay, feedback, counters |

Ordering constraints that must be preserved in our graph:

- 2 before 4 (arg records must exist), 4 before 6 (frontier must exist), 6 before 7 (clusters
  before cluster cull), 7 before 8 (counts before buckets), 8 before 9/10.
- 11 before 12 (the post pass tests depth written by the main pass).
- 13 before 14 before 15.
- 16 after **both** depth exports: bucket ids come from the shading mask, which is written by
  export. Building shade buckets after the main export only would shade stale mask values.
- 17 after 16, and after all raster writes to the visibility buffer.

## 10. Strata runtime plan for RHI v2

Target: our Vulkan renderer on the reference machine (Intel UHD, i3-N305, 2 frames in flight,
single graphics queue with optional async compute). Current RHI already provides storage buffers,
`Indirect` buffers, `dispatch_indirect`, `draw_indirect`/`draw_indirect_count`, buffer barriers, and
timestamp queries (`engine/rhi/include/whale/rhi/Resources.h:22-32,129-146,451-466`). The gaps this
lane needs are listed in 10.1 and are graph-level, not device-level, except for mesh shaders and
64-bit atomics.

### 10.1 Prerequisites

| Need | Why | Today | Plan |
|---|---|---|---|
| Graph-owned buffers with versioned read/write | every pass reads/writes 8–12 buffers; manual barriers are error-prone | buffers are external, callbacks issue `buffer_barrier` by hand (`include/whale/renderer/FrameGraph.h:80-89`) | add `BufferHandle`, `create_buffer`, `add_compute_pass` buffer lists; emit `Compute→Compute`/`Compute→Indirect`/`Indirect→Compute` barriers |
| Indirect dispatch from a compute-written buffer | node/cluster cull and bucket build are all count-driven | `dispatch_indirect(Buffer, offset)` exists | add a graph typed dependency so a pass is ordered after the arg producer (`add_pass_dependency` already exists) |
| Indirect raster with per-bucket args | one draw per material bucket | `draw_indirect(offset, count, stride)` exists | use `count` = bucket count, `stride` = 32 B; one call for all buckets |
| Mesh shader (optional) | 1 work group per cluster of 128 tris | not exposed | `VK_EXT_mesh_shader` behind capability; default to the instanced-vertex path |
| 64-bit image/buffer atomics (optional) | single-atomic visibility buffer | not queried | add `shaderInt64Atomics` to `DeviceCapabilities`, pick vis-buffer format at device init |
| Descriptor indexing (optional) | per-cluster material constants without rebinding | not exposed | bucket-per-bind fallback is sufficient for v1; bindless is an optimization |
| Async compute (optional) | transcode off the graphics queue | not exposed | transcode only; gate behind a measured win (matches `renderer2-spec.md` §2.1) |

### 10.2 Buffer set

Sizes for a reference scene of 1M triangles / 8,192 clusters / ~2,730 nodes, with an estimated
2 KiB of vertex payload per cluster (~16 MiB, i.e. ~128 streamed pages).
Counts are *capacity* values scaled by scene, not per-frame allocations.

| Buffer | Element | Capacity | Bytes @ ref | Use |
|---|---|---|---:|---|
| `node` | 240 B node slice (4 children) | 2,730 | 640 KiB | read-only in cull; rebuilt on cook |
| `cluster_rec` | 128 B SoA record | 8,192 | 1.0 MiB | read in cull/raster/shade |
| `page_pool` | 128 KiB streamed / 32 KiB resident | 128 + 4 | 16.1 MiB | read in every stage; UAV during transcode |
| `frontier` | 8 B (12 B post, 16 B with assembly) | 16,384 | 128–256 KiB | cull→cull |
| `candidate` | 8 B | 32,768 | 256 KiB | cull→cull |
| `range_hdr` | 12 B per 32 candidates | 1,024 | 12 KiB | candidate range compression |
| `counters` | 16 B quad (2 passes × 2 classes) + totals | 1 | 64 B | work allocation |
| `draw_list` | 12 B visible cluster | 32,768 | 384 KiB | cull→bucket→raster |
| `bucket_rec` | 8 B: visible index + one packed word holding bucket id, triangle-range start and count | 32,768 | 256 KiB | bucket→raster |
| `bucket_meta` | 32 B | 256 | 8 KiB | flags + constant-buffer indices |
| `group_meta` | 16 B: software count, hardware count, cluster offset, flags+depth-block | 64 | 1 KiB | bucket→raster |
| `args` | 8 u32 per group (indirect) | 64 groups + 8 globals | 2 KiB | indirect dispatch/draw |
| `vis` | 8 B per pixel | 1920×1080 | 8.3 MiB | raster→resolve/shade |
| `shade_mask` | 4 B per pixel | 1920×1080 | 8.3 MiB | export→shade-bin |
| `shade_data` | 4 B per entry + 8 B per quad | 2M px | ≤1 MiB | bin→shade |
| `shade_meta` | 32 B per bucket | 1,024 | 32 KiB | flags, ranges, group links |
| `depth_buckets` | 4 B | 256 per block | 1 KiB/block | front-to-back ordering |
| `requests` | 12 B + count word | 64K (grows to 1M) | 768 KiB | cull→readback |
| `stats` | 64 B | 1 | 64 B | debug/CI gates |

Total capacity ≈ 35 MiB at 1080p for a 1M-triangle scene, dominated by the page pool and the two
per-pixel targets. At 720p the per-pixel targets shrink by half and the total is ≈ 27 MiB. Treat
these as ceilings: resident pages at any moment are typically a fraction of the pool.

### 10.3 Passes

| Pass | Type | Dispatch / draw | Notes |
|---|---|---|---|
| `s.init_args` | compute 64 | 1 group | zero counters, write arg records |
| `s.instance_cull` | compute 64 | ceil(instances/64) or indirect | 1 lane/instance, loop views |
| `s.node_cull.main` | compute 64 | indirect, ≤N levels (N = tree depth / 3) | one dispatch per level, chained args |
| `s.cluster_cull.main` | compute 64 | indirect | 1 group of 64 lanes per 64 candidates |
| `s.bucket_count/reserve/scatter/prefix/finalize` | compute | 5 dispatches | 1/64/1/1/1 group shapes |
| `s.raster.sw` | compute 64 | indirect | 1 group per software cluster |
| `s.raster.hw` | mesh or instanced draw | indirect | count = hardware clusters |
| `s.export` | raster fullscreen | 1 instanced triangle | 8×8 tile math inside |
| `s.node_cull.post`, `s.cluster_cull.post` | as main | indirect | pass index 1 |
| `s.bucket_*` (post) | as main | 5 dispatches | second arg set |
| `s.raster` (post) + `s.export` (post) | as main | indirect | appends into the same list |
| `s.shade_bin` | compute 64, 8×8 quad tile (16×16 px) | ceil(w/16)·ceil(h/16) groups | count, scatter, then reserve per bucket |
| `s.shade` | indirect compute or fullscreen raster | per bucket / per group | material factory evals |
| `s.transcode` | compute, wave-permuted | indirect | one pass + one per dependency level |

### 10.4 Indirect encoding

One 32-byte record per group (8 u32) keeps dispatch, draw, and mesh-task in the same buffer so a
single builder kernel writes all three shapes:

```
[0..2] software dispatch groups (x,y,z)
[3]    padding / software reserved
[4]    hardware vertex-or-group count (or wrapped X for mesh tasks)
[5]    hardware instance count (or wrapped Y)
[6]    start vertex (or wrapped Z)
[7]    start instance / padding
```

Rules we must enforce:

- A record must be 32 B aligned and 32 B sized if we ever use `draw_indirect` with
  `count > 1` on Vulkan, because the spec requires the stride to be a multiple of 4 and requires
  `VkPhysicalDeviceLimits::minStorageBufferOffsetAlignment` alignment for the *start*; the safer
  rule is 32 B stride everywhere so dispatch and draw can share the record.
- Hardware counts are clamped to the bucket's reserved range at finalize time, not at draw time, so
  a bad count cannot read past the record array. `(NaniteRasterBinning.usf:173-177)`
- Wrap 1D group counts into 2D/3D when they can exceed 65,535 per axis. Our max clusters per frame
  should stay under 500K, which needs wrapping at 1080p only if clusters get sub-pixel.
- Software dispatch count is a *group* count where one group is one cluster (64 lanes), never a
  thread count. Our argument writer must not pre-divide.
- Everything the draw reads must be in the same buffer with `VK_ACCESS_INDIRECT_COMMAND_READ_BIT`
  and a `Compute→Indirect` barrier emitted by the graph, not by the caller.

### 10.5 CPU fallbacks

Two fallback tiers, both required by the reference machine's variance:

1. **GPU-driven, no mesh shader** (expected default on UHD): instanced vertex path
   `(vertexCount = 128*3, instanceCount = clusters)`. Costs 3× the vertex invocations of a mesh
   shader and re-transforms shared vertices, so keep the cluster triangle cap lower (64) if
   profiling shows vertex pressure.
2. **CPU-driven** (no compute, no indirect, or a device that fails validation): CPU walks the same
   tree with a budgeted cut (screen-space error from the view projection), emits per-cluster
   indirect-free indexed draws with a persistent per-cluster index buffer, and draws to the GBuffer
   directly. The cut is the same math, evaluated per node against the same monotonic error field,
   so both paths agree on the LOD boundary within one cluster.

CPU culling must be written against the *same* node/cluster records the GPU reads (uploaded as-is)
so the two paths cannot drift; a unit test compares CPU and GPU cuts on the same scene.

### 10.6 Fallback matrix

| Missing capability | Degradation | Visual cost | Gate |
|---|---|---|---|
| 64-bit atomics | two-phase resolve: 32-bit depth-only atomic max, then a second raster pass with equality test writes payload | 2× raster cost; equal-depth ties are first-writer-wins | capability bit |
| mesh shaders | instanced vertex path | more vertex work, no per-cluster LDS reuse | `VK_EXT_mesh_shader` |
| descriptor indexing | one bind per bucket (still one draw for all buckets) | more CPU binds, no functional change | bindless flag |
| indirect dispatch | direct dispatch at capacity with early-out on `gid >= count` | wasted idle lanes, no correctness change | `indirect_dispatch` |
| indirect draw | direct draw with `instanceCount = capacity` and early-out in the vertex shader | wasted vertex invocations | `indirect_draw` |
| draw-indirect-count | single indirect draw with a fixed maximum, empty work early-outs | more empty work | `indirect_draw_count` |
| compute at all | CPU cut + indexed draws | no vis buffer, direct GBuffer | `compute` |
| async compute | transcode on the graphics queue | streaming hitch under load | measured |
| VRAM pressure | raise error tolerance (coarser cut), drop streamed tier | coarse silhouettes | pool budget |

### 10.7 Budgets (provisional, reference machine, 1080p, 1M tris)

| Stage | Target p95 | Notes |
|---|---:|---|
| init args + instance cull (20k instances) | 0.25 ms | scale with instances, not triangles |
| node + cluster cull (both passes) | 0.90 ms | the dominant ALU stage; 2 passes ≈ 2× |
| bucket build (both passes) | 0.35 ms | 5 dispatches each |
| software raster | 2.60 ms | assumes ≤25% pixel coverage by software clusters |
| hardware raster | 1.20 ms | 3× vertex cost on the instanced path |
| depth/mask export (both) | 0.35 ms | one wave per 8×8 tile |
| shade-bucket build | 0.35 ms | 2M pixels / 16 |
| shading | 3.50 ms | 15% overdraw, toon materials |
| transcode + readback (amortized) | 0.50 ms | spiky; gate on page arrival |
| **total** | **10.0 ms** | leaves ~6 ms for lighting/post in a 16.6 ms frame |

These are engineering targets to validate, not measurements. Any stage that exceeds 1.5× its
target must either shrink the per-frame capacity or move to the fallback path before we take the
feature out of experimental.

### 10.8 Tests

Deterministic, headless, no golden images outside the existing CTest harness.

**Unit (CPU, no device)**

| Test | Assertion |
|---|---|
| bit-pack round-trip | exhaustive over all widths used (5/8/12/13/16/23/24), pack→unpack identity |
| page/cluster ref | pool offset and packed ref decode agree for tier-0 and tier-1 pages, including the tier boundary |
| Hi-Z mip pick | mip chosen is the coarsest that still covers the rect; property test over random rects and sizes |
| cut monotonicity | random trees satisfying (child error ≤ parent error, child bounds ⊆ parent bounds) produce a cut whose max projected error ≤ tolerance |
| cut non-monotonic detection | a tree violating monotonicity is flagged by the cook validator, not silently rendered |
| bucket merge | contiguous ranges with equal bucket merge; displacement ranges never merge |
| range-header resolve | `resolve(i)` equals the expanded run for random run lengths and unaligned starts |
| wave allocator | simulated overflow truncates exactly and never aliases class 0 into class 1 |
| transcode index expansion | strip-mask decode matches a brute-force strip builder on all 1k small index streams |
| delta-stream codec | encode/decode round-trip for position/normal/tangent/color/UV planes |
| shade-bin packing | packed pixel/quad descriptor round-trips coordinates, VRS shift, and write mask |

**GPU vs CPU oracle**

| Test | Assertion |
|---|---|
| cut agreement | GPU cut and CPU cut select the same cluster set (or differ by ≤1 level) on a synthetic 5-level tree |
| bucket counts | GPU bucket counts equal a CPU histogram of the draw list |
| vis buffer vs reference raster | 1k-triangle scene rasterized on GPU equals a 1-spp CPU rasterizer bit-for-bit at 256×256 |
| export depth | exported depth equals the vis-buffer depth for every winning pixel; losing pixels keep scene depth |
| two-pass repair | with a synthetic previous-frame Hi-Z that occludes everything, the post pass draws exactly the newly visible set |

**Stress and capability**

| Test | Assertion |
|---|---|
| empty scene | zero clusters: no dispatches, all caps stay at their init values, frame presents |
| one cluster | 1-cluster scene renders; software and hardware paths both covered |
| overflow | capacity + 1 clusters: draws truncate, overflow counter increments, no validation error |
| all occluded / all visible | both passes take their extreme paths without reading uninitialized memory |
| 1-pixel clusters | thousands of sub-pixel clusters: hardware path is chosen, no raster hang |
| capability matrix | run the suite with int64 atomics off, mesh shaders off, indirect off; skip cleanly when no compute device |
| determinism | two runs of the same scene hash the same vis buffer and depth export |
| validation | the whole suite runs with the validation layer enabled and zero errors |

**Perf gate** (M-harness, not unit): record per-stage timestamps for the reference scene at 720p and
1080p; fail if any stage regresses >10% against the checked-in baseline.

### 10.9 Risks and open questions

1. **Monotonicity is load-bearing.** Deferred LOD testing, the deferred-frontier design, and the
   two-pass post repair all assume child error ≤ parent error and child bounds ⊆ parent bounds. Our
   cook must validate this per node and reject/repair, not merely assume. This is the single
   highest-risk item for a from-scratch builder.
2. **64-bit atomics may be absent on the reference GPU.** The design must be written so the
   visibility buffer format is a compile-time choice at device init, not a runtime branch in the
   hot kernel.
3. **Mesh shaders are unlikely on UHD.** Plan for the instanced path as the shipping default and
   treat mesh shading as an optimization for discrete GPUs.
4. **Two cull passes double the ALU cost.** We should implement single-pass first (no occlusion
   repair), measure, then add the post pass only if the overdraw saved exceeds the cull cost. The
   shader set makes this a flag, not a rewrite.
5. **Bucket count granularity.** Buckets are per material *and* per pass. A scene with many
   material instances can produce hundreds of buckets, each with a small draw. If bucket overhead
   dominates, merge buckets that share a pipeline and differ only in constants.
6. **Shade-bucket "full tile" detection depends on 2×2 quad alignment.** Resolutions that are not
   multiples of 8 need the out-of-rect masking we already have; do not assume a tile is full.
7. **Transcode dependency levels are a naive topological sort.** Worst case is O(pages²) CPU work
   per batch. Bound the batch size (a few hundred pages) and assert the pass count stays under 8.
8. **Readback latency sets streaming response time.** Two frames of latency plus driver copy is
   typical; budget the cut to tolerate one coarse level of missing data (streaming leaves) rather
   than stalling.

### 10.10 Do not copy

For Room B, explicitly out of bounds: any source text, comments, identifier names, struct layouts
as written, disk/GPU byte layouts (page header, cluster record, strip bitmasks, delta planes), the
material-encoding union, the range-header format, the argument-record layout, shader permutations,
and tuning constants that are not independently justified by our own measurements. Use the
behaviour and the budgets; derive the encodings.

## Provenance

Two-room split: **used**. This document is the Room A output. It was written by reading the source
and recording behaviour, invariants, budgets, and citations; it contains no source text. Room B
(implementation) must work from this document plus public references, and must not open the
licensed source.

### Sources read

| Source | What was taken |
|---|---|
| `NaniteCulling.ush`, `NaniteCullingCommon.ush`, `NaniteCullingQueue.ush`, `NaniteHierarchyTraversal.ush`, `NaniteHierarchyTraversalCommon.ush` | pass model, candidate record packing, adaptive fan-out, wave allocators, cut math, box-cull staging |
| `NaniteHZBCull.ush` | rect/mip selection, 4×4 min-gather test, frustum/sphere projection |
| `NaniteInstanceCulling.usf`, `NaniteInstanceHierarchyCulling.usf` | instance cull ordering, visibility filters, chunk pre-cull, complex/simple split |
| `NaniteDataDecode.ush`, `NaniteAttributeDecode.ush`, `NanitePackedNaniteView.ush`, `NaniteWritePixel.ush` | formats, bit budgets, vis-pixel packing, material lookup, attribute decode |
| `NaniteClusterCulling.usf` | cluster acceptance, fallback buckets, depth buckets, streaming requests, two-pass emission, init/args |
| `NaniteRasterBinning.usf`, `NaniteRasterizer.ush`, `NaniteRasterizationCommon.ush`, `NaniteRasterizer.usf` | bucket build passes, SW raster shape and fixed-point math, HW raster shapes, paged variant |
| `NaniteShadeBinning.usf`, `NaniteShadeCommon.ush` | shade bucket passes, full-tile/loose split, VRS write masks, group allocation |
| `NaniteDepthExport.usf`, `NaniteExportGBuffer.usf`, `NaniteEmitShadow.usf` | depth/stencil/mask/velocity export, tile re-encode, shadow emit |
| `NaniteStreaming.ush`, `NaniteStreaming.usf`, `NaniteTranscode.usf`, `StreamingPageUploader.*`, `ReadbackManager.*`, `OrderedScatterUpdater.*`, `StreamingShared.h` | request format, readback ring and sizing, upload buffer, dependency ordering, transcode stages |
| `NaniteTessellation.ush`, `NaniteDice.ush`, `NaniteSplit.usf`, `NaniteCurve*.ush`, `NaniteCurve.usf`, `NaniteSVO.ush`, `Voxel/*` | patch/curve/voxel micro-pipelines (summarised, not planned) |
| `NaniteRayTracing.usf`, `NaniteClusterRayTracing.usf`, `NaniteRayTracingInstances.usf`, `NaniteRayTrace.ush`, `NaniteStreamOut.usf`, `NaniteClusterRayTracingStats.ush` | the second cut for ray tracing and its geometry build |
| `NaniteVisualize.usf`, `NaniteDebugViews.usf`, `NanitePrintStats.usf`, `NaniteDepthDecode.usf`, `NaniteFastClear.usf`, `NaniteEditorCommon.ush`, `NanitePrimitiveFilter.usf`, `NaniteAssemblyTransform.ush`, `NaniteSceneCommon.ush`, `NaniteVertexDeformation.ush`, `NaniteVertexFetch.ush`, `NaniteVertexFactory.ush`, `NaniteScatterUpdates.usf` | debug paths, filters, deformation, material resolve |
| `Shared/NaniteDefinitions.h` | limits, flag and bit-width values, indirect-arg conventions |
| Not read (referenced only): `HZB.ush`, `BitPacking.ush`, `SceneData.ush`, `WaveOpUtil.ush`, `VirtualShadowMaps/*`, `ComputeShaderUtils.ush` | assumed standard; our implementations are our own |

### Public references for Room B

These are the permissible backing for the algorithms above; cite them in the implementation
provenance log.

| Topic | Reference |
|---|---|
| Cluster hierarchy, virtualized geometry, software raster | Karis, Stubbe, "A Deep Dive into Nanite Virtualized Geometry", SIGGRAPH 2021 |
| GPU-driven culling and indirect draw | Haar, Aaltonen, "GPU-Driven Rendering Pipelines", SIGGRAPH 2015 |
| Hierarchical Z occlusion | Greene, Kass, Miller, "Hierarchical Z-Buffer Visibility", SIGGRAPH 1993 |
| Conservative sphere screen bounds | Mara, McGuire, "2D Polyhedral Bounds of a Clipped, Perspective-Projected 3D Sphere", JCGT 2013 |
| Parallel prefix/stream compaction | Sengupta et al., "Efficient Parallel Scan Algorithms for GPUs"; CUDA stream-compaction literature |
| Wave intrinsics and subgroup allocation | Vulkan subgroup specification; D3D12 wave intrinsics documentation |
| Watertight ray-triangle intersection | Woop, Benthin, Wald, "Watertight Ray/Triangle Intersection", JCGT 2013 |
| Virtual geometry streaming and page residency | Public Nanite talks (2021-2023); virtual texture page-table literature |
| Reverse-Z and depth encoding | Revers, "Depth Precision Visualized", NVIDIA developer blog |

No UE identifiers, formats, or layouts are to appear in Strata code. Working names follow
`clean-room-policy.md`.
