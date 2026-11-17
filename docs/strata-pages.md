---
title: "Strata cluster page streaming"
---
# Strata cluster page streaming

Status: implemented, experimental. Last updated: 2026-11-03.
Scope: fixed-size cluster page payloads in `.kstrata`, a CPU virtual-to-physical
page table with a byte budget and LRU eviction, a per-frame staging ring, and a
paged cull path that reads draw records from resident pages. v2 adds a quantized
geometry blob per page that shares the same residency slot; this document covers
the cluster slot and the shared table, while
[strata-geometry-pages](/whale-website/strata-geometry-pages/) covers the geometry
format, quantization and page draw.

The plain `.kstrata` cluster table is still the resident hierarchy. Pages are the
streaming tier. A cut always reads the resident hierarchy; a draw record is read
from the physical pool only when its page is resident. When it is not, the
cluster resolves to the nearest ancestor whose page is resident, so the cut
gets coarser but never leaves a hole. The same slot decides whether the page's
geometry blob is resident.

## 1. Page format (`.kstrata` v2)

`kStrataMinor` is 2. v1 and v0 products are rejected with `legacy Strata
product; recook to write geometry pages` because `StrataPage` changed from 88
to 128 bytes and the header's last `u64` became the geometry-section offset.
The header stays 128 bytes.

### 1.1 Page directory record (128 bytes)

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 4 | `first_cluster` | first record in the cluster table |
| 4 | 4 | `cluster_count` | 1..`clusters_per_page` |
| 8 | 4 | `level` | highest source LOD in the page |
| 12 | 4 | `flags` | bit 0 = root page (contains a DAG root) |
| 16 | 4 | `first_index` | union of the page's source index ranges (flat fallback) |
| 20 | 4 | `index_count` | `max(first_index+count) - first_index` |
| 24 | 4 | `material_first` | lowest material index in the page |
| 28 | 4 | `material_count` | contiguous material range length |
| 32 | 12 | `bounds_min` | `f32[3]`, union of cluster AABBs |
| 44 | 12 | `bounds_max` | `f32[3]` |
| 56 | 4 | `max_error` | largest world-space cluster error |
| 60 | 4 | `page_id` | deterministic virtual id; equals the page index |
| 64 | 8 | `page_offset` | cluster-slot byte offset; `page_id * page_stride` |
| 72 | 4 | `page_stride` | fixed cluster-slot size |
| 76 | 4 | `page_capacity` | `clusters_per_page` used for the slot |
| 80 | 4 | `content_hash` | hash of the cluster slot |
| 84 | 4 | `reserved` | zero |
| 88 | 8 | `geometry_offset` | relative to the geometry data base (v2) |
| 96 | 4 | `geometry_bytes` | padded blob size |
| 100 | 4 | `geometry_vertex_count` | |
| 104 | 4 | `geometry_index_count` | |
| 108 | 4 | `geometry_flags` | index/position width bits |
| 112 | 4 | `geometry_hash` | blob hash |
| 116 | 4 | `geometry_alignment` | 16 |
| 120 | 4 | `reserved2` | zero |

The builder fills these fields in `finalize_strata_pages()`; page ids are the
page index, so two builds of the same mesh produce identical ids, payloads and
file bytes. `finalize_strata_geometry()` fills the geometry fields.

### 1.2 Payload section

The payload section follows the child list, 16-byte aligned. It is
`page_count * page_stride` bytes with no trailing slack:

```text
stride = align_up(16 + clusters_per_page * 88, 256)
page slot = [StrataPageHeader 16 B][cluster records N * 88 B][zero padding]
StrataPageHeader = {page_id, first_cluster, cluster_count, flags}
```

With the default 64-cluster page the stride is 5888 bytes (23 x 256); with a
16-cluster page it is 1536 bytes. Each slot is self-describing, so the shader
can recover `first_cluster` without a second table. Payload records are copies
of `StrataAsset::clusters` with `cluster.page` already set by the preview pass.

The whole-file payload hash covers the page section and the v2 geometry
section. `parse_strata()` also cross-checks:

- page ranges tile the cluster table in order;
- `page_id`, `page_offset`, `page_stride`, `page_capacity` and `flags` agree
  with the directory and the format constants;
- every slot header agrees with its directory record;
- every payload record is byte-identical to `clusters[first_cluster + local]`;
- `content_hash` matches the slot bytes;
- every geometry directory record agrees with its page and its blob header,
  blobs are contiguous and 16-aligned, indices stay inside the page vertex
  array, and the geometry blob hash matches.

A single flipped byte in either a page record or either payload is rejected.

### 1.3 Deterministic page ids

`page_id` is the page index, not a content hash. The payload carries
`content_hash` for corruption detection, while residency code can index the
page table directly. The partition is deterministic because the builder already
appends clusters in level/submesh/index order; page boundaries are every
`clusters_per_page` records.

## 2. CPU residency

`engine/renderer/strata/StrataPageTable.{h,cpp}` is RHI-free and owns:

| State | Meaning |
|---|---|
| `page_table_` | one `u32` per virtual page: physical slot + 1, zero = unmapped |
| `slots_` | one page id per physical slot, or none |
| `entries_` | per-page residency, slot, `last_used_frame`, queued flag |
| `fallback_` | one `u32` per cluster: nearest resident ancestor or `0xFFFFFFFF` |
| `stream_in_`, `stream_out_` | per-update request lists |

### 2.1 Root tier

Pages with `kStrataPageFlagRoot` are pinned. A page is a root page when it
contains a cluster with `parent == kStrataNoParent`. Configuration fails when
the slot/byte budget cannot hold every root page, so a valid table always has a
resident point for every DAG root. The fallback walk can therefore terminate;
`unmapped_clusters` is expected to stay zero.

### 2.2 Budget and selection

`configure(pages, clusters, slot_capacity, byte_budget)` derives the effective
slot count as:

```text
slot_cost = page_stride + geometry_stride        (geometry_stride = 0 without v2 geometry)
slots     = min(slot_capacity, byte_budget / slot_cost, page_count)
```

The optional geometry-directory overload makes both payloads share one slot, so
a resident page always has its cluster records and its quantized blob. The
root tier, camera priority, LRU eviction and `resize()` use the combined
`slot_cost`; there is no second residency policy.

Every update fills the wanted set in this order:

1. all root pages;
2. pages requested by the caller — since the GPU cut writes streaming requests
   (below), the cut's own missing-page list arrives here;
3. the nearest remaining pages by camera distance, where distance is
   `max(length(eye - page_center) - page_radius, 0)` with page id as the
   deterministic tie-break.

If requested pages exceed the pool, the overflow rank is **severity-first**:
each request carries the LOD gap its resident fallback papered over (own cluster
level minus the fallback ancestor's level, packed into the request word), and
the deepest gap wins with camera distance as the tie-break. A missing finer
level projects a larger screen error than its distance alone suggests — a page
whose fallback is five levels coarser is a bigger visual regression than an
equally near page whose fallback is one level off. An empty severity span
restores the legacy distance-only rank. Resident pages outside the wanted set
are uninstalled and reported in `stream_out`; wanted pages without a slot are
queued in `stream_in`.

`last_used_frame` is touched for every wanted page. Eviction sorts the leaving
pages by `(last_used_frame, page_id)`, so the oldest streamed page leaves first.
`resize()` applies a new slot/byte budget, evicts non-root residents LRU until
the new capacity fits, and compacts the physical slot map. Root pages still have
to fit; otherwise the call fails and leaves the old table intact.

### 2.3 Conservative fallback

`fallback_cluster(i)` returns `i` when `clusters[i].page` is resident. Otherwise
it walks `parent` links (bounded to 64) until it reaches a resident page and
returns that ancestor. Because all roots are pinned, this always resolves. The
GPU path uses the same per-cluster map in `page_fallback`. `mark_first_draw()`
uses a one-bit-per-cluster atomic mask so several selected clusters that fall
back to the same ancestor draw it once.

## 3. GPU publication and cull path

`engine/renderer/strata/StrataPageStreamer.{h,cpp}` publishes the table:

| Buffer | Size | Use |
|---|---|---|
| page table | `page_count * 4` | virtual page -> slot + 1 |
| page pool | `slot_capacity * page_stride` | header + resident cluster records; sized for the largest slot count `resize()` may use |
| geometry pool (v2) | `slot_capacity * geometry_stride` | fixed-stride quantized blob per resident slot |
| geometry index bases (v2) | `cluster_count * 4` | page-local index run start per cluster |
| fallback | `cluster_count * 4` | cluster -> resident ancestor |
| drawn bits | `ceil(cluster_count / 32) * 4` | fallback dedupe |
| staging ring | `table + fallback + uploads * (page_stride + geometry_stride)` | one slot per frame in flight |

`record()` waits only on the frame fence of its staging slot. If that slot is
still in flight the call returns false and the previous table stays bound for
one more frame; queued pages retry. Otherwise it packs root pages that have not
been uploaded yet, then queued pages, writes the page table and fallback map,
and records transfer copies with barriers. `mark_resident()` publishes a page
only after its payload copy was recorded, so the shader never sees a slot before
its data. `flush_uploads()` is the startup/test path; it submits and waits until
every resident or queued page has a payload.

`shaders/glsl/strata_cull.comp` now binds:

| Binding | Resource |
|---:|---|
| 8 | page table |
| 9 | page pool (4-word header + 22-word cluster records) |
| 10 | fallback map |
| 11 | drawn bits |

The uniform block adds `uvec4 pages = {enabled, virtual_pages, clusters_per_page,
slot_words}`. The resident hierarchy (`binding 1`) still drives cut decisions,
parent error and material filtering. `read_draw_cluster()` reads the draw
record from the resident slot; `resolve_draw_cluster()` applies the fallback map
before the HZB test, so occlusion tests the geometry that is actually submitted.
The rejected/repair list stores the resolved cluster index. The non-paged path is
unchanged: `pages.x == 0` returns `clusters[index]` and skips fallback/dedupe.

## 4. Flags and debug

```text
--strata-pages              enable page streaming (implies --strata)
--strata-pages-budget MB    per-culler physical pool budget (default 16 MiB)
--strata-pages-debug        log residency once every 30 frames
--strata-geometry-pages     also stream quantized geometry blobs
--strata-geometry-budget MB combined cluster+geometry slot budget (default 256 MiB)
```

The census line printed at `--strata-census-frame` adds:

```text
page census: virtual N, resident N, root N, slots N, bytes X/Y,
             stream-in N, stream-out N, evicted N,
             fallback clusters N, unmapped N,
             geometry tiers N, resident geometry bytes N, cluster page hits F
```

`cluster page hits` is the fraction of clusters whose own page is resident:
`(cluster_count - fallback_clusters) / cluster_count`, summed per culler.

The byte denominator is the effective slot capacity (`effective_slots * page_stride`), not the
requested byte budget. The recorded samples below predate that fix and show the requested budget.

The budget is per culler because the sample still creates one culler per draw
item. On a device without compute the sample never builds cullers and uses the
plain mesh path. If the page budget cannot pin the root tier, the culler logs
the reason and falls back to the flat cluster path; it does not silently drop
geometry.

## 5. Tests

`tests/unit/asset/test_strata.cpp`:

| Test | Assertion |
|---|---|
| `strata_page_payload_round_trips_and_ids_are_deterministic` | two builds produce identical page records, payload and encoded bytes; page ids/strides/offsets are stable; slot headers and records match the cluster table; directory and payload corruption are rejected |
| `strata_page_headers_cover_cluster_index_and_material_ranges` | every page's index, material, level and error fields equal the union of its clusters; every cluster belongs to exactly one page |

`tests/unit/renderer/test_strata_pages.cpp`:

| Test | Assertion |
|---|---|
| `strata_pages_table_root_tier_is_pinned_and_deterministic` | roots are resident in slot order; two tables have identical page/fallback maps; fallback reaches a resident ancestor |
| `strata_pages_camera_priority_prefers_nearer_pages` | the nearest streamed page enters, the previous one leaves, and an explicit cut request outranks distance |
| `strata_pages_lru_eviction_honours_the_byte_budget` | effective slots follow the byte budget; LRU evicts the oldest streamed page; shrinking to the root tier clears streamed slots; growing reassigns compact slots |
| `strata_pages_unmapped_falls_back_to_a_resident_ancestor` | with one slot every cluster resolves to a resident root; streaming one page moves the fallback to that level; no cluster is unmapped |
| `strata_pages_page_table_hides_queued_pages_until_installed` | a queued page owns a slot but the shader table stays zero until `mark_resident` |
| `strata_pages_configuration_rejects_an_undersized_root_tier` | a budget below the root tier fails configuration |
| `strata_pages_geometry_slots_share_the_residency_budget` | slot cost includes the geometry stride; root-tier rejection, shrink/grow and fallback keep both payloads together |

`tests/unit/renderer/test_strata_pages_gpu.cpp` (validation enabled by the GPU
fixture):

| Test | Assertion |
|---|---|
| `strata_pages_gpu_page_table_matches_cpu_after_streaming` | GPU page table equals the CPU table after the first staged frame and after `flush_uploads`; every page becomes resident |
| `strata_pages_gpu_table_publishes_over_three_frames` | a 3-slot ring with a small upload budget publishes new resident pages on each of three frames; the table grows monotonically and `flush_uploads` completes it |
| `strata_pages_gpu_draws_match_the_flat_path_when_all_pages_resident` | the paged and flat cullers select the same cluster set and the same indexed indirect records |
| `strata_pages_gpu_falls_back_to_resident_ancestors` | with only root pages resident, the GPU draw set equals the unique CPU fallback set for the cut; no double draws and no unmapped clusters |
| `strata_pages_gpu_budget_shrink_keeps_a_valid_table` | shrinking to the root tier produces a valid 1:1 CPU/GPU table and the next dispatch validates clean |

Passing run on the reference machine (Intel UHD, Vulkan 1.3):

```text
whale_tests --filter strata
57 test(s) executed, 0 failure(s)

whale_tests --filter pages
17 test(s) executed, 0 failure(s)
```

Shader validation matrix (`glslangValidator -V`, include `shaders/glsl/include`):

| Shader | vulkan1.1 | vulkan1.2 | vulkan1.3 |
|---|---|---|---|
| `strata_cull.comp` | pass | pass | pass |
| `strata_hzb_build.comp` | pass | pass | pass |

## 6. Capture and cost

Courtyard, 1280x720, deferred, validation on:

```powershell
whale_pbr --courtyard --strata --strata-pages --strata-pages-budget 1 `
        --strata-pages-debug --strata-census-frame 3 --deferred `
        --headless --deterministic --frames 6 --width 1280 --height 720 `
        --validation --dump-frame strata-pages.png
```

Observed:

```text
Strata clusters fill the deferred GBuffer
cut census: pre-repair rejected 0, repaired 0, final visible 30 of 132
page census: virtual 4, resident 4, root 4, slots 4, bytes 23552/4194304,
             stream-in 0, stream-out 0, evicted 0, fallback clusters 0, unmapped 0
rendered 6 frames in 0.76s; capture staged; 0 validation errors
golden vs --strata without pages: 1280x720, 0 bad pixels / 921600,
             max delta 0, MAE 0.000000, SSIM 1.000000
```

Combined with occlusion at 640x360:

```text
--strata-hzb --strata-pages (5 frames, validation on)
HZB build pass recorded (half-res mip 0); repair on
cut census: final visible 30 of 132
page census: virtual 4, resident 4, root 4, slots 4, 0 stream traffic
0 validation errors
```

The 1M-triangle synthetic grid at 640x360, validation on:

```text
page census: virtual 309, resident 309, root 309, slots 309,
             bytes 1819392/478150656, stream-in 0, stream-out 0,
             evicted 0, fallback clusters 0, unmapped 0
```

Both sample scenes are single-LOD meshes, so every cluster is a DAG root and
every page is pinned. The captures prove the paged shader/table path is active,
validation-clean and draw-identical; they do not exercise eviction. Eviction,
camera priority and fallback are exercised by the multi-LOD grid in the tests
above.

Per-frame publication cost is linear in table size and uploads:

```text
page table copy   = 4 * page_count bytes
fallback copy     = 4 * cluster_count bytes
page payload copy = uploaded_pages * align_up(16 + clusters_per_page*88, 256)
```

At the default 64-cluster page, one payload copy is 5888 bytes. A 16,192-cluster
1M-triangle mesh has 253 pages, so the per-frame table/fallback publication is
1,012 + 64,768 bytes plus at most 8 x 5888 bytes of payload while streaming.
The table copy and fallback copy happen every frame; payload copies only for
newly resident pages.

## 7. Limits and remaining work

- **Single-LOD assets pin every page.** Our DAG links existing LOD levels; a
  mesh with one LOD has no coarser cluster, so the only conservative fallback is
  the page itself. All pages are roots and the budget cannot evict. Multi-LOD
  cooked meshes and the multi-LOD test grid stream normally.
- **Geometry has a v2 tier.** A page carries its cluster records and its
  quantized vertex/index blob in the same resident slot; the flat `.kmesh` path
  remains the fallback for deferred, skinned, VTEX, alpha-masked and bindless
  draws. See [strata-geometry-pages](/whale-website/strata-geometry-pages/).
- **No relative encoding or fixups.** Payload records are absolute copies; a
  page never references data in another page.
- **GPU request buffer with packed severity.** The cut writes one packed word
  per missing page — `(LOD gap << 26) | page` — into a capped request buffer;
  the host merge (`strata_page_requests_merge`) sanitises, deduplicates keeping
  the worst gap, orders severity-first, and hands both lists to `update()`.
  Severity is the fallback's level gap, our analog of the reference streaming
  manager's threshold-over-projected-edge ratio. Remaining limits: the gap says
  nothing about which instance missed (per-instance severity is future work),
  the list is per-culler like the pool below, and pages above 2^26 drop as
  corrupt.
- **Per-culler pool.** The sample creates one culler per draw item, so each has
  its own page table and budget. A shared mesh-level pool is the next scaling
  step. `resize()` can shrink and grow back up to the slot capacity passed to
  `configure()`; growing the pool past that cap requires recreating the culler
  and its streamer buffers.
- **No async transcode.** Payload copies run on the graphics queue through the
  staging ring. An async-compute transcode path is future work.
- **No visibility buffer.** Indirect indexed draws over `.kmesh` ranges remain
  the raster path.

## 8. Sources read

Two-room split: used. The implementer read our Room A notes and public/engine
references for technique only. No reference code, shader text, identifiers,
comments or byte layout was copied; names are our own (`Strata`, page, resident,
slot, fallback).

| Path:line | Fact used | Implementation consequence |
|---|---|---|
| `docs/design/strata-builder-notes.md:502-610` | page byte/cluster budgets, deterministic mip-first ordering, root vs streaming storage, relative encoding/fixups | fixed slot budgets, deterministic page ids, root-tier pinning; absolute payloads only |
| `docs/design/strata-runtime-notes.md:661-729` | page sizes/addressing, request/count readback, upload ordering, small buffer patches | CPU page table, count-in-request style stream queues, staging publication; no GPU request buffer yet |
| `docs/design/strata-runtime-notes.md:790-839` | buffer set, per-frame upload pass, indirect encoding | page table/pool/fallback buffers, one upload pass before cull |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteStreaming.ush:8-43` | request record carries resource/range key and packed priority; count is stored in the first record | camera priority and per-frame request list are CPU-side; no struct/layout reused |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteStreaming.ush:19-48` | `"const uint UIntPriority = clamp((PriorityCategory << 30) \| (asuint(Priority) >> 2), MinPriority, NANITE_MAX_PRIORITY_BEFORE_PARENTS);"` — each GPU-side streaming request packs a 2-bit view category above a compressed float priority in one word | our request word packs the fallback LOD gap in the high bits above the page id: severity travels with the request instead of being re-derived host-side |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteClusterCulling.usf:253-275` | `"if( ProjectedEdgeScales.x <= Threshold ) { Priority = Threshold / ProjectedEdgeScales.x; }"` — a request's priority is how much finer the wanted level is than what is resident | our analog is the fallback level gap: the distance between the cluster's own level and the ancestor that is actually resident, recorded exactly where the cut resolves the miss |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteStreaming.usf:9-30` | clear count, then copy request data | stream-in/out lists are cleared and rebuilt per update; staging copies use our own layout |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/meshletcodec.cpp:359-420,898-1015` | meshlet encode/decode bound checks inform the geometry-page decode contract | v2 page blobs are our own fixed-offset vertex/index format; no codec bytes or identifiers reused |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/clusterizer.cpp` (read for cluster cap/partition context) | 128-triangle/64-vertex leaf caps | already used by the existing builder; unchanged here |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_streaming_inc.glsl:1-24` | Godot's streaming include is texture-feedback only | no geometry-residency analogue; we did not borrow it |

Our own contracts:

| Path:line | Fact |
|---|---|
| `engine/asset/include/whale/asset/StrataFormat.h:27-120` | page constants, record, header and `finalize_strata_pages` |
| `engine/asset/src/StrataFormat.cpp:81-260` | deterministic page packing and payload hash |
| `engine/asset/src/StrataFormat.cpp:300-470` | directory/payload validation |
| `engine/renderer/strata/StrataPageTable.h:24-132` | residency API and stats |
| `engine/renderer/strata/StrataPageTable.cpp:45-340` | root pinning, budget, LRU, fallback |
| `engine/renderer/strata/StrataPageStreamer.cpp:31-250` | staging ring, fences, page-table publication |
| `shaders/glsl/strata_cull.comp:59-95,105-190,300-430` | page bindings, page record load, fallback, dedupe, indirect append |
