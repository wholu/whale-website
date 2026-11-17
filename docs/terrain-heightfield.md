---
title: "Terrain heightfield (world-scale paging + LOD)"
---
# Terrain heightfield (world-scale paging + LOD)

Status: implemented in the `terrain-heightfield` lane on top of `71e9db3`, with the
asynchronous provider stream added in the `terrain-async-pages` lane.

Scope: replace the single dense renderer height grid with fixed-size height pages, a bounded
page cache, a screen-error quadtree, crack-free page stitching, and one height/normal sampler
shared by rendering, collision and navigation. The editor authoring component is extended with
a bridge to the same paged field; no second terrain component is introduced. The
`terrain-async-pages` lane adds an authoritative page provider, a bounded worker queue with
deterministic commit order, frame-budgeted residency commits and dirty-page write-back.

## Page format

The runtime type is `whale::terrain::PagedHeightfield`
(`engine/core/include/whale/terrain/PagedHeightfield.h`,
`engine/core/src/PagedHeightfield.cpp`). `whale::renderer::Heightfield` is an alias for it, so
existing renderer call sites keep the existing component name.

| Item | Value |
|---|---|
| Quads per page | 64 x 64 (fixed) |
| Samples per page | 65 x 65 = 4,225 |
| Height precision | IEEE `f32`, metres above `HeightfieldCreateInfo::origin.y` |
| Page spacing at level `L` | `base_spacing * 2^L` |
| Encoded page | 52-byte header + 4,225 x `f32` = **16,952 bytes** |
| Header magic / version | `0x504C4845` (`EHLP` little-endian) / `u16` version 1 |
| Page id | `PageKey { level, page_x, page_z }` |
| Page bounds | `origin_x`, `origin_z`, `size_meters`, plus min/max sample height |
| Content hash | 64-bit FNV-1a over the id, spacing/bounds, height range and all page samples |
| Decode validation | exact byte count, magic, version, fixed quads, recomputed content hash |

Encoding is little-endian and field-by-field; `HeightPage::encode()` is deterministic for a
fixed `HeightPage`. `PagedHeightfield::serialize()` wraps the encoded pages in a versioned
heightfield blob, and `deserialize()` rebuilds the page table, content hashes and residency.
`encode_page()` / `decode_page()` expose one page at a time for streaming tests and tools.

`engine/editor/src/Landscape.cpp` now serializes `LandscapeComponent` heights in that page
format (component format version 2). Version-1 dense `u16` payloads are still accepted on load.

## Page provider and file layout

`whale::terrain::PageProvider`
(`engine/core/include/whale/terrain/PageProvider.h`) is the backing-store seam:

```cpp
bool read_page(const PageKey& key, std::vector<u8>& out);   // encoded page bytes
bool write_page(const PageKey& key, std::span<const u8> bytes);
bool writable() const noexcept;
```

`FileSystemPageProvider` uses one file per page key with a locale-independent name:

```
<root>/page_l<level>_x<page_x>_z<page_z>.ehpage
```

The file body is exactly `HeightPage::encode()`; magic, version and the FNV-1a content hash
are the existing page codec, so there is no second serialization format. Writes decode and
verify the payload before touching the disk, write to a sibling temporary file, flush, and
rename it onto the final name. `PagedHeightfield::attach_page_provider(provider, true)` makes
the provider authoritative: it clears the in-memory table and pins the root page. A missing
root synthesises a deterministic zero-height root so a misconfigured provider degrades to flat
terrain rather than holes. Pages decoded from the provider live only in the bounded resident
set; `store_` now holds generated and edited pages, not the authoritative world.

## Page hierarchy, residency and fallback

A base page covers 64 quads. A level-`L` page covers `2^L x 2^L` base pages and samples every
`2^L` base cells, so its sample count is unchanged. Levels continue until one page covers the
whole terrain. The coarsest page is pinned by default; it is the last-resort ancestor.

`PagedHeightfield` keeps two stores:

- `store_`: every encoded page, keyed by `PageKey`. This is the page table / backing store.
- `resident_`: a bounded decoded working set with an LRU list (`lru_`, front = oldest).
  `resident_bytes()` counts the encoded page size; `set_page_budget` evicts oldest non-root
  pages until the budget is met.

`ensure_resident(key)` decodes one page and evicts LRU pages first. `prefetch(keys, budget)`
loads a bounded list for a frame. `evict_page` refuses the pinned root. `sample_page(x, z)`
walks level 0 upward and uses the **finest resident page**; if the finest page is not resident
it uses the nearest resident ancestor and reports `coarse = true`. It never invents a hole.
If no page is resident (only possible with `pin_root=false` and an over-evicted cache), the
sample is invalid and callers treat it as a miss.

The default resident budget is 128 MiB. A 1 km / 512-sample terrain has 64 base pages plus
mips, about 1.5 MiB encoded, so it stays fully resident while tests can set a smaller budget
to exercise LRU eviction and fallback.

## Asynchronous decode and commit

`whale::terrain::AsyncPageStreamer`
(`engine/core/include/whale/terrain/PageStreamer.h`,
`engine/core/src/PageStreamer.cpp`) owns a bounded worker queue behind the provider:

| Rule | Behaviour |
|---|---|
| Worker access | Workers call only `PageProvider::read_page` and `HeightPage::decode`. They never touch `PagedHeightfield`, so no sampling path can observe a half-installed page. |
| Admission | `max_in_flight` caps queued + decoding requests. A duplicate key is rejected and counted, not queued twice. |
| Completion order | Every request gets a monotonic sequence. Results are stored by sequence and `commit()` installs the contiguous prefix in issue order, regardless of which worker finished first. |
| Cancellation | `cancel_outside(active_keys)` removes queued requests and marks in-flight ones. A cancelled sequence gets a placeholder so it can never block a later commit. `Landscape::select_lod_nodes` calls it with the current node set, so a page that leaves the view stops consuming work. |
| Commit | `commit(budget)` decodes nothing on the main thread; it only moves already-decoded pages into `PagedHeightfield::install_page`, which evicts LRU pages and updates the resident set. Sampling sees the old set or the complete new page. |
| Budgets | Defaults: 2 workers, 64 in-flight, 96 requests and 32 commits per call; `LandscapeLodSettings::max_page_commits` defaults to 16. Callers may lower a per-frame budget but the streamer clamps to its hard cap. |

`PagedHeightfield::lod_page_info` gives the quadtree deterministic bounds without reading the
provider: it uses a cached page header when available and otherwise synthesises origin/size
from the key and the nearest resident ancestor's height range. A missing page is still emitted
as a draw node and counted in `page_fallbacks`; its samples come from the nearest resident
ancestor until the commit lands.

## Save and edit write-back

`PagedHeightfield::set_sample` (and the mip rebuild it triggers) marks every written page dirty
in `dirty_pages_`. `write_dirty_pages(provider, budget)` writes at most `budget` dirty pages in
`PageKey` order and clears each entry only after a verified write. `write_all_pages` provides a
cursor-based full save for an initial cook; its optional `failed` out-parameter distinguishes a
completed sweep from a provider write failure, so a caller looping on a zero batch cannot silently
truncate the save. Both run on the main thread; the renderer does not
start a background save implicitly. The round-trip and crash-safety tests build a field, edit
one sample, flush through a filesystem provider, re-attach a fresh field and compare samples.

## LOD rule

`renderer::Landscape::select_lod_nodes` walks the page quadtree from the single root page:

```
sample_spacing = base_spacing * 2^level
height_range   = page.max_height - page.min_height
geometric_err  = max(sample_spacing * 0.5, height_range * 0.02)
screen_error   = geometric_err * viewport_height
                 / (2 * tan(vertical_fov / 2) * max(distance_to_node, 1))
```

The node is refined into four children while `screen_error > max_screen_error_px` and a child
page exists. `max_screen_error_px` defaults to 2 px. Refinement stops early and emits the
current (coarser) node when either budget is reached:

| Budget | Default |
|---|---|
| `max_nodes` | 256 draw nodes per frame |
| `max_page_requests` | 96 page requests per frame |
| `max_page_commits` | 16 resident installs per frame |
| `max_screen_error_px` | 2.0 px |
| `viewport_height` | caller supplied (720 in the capture) |
| `min_level` | 0 (finest allowed) |

The result contains world bounds, page id, distance, projected screen error and whether the
page was resident. A node whose page could not be loaded within the request budget is still
emitted and counted in `page_fallbacks`; it samples through the resident ancestor. Requests go
through `AsyncPageStreamer` when a provider is attached and fall back to synchronous
`ensure_resident` otherwise.

## Crack-free stitching

Two mechanisms are used, both visible in `build_page_mesh`:

1. **Shared edge vertices.** Adjacent nodes at the same LOD sample the same world positions
   through `PagedHeightfield::sample_terrain`, and every page duplicates its border samples.
   The shared edge is therefore bit-identical at the same level.
2. **Skirts.** Every node mesh duplicates its 64-quad perimeter one vertex lower by
   `max(2 m, node_height_range)`. A finer neighbour can differ from a coarser one by at most
   the full height range over one coarse cell (a coarse edge interpolates between samples two
   base cells apart), so the skirt covers the T-junction from both sides. The test
   `terrain_lod_meshes_stitch_without_holes` checks same-LOD exactness and that every fine edge
   vertex lies within the coarse skirt depth.

The per-page vertex layout is 65 x 65 main vertices plus `4 * 64 = 256` skirt vertices, and
`64 * 64 * 2 + 4 * 64 * 2 = 8,704` triangles, matching the existing `TerrainVertex` contract.

## Sampling contract

Rendering, collision and navigation use this path only:

```cpp
terrain::TerrainSample Landscape::sample_terrain(f32 world_x, f32 world_z) const;
f32                    Landscape::height_at(f32 world_x, f32 world_z) const;   // sample_terrain().height
Vec3                   Landscape::normal_at(f32 world_x, f32 world_z) const;   // sample_terrain().normal
std::optional<terrain::TerrainRayHit>
terrain::raycast_heightfield(const PagedHeightfield&, Vec3 origin, Vec3 direction, f32 max_distance);
f32 terrain::navigation_height_at(const PagedHeightfield&, f32 x, f32 z);
Vec3 terrain::navigation_normal_at(const PagedHeightfield&, f32 x, f32 z);
```

`sample_terrain` selects the finest resident page, bilinearly interpolates with the same
`u/v` weights at every level, and central-differences the height with
`eps = max(base_spacing * 0.5, 0.01)`. `build_page_mesh` writes exactly those heights and
normals into `TerrainVertex`; the GPU consumes the vertex buffer without a second height
formula. The CPU/GPU parity contract is therefore: for every drawn vertex, the uploaded
position and normal match `sample_terrain` within `1e-4 m` and `1e-3` respectively (only
float-rounding of the copy).

`raycast_heightfield` clips the ray to the heightfield AABB, marches at `max(2 * spacing, 0.25 m)`
and bisects 32 times. Public sampler and raycast entry points reject non-finite grid/world
coordinates, directions, origins and distances; `sample()`/`sample_height()` return `0`,
`sample_page()`/`sample_terrain()` return an invalid sample, and `raycast_heightfield` returns
`std::nullopt`. `page_key_for_world()` maps non-finite coordinates to the first page of the
requested level instead of casting NaN/Inf to an integer. `navigation_height_at` is a named
wrapper over the same sampler, so nav ground probes cannot drift from the rendered surface.
`tests/unit/navigation/test_navigation.cpp` builds a Recast navmesh from those same samples and
compares `poly_height` against the sampler.

## Budget and evidence

`renderer::LandscapeBudget` checks both geometry and page data:

| Budget | Limit |
|---|---:|
| Visible page nodes / draws | 256 (`max_visible_chunks` remains the fallback count) |
| Terrain triangles | 900,000 |
| Page requests per frame | 96 |
| Resident page bytes | 256 MiB |
| Resident pages | 16,384 |
| Foliage instances | 50,000 |
| CPU cull (test guard) | 16 ms |

Tests:

```
whale_tests --filter landscape
whale_tests --filter terrain
whale_tests --filter nav
```

Renderer coverage (`tests/unit/renderer/test_landscape.cpp`): page encode/decode and content
hash determinism, LRU residency and budget eviction, missing-page ancestor fallback, quadtree
screen error and node/page budgets, same-LOD and mixed-LOD stitching, deterministic sampling,
mesh/sampler parity, collision/nav shared sampling, and budget overflow rejection. The
`terrain-async-pages` lane adds:

- `terrain_provider_round_trip_and_page_layout`: deterministic file names, full read-back,
  header validation before write, and codec rejection of a corrupted payload.
- `terrain_async_commit_order_is_deterministic`: a barrier provider forces out-of-order reads;
  commits still follow request sequence.
- `terrain_async_cancel_drops_queued_and_inflight`: queued and in-flight pages are dropped and
  never installed.
- `terrain_async_request_and_commit_budget_caps`: in-flight admission and commit batches obey
  their caps.
- `terrain_async_sampling_is_deterministic_before_and_after_install`: the pre-commit sample is
  a valid coarse ancestor and the post-commit sample exactly matches the source height.
- `terrain_async_missing_page_falls_back_to_resident_ancestor` and
  `terrain_async_no_page_file_falls_back_to_zero_root`: a missing page or an empty provider
  yields a valid fallback surface.
- `terrain_provider_dirty_write_back_and_crash_safe_rename`: budgeted dirty writes, save/load
  round trip, and no leftover temporary file after a rewrite.
- `landscape_async_prefetch_drives_bounded_page_requests`: the quadtree drives bounded
  requests/commits and converges with zero fallbacks.

Editor coverage adds the authoring bridge (`to_paged_heightfield` / `from_paged_heightfield`).
Navigation coverage builds a navmesh from paged terrain samples and checks nav height probes.

Capture (1280x720, validation on):

```
build/windows-x64/bin/whale_landscape.exe --frames 3 --width 1280 --height 720 \
  --page-dir <temp>/pages --dump-frame docs/screenshots/terrain-async-pages.png
```

The `--page-dir` switch writes the demo through the filesystem provider, attaches it as the
authoritative backing store, then warms the async stream before the first rendered frame. The
committed 1280x720 image was captured from a 2 km terrain (32 x 32 chunks, page grid 16 x 16)
with validation enabled:

```
provider pages     341 written
stored pages       0       (provider is authoritative; no in-memory table)
resident pages     65
resident bytes     1,101,880
page requests      0       (final frame; all selected pages resident)
page fallbacks     0
max LOD level      1
quadtree nodes     64
terrain triangles  557,056
foliage            50,000 instances / 2,088 visible
draws              68
CPU cull           0.026 ms
async requests     141
async commits      141
async cancelled    0
async failed       0
async pending      0
commit total       7.793 ms across 141 installs (last batch 0.003 ms)
max decode         1.085 ms
budget             ok
Vulkan validation  enabled, zero VUIDs
```

`whale_landscape` enables Vulkan validation by default in debug builds; the capture run exits
zero only when the budget check passes.

## Risks and limits

- The filesystem provider stores one uncompressed `.ehpage` file per key. A continent-scale
  pack needs a container or compression layer behind the same `PageProvider` interface; the
  current layout is already deterministic and hash-verified, but `page_count()` scans the
  directory and is a tooling path, not a frame path.
- Async commit is deliberately in sequence order. A slow provider read at the head of the
  queue delays every later commit for that frame (head-of-line blocking). The in-flight cap,
  per-frame commit budget and cancellation bound the exposure; there is no out-of-order
  completion path.
- Dirty pages are written on the main thread and the caller owns the write budget. A save
  larger than one budget must call `write_dirty_pages` again; there is no background save
  queue yet.
- Provider-decoded pages live only in the resident set. A page evicted by the LRU budget is
  re-read from the provider on the next request; there is no second encoded cache.
- A missing page, including the root, is not an error: the sampler uses the nearest resident
  ancestor and an empty provider synthesises a zero-height root. Callers that need to detect a
  misconfigured source should check provider reads or `PageStreamStats::failures`.
- The quadtree recurses on whole pages. A page is the minimum LOD granularity, so extremely
  large view distances should increase page resolution rather than shrink the page size.
- Skirts hide T-junction cracks but do not remove the extra overdraw. Shared edge vertices
  make same-LOD seams exact; mixed-LOD seams rely on the skirt.
- The editor component still owns a dense authoring array. It serializes into pages and can
  hand a paged field to runtime systems; live editing of runtime resident pages is not wired.
- `navigation_height_at` is a sampling adapter, not a navmesh rebuild trigger. Terrain edits
  still need an explicit navmesh rebuild policy.
- `PagedHeightfield` remains single-writer on the main thread. Worker threads touch only the
  provider and decoded result storage; concurrent sampling during a commit is still not a
  supported pattern.

## Resources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/` was modified.
No code, shader text, serialized layout or comments were copied. UE-informed contracts were
reduced to behavior (page ids, bounds, hierarchy, LOD/stitch role) before implementation.

For the v2 `out_of_order_commit` option no further `resources/` file was read: it reuses the
behavior spec already recorded in `docs/mosaic.md` (streaming distinguishes urgent from slow
loads), applied to the terrain completion stamp. The deterministic barrier test
`terrain_async_commit_uses_completion_order_when_opted_in` verifies the contract; a short
wall-clock harness showed no stable gain because decode dominates that window.

| Path | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Classes/LandscapeComponent.h:447` | A landscape component exposes `ComponentSizeQuads`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Classes/LandscapeComponent.h:449-455` | `SubsectionSizeQuads + 1` must be a power of two and `NumSubsections` groups subsections; motivated a fixed power-of-two page and hierarchical page table. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Classes/LandscapeComponent.h:323-352` | Height data is a separate heightmap payload (`FHeightmapData`), confirming page-local height storage rather than one global array. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Private/Landscape.cpp:820` | LOD is clamped to `CeilLogTwo(SubsectionSizeQuads + 1) - 1`; our level count stops when one page covers the terrain. |
| `resources/UnrealEngine/Engine/Shaders/Private/Landscape/LandscapeCommon.ush:26-40` | Packed heights use `[0, 2^16-1]`, but interpolate the packed value rather than the truncated integer; our f32 page samples keep interpolation exact. |
| `resources/UnrealEngine/Engine/Shaders/Private/Landscape/LandscapeCulling.usf:25-26,65-68` | Culling data carries `HalfHeight` and `NeighborLODExtent` and inflates tile extent for neighbour LOD; motivated per-node bounds plus skirts at mixed LOD. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.cpp:40-76` | The debug mesh walks `map_depth x map_width` and emits cell edges from row-major height data. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.cpp:89-104` | Runtime faces index `map_width * d` and `+ map_width` for adjacent rows, confirming the row-major `z * width + x` page sample layout. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.cpp:144` | Bounds are `Vector3(map_width, max_height - min_height, map_depth).length()`; our page info caches min/max per page for LOD error and culling. |
| `resources/o3de/Gems/Terrain/Code/Source/TerrainRenderer/TerrainClipmapManager.h:37-61` | A clipmap stack is bounded (16 macro + 16 detail levels), has a clipmap size and a max render radius; motivated a bounded page hierarchy and per-frame budget. |
| `resources/o3de/Gems/Terrain/Code/Source/TerrainRenderer/TerrainMeshManager.h:56-58` | Terrain LOD switches at a first-LOD distance with a continuous-LOD distance; our screen-error rule replaces the distance switch but keeps per-frame budgeted selection. |
| `resources/o3de/Gems/Terrain/Code/Source/TerrainRenderer/TerrainMeshManager.cpp:237-247` | Sector LOD grids double both distance and grid meters per level; our page level uses spacing `base * 2^level` for the same geometric progression. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Private/Landscape.cpp:1902-1920` | A streaming proxy is a separate actor that resolves its parent landscape; motivated a provider seam that can be swapped independently of the resident field. |
| `resources/UnrealEngine/Engine/Source/Runtime/Landscape/Private/Landscape.cpp:1133-1165` | Component serialization validates loaded data and updates a saved hash on persistent save; motivated validating encoded pages before the atomic write and tracking dirty pages for write-back. |
| `docs/design/clean-room-policy.md:15-27` | Forbids copying code/headers/shaders/formats and requires behavior-level clean-room implementation; followed by writing independent code and citing only facts. |
| `docs/design/naming.md:9-41` | Forbidden feature names and the rule that UE source paths may appear only in references; this document uses the generic name "terrain heightfield". |
