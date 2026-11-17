---
title: "Strata: virtual-geometry foundation (R11)"
---
# Strata: virtual-geometry foundation (R11)

Status: implemented, experimental. Owner: renderer lane. Last updated: 2026-11-03.
Scope: offline cluster/DAG cooking, `.kstrata` pages, per-view cut, GPU culling,
indirect indexed draws, optional cluster-page residency/streaming, the v2
quantized geometry tier with an instanced page draw, and the opt-in software
raster / visibility-buffer debug stage (`docs/strata-sw.md`).
The visibility result is not shaded into the GBuffer yet.

This document is the Room B implementation report for the clean-room split. It
follows `docs/design/strata-builder-notes.md` (builder Room A) and
`docs/design/strata-runtime-notes.md` (runtime Room A). Deviations are listed in
§9.

## 1. What ships

| Piece | File | Role |
|---|---|---|
| Builder | `engine/asset/include/whale/asset/Strata.h`, `engine/asset/src/Strata.cpp` | deterministic cluster partition, DAG, pages, CPU cut |
| Product | `engine/asset/include/whale/asset/StrataFormat.h`, `engine/asset/src/StrataFormat.cpp` | `.kstrata` encode/parse/validate |
| Cooker | `tools/cooker/src/Cooker.cpp` | emits a sibling `.kstrata` product above a triangle threshold |
| Runtime | `engine/renderer/strata/StrataCuller.{h,cpp}` | upload, GPU cut, indirect args, readback |
| Page residency | `engine/renderer/strata/StrataPageTable.{h,cpp}` | virtual/physical page table, byte budget, camera priority, LRU, fallback |
| Page uploader | `engine/renderer/strata/StrataPageStreamer.{h,cpp}` | page pool, geometry pool, page-table/fallback buffers, staging ring with fences |
| Geometry pages | `engine/asset/src/Strata.cpp`, `StrataFormat.cpp`, `shaders/glsl/strata_geometry.vert`, `strata_geometry_args.comp`, `strata_geometry_decode.comp` | v2 quantized vertex/index blobs, CPU decode, GPU decode parity, instanced page draw |
| Software raster | `engine/renderer/strata/StrataSwRaster.{h,cpp}`, `StrataSwPass.{h,cpp}` | CPU reference, two-buffer 32-bit visibility target, debug resolve; opt-in `--strata-sw` |
| Shader | `shaders/glsl/strata_cull.comp` | one invocation per cluster, frustum + LOD cut, paged draw records, fallback |
| Shaders | `shaders/glsl/strata_sw_{clear,raster,resolve}.comp`, `strata_sw_preview.{vert,frag}` | clear, per-triangle raster, debug resolve, fullscreen preview |
| Sample | `samples/pbr/main.cpp` | `--strata`, `--strata-synthetic`, `--strata-error-px`, `--strata-pages*`, `--strata-geometry-pages`, `--strata-geometry-budget`, `--strata-sw*` |
| Tests | `tests/unit/asset/test_strata.cpp`, `tests/unit/renderer/test_strata_gpu.cpp`, `tests/unit/renderer/test_strata_pages.cpp`, `tests/unit/renderer/test_strata_pages_gpu.cpp`, `tests/unit/renderer/test_strata_deferred.cpp`, `tests/unit/renderer/test_strata_sw.cpp` | determinism, DAG, round trip, cut, CPU/GPU parity, args, GBuffer attributes, residency/LRU/fallback, per-frame uniform rings, SW fill/tie/subpixel/visibility parity |
| Deferred parity | `tests/unit/renderer/test_deferred.cpp` | forward vs deferred, mesh vs Strata and Glint mesh vs Strata sample captures |

The plain `.kmesh` v2 product is unchanged. When `--strata` is absent the renderer still draws
one mesh submesh per draw and the deferred/GBuffer path is unchanged. With `--strata` the cluster
cut feeds `pbr.opaque` on the forward/toon path and `gbuffer` on the deferred path (§6.1).
`--strata-pages` additionally streams page payloads and draws from resident page records; it is
documented in [strata-pages](/whale-website/strata-pages/).

## 2. `.kstrata` product

`ProductKind::Strata = 7`, extension `.kstrata`, magic `WHALES`
(`0x534E4C45` little-endian bytes), major 1, minor 2, 128-byte header.
All integers are little-endian. Sections start on 16-byte boundaries. Minor 0
and 1 products are rejected because the page record and the header's last `u64`
changed; recook them with `kCookerVersion` 8. v2 adds the quantized geometry
directory and blob sections, and the blob optionally carries an additive
per-vertex joint/weight stream for skinned sources (no minor bump; a static
product is byte-identical). The format, quantization and decode contract are
in [strata-geometry-pages](/whale-website/strata-geometry-pages/).

### 2.1 Header (128 bytes)

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 4 | `magic` | `WHALES` |
| 4 | 2 | `major` | 1 |
| 6 | 2 | `minor` | 2 |
| 8 | 4 | `header_size` | 128 |
| 12 | 4 | `flags` | bit 0 = geometry section present |
| 16 | 4 | `max_triangles` | 1..128 |
| 20 | 4 | `max_vertices` | 3..64 |
| 24 | 4 | `clusters_per_page` | 1..64 |
| 28 | 4 | `cluster_count` | |
| 32 | 4 | `page_count` | |
| 36 | 4 | `child_count` | flattened child-list length |
| 40 | 4 | `root_count` | clusters with no parent |
| 44 | 12 | `bounds_min` | `f32[3]`, LOD0 mesh bounds |
| 56 | 12 | `bounds_max` | `f32[3]` |
| 68 | 4 | `triangle_count` | root-level triangle budget |
| 72 | 8 | `cluster_offset` | 16-byte aligned |
| 80 | 8 | `page_offset` | 16-byte aligned |
| 88 | 8 | `child_offset` | 16-byte aligned |
| 96 | 8 | `payload_hash_hi` | |
| 104 | 8 | `payload_hash_lo` | |
| 112 | 8 | `file_size` | total bytes |
| 120 | 8 | `geometry_offset` | geometry directory offset, zero without geometry |

The payload hash covers the whole file with the two hash fields treated as zero.
A single flipped byte fails validation.

### 2.2 Cluster (88 bytes)

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 4 | `first_index` | absolute index into the source `.kmesh` LOD buffer |
| 4 | 4 | `index_count` | multiple of 3, ≤ `max_triangles*3` |
| 8 | 4 | `level` | source LOD level |
| 12 | 4 | `page` | page index |
| 16 | 12 | `center` | `f32[3]` bounding sphere |
| 28 | 4 | `radius` | |
| 32 | 4 | `error` | world-space LOD error |
| 36 | 3 | `cone_axis` | `i8[3]` signed-normalized axis |
| 39 | 1 | `cone_cutoff` | `i8` cosine cutoff |
| 40 | 4 | `child_offset` | into the flattened child list |
| 44 | 4 | `child_count` | |
| 48 | 4 | `parent` | `0xFFFFFFFF` for a root |
| 52 | 12 | `bounds_min` | `f32[3]` |
| 64 | 12 | `bounds_max` | `f32[3]` |
| 76 | 4 | `vertex_count` | unique vertices in the draw range |
| 80 | 4 | `material_index` | source submesh material |
| 84 | 4 | `reserved` | zero |

A cluster at level `L` owns the contiguous child slice at level `L-1`. Parents
expand their bounds to contain every child and take `max(child error)`, so
`child.error <= parent.error` and `child.bounds ⊆ parent.bounds` hold for the
whole DAG. This monotonicity is what lets the CPU and GPU tests select a cut
without level-order traversal.

### 2.3 Page (128 bytes)

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 4 | `first_cluster` | |
| 4 | 4 | `cluster_count` | 1..64 |
| 8 | 4 | `level` | highest level in the page |
| 12 | 4 | `flags` | bit 0 = root page |
| 16 | 4 | `first_index` | union of the page's source index ranges |
| 20 | 4 | `index_count` | |
| 24 | 4 | `material_first` | lowest material index |
| 28 | 4 | `material_count` | contiguous material range length |
| 32 | 12 | `bounds_min` | `f32[3]` |
| 44 | 12 | `bounds_max` | `f32[3]` |
| 56 | 4 | `max_error` | |
| 60 | 4 | `page_id` | deterministic virtual id (page index) |
| 64 | 8 | `page_offset` | cluster-slot byte offset |
| 72 | 4 | `page_stride` | fixed cluster-slot size |
| 76 | 4 | `page_capacity` | `clusters_per_page` |
| 80 | 4 | `content_hash` | hash of the cluster slot |
| 84 | 4 | `reserved` | zero |
| 88 | 8 | `geometry_offset` | relative to the geometry data base |
| 96 | 4 | `geometry_bytes` | padded blob size |
| 100 | 4 | `geometry_vertex_count` | |
| 104 | 4 | `geometry_index_count` | |
| 108 | 4 | `geometry_flags` | position/index width bits |
| 112 | 4 | `geometry_hash` | blob hash |
| 116 | 4 | `geometry_alignment` | 16 |
| 120 | 4 | `reserved2` | zero |

The cluster payload section follows the child list and is
`page_count * page_stride` bytes. Each fixed slot is a 16-byte
`StrataPageHeader` (`page_id`, `first_cluster`, `cluster_count`, `flags`), the
cluster records, and zero padding. With 64 clusters per page the stride is 5888
bytes. Payload records are absolute copies of the cluster table.

v2 adds a second, quantized geometry section: one 80-byte directory record per
page and one self-describing vertex/index blob per page. A resident page needs
both payloads; a page miss resolves to the nearest resident ancestor. Root pages
are pinned by the runtime, and non-root pages can stream in and out. See
[strata-pages](/whale-website/strata-pages/) for residency and
[strata-geometry-pages](/whale-website/strata-geometry-pages/) for the geometry format,
quantization, decode and page draw path.

## 3. Cooker

Each mesh asset at or above `strata_min_triangles` (default 64) gets two
products:

```text
meshes/<name>.kmesh      unchanged v2 geometry + LOD chain
strata/<name>.kstrata    cluster DAG + page directory
```

Both are recorded in `manifest.whalebin`; `ManifestAsset::flags` sets
`kManifestAssetFlagClusters`. Cache validation requires both files, so a missing
`.kstrata` forces a recook. `kCookerVersion` is 8 (`p1-l2-3-skinned-pages`);
existing caches that contain any v1 `.kstrata` product must be recooked, and an
old v2 skinned product recooks to gain the page skin stream. Static products
still cook to the same bytes.

The builder consumes every LOD level the cooker already produced. For each
level and each source submesh it scans triangles in index order and starts a new
cluster before either the 128-triangle or 64-vertex cap would be exceeded.
Triangles stay contiguous, so a cluster is one indexed draw range. Per cluster
it records bounds, sphere, normal cone, unique vertex count and the LOD's
`geometric_error` scaled by the mesh extent. LOD0 is error 0.

Bottom-up, each finer cluster picks the nearest coarser cluster with the same
material. If a level has no same-material parent the cluster stays a root. The
parent's bounds are unioned with the child's, its sphere is recomputed, and its
error becomes `max(parent.error, child.error)`. This is deliberately simpler
than the reference's 8..32-cluster METIS grouping; it satisfies the same
containment and monotonicity invariants and is deterministic.

Clusters are then cut into pages of at most 64. Empty output is a build error,
not a crash.

## 4. Cut math

For a cluster sphere with center `C`, radius `r`, world-space error `e`, view
eye `E`, forward `F`, vertical viewport height `H`, half-FOV tangent `t` and near
plane `zn`:

```text
scale         = max column length of the model matrix
Cw            = model * C
rw            = r * scale
depth         = max(dot(Cw - E, normalize(F)), 0)
denominator   = max(depth - rw, max(zn * 0.5, 1e-4))
pixelsPerUnit = H / (2 * max(t, 1e-4))
errorPx       = e * scale * pixelsPerUnit / denominator
```

A node is selected by the top-down rule:

```text
selected(node) =
    (node has no children || node.errorPx <= threshold)
    && (node.parent is none || parent.errorPx > threshold)
```

This is equivalent to the recursive `cut_clusters()` walk in `Strata.cpp`: start
at roots, accept a cluster when it is a leaf or its projected error fits, and
otherwise visit its children. A sphere is frustum-tested against the six
normalized planes extracted from the view-projection matrix. The selected set is
sorted by traversal order; the cut reports total triangles and the largest
selected projected error.

`StrataView::error_px` is the threshold. The sample defaults it to 1.0 pixel and
exposes `--strata-error-px`.

## 5. Runtime

`StrataCuller` owns:

| Buffer | Usage | Size |
|---|---|---|
| clusters | Storage | `cluster_count * 88` |
| args | Indirect | `capacity * 20` (main + repair: 2 buffers) |
| count | Indirect | 4 B (main + repair: 2 buffers) |
| visible | Storage | `capacity * 4` (main + repair) |
| rejected / rejected count | Storage | `capacity * 4` / 4 B (repair input) |
| uniforms | Uniform | 224 B |
| HZB (optional) | Storage | pyramid `vec2` ring, 2 slots (2.34 MB each at 720p half, 9.37 MB full) |
| page table (optional) | Storage | `page_count * 4` |
| page pool (optional) | Storage | `slots * page_stride` |
| page fallback (optional) | Storage | `cluster_count * 4` |
| drawn bits (optional) | Storage | `ceil(cluster_count / 32) * 4` |
| page staging (optional) | Staging | `table + fallback + uploads * stride` per frame slot |

`--strata-pages` adds the page table/pool/fallback buffers and a per-frame
staging ring. `record()` updates residency, streams up to
`page_uploads_per_frame` payloads, resets the fallback dedupe bits, then
dispatches. The page table is copied every frame; payload slots only for pages
that just became resident. See [strata-pages](/whale-website/strata-pages/) §3.

`record()` writes the std140 view block, zeroes the counter through a staging
copy, emits `IndirectRead -> ShaderWrite` / `TransferWrite -> ShaderWrite`
barriers, dispatches one 64-lane group per 64 clusters, and leaves a
`compute_to_graphics_barrier()`. The caller binds the mesh vertex/index buffers
and calls:

```cpp
commands.draw_indexed_indirect_count(culler.args_buffer(), 0,
                                     culler.count_buffer(), 0,
                                     culler.capacity());
```

Each argument record is the native `VkDrawIndexedIndirectCommand`:
`{indexCount, instanceCount=1, firstIndex, vertexOffset=0, firstInstance=clusterIndex}`.
The shader also writes the cluster index to a compact `visible` list for tests
and debug readback.

The shader runs the exact §4 rule. It filters by `material_index` because one
culler only contains one material batch; the sample creates one culler per draw
item so two instances of one mesh never overwrite each other's arguments.

The cull pass is target-agnostic: it runs once per frame before the opaque geometry pass and
feeds either `pbr.opaque` (forward/toon) or `gbuffer` (deferred) through
`add_pass_dependency()`. Each culler owns its indirect argument and count buffers; only the
host-written 208-byte uniform block is versioned, in a two-slot ring selected by
`device.frame_index() % kStrataFramesInFlight`. A single uniform buffer would be rewritten while
the previous frame's command buffer still reads it (the RHI keeps `kFramesInFlight == 2`).

Single-pass culling is the default. The opt-in `--strata-hzb` path adds a half-resolution
previous-frame min/max depth pyramid, tests each selected cluster AABB against it, and only
removes clusters. A current-frame post/repair pass then re-tests the rejected list after the
opaque pass built this frame's pyramid and issues a second indirect draw for survivors, which
removes one-frame popping behind a moving occluder. See `docs/strata-hzb.md` for the algorithm,
layout and fallbacks and `docs/strata-hzb-repair.md` for the repair/half-mip design, cost matrix,
census and moving-occluder capture. On a device without compute or indirect draw the sample never
builds cullers and draws the plain mesh path.

## 6. Sample flags

```text
--strata                 enable Strata culling and indirect draws
--strata-hzb             previous-frame HZB + current-frame repair (default off)
--strata-hzb-full        full-resolution mip 0 (cost matrix / pre-repair behaviour)
--strata-hzb-no-repair   main HZB pass only
--strata-hzb-demo        deterministic moving-occluder repair scene
--strata-hzb-dynamic     stamp tiles under animated items as non-occluding (lane C.5a)
--strata-instances N     N copies of one box from a single culler (lane C.3b demo)
--strata-census-frame N  one-shot cut census frame (default 3)
--strata-census-csv P    write the census row as CSV
--strata-error-px F      screen-space error threshold (default 1.0)
--strata-synthetic       add a 1,002,528-triangle grid to the scene
--strata-pages           stream cluster page payloads (implies --strata)
--strata-pages-budget MB per-culler page pool budget (default 16 MiB)
--strata-pages-debug     log page residency every 30 frames
--strata-geometry-pages  stream quantized geometry pages (implies --strata-pages)
--strata-geometry-budget MB combined cluster+geometry slot budget (default 256 MiB)
--strata-sw              software raster / visibility buffer debug preview
--strata-sw-res WxH      internal visibility preview extent (default output)
--strata-sw-mode M       triangles (default) | clusters | depth
```

`--strata` works on both geometry paths. Without `--deferred` (or with `--toon`, which forces
forward) clusters are drawn inside `pbr.opaque`. With `--deferred` the same cluster cut feeds
indirect draws inside the `gbuffer` pass. The default path is unchanged when `--strata` is absent.

### 6.1 Deferred GBuffer path

`--deferred --strata` is a supported combination. The Strata cull compute pass runs before the
opaque geometry pass; when deferred is active, each item's indirect draw is issued in `gbuffer`
with the same `pbr.vert` / `gbuffer.frag` modules and material block as a mesh draw. `--toon` still
forces forward, where Strata keeps drawing in `pbr.opaque`.

| GBuffer target | Strata source | Convention |
|---|---|---|
| albedo | `material.base_color * base_color_texture` | placement is a vertex-stage transform only; no model term, so the indirect path cannot apply it twice |
| normal | `mat3(normal_matrix) * local_normal` | inverse transpose and renormalise; correct under non-uniform scale |
| material | `params` × ORM sample | `roughness = params.y * orm.g`, `metallic = params.x * orm.b`, AO from `params.w` when `MaterialFlagOcclusion` is set, flags byte from `MaterialFlagNoShadow` |
| velocity | `0.5 * (ndc - prev_ndc) * (1, -1)` | `material.prev_model` and `camera.prev_view_projection`; identical to `pbr.vert` |
| depth | raster depth | same depth test/write as mesh draws |

Per-submesh isolation from c384cdc is preserved: the sample creates one culler per draw item and
each culler filters the shared cluster table by the submesh's `material_index`. Indirect arguments
and the draw counter are per culler, so two instances or two submeshes never share a slice.

Alpha-masked items are excluded from `gbuffer` exactly like mesh draws and are shaded by
`pbr.forward_overlay`; Strata items use their indirect arguments there too. Skinned items use the
skinned GBuffer and shadow permutations. Cluster bounds remain the bind-pose bounds, so an
animated skinned mesh can be culled too aggressively; the sample character is small and fully in
view, and skinned cluster bounds are N2 work.

Shadow casting is unchanged: `shadow.cascade0..3` draw the full submesh for every `cast_shadow`
item, Strata or mesh, and receiving uses the same GBuffer material flags. Strata does not emit
shadows from the cluster cut yet, so a coarse cut can cast a finer shadow than it draws.

SSAO, SSR, Glint probes and the sun/point/IBL terms all read the GBuffer, so Strata and mesh pixels
share one lighting input. Glint replaces the baked IBL diffuse with probe irradiance and never adds
both (`deferred_light.comp`), so Strata cannot double-count diffuse IBL.

Limitations of the deferred Strata path:

- Opaque single-material clusters only. An alpha-masked item whose material the GBuffer can
  represent takes the cutout permutation in the Strata GBuffer pass itself (`alpha_mask_deferred`),
  so it is shaded once, deferred, exactly like the mesh cutout. An item the GBuffer cannot take is
  forward-shaded by the overlay; that overlay now skips the deferred case so the same clusters are
  never shaded twice.
- Skinned cluster bounds are bind-pose bounds, widened by `set_bounds_expand()` (see above) rather
  than recomputed from the palette.
- HZB occlusion is opt-in (`--strata-hzb`); main + current-frame repair removes dynamic-occluder
  popping, but culling still uses the previous frame's depth and there is no motion-history reset.
- One culler per draw item; clusters are copied per item.
- Emissive: `gbuffer.frag` carries the emitted luminance in the normal target's alpha channel
  since the D1 lane (`docs/deferred.md` §4), so a deferred Strata emitter keeps its glow on the
  mesh GBuffer path. The Strata *software* raster (`strata_sw_gbuffer.frag`) writes 0 there because
  its material record has no emissive fields, which keeps the mesh/SW A/B parity tests exact; a
  visibility-buffer resolve that shades from the page record inherits the same limitation.
- Skinned bounds: the cluster table stores bind-pose bounds, so a pose that swings a limb out
  subtends more than the rest pose and the cut can drop a cluster that is still on screen.
  `StrataCuller::set_bounds_expand()` widens the tested sphere and the HZB box by a factor (the
  sample passes 1.35 for a skinned item and 1.0 otherwise). Only the visibility tests widen; the
  projected LOD error still uses the true radius, so the slack cannot change which level the cut
  selects. A factor of 1.0 leaves every test byte-identical to the static path.

### 6.2 HZB occlusion path

`--strata-hzb` implies `--strata`. The sample builds a `vec2` min/max depth pyramid from the
current frame's scene depth after the opaque pass and stores it in one of two slots. Mip 0 is
half resolution by default (`max((extent + 1) / 2, 1)` per axis); `--strata-hzb-full` selects the
full-resolution variant. The next frame's cull dispatch reads the other slot, projects each
selected cluster AABB, and rejects it only when it is behind every surface in every fully covered
HZB texel. After that frame's own opaque pass, the repair cull re-tests only the rejected list
against the just-built pyramid and a second indirect draw restores the survivors. First frame,
resize, FOV/near change, a camera move over 0.5 units or a turn over 2° keep the unfiltered cut.
Full algorithm, fallbacks, cost, shader matrix and references are in `docs/strata-hzb.md`;
the repair/half-mip design and cost matrix are in `docs/strata-hzb-repair.md`.

```powershell
whale_pbr --courtyard --strata --strata-hzb --deferred --headless --deterministic `
        --width 1280 --height 720 --frames 6 --validation `
        --dump-frame docs/screenshots/strata-hzb.png
# HZB pyramid 1280x720 (mip 0 640x360, 10 levels, half-res mip 0)
# build pass recorded; occlusion active; cut census 30 of 132; 0 validation errors

whale_pbr --strata-hzb-demo --deferred --headless --deterministic --frames 9 `
        --strata-census-frame 8 --validation `
        --dump-frame docs/screenshots/strata-hzb-repair.png
# cut census: pre-repair rejected 841, repaired 402, final visible 1462 of 1901
```

Gate commands used on the reference machine:

```powershell
whale_pbr --courtyard --strata --headless --deterministic --frames 3 `
        --width 640 --height 360 --validation --dump-frame strata.png
# 3 submeshes, 1308 triangles; 0 validation errors, 0 leaked objects

whale_pbr --courtyard --strata --headless --deterministic --frames 3 `
        --width 640 --height 360 --golden plain.png
# PASS: 0 bad pixels, SSIM 1.000000

whale_pbr --strata --strata-synthetic --headless --deterministic --frames 3 `
        --width 640 --height 360 --validation --dump-frame strata-1m.png
# 1,002,528 triangles -> 16,192 clusters; 0 validation errors

whale_pbr --deferred --courtyard --strata --headless --frames 30 `
        --dump-frame deferred-strata.png
# Strata clusters fill the GBuffer; deferred lighting/SSAO/SSR consume the same targets

whale_pbr --deferred --courtyard --strata --glint --headless --frames 60 `
        --dump-frame deferred-strata-glint.png
# Glint probe ambient replaces IBL diffuse; no additive double count on Strata pixels
```

### 6.3 Page streaming path

`--strata-pages` implies `--strata`. The culler builds a virtual page table and
streams page payloads through a per-frame staging ring; the shader reads draw
records from resident pages and falls back to the nearest resident ancestor for
an unmapped page. The full format, residency, upload and fallback contract is in
[strata-pages](/whale-website/strata-pages/).

```powershell
whale_pbr --courtyard --strata --strata-pages --strata-pages-budget 1 `
        --strata-pages-debug --strata-census-frame 3 --deferred `
        --headless --deterministic --frames 6 --width 1280 --height 720 `
        --validation --dump-frame strata-pages.png
# page census: virtual 4, resident 4, root 4, slots 4, 23552/4194304 bytes;
#               30 of 132 clusters visible; 0 validation errors
# golden vs --strata without pages: 0 bad pixels, SSIM 1.000000
```

The courtyard and synthetic sample meshes are single-LOD, so every cluster is a
DAG root and every page is pinned; the captures prove the paged shader/table
path is active and draw-identical, not eviction. Multi-LOD eviction, camera
priority and fallback are covered by the page tests in §7.

### 6.4 Geometry page path

`--strata-geometry-pages` implies `--strata-pages` and uploads each page's
quantized vertex/index blob with its cluster slot. The page draw is one
instanced indirect draw per material batch; `strata_geometry.vert` resolves the
cluster from the visible list, the page from the page table, and decodes the
vertex from the resident geometry pool. The unchanged `pbr.*.frag` modules shade
it. `--strata-geometry-budget` sets the combined slot budget. The deferred
`gbuffer` path reuses the same vertex stage with the unchanged `gbuffer.frag` for
static, opaque, per-material items; skinned, VTEX, alpha-masked, bindless and
non-representable materials, or a forward frame graph, keep the flat `.kmesh`
indirect draw. The page fragment permutation remains per-material. The format,
quantization, decode tolerances, residency rule and evidence are in
[strata-geometry-pages](/whale-website/strata-geometry-pages/).

```powershell
whale_pbr --courtyard --strata --strata-geometry-pages --strata-geometry-budget 1 `
        --strata-pages-debug --strata-census-frame 3 --headless --deterministic `
        --frames 6 --width 1280 --height 720 --validation `
        --dump-frame docs/screenshots/strata-geometry.png
# geometry page vertex stage ready; 30 of 132 clusters visible
# page census: 4/4 pages, 181248/181248 bytes, geometry 157696 bytes, hit 1.0000
# 0 validation errors, 0 leaked objects
```

### 6.5 Dynamic-occluder tile mask (lane C.5a)

The pyramid the cut tests against was built from the *previous* frame, and the repair pass corrects
its mistakes only after the main cut has already thrown clusters away. That is invisible for static
geometry and wrong for a moving occluder: a character that has walked out of a doorway still "blocks"
it for one more frame, and the cut rejects everything behind it until the repair restores it. The
copy of the pyramid is stale, so the fix belongs in the pyramid, not in the cut.

`--strata-hzb-dynamic` (implies `--strata-hzb`) projects this frame's animated items - the sample
uses the skinned draw items - into mip 0 tile ranges and stamps those tiles as incomplete:

```text
CPU   engine/renderer/strata/StrataDynamicOccluders.{h,cpp}
      AABB x view_projection -> clip -> NDC -> mip 0 tiles, clamped, deduplicated, capped at 64
GPU   shaders/glsl/strata_hzb_build.comp, binding 2 = { uvec4 header; uvec4 rects[] }
      level 0: a tile inside a rect is written (1, 0) instead of (min, max)
```

Nothing else changes. The existing reduction already propagates the stamp: a cell is complete only
when all of its children are, so one stamped tile disables the whole subtree above it, and the cull
shader already treats `max == 0` as "cannot occlude". The mask is therefore conservative in the safe
direction - it can only add candidate clusters, never hide a visible one - and it costs no cull-side
work: one loop over at most 64 rects per level 0 texel, and the mask buffer is 1 KiB per frame slot.

Rect derivation rules, all unit-tested:

| input | result |
| --- | --- |
| box fully inside the view | tile range it covers, y flipped (world +Y is the top row) |
| box straddling a screen edge | clamped to the grid, never wrapped (tile coords are unsigned) |
| box behind the eye / outside near..far | dropped - with an orthographic projection `w == 1` for every corner, so the depth range is what catches it |
| invalid AABB, zero extent, non-finite corner | dropped |
| two items inside one tile | one rect (duplicates are skipped so the shader loop stays short) |
| more than 64 items | first 64 in input order |

Cost: three host-written 1 KiB buffers (retired with the pyramid on resize), one `write()` per frame,
`O(items)` CPU projection, and one bounded loop per mip 0 texel. Empty list = mask off = the pyramid
is byte-identical to the unmasked build, which is what the flag's default does.

Verified (`--strata --strata-hzb --strata-sw-skin`, 10 frames, 256x144, Intel UHD): flag off
`1a93e2036a90138fa114952a582de71c`, flag on `338d35577a7d5724f82171e0dc39c3f6` (31/36864 pixels,
0.08%, max delta 114 - one fixture's tile range moving a handful of clusters), repeated run identical.
With no animated item in the scene the two runs are byte-identical (`33fc8cd0...`), which proves the
empty mask is inert. No VUID, no leak on device destruction. Gates: `test_strata_dynamic_occluders.cpp`
(5 cases: projection, rejection, clamping, dedupe/cap, mask packing).

Limitations: the sample marks *skinned* items as dynamic, so a translated static mesh that moves
`model` matrix per frame needs its own opt-in; a box crossing the near plane is dropped rather than
clipped, which weakens (never breaks) occlusion for that frame; and the mask only helps the cull, so
`--strata-hzb` must be on.

### 6.6 Instanced page draw (lane C.3b)

`--strata-instances N` (implies `--strata`; needs `--strata-pages --strata-geometry-pages`)
spawns a `ceil(sqrt(N))`-wide grid of one box mesh and draws every copy from a
**single** culler:

```text
one StrataCuller   clusters = the box's cluster table (shared, content-addressed)
                   max_instances = N, set_instances(N translations)
cut                per (cluster, instance): args[].firstInstance = slot
                   slot_table[slot] = (cluster, instance)
geometry args      one record: indexCount = cluster cap, instanceCount = pair count
page draw          one drawIndexedIndirect, firstInstance = slot
strata_geometry.vert  pc.info.z = 1 -> slot_table[gl_InstanceIndex] -> cluster + instance
                   model = instance_models[instance], normal = transpose(inverse(mat3(model)))
```

So N copies cost one cluster table, one argument buffer and one indirect draw
instead of N of each - the sample's "one culler per draw item" scaling limit.

Behaviour and limits:

- `pc.info.z == 0` keeps the old vertex path exactly (one visible-list lookup, the
  material model), which is why every single-instance frame hash is unchanged.
- `pair_capacity() == capacity() * max(max_instances, 1)`; with no instances it is
  `capacity()`, so all pre-C.3b sizes and draw counts stay identical.
- An instanced item is treated as static: the vertex stage reuses the current
  instance model as `prev_model`, so its reprojection velocity is zero.
- The rejected list holds `(cluster, instance)` pairs, so the current-frame repair
  pass works for an instanced culler as well: it re-tests the transform the main
  cut used. An entry is two words (`uvec2`), which is why `readback_repair()` wants
  two words per record; a single-instance culler always writes instance 0.
- The flat mesh path is unchanged and un-instanced: it shades from a per-item
  material uniform, which cannot carry a per-instance transform.

Verified (8 frames, 256x144, Intel UHD, `--strata --strata-pages --strata-geometry-pages`):
`--strata-instances 0` is byte-identical to the pre-C.3b page path
(`423317f8f71de0747752b084d8bb5d2f`), `1` gives `48949ef554f675e2ed10ceadc319edff` and
`9` gives `e0f900e290d887350968e4e59d594690`, reproducible across runs; 9 copies render as
a 3x3 grid (3684 pixels differ from the 1-copy frame), no VUID and no device-object
leak. Device gate: `strata_instanced_cut_writes_pair_slots`.

### 6.7 GPU page requests (lane C.6)

`StrataPageTable::update()` has always taken a `requested_pages` span, and nobody filled it:
residency was decided by eye distance alone, so a page the cut actually drew could still be
streamed out while something far away stayed resident. Lane C.6 closes that loop.

Mechanism, all in the existing cut pass:

| Step | Where | Detail |
| --- | --- | --- |
| Detect | `strata_cull.comp`, `resolve_draw_cluster()` | A cluster whose `page_table.page_slots[page] == 0` is exactly a page the cut wanted and did not get. That branch already existed to take the fallback record; it now also calls `request_page(page)`. |
| Record | bindings 14/15 | `RequestPages { uint requests[] }` + `RequestCount`. Reservation is `atomicAdd` then a bounds check, the same pattern as the rejected list, so a lost race can never write past the buffer end. The list is unordered and may name a page once per missing cluster. |
| Merge | `strata_page_requests_merge()` | Device-free: drops the `0xFFFFFFFF` sentinel, deduplicates, sorts ascending and caps at `kStrataMaxPageRequests` (512). Ascending order makes the cap keep the same prefix each frame, so a truncated page is re-requested rather than lost. |
| Feed | `StrataCuller::record_for_frame()` | The merged list is handed to `update(eye, frame, pending)` *before* the streamer records this frame's copies, so a requested page starts streaming in the same frame the miss was reported. |
| Poll | sample, `--strata-page-requests` | `readback_page_requests()` submits and waits, so the sample polls every `--strata-page-request-interval` frames (default 8). |

Off-state contract: `StrataCullerDesc::page_requests = false` means the shader's
`params.material.w` bit 1 is clear (the flag lane already existed for the half-mip bit), so
`request_page()` returns immediately, and `update()` receives the same empty span it always
got. Verified: the page path frame is byte-identical with and without
`--strata-page-requests` (`423317f8f71de0747752b084d8bb5d2f`). Both new bindings always
have a buffer (a shared dummy pair when disabled) so the descriptor set stays valid.

Limitation, measured: the demo scene's 56 pages are all *root* pages, which `update()`
pins by design, so `--strata-pages-budget 0.05` still reports `resident 56/56 root 56` and
the request loop never fires there. Covering the loop on the device needs a multi-level page
hierarchy (a mesh whose clusters span child pages), which the shipped scenes do not have yet;
the gate coverage for C.6 is therefore CPU-side (`test_strata_page_requests.cpp`, 4 gates).

## 7. Tests

`tests/unit/asset/test_strata.cpp` (no GPU):

| Test | Assertion |
|---|---|
| `strata_cluster_partition_is_deterministic_and_bounded` | two builds are byte-identical; each cluster ≤128 tris / 64 verts; pages ≤64 clusters |
| `strata_dag_links_are_monotonic_and_cover_the_mesh` | parent levels, same material, parent error ≥ child, parent bounds contain child, one parent per child |
| `strata_product_round_trips_and_rejects_corruption` | encode→parse equality, hash and truncation rejection, source-mesh range validation |
| `strata_cut_error_is_monotonic` | increasing threshold never lowers max selected error and never increases triangle count |
| `strata_cut_skips_clusters_outside_the_frustum` | a camera behind the mesh selects nothing |
| `strata_page_payload_round_trips_and_ids_are_deterministic` | identical page ids/payload/bytes across builds; slot headers/records match the cluster table; directory/payload corruption rejected |
| `strata_page_headers_cover_cluster_index_and_material_ranges` | page index/material/level/error fields equal the union of their clusters; every cluster belongs to one page |
| `strata_geometry_pages_round_trip_and_are_aligned` | v2 geometry offsets are 16-aligned and contiguous; directory/header/counts/hashes agree; exact file tail; corruption/truncation rejected |
| `strata_geometry_decode_matches_source_within_quantization_bounds` | every decoded position/normal/UV/sign matches the source inside the documented bounds |
| `strata_geometry_index_width_selection_is_per_page` | 16-bit by default, forced 32-bit indices and float32 positions round-trip |

`tests/unit/renderer/test_strata_instance_slots.cpp` (no GPU, lane C.3a):

| Test | Assertion |
|---|---|
| `instance_scale_matches_the_shader_convention` | largest axis length of the model matrix; non-finite input falls back to 1.0 |
| `instanced_visible_pairs_are_per_cluster_and_instance` | pair list is cluster-ascending then instance-ascending, and an out-of-frustum cluster contributes nothing |
| `instanced_visible_pairs_cull_per_instance_not_per_mesh` | one instance inside the planes does not keep its out-of-frustum siblings; malformed/empty plane lists accept everything |
| `instance_model_packing_is_bounded_and_slot_safe` | slots are never renumbered; non-finite matrices become identity; an undersized destination returns 0 |
| `slot_table_round_trip_and_truncation` | write/read symmetry and truncation to the destination capacity |
| `frustum_test_is_conservative_at_the_boundary` | planes tested with the radius; negative and NaN radii never reject |

`tests/unit/renderer/test_strata_dynamic_occluders.cpp` (no GPU, lane C.5a):

| Test | Assertion |
|---|---|
| `dynamic_rect_covers_the_projected_tile_range` | centre and corner boxes land in the expected tiles, with the y flip applied |
| `dynamic_rect_rejects_what_it_cannot_project` | behind the eye, off screen, past the far plane, invalid AABB, zero extent and NaN all produce no rect |
| `dynamic_rect_clamps_a_partially_visible_box` | straddling boxes clamp to the grid instead of wrapping; a full view covers every tile once |
| `dynamic_rects_deduplicate_and_cap` | duplicates collapse, unprojectable boxes do not consume a slot, the 64-rect cap holds, output is deterministic |
| `dynamic_mask_packing_clears_the_tail` | count header, unused tail zeroed, destination capacity respected, empty list is the disabled mask |

`tests/unit/renderer/test_strata_gpu.cpp` (device):

| Test | Assertion |
|---|---|
| `strata_gpu_cut_matches_cpu` | GPU and CPU select the same cluster set at two thresholds; indirect args match cluster ranges; triangle sum matches |
| `strata_cull_uniform_rings_are_per_frame` | two consecutive frames with different views/models keep independent uniform slots and cull counts; frame 2 reuses slot 0 without touching slot 1 |
| `strata_instanced_cut_writes_pair_slots` | per-instance cut emits one record per (cluster, instance), `firstInstance` is the slot, the slot table matches the CPU cut doubled, an off-screen instance adds nothing, and clearing the list restores one record per cluster (lane C.3b) |
| `strata_hzb_gpu_repair_handles_instanced_pairs` | with two instances the rejected list is exactly `{(0,0),(0,1),(1,0),(1,1)}` and the repair pass restores cluster 0 for both instances, so repair no longer needs a single-instance culler |

`tests/unit/renderer/test_strata_pages.cpp` (CPU):

| Test | Assertion |
|---|---|
| `strata_pages_table_root_tier_is_pinned_and_deterministic` | roots are resident in slot order; two tables have identical page/fallback maps |
| `strata_pages_camera_priority_prefers_nearer_pages` | nearest streamed page enters; explicit cut request outranks distance |
| `strata_pages_lru_eviction_honours_the_byte_budget` | effective slots follow the byte budget; LRU eviction; shrink/grow keeps a compact root table |
| `strata_pages_unmapped_falls_back_to_a_resident_ancestor` | one-slot pool resolves every cluster to a root; streaming one level moves the fallback; no unmapped clusters |
| `strata_pages_page_table_hides_queued_pages_until_installed` | a queued page owns a slot but the shader table stays zero until `mark_resident` |
| `strata_pages_configuration_rejects_an_undersized_root_tier` | a budget below the root tier fails configuration |
| `strata_pages_geometry_slots_share_the_residency_budget` | slot cost includes the geometry stride; root-tier rejection, shrink/grow and fallback keep both payloads together |

`tests/unit/renderer/test_strata_pages_gpu.cpp`:

| Test | Assertion |
|---|---|
| `strata_pages_gpu_page_table_matches_cpu_after_streaming` | GPU page table equals the CPU table after the first staged frame and after `flush_uploads` |
| `strata_pages_gpu_table_publishes_over_three_frames` | a 3-slot ring with a small upload budget grows the resident table on each of three frames, then completes |
| `strata_pages_gpu_draws_match_the_flat_path_when_all_pages_resident` | paged and flat cullers select the same clusters and indexed indirect records |
| `strata_pages_gpu_falls_back_to_resident_ancestors` | root-only budget draws exactly the unique CPU fallback set, no double draws/unmapped clusters |
| `strata_pages_gpu_budget_shrink_keeps_a_valid_table` | shrinking to the root tier produces a valid CPU/GPU table and a clean dispatch |
| `strata_geometry_gpu_decode_matches_cpu` | compute decode equals the CPU decoder for every vertex of every page |
| `strata_geometry_gpu_page_miss_falls_back_to_a_resident_page` | root-only budget draws exactly the CPU ancestor set; page args carry the visible count; no unmapped clusters |

`tests/unit/renderer/test_strata_hzb.cpp`:

| Test | Assertion |
|---|---|
| `strata_hzb_mip_dimensions_and_values` | exact level dimensions/offsets and min/max reduction; empty and partial cells are `(1, 0)` |
| `strata_hzb_box_visibility_and_conservative_cases` | behind-wall rejection, in-front visibility, near-plane/large/empty/invalid/sub-pixel fallbacks |
| `strata_hzb_partial_footprint_stays_visible` | a box over a wall is rejected; straddling the silhouette into sky stays visible |
| `strata_hzb_filter_is_monotonic_deterministic_and_disabled_is_identity` | filtered set is a deterministic subset; disabled/invalid pyramid returns the input cut |
| `strata_hzb_view_compatibility_rejects_camera_cuts` | small motion accepted; large move/turn/resize/near change rejected |
| `strata_hzb_half_mip_matches_full_reduction` | mip0 rounding; half level l equals full level l+1; flat-wall decisions match |
| `strata_hzb_half_rect_rounding` | 2 px/texel coverage, odd-extent tail texel, full-res 1:1 |
| `strata_hzb_repair_restores_exactly_the_newly_visible_set` | main rejects A/C, repair restores only A; no double draw; deterministic |
| `strata_hzb_gpu_build_matches_cpu` | every level's min/max equals the CPU reference; ready-for-cull frame and resize rules |
| `strata_hzb_gpu_half_build_matches_cpu` | half mip chain equals the CPU reference |
| `strata_hzb_gpu_cull_is_a_subset_and_off_matches_the_cut` | GPU HZB cull 1 → 0 clusters, CPU agrees, HZB off 1 → 1 with the same index |
| `strata_hzb_gpu_repair_restores_the_dynamic_occluder` | main rejects 2, repair restores exactly 1, CPU agrees, no double draw |

`tests/unit/renderer/test_strata_deferred.cpp` (CPU):

| Test | Assertion |
|---|---|
| `strata_gbuffer_normal_uses_inverse_transpose_under_scale` | non-uniform scale uses the normal matrix, stays unit length and orthogonal to the transformed tangent |
| `strata_gbuffer_material_params_propagate` | base colour × texture, opacity, roughness, metallic, AO and the no-shadow flag decode exactly like `gbuffer.frag`; albedo ignores the model matrix |
| `strata_gbuffer_velocity_matches_forward_convention` | +X world motion gives +X UV velocity, +Y world motion gives -Y UV velocity, static transforms give zero |
| `strata_cull_batches_stay_isolated_per_material` | a two-material cluster table partitions into disjoint per-material cut sets, each contained in its submesh index range |

`tests/unit/renderer/test_strata_sw.cpp` (CPU + GPU):

| Test | Assertion |
|---|---|
| `strata_sw_top_left_rule_owns_the_shared_edge_once` | shared-edge samples are owned exactly once; a 4-triangle tile has no hole or double cover |
| `strata_sw_depth_tie_breaks_on_triangle_id` | equal depth resolves to the lower triangle index; reruns are byte-identical |
| `strata_sw_backface_and_off_screen_are_culled` | winding, double-sided and off-screen rules |
| `strata_sw_subpixel_triangle_uses_the_centroid_fallback` | sub-pixel coverage, fallback counter and disabled fallback |
| `strata_sw_clear_is_empty_and_budget_is_bounded` | sentinel clear, empty raster, 12 B/pixel CPU image, 320x180 synthetic scene |
| `strata_sw_gpu_visibility_matches_cpu` | per-pixel triangle id exact, depth within one quantum, cluster id exact, covered/subpixel equal |
| `strata_sw_gpu_clear_matches_an_empty_cpu_image` | empty list leaves the sentinel target and zero fragments |

`tests/unit/renderer/test_deferred.cpp` (sample processes):

| Test | Assertion |
|---|---|
| `strata_deferred_courtyard_matches_forward` | `--courtyard --strata` forward vs `--deferred` parity (whole image and static crop), non-black check |
| `strata_deferred_matches_mesh_deferred` | `--deferred --courtyard` vs `--deferred --courtyard --strata`: the same GBuffer inputs shade identically |
| `strata_deferred_synthetic_uses_cluster_cut` | `--deferred --strata --strata-synthetic`: the sample built valid cullers and routed the cluster cut into the GBuffer instead of falling back to mesh draws |
| `strata_deferred_glint_matches_mesh_deferred` | the same parity under `--glint`; skips if Glint is unavailable |

The Strata filters are 116 tests (`--filter strata`), 20 tests (`--filter pages`), 18 tests (`--filter geometry`) and 35 tests (`--filter cook`),
0 failures on the reference machine (Intel UHD, Vulkan 1.3, validation enabled
for the sample gate).

## 8. Budgets and limits

| Item | Value | Consequence |
|---|---:|---|
| cluster triangles | 128 | index range fits one draw |
| cluster vertices | 64 | partition cap; no vertex window/constraint pass yet |
| clusters per page | 64 | page metadata 3 KiB |
| cluster record | 88 B | 16,192 clusters ≈ 1.4 MB |
| page record | 128 B | 309 pages ≈ 39 KB |
| page slot (64 clusters) | 5,888 B | 5,632 B records + 16 B header + 240 B padding |
| geometry vertex | 16 B (P16) / 24 B (P32) | quantized position, normal, UV, tangent sign |
| geometry page (64 clusters) | ≈ 4-8 KiB..112 KiB | 96 B header + 256 B cluster bases + vertices + indices, 256-aligned slot |
| geometry index | 2 B / 4 B | 16-bit by default; 32-bit for >65535 page vertices |
| page table | 4 B / page | 309 pages ≈ 1.2 KB |
| page fallback map | 4 B / cluster | 16,192 clusters ≈ 65 KB |
| args record | 20 B | 16,192 clusters ≈ 316 KB |
| visible list | 4 B / cluster | 65 KB |
| 1M-triangle reference | 16,192 clusters | 1,002,528 triangles for the synthetic grid |
| cullers | one per draw item | each owns its indirect args/count/rejection lists, as the cut is per instance |
| shared cluster table | one upload per distinct content | `StrataClusterTable`; content hashed, see 8.1 |
| cut cost | one dispatch per 64 clusters | 253 dispatches groups for 1M triangles |
| page streaming | opt-in (`--strata-pages`) | root pages pinned; multi-LOD DAG required for eviction |

The `--strata-synthetic` grid is 708×708 quads = 1,002,528 triangles. It uses
the same builder and culler as cooked assets.

### 8.1 One cluster table per content, not per draw item

A culler is per draw item because the indirect args, the visible list and the rejection list are all
per instance. The cluster *table* is not: it is the mesh's immutable partition, and every instance of
that mesh walks the same bytes. Uploading it per instance made VRAM `draw_items x table_size` - for a
12k-cluster mesh (88 B each, 1.05 MB) placed 100 times that is 105 MB of duplicated memory for one
mesh, and the sample rebuilds an `asset::StrataAsset` per item so the tables were distinct objects
holding equal data.

`renderer::strata::StrataClusterTable` (engine/renderer/strata/StrataClusterTable.{h,cpp}) keys an
upload by the table's *content*:

```cpp
StrataClusterTable shared;
desc.clusters = strata.clusters;
desc.shared_clusters = shared.acquire(device, strata.clusters); // nullptr on failure -> private copy
```

- `strata_cluster_table_key()` hashes every field of every record separately (FNV-1a). It deliberately
  does not hash the raw bytes: `StrataCluster` is 88 B with padding, and padding bytes are not
  guaranteed to be initialised, so a byte hash would miss a legitimate share whenever two equal
  tables carried different garbage in the gaps.
- `StrataCullerDesc::shared_clusters` is used only when the buffer is at least
  `clusters.size() * 88` bytes; anything smaller falls back to the private upload, so a mismatched
  hand-off degrades to the old behaviour instead of under-reading the buffer.
- The caller owns the buffer, so the table must outlive every culler that borrowed from it. The
  sample clears the cullers first and then the table, both before `device.destroy()`; the destructor
  alone is not enough because the table is a `main()` local and `main` outlives the device teardown
  block. Forgetting that is a guaranteed `VUID-vkDestroyDevice-device-05137` leak.
- Lane-off is unchanged: with no `shared_clusters` the culler allocates exactly as before, so nothing
  about the cut, the indirect args or the image depends on the sharing.

Gates: `strata_cluster_table_key_is_content_addressed` in `tests/unit/renderer/test_strata_pages.cpp`
(equal content shares, a single changed field misses, a prefix misses, and a table rebuilt from
zeroed storage still shares).

## 9. Deviations from the Room A plans

| Room A proposal | R11 | Why |
|---|---|---|
| separate `.kstrata` product | **adopted** | keeps `.kmesh` v2 and the existing LOD tests unchanged |
| position/normal/UV streams, quantization, reuse batches, constraints | geometry pages ship quantized vertices and page-local indices; reuse batches and constraints do not | page-absolute geometry with a CPU/GPU decode reference and a documented flat fallback; constraints need a vertex-window pass |
| 8..32 cluster groups, METIS-style partition | nearest same-material parent | deterministic and simple; validated containment/monotonicity, no METIS dependency |
| 32/128 KiB page payloads with 256 clusters | 64-cluster fixed cluster slots (5,888 B) plus a fixed geometry slot (≈4-112 KiB) | one compute group per page; cluster and geometry residency share one table |
| separate per-LOD BVH hierarchy, fixups, relative encoding | flat DAG + parent pointers | the cut is a point test on monotone error; a BVH and fixups are only needed once pages are decoded on demand |
| GPU cut as vertex/node traversal | one invocation per cluster | same selected set under monotone DAG; no indirect dispatch chains yet |
| instanced-VS cluster geometry | indexed indirect draws over source mesh ranges | no per-cluster encoded vertex buffer in v1; instanced VS is the N2 default once `.kstrata` carries geometry |
| two-pass HZB occlusion | previous-frame main pass only (`--strata-hzb`) | runtime notes §10.9 item 4: measure before adding the repair pass; dynamic-occluder disocclusion stays a follow-up |
| visibility buffer, SW raster, shade buckets | SW raster, visibility debug preview and deferred GBuffer resolve ship; shade buckets not yet | `docs/strata-sw.md`, `docs/strata-visibility-shading.md`; the RHI has no 64-bit image atomics, so the key is two 32-bit passes with an identical result |
| forward-only cluster draws | forward and deferred | the cut feeds either `pbr.opaque` or `gbuffer`; both use the existing PBR vertex/fragment modules and material block |

## 10. N2 plan

1. **Geometry pages.** v2 ships quantized page blobs, a CPU reference decode,
   a GPU decode parity reference, a bounded geometry pool and an instanced page
   draw; see [strata-geometry-pages](/whale-website/strata-geometry-pages/). Remaining:
   relative encoding/fixups, GPU request buffers, and page geometry on the
   deferred GBuffer and skinned/VTEX material paths.
2. **Residency depth.** Root/streamed tiers, a page table and LRU/budget
   eviction ship. Remaining: GPU request buffers, page dependencies/fixups,
   relative encoding, async transcode, and a shared mesh-level pool.
3. **Per-instance argument slots.** One culler per mesh plus `(slot, material)`
   dispatch, so instanced scene meshes share the cluster table. Landed:

   - spec + CPU reference: `engine/renderer/strata/StrataInstanceSlots.{h,cpp}`
     (2-word slot table, `kStrataMaxInstances = 256`, pair list, per-instance
     sphere-vs-plane cull, bounded model packing), 6 gates in
     `test_strata_instance_slots.cpp`;
   - culler + cut: `StrataCullerDesc::max_instances`, `set_instances()` (rejects a
     list longer than the allocation instead of truncating), `instance_count()`,
     `readback_slots()`; `strata_cull.comp` grew bindings 12 (`InstanceModels`) and
     13 (`SlotTable`), an instance loop around the extracted `cut_one()`, and
     `firstInstance = slot` with `slot[] = (cluster, instance)`; the instance count
     rides in `range.w`, so 0 reproduces the pre-C.3b dispatch byte for byte;
   - device gate `strata_instanced_cut_writes_pair_slots`: the GPU pair list equals
     the CPU cut doubled (two identical instances plus one behind the camera),
     slots map back to the right pair, and clearing the list returns to one draw per
     cluster with `firstInstance = cluster`.

   - draw path: `strata_geometry.vert` gained set 7 bindings 5 (`SlotTable`) and 6
     (`InstanceModels`); `pc.info.z` selects slot mode, where `gl_InstanceIndex` is
     resolved through the slot table and the model (plus its inverse-transpose
     normal matrix) comes from the instance list instead of the per-draw material
     block. The culler's `pair_capacity()` sizes the argument, visible, rejected
     and staging buffers for clusters * instances, and the geometry descriptor set
     became a per-frame-slot ring so the draw reads the tables this frame's cull
     wrote;
   - sample: `--strata-instances N` draws N copies of one box from a single culler
     through the page geometry tier - one cluster table, one argument buffer, one
     indirect draw. See §6.6.

   Repair: the rejected list now carries `(cluster, instance)` pairs, so the
   current-frame repair pass runs for instanced cullers too (gate
   `strata_hzb_gpu_repair_handles_instanced_pairs`).

   Still open: the flat (non-page) path cannot vary the per-instance transform,
   because it shades through the per-item material uniform; instanced content
   therefore needs `--strata-geometry-pages`. The sample still creates one culler
   per draw item for everything else.
4. **Instanced-VS default.** Upload per-cluster vertex windows and draw
   `vertex_count = 128*3, instance_count = visible clusters`, with the
   visibility buffer as the eventual target.
5. **Two-pass HZB.** The previous-frame main pass plus the current-frame
   repair pair and half-resolution mip 0 ship in `docs/strata-hzb.md` /
   `docs/strata-hzb-repair.md`. Dynamic-occluder history rejection ships as the
   tile mask (`--strata-hzb-dynamic`, §6.5). Remaining: per-instance culler
   granularity; keep the single-pass path as the UHD fallback.
6. **Visibility buffer + resolve.** The software raster, 64-bit CPU key,
   two-pass depth/id target, debug resolve, visibility GBuffer resolve and
   CPU/GPU parity tests ship in `docs/strata-sw.md` and
   `docs/strata-visibility-shading.md`. Remaining: tile binning for large
   triangles, a single 64-bit atomic path where the device reports it, textured
   material resolve, shading masks, 8×8 shade buckets, then per-cluster material
   resolve and virtual textures.
7. **Budget gates.** Per-stage timestamps for cull, bucket, raster, export,
   shade at 720p/1080p; fail a stage at >1.5× the provisional target.

## 11. Sources read

Two-room split: **used**. The Room A notes are the behavior spec; no reference
code, shader text, comments or byte layout was copied. The implementation was
written from those notes plus public references (cluster LOD talks, GPU-driven
rendering, hierarchical-Z, octree/SAH partitioning, Vulkan indirect draw rules).

### 11.1 Room A notes (read in full)

| Path | Fact used |
|---|---|
| `docs/design/strata-builder-notes.md` | 128-triangle leaf cap, 8..32 grouping, parent error = max(child, simplify), page ordering by mip/Morton, encode pass order, monotonic nesting |
| `docs/design/strata-runtime-notes.md` | 128-tri cap, 64-lane cull groups, projected pixel-footprint cut, parent-error descent, single-pass-first recommendation, instanced-VS fallback, indirect arg rules, HZB contract |

### 11.2 Reference tree inventory (Room A; read-only from the main checkout)

Builder: 39 files / ~470 KB under
`resources/UnrealEngine/Engine/Source/Developer/NaniteBuilder/**` plus
`MeshBuilderCommon/NaniteHelper.*`. Key direct reads:

| Path | Fact |
|---|---|
| `.../NaniteBuilder/Private/Cluster.h` | cluster fields, `ClusterSize = 128`, bounds/sphere/error bookkeeping |
| `.../NaniteBuilder/Private/ClusterDAG.cpp` | leaf partition, group adjacency, `ReduceMesh`, `ReduceGroup`, `FindCut` heap and monotonicity checks |
| `.../NaniteBuilder/Private/GraphPartitioner.h/.cpp` | Morton locality links, deterministic recursive bisect |
| `.../NaniteBuilder/Private/NaniteBuilder.cpp` | validate/reduce/trim/fallback/encode orchestration |
| `.../Encode/NaniteEncodePageAssignment.cpp` | page byte/cluster budget, mip-first group permutation, page range keys |
| `.../Encode/NaniteEncodeHierarchy.cpp` | per-mip BVH, leaf parts, min/max error packing |
| `.../Encode/NaniteEncode.cpp` | root/streaming page split, relative encoding, page write order |
| `.../Encode/NaniteEncodeFixup.cpp` | page dependencies, fixup chunks, leaf flags |

Runtime: 63 files / ~29.5 KLOC under
`resources/UnrealEngine/Engine/Shaders/Private/Nanite/**` and
`resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Nanite/**`. Key direct reads:

| Path | Fact |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteHierarchyTraversal.ush` | 64-lane node/cluster kernels, frontier test, 4-wide descent, occluded-node spill |
| `.../NaniteHierarchyTraversalCommon.ush` | adaptive fan-out, indirect arg record updates |
| `.../NaniteClusterCulling.usf` | `ShouldVisitChild`, `SmallEnoughToDraw`, projected edge scale, depth buckets |
| `.../NaniteCullingCommon.ush` | sphere frustum, HZB state, projected edge-scale min/max |
| `.../NaniteCulling.ush` | candidate/visible record packing, pass ids |
| `.../NaniteDataDecode.ush` | page header, cluster record, hierarchy slice, vis-pixel packing |
| `.../NaniteWritePixel.ush` | 64-bit atomic-max visibility pixel |
| `.../NaniteStreaming.ush` | request record and range-key filter |
| `.../NaniteHZBCull.ush` | half-res mip 0, 4×4 min gather, conservative far-depth test |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Nanite/NaniteStreamingPageUploader.cpp` | dependency-ordered page install passes |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Nanite/NaniteReadbackManager.cpp` | non-blocking readback ring and size hysteresis |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Nanite/NaniteOrderedScatterUpdater.cpp` | last-write-wins dword patch list |

### 11.3 Deferred GBuffer lane

Our code and specs (implementation contract):

| Path:line | Fact used |
|---|---|
| `docs/deferred.md:19-30` | four color targets plus depth, target formats and the material flags byte |
| `docs/deferred.md:38-51` | pass order: shadows, `gbuffer`, decals, `deferred.lighting`, `pbr.forward_overlay` |
| `docs/rhi-v2.md:82-117` | compute fills indirect buffers, `compute_to_graphics_barrier()`, `draw_indexed_indirect_count` |
| `docs/rhi-v2.md:137-139` | RHI retires a frame slot `Device::frames_in_flight()` frames later (2 or 3) |
| `docs/design/strata-runtime-notes.md:870-885` | CPU/no-compute fallback draws clusters directly to the GBuffer; both paths must use the same cluster records |
| `docs/design/strata-builder-notes.md:76-84` | one material index per triangle / submesh material sections drive the per-material batch split |
| `samples/pbr/main.cpp:910` | deferred is now disabled only by toon; Strata is independent of the geometry path |
| `samples/pbr/main.cpp:2826-2857` | one shared `strata.cull` compute pass before either opaque path |
| `samples/pbr/main.cpp:2937-2944` | forward `pbr.opaque` keeps the same indirect path for `--strata` without `--deferred` |
| `samples/pbr/main.cpp:2985-2996` | deferred `gbuffer` issues the item's indirect draw with the same pipeline/material bindings |
| `samples/pbr/main.cpp:6525-6529` | alpha-masked Strata items whose GBuffer cutout already drew are skipped by the forward overlay |
| `engine/renderer/include/whale/renderer/GBuffer.h:59-87` | CPU reference contract for albedo/normal/material/velocity |
| `shaders/glsl/pbr.vert:56-76` | model placement, normal matrix, previous-model velocity and its Y flip |
| `shaders/glsl/gbuffer.frag:49-90` | albedo/roughness/metallic/AO/flag encoding consumed by lighting |
| `shaders/glsl/deferred_light.comp:317-336` | Glint probe irradiance replaces IBL diffuse via `mix`; it is never added on top |
| `engine/renderer/strata/StrataCuller.h:32-35` | per-record host uniform block needs a two-slot frame ring |
| `engine/renderer/strata/StrataCuller.cpp:125-158` | slot selection, host write, descriptor bind per frame |

Room-A reference (read-only, in the main checkout):

| Path:line | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteSceneCommon.ush:22-37` | per-instance dynamic data carries current and previous local-to-world transforms; motion is a transform difference |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteExportGBuffer.usf:70-154` | depth, velocity and shading-mask export from the visibility result; velocity is fixed-function unless material WPO overrides it |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteEmitShadow.usf:15-48` | shadow depth is emitted from the depth buffer with the same depth convention as the non-Nanite shadow path |
| `resources/UnrealEngine/Engine/Shaders/Private/BasePassPixelShader.usf:2499-2514` | `EncodeGBuffer()` writes GBufferA/B/C/D and velocity into the MRT slots, i.e. clustered geometry and mesh geometry share one GBuffer contract |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteVertexFactory.ush:47-49` | Nanite material evaluation is deferred to a screen-space pass that samples the visibility buffer |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteShadeBinning.usf:941-1031` | shading bins are per material and dispatch indirect argument groups; context for the N2 bucket plan |

The reference does not have a direct analogue of This feature: it writes a visibility buffer first
and shades from it, while R11 draws cluster index ranges straight into the existing GBuffer. The
implementation therefore reuses our `pbr.vert` / `gbuffer.frag` / `deferred_light.comp` rather than
copying any reference shader structure. No reference code, comments or byte layout was copied.

Page streaming uses the same two-room split. The behavior came from
`docs/design/strata-builder-notes.md:502-610` and
`docs/design/strata-runtime-notes.md:661-729`, with the request/priority shape
and staging-copy sequencing cross-checked against
`resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteStreaming.ush:8-43`
and `NaniteStreaming.usf:9-30`. The page format, slot stride, fallback map and
upload ring are our own; no reference identifier, shader text, struct or byte
layout was copied. The full provenance table is in
[strata-pages](/whale-website/strata-pages/) §8.
