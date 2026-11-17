---
title: "Asset hot reload (M23)"
---
# Asset hot reload (M23)

M23 adds a graphics-independent reload path for the cooked tree produced by
`whale_cook`. It watches `manifest.whalebin` and the products listed by that
manifest, and publishes a new immutable CPU blob only when the bytes actually
change. Nothing in this milestone creates a window, RHI object, GPU buffer, or
texture; renderer consumption and frame-boundary upload remain a later step.

## Polling watcher

`engine/asset/FileWatcher.{h,cpp}` is a portable, single-threaded poller. It
uses only the C++ standard library (`std::filesystem` and `std::ifstream`), not
the platform notification APIs.

* A watch seeds `(exists, mtime, size, hash)` so the first poll is quiet.
* Each poll compares size and mtime. When either differs, or the entry was
  invalidated, the file is read and hashed with the existing 128-bit `Hash128`.
* A content-equal rewrite (touch, copy-over with identical bytes) updates the
  stamp but emits no change. The hash is authoritative, not mtime.
* At most one change per path is returned per poll, so a burst of writes is
  coalesced by construction.
* Missing paths are watched and reported as `Added` when they appear.
* `hash_every_poll` can be enabled for filesystems whose timestamp resolution
  can hide a same-size write inside one tick; the default fast path avoids
  rereading large products on every poll.

Limitations are the usual polling ones: latency is bounded by the poll interval,
and a same-size change within one timestamp tick can be missed unless
`hash_every_poll` is enabled.

## `AssetReloader`

`engine/asset/AssetReloader.{h,cpp}` owns a watcher for a cooked root:

```cpp
asset::AssetReloaderConfig config;
config.root = "build/windows-x64/cooked";
config.manifest = "manifest.whalebin";

asset::AssetReloader reloader(config);
reloader.set_on_manifest_changed([](const asset::AssetEvent& event) {
    // The new manifest and every reloaded product are already in place.
});
reloader.set_on_product_changed([](const asset::AssetEvent& event) {
    // event.blob is an immutable CPU blob; event.removed marks deletion.
});

std::string error;
if (!reloader.open(&error)) { /* invalid/missing cooked manifest */ }

for (;;) {
    for (const asset::AssetEvent& event : reloader.poll()) {
        // hand event.blob to a decoder/upload queue
    }
    reloader.retire(); // after the frame that might still read old bytes
}
```

`open()` loads the manifest and every listed product without firing callbacks.
`poll()` then:

1. polls the watcher and parses a changed manifest (transient partial writes are
   invalidated and retried on the next poll);
2. on a manifest change, re-checks every product the new manifest lists, so a
   re-cook that publishes a new manifest and new products is observed as one
   change set;
3. computes the content hash of each changed product, skips blobs whose hash is
   unchanged, and swaps the new blob into the map;
4. invokes `on_manifest_changed` and `on_product_changed` only after all state
   is updated. Events are ordered manifest first, then products by path.

Every accepted change increments a monotonic `generation`. A blob records the
generation that created it, and `manifest_generation()` mirrors its event. This
is enough for a consumer to reject stale uploads or tag GPU resources.

### Safe swap and retire

Blobs are `std::shared_ptr<const AssetBlob>`. Replacing or removing a product
moves the old handle into a retire list instead of destroying it, so a consumer
that copied the handle during the callback can finish its frame. `retire()`
releases the reloader's references; any consumer-held handle keeps the bytes
alive through the shared pointer. A consumer that uploads on the render thread
should therefore swap at its frame boundary and call `retire()` after that
boundary.

`product(id, kind, sub)` resolves through the current manifest, while
`product(path)` uses the product path from the manifest. `product_paths()`
returns the current set of product paths.

## `whale_cook --watch`

`whale_cook` keeps its one-shot behaviour and gains a development watch loop:

```text
whale_cook --manifest assets/project.json --out build/cooked --watch [--interval 250]
```

The initial cook runs once. The watcher then covers the source manifest, every
`source` and `source_dependency` recorded in the cooked manifest (glTF files,
`.bin` buffers, external images), and reruns the incremental cook after one
quiet poll interval. Save bursts coalesce into one recook. `--watch` cannot be
combined with `--repro`.

The runtime path is separate: `AssetReloader` watches the *cooked outputs*.

## Tests

`tests/unit/asset/test_asset_reload.cpp` covers:

* modifying a product fires exactly one product callback;
* touching/rewriting identical bytes fires none;
* a manifest change reloads changed products and fires both callbacks once;
* a manifest-only change does not reload unchanged products;
* three rapid writes between polls produce one event with the final bytes;
* old blobs stay alive for consumers until released, and `retire()` clears the
  reloader's retain list;
* deleting a product reports a removed event.

The tests build with `WHALE_BUILD_GRAPHICS=OFF` and do not link the RHI, renderer,
platform, or scene targets.

## Limitations

* Polling only; no OS file-notification backend and no background thread.
* A pak mount is immutable for the lifetime of the archive; only loose cooked
  directories are watched. `ContentManager` mounts both through `AssetRegistry`.
* `AssetReloader` itself still reloads products as opaque bytes. M16d's
  `ContentManager`, `renderer::AssetUploader`, and the sample consume those
  events for CPU/GPU replacement; see
  [runtime-assets](/whale-website/runtime-assets/).
* There is no cross-file transaction: if a manifest and products are replaced
  non-atomically, a poll can observe an intermediate state. The cooker publishes
  atomically, which is the supported producer.
* The FNV-1a 128 hash is a build/cache hash, not a cryptographic integrity
  check.
