---
title: "Asset ingest security"
---
# Asset ingest security

This document describes the SEC1 hardening of the CPU-side asset ingest path:
glTF meshes, encoded images, cooked manifests, cooked meshes/textures, the
cooker incremental cache, and the binary scene reader. It is an input-boundary
document, not a renderer or gameplay contract.

## Threat model

Assets may come from sources the runtime does not control: downloaded packs,
shared projects, imported files, mods, or a tampered `--out` directory. The
attacker can supply arbitrary bytes, large declared counts, malformed JSON,
path strings, node graphs, image headers, and stale/tampered cooker state. The
attacker cannot change the executable, and the runtime does not grant the asset
loader elevated privileges.

Protected assets are process memory, the host filesystem outside the explicit
asset/output roots, and availability. A malformed input must produce a clean
`false`/error path with no crash, no out-of-bounds read, no unbounded
allocation, no partial model/scene published to the caller, and no file access
outside the declared root.

Non-goals: cryptographic authenticity (the FNV-1a hashes remain content
addressing, not signatures), GPU driver bugs, and decompression bombs inside
third-party GPU block decoders.

## Budgets

All byte/count budgets are checked before the corresponding allocation. The
glTF budgets are configurable through `asset::GltfLimits`; image budgets through
`asset::ImageLimits`.

| Boundary | Default limit | Configurable |
|---|---|---|
| glTF vertices | 256 MiB of `MeshVertex` (80 B each) | `GltfLimits::max_vertex_bytes` |
| glTF indices | 256 MiB of `u32` | `GltfLimits::max_index_bytes` |
| glTF image (one) | 256 MiB | `GltfLimits::max_image_bytes` |
| glTF images (total per load) | 256 MiB | `GltfLimits::max_total_texture_bytes` |
| glTF animation keys per accessor | 1,048,576 | `GltfLimits::max_animation_keys` |
| glTF node depth | 512 | `GltfLimits::max_node_depth` |
| Image dimensions | 16384 x 16384 | `ImageLimits::max_width` / `max_height` |
| Decoded image | 256 MiB RGBA | `ImageLimits::max_decoded_bytes` |
| Encoded image | 64 MiB | `ImageLimits::max_encoded_bytes` |
| Manifest file | 512 MiB | compile-time `kMaxManifestBytes` |
| Manifest assets | 1,048,576 | compile-time `kMaxManifestAssets` |
| Products per asset | 65,536 | compile-time `kMaxProductsPerAsset` |
| One cooked product | 2 GiB | compile-time `kMaxProductBytes` |
| Cooked mesh / texture file | 512 MiB | compile-time in the reader |
| Cooker cache file | 64 MiB | compile-time `kMaxStateBytes` |
| Scene sections | 4096 | compile-time `kMaxSceneSections` |

The fuzzer additionally runs with a 256 MiB process allocation ceiling by
default (`--memory-limit-mb`).

## Rejection rules

### glTF (`engine/asset/src/Gltf.cpp`)

- `cgltf_parse`/`cgltf_load_buffers`, then `cgltf_validate`; any non-success is
  rejected before geometry is copied.
- A second explicit pass checks each accessor span against its buffer view and
  each view against its buffer. Image buffer views must be inside their buffer.
- Node graphs are checked for out-of-range children/parents, duplicate parents,
  cycles, and the depth cap. The parent walk is a linear state-coloured DFS, not
  a recursive or unbounded loop.
- External image URIs are percent-decoded, then rejected if empty, NUL-bearing,
  control/backslash-bearing, absolute, UNC, drive-relative, or outside the glTF
  directory. `weakly_canonical` plus a relative-path containment check is used.
  External URIs are rejected entirely by `load_gltf_memory`, which has no
  trusted base directory.
- JOINTS_0 values must be finite before `llround`; weights must be finite.
- Animation times and values must be finite and within the key budget.
- Vertex/index/image/texel budgets are enforced before reserve/push.
- The model is built into a local `Model` and moved into the caller only after
  every check and post-process succeeds, so a failure leaves an empty model.

### Images (`engine/asset/src/Image.cpp`)

- Encoded bytes are read with a size cap; file size is checked before allocation.
- Only PNG, JPEG, BMP, and GIF magic are accepted. PSD/HDR/PIC/TGA and unknown
  containers are rejected.
- `stbi_info_from_memory` runs first; dimensions, `w*h`, `w*h*4`, and the
  address-space conversion are checked before `stbi_load_from_memory`.
- The decoder-reported dimensions must match the header-derived decode size.

### Cooked manifest (`engine/asset/src/Manifest.cpp`)

- Paths are canonical relative forward-slash paths: empty components, `.`,
  `..`, leading `/`, drive prefixes, backslashes, NUL/control bytes, and
  trailing slashes are rejected. Absolute and UNC paths fail as a consequence.
- Duplicate `(kind, sub)` products within an asset, duplicate product paths
  globally, duplicate source dependencies, and duplicate typed dependencies are
  rejected.
- `codec` is range-checked (0..2) before narrowing to `u8`; product sizes must
  be non-zero and within the product cap.
- Counts are bounded by both the remaining payload and an absolute ceiling
  before `resize`.
- The whole payload hash and exact payload length are still verified first.

### Cooked readers (`CookedMesh.cpp`, `CookedTexture.cpp`)

- Whole-file reads are capped; header/file sizes must match exactly.
- Mesh sections must be aligned, ordered, non-overlapping, and in range. Submesh
  ranges are checked. Meshlet vertex indices are checked against the mesh
  vertex table and 8-bit micro-indices against the meshlet's local vertex count.
- Texture mip tables, offsets, sizes, row pitches, and overlap are checked in
  order before copying each mip.

### Cooker cache (`tools/cooker/src/Cooker.cpp`)

- Asset names are unique case-insensitively, so `Cube` and `cube` cannot cook to
  one file on NTFS/APFS.
- Cache entries are untrusted: ids, versions, product kinds, `sub == 0`, codec,
  size, and canonical relative product paths are validated while loading.
  Duplicate ids/products are rejected.
- `product_valid` canonicalizes the product path, requires containment in the
  output root, and recomputes the FNV hash from the bytes on disk. A cached hash
  is never accepted on its own.
- Output hashing resolves each product path through the same containment check.

### Scene serialization (`engine/scene/src/Serialization.cpp`)

- All transform, joint, nav-agent, audio, destructible, and renderable floats
  must be finite. `read_f32` alone is not accepted.
- String payloads must fit `payload_size - 4`, have an exact byte count, and
  contain no embedded NUL. Empty strings never call `assign(nullptr, 0)`.
- Component payloads use exact sizes (`reader.at_end()`); unknown sizes and
  truncated payloads fail the record instead of being silently ignored.
- Entity serial ids, parent pairs, and component record serials must be in
  range; duplicate serials, duplicate component records, and hierarchy cycles
  are rejected.
- Parsing runs once against a scratch `Scene`; the caller's scene is only
  touched by a second pass after the entire image validates. A failure cannot
  leave a partial scene.

## Sanitizers

Sanitizers are opt-in and are not the default developer build.

```sh
# Linux (clang): AddressSanitizer + UndefinedBehaviorSanitizer
cmake --preset linux-asan
cmake --build --preset linux-asan --parallel
ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 \
UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 \
ctest --preset linux-asan --output-on-failure
```

```powershell
# Windows with clang (or configure with an MSVC generator to use /fsanitize=address).
# The preset uses RelWithDebInfo so the ASan runtime is paired with the release CRT.
cmake --preset windows-asan
cmake --build --preset windows-asan --parallel
ctest --preset windows-asan --output-on-failure
```

Local note: a clang ASan build configured with the default Debug CRT aborted before
`main` inside `MSVCP140D.dll`/`ucrtbased.dll` with a bad-free report; that is a
Windows debug-CRT/ASan interaction, not a finding in this code. The Linux
ASan+UBSan CI job below is the authoritative sanitizer job, and the Windows
preset pins RelWithDebInfo to avoid the mismatched runtime.

The CI job `asan+ubsan / linux-x64` runs the same preset with
`-fsanitize=address,undefined -fno-omit-frame-pointer -fno-sanitize-recover=all`,
`_GLIBCXX_ASSERTIONS`, and `FUZZING_BUILD_MODE_UNSAFE_FOR_PRODUCTION`.

## Fuzzing

`whale_fuzz` keeps its deterministic mutation driver. New negative seeds encode
the bugs fixed here and are asserted to be rejected, not merely crash-free:

- `gltf`: node cycle and out-of-range accessor.
- `image`: valid 1x1 PNG and a 65535x65535 header.
- `cooked-manifest`: `../` traversal, absolute path, and embedded NUL.
- `scene`: non-finite transform.

Run a fixed budget locally with:

```powershell
build/windows-x64/bin/whale_fuzz.exe --target all --iterations 20000 --seed 20261101
```

## Remaining gaps

- FNV-1a is not a signature. Manifests, paks, and products are not
  authenticated; add a signature (Ed25519/minisign) or AEAD before distributing
  untrusted content.
- The cooker cache is not integrity-protected. It is now treated as untrusted,
  but an attacker can still force a full recook (availability only).
- glTF external buffers are validated by cgltf against decoded sizes, but the
  loader still reads them from the source directory. Containment applies to
  image URIs; buffer URIs are handled by cgltf and should be folded into the
  same policy if the runtime ever opens loose `.gltf` files from untrusted
  locations.
- Data-URI images are not decoded by the runtime glTF loader; they are rejected
  as unsupported rather than partially trusted.
- GPU upload paths and third-party block decoders are out of scope.
- Scene files still have no checksum; the hardened parser rejects malformed
  structure but cannot detect a well-formed semantic edit.

## Sources read

| Source | Concrete fact used |
|---|---|
| `resources/godot/core/io/resource_loader.cpp` | `ResourceFormatLoader::exists` defaults to `FileAccess::exists` (lines 147-152), so containment must be enforced by the concrete loader rather than the dispatch layer. |
| `resources/godot/editor/import/resource_importer_texture.cpp` | The texture importer applies `process/size_limit` with fallback caps of 16383/16384/32768 pixels per axis before processing (lines 763-786). |
| `resources/kohi/kohi.core/src/serializers/kasset_image_serializer.c` | `kasset_image_deserialize` checks magic/type and `data_block_size + sizeof(header) == size`, then copies `data_block_size` bytes (lines 58-102); it validates total length but not dimensions, which is why our decoder checks dimensions and `w*h*4` before allocation. |
| `resources/o3de/Code/Tools/AssetProcessor/AssetBuilder/AssetBuilderComponent.cpp` | The O3DE AssetBuilder runs out of process with explicit `create`/`process` tasks and an output-path parameter (lines 44-61, 140-152), matching the validate-first, publish-after-cook pattern used by the cooker. |
