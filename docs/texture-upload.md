---
title: "Texture upload and GPU formats (M16b.1, delivered in M16d)"
---
# Texture upload and GPU formats (M16b.1, delivered in M16d)

Status: implemented. The offline `.ktex` producer and CPU reader landed in
M16b; the RHI format mapping and multi-mip upload landed in M16d. See
[runtime-assets](/whale-website/runtime-assets/) for the registry, pak mount, hot-swap,
and sample integration.

## What exists today

* `asset::parse_cooked_texture` / `load_cooked_texture` validate the container,
  mip chain, block layout, and payload hash without a device.
* `rhi::TextureFormat` includes RGBA8, BC7, BC5, ASTC 4x4/6x6, plus sRGB
  variants. `VulkanDevice` maps them, queries
  `vkGetPhysicalDeviceFormatProperties`, and rejects unsupported formats with
  the product path and format name.
* `Device::upload_texture(Texture&, std::span<const TextureUploadMip>)` copies
  every level with `bufferRowLength = 0`, `bufferImageHeight = 0`, a 64-byte
  staging offset per level, and one full-range layout transition.
* `renderer::upload_cooked_texture` and
  `renderer::upload_cooked_mesh` consume the runtime readers directly.

### Historical M16b.1 scope

1. Add `rhi::TextureFormat::{Rgba8Unorm,Rgba8Srgb,Bc7Unorm,Bc7Srgb,Bc5Unorm,
   Astc4x4Unorm,Astc4x4Srgb,Astc6x6Unorm,Astc6x6Srgb}`.
2. Map them in `VulkanDevice`:
   * `Rgba8*` -> `VK_FORMAT_R8G8B8A8_UNORM` / `_SRGB`
   * `Bc7*` -> `VK_FORMAT_BC7_UNORM_BLOCK` / `_SRGB_BLOCK`
   * `Bc5Unorm` -> `VK_FORMAT_BC5_UNORM_BLOCK`
   * `Astc*` -> `VK_FORMAT_ASTC_4x4_*` / `_6x6_*`, gated by
     `VK_EXT_astc_decode_mode` or a supported-format check.
3. Extend `upload_texture` with a mip span and compressed block size. Copy each
   mip with `VkBufferImageCopy` (`bufferRowLength = 0`,
   `bufferImageHeight = 0`), because `.ktex` rows are tightly packed.
4. Reject unsupported formats at mount/upload time with the cooked product path
   and format name. Do not silently fall back to RGBA8.
5. Sample sRGB textures with the `_SRGB` format so the GPU performs linear
   filtering; normal/ORM products use `_UNORM`.
6. Keep alpha mode/cutoff as material state. Mask textures are sampled with
   `alpha_cutoff/255`; straight and premultiplied map to the corresponding blend
   state.
7. Tests: query format properties, upload one mip per format the device
   supports, read back an RGBA8 case, and skip BC7/ASTC assertions when the
   physical device lacks the feature. Add a validation-layer run.

## Constraints

* A BC7/ASTC block is 16 bytes; do not compute sizes as `width * height * 4`.
* Row pitch for block formats is `blocks_x * bytes_per_block`; `.ktex` already
  stores it per mip.
* Payloads are not zstd-compressed in M16b. If packaging adds compression,
  decompress before upload; compressed block data must not be transformed.
* ASTC cooking is optional (`-DWHALE_BUILD_ASTC=ON`), but ASTC parsing works in
  every build. A product for an unsupported target is a validation error, not a
  runtime surprise.
