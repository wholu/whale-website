---
title: "Lux local-shadow view validation fix"
---
# Lux local-shadow view validation fix

Status: fixed. Owner: Lux lane. Regression tests:
`tests/unit/renderer/test_lux_vuid.cpp`, plus the layer-agreement case in
`tests/unit/renderer/test_lux_shadows.cpp`.

## Symptom

Reproduction from the merged tree, with the validation layer enabled:

```
whale_pbr --headless --deferred --lux --frames-in-flight 3 --deterministic \
  --frames 3 --width 320 --height 180 --validation
```

Every Lux dispatch reports the same validation error. The exact message (one
`VkDescriptorSet` handle per slot; the handles are not stable between runs):

```
[vulkan] vkCmdDispatch(): the combined image sampler descriptor [VkDescriptorSet 0x..., Set 3, Binding 3, Index 0, variable "local_shadow_atlas"] VkImageViewType is VK_IMAGE_VIEW_TYPE_2D but the OpTypeImage has (Dim = 2D) and (Arrayed = 1).
Either fix in the shader or update the VkImageViewType to VK_IMAGE_VIEW_TYPE_2D_ARRAY
Hint: With VK_KHR_maintenance11 there is VK_IMAGE_CREATE_ALIAS_SINGLE_LAYER_DESCRIPTOR_BIT_KHR which would make this legal.
The Vulkan spec states: If a VkImageView is accessed as a result of this command, then the image view's viewType must match the Dim operand of the OpTypeImage as described in Compatibility Between SPIR-V Image Dimensions and Vulkan ImageView Types (https://docs.vulkan.org/spec/latest/chapters/dispatch.html#VUID-vkCmdDispatch-viewType-07752)
```

The only VUID involved is **`VUID-vkCmdDispatch-viewType-07752`**. On this host
and validation SDK the three-frame repro emits three errors (one per Lux
dispatch, four text lines each); the `--frames-in-flight 2` variant emits the
same three. The feature brief's count of 12 is consistent with the four text lines
of each message counted across three dispatches; the count scales with the
number of Lux dispatches and there is no second VUID ID. The defect is
independent of the submission-ring depth.

The `--lux-shadows` path was already clean, because it binds the real
multi-layer page atlas. Only the default no-pages path failed:

```
whale_pbr --headless --deferred --lux --lux-shadows --frames-in-flight 3 \
  --deterministic --frames 3 --width 320 --height 180 --validation
# 0 VUID lines, "local pages: 64 ..." in the log
```

## Root cause

Two valid pieces disagreed:

1. `shaders/glsl/include/local_shadow.glsl:41` declares
   `uniform sampler2DArray local_shadow_atlas` unconditionally. The SPIR-V image
   type is therefore `Dim = 2D, Arrayed = 1`, whether or not local pages exist.
2. `LuxPass::create()` created its zeroed fallback atlas as a 1 x 1,
   `layers = 1` texture. `VulkanDevice` derived the image view type from the
   layer count (`layers > 1 ? 2D_ARRAY : 2D`), so the fallback exposed a
   `VK_IMAGE_VIEW_TYPE_2D` view.

The shader's declared dimension is a descriptor contract, not a property of how
many layers happen to be allocated. A one-layer 2D array view is legal in
Vulkan; the RHI simply could not express it. With `--lux-shadows`, the shared
Umbra/Lux atlas has many layers and the inferred view was already `2D_ARRAY`,
which is why only the flag-less path failed.

This was not a layout bug: the atlas was in
`VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL` for the receiver and the descriptor
write used the same image. The validation layer reports the view dimension
first because it checks descriptor compatibility before the shader reads the
image.

## Fix

* `rhi::TextureDesc::arrayed` (`engine/rhi/include/whale/rhi/Resources.h`) forces a
  `VK_IMAGE_VIEW_TYPE_2D_ARRAY` view even when `layers == 1`. Multi-layer
  textures keep their existing inferred array view; cube maps keep a CUBE view.
  `Texture::is_arrayed()` exposes the resulting contract.
* `LuxPass::create()` (`engine/renderer/lux/Lux.cpp`) creates the zeroed
  fallback with `arrayed = true`. The real page atlas is unchanged.
* No shader change and no descriptor-type change: binding 3 stays a
  `CombinedImageSampler` with `imageLayout = SHADER_READ_ONLY_OPTIMAL`.

### Layer/view consistency

The fix does not change how pages are rendered or sampled:

* `LocalShadowAtlas::build_frame()` assigns `draw.layer = first_page + page` and
  stores the same value in `LocalShadowPageGpu::record.x`.
* `lux.shadow_render` calls `begin_depth_rendering(atlas, draw.layer)`, which
  attaches a per-layer 2D view of that array layer. The shader's first record
  component decides the face layer, and every receiver samples
  `vec3(uv, page.record.x)`.
* `FrameGraph::add_depth_array_pass()` transitions the whole image to
  `DepthAttachment`; the graph later transitions it once to `ShaderRead` before
  `lux.lighting`. Both barriers cover all array layers, so the per-layer
  attachment views and the arrayed descriptor agree on the image layout.
* `VK_IMAGE_LAYOUT_GENERAL` is not used anywhere in this path.

`lux_shadow_draw_layers_match_page_records` pins the CPU side of this contract:
for a spot and a point light it checks that every draw layer equals its page
record layer, the face index matches, and the receiver's light record selects the
same contiguous page run.

## Validation matrix

All rows use `--headless --deterministic --frames 3 --width 320 --height 180
--validation`; the columns count `VUID-` and `[vulkan]` lines in the captured
log.

| Features | Frames in flight | `VUID-` lines | `[vulkan]` lines |
|---|---|---|---|
| `--deferred --lux` | 2 | 0 | 0 |
| `--deferred --lux` | 3 | 0 | 0 |
| `--deferred --lux --lux-shadows` (spot + point pages) | 2 | 0 | 0 |
| `--deferred --lux --lux-shadows` (spot + point pages) | 3 | 0 | 0 |
| `--umbra --lux --lux-shadows` (two disjoint layer ranges) | 2 | 0 | 0 |
| `--umbra --lux --lux-shadows` (two disjoint layer ranges) | 3 | 0 | 0 |

Before the fix the first two rows reported three `VUID-` lines each and the
last four rows reported zero. After the fix every row reports zero and
`validation=true` in every log. The four `--lux-shadows` rows log
`local pages:` and `lights ... faces 64`, so the depth pass and the receiver
both ran on those paths rather than being skipped. The two `--umbra` rows report
`at layer 1024`, which is the Umbra physical-page count: the clipmap and local
producers render into disjoint layer ranges of the same array.

## Capture

```
whale_pbr --headless --deferred --lux --lux-shadows --frames-in-flight 3 \
  --deterministic --frames 60 --width 1280 --height 720 \
  --dump-frame docs/screenshots/lux-vuid-fixed.png --validation
```

The 1280 x 720 run reports zero `VUID-` and zero `[vulkan]` lines, logs
`validation=true`, `local pages: 64 ...` and
`lights 14/14 handles 14 pages 64/64 faces 64`, and writes the frame after
`rendered 60 frames`. The capture shows the courtyard's spot and point shadows
(the character, boxes and spheres all cast). ![Lux VUID fixed](screenshots/lux-vuid-fixed.png)

## Tests

| Test | File | Covers |
|---|---|---|
| `lux_shadow_default_validation_clean_ring3` | `tests/unit/renderer/test_lux_vuid.cpp` | exact repro, ring 3, zero `VUID-` |
| `lux_shadow_default_validation_clean_ring2` | same | same path, ring 2 |
| `lux_shadow_pages_validation_clean_ring3` | same | real page atlas still clean and the page pass runs |
| `lux_shadow_empty_atlas_view_contract` | same | 1-layer `arrayed` texture exposes an array view; plain 1-layer stays 2D |
| `lux_shadow_draw_layers_match_page_records` | `tests/unit/renderer/test_lux_shadows.cpp` | depth-pass layer equals receiver page layer for spot and point |

The three subprocess cases call `whale_gpu_test::ensure_gpu_test_lock()`, skip when
no Vulkan device or sample binary exists, and skip when the validation layer is
unavailable so a stripped SDK cannot silently turn them into false passes. They
fail on any `VUID-` line or any `[vulkan]` message.

## Resources read (contracts and technique only)

| Path | What was taken |
|---|---|
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp:2615-2637` | Texture slices declare their view type (`TEXTURE_SLICE_2D_ARRAY` -> `VK_IMAGE_VIEW_TYPE_2D_ARRAY`) and carry an explicit `baseArrayLayer`/`layerCount`; the view dimension is not inferred from the layer count. |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp:4458-4463` | The common `arrayLayers > 1 ? 2D_ARRAY : 2D` shortcut cannot express a one-layer array view; the explicit flag covers that gap. |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/Scope.cpp:68-77` | Image barriers merge subresource ranges (minimum base layer, maximum layer count); a whole-array range is the safe barrier when per-layer attachment views are used. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:3118-3140` | The shader-resource view dimension is set from the declared texture dimension independently of array size; the comment notes a 2D view of a 2D array texture is possible. Contract only, no implementation copied. |
| `docs/design/clean-room-policy.md` | Two-room rule and no-copy rule followed. |
| `docs/design/naming.md` | Lux and Umbra product names; no benchmark names in code, flags or docs. |

See `docs/lux-shadows.md` sections 5, 6, 9 and 11 for the feature-level contract
and the full source list.

## Risks and follow-ups

* `TextureDesc::arrayed` is a view contract, not an allocation change: a 1-layer
  array texture still allocates one layer, so the memory cost is unchanged.
* `Texture::is_arrayed()` reports the default view. Per-layer attachment views
  remain `VK_IMAGE_VIEW_TYPE_2D`; that is intentional and is what makes the
  independent page clears legal.
* The fallback atlas is still `R32Float` rather than `Depth32Float`; it is never
  attached or sampled on the default path (`params.x == 0` returns before the
  read). Changing it would allocate a depth format for no benefit.
* Future shaders that declare a single-layer array should set
  `TextureDesc::arrayed` at creation instead of relying on a layer count.
