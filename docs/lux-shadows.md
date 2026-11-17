---
title: "Lux local-light shadows"
---
# Lux local-light shadows

Status: implemented. Default off; `--lux-shadows` enables local pages for the Lux clustered light
path. Owner: Lux lane. Feature flags: `--lux-shadows`, `--lux-shadow-pages N`,
`--lux-shadow-debug`.

Lux v1 evaluated local point and spot lights without visibility (`docs/lux.md`, section 5). This
lane adds real per-light depth pages in the Umbra atlas and samples them inside `lux.lighting`, so a
spot or point light can be occluded without changing the directional CSM path.

Module: `engine/renderer/lux/LocalShadowAtlas.{h,cpp}`. Shader:
`shaders/glsl/include/local_shadow.glsl` plus the changed `shaders/glsl/lux_lighting.comp`.
Tests: `tests/unit/renderer/test_lux_shadows.cpp`.

## 1. Page layout

Local pages use the Umbra page format and the same `Depth32Float` array texture.

| Property | Value |
|---|---|
| Page size | 128 x 128 depth texels |
| Spot pages | 1 page per light |
| Point pages | 6 pages per light, one cube face each |
| Page pool | `--lux-shadow-pages N`, 1..512, default 64 |
| Default memory | 64 x 128 x 128 x 4 B = 4.0 MiB |
| Shared atlas | local layers start at `LocalShadowConfig::first_page` |
| With `--umbra` | `first_page = umbra_config.physical_pages`; both producers use one array |
| Without `--umbra` | `first_page = 0`; the local pool owns the atlas |

The directional page table indexes only Umbra's clipmap layers. Local pages are addressed by a
separate std430 record table, so adding them cannot alias a clipmap page:

```
LocalShadowPageGpu (80 B)   mat4 world_to_clip; vec4 record;
                            record.x = atlas layer, .y = face, .z = world texel at mid range,
                            record.w = depth range in metres
LocalShadowLightGpu (16 B)  vec4 pages;  // x first page record, y face count, z range, w kind
LocalShadowUniformsGpu      params, pcss, pcss_samples, receiver (64 B std140)
```

`ClusterLight.spot.z` carries a packed handle: `0` = unshadowed, `N + 1` = local light record `N`.
This avoids the float round-trip of `0xFFFFFFFF`; the old `kInvalidShadowIndex` sentinel is now
zero (`engine/renderer/cluster/ClusterGrid.h`).

## 2. Faces and projection

Spot lights use a perspective projection with a square aspect:

- `fov_y = 2 * outer_angle * spot_fov_padding` (padding 1.04 by default, clamped below 90 degrees);
- near = `max(0.05 m, configured near)`, far = light range;
- the light travel direction is the view forward, and `stable_up()` keeps the basis continuous.

Point lights use the same cube face order on CPU and GPU:

| Face | Direction | Up |
|---|---|---|
| 0 | +X | +Y |
| 1 | -X | +Y |
| 2 | +Y | -Z |
| 3 | -Y | +Z |
| 4 | +Z | +Y |
| 5 | -Z | +Y |

Face selection is the largest absolute component of `world - light_position`, with X before Y
before Z on ties. Each face is a 90 degree perspective projection with `near = max(0.05,
range * 0.01)` and `far = range`.

Seam handling: a receiver selects exactly one face, and every filtered tap is clamped to half a
texel inside that page (`local_shadow_clamp_uv`). A tap can therefore never cross a seam into a
different cube face. This is deliberately simpler than a face-flip scheme: filtering loses at most
one texel at a 90 degree cube edge, and there is no risk of a tap reading a neighbouring face's
depth.

Culling has two stages. The page frustum is built from the stored projection (with the spot FOV
padding) and `LocalShadowDraw::accepts()` additionally applies a conservative cone/AABB test for
spot lights. Point faces use only their face frustum.

## 3. Allocation, budget, and eviction

`LocalShadowAtlas::build_frame()` is deterministic and device-free.

- Requests are the Lux lights selected for shadows this frame, sorted by light index.
- A spot needs one contiguous page; a point needs a contiguous run of six so its face records are
  adjacent.
- When no run is free, the least-recently-requested resident light that was **not** requested
  earlier in the same frame is evicted. Ties break on the lowest slot. Evictions free the victim's
  whole run; allocation retries until the run fits or no victim remains.
- A point light is rejected when the pool cannot form six pages, even if six pages are free in
  fragments. Spots can still use the fragments. The rejected light is reported and samples as lit.
- `retention_frames` (0 by default) releases lights that disappear from the request list.
- `LocalShadowStats` exports requested/shadowed/resident lights, pages used/peak, faces rendered,
  evictions, rejections, and atlas bytes.

The demo selects shadows deterministically: the two static courtyard lights are always included,
then lights are ranked by `intensity * range / (1 + distance_to_camera^2)`, and the selection stops
when the page budget is spent. The chosen list is sorted by light index before allocation. The
default 64-page pool shadows 14 of 1,026 lights (10 point lights + 4 spots = 64 faces).

## 4. Receiver sampling

`shaders/glsl/include/local_shadow.glsl` is included by `lux_lighting.comp` (set 3):

| Binding | Resource |
|---|---|
| 0 | `LocalShadowUniforms` (std140) |
| 1 | page record storage buffer (std430) |
| 2 | light record storage buffer (std430) |
| 3 | `sampler2DArray` on the shared depth atlas |

For one light contribution:

1. Unpack `spot.z`; 0 or a record with `face_count == 0` returns visibility 1.
2. A point receiver picks its face; a spot uses its single page.
3. Apply a normal offset of `page.texel_world * normal_bias`, project, and reject depth outside
   `[0, 1]` or UV outside the page as lit.
4. `reference = ndc.z - constant_bias / depth_range`.
5. With PCSS off, run the same 3 x 3 comparison kernel as the CSM/Umbra paths. With PCSS on, run
   the shared blocker search and Vogel filter from `pcss_common.glsl` — the identical filter used
   by `shadow.glsl`, including the receiver-plane bias.

The exact-evaluation (`candidate_count <= budget`) and stochastic branches both call
`apply_local_shadow`, so shadows do not depend on which estimator path a cluster takes. The
directional sun path is untouched.

Debug (`--lux-shadow-debug`) replaces a shadowed light's contribution with a visibility heat
colour: red is occluded, green is lit.

## 5. Frame graph

`--lux-shadows` adds one pass:

| Pass | Type | Reads | Writes |
|---|---|---|---|
| `lux.shadow_render` | depth array (dynamic layers) | caster meshes | the shared page atlas |
| `lux.lighting` | compute | GBuffer + R2 lists + page records | `lux_raw` |

The pass walks `LocalShadowPlan::draws` at execute time, clears each page layer to 1.0, and draws
opaque then alpha-masked casters accepted by the page frustum/cone. It reuses the Umbra
push-constant depth pipeline (`shadow_depth_umbra*.vert`). `LuxPass::add_to_graph()` declares the
atlas read and `add_pass_dependency("lux.lighting", "lux.shadow_render")`, so the depth render is
ordered before the receiver. Umbra, when also enabled, renders its clipmap pages first; the two
passes write disjoint layer ranges.

Each draw carries `layer = first_page + page`, and that is the same value stored in
`LocalShadowPageGpu::record.x`. The depth pass renders through a per-layer 2D attachment view of
that array layer; the receiver samples `vec3(uv, record.x)`. The frame graph transitions the whole
array once to `DepthAttachment` for the page pass and once to `ShaderRead` before
`lux.lighting`, matching the RHI's whole-image barrier range, so every layer is in the layout the
descriptor declares. No `General` layout is used.

Local pages are re-rendered every frame because the demo lights animate and casters move. The page
allocation is persistent; only the depth content is refreshed.

## 6. Flags

```
--lux-shadows               enable local-light shadow pages (implies --lux)
--lux-shadow-pages N        page pool, 1..512, default 64 (implies --lux-shadows)
--lux-shadow-debug          visibility heat view (implies --lux-shadows)
```

With none of these flags the Lux pass binds zeroed records and a zeroed 1 x 1 single-layer **2D
array** view. The shader declares `sampler2DArray` unconditionally, so the fallback must expose an
array view (`TextureDesc::arrayed`); a 2D view is the wrong descriptor dimension even when no page
is sampled. The shader returns visibility 1; no atlas, page buffer, or depth pass is created.
Existing `--lux` output is unchanged.

## 7. Measurements

Test device: Intel UHD Graphics (Vulkan 1.3.286), clang 23.1.4, Windows 11 x64. Scene: default
`whale_pbr` grid at 1280 x 720, deterministic 60-frame capture.

| Metric | Value |
|---|---|
| Pool | 64 pages x 128^2, 4.0 MiB |
| Shadowed lights | 14 of 1,026 requested (10 point, 4 spot) |
| Rendered faces | 64 per frame |
| `lux.shadow_render` | 1.748 ms p50, 2.020 ms p95 (30 measured frames, 5 warmup, `--bench`) |
| Evictions / rejections | 0 / 0 on the demo frame |
| On/off pixel delta at 60 frames | max channel 23 of 255; 5,310 channel samples > 2; bbox (507, 58)-(1256, 720) |

The cost is the full 64-page depth walk each frame. For comparison the same bench reports
`lux.lighting` 51.7 ms p50 and `lux.resolve` 6.1 ms p50 at 720p on this device.

Captures (validation enabled, no VUIDs and no leaked objects):

| Capture | Command |
|---|---|
| [`docs/screenshots/lux-shadows.png`](screenshots/lux-shadows.png) | `whale_pbr --lux --lux-shadows --deterministic --frames 60 --width 1280 --height 720 --dump-frame docs/screenshots/lux-shadows.png --validation` |
| [`docs/screenshots/lux-shadows-debug.png`](screenshots/lux-shadows-debug.png) | same with `--lux-shadow-debug` |
| [`docs/screenshots/lux-vuid-fixed.png`](screenshots/lux-vuid-fixed.png) | `whale_pbr --headless --deferred --lux --lux-shadows --frames-in-flight 3 --deterministic --frames 60 --width 1280 --height 720 --dump-frame docs/screenshots/lux-vuid-fixed.png --validation` (zero VUID; see `docs/lux-vuid.md`) |

## 8. Shader validation matrix

`glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include`:

| Shader | Permutation | Result |
|---|---|---|
| `shaders/glsl/lux_lighting.comp` | local shadows on | PASS |
| `shaders/glsl/lux_resolve.comp` | unchanged | PASS |
| `shaders/glsl/pbr.frag` | base | PASS |
| `shaders/glsl/pbr.frag` | `MATERIAL_LOBES=1` | PASS |
| `shaders/glsl/pbr.frag` | `UMBRA=1` | PASS |
| `shaders/glsl/pbr.frag` | `UMBRA=1 MATERIAL_LOBES=1` | PASS |
| `shaders/glsl/pbr.frag` | `TOON=1` | PASS |
| `shaders/glsl/deferred_light.comp` | base | PASS |
| `shaders/glsl/deferred_light.comp` | `UMBRA=1` | PASS |
| `shaders/glsl/particles_sprite.frag` | `WHALE_PARTICLE_LIT=1 WHALE_PARTICLE_UMBRA=1` | PASS |
| `shaders/glsl/shadow_depth.vert` | `UMBRA=1` | PASS |

The full `whale_shaders` target also rebuilt every PBR permutation (0-31 default and 0-31 UMBRA)
against the new `pcss_common.glsl` / `local_shadow.glsl` dependencies.

## 9. Tests

`whale_tests --filter lux_shadow` / `--filter shadow` (0 failures):

| Test | What it pins |
|---|---|
| `lux_shadow_layout_contract` | 80/16/64-byte GPU records, page size, face counts, config validation |
| `lux_shadow_page_allocation_and_eviction` | first allocation, layer offset, LRU eviction, retention, stable reuse |
| `lux_shadow_budget_cap` | 6-page point run, rejection on a fragmented pool, spot still allocates |
| `lux_shadow_point_face_selection` | six face directions, tie rule, zero delta, face/layer records |
| `lux_shadow_spot_projection` | centre projection, outside-cone projection, near plane, cone/AABB cull |
| `lux_shadow_invalid_page_fallback` | invalid record, zero face count, off-page, near-plane, empty atlas => lit |
| `lux_shadow_cpu_sampling_matches_depth` | CPU receiver vs a synthetic depth map, lit/occluded/partial PCF |
| `lux_shadow_pcss_path_reuse` | shared `pcss_shadow_cpu` oracle, soft edge, open/blocked maps |
| `lux_shadow_lru_is_deterministic` | identical plan and matrices across two allocators |
| `lux_shadow_draw_layers_match_page_records` | every draw layer equals its page record layer; the receiver's first page/face count selects the same run |
| `lux_shadow_empty_atlas_view_contract` | a one-layer `arrayed` texture exposes an array view; a plain one-layer texture stays 2D |
| `lux_shadow_default_validation_clean_ring3` / `_ring2` | real sample, `--deferred --lux`, zero `VUID-` at both ring depths |
| `lux_shadow_pages_validation_clean_ring3` | real sample with local pages, zero `VUID-`, page pass still runs |

## 10. Limitations and follow-ups

- Only the demo's selected lights are shadowed. A production renderer would rank by screen-space
  contribution and page the light list per view; the current policy is a deterministic demo cut.
- Local pages re-render every frame. Static lights and static casters could cache pages with the
  Umbra age/dirty rules; the CPU allocator already tracks `last_requested_frame`, but no dirty
  propagation for local casters exists yet.
- Point faces use one face per receiver with in-page clamping. Cross-face filtering would remove
  the last edge texel but requires a face-flip tap scheme.
- PCSS uses the shared global light size; per-light softness is not plumbed into the light record.
- The page pool is a fixed budget chosen at startup. Dynamic resizing would need a graph rebuild
  and atlas reallocation.
- Local-shadow sampling is per contribution; a future shared-light visibility mask could evaluate
  one page once for all pixels in a cluster.

## 11. Sources read

`resources/` was read read-only from `C:\Users\Niaow\whale`; nothing under it was modified or
staged. No code, identifiers, layouts, formats or comments were copied. Technique-only citations:

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowProjectionCommon.ush:27-28` | A cube shadow stores one view-projection matrix per face (`ShadowViewProjectionMatrices[6]`), which motivated the six-page point layout. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowProjectionCommon.ush:36-80` | Cube PCF uses a 3 x 3 quarter-texel offset grid and sample-compare, matching our 3 x 3 comparison kernel and per-face offsets. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowProjectionCommon.ush:21-26` | Vulkan needs a separate comparison sampler; our local atlas binds a plain `sampler2DArray` and performs explicit comparisons, the same separation. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadowFilteringCommon.ush:42-105` | PCF reconstructs a 3 x 3/4 x 4 result with fractional offsets and treats a maximum depth as unshadowed when the map does not cover the receiver; our out-of-page fallback is the equivalent "lit when not covered". |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:366-407` | Omni shadow filtering uses an atlas rectangle plus a flip offset when a tap leaves the face; we instead pick one face and clamp taps in-page to avoid cross-face reads. |
| `resources/WickedEngine/WickedEngine/shaders/shadowHF.hlsli:154-224` | Shadow sampling uses a shared disk kernel and an explicit border clamp; our PCF/PCSS taps reuse the shared Vogel disk and clamp to half a texel inside a page. |
| `resources/WickedEngine/WickedEngine/shaders/shadowHF.hlsli:229-235` | Border clamping to the last texel centre prevents overfiltering into a different atlas shadow; our `local_shadow_clamp_uv` applies the same rule per page. |
| `resources/WickedEngine/WickedEngine/shaders/shadowHF.hlsli:245-247` | Cube sampling remaps distance by the major axis with a small bias; we select the face by the largest delta component and use the face projection directly. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Shadow/DepthExponentiation.azsl:20-87` | Spot shadow depth is computed in light clip space and dispatched by light type; our spot page stores the perspective clip depth and samples it the same way. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Shadow/FullscreenShadow.azsl:26-34` | Shadow filtering binds a point sampler over the atlas; our local atlas uses the Lux point sampler (nearest, no repeat). |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp:2615-2637` | A texture slice declares its view type explicitly: `TEXTURE_SLICE_2D_ARRAY` selects `VK_IMAGE_VIEW_TYPE_2D_ARRAY` and the subresource range carries `baseArrayLayer`/`layerCount`. The view dimension is not inferred from the layer count. |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp:4458-4463` | The conventional fallback (`arrayLayers > 1 ? 2D_ARRAY : 2D`) is why a one-layer array texture silently received a 2D view; our explicit `TextureDesc::arrayed` covers the case that shortcut cannot express. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Scope.cpp:68-77` | Image barriers merge subresource ranges by taking the minimum base layer and the maximum layer count; a whole-array transition is the safe range when per-layer views are rendered. Our frame graph transitions the full array. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:3118-3140` | The shader-resource view dimension is set from the declared texture dimension, independently of array size, and the comment notes a 2D view of a 2D array texture is possible. |
| `docs/design/clean-room-policy.md` | Two-room rule and no-copy rule followed; This feature read only the technique snippets above. |
| `docs/design/naming.md` | Lux and Umbra are the product names; no reference-engine names appear in code, flags or docs. |
