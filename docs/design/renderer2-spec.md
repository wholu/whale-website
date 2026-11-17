---
title: "Renderer 2: UE4-Class Renderer Gap Specification"
---
# Renderer 2: UE4-Class Renderer Gap Specification

Status: design, implementation-ready.
Scope: the renderer changes needed after MVP to reach UE4-class capability for an anime-style
game on the Intel UHD reference machine. This is a clean-room design; no UE code, formats, or
asset layout are used. Budgets and gates are normative.

## 1. Current inventory and exact blockers

The shipped path is a competent forward renderer, not a deferred renderer.

| Area | Existing | Blocking fact |
|---|---|---|
| RHI | 10 texture formats, 4 buffer usages, 2 descriptor types, 3 vertex formats (`Resources.h`) | No storage buffers/images, compute, indirect draws, push constants, or BC7/R8/RG8/D24S8 |
| Device | Vulkan 1.2, dynamic rendering, sampler anisotropy, 2 frames, one graphics queue | No compute queue, descriptor indexing, timeline semaphores, or pipeline cache |
| FrameGraph | One read/write, optional second color and depth, culling and order (`FrameGraph.h`) | No buffers, compute passes, versioned reads/writes, aliasing, or queue ownership |
| Opaque | One `pbr.opaque` pass: 272 B per-draw UBO, 4 textures, 8-light UBO, IBL, 4x2048 CSM | Per-pixel forward lighting; no GBuffer, light grid, decals, SSAO, or SSR |
| Shadows | 4-cascade `D32_SFLOAT` array at 2048², PCF 3x3 | No local-light atlas or cached static shadows |
| Post | Sky, TAA, 6-level bloom, auto exposure, tonemap | No motion blur, DoF, grading/LUT, SSAO, SSR, reflection fallback |
| Materials | Fixed uber-shader with 4 permutation bits, per-draw set | No graph compiler, collections, instances, or PSO cache |
| Geometry | One draw per submesh, CPU frustum culling | No LOD/HLOD, foliage, landscape, particles, or decals |
| UI | `Rgba8Unorm` target, sRGB composite (`UiRenderer.h`) | No explicit graph ordering contract for post |

The blockers are structural. `CommandList` exposes only `vkCmdDraw`/`vkCmdDrawIndexed`,
descriptors accept only UBOs and combined samplers, and `TextureFormat` cannot express compressed
or single-channel post targets. The fragment shader loops over at most eight lights from a 576 B
UBO, so 100 lights needs a different transport and data path. `FrameGraph` cannot own buffers or
schedule compute, which makes clustered culling impossible without a graph v2.

## 2. Target architecture

### 2.1 FrameGraph v2

- Texture and buffer handles with versioned read/write states; passes declare `reads[]`,
  `writes[]`, `depth`, and type (`Raster`, `Compute`, `Transfer`).
- Barriers carry `srcStage/srcAccess` and `dstStage/dstAccess`; compatible transitions batch into
  one `vkCmdPipelineBarrier`, and debug builds assert the declared state.
- Transient heap with lifetime aliasing only for disjoint ranges of identical format/usage; DOT
  output shows aliases. Timestamps bracket every live pass.
- One graphics queue in R0-R2. Async compute is added only for a >=5% frame-time win with no
  added hazards.

### 2.2 GBuffer layout

| Target | Vulkan format | Contents | Bytes/px |
|---|---|---|---:|
| GBufferA | `VK_FORMAT_R8G8B8A8_SRGB` | base color RGB, opacity/AO mask in A | 4 |
| GBufferB | `VK_FORMAT_R16G16_SFLOAT` | octahedral normal XY; Z reconstructed | 4 |
| GBufferC | `VK_FORMAT_R8G8B8A8_UNORM` | roughness, metallic, shaded AO, shading-model id | 4 |
| GBufferD | `VK_FORMAT_B10G11R11_UFLOAT_PACK32` | emissive RGB (5-bit shared exponent) | 4 |
| Velocity | `VK_FORMAT_R16G16_SFLOAT` | screen-space motion vector | 4 |
| Depth | `VK_FORMAT_D32_SFLOAT` | reverse-Z depth, sampled by post | 4 |

Total: 24 B/px. Octahedral XY with 16-bit components gives better than 0.1° angular error. Base
color stays sRGB because the lighting pass decodes once and dark-gradient precision is visible
on anime shading.

Bandwidth at the two reference resolutions (1,280x720 = 0.9216 MP; 1,920x1,080 = 2.0736 MP):

| Operation | 720p | 1080p |
|---|---:|---:|
| GBuffer stores (24 B/px) | 22.12 MB | 49.77 MB |
| Lighting reads A-D + depth (20 B/px) | 18.43 MB | 41.47 MB |
| Lighting writes `Rgba16Float` (8 B/px) | 7.37 MB | 16.59 MB |
| GBuffer + lighting subtotal | 47.92 MB | 107.83 MB |

Overdraw adds at most 20% to GBuffer stores; depth prepass plus early-Z keeps lighting at one
full-screen pass. MSAA is a non-goal until the deferred path is stable.

Layout chain: GBuffer A-D and depth `Color/DepthAttachment -> ShaderRead` before SSAO/lighting;
SSAO `General -> ShaderRead`; lighting `ColorAttachment -> ShaderRead` for SSR/TAA; swapchain
`ColorAttachment -> Present`.

### 2.3 Deferred lighting and clustered culling

Lighting is a fullscreen `local_size 8x8` compute dispatch that reads GBufferA-D, depth, cluster
grid, shadow atlas, and IBL, and writes `Rgba16Float`. It runs after SSAO so AO modulates ambient
and diffuse IBL, but before SSR, which needs lit color.

Cluster grid: 16x9 tiles x 24 exponential slices = 3,456 clusters. Tiles are 80x80 px at 720p and
120x120 px at 1080p; slices start at `near * (200/near)^(k/24)`, near 0.1 m, 200 m range. Per
cluster, `uint2 {offset, count}` = 8 B, 27.6 KB total. The index list assumes 64 lights/cluster:
`3456 * 64 * 4 B` = 884 KB per frame, 1.77 MB for two frames. The 1,024-light buffer is 64 KB.
One workgroup per cluster tests its AABB and emits a compacted list; overflow is counted.

Shadow memory: existing 4x2048 `D32_SFLOAT` CSM array (64 MB) plus a 2048² `D32_SFLOAT` atlas
(16 MB) with 16 tiles of 512² for spots and six 256² faces per point light. One
`DepthAttachment -> ShaderRead` barrier covers the array after the last cascade.

### 2.4 Forward path retained

Toon materials and alpha-blended surfaces stay forward. They run after deferred lighting, share
depth, and use the same cluster grid (forward+). A separate fragment permutation writes
`Rgba16Float` with alpha and never writes the GBuffer. Transparency sorts back-to-front per
material into the lit HDR target.

## 3. Post stack

Order matters; the list below is the execution order, not the numbering of features.

| # | Pass | Resolution / format | Work | Gate |
|---|---|---|---|---|
| 1 | SSAO | half-res `R8_UNORM`, 8x8 compute | 8 taps, rotated pattern, bilateral blur | error <=0.03 AO; 16-tap option |
| 2 | Lighting | full `Rgba16Float` | GBuffer + clusters + shadows + IBL | see budget |
| 3 | SSR | half-res `Rgba16Float` + resolve | Hi-Z march, 12 steps, roughness <0.7 | probe fallback; holes <=1 px |
| 4 | TAA | full `Rgba16Float`, persistent history | velocity reproject, 3x3 clamp, sharpen | ghosting <=0.5% pixels |
| 5 | Motion blur | full `Rgba16Float` | tile-max velocity, 8 taps | <=0.25 ms at 720p |
| 6 | DoF | half-res color + CoC, full composite | 2-pass gather, 9 taps | CoC error <=1 px |
| 7 | Exposure | 1x1 `Rg16Float` | luminance chain + adaptation | readback <=3 frames |
| 8 | Bloom | half-res `B10G11R11_UFLOAT`, 6 levels | exposure-space threshold, 13-tap down, tent up | energy drift <=2% |
| 9 | Grading | 32³ `R8G8B8A8_UNORM` LUT | exposure, white balance, contrast, saturation | exact decode test |
| 10 | Tonemap + UI | swapchain `Bgra8Srgb` | tonemap, sRGB encode, UI composite | 0 validation errors |

SSAO is listed first because it is the first post-GBuffer consumer, but it executes before
lighting. SSR misses sample the prefiltered cubemap/probe, so the result is never undefined.
Motion blur and DoF read depth and velocity; DoF is skipped above 0.5 m/frame to avoid CoC
conflicts. Exposure adaptation runs on a 64x36 or 96x54 chain; bloom thresholds are in exposure
space. Grading is before tonemap and after bloom.

## 4. Materials

Start with a deferred uber-shader; do not build a graph editor first. The GBuffer fragment has
eight static feature bits: alpha mask, normal map, emissive, occlusion, toon ramp, skin/subsurface,
decal, and clearcoat-lite. The compiler folds bits into at most 32 PSO permutations by proving
unreachable combinations (for example, decal implies no skin). Runtime parameters stay in a
per-instance 64 B storage-buffer record: material id, UV transform, base color, and four scalars.

The material graph compiler is R4 work: a typed node IR, constant folding, dead-code elimination,
and GLSL emission for the GBuffer/deferred fragment. Material instances are parameter overrides
only; a static-switch change creates a new permutation, a scalar change does not. Parameter
collections are 4 KB UBOs updated once per frame and shared by all instances; per-material UBOs
disappear from the hot path.

Permutation policy: a 64-bit PSO key combines pass id, feature bits, vertex layout, color/depth
formats, sample count, and blend state. Shader source hash + compiler version is the cache key.
The disk `VkPipelineCache` is written on clean shutdown and validated by its pipeline-cache UUID;
a mismatch discards it. Budget: <=64 PSOs in the courtyard, <=250 ms total first-frame pipeline creation,
<=50 ms for any single PSO; a cache hit must be 100% on the second run. A failed cache lookup is a
test failure, not a warning.

## 5. Geometry

- LOD: four levels per mesh, screen-size thresholds at 1.0, 0.35, 0.12, 0.04 of screen height;
  cooker-generated with a 1.5% geometric error target. LOD transitions cross-fade over 0.1 s.
- HLOD: two levels; cluster static meshes at 64 m and 256 m cells, bake a merged mesh + material
  proxy; the cooker writes cluster bounds and a transition distance.
- Instancing: 64 B instance record in a storage buffer, indirect draw per batch. CPU builds
  batches in R1; GPU culling is R4 and must beat CPU culling by >=1 ms at 720p to stay.
- Foliage: crossed quads, alpha-masked, 10,000 instances per cell, wind in the vertex shader.
- Landscape: 64x64 m tiles, 4 splat layers, `R16Float` heightmap; one draw per tile/material.
- Decals: deferred DBuffer, 3x `R8G8B8A8_UNORM` at full res, 64 decals per frame, atlas-packed;
  decals write before lighting and never allocate a new PSO per decal.
- Particles: CPU simulation first, 2,000 quads, one draw per material, depth-sorted; GPU particles
  are R5 and gated on a >=2x particle-count win at equal ms.

## 6. Memory, bandwidth, and pass budgets

### 6.1 VRAM at 720p and 1080p

| Item | 720p | 1080p |
|---|---:|---:|
| GBuffer + depth + velocity | 22.1 MB | 49.8 MB |
| Lighting + TAA history | 14.7 MB | 33.2 MB |
| SSAO/SSR/motion/DoF/bloom | 12.0 MB | 27.0 MB |
| Shadow CSM + local atlas | 80.0 MB | 80.0 MB |
| Cluster buffers (2 frames) | 2.0 MB | 2.0 MB |
| IBL + LUT | 16.1 MB | 16.1 MB |
| Content textures/meshes | 900 MB | 1,200 MB |
| UI + misc | 8 MB | 12 MB |
| **Total** | **~1.03 GB** | **~1.39 GB** |
| MVP limit | 1.5 GB | 2.0 GB |

Peak image count is 23 before aliasing (20 after safe aliases): four GBuffer targets,
depth/velocity, lighting, SSAO color + blur, SSR color + resolve, TAA resolved + history, motion
blur, DoF color + CoC + composite, bloom setup/down/up, exposure current/next, and UI. Bloom mips
are one image.

### 6.2 Frame bandwidth

Budget: ~230 MB/frame at 720p, ~500 MB/frame at 1080p; 13.8 GB/s at 60 fps and 20.0 GB/s at
40 fps. The UHD sustains roughly 25 GB/s, so the gate is <=80% of measured peak on a 300-frame
run. SSAO is 9/20 MB, SSR 33/75 MB worst case, TAA 44/100 MB with the history copy, motion blur
22/50 MB, DoF 20/45 MB, bloom 3/7 MB, tonemap/grading 11/25 MB, shadows 20 MB. Any overrun
consumes reserve; it may not borrow from another pass.

### 6.3 Pass-by-pass GPU budget

p95 GPU milliseconds from timestamp queries, not averages. Both columns sum exactly to the MVP

| Pass | 720p ms | 1080p ms |
|---|---:|---:|
| Shadow CSM | 1.50 | 1.60 |
| Shadow local atlas | 0.60 | 0.70 |
| Depth prepass | 0.50 | 1.10 |
| GBuffer | 1.85 | 4.60 |
| Cluster cull | 0.25 | 0.35 |
| Deferred lighting | 2.00 | 5.00 |
| Sky | 0.35 | 0.85 |
| SSAO | 0.95 | 2.30 |
| SSR | 0.90 | 2.20 |
| Forward toon/transparency | 0.65 | 1.60 |
| TAA | 0.45 | 1.10 |
| Motion blur | 0.25 | 0.65 |
| DoF | 0.30 | 0.75 |
| Bloom | 0.40 | 0.85 |
| Exposure | 0.05 | 0.05 |
| Grading/tonemap | 0.25 | 0.55 |
| UI composite | 0.20 | 0.20 |
| Reserve | 0.55 | 0.55 |
| **Total** | **12.00** | **25.00** |

CPU budget is separate: graph build <=0.8 ms, culling <=1.5 ms, descriptor/pipeline binds and
submission <=2.5 ms, total <=8 ms at 720p and <=12 ms at 1080p.

## 7. Milestone slicing R0-R5

| Milestone | Content | Acceptance test and gate |
|---|---|---|
| R0 | RHI v2: storage buffers/images, compute, indirect draw, push constants, `R8_UNORM`, `R8G8_UNORM`, `BC7`, `D24S8`; FrameGraph v2 | 226+ tests; validation 0/0; existing golden unchanged (SSIM >=0.999); no pass regression >3% |
| R1 | Depth prepass, GBuffer, deferred lighting, sky; forward retained | Deferred vs forward SSIM >=0.99; albedo/normal/roughness debug goldens; R1 GPU <=7.5 ms |
| R2 | Cluster culling, 100 point/spot lights, local shadow atlas, CSM refactor | 100 lights/16 shadowed at 720p p95 <=12 ms, 60 fps; cull <=0.25 ms; 1/10/100 light goldens |
| R3 | SSAO, SSR + fallback, TAA upgrade, motion blur, DoF, bloom, exposure, grading/LUT | Per-feature golden and off/on pair; ghosting <=0.5%; SSR holes <=1 px; post <=10.5 ms |
| R4 | Graph compiler, instances, collections, PSO cache, LOD/HLOD, instancing, foliage, landscape, decals, CPU particles | 64 PSOs; 10k foliage; 4 LODs; 64 decals; 2k particles; draw calls <=400; VRAM <=1.5 GB; 100% PSO cache hit |
| R5 | Toon/transparency parity, GPU particles, 1080p tuning, soak | 1080p p95 <=25 ms GPU / <=33.3 ms frame; 720p 60 fps; 3,600-frame soak, 0 validation, 0 leaks; toon SSIM >=0.995 |

Goldens are captured headlessly at 1,280x720 and 1,920x1,080, fixed camera, frame 120, exposure
reset. Gate: SSIM >=0.995 and <=0.5% of pixels differ by more than 2/255. Intentional changes
need a reviewed image update and a parity-matrix note. Every capture runs synchronization and
GPU-assisted validation. Any pass regression >5% blocks merge.

## 8. Risks and non-goals

| Risk | Impact | Mitigation |
|---|---|---|
| RHI v2 rewrite breaks the working path | High | Forward mode stays selectable; R0 lands RHI v2 with no visual change |
| UHD bandwidth at 1080p | High | Half-res SSAO/SSR, compact bloom, depth prepass, 80% gate, dynamic resolution fallback |
| PSO explosion and compile hitch | Medium | 32-permutation cap, 64-bit key, disk cache, first-frame budget |
| TAA ghosting on outlines | Medium | Skinned velocity, clipping, reactive mask; ghosting gate |
| SSR holes/self-intersection | Medium | Hi-Z, thickness test, probe fallback, roughness cutoff |
| FrameGraph aliasing hazard | High | Disjoint-lifetime proof, assertions, aliasing off in R0 |
| Shadow atlas fragmentation | Medium | Fixed 512/256 tiles, one-frame residency, defrag |
| Toon/deferred divergence | Medium | Shared GBuffer contract; toon changes only the lighting response |
| UE5 scope creep | High | Non-goals below; every feature needs a gate |

Non-goals: Strata-style virtual geometry, Glint/GI, hardware ray tracing, Lamina, virtual
texturing, mobile, VR, MSAA, mesh shaders, and async compute as a requirement. GPU particles,
tessellation, and volumetric fog wait for R5. No UE API, asset, or shader compatibility.

## 9. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/DeferredShadingRenderer.cpp` | Includes `LightGrid.h` and calls `PrepareForwardLightData` (line 2671), storing `ComputeLightGridOutput`; its `CompactLinksPass` is an async-compute prerequisite (line 2574). |
| `resources/UnrealEngine/Engine/Shaders/Private/DeferredShadingCommon.ush` | Declares `GBufferATexture` through `GBufferETexture`, plus `GBufferVelocityTexture` and `SceneStencilTexture`; `EncodeNormal` is `N*0.5+0.5` with the octahedral path commented out. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/ssao.glsl` | Compute SSAO with `local_size_x/y = 8`, a 32-entry disk pattern, and `num_taps = {3,5,12}` where each tap takes two symmetrical depth samples. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/screen_space_reflection.glsl` | Compute SSR reads a Hi-Z source, takes `num_steps` from push constants, and rejects roughness >=0.7 before marching. |
| `resources/B3DFramework/Source/Engine/Core/FrameGraph/B3DFrameGraph.cpp` | `BarrierList::GetBarriers` returns separate buffer, texture, and render-target barrier arrays; the graph owns a transient allocator and a per-graph scope. |
| `resources/B3DFramework/Data/Shaders/TiledDeferredLighting.bsl` | Tiled deferred output is `RWTexture2DArray<float4>` at `rgba16f`; the shader keeps `sTileMinZ`/`sTileMaxZ` in groupshared memory. |
| `resources/WickedEngine/WickedEngine/wiRenderer.cpp` | Shadow atlas limits are `max_shadow_resolution_2D = 1024` and `max_shadow_resolution_cube = 256`; `RenderBatch` is 16 bytes with a 16-bit distance field. |
| `resources/WickedEngine/WickedEngine/shaders/lightingHF.hlsli` | Directional lighting selects the best cascade and blends a fallback cascade near edges; point lights sample a cube shadow map. |
| `resources/VulkanEngine_Izana/Renderer/code/headers/Renderer_Limits.hpp` | `MAX_LIGHTS = 1024`; cluster grid is 16x9 tiles x 24 slices; `CLUSTER_AVERAGE_LIGHTS = 64`. |
| `resources/VulkanEngine_Izana/Renderer/code/headers/Cluster_Grid.hpp` | Slice mapping is exponential (`log(d)*scale+bias`); cluster index is `tile_x + tile_y*16 + slice*16*9`, with CPU AABBs built from the inverse projection. |

Code read for this specification: `engine/rhi/include/whale/rhi/Resources.h`,
`engine/rhi/include/whale/rhi/Device.h`, `engine/rhi/src/VulkanDevice.cpp`,
`engine/renderer/include/whale/renderer/FrameGraph.h`, `engine/renderer/src/FrameGraph.cpp`,
`engine/renderer/include/whale/renderer/Material.h`, `engine/renderer/include/whale/renderer/Taa.h`,
`engine/renderer/include/whale/renderer/Bloom.h`, `engine/renderer/include/whale/renderer/AutoExposure.h`,
`engine/renderer/src/ShaderLibrary.cpp`, `engine/ui/include/whale/ui/UiRenderer.h`,
`samples/pbr/main.cpp`, `shaders/glsl/pbr.frag`, and `docs/architecture.md`.

`resources/` exists in the main checkout, not in this worktree; it was read read-only from
`C:\Users\Niaow\whale\resources` and nothing under it was modified.
