---
title: "Asset cooker (M16a/M16b)"
---
# Asset cooker (M16a/M16b)

`whale_cook` is the offline, GPU-free asset cooker. M16a implements the cooker
core: a source manifest, stable asset IDs, dependency ordering, content hashes,
an incremental cache, deterministic output, glTF mesh cooking into `.kmesh`
products, and a runtime cooked-manifest reader. M16b adds PNG decoding, mip
generation, sRGB/linear filtering, and BC7/BC5/RGBA8 cooking into `.ktex`
products (ASTC is optional at build time).

The cooker links only `whale_core`, `whale_asset`, `meshoptimizer`, and the pinned
BC7 encoder. It never creates a window, Vulkan device, RHI object, or scene.
`whale_asset` is built with `WHALE_BUILD_GRAPHICS=OFF`, so the cooked loaders work
in headless CI.

The cooked tree is consumed directly by `ContentManager` and packaged with
`whale_pak pack --manifest`, which refuses files that the cooked manifest does
not list. See [cooked-format](/whale-website/cooked-format/) and [pak-paths](/whale-website/pak-paths/).

## Build and test

```sh
cmake --preset windows-x64 -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF
cmake --build --preset windows-x64
ctest --preset windows-x64 --output-on-failure
```

The cooker is enabled by `WHALE_BUILD_TOOLS=ON` (the default). ASTC cooking is
optional: configure with `-DWHALE_BUILD_ASTC=ON` to build pinned astcenc 4.8.0.
BC7/BC5/RGBA8 cooking and the `.ktex` reader need no extra option and no GPU.

## CLI

```text
whale_cook --manifest <project.json> --out <cooked-dir> [options]

  --manifest, -m <path>   Source manifest (required)
  --out, -o <path>        Cooked output directory (required)
  --platform <name>       Target platform recorded in the manifest
  --profile <name>        Cook profile recorded in the manifest
  --force                 Ignore the incremental cache
  --no-meshlets           Do not build meshlet data
  --no-glint-cards        Do not emit .kcards surface-cache cards
  --max-vertices <n>      Reject meshes above n vertices (0 = unlimited)
  --lods <n>              LOD levels per mesh, 1..8 (default 3)
  --no-lods               Cook a single LOD level
  --lod-reduction <n>     Triangle divisor per LOD level (default 2)
  --lod-error <f>         Relative simplification error budget (default 0.01)
  --texture-format <f>    auto, rgba8, bc7, bc5, astc4x4, astc6x6
  --texture-mips <n>      Max mip levels (0 = full chain, default)
  --no-texture-mips       Cook only the top mip level
  --vtex                  Also emit a sibling .kvtex virtual texture product
                          for every BC7 texture with a full mip chain
  --vtex-astc             With --vtex and -DWHALE_BUILD_ASTC=ON, also emit an
                          ASTC 4x4 .astc.kvtex sibling (sub = 1)
  --repro                 Cook twice and compare manifest/product digests
  --watch                 Recook when the source manifest or an input file changes
  --interval <ms>         Watch poll interval in milliseconds (default 250)
  --verbose, -v           Print each cooked asset
```

Exit codes: `0` success, `1` cook or repro failure, `2` invalid arguments.

`--repro` forces two independent cooks into `<out>` and `<out>.repro`, compares
both the cooked-manifest digest and the combined output digest, removes the
second tree, and exits non-zero on any mismatch. The combined digest covers the
manifest bytes and every product byte, so it is the determinism proof.

`--watch` runs the initial cook, then polls the source manifest and every source
file recorded in the cooked manifest (glTF files, `.bin` buffers, external
images) and reruns the incremental cook after a quiet interval. It is a
development convenience only; the one-shot tool remains the CI path. Runtime
hot reload of the cooked tree is documented in
[asset-reload](/whale-website/asset-reload/).

## Source manifest

The input is JSON. Paths are relative to the manifest directory and must stay
inside it.

```json
{
  "package": "sandbox",
  "platform": "windows",
  "profile": "shipping",
  "assets": [
    {
      "name": "cube",
      "type": "mesh",
      "source": "cube.gltf",
      "dependencies": ["base_prop"],
      "meshlets": true,
      "max_vertices": 0
    },
    {
      "name": "checker",
      "type": "texture",
      "source": "textures/checker.png",
      "format": "auto",
      "srgb": true,
      "mips": 0
    },
    {
      "name": "brick_normal",
      "type": "texture",
      "source": "textures/brick_normal.png",
      "format": "bc5",
      "normal_map": true,
      "srgb": false
    }
  ]
}
```

* `package` is required. `platform` and `profile` are optional and are recorded
  in the cooked manifest unless the CLI overrides them.
* `name` must be unique and contain only `[A-Za-z0-9._-]`. It is debug metadata
  and the ID input; it is never used as a runtime lookup key.
* `type` is `mesh` or `texture`. Mesh sources are `.gltf`/`.glb`; texture
  sources are decoded by `stb_image` (PNG/JPEG/etc.).
* `dependencies` names other assets in the same manifest. The cooker rejects
  missing names and cycles, and cooks dependencies first.
* `meshlets` and `max_vertices` override the CLI defaults per mesh asset.
* Texture fields (all optional):
  * `format`: `auto`, `rgba8`, `bc7`, `bc5`, `astc4x4`, `astc6x6`. `auto`
    resolves to BC5 for normal maps, ASTC 4x4 for `android`/`ios`/`mobile`
    platforms, and BC7 otherwise. The CLI `--texture-format` fills in unresolved
    `auto` values; an explicit per-asset format wins.
  * `srgb`: defaults to `true`, or `false` when `normal_map` is true. Normal and
    ORM maps should always be linear.
  * `normal_map`: marks the product as a two-channel normal map and defaults
    `format` to BC5.
  * `alpha`: `auto`, `opaque`, `straight`, `premultiplied`, `mask`. `auto`
    selects straight alpha when any source alpha byte is below 255.
  * `alpha_cutoff`: 0..255, default 128. Mask mips snap alpha to 0/255 at this
    threshold, including mip 0.
  * `mips`: maximum level count, `0` = full chain, `1` = no mips.

## Stable IDs and hashes

`AssetId` is 128 bits (`hi`, `lo`). M16a derives it deterministically from the
logical name:

```text
id = FNV1a-128("whale-asset" || len(name) || name)
```

The ID survives moves within the manifest but not a rename. A committed
`.whalemeta` sidecar with explicit IDs and rename survival is part of the full
M16 project manifest; the on-disk `(hi, lo)` identity does not change when that
lands.

Content hashes are the same portable 128-bit FNV-1a construction. They are used
for source stamps, product integrity, and manifest digests. This is a build
hash, not a cryptographic signature. Replacing it with BLAKE3 later does not
change the container layout.

The manifest stores `source_hash` as a hash over:

```text
"whale-cook-source-v1" + file count + [path, size, hash] for the source and every
external glTF dependency (buffers and images)
```

External dependencies are discovered from cgltf metadata, not from a later
directory scan. A change to `cube.bin` or `checker.png` invalidates `cube.gltf`
even when the `.gltf` mtime is unchanged. Missing dependencies are hard errors.
A texture asset's source hash covers its single encoded image file.

## Cooking

For each mesh:

1. `whale_asset::load_gltf` decodes the glTF, widens indices to 32-bit, derives
   missing normals/tangents with glTF handedness, and loads skin/material data.
2. The mesh-node world transform is baked into positions, normals, and
   tangents, so the product is standalone.
3. The cooker rejects non-finite vertices, out-of-range indices, bad submesh
   ranges, and vertex counts above `max_vertices`.
4. Positions produce the AABB. Submeshes keep their material index.
5. Unless `--no-meshlets` is used, `meshopt_buildMeshlets` clusters the mesh
   with fixed parameters (64 vertices, 128 triangles, cone weight 0) and
   `meshopt_computeMeshletBounds` writes sphere/cone bounds. Meshlet data is
   versioned in the product and stored, but not consumed yet.
6. The canonical `.kmesh` bytes are written atomically and hashed.

Products are written to `meshes/<name>.kmesh`. The cooked manifest is
`manifest.whalebin` in the output root. See [cooked-format](/whale-website/cooked-format/).

### Textures

1. `whale_asset::load_image` decodes the source to tightly packed RGBA8 through
   `stb_image`.
2. The requested format comes from the per-asset `format`, then the CLI
   `--texture-format`; `auto` picks BC5 for normal maps, ASTC 4x4 for mobile
   platforms, and BC7 otherwise.
3. `opaque` forces alpha to 255, `mask` snaps alpha to 0/255 at
   `alpha_cutoff`, and `straight`/`premultiplied` keep the source alpha.
4. The full mip chain (or the requested prefix) is generated with a 2x2 box
   filter. sRGB colour is decoded to linear, filtered, and re-encoded through a
   fixed 8-bit table. Straight alpha is filtered in premultiplied space. Normal
   maps are decoded to vectors, averaged, renormalized, and stored as BC5 XY.
5. Each mip is encoded to RGBA8, BC7, BC5, or ASTC. BC7 uses the pinned
   `bc7enc_rdo` encoder with fixed parameters; BC5 uses a deterministic BC4
   encoder. Edge blocks clamp source coordinates so partial blocks are padded
   consistently.
6. The canonical `.ktex` bytes are written atomically and hashed.

Products are written to `textures/<name>.ktex`. Texture source files have no
external dependencies in M16b; embedded glTF images are still reported as mesh
source dependencies.

With `--vtex`, every BC7 texture with a full mip chain also gets
`vtex/<name>.kvtex` (see [virtual-texturing](/whale-website/virtual-texturing/)). The
`.ktex` product is still emitted and remains the fallback. The virtual product
is deterministic and hashes only the source texture, so enabling or disabling
it changes that asset's key and product list but not its sibling `.ktex`
bytes.

## Incrementality

Each asset gets a key:

```text
key = H128("whale-cook-key-v2", cooker_version, platform, profile,
           type, importer options, source_hash, sorted(dependency keys))
```

For meshes the importer options are the meshlet flag and `max_vertices`; for
textures they are the resolved format, sRGB/normal flags, alpha mode/cutoff,
and mip limit.

The result is stored in `<out>/.whalecook-state`. On the next run, an asset is
skipped only when the key, cooker version, product path/size/hash, and the
product bytes all still match. `--force` bypasses the cache. Deleting the state
file or a product simply recooks. Dependency keys are combined in topological
order, so a dependency change dirties its dependents.

The state file is not part of the output digest and is never written into the
cooked manifest.

After `manifest.whalebin` and the state file commit, the cooker deletes product
files under `meshes/`, `textures/`, `strata/`, `glint/`, and `vtex/` that the
new manifest no longer lists. Removing an asset from the project therefore
also removes its `.kmesh`, `.ktex`, `.kstrata`, `.kcards`, and `.kvtex`
products instead of leaving them for the next pak build. Files outside those
directories and extensions are left untouched; a product write that fails
before the manifest commit leaves the previous manifest in place.

## Delta patch output

A patch does not need a full recook. Cook the new manifest into a directory
(even one containing only the products that changed) and build a patch against
the previous layers:

```text
whale_pak patch --base base.whalepak --input <new-cooked-dir>
              --output patch-1.whalepak --manifest-out patch-1.whalebin
```

The builder compares each new manifest product hash with the merged previous
layers. Products whose bytes and identity are unchanged are omitted, so a
delta-only cooked directory is valid as long as every omitted product still
matches the old layer. Changed products are stored as WHALED deltas when that is
smaller than a complete blob; `--no-delta` forces complete blobs. Removal
records come from old products that are absent from the new manifest, plus any
`--removed` paths. The resulting `WHLPATCH` manifest links to the previous
manifest hash and pak build id, so the chain is validated before activation.
See [cooked-format](/whale-website/cooked-format/) for the byte layouts, `LayeredPak`
resolution rules, and `PatchStore` atomic switch/rollback.

## Determinism

* Assets are cooked and serialized in dependency order, with ties broken by
  name.
* Dependency lists are sorted by path.
* No timestamps, absolute paths, or locale-dependent formatting appear in
  products or the manifest.
* Every section is 16-byte aligned; padding bytes are explicitly zeroed.
* Header structs are memset before fields and hashes are written.
* Meshlet construction and texture encoding are single-threaded with fixed
  parameters; the BC7 and ASTC settings do not depend on worker count.
* Texture mip filtering never uses wall-clock time, locale, or unordered
  iteration; sRGB conversion uses an embedded lookup table.

The test suite verifies that two cooks into different directories produce
identical manifest and product bytes, and CTest runs `--repro` end to end.

## Current limitations

* Materials are not products yet; the mesh product carries material indices and
  the glTF material table is left for the material importer.
* Mesh LODs are generated with meshoptimizer, but seam-aware splitting and
  MikkTSpace tangents are not implemented; the glTF loader's tangent
  derivation is used.
* Encryption and signing are not part of the `WHLPAK` format. Compression,
  layered patches, and `ContentManager` mounting are implemented.
* ASTC encoding is optional and off by default (`-DWHALE_BUILD_ASTC=ON` builds
  pinned astcenc 4.8.0). Devices without ASTC still need the BC7 `.ktex` or
  `.kvtex` fallback.
* BC5 normal maps reconstruct positive Z; source normals with negative Z need a
  different encoding (or BC7/RGBA8) until a sign convention is added.
* No `--check`, `--validate`, or `--graph` modes yet.
