---
title: "Deferred: GBuffer and directional lighting (R1)"
---
# Deferred: GBuffer and directional lighting (R1)

Status: implemented.
Scope: the first renderer-2.0 milestone after R0. The forward path is unchanged and remains the
default; `whale_pbr --deferred` selects the GBuffer + compute lighting path.

## 1. Summary

R1 replaces per-pixel forward lighting for opaque PBR materials with:

1. one four-target GBuffer raster pass plus depth,
2. one fullscreen `8x8` compute lighting pass that reconstructs world position from depth and
   evaluates the cascaded sun, the two point lights, split-sum IBL and the procedural sky,
3. the existing bloom / exposure / tonemap chain reading the lit `Rgba16Float` image.

Toon materials, alpha-masked draws and transparent draws stay forward. `--toon` ignores
`--deferred` (the sample logs a warning) so the stylized path keeps its existing permutation.

Strata virtual geometry fills the same GBuffer when `--strata` is combined with `--deferred`
(§6.1 of `docs/strata.md`); the lighting pass, Glint, SSAO and SSR are unchanged because they
consume only the GBuffer targets. Strata and mesh draws therefore share one lighting input.
`--strata-sw-gbuffer` is a second producer for the same targets: it resolves the software-raster
visibility buffer into albedo/normal/material/velocity/depth (see
`docs/strata-visibility-shading.md`) and leaves this lighting pass untouched.

## 2. GBuffer layout

| Target | Vulkan format | Usage | Contents |
|---|---|---|---|
| `gbuffer_albedo` | `VK_FORMAT_R8G8B8A8_SRGB` | ColorAttachment, Sampled | base color RGB (linear, sRGB-encoded), A = material opacity |
| `gbuffer_normal` | `VK_FORMAT_R16G16B16A16_SFLOAT` | ColorAttachment, Sampled | world normal XYZ, A = 1 front face / 0 back face |
| `gbuffer_material` | `VK_FORMAT_R8G8B8A8_UNORM` | ColorAttachment, Sampled | R roughness, G metallic, B AO, A flags / 255 |
| `gbuffer_velocity` | `VK_FORMAT_R16G16_SFLOAT` | ColorAttachment, Sampled | screen-space motion vector (UV/NDC units) |
| `gbuffer_depth` | `VK_FORMAT_D32_SFLOAT` | DepthAttachment, Sampled | depth, reconstructed by the lighting pass |

24 B/px of color plus 4 B/px depth. The flags byte currently uses bit 0 =
`GBufferMaterialFlag::NoShadow`; bits 1-7 are reserved for R2/R3 shading-model ids.

The layout is defined once in `engine/renderer/include/whale/renderer/GBuffer.h` and consumed by the
raster pipeline, the compute pass and the tests. Normals are stored in world space rather than
octahedral coordinates because RGBA16F has enough precision at 720p/1080p and keeps the lighting
shader free of an encode/decode pair. This is the deliberate R1 divergence from the design table in
`docs/design/renderer2-spec.md`; octahedral packing is an R3 bandwidth option.

## 3. Pass order (`--deferred`)

| # | Pass | Type | Notes |
|---|---|---|---|
| 1-4 | `shadow.cascades` | depth raster (one pass, four layers) | unchanged 4x2048 CSM; `--cache-cascades` reuses a layer |
| 5 | `gbuffer` | 4-color MRT raster + depth | clears all targets, draws opaque PBR only |
| 6 | `decal.project` | 3-color MRT raster (R4, optional) | reads GBuffer depth, writes the decal DBuffer |
| 7 | `deferred.lighting` | compute | reads albedo/normal/material/depth (+ DBuffer), writes `Rgba16Float` |
| 8 | `pbr.forward_overlay` | raster (only when needed) | alpha-masked materials load lit color + depth; forward shaded |
| 9 | exposure chain | raster | reads the lit HDR image |
| 10 | `taa.resolve` / history | raster | consumes GBuffer velocity + depth |
| 11 | bloom chain | raster | unchanged dual-filter bloom |
| 12 | `post.tonemap` | raster | unchanged ACES + exposure + sRGB |

The graph culls any pass that does not contribute to the presented image. The GBuffer pass is kept
alive by the lighting reads; the lighting pass is kept by exposure/TAA/tonemap. `deferred.lighting`
declares the shadow array as a read, which both keeps the cascade passes alive and inserts the
`DepthAttachment -> ShaderRead` barrier.

Sky: background pixels (`depth == 1`) are shaded inside the compute pass, so the deferred path does
not add a separate sky raster pass. The forward path keeps `pbr.sky`.

## 4. Lighting scope

- Directional sun from the lights UBO with the existing 4-cascade PCF (`shadow.glsl` reused
  verbatim, including the cascade fade band and normal/constant bias).
- The existing two point lights (range-windowed inverse-square, spot fallback supported).
- Ambient: split-sum IBL (`evaluate_ibl`) with the baked irradiance/prefiltered cubes and BRDF LUT.
- Emissive: **transported in the normal target's alpha channel** (D1). The GBuffer keeps its four
  colour targets; `gbuffer.frag` packs the emitted Rec.709 luminance at
  `GBufferFormats::kEmissiveScale` into `out_normal.a` with a **one-unit bias on the magnitude and
  the facing in the sign**, and `deferred_light.comp` removes the bias and adds the result as a
  neutral term. The bias is what keeps the pre-D1 contract: a non-emitter packs exactly `+1` (front)
  or `-1` (back), so every consumer that only wants the facing keeps reading the same value it did
  before the lane existed. Emission is additive and independent of the albedo (a black body still
  emits), so the deferred pass does not scale it by the surface colour. Before D1 the deferred path
  dropped emissive entirely. A scene without emissive materials is therefore bit-identical to the
  pre-D1 build. The Strata software raster writes the bare facing sign (`+1`/`-1`) because its
  material record has no emissive field, which matches the mesh path for a non-emitter and keeps the
  mesh/visibility A/B parity tests exact. Tested by `tests/unit/renderer/test_gbuffer_emissive.cpp`
  and `tests/unit/renderer/test_strata_sw_gpu_parity_{a,b}.cpp`.
- Alpha-masked materials are shaded by the forward overlay pass, so they keep emissive, toon and
  any future forward-only features.
- Debug views 1 (albedo), 2 (normal), 3 (roughness), 4 (metallic), 5 (AO) and 8 (shadow factor)
  are produced from the GBuffer/lighting. Views 6 (emissive), 7 (cascade tint) and 9 (shadow map
  probes) remain forward-only and fall back to the lit image under `--deferred`.

## 5. Parity

Measured on the Intel UHD reference machine, 1280x720, static camera, frame 2, identical post
settings (`--headless --frames 2 --no-taa --no-auto-exposure`):

| Metric | Forward vs deferred |
|---|---|
| SSIM | 0.999729 |
| pixels > 2 LSB | 4 / 921,600 (0.0004%) |
| max channel delta | 9 / 255 |
| mean absolute error | 0.163 / 255 |

The residual is the 8-bit roughness/metallic/AO encoding in `gbuffer_material` and the 8-bit sRGB
albedo round-trip. Both are within the R1 gate (SSIM >= 0.99, <= 0.5% bad pixels).

Caveats:

- **Sky orientation**: the forward sky pass rasterizes with a positive-height viewport while all
  geometry uses a negative-height viewport. The raster sky is therefore vertically flipped relative
  to the scene, and the R0 golden captures that image. The compute sky reproduces the same mapping
  (`sky_ndc.y = -ndc.y`) so parity holds. Fixing the flip requires an intentional golden update and
  is deferred to R3.
- **Emissive** is transported through the normal target's alpha channel as a single luminance at
  `kEmissiveScale`, biased by one unit so the facing sign survives (see section 4). The stored value
  is luminance, not colour, so a strongly chromatic emitter is reproduced as a neutral source of
  that brightness. A dedicated HDR emissive target would carry the full colour; it costs a fifth
  colour attachment and an MRP renegotiation, which is why D1 chose the free alpha channel.
- **8-bit material targets** quantize roughness/metallic/AO; glossy highlights can differ by a few
  LSB even at identical inputs.
- **Headless capture orientation**: fixed. `capture_to_image()` reversed rows on top of the
  display-oriented tonemap output, so every `--dump-frame` PNG was vertically mirrored relative to
  the window. The extra flip is gone; the TAA resolve and the tonemap already agree on a top-left
  origin. `docs/screenshots/deferred.png` was regenerated with
  `--headless --deferred --frames 60 --no-taa --no-auto-exposure`.
- MSAA, decals, SSAO and SSR are out of scope until later milestones.

## 6. RHI change required by R1

`rhi::PipelineDesc` and `CommandList::begin_rendering_mrt` previously supported two color
attachments (HDR + velocity). The GBuffer needs four, so R1 extends them to 1-4 attachments:

- `PipelineDesc::color_format2` / `color_format3`; `color_attachment_count` accepts 1-4.
- `CommandList::begin_rendering_mrt(std::span<Texture* const> colors, ...)`; the two-texture
  overload delegates to it.
- The render-pass fallback (`--no-dynamic`) caches and creates passes with up to four color
  attachments; framebuffer caching keys on all extra views.

No existing pass changed behavior: the forward path still uses one or two attachments exactly as
before.

The FrameGraph itself now enforces the attachment contract before a pass is appended. Color
targets are a contiguous prefix (`color` -> `color1` -> `color2` -> `color3`); a gap, an MRT
request on the single-target backbuffer, or the same texture bound twice is rejected with a
logged pass name instead of leaving a null attachment for `begin_rendering_mrt()`. Offscreen
passes with one target keep using `begin_rendering()`; 2-4 targets use the MRT entry point.
See `docs/framegraph-mrt.md`.

## 7. Tests

| Test | Kind | What it proves |
|---|---|---|
| `gbuffer_format_contract` | CPU | formats, attachment count, usage flags, depth usage |
| `deferred_pass_contract` | CPU | pass count, descriptor set indices, flags byte |
| `frame_graph_mrt_attachment_contract` | CPU | contiguous 1/2/3/4-target prefixes, gaps at color2/color3, backbuffer and alias rejection |
| `frame_graph_rejects_non_contiguous_mrt` | GPU | gap passes are rejected and DOT still names `write1`/`write2`/`write3` |
| `rhi_mrt_four_color_attachments` | GPU | four-attachment dynamic/fallback rendering, readback |
| `deferred_graph_compiles` | GPU | GBuffer MRT + compute dependency compiles and both passes stay live |
| `deferred_sample_renders_non_black` | GPU (sample) | `whale_pbr --deferred` produces a non-black frame |
| `deferred_matches_forward_parity` | GPU (sample) | SSIM >= 0.99 and <= 0.5% bad pixels against forward |

GPU tests skip cleanly when no Vulkan device is available.

## 8. What R2 (clustered lights) needs

R1 reads the directional sun plus two point lights directly from the existing 576 B light UBO. R2
must add cluster culling and 100 point/spot lights:

1. **Storage buffers (already in R0)**: a `uint2 {offset, count}` cluster range buffer for the
   `16 x 9 x 24` grid (3,456 clusters, 27.6 KB) and a compacted light-index list
   (`3456 * 64 * 4 B` = 884 KB per frame, double-buffered = 1.77 MB). Add a FrameGraph buffer
   registration path so these are versioned by the graph instead of by hand.
2. **Cluster cull pass**: one compute workgroup per cluster, AABB from the inverse projection,
   emits a compacted list and an overflow counter. `add_pass_dependency("deferred.lighting",
   "cluster_cull")` after the cull; `compute_to_graphics_barrier()` when forward+ also consumes the
   list.
3. **Light buffer**: replace the fixed `GpuLight lights[8]` UBO array with a storage buffer of up to
   1,024 records (64 KB), plus a per-cluster index list. The lighting shader iterates the cluster's
   range instead of the global UBO.
4. **Local shadow atlas**: 2048^2 `D32_SFLOAT` with 16 tiles of 512^2 (spots) and six 256^2 faces
   per point light; one barrier after the last atlas write. Directional CSM stays as-is.
5. **Indirect dispatch**: `BufferUsage::Indirect` records for the cull dispatch when the light count
   is GPU-driven; `drawIndirectCount` is already available in R0.
6. **Timing**: keep the per-pass `Profiler` scopes; budget `cluster cull <= 0.25 ms` and
   `deferred lighting <= 5 ms` at 1080p (R1's gate is <= 7.5 ms GPU at 720p).
7. **Parity gates**: 1/10/100 light goldens and a 100-light p95 <= 12 ms gate at 720p.

## 9. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/DeferredShadingRenderer.cpp` | `PrepareForwardLightData` is called with `bAddLightGridData = true` at line 2671 and returns `ComputeLightGridOutput`; the async-compute prerequisite is `ComputeLightGridOutput.CompactLinksPass` (line 2574). |
| `resources/UnrealEngine/Engine/Shaders/Private/DeferredShadingCommon.ush` | `GBufferATexture` through `GBufferETexture`, `GBufferVelocityTexture` and `EncodeNormal` (`N * 0.5 + 0.5`) define the engine's GBuffer contract; the lighting shader decodes `InGBufferA.rgb` at line 821. |
| `resources/B3DFramework/Data/Shaders/TiledDeferredLighting.bsl` | The tiled lighting output is `RWTexture2DArray<float4>` with `layout(rgba16f)` at lines 41-42, and the shader keeps `sTileMinZ`/`sTileMaxZ` in groupshared memory. |
| `resources/B3DFramework/Source/Engine/Core/Renderer/B3DRenderer.cpp` | `RendererViewContext::SetAttachments` loops `ColorAttachments.Size()` and calls `pass.SetColorAttachment(colorIndex, ...)` (lines 33-34), i.e. the renderer is written for an N-attachment MRT rather than a fixed pair. |
| `resources/WickedEngine/WickedEngine/shaders/lightingHF.hlsli` | `light_directional` multiplies the light color by a single `shadow_mask` before BRDF work (lines 58-72), the same shadow-factor flow used here. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/ssao.glsl` | Compute SSAO uses `local_size_x/y = 8` (line 70) and `num_taps = {3,5,12}` where each tap reads two symmetric depth samples (line 39); context for the R3 post chain. |

`resources/` was read read-only from `C:\Users\Niaow\whale`; nothing under it was modified.
