---
title: "Runtime cooked assets (M16d)"
---
# Runtime cooked assets (M16d)

M16d closes the cooked asset path: a runtime can mount loose cooked directories
and `WHLPAK` archives, resolve products by path or by `(AssetId, kind, sub)`,
decode `.kmesh` / `.ktex`, upload them to Vulkan, and hot-swap a loose cooked
tree without freeing GPU objects that a frame may still be reading.

The CPU reader, registry, and content manager live in `engine/asset` and build
with `WHALE_BUILD_GRAPHICS=OFF`. Decoding and RHI upload live in
`engine/renderer` + `engine/rhi`, so headless tools never link them.

## Mount order and lookup

`asset::AssetRegistry` holds an ordered list of sources:

```cpp
asset::MountDesc loose;
loose.kind = asset::MountDesc::Kind::Directory;
loose.path = "build/cooked";
loose.priority = 10;
loose.manifest = "manifest.whalebin"; // optional; empty/path-only mounts are allowed

asset::MountDesc pak;
pak.kind = asset::MountDesc::Kind::Pak;
pak.path = "build/cooked.whalepak";
pak.priority = 20;

asset::AssetRegistry registry;
registry.mount(loose);
registry.mount(pak);
```

* Higher `priority` wins.
* Equal priorities are resolved by mount sequence: the **later** mount shadows
  the earlier one.
* Paths are normalized to forward slashes and validated like pak paths (no
  drive letters, `.`/`..`, control characters, or absolute roots).
* A directory mount indexes every regular file recursively. If a manifest is
  present it also indexes `(AssetId, kind, sub)`; without a manifest only path
  lookup is available.
* A pak mount uses the archive's own path and identity indices.
* `resolve(path)` and `resolve(id, kind, sub)` return an immutable
  `AssetBlobHandle`. Blobs are cached by normalized path.
* A missing product never terminates the process: the call returns `nullptr`,
  writes a descriptive error, and appends a `MissingProduct` record.
* The registry mutex protects the source list, blob cache and missing list, but
  is **not** held while reading a file or hashing its bytes. A cold load takes a
  per-path mutex instead: two callers asking for the same path still share one
  read, while distinct paths load and hash concurrently. A concurrent mount,
  `invalidate()` or `publish()` bumps a generation/epoch; an in-flight load
  rechecks it before publishing and retries against the new view rather than
  caching stale bytes.

`asset::ContentManager` adds the cooked manifest and hot reload on top:

```cpp
asset::ContentManagerConfig config;
config.mounts.push_back({.path = "build/cooked", .priority = 0, .watch = true});
config.hash_every_poll = false;

asset::ContentManager content;
std::string error;
if (!content.open(config, &error)) { /* details in error */ }

asset::AssetBlobHandle mesh_blob =
    content.resolve(asset_id, asset::ProductKind::Mesh, 0, &error);
const asset::CookedManifest manifest = content.manifest(); // empty if none
```

`open()` mounts every source in priority order and then reads
`manifest.whalebin` through the registry, so a manifest stored inside a pak is
visible as well. `poll()` forwards watcher events into the registry: product
blobs are published for later lookups, a changed manifest re-indexes every
mount, and callbacks run after all state is updated. `retire()` releases the
reloader's superseded CPU blobs; consumer-held handles keep their bytes alive.

## Cooked GPU upload

`renderer::texture_format_for(asset::TextureFormat, bool srgb)` is the pure
mapping table (no device):

| `.ktex` format | linear | sRGB |
|---|---|---|
| RGBA8 | `Rgba8Unorm` | `Rgba8Srgb` |
| BC7 | `Bc7Unorm` | `Bc7Srgb` |
| BC5 | `Bc5Unorm` | `Bc5Unorm` (always linear) |
| ASTC 4x4 | `Astc4x4Unorm` | `Astc4x4Srgb` |
| ASTC 6x6 | `Astc6x6Unorm` | `Astc6x6Srgb` |

`Device::texture_format_supported()` queries
`vkGetPhysicalDeviceFormatProperties` for `SAMPLED_IMAGE` plus
`TRANSFER_DST` on optimal tiling. `create_texture()` performs the same check
for every requested usage and logs the format name instead of creating an
invalid image. `upload_cooked_texture()` therefore fails **gracefully** on a
device without BC7/BC5/ASTC and names the product path and format.

Mip upload uses one staging buffer with each level aligned to 64 bytes and one
`VkBufferImageCopy` per level:

* `bufferRowLength = 0`, `bufferImageHeight = 0` because `.ktex` rows and block
  rows are tightly packed.
* The copy extents are the level dimensions, not the base dimensions.
* One image barrier transitions the full mip range
  (`baseMipLevel = 0`, `levelCount = mip_count`) from its previous layout to
  `TRANSFER_DST_OPTIMAL`, then to `SHADER_READ_ONLY_OPTIMAL`.
* The uploader rejects a mip chain whose dimensions, row pitch, or byte count
  disagree with `.ktex` instead of silently uploading the wrong bytes.

`upload_cooked_mesh()` consumes the 80-byte vertex layout directly (static
asserts in `AssetUpload.cpp` guarantee the cooked and renderer structs match),
converts the 16-byte submesh records, and uploads the 32-bit indices into the
existing `Mesh` buffers. Optional meshlet metadata is copied to the renderer
`Meshlet` records and its `u32` vertex / 8-bit triangle arrays are uploaded as
`BufferUsage::Storage` buffers. No render pass or mesh shader consumes them
yet; they are ready for a later meshlet milestone.

## Hot swap and frame boundaries

Reload generations come from `AssetReloader`:

1. `ContentManager::poll()` returns `AssetEvent`s ordered manifest-first, then
   product path.
2. Each product event carries an immutable `AssetBlobHandle` and a monotonic
   generation. The manager publishes the blob into the registry before the
   caller is notified, so resolving the product after a poll returns the new
   bytes.
3. A consumer that uploads GPU state tags the new `Mesh`/`Texture`/`Material`
   with the event generation (or simply replaces its draw list).
4. The previous GPU objects are handed to `renderer::AssetUploader` with a
   drop frame. `AssetUploader::retire_for_frame(frame_index)` is called **after
   `Device::begin_frame()`**, because that is where the slot fence wait happens.
   Objects are destroyed only when their drop frame has passed (default:
   current frame + two frames in flight).
5. `AssetUploader::retire_all()` is only safe after `Device::wait_idle()` and is
   used at shutdown.

This ordering means a command buffer recorded in frame N can still reference
the old mesh, texture, or material while frame N + 1 records against the new
one. Validation does not report use-after-free.

The sample demonstrates the loop:

```text
whale_pbr --cooked build/cooked --frames 60
whale_pbr --cooked build/cooked.whalepak --frames 60
```

A directory mount is watched; a pak mount is immutable. When `--cooked` is
absent, or the path is missing/invalid, the sample keeps its original
procedural + glTF content and logs a warning. The cooked products are additive
to the built-in scene for this milestone, not a replacement scene graph.

### Patch stores

A patch store is a directory with a `state/active.whalestate` pointer and one
`versions/<id>/` directory per base+patch set. Set `ContentMount::patch_store`
to mount the active version as a single layered source; `AssetRegistry` then
resolves overrides, tombstones, and WHALED deltas before caching a blob.
`CookedContent` recognises a store root passed through `--cooked` and does this
automatically. `PatchStore::activate()` and `rollback()` swap the pointer with
one atomic rename, and old version directories remain readable by holders of
the previous layered view. See [cooked-format](/whale-website/cooked-format/).

## Tests

`tests/unit/asset/test_patch.cpp` covers:

* WHALED encode/decode, wrong-base rejection, and determinism;
* delta pak entries and the layered override/tombstone/delta rules;
* `WHLPATCH` chain validation and tamper rejection;
* a delta cook that omits unchanged products, a second chained patch, atomic
  activation, rollback, and a `ContentManager` mount.

`tests/unit/asset/test_runtime_assets.cpp` covers:

* lookup by path and by identity from a loose directory and an `WHLPAK`;
* priority and tie-break order;
* missing products and the `MissingProduct` report;
* manifest and product reload generation swap, including old-handle lifetime;
* cooked mesh header offsets, 80-byte vertex layout, 32-bit indices, and
  submesh ranges.

`tests/unit/asset/test_asset_upload.cpp` (graphics builds only) covers the pure
format mapping table and format names. GPU upload tests are not part of CTest:
they require a device and skip on headless machines.

## Limitations

* **ASTC coverage.** ASTC is parsed in every build, but a device without
  `VK_FORMAT_ASTC_*` support rejects the product with a clear log. The cooker's
  ASTC encoder is optional (`-DWHALE_BUILD_ASTC=ON`); produce RGBA8/BC7 for the
  widest compatibility.
* **No streaming.** `PakReader` keeps the whole archive in memory, and
  `AssetRegistry` caches whole products. Mip-tail streaming, partial reads, and
  memory budgets are future work.
* **No GPU decompression.** Pak zstd entries are decompressed on the CPU before
  upload.
* **No material products.** The current cooker emits mesh and texture products;
  the sample derives a material from texture sub-IDs (0 base colour, 1 normal,
  2 ORM, 3 emissive). A future material product replaces this convention.
* **Meshlets are metadata only.** The arrays upload but no mesh-shader path
  exists, so the triangle path still draws the index buffer.
* **Polling watcher.** Hot reload uses the portable `AssetReloader` poller; a
  same-size change inside one filesystem timestamp tick needs
  `hash_every_poll`.
* **Loose/pak are independent.** Shadowing is by path. Reloading a loose file
  does not invalidate a pak entry with the same path at a lower priority, but a
  higher-priority loose mount wins on the next resolve.
