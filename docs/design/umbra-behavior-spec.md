---
title: "Umbra behavior spec (room A)"
---
# Umbra behavior spec (room A)

Status: Room A notes, written before the implementation commit. This document records the
behaviour extracted from the read-only reference checkout. No code, identifier names, shader
formats, or comments below are copied; the implementation follows public clipmap and virtual
shadow-map descriptions and these invariants.

## Inputs

- One directional light with a travel direction (from the sun toward the scene).
- Camera position, forward/right/up basis, vertical FOV, aspect, near/far.
- World-space AABBs for shadow casters, plus a per-frame list of objects that moved.
- A physical page budget (default 1024 pages of 128x128 depth texels).
- Shadow distance (default 120 m), normal offset and constant depth bias.

## Outputs

- A page table mapping `(clipmap, level, page_x, page_y)` to a physical page slot.
- A frame plan: the pages that need depth rendering this frame, each with a light-space
  projection and a conservative caster frustum.
- Per-page state: physical slot, last requested frame, last rendered frame, confidence/age.
- Counters: requested pages, resident pages, cache hits, misses, invalidations, evictions,
  rendered pages, memory bytes, cache hit rate.
- A GPU table entry that a receiver shader can use to find a page and its state.

## Invariants

1. A virtual page key maps to at most one physical slot, and a physical slot holds at most
   one key. Reallocation of a key never leaves a duplicate reverse mapping.
2. Page coordinates are integers in a level-local grid. Layers and levels are power-of-two
   aligned so a coarse page covers an exact integer block of finer pages.
3. Clipmap level radius doubles per level. The implemented two clipmaps overlap at one
   resolution: near levels cover 0..16 m, far levels cover 16..128 m; level switching blends
   over a band, so the transition cannot pop.
4. Camera motion smaller than one page's world size must not change page keys.
5. A page is reused across frames only while its key stays requested, no moving caster
   intersects it, the light has not moved, and its age is below the maximum cache age.
6. A page older than the maximum cache age is marked invalid before sampling; it is then
   re-rendered rather than sampled stale. Confidence reaches zero at the age limit.
7. When the requested set exceeds the physical budget, the least-recently-requested resident
   page is evicted; ties break deterministically by slot index.
8. When Umbra is unsupported or disabled, the path returns the 2048^2 four-cascade CSM plan and
   allocates no pages. The CSM path is untouched pixel for pixel.
9. Page rendering and sampling use the same light-space projection for a level, so receiver
   depth and stored occluder depth are comparable. Page depth is clipped to [0, 1].
10. Sampling applies a normal offset scaled by the selected level's texel world size and a
    constant depth bias expressed in metres. PCF is 3x3 hardware comparisons in page space.
11. At a level boundary the receiver samples the finer level and the next level with a
    smoothstep weight over the last 15% of the finer level's range.

## Algorithm summary

- **Clipmap.** For each level, project the camera origin into light space, snap the XY origin
  to the finest page grid (so all levels stay aligned), and build an orthographic light view.
  The level square has extent `first_extent * 2^level`; its receiver range is half the extent.
- **Marking.** Project the camera receiver frustum corners into each level's light space and
  request every page whose square overlaps the projected bounds. This is conservative and
  deterministic; it avoids a GPU readback dependency in v1.
- **Allocation.** A hash map from page key to record plus a dense slot array. Free slots come
  from a free list; when it is empty, the LRU resident page is evicted.
- **Caching.** A requested page that is resident, not dirty, and younger than the age limit is
  a hit; it keeps its page and is sampled directly. A miss or stale/dirty page is rendered.
- **Invalidation.** Light direction change invalidates every page. A moved caster AABB is
  projected into each level and all pages overlapping it are marked dirty.
- **Rendering.** Each dirty page is cleared and rendered as one depth layer with geometry
  culled against the page's expanded light-space frustum.
- **Sampling.** Pick the level from camera distance, look up the page in a 4k-entry table,
  reject unmapped/stale entries, compare depth with a 3x3 kernel, and blend to the next level
  near boundaries.

## Budgets

- Default physical pool: 1024 pages x 128 x 128 x 4 B = 64 MiB, under the 256 MiB V1 cap.
- Maximum configured pool: 4096 pages = 256 MiB (the hard cap).
- Page table: 4096 entries packed in a 16 KiB uniform block.
- Page coordinates per level: 8 x 8, seven levels (three near, four far).

## Edge cases

- Degenerate light direction: `stable_up` falls back to a perpendicular axis.
- Camera outside all levels: no pages requested; the shader treats them as lit.
- Atlas creation failure or insufficient array layers: select CSM and log the reason.
- Requested page count above the pool: evict LRU, count evictions; never overcommit.
- A page that is dirty and also evicted in the same frame is counted as a miss.

## Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.cpp` | Level radius is `2^(level+1)` (line 179); each level snaps its light-space center to a per-level grid (lines 366-385) and expresses cross-frame panning as a whole number of pages (lines 405-409). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapClipmap.h` | Cost is paid per level across a first/last level range (lines 28-33); the clipmap keeps a per-light cache entry and per-level world center (lines 164-180). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h` | Page size is a fixed constant, the virtual address space is `page_size * level0_dim_pages`, and physical page addresses are 16 bits (lines 70-84). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.h` | A light cache key holds the light direction and first level (lines 136-145); rendered frame number and invalidation are explicit state (lines 122-124); per-level clipmap cache data includes page-space location and a view Z range (lines 83-90). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.cpp` | The physical page pool is bounded by a cvar and device limits (lines 178-203); an LRU allocation policy exists (lines 552-556, 3622); a maximum age since last request is passed to physical page management (lines 119, 3622-3627). |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionCommon.ush` | A failed page-table walk yields an invalid sample (lines 282-299); the receiver falls back to coarser clipmap levels when a finer page is missing (lines 318-368); the mapped physical address is reconstructed as `physical_page * page_size + (virtual_texel & page_mask)` (lines 354-359). |
| `resources/UnrealEngine/Engine/Shaders/Private/VirtualShadowMaps/VirtualShadowMapProjectionDirectional.ush` | Directional sampling chooses the finest mapped clipmap from the receiver position and scene depth (lines 38-70); the optimal slope bias is derived from the depth-slope UV and the sample offset (lines 16-36) and applied in texel space (lines 100-111). |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowDepthPixelShader.usf` | Depth-only shadow pixels write the device Z (line 103); the depth shader includes a Umbra page-access path when Umbra support is compiled (lines 31-35, 88-104). |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ShadowSetup.cpp` | Umbra clipmap projection uses the virtual maximum resolution (lines 1888-1889); culling bounds must be conservative when pages may be cached (lines 1914-1917); primitives are tracked as rendered so culling changes can invalidate pages (lines 3202-3207). |

The reference checkout was read read-only from `C:\Users\Niaow\whale\resources`; nothing under
`resources/` was modified, copied, or staged.
