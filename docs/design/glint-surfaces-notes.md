---
title: "Glint L2 surfaces: scene, surface cache, tracing, reflections"
---
# Glint L2 surfaces: scene, surface cache, tracing, reflections

Status: research notes. Base: `8295cbe`. Worktree:
`worktree/8d10cd/glint-surfaces-notes`. Read-only study of `resources/UnrealEngine`; no
implementation, no builds, no code copying.

Scope: the complete Lumen scene -> surface cache -> tracing -> reflection path, extracted as a
behavior spec with `path:line` citations, followed by a clean-room plan for **Glint L2**
(surface cache + screen traces) and an explicit defer list.

Naming: **Glint** is our GI system (`docs/design/clean-room-policy.md:36`). "Lumen" appears only in
citations and in descriptions of the reference behavior. The implementation plan in section 14 uses
Glint names only.

---

## 0. How to use this document

This is the Room A output defined by `docs/design/clean-room-policy.md` (rules 3 and 4):

- Room A (this document) reads the licensed source and records **inputs, outputs, invariants,
  budgets, edge cases, and citations**. It contains no code.
- Room B (the implementer) reads **only this document plus public references** and never opens
  `resources/UnrealEngine`. Every algorithm in section 14 must be justifiable from a public source
  or from first principles, not from "the reference did it this way".
- Section 14 deliberately chooses different data layouts and constants from the reference. Matching
  capability is the goal; matching bits is not.

Citations are `path:line` relative to
`resources/UnrealEngine/Engine/{Source/Runtime/Renderer/Private,Shaders/Private}`. When a claim is
an inference rather than a direct read, it is marked **(inference)**.

---

## 1. Inventory

Read in full or in the cited regions; ~40 C++ files and ~25 shaders.

| Group | Files | Role |
|---|---|---|
| Constants / entry | `Lumen.h` | page sizes, res levels, distance buckets, feature switches |
| Scene database | `LumenSceneData.h`, `LumenScene.cpp`, `LumenSceneExtension.h` | cards, mesh cards, page table, allocator, eviction, upload, light state |
| Card generation | `LumenMeshCards.cpp/.h` | 6 axis cards, merged instances, heightfield card, culling |
| Card capture | `LumenSceneCardCapture.h/.cpp`, `LumenCard*` shaders | ortho page capture, atlas write, resample |
| Surface cache | `LumenSurfaceCache.cpp`, `LumenSurfaceCacheFeedback.*`, `SurfaceCache/*.ush` | formats, copy/compress, feedback, sampling contract |
| Scene lighting | `LumenSceneLighting.h/.cpp/.usf`, `LumenSceneDirectLighting.*` | update scheduling, direct lighting, final combine |
| Radiosity | `LumenRadiosity.h/.cpp`, `Radiosity/*` | card probes, SH, integration |
| Tracing | `LumenMeshSDFCulling.cpp/.usf`, `LumenSoftwareRayTracing.ush`, `LumenHeightfields.*` | SDF/heightfield/global-SDF trace, froxel cull |
| Reflections | `LumenReflections.h/.cpp`, `LumenReflectionTracing.cpp`, `LumenReflection*` shaders | ray gen, screen trace, compaction, resolve, denoise |
| Final gather | `LumenReSTIRGather.h/.cpp`, `LumenReSTIRGather.usf` | RIS reservoirs, temporal/spatial resampling, upsample, temporal, bilateral |
| HWRT | `LumenHardwareRayTracingCommon.*`, `LumenReflectionHardwareRayTracing.cpp` | TLAS path, pullback bias, self-intersection modes, hit lighting |
| Support | `LumenViewState.h`, `LumenRadianceCache*` | history ownership, clipmap radiance cache used for rough reflections |

Not studied in depth (out of L2 scope, noted for completeness): `LumenVisualize*`,
`LumenTranslucency*`, `LumenWorldCache*`, `LumenScreenProbe*` (L1), `LumenSceneDirectLighting`
internals and Substrate closure variants.

---

## 2. Mental model

```
per primitive group (LOD/instance set)
  mesh-card build data (cook) ----> cards (6 axis-aligned faces + optional top card)
        |
        v
CPU per frame: distance/texel-density cull -> desired res level per card
        |                                     |
        |                                     +--> page table (virtual pages)
        v
capture list (budgeted) --> orthographic page raster --> capture atlas (albedo/normal/emissive/depth)
        |                                                   |
        |                                                   v
        +-------------------------------> physical atlas (tiled, compressed) + lighting atlases
                                                               ^
GPU lighting: direct light tiles -> per-texel shadowing ---------+
              radiosity probes -> SH -> indirect lighting -----+

tracing (diffuse + rough specular)
  screen trace (HZB, previous scene color)
  -> near field: mesh SDF / heightfield hit, then surface-cache radiance
  -> far field: global SDF hit, then surface-cache radiance (via object grid interpolation)
  -> optional radiance cache for rough rays

reflections (separate pass, same tracing machinery)
  GGX ray per downsampled pixel -> screen trace -> near/far trace
  -> resolve (spatial reconstruction) -> temporal + bilateral denoise -> composite
```

The key structural fact: **the surface cache is a radiance cache of last resort**. Tracing only
finds a position/normal; almost all radiance comes from sampling card texels at that hit
(`LumenSoftwareRayTracing.ush:617-629`, `637-763`). Screen traces are the only path that avoids the
cache, and they read *previous-frame* scene color (`LumenScreenTracing.ush:128`).

---

## 3. Card representation

### 3.1 Generation

- A card is an oriented box (OBB) that covers one face of a mesh or group: `OBB.AxisZ` is the face
  normal, `AxisX/AxisY` span the face (`LumenMeshCards.cpp:665-677`).
- Cards are generated for **six axis-aligned directions**; each card records
  `AxisAlignedDirectionIndex` in `[0,6)` and a per-mesh-card lookup table of six card indices
  (`LumenCardCommon.ush:245`, `271-280`; `LumenMeshCards.cpp:614-643`).
- Card resolution is `CompatiblePow2(max_extent * texel_density / distance)`, clamped to
  `[min_card_resolution, card_max_resolution]` (`LumenSceneRendering.cpp:1005-1007`,
  `357-366`). Defaults: density 100 texels/unit, min 4, max 512, detail 1.0
  (`LumenSceneRendering.cpp:235-247`, `163-171`).
- Cards below a minimum face area are culled at build time (`LumenMeshCards.cpp:888-903`;
  min surface area from `130-134`).
- **Merged instances**: a primitive group with merged instances builds one card set in the frame of
  the largest instance; only directions whose accumulated projected area exceeds a fraction of the
  merged face area spawn cards (`LumenMeshCards.cpp:681-797`, threshold `51`). Cards are therefore
  conservative boxes, not per-triangle geometry.
- **Heightfield (landscape)** is a special case with exactly one top-down card
  (`LumenMeshCards.cpp:651-679`, `LumenCardCommon.ush:78-79`).
- Mesh cards carry a `bMostlyTwoSided` flag used to widen sampling biases (`LumenCardCommon.ush:274`;
  `LumenSurfaceCacheSampling.ush:448-452`).

### 3.2 Per-card state

- `FLumenCard` keeps a world OBB, the mesh-cards index, index-in-group, axis direction, dilation
  mode, optional card-sharing id, and allocation range `[MinAllocatedResLevel,
  MaxAllocatedResLevel]` (`LumenSceneData.h:308-417`).
- Aspect ratio is folded into a per-axis res-level bias so a wide card allocates rectangular mips
  (`LumenMeshCards.cpp:1264-1284`, `1286-1319`).
- A card id packs custom id, axis direction, and the two res-level biases
  (`LumenSceneData.h:92-161`) and is used only for card sharing between instances.

### 3.3 Mip geometry

- Page size 128 texels; virtual page 127 texels, leaving a 0.5-texel border on interior page edges
  for correct bilinear filtering (`Lumen.h:45-46`; `LumenScene.cpp:1820-1843`).
- Res levels 3..11 (8..2048 texels); level 7 is the sub-allocation boundary. Cards at or below
  level 7 are single sub-allocations; above it they are whole pages
  (`Lumen.h:47-52`; `LumenMeshCards.cpp:1294-1318`).
- Card tile size for lighting/radiosity is 8x8 texels (`Lumen.h:53`).

---

## 4. Atlas and card capture

### 4.1 Physical atlas layout

- One atlas for all cards, default 4096x4096, scalable 1..64 pages per axis
  (`LumenScene.cpp:129-134`, `352-358`).
- The allocator is a **page allocator with size-bin sub-allocation**: physical pages are 128x128;
  cards smaller than a page go to a bin keyed by `(log2 w, log2 h)`; each bin tracks free slots in
  a bitfield (`LumenSceneData.h:636-918`; `LumenScene.cpp:526-597`).
- Whole-page allocations take the first free bit in the page bitmap
  (`LumenScene.cpp:549-555`). Sub-allocations carve a bin page into elements
  (`LumenScene.cpp:565-590`). Freeing an empty bin page returns it to the page pool
  (`LumenScene.cpp:599-616`).
- Space check distinguishes "one page" (feedback-driven hi-res) from "entire mip"
  (locked low-res) (`LumenScene.cpp:618-644`).

### 4.2 Page table

- Each virtual page has a page-table entry: physical page coord, physical rect, sampling page
  index, atlas bias, sampled res levels, card index, res level, card UV rect, sub-allocation size
  (`LumenSceneData.h:565-606`).
- Uploaded as **two u32 per page**: 12-bit x bias, 12-bit y bias, 4-bit res level x, 4-bit res
  level y, and the mapped page index (`LumenScene.cpp:740-745`). Biases are in units of the minimum
  card resolution (8 texels) (`LumenScene.cpp:1621-1622`; shader multiplies by 8 at
  `LumenSurfaceCacheSampling.ush:119-120`).
- When a page is unmapped, it still points at a **coarser parent page** so sampling degrades
  gracefully instead of returning zero (`LumenScene.cpp:1913-1981`; shader re-derives the page grid
  from the sampled res level at `LumenSurfaceCacheSampling.ush:126-132`).
- Card page data (4 float4 per page + 1 uint4 update record) holds size in texels, card UV rect,
  physical UV rect, UV texel scale, tiles per res level, last direct/indirect update frame, and
  temporal indices (`LumenCardCommon.ush:137-202`; upload at `LumenScene.cpp:318-349`).

### 4.3 Capture atlas and budget

- A separate **capture atlas** is sized to `1/sqrt(capture_factor)` of the physical atlas per axis
  (factor 64 -> 1/8 linear), but at least one max-resolution card and never larger than the
  physical atlas (`LumenSceneRendering.cpp:2567-2599`).
- Capture budget: 300 tiles/frame, doubled in fast-camera mode (`LumenSceneRendering.cpp:110-120`,
  `368-371`). Refresh of already-captured pages gets a fraction of that budget, default 0.125, and
  at least one page (`LumenSceneRendering.cpp:132-140`, `2601-2624`).
- Capture is throttled by tile count, not by texels, but `NumCardTexelsToCapture` is accumulated
  for stats (`LumenSceneRendering.cpp:1150`, `1291`).

### 4.4 Capture geometry

- Each card page is rendered with an **orthographic** projection looking along the card normal:
  view origin is pushed back by the card's Z extent so the whole box is in front of the near
  plane; near=0, far=2*extent; the projection is built from the page's UV rect
  (`LumenSceneCardCapture.cpp:704-731`, `733-755`).
- The view is patched per page (projection, matrices, view rect = capture rect, near plane = 0)
  before each draw (`LumenSceneCardCapture.cpp:757-771`).
- Only primitives intersecting the card's world box are drawn, and the LOD is chosen by a target
  screen size of 0.15 (`LumenSceneCardCapture.cpp:25-33`, `795-801`, `867-897`).

### 4.5 Captured channels

Three color targets plus depth (`LumenCardBasePass.ush:32-36`):

| Target | Contents | Notes |
|---|---|---|
| 0 | `sqrt(diffuse)` in RGB, opacity in A | sqrt keeps 8-bit albedo usable |
| 1 | card-space normal XY encoded `*0.5+0.5`, `bValid` in A | Z reconstructed in the shader |
| 2 | emissive * cached pre-exposure | no lighting, just material |
| depth | `G16` normalized card-space depth | 1.0 reserved for invalid |

- Depth is stored normalized along the card axis (`LumenCardCommon.ush:316-325`;
  `LumenSurfaceCache.ush:13-24`).
- Atlas formats: depth `G16`; albedo `RGBA8` or BC7; normal `RG8` or BC5; emissive
  `R11G11B10` or BC6H (`LumenSurfaceCache.cpp:100-113`).
- Compression paths are UAV aliasing (write BC blocks directly), CopyTexture through a temp atlas,
  or uncompressed (`LumenSurfaceCache.cpp:58-79`, `203-235`, `570-764`). First iteration in Glint:
  uncompressed only.

### 4.6 Nanite path

Nanite cards are rasterized into a visibility buffer, then a compute shader shades 8x8 card tiles:
the packed tile stores card index and tile coordinate, and the thread decodes a Morton pixel
(`LumenCardComputeShader.usf:99-143`). Non-Nanite uses the normal mesh pass
(`LumenCardPixelShader.usf:28-61`). Glint has no virtual geometry yet, so this is deferred.

### 4.7 Copy into the atlas and resample lighting

- After capture, each layer is copied from the capture atlas to the physical atlas rect for that
  page (`LumenSurfaceCache.cpp:513-817`). If a page is reallocated, the old lighting is first
  **resampled** from the persistent lighting atlases into the capture lighting atlas, so a
  resolution change does not drop to black (`LumenSceneRendering.cpp:2782-2798`, `1959+`).
- `CopyCardCaptureLightingToAtlasPS` writes direct, final, and (optionally) indirect lighting for
  the new page, plus the per-tile shadow-downsample mask
  (`LumenSurfaceCache.cpp:767-816`; `LumenSceneLighting.usf:884-930`).

---

## 5. Residency: resolution, scheduling, eviction

### 5.1 Feedback

- Feedback is gathered during tracing when a card is sampled: one element per 16x16 screen tile
  (`LumenSurfaceCacheFeedback.cpp:16-32`).
- Each element is **two u32**: card index 24 bits + desired res level 8 bits; local page x/y 8+8
  bits + hit count 16 bits (`LumenSurfaceCacheFeedback.cpp:304-327`; packed in shader at
  `LumenSurfaceCacheSampling.ush:150-164`).
- Desired res level comes from the cone footprint: `log2(card_extent / sample_radius) + bias`,
  clamped to res levels (`LumenSurfaceCacheSampling.ush:153-157`). Bias default -0.5.
- Only elements with more than 16 hits are considered; they are hashed, compacted to a unique
  list (max 1024), and read back asynchronously with up to 4 buffers in flight
  (`LumenSurfaceCacheFeedback.cpp:39-52`, `141-280`).
- Tile write position is rotated per frame by a Morton-jittered offset so the same screen tile does
  not always sample the same surface-cache page (`LumenSurfaceCacheFeedback.cpp:390-403`).
- Missing pages become hi-res requests; the distance used for prioritization adds 2500 plus up to
  2500 units when few hits, and the request is bucketed (`LumenSurfaceCacheFeedback.cpp:357-383`).
- Locked (always-resident) low-res pages are updated from the CPU screen-space estimate, not from
  GPU feedback (`LumenSceneRendering.cpp:1183-1298`).

### 5.2 Desired resolution

- Per card, per frame: distance from any view origin to the card box, clamped to at least 100 units
  (`LumenSceneRendering.cpp:974-981`).
- Desired texels = `density_scale * max_extent * resolution_scale / distance`, additionally capped
  by `max_texel_density * max_extent`; far-field cards use a constant density
  (`LumenSceneRendering.cpp:1064-1084`, `988-998`).
- Snapped up to a power of two and floored to a res level (`LumenSceneRendering.cpp:1005-1007`).
- Optional clip-sphere mode makes density constant inside a radius and only changes resolution in
  guard bands, to avoid res thrash (`LumenSceneRendering.cpp:519-605`, cvars `249-266`).

### 5.3 Request ordering and budgets

- Requests are bucketed into 16 distance bins (`Lumen.h:55`); the CPU walks bins from nearest until
  the capture budget is reached, then takes a partial bucket
  (`LumenSceneRendering.cpp:1759-1816`).
- Card adds are limited to 2x the capture budget and sorted by distance; removes are limited to
  512/frame (`LumenSceneRendering.cpp:380-388`, `1648-1674`, `126-129`).
- Within `ProcessLumenSurfaceCacheRequests`, **locked low-res pages are processed first**, then
  hi-res optional pages (`LumenSceneRendering.cpp:1179-1320`).
- For a locked allocation: evict pages unused for >2 frames until space fits; if still impossible,
  lower the res level down to the minimum; if still impossible, skip (`LumenSceneRendering.cpp:1194-1217`).
- For hi-res pages: evict pages unused for more than `tile_size^2` frames (16^2 = 256) so a
  jittering feedback tile is not evicted before it is read (`LumenSceneRendering.cpp:1329-1339`).

### 5.4 Eviction

- Unlocked physical pages are in a min-heap keyed by last-used frame; eviction pops the oldest and
  keeps pages for 256 frames by default (`LumenSceneData.h:1327-1339`;
  `LumenSceneRendering.cpp:155-171`, `1477-1484`; `LumenScene.cpp:2159-2182`).
- Freeing a page removes it from the capture/recapture heaps, the unlocked heap, and the allocator
  (`LumenScene.cpp:1647-1671`).
- After eviction, mip hierarchy is repaired: empty mips are freed and missing pages re-point to
  the parent (`LumenScene.cpp:1913-1981`).

### 5.5 Atlas resize

- Any change of atlas size, compression mode, lighting format, or cached pre-exposure destroys all
  cards and reinitializes the allocator (`LumenScene.cpp:1584-1605`). This is why format choices are
  effectively frame-stable in the reference.

---

## 6. Sampling contract

Shader-side invariants that any Glint cache must preserve:

1. **Card selection by normal**: pick the axis sign per component, OR the six lookup entries, then
   cull by card AABB (`LumenSurfaceCacheSampling.ush:457-497`). Weight each card by the squared
   normal component on its axis (`458`, `253-268`).
2. **Page lookup from card UV** uses the sampled page's own res level, not the requested one, so a
   parent fallback works transparently (`LumenSurfaceCacheSampling.ush:126-132`).
3. **Bilinear never crosses a card or page edge**: interior page edges are remapped from
   `[0,page]` to `[0.5,page-0.5]`, card edges clamp to `[0.5, res-0.5-1/512]`
   (`LumenSurfaceCacheSampling.ush:134-145`).
4. **Depth visibility test** per gathered texel: compare the ray's normalized depth in card space
   to the stored depth, with a bias and falloff; skip invalid texels
   (`LumenSurfaceCacheSampling.ush:272-296`). The weight is `bilinear * visibility`.
5. **Normalize weights**, then sample direct/indirect/final lighting atlases and multiply by
   `1/cached_pre_exposure` (`LumenSurfaceCacheSampling.ush:298-307`).
6. **Final lighting = albedo/pi * (direct + indirect) + emissive**, clamped finite and
   non-negative (`LumenSurfaceCache.ush:50-64`). Albedo is decoded as `encoded^2` and optionally
   boosted by a luminance power curve that caps below 1 to keep multi-bounce stable
   (`LumenSurfaceCache.ush:44-48`; `LumenDiffuseColorBoost.ush:6-17`).
7. **Feedback** is written only when the tile matches the jitter offset and the sample weight is
   meaningful; hi-res feedback also updates a per-page "last used" buffer
   (`LumenSurfaceCacheSampling.ush:587-612`).

If any of 1-6 is violated the cache produces black patches, seams, light leaks, or a feedback loop
(a cache texel lighting itself). The reference guards the last case explicitly by refusing to sample
the cache closer than 10 units on HWRT and by fading radiance near the clipmap voxel size
(`LumenHardwareRayTracingCommon.cpp:156-161`; `LumenSoftwareRayTracing.ush:650-656`).

---

## 7. Lighting the cache

### 7.1 Update scheduling

- Two update contexts: direct lighting (factor 32) and indirect/radiosity (factor 64)
  (`LumenSceneLighting.cpp:42-56`). Factor is an area divisor: update atlas is
  `physical_atlas / sqrt(factor)`, at least one page, and never when the cache is frozen
  (`LumenSceneLighting.cpp:95-123`).
- Priority is a 16-bucket histogram over "frames since last update" scaled by distance-based
  update speed (closer = faster), with a 2x boost for pages near a frustum and a 4x override for
  pages recently used by hi-res feedback (`LumenSceneLighting.usf:110-183`).
- Only the best buckets fitting the frame's tile budget are updated
  (`LumenSceneLighting.usf:241-360`; host side `LumenSceneLighting.cpp:475+`).
- Direct and indirect updates are independent, so a page can have fresh direct lighting and stale
  radiosity; this is expected and is why the two frame indices are stored per page
  (`LumenCardCommon.ush:153-159`).

### 7.2 Direct lighting

- Work is dispatched per 8x8 **card tile**, with a list of light tiles per card tile; a wave/group
  vote detects tiles that are uniformly lit or uniformly shadowed, and those skip per-texel shadow
  rays (`LumenSceneDirectLighting.usf:56-96`, `101-135`).
- Per-texel shadowing comes from shadow maps for on-screen lights and from SDF/heightfield/HWRT
  shadow rays for off-screen lights; biases are per tracing method
  (`LumenSceneLighting.h:219-223`; cvars `LumenSceneDirectLighting.cpp`).
- Results write `DirectLightingAtlas` and `FinalLightingAtlas`; the final atlas is what tracers read
  for fully rough diffuse (`LumenSceneLighting.usf:884-930`).
- Per-tile "uniform visibility to light" bits are packed into a separate buffer, 8 dwords per 8x8
  tile, indexed by light, so later updates can skip shadow rays
  (`LumenCardTileShadowDownsampleFactor.ush:11-29`, `80-107`).

### 7.3 Radiosity (indirect lighting of the cache)

- Probes live **in card texel space**: spacing 4 texels by default, 4x4 hemisphere directions = 16
  traces per probe (`LumenRadiosity.cpp:23-45`, `752-770`).
- Probe atlas = physical atlas / spacing; tracing atlas = probe atlas * hemisphere resolution
  (`LumenRadiosity.cpp:641-703`).
- Pass order: build radiosity tiles from the card update list -> indirect args -> optional ambient
  light volume tint per probe -> trace (HWRT or SDF) -> optional 3x3/13-tap spatial filter with
  plane weighting -> convert hemisphere radiance to two-band SH (L1) -> integrate to the indirect
  atlas at full texel resolution and temporally blend
  (`LumenRadiosity.cpp:706-1096`; `Radiosity/LumenRadiosity.usf:199-409`, `501-581`).
- Ray generation uses a uniform hemisphere mapping (PDF `1/2pi`), blue-noise jittered per temporal
  index; the jitter is also used when sampling probes so filtering and tracing agree
  (`Radiosity/LumenRadiosity.ush:89-94`, `212-291`).
- Integration bilinearly samples four probes with an "expand" of one texel so no probe has zero
  weight, optionally rejects probes across a depth plane, then applies the diffuse transfer SH and
  temporal blend with `alpha = 1/(1+frames)` up to 4 frames
  (`Radiosity/LumenRadiosity.usf:519-581`).
- Max ray intensity 40; surface bias 10 and slope bias 5; temporal max 4
  (`LumenRadiosity.cpp:95-147`).

---

## 8. Software tracing and SDF culling

### 8.0 SDF generation: what this read does not cover

Mesh SDF **generation** (per-mesh signed distance volumes, mip chain, surface bias, two-sided
handling) lives in the distance-field module, not under `Lumen/`, and was not read for This feature.
The consumer-side contract is visible and is what matters for Glint:

- each object has a volume transform and an SDF atlas with a mip chain; the trace starts at the
  highest-resolution mip (`LumenSoftwareRayTracing.ush:140-170`);
- `VolumeSurfaceBias` expands the surface to hide thin-feature leaks, and mostly-two-sided objects
  additionally get reduced coverage, larger min steps, and stochastic transparency
  (`124-138`, `176-200`, `234-235`);
- object data carries a `bMostlyTwoSided` flag and a world-space volume extent used for the ray/box
  clip (`140-158`).

L2 does **not** generate SDFs. The plan uses screen traces plus the surface cache, and defers any
SDF work to later work (section 14.7). The facts above are recorded only so the reader understands
why the reference trace needs a volume, a bias, and a coverage notion.

### 8.1 Trace order

`ConeTraceLumenScene` does cards (mesh SDFs + card radiance), then heightfields, then voxels, each
limited to the remaining distance (`LumenSoftwareRayTracing.ush:882-889`). Cards and heightfields
stop at `VoxelTraceStartDistance`, which is the near-field max when another method continues
(`804-819`).

### 8.2 Mesh SDF trace

- Ray is transformed into each object's volume; the box interval is clipped and the trace starts at
  the highest-resolution mip (`LumenSoftwareRayTracing.ush:140-170`).
- Max 64 steps; minimum step `1/(16*64)` in volume units; step = max(SDF, min step)
  (`181-236`).
- Surfaces are **expanded** by a per-object bias scaled by either ray time (diffuse, over-occludes)
  or max distance (reflections, fewer self-hits); mostly-two-sided objects reduce coverage and get
  larger min steps and stochastic transparency (`124-138`, `176-200`, `234-235`).
- Mip traversal is compiled out by default (`SDF_TRACING_TRAVERSE_MIPS 0`, line 16); a hit requires
  being on the max-res mip (`223-225`).
- A step-budget exhaustion counts as a hit (over-occlusion) (`244-247`).

### 8.3 Heightfield trace

- Landscape is one top-down card; depth is read from the card depth atlas and compared in card
  space (`LumenSoftwareRayTracing.ush:339-355`).
- Ray/box clip, then a fixed step march (`max(texel_size * step_factor, interval/max_steps)`),
  default max 32 steps; a back-face hit within one texel at the start is skipped
  (`384-460`; `LumenHeightfields.cpp:16-32`).
- Hit point is the intersection of the ray with the line between the last two samples
  (`357-380`).
- Heightfield tracing requires mesh-SDF tracing and detail traces
  (`LumenHeightfields.cpp:44-52`).

### 8.4 Global SDF hit -> card radiance

- The global SDF gives a hit position and normal; the position is offset by one clipmap voxel along
  the normal to pick a card grid cell (`LumenSoftwareRayTracing.ush:637-648`).
- The global-SDF object grid page lists object indices; for each, the mesh-cards index is looked up
  through the GPU-scene instance -> mesh-cards table, and cards are sampled with a bias of several
  voxels until weight >= 0.9 (`663-710`; constants `634-635`).
- Radiance is faded near the hit if the hit is within roughly two clipmap voxels, to avoid
  self-intersection and GI feedback (`650-656`).

### 8.5 Culling

- View cull: frustum + distance; grid cull: 64x64 pixel froxel cells with a log-Z distribution
  (`LumenDiffuseIndirect.cpp:121-151`, `374-380`).
- Heightfields are culled by distance to the card; mesh SDFs by frustum and by rasterizing a
  conservative sphere per object into the froxel grid (backfaces, so camera-inside works)
  (`LumenMeshSDFCulling.usf:114-179`; `LumenMeshSDFCulling.cpp:744-833`).
- Each grid cell stores a compacted list; average 512 objects/cell is used to size buffers
  (`LumenMeshSDFCulling.cpp:19-25`, `365-385`).
- Defaults: radius threshold 30, trace distance to cards 4000, max mesh-SDF trace distance from the
  indirect settings (`LumenMeshSDFCulling.cpp:27-33`; `LumenDiffuseIndirect.cpp:80-86`).

---

## 9. Reflections

### 9.1 Pipeline

`RenderLumenReflections` (`LumenReflections.cpp:1229-1979`):

1. optionally build depth/velocity/HZB that includes translucency (`1253-1337`);
2. set composite parameters: max roughness to trace, roughness fade length, foliage override
   (`1339-1355`, `436-453`);
3. choose downsample factor 1 or 2 (checkerboard possible), allocate ray/depth/hit textures
   (`1364-1426`);
4. tile classification builds clear/trace/resolve tile lists (`1431-1451`);
5. clear unused trace tiles; generate rays (`1459-1530`);
6. trace: screen, then HWRT or mesh SDF/heightfield, then voxels (`LumenReflectionTracing.cpp:1179-1528`);
7. clear denoiser tiles, optionally clear neighbor tiles for multi-closure (`1606-1675`);
8. resolve / spatial reconstruction (`1680-1742`);
9. temporal accumulation (`1824-1874`), then spatial bilateral (`1881-1924`);
10. return the specular texture for compositing (`1978`).

### 9.2 Ray generation

- One ray per downsampled pixel per frame; screen-tile jitter uses a 4-rook pattern for 2x2, a
  parity pattern for 2x1 (`LumenReflectionCommon.ush:44-73`).
- Mirror (roughness < 0.001) reflects exactly; otherwise a visible-GGX sample with
  `alpha = roughness^2`, anisotropic when the material has anisotropy
  (`LumenReflections.usf:372-394`).
- Cone angle is `1/pdf` (clamped to 1e-5), stored in `RayBuffer.w`; sign encodes first-person
  (`396-400`). This cone drives surface-cache mip selection and feedback.
- Rough rays may be cut short and finished by the clipmap radiance cache; the cut distance is
  interpolated between min/max trace distance by roughness (`402-422`).
- Rays below `MaxRoughnessToTrace` are traced; above it the reflection fades to the diffuse/IBL
  result (`LumenReflectionsCombine.ush:28-41`).

### 9.3 Screen trace

- Origin is biased along the normal by the projected size of a depth texel (HZB is point-filtered),
  so a ray does not self-hit the pixel's own depth (`LumenScreenTracing.ush:12-25`).
- Traversal is hierarchical Z with configurable max iterations (default 50), relative depth
  thickness (default 0.005 of depth, scaled by projection), and an optional occupancy early-out
  (`LumenReflectionTracing.cpp:40-56`; `LumenReflectionTracing.usf:113-126`).
- A hit is only accepted if history depth at the reprojected hit matches within a threshold; this
  rejects hits that would read stale color (`LumenReflectionTracing.usf:170-198`).
- Color is read from the **previous** frame's scene color (TAA history or custom SSR input), with
  pre-exposure correction, clamped UVs, and a vignette-vs-noise dither at screen edges
  (`LumenScreenTracing.ush:99-130`; `LumenReflectionTracing.usf:172-220`).
- If no hit, hit distance is extended by 2 units to let the next tracer resume; the next tracer
  applies a pullback bias (`LumenReflectionTracing.usf:224-230`;
  `LumenHardwareRayTracingCommon.cpp:113-117`).
- **Distant screen trace**: 16 fixed steps against the furthest HZB, max distance 200k, slope
  tolerance 2, used when the near screen trace misses and the far field/radiance cache is active
  (`LumenScreenTracing.ush:138-211`; cvars `LumenReflectionTracing.cpp:148-167`).

### 9.4 Compaction

- Missed/incomplete traces are compacted into an indirect list so later passes (mesh SDF, voxels,
  HWRT) only process unresolved texels (`LumenReflectionTracing.cpp:888-1034`; shader
  `LumenReflectionTracing.usf:266-416`). Group size 16 tiles, wave-ops path available
  (`LumenReflectionTracing.cpp:96-104`).

### 9.5 Near/far tracing

- Mesh SDF/heightfield pass runs at the card trace distance and interpolates card radiance at the
  hit; it is skipped for non-opaque passes because the HZB used to cull objects is opaque-only
  (`LumenReflectionTracing.cpp:1350-1438`, `1552-1555`).
- Remaining rays trace the global SDF, then optionally the distant screen trace, then the radiance
  cache (`LumenReflectionTracing.usf:719-900`).
- HWRT replaces the software near/far path when enabled, with the same result layout
  (`LumenReflectionTracing.cpp:1350-1368`).

### 9.6 Resolve

- Spatial reconstruction gathers up to N samples (default 5, quality-scaled to 64) around the
  downsampled texel, weighting each by `D_GGX / pdf` and rejecting samples across depth/normal
  discontinuities (`LumenReflectionResolve.usf:58-72`; `LumenReflections.cpp:1598-1734`).
- At 1x1 downsample the center sample is used directly (`LumenReflectionResolve.usf:130-151`).

### 9.7 Denoise

- Temporal: history is clamped to a YCoCg mean/std-dev neighborhood (radius 2, scale cvar), with a
  second moment stored for variance-aware filtering; two histories are considered — reprojected
  surface point and reprojected **ray hit** — and the hit history is only used for narrow lobes
  (`LumenReflectionDenoiserTemporal.usf:73-111`, `377-385`).
- Mirror reflections at 1x1 use a shorter accumulation ramp (2 frames) because TSR will clean up
  (`411-414`).
- History distance threshold default 0.03, expanded at grazing angles to compensate for TAA jitter
  (`LumenReflections.cpp:175`; `LumenReflectionDenoiserTemporal.usf:211-228`).
- Spatial: variance-guided bilateral filter. The filter only runs when the stored second moment implies `stddev/luminance > 0.5` (or on disocclusion); kernel radius scales with roughness, sample count doubles while the history is young, lobe half-angle widens with disocclusion, and taps are a Hammersley disk (`LumenReflectionDenoiserSpatial.usf:72-120`). Defaults: 4 samples, depth weight scale 10000, max disocclusion frames bounded by max frames accumulated (`LumenReflections.cpp:243-277`, `1881-1924`).
- A background-visibility channel (translucency over opaque) is finalized separately and composited
  (`LumenCompositeBackgroundVisibility.usf:6-36`).

---

## 10. ReSTIR final gather (diffuse)

- Reservoirs are created at 1/2 resolution by default (`r.Lumen.ReSTIRGather.DownsampleFactor 2`),
  storing ray direction + pdf, radiance, hit distance, hit normal, and `(wSum, M, W)`
  (`LumenReSTIRGather.h:10-38`; `LumenReSTIRGather.usf:146-201`).
- **Initial sampling**: one cosine/uniform hemisphere ray per reservoir; weight
  `targetPDF / sourcePDF` with `targetPDF = luminance(radiance)`; RIS update; final
  `W = wSum / (M * pdf)` (`LumenReSTIRGather.usf:400-524`).
- **Temporal resampling**: reproject, search 9 candidates (center + 8 neighbors with blue-noise
  rotation), accept if relative depth error < 0.01 and normal dot > cos(25°), merge with Jacobian
  (disabled in practice, line 720), clamp `M` to 20, one successful merge per pixel
  (`LumenReSTIRGather.usf:623-754`, `566-599`).
- **Spatial resampling**: 2 passes x 4 samples on a golden-angle spiral; neighbor accepted by
  depth/normal; optional short screen-space shadow ray (8 steps, 0.2 screen fraction) validates
  the neighbor's hit before reuse (`LumenReSTIRGather.usf:824-941`;
  `LumenReSTIRGather.cpp:78-126`, `1219-1249`).
- **Upsample/integrate**: jittered bilinear or spiral (16 samples, radius 3 reservoir texels), with
  plane weighting and rough-specular tone mapping; writes diffuse and rough specular at full res
  (`LumenReSTIRGather.usf:944-1287`; cpp `1251-1287`).
- **Temporal accumulation**: 10 frames by default, history rejected by relative depth, variance
  fed to the bilateral filter (`LumenReSTIRGather.cpp:169-199`, `726-901`).
- **Bilateral filter**: 8 samples with depth/normal weights and strong blur above a variance
  threshold (`LumenReSTIRGather.cpp:201-247`, `1304-1337`).
- Short-range AO screen trace is applied after denoising (`LumenReSTIRGather.cpp:1344-1349`).

---

## 11. Constants (reference defaults)

| Constant | Value | Citation |
|---|---|---|
| physical page | 128 | `Lumen/Lumen.h:45` |
| virtual page | 127 (0.5-texel border) | `Lumen/Lumen.h:46` |
| card min/max resolution | 8 / 2048 texels (levels 3/11); visibility threshold 4 texels | `Lumen/Lumen.h:47-49`; `LumenSceneRendering.cpp:235-247` |
| sub-allocation boundary | level 7 (128) | `Lumen/Lumen.h:50` |
| card tile | 8x8 | `Lumen/Lumen.h:53` |
| distance buckets | 16 | `Lumen/Lumen.h:55` |
| atlas default / clamp | 4096 / 1..64 pages | `LumenScene.cpp:129-134`, `352-358` |
| captures per frame | 300 | `LumenSceneRendering.cpp:110` |
| capture factor | 64 (1/8 per axis) | `LumenSceneRendering.cpp:118`, `2567-2575` |
| refresh fraction | 0.125 | `LumenSceneRendering.cpp:132-140` |
| card max res / min res / density | 512 / 4 / 100 | `LumenSceneRendering.cpp:163-247` |
| max texel density cap | 0.2 | `LumenSceneRendering.cpp:155-161` |
| unused page lifetime | 256 frames | `LumenSceneRendering.cpp:171` |
| locked-alloc eviction window | 2 frames | `LumenSceneRendering.cpp:1197` |
| removes per frame | 512 | `LumenSceneRendering.cpp:126-129` |
| feedback tile / bias / hits / unique | 16 / -0.5 / 16 / 1024 | `LumenSurfaceCacheFeedback.cpp:16-52` |
| direct / radiosity update factor | 32 / 64 | `LumenSceneLighting.cpp:42-56` |
| radiosity spacing / hemisphere | 4 texels / 4x4 | `LumenRadiosity.cpp:31-45` |
| radiosity max ray / bias / slope | 40 / 10 / 5 | `LumenRadiosity.cpp:95-117` |
| radiosity temporal frames | 4 | `LumenRadiosity.cpp:141` |
| reflection downsample / screen iters | 1-2 / 50 | `LumenReflections.cpp:1364-1377`; `LumenReflectionTracing.cpp:40` |
| reflection depth thickness | 0.005 | `LumenReflectionTracing.cpp:56` |
| reflection history distance | 0.03 | `LumenReflections.cpp:175` |
| distant trace | 16 steps, 200k, slope 2 | `LumenScreenTracing.ush:153`; cpp `159-167` |
| ReSTIR downsample / spatial | 2 / 2 passes x 4 | `LumenReSTIRGather.cpp:30-102` |
| ReSTIR angle / depth error | 25° / 0.01 | `LumenReSTIRGather.cpp:110-125` |
| ReSTIR max ray / temporal frames | 100 / 10 | `LumenReSTIRGather.cpp:134-199` |
| HWRT pullback / far-field bias / iters | 8 / 500 / 8192 | `LumenHardwareRayTracingCommon.cpp:113-131` |
| HWRT min distance to sample cache | 10 | `LumenHardwareRayTracingCommon.cpp:156-160` |
| card trace end / froxel / logZ | 4000 / 64 px / 0.01 | `LumenDiffuseIndirect.cpp:80-151` |
| heightfield steps / receiver bias | 32 / 0.01 | `LumenHeightfields.cpp:16-32` |
| mesh SDF radius / avg culled | 30 / 512 | `LumenMeshSDFCulling.cpp:19-33` |
| global DF resolution / clipmap | 252 / 2500 | `LumenScene.cpp:72-86` |

---

## 12. Frame pass order (reference)

1. CPU: scene update tasks (primitives, mesh cards, culling, requests, feedback consumption)
   (`LumenSceneRendering.cpp:2184-2437`).
2. GPU: optional atlas reallocation + clear; resample old lighting for reallocated pages; upload page
   table; card capture (raster or Nanite); copy capture -> atlas; copy/resample lighting
   (`LumenSceneRendering.cpp:2745-2900`, `2940-3268`).
3. Scene lighting: direct lighting tiles, then radiosity probes and integration
   (`LumenSceneLighting.cpp:142-228`).
4. Diffuse final gather: ReSTIR initial sampling -> temporal -> spatial -> upsample ->
   temporal -> bilateral -> AO (`LumenReSTIRGather.cpp:935-1351`), or screen-probe gather in older
   modes.
5. Reflections: ray gen -> screen trace -> near/far -> resolve -> temporal -> spatial, for opaque,
   water, and front-layer translucency passes (`LumenReflections.cpp:1229-1979`).
6. Composite: reflections and diffuse combine with material BRDF; background visibility is
   finalized for translucency (`LumenCompositeBackgroundVisibility.usf:6-36`).

---

## 13. Invariants and failure modes

| Invariant | Why it matters | Reference guard |
|---|---|---|
| Page always samples *some* valid page | missing pages must not go black | parent-page pointer in page table (`LumenScene.cpp:1969-1973`) |
| No bilinear across card/page edges | seams and bleeding | UV remap/clamp (`LumenSurfaceCacheSampling.ush:134-145`) |
| Feedback page survives until read | jittering tile reads stale requests | min keep 256 frames (`LumenSceneRendering.cpp:1331-1334`) |
| Locked low-res pages always resident | tracing needs a floor | locked mip, first in queue (`LumenSceneRendering.cpp:1183-1298`) |
| Cache cannot light itself | runaway GI | min trace distance 10 on HWRT; radiance fade near hit (`LumenHardwareRayTracingCommon.cpp:156`; `LumenSoftwareRayTracing.ush:650`) |
| Card capture never reads stale geometry | LOD/streaming correctness | defer capture until streaming/PSO ready (`LumenSceneRendering.cpp:1091-1119`) |
| Reallocation preserves lighting | no black flashes | lighting resample (`LumenSceneRendering.cpp:2782-2798`) |
| Reflection history rejected on depth/normal mismatch | no ghosting | temporal checks (`LumenReflectionDenoiserTemporal.usf:155-275`) |
| Radiance clamped | fireflies cannot enter cache | max ray intensity + quantization (`LumenRadiosity.cpp:95`; `LumenFloatQuantization.ush`) |

Observed edge cases worth reproducing as tests:

- Cards that never fit (huge merged bounds) are dropped rather than partially allocated
  (`LumenSceneRendering.cpp:1206-1217`).
- Zero-size/empty merge bounds are expanded to a valid box (`LumenMeshCards.cpp:770-773`).
- Thin planes: cards must survive a degenerate box (`LumenMeshCards.cpp:770-775`).
- Negative/zero viewport or ortho projection: card min resolution has an ortho override
  (`LumenSceneRendering.cpp:288-294`, `433-448`).
- Surface cache frozen (debug/capture) must skip both allocation and updates
  (`Lumen.h:94-95`; `LumenSceneLighting.cpp:101`).

---

## 14. Clean-room plan for Glint L2

### 14.1 Scope

L2 delivers, opt-in behind `--glint`:

- a card-based **surface cache** for opaque static geometry (albedo, normal, depth, emissive,
  direct + indirect lighting), with CPU residency management and GPU feedback;
- **screen-space traces** for diffuse and rough specular, using a hierarchical depth buffer and
  previous-frame color;
- **rough reflections** at half resolution with a temporal + bilateral denoiser and IBL fallback;
- one **bounce** of indirect light into the cache via a simple per-card probe pass (section 14.5,
  milestone L2c), sufficient for the courtyard gate.

Non-goals for L2: hardware ray tracing, ReSTIR, far field, translucency capture, Substrate
closures, virtual geometry, multi-view/stereo, atlas compression, card sharing.

images, compute, or half-float targets are missing, `--glint` is rejected at startup with a clear
message and the deferred path renders unchanged.

### 14.2 Our data model (deliberately different from the reference)

| Concern | Reference | Glint L2 |
|---|---|---|
| Card granularity | 6 axis-aligned faces per mesh/merged group, arbitrary OBB | same concept (axis-aligned face boxes), but generated at cook into `.kmesh` side data, 6 slots max, no merged instancing in L2a |
| Physical page | 128x128, 127 virtual + border, bin sub-allocation | 128x128 page, **no sub-allocation in L2a**: one card mip level owns whole pages; add bins in L2d if measured waste > 25% |
| Atlas | 4096 default, 1..64 pages/axis | 2048 default (16x16 pages), scalable 1024/2048/4096; single atlas |
| Page table | bit-packed 2x u32 | explicit 16 B record (`uvec4`): page index, physical rect, card, level, UV rect, flags; uploaded as a storage buffer |
| Mip fallback | parent page pointer in the page-table entry | same behavior, but computed on CPU into the record; shader always reads the record's level |
| Feedback | 16x16 tiles, 2x u32, GPU hash + readback | 16x16 tiles, 2x u32, **CPU compaction** of the readback for L2a (1024 unique max); GPU hash deferred |
| Resolution | density * extent / distance, power-of-two snapped, min 4 max 512 | same formula with our own defaults: density 96 texels/unit, min 8, max 512 |
| Lighting | separate direct/indirect atlases + priority histogram | one direct atlas + one indirect atlas; priority computed on CPU (16 buckets) for L2a; GPU histogram deferred |
| Radiosity | card-space probes, 4 texel spacing, 4x4 hemisphere, L1 SH | card-space probes, **8 texel spacing, 3x3 cosine hemisphere (9 rays)**, L1 SH, 1/4 resolution indirect atlas |
| Escape hatch | far field / world cache | single-bounce probe pass only; no far field |

Why 8-texel probe spacing and 9 rays: the UHD target cannot afford 16 rays at 4-texel spacing
(reference cost scales with atlas area / spacing^2). Fewer, wider probes plus the bilateral filter
are the intended quality trade; section 14.5 gates decide whether to keep it.

### 14.3 Modules and files

Proposed layout (names only, no code here):

| Path | Purpose |
|---|---|
| `engine/renderer/include/whale/renderer/Glint.h` | public config, capability query, frame inputs, stats |
| `engine/renderer/src/Glint.cpp` | orchestration: cull, request/allocate/evict, pass graph registration |
| `engine/renderer/src/GlintCache.cpp` | page table, allocator, residency heaps, feedback consumption |
| `engine/renderer/src/GlintCapture.cpp` | ortho card capture pass + atlas write + lighting resample |
| `engine/renderer/src/GlintLighting.cpp` | direct lighting tiles, probe trace dispatch, SH integrate |
| `engine/renderer/src/GlintTrace.cpp` | screen trace, cache sampling bindings, reflection trace/resolve |
| `shaders/glsl/glint_card_capture.vert/.frag` | capture material outputs (albedo/normal/emissive/depth) |
| `shaders/glsl/glint_cache_lighting.comp` | per-tile direct lighting + shadow rays |
| `shaders/glsl/glint_probe_trace.comp` | 3x3 hemisphere probe rays -> radiance atlas |
| `shaders/glsl/glint_probe_integrate.comp` | SH + bilinear probe integration into indirect atlas |
| `shaders/glsl/glint_trace_screen.comp` | HZB screen trace (diffuse + specular entry points) |
| `shaders/glsl/glint_reflection_trace.comp` | cache/near-field trace for unresolved rays |
| `shaders/glsl/glint_reflection_resolve.comp` | spatial reconstruction + temporal + bilateral |
| `shaders/glsl/glint_cache_sample.glsl` | shared sampling include (page decode, card select, visibility) |
| `tests/unit/test_glint_cache.cpp` | allocator/page-table/residency invariants |
| `tests/integration/glint_scene.cpp` | end-to-end scene + golden frames |

Scheduling: `Glint.cpp` registers passes on the existing `FrameGraph` (`FrameGraph.h:60-90`).
Atlas, page table, and probe atlases are **imported/persistent** resources (the graph does not own
storage buffers today); the per-frame capture atlas and trace targets are transients. One compute
queue only (`docs/rhi-v2.md`), so no async compute in L2.

### 14.4 Passes and budgets (720p, Intel UHD, 30 fps gate)

| # | Pass | Resolution | Budget |
|---|---|---|---|
| 1 | `glint.cull` (CPU) | — | <=0.3 ms, 8k groups |
| 2 | `glint.capture` | capture atlas 512^2, <=64 pages | <=2.5 ms |
| 3 | `glint.atlas_write` | dirty rects | <=0.4 ms |
| 4 | `glint.lighting.direct` | 1/16 atlas area | <=1.5 ms |
| 5 | `glint.probe.trace` | 1/4 indirect atlas, 9 rays | <=2.0 ms |
| 6 | `glint.probe.integrate` | 1/4 atlas | <=0.5 ms |
| 7 | `glint.trace.screen` | half-res | <=1.5 ms |
| 8 | `glint.trace.cache` | half-res, compacted | <=1.0 ms |
| 9 | `glint.reflection.resolve` | half-res | <=0.8 ms |
| 10 | `glint.reflection.denoise` | half-res + full-res | <=1.2 ms |
| 11 | `glint.composite` | full-res | <=0.3 ms |

Total L2 budget: <=12 ms at 720p on UHD. If exceeded, the documented knobs are: capture pages/frame,
atlas size, probe spacing, trace downsample, and disabling radiosity (`--glint-bounce=0`).

Memory: 2048^2 atlas with albedo RGBA8 (16 MB), normal RG8 (8 MB), depth R16 (8 MB), emissive
R11G11B10 (8 MB), direct/indirect RGBA16F (32 MB each), probe atlas 512^2 x RGBA16F (2 MB) — about
106 MB. L2a ships 1024^2 to stay under 64 MB; 2048 is a quality option.

### 14.5 Milestones and gates

**L2a — cache core (no GI yet).**
Card generation, page table, allocator, CPU cull, capture, direct lighting, cache sampling.
Gate: a cube shows 6 correct cards; a 200-card scene has no overlapping allocations and stable
frame time; page table unit tests green; direct-lit surfaces match the deferred path within 1 LSB
except at card seams; no validation errors.

**L2b — screen traces + rough reflections.**
HZB, screen trace, cache fallback sample, resolve, temporal + bilateral, IBL fallback.
Gate: reflections of the courtyard with roughness 0..0.5; <=1 px holes; no ghosting above 0.5% of
pixels on a moving camera; 720p <=2.5 ms for trace+resolve+denoise.

**L2c — one bounce.**
Probe trace + SH + integration into the indirect atlas; direct+indirect final lighting.
Gate: courtyard bounce within 10% of a path-traced reference (gate), no visible probe
blockiness at 8-texel spacing, no feedback loop over 300 frames (static scene converges, no
brightening drift).

**L2d — residency hardening.**
Sub-allocation bins if waste >25%, GPU feedback histogram, eviction tuning, frozen-cache debug mode,
atlas resize handling.
Gate: 60 s camera sweep at 30 fps with no allocation failure; atlas waste <15%; capture queue never
starves visible cards.

**L2e — polish.**
Card sharing for instanced props (optional), emissive capture, debug views (cards, pages, last
used, probe SH), stats overlay.
Gate: docs + screenshots + perf capture committed; `--glint` off by default and bit-identical to
today.

### 14.6 Tests

Unit (CPU, deterministic):

- allocator: allocate/free/evict sequences never overlap; fragmentation bounded; page table
  round-trips; parent fallback chosen for every unmapped page.
- resolution: distance/extent/aspect table matches expected power-of-two levels; clamps at min/max.
- scheduler: given a request histogram and budget, the selected set is the nearest bins with a
  partial last bin; locked requests precede hi-res.
- feedback: tile jitter cycles through all positions; hit threshold; unique cap.

GPU/integration:

- golden frames: cube cards, courtyard direct, courtyard bounce, reflective floor, moving-camera
  ghost test.
- invariants as image checks: no black texels with `bValid` (depth sentinel), no seam line along
  page boundaries (scan for 1-px discontinuities), no cache self-illumination (static scene
  radiance is non-increasing over 300 frames within epsilon).
- perf: `whale_bench` scene with 2k cards; assert <=12 ms L2 total at 720p on UHD and no allocation
  spike above 2x steady state.

### 14.7 Defer list (explicit)

| Deferred | Why | Revisit when |
|---|---|---|
| Hardware ray tracing (BLAS/TLAS, hit lighting, self-intersection modes) | no RT hardware in CI | after R1 |
| ReSTIR reservoirs / spatiotemporal resampling | needs RT rays and a denoiser stack; L1 probes + screen trace cover L2 gate | L3 or after L2e |
| Radiance cache clipmaps for rough reflections | L1 owns probes; duplicating it now doubles cost | after L1 probe grid lands |
| Far field / world cache | no streaming world in L2 scene | W1 or large-world demo |
| Card sharing between instances, downsample-from-self | memory win only, adds bookkeeping | L2e if atlas pressure is real |
| Atlas sub-allocation bins | whole-page waste acceptable at 1024^2; bins are a measured optimization | L2d, only with data |
| BC compression / UAV aliasing | format support and CI complexity; uncompressed fits budget | after P1 virtual texturing |
| Nanite/visibility-buffer card capture | no virtual geometry yet | after N1/N2 |
| Translucency capture, front-layer reflections, water | separate reflection passes with their own history | after L2e |
| Substrate closures, stochastic lighting | our material model is single-layer | S1 |
| Multi-view / stereo / MGPU | single view in L2 | VR work |
| Heightfield/RVT landscape tracing | landscape exists (R7) but cache capture path is extra | L2f if terrain GI is needed |
| GPU priority histogram / async compute | CPU histogram fits 8k groups; one queue | L2d/perf pass |

### 14.8 Public references for Room B

Room B must design from these (or equivalents), not from UE:

- HZB / screen-space ray tracing: McGuire & Mara, "Efficient GPU Screen-Space Ray Tracing" (JCGT
  2014); hierarchical-Z occlusion culling (GPU Pro 5).
- GGX visible-normal sampling: Heitz, "Sampling the GGX Distribution of Visible Normals" (JCGT
  2018).
- Virtual surface caching / feedback: van Waveren, "Virtual Texture Mapping 101"; id Software
  virtual texturing talks; "GPU-driven" feedback compaction (any public hash-compaction writeup).
- Probe GI: Majercik et al., "Dynamic Diffuse Global Illumination" (2019) for L1; irradiance
  probes / L1 SH from Ramamoorthi & Hanrahan (2001).
- Denoising: SVGF (Schied et al. 2017) for the variance-guided bilateral idea; TAA history
  rejection from Karis, "High-Quality Temporal Supersampling" (2014).
- ReSTIR (deferred): Bitterli et al. 2020; ReSTIR GI (Ouyang et al. 2021).
- Radiosity/probes: "Radiosity: A Programmer's Perspective" for the SH transfer intuition.

### 14.9 Room B handoff

- Room B gets this document, `docs/deferred.md`, `docs/screen-space.md`,
  `docs/design/renderer2-spec.md`, `docs/rhi-v2.md`, and the public references above. It must not
  open `resources/UnrealEngine`.
- New code must not use reference names, bit layouts, comments, or constants that exist only
  because the reference chose them. Section 14.2 is the authoritative layout; if an implementer
  wants to change it, the change is recorded here with a reason and a test.
- The feature report must include a "Sources read" table (below), a statement that the two-room split
  was used, and a provenance log mapping each algorithm to a public source.

---

## 15. Not verified / open questions

- Default `LumenMaxRoughnessToTraceReflections` and the reflection-quality-to-sample mapping live in
  post-process settings and were not traced to a numeric default; Glint should pick its own
  (0.4 default, 0.6 for foliage).
- The exact temporal blend weight formula for reflections beyond the neighborhood clamp and
  `alpha = 1/(1+frames)` pattern was not fully read (denoiser tail). L2 will use
  `alpha = max(1/(1+frames), min_alpha)` with a documented constant.
- `LumenSceneDirectLighting.usf` per-light tiling details were only skimmed; L2 should reuse the
  existing R2 cluster grid instead of copying that design.
- Card generation at cook time (MeshCardRepresentation) lives outside the Lumen directory and was
  not read. L2 defines its own cook output (6 face boxes per mesh, per-LOD) in
  `docs/design/hlod-handoff.md` style.
- SDF generation and its atlas are outside the read set (section 8.0); Glint L2 does not use SDFs.
- Radiosity probe occlusion (ray-traced probe visibility) is off by default in the reference; L2
  should keep it off and rely on plane weighting.

---

## 16. Sources read

| Path | Concrete fact used |
|---|---|
| `Lumen/Lumen.h` | 128/127 page sizes, res levels 3..11, tile 8, 16 distance buckets, feature switches |
| `Lumen/LumenSceneData.h` | card/page-table/allocator structures, residency heaps, atlas resources |
| `Lumen/LumenScene.cpp` | atlas sizing, page mapping, realloc/free, mip hierarchy, eviction, page-table packing |
| `Lumen/LumenSceneExtension.h` | primitive-group ownership, per-view/GPU scene data |
| `Lumen/LumenMeshCards.cpp` | 6-direction cards, merged instances, heightfield card, area culling, res-level bias, mip desc |
| `Lumen/LumenSceneCardCapture.h/.cpp` | capture atlas rects, ortho page projection, LOD selection, capture targets |
| `Lumen/LumenSurfaceCache.cpp` | layer formats, compression modes, atlas creation, capture->atlas copy, lighting copy |
| `Lumen/LumenSurfaceCacheFeedback.*` | 16 px tiles, 2x u32 elements, hash/compaction/readback, request generation, jitter |
| `Lumen/LumenSurfaceCacheSampling.ush` | page decode, border remap, card select, depth weight, lighting sample, feedback write |
| `Lumen/LumenSurfaceCache.ush` | depth sentinel, albedo decode/boost, final lighting formula, surface data fetch |
| `Lumen/LumenCardCommon.ush` | card/page/mesh-cards/heightfield GPU layouts, card geometry helpers |
| `Lumen/LumenCardBasePass.ush` | captured channel encoding (sqrt albedo, card-space normal, emissive) |
| `Lumen/LumenCardPixelShader.usf` | raster capture entry |
| `Lumen/LumenCardComputeShader.usf` | Nanite tile shading path |
| `Lumen/LumenCardTile.ush` | card tile packing and per-light tile structs |
| `Lumen/LumenCardTileShadowDownsampleFactor.ush` | per-tile uniform-shadow bitmask (8 dwords * 8x8 tile) |
| `Lumen/LumenSceneRendering.cpp` | frame budgets, cull tasks, desired resolution, request processing, capture atlas sizing, update pass order |
| `Lumen/LumenSceneLighting.h/.cpp` | update factors, priority inputs, pass order, card update contexts |
| `Lumen/LumenSceneLighting.usf` | priority bucket formula, tile update lists, lighting copy to atlas |
| `Lumen/LumenSceneDirectLighting.usf` | per-texel direct lighting, tile-uniform shadow vote |
| `Lumen/LumenSceneDirectLighting.cpp` | per-method shadow-ray biases, max lights per tile, batch shadow switch |
| `Lumen/LumenRadiosity.h/.cpp` | probe spacing/resolution, atlas init, pass order, biases, temporal |
| `Lumen/Radiosity/LumenRadiosity.ush/.usf` | probe jitter, plane weight, probe filter, SH, integrate |
| `Lumen/LumenSoftwareRayTracing.ush` | cone setup, mesh SDF steps/expansion, heightfield march, global SDF card interpolation, trace order |
| `Lumen/LumenMeshSDFCulling.cpp/.usf` | froxel grid, view/grid cull, buffer sizing, object packing |
| `Lumen/LumenHeightfields.h/.cpp` | single-card landscape, steps, receiver bias, enable rules |
| `Lumen/LumenReflections.h/.cpp` | reflection parameters, config, full pass pipeline, resolve/denoise order |
| `Lumen/LumenReflectionTracing.cpp` | screen trace settings, compaction, near/far ordering, HWRT switch |
| `Lumen/LumenReflectionTracing.usf` | screen trace hit validation, tile dispatch, compaction, voxel trace |
| `Lumen/LumenReflections.usf` | downsample, tile classification, GGX ray gen, cache cut distance |
| `Lumen/LumenReflectionCommon.ush` | tile jitter, ray distance encoding, ray data struct |
| `Lumen/LumenReflectionResolve.usf` | D_GGX/pdf sample weighting, reconstruction |
| `Lumen/LumenReflectionDenoiserTemporal.usf` | YCoCg neighborhood, dual history, second moment, mirror shortcut |
| `Lumen/LumenReflectionDenoiserSpatial.usf` | variance-driven spatial filter, roughness-scaled kernel, disocclusion boost, Hammersley disk |
| `Lumen/LumenCompositeBackgroundVisibility.usf` | background visibility composite |
| `Lumen/LumenReSTIRGather.h/.cpp` | reservoir layout, downsample/spatial/temporal/bilateral knobs, pass order |
| `Lumen/LumenReSTIRGather.usf` | RIS update/merge, initial sampling, Jacobian, temporal/spatial resampling, upsample |
| `Lumen/LumenHardwareRayTracingCommon.h/.cpp/.ush` | pullback bias, far-field bias, max iterations, self-intersection modes, cache sampling distance |
| `Lumen/LumenReflectionHardwareRayTracing.cpp` | reflection HWRT biases and hit-lighting switch |
| `Lumen/LumenViewState.h` | temporal state ownership (reflections, ReSTIR, radiance cache) |
| `Lumen/LumenRadianceCache.h`, `LumenRadianceCacheInterpolation.h` | clipmap radiance cache for rough rays (6 clipmaps, min 8) |
| `Lumen/LumenDiffuseIndirect.cpp` | card-grid froxel size 64, log-Z params, trace distances |
| `Lumen/LumenTracingUtils.h` | shared tracing parameter structs (read for wiring) |

No reference source was copied into this document; only behavior, numbers, and line citations.
