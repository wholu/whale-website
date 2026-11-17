---
title: "Cooked formats (M16a/M16b/M16c)"
---
# Cooked formats (M16a/M16b/M16c)

All integers are little-endian. Strings are a `u32` byte length followed by
UTF-8 bytes (no terminator, no prefix padding). A hash is two `u64` values
written as `hi` then `lo`. Section offsets are absolute file offsets.

Four versioned formats ship in M16, plus the P2 patch formats:

* `.kmesh` - one cooked mesh product, magic `WHLM`
* `.ktex` - one cooked texture product, magic `WHLT`
* `.kvtex` - one sparse virtual texture product, magic `WHLV` (P1)
* `manifest.whalebin` - the cooked asset manifest, magic `WHLMANIF`
* `.whalepak` - the packaged archive, magic `WHLPAK` (M16c)
* `patch-*.whalebin` - a patch manifest, magic `WHLPATCH` (P2)
* WHALED payloads inside a patch pak (codec 2, P2)

The magic of every one of these formats is declared once in
`engine/core/include/whale/core/FormatMagic.h`. Writers and readers refer to a registry entry instead of
spelling bytes at the call site, and `tests/unit/core/test_format_magic.cpp` asserts that each magic carries
the `WHL` prefix, has a valid width, and is unique - including the four-byte-against-eight-byte prefix case.

Unknown major versions are rejected. A newer minor version is rejected by the
current readers; the minor field exists so compatible additive data (for
example, new meshlet or layer fields) can be added without changing the major.

## `.kmesh` mesh product

### Header (160 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `magic` | `WHLM` (`57 48 4C 4D`) |
| 4 | 2 | `major` | 2 (1 is legacy and still readable by the auditor) |
| 6 | 2 | `minor` | 0 |
| 8 | 4 | `header_size` | 160 |
| 12 | 4 | `flags` | bit 0 = meshlets present |
| 16 | 4 | `vertex_layout` | 1 = 80-byte interleaved layout |
| 20 | 4 | `vertex_stride` | 80 |
| 24 | 4 | `vertex_count` | |
| 28 | 4 | `index_count` | multiple of 3 |
| 32 | 4 | `submesh_count` | non-zero |
| 36 | 4 | `meshlet_count` | 0 when absent |
| 40 | 4 | `meshlet_vertex_count` | |
| 44 | 4 | `meshlet_triangle_count` | 8-bit micro-index count |
| 48 | 12 | `bounds_min` | `f32[3]`, model-space AABB |
| 60 | 12 | `bounds_max` | `f32[3]` |
| 72 | 8 | `vertex_offset` | 16-byte aligned |
| 80 | 8 | `index_offset` | 16-byte aligned |
| 88 | 8 | `submesh_offset` | 16-byte aligned |
| 96 | 8 | `meshlet_offset` | 16-byte aligned, 0 when absent |
| 104 | 8 | `meshlet_vertex_offset` | 16-byte aligned, 0 when absent |
| 112 | 8 | `meshlet_triangle_offset` | 16-byte aligned, 0 when absent |
| 120 | 8 | `payload_hash_hi` | |
| 128 | 8 | `payload_hash_lo` | |
| 136 | 8 | `file_size` | total bytes |
| 144 | 8 | `lod_offset` | v2+: 16-byte aligned LOD table |
| 152 | 4 | `lod_count` | v2+: 1..8 (LOD0 first); 0 only in legacy v1 |
| 156 | 4 | `reserved` | zero |

The payload hash covers the entire file with `payload_hash_hi/lo` treated as
zero. That includes the header, section offsets, zero padding, and all
sections. The reader recomputes it and rejects mismatches.

### Sections

Sections appear in this order, each starting at a 16-byte boundary:

1. submesh table
2. LOD table (v2+, `lod_count` records)
3. vertices
4. indices
5. meshlet table
6. meshlet vertices
7. meshlet triangles

### LOD record (48 bytes, v2+)

Levels are ordered fine-to-coarse (index 0 is LOD0) and never overlap. All
index values of a level reference vertices inside that level's own range, so a
renderer can bind one vertex/index buffer and switch LOD with two integer
draws.

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `first_vertex` | absolute into the vertex array |
| 4 | 4 | `vertex_count` | |
| 8 | 4 | `first_index` | absolute into the index array |
| 12 | 4 | `index_count` | multiple of 3 |
| 16 | 4 | `first_submesh` | absolute into the submesh table |
| 20 | 4 | `submesh_count` | |
| 24 | 4 | `screen_size` | projected diameter (0..1) at/below which the level is active; LOD0 = 1.0, strictly decreasing |
| 28 | 4 | `geometric_error` | accumulated relative error (0 = exact) |
| 32 | 16 | `reserved` | zero |

Absent optional sections keep their offset at zero or at the next aligned
position when the count is zero; readers use the counts, not the offsets alone.

### Vertex (80 bytes)

The vertex layout matches `whale::asset::MeshVertex` and the renderer's 80-byte
layout, so no conversion is needed for a future upload:

| Offset | Size | Field |
|-------:|-----:|-------|
| 0 | 12 | `position` `f32[3]` |
| 12 | 12 | `normal` `f32[3]` |
| 24 | 8 | `uv` `f32[2]` |
| 32 | 16 | `tangent` `f32[4]` (xyz + glTF handedness in `w`) |
| 48 | 16 | `joints` `f32[4]` |
| 64 | 16 | `weights` `f32[4]` |

Joints and weights are zero/one for static meshes. `static_assert` in the
loader enforces 80 bytes.

### Submesh (16 bytes)

| Offset | Size | Field |
|-------:|-----:|-------|
| 0 | 4 | `first_index` |
| 4 | 4 | `index_count` |
| 8 | 4 | `material_index` |
| 12 | 4 | `reserved` (zero) |

Indices are 32-bit and index the vertex array directly. Submesh ranges must be
triangle-aligned and inside the index buffer; the loader validates both.

### Meshlet (40 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `vertex_offset` | into meshlet vertex array |
| 4 | 4 | `triangle_offset` | into meshlet triangle array |
| 8 | 4 | `vertex_count` | |
| 12 | 4 | `triangle_count` | multiple of 3 |
| 16 | 12 | `bounds_center` | `f32[3]` |
| 28 | 4 | `bounds_radius` | |
| 32 | 3 | `cone_axis` | `i8[3]`, meshoptimizer SNORM axis |
| 35 | 1 | `cone_cutoff` | `i8` SNORM cutoff |
| 36 | 4 | `reserved` | zero |

The meshlet vertex array holds `u32` indices into the mesh vertex array. The
meshlet triangle array holds 8-bit micro-indices into the per-meshlet vertex
slice, exactly as returned by `meshopt_buildMeshlets`. Meshlets are built with
64 vertices, 128 triangles, and cone weight 0. They are stored for a later
mesh-shader/meshlet renderer; M16a does not consume them.

### Validation

`asset::parse_cooked_mesh` rejects:

* wrong magic, unknown major/minor, wrong header size
* wrong vertex layout/stride
* `file_size` mismatch or truncated sections
* unaligned or out-of-order section offsets
* payload hash mismatch
* zero geometry, non-triangle index counts
* non-finite vertices or bounds
* bounds that disagree with the vertex positions
* indices or submesh ranges outside the buffers
* meshlet ranges outside the meshlet arrays
* a meshlet flag with no meshlet table

## `.ktex` texture product

Magic `WHLT`, major 1, minor 0. All integers are little-endian. Mip data is
always tightly packed within a level; levels start on 64-byte boundaries.

### Header (128 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `magic` | `WHLT` (`57 48 4C 54`) |
| 4 | 2 | `major` | 1 |
| 6 | 2 | `minor` | 0 |
| 8 | 4 | `header_size` | 128 |
| 12 | 4 | `flags` | bit 0 = sRGB, bit 1 = normal map |
| 16 | 4 | `format` | 1 RGBA8, 2 BC7, 3 BC5, 4 ASTC 4x4, 5 ASTC 6x6 |
| 20 | 4 | `width` | base level |
| 24 | 4 | `height` | base level |
| 28 | 4 | `mip_count` | 1..32 |
| 32 | 4 | `layer_count` | 1 (array/cube layers are future minors) |
| 36 | 4 | `alpha_mode` | 0 opaque, 1 straight, 2 premultiplied, 3 mask |
| 40 | 4 | `alpha_cutoff` | 0..255, used by mask mips |
| 44 | 4 | `block_width` | 1 or 4/6 depending on format |
| 48 | 4 | `block_height` | 1 or 4/6 depending on format |
| 52 | 4 | `bytes_per_block` | 4 for RGBA8, 16 for BC7/BC5/ASTC |
| 56 | 8 | `mip_table_offset` | 128 |
| 64 | 8 | `data_offset` | first mip, 64-byte aligned |
| 72 | 8 | `file_size` | total bytes, 64-byte aligned |
| 80 | 8 | `payload_hash_hi` | |
| 88 | 8 | `payload_hash_lo` | |
| 96 | 32 | `reserved` | zero |

`payload_hash` covers the entire file with the two hash fields treated as zero.
The reader recomputes it and rejects mismatches.

### Mip table (32 bytes per level)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `width` | `max(1, base >> level)` |
| 4 | 4 | `height` | `max(1, base >> level)` |
| 8 | 8 | `offset` | absolute, 64-byte aligned |
| 16 | 8 | `size` | `row_pitch * blocks_y` |
| 24 | 4 | `row_pitch` | tight row/block-row bytes |
| 28 | 4 | `reserved` | zero |

Levels may stop before the full chain (`mips` option), but a present level must
match its expected dimensions, row pitch, and byte count exactly. Edge blocks
of block-compressed levels are padded by clamping source coordinates, so
`size` is always the full block grid.

Format behaviours:

* **RGBA8** - rows are `width * 4` bytes. Mip 0 preserves decoded source bytes
  except for `opaque` (alpha forced to 255) and `mask` (alpha snapped at the
  cutoff, including mip 0).
* **BC7** - 16-byte 4x4 blocks from `bc7enc_rdo` (MIT). Alpha is carried by the
  BC7 modes; the header `alpha_mode` tells the renderer how to sample it.
* **BC5** - two BC4 blocks per 4x4 block, red = normal X and green = normal Y.
  Mip filtering decodes, averages, and renormalizes vectors. The shader
  reconstructs Z; source normals are expected to use positive Z.
* **ASTC 4x4 / 6x6** - 16-byte blocks. Cooking is only available when the
  cooker is configured with `-DWHALE_BUILD_ASTC=ON` (pinned astcenc 4.8.0).

sRGB textures filter in linear light through a quantized lookup table, then
re-encode to sRGB; linear textures average in the encoded domain. Straight
alpha is weighted by coverage in linear light, premultiplied alpha is averaged
as stored, and mask alpha is thresholded at `alpha_cutoff`.

### Validation

`asset::parse_cooked_texture` rejects:

* wrong magic, unknown major/newer minor, wrong header size
* unknown format, invalid flags, zero/oversized dimensions
* `layer_count != 1`, zero or too many mips, invalid alpha mode/cutoff
* block layout fields that disagree with the format
* `file_size` mismatch, truncated mip table or mip payload
* unaligned, overlapping, out-of-order, or oversized mip ranges
* mip dimensions, row pitch, or byte counts that disagree with the chain
* payload hash mismatch

The runtime reader is in `engine/asset` and has no RHI, renderer, or platform
dependency.

## `.kvtex` virtual texture product

Magic `WHLV`, major 1, minor 0. A `.kvtex` is an optional sibling of a
block-compressed `.ktex`: it slices the same cooked mip chain into 128x128
pages and adds a page directory, a flattened virtual page table, and a packed
mip tail. The page codec is BC7 (2) by default; `--vtex-astc` additionally
emits an ASTC 4x4 (4) product named `<name>.astc.kvtex` while the BC7
`<name>.kvtex` stays the fallback. Both codecs use 4x4 blocks of 16 bytes, so
the page layout is identical. The sibling `.ktex` remains the full fallback
product and is not replaced.

### Header (192 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `magic` | `WHLV` (`57 48 4C 56`) |
| 4 | 2 | `major` | 1 |
| 6 | 2 | `minor` | 0 |
| 8 | 4 | `header_size` | 192 |
| 12 | 4 | `flags` | bit 0 = sRGB, bit 1 = normal map |
| 16 | 4 | `format` | 2 = BC7, 4 = ASTC 4x4 (same values as `TextureFormat`) |
| 20 | 4 | `width` | source base level |
| 24 | 4 | `height` | source base level |
| 28 | 4 | `page_size` | 128 |
| 32 | 4 | `mip_count` | full chain, `texture_mip_count(width, height)` |
| 36 | 4 | `tail_mip` | first level packed into the shared tail page |
| 40 | 4 | `page_count` | physical pages in the directory (including tail) |
| 44 | 4 | `virtual_page_count` | entries in the flattened page table |
| 48 | 4 | `max_pages_x` | mip 0 pages across |
| 52 | 4 | `max_pages_y` | mip 0 pages down |
| 56 | 8 | `mip_table_offset` | 192 |
| 64 | 8 | `page_table_offset` | 16-byte aligned |
| 72 | 8 | `page_dir_offset` | 16-byte aligned |
| 80 | 8 | `data_offset` | 64-byte aligned |
| 88 | 8 | `file_size` | total bytes, 64-byte aligned |
| 96 | 8 | `manifest_hash_hi` | mip table + page table + page directory |
| 104 | 8 | `manifest_hash_lo` | |
| 112 | 8 | `payload_hash_hi` | whole file with both payload hash fields zero |
| 120 | 8 | `payload_hash_lo` | |
| 128 | 4 | `page_bytes` | 16384 |
| 132 | 4 | `blocks_per_page_x` | 32 |
| 136 | 4 | `blocks_per_page_y` | 32 |
| 140 | 4 | `block_bytes` | 16 |
| 144 | 4 | `alpha_mode` | same values as `.ktex` |
| 148 | 4 | `alpha_cutoff` | 0..255 |
| 152 | 4 | `fallback_color` | `u8[4]`, last-resort sample |
| 156 | 36 | `reserved` | zero |

The manifest hash covers the byte range `[mip_table_offset, data_offset)`.
The payload hash covers the whole file with `payload_hash_hi/lo` replaced by
zero, like `.kmesh` and `.ktex`. There is no timestamp or host path.

### Mip record (48 bytes per level)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `width` | `max(1, base >> level)` |
| 4 | 4 | `height` | |
| 8 | 4 | `pages_x` | `ceil(width / 128)` |
| 12 | 4 | `pages_y` | |
| 16 | 4 | `first_page` | first physical page, or the tail page |
| 20 | 4 | `page_count` | `pages_x * pages_y`, or 1 for a tail level |
| 24 | 4 | `tail` | non-zero for `level >= tail_mip` |
| 28 | 4 | `tail_page` | shared tail page index, or `0xFFFFFFFF` |
| 32 | 4 | `tail_x` | block column inside the tail page |
| 36 | 4 | `tail_y` | block row inside the tail page |
| 40 | 8 | `reserved` | zero |

### Page record (40 bytes per physical page)

Pages are ordered by `(mip, y, x)` with the shared tail page last.

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 8 | `offset` | absolute, 64-byte aligned |
| 8 | 4 | `size` | always 16384 |
| 12 | 2 | `mip` | source level |
| 14 | 2 | `x` | page column |
| 16 | 2 | `y` | page row |
| 18 | 2 | `tail` | 1 for the tail page |
| 20 | 4 | `reserved` | zero |
| 24 | 8 | `hash_hi` | hash of the 16384 page bytes |
| 32 | 8 | `hash_lo` | |

The virtual page table is a `u32` array flattened by mip, then row, then
column. Every entry is a physical page index; the reader rejects
`0xFFFFFFFF` and out-of-range values. For tail levels every virtual entry
points at the one shared tail page.

### Page slicing and padding

Page `(x, y)` of a regular mip copies the 32x32 4x4 blocks starting at block
`(x * 32, y * 32)`. Blocks outside the mip are padded by repeating the last
valid block; the `.ktex` encoder already clamps texel coordinates at the mip
edge, so a page always has 16384 valid bytes and no reads leave the source mip.

`tail_mip` is the coarsest level whose dimensions (and every finer level) are
at most 128x128 texels and whose block rectangles fit one 32x32-block page.
Levels are packed largest first at `(0,0)`, advancing along a row and wrapping
to the next row of blocks. For 4096x4096 the tail starts at mip 6 and packs
levels 6..12; mip 6 occupies `(0,0)` and the 1x1 level wraps to `(0,16)`.

### Validation

`asset::parse_virtual_texture` rejects wrong magic, unknown major/newer minor,
wrong header size or flags, an unknown page codec, zero/oversized dimensions,
non-full mip chains, a bad page layout, out-of-order or unaligned sections,
truncated files, page hashes, non-contiguous page ranges, an inconsistent tail
grid, a page table that does not match the page directory, and either hash
mismatch. The reader is CPU-only and has no RHI dependency.

A `.kvtex` is an optional product (kind 8) in addition to the `.ktex` product
(kind 1); the manifest sets `kManifestAssetFlagVirtualTexture` (bit 3) on the
asset. The BC7 product is `sub = 0`; the optional ASTC 4x4 sibling is `sub = 1`.
`ProductInfo::codec` stays 0 (none) for both, because it is a payload codec, not
a texture format.

## `manifest.whalebin`

### Header (64 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 8 | `magic` | `WHLMANIF` |
| 8 | 2 | `major` | 1 |
| 10 | 2 | `minor` | 0 |
| 12 | 4 | `flags` | zero |
| 16 | 4 | `package_len` | informational |
| 20 | 4 | `asset_count` | |
| 24 | 4 | `reserved0` | zero |
| 28 | 4 | `reserved1` | zero |
| 32 | 8 | `payload_size` | bytes after the header |
| 40 | 8 | `payload_hash_hi` | hash of the payload |
| 48 | 8 | `payload_hash_lo` | |
| 56 | 8 | `file_size` | total bytes |

### Payload

Four strings, then `asset_count` asset records. Assets are stored in dependency
order (dependencies first), with ties broken by name. This order is stable and
is what the cooker uses to publish products.

```text
string package
string platform
string profile
string cooker            # e.g. "whale_cook m16a-1", never a timestamp
asset[asset_count]
```

Each asset record:

```text
u64 id_hi
u64 id_lo
u64 source_size
u64 source_hash_hi
u64 source_hash_lo
u32 importer_version
u32 flags
u32 importer_len
u32 name_len
u32 source_len
u32 product_count
u32 source_dependency_count
u32 asset_dependency_count
u32 reserved
string importer          # "gltf"
string name
string source           # relative, forward slashes
product[product_count]
source_dependency[source_dependency_count]
asset_dependency[asset_dependency_count]
```

Product record:

```text
u32 kind                # mesh=0, texture=1, shader=2, material=3,
                        # prefab=4, scene=5, font=6, strata=7, vtex=8, glint-cards=9
u32 sub                 # stable ordinal; vtex: 0 = BC7, 1 = ASTC 4x4
u32 codec               # 0 = none; zstd/lz4 reserved for M16b
                        # (not a texture format; vtex uses `sub`)
u64 size
u64 hash_hi
u64 hash_lo
u32 path_len
u32 reserved
string path             # relative to the cooked root
```

Source dependency record (external glTF buffers/images):

```text
u64 size
u64 hash_hi
u64 hash_lo
u32 path_len
u32 reserved
string path
```

Asset dependency record (a typed edge to another product):

```text
u64 id_hi
u64 id_lo
u32 kind
u32 sub
```

### Validation

`asset::parse_manifest` rejects wrong magic, unknown major/newer minor, size or
payload-hash mismatches, truncated or trailing payload data, invalid string
lengths, invalid product kinds, invalid assets (zero ID, empty name, no
products), and duplicate asset IDs. It is CPU-only and has no renderer, RHI, or
platform dependency.

## `.whalepak` pak container (M16c)

The archive is a flat file table. Blobs are followed by a UTF-8 path string
table and the fixed-size index; the index is last. The whole image is
self-describing and has no external metadata.

### Header (112 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 8 | `magic` | `WHLPAK\0\0` (`57 48 4C 50 41 4B 00 00`) |
| 8 | 2 | `major` | 1 |
| 10 | 2 | `minor` | 1 (0 is still accepted) |
| 12 | 4 | `flags` | zero for v1 |
| 16 | 4 | `entry_count` | |
| 20 | 4 | `reserved0` | zero |
| 24 | 8 | `index_offset` | 16-byte aligned |
| 32 | 8 | `index_size` | `entry_count * 96` |
| 40 | 8 | `strings_offset` | 16-byte aligned |
| 48 | 8 | `strings_size` | |
| 56 | 8 | `data_offset` | 112, first blob offset |
| 64 | 8 | `build_id` | `hi` of `hash_combine(index_hash, strings_hash)` |
| 72 | 16 | `index_hash` | 128-bit hash of the index bytes |
| 88 | 16 | `strings_hash` | 128-bit hash of the string table |
| 104 | 8 | `reserved1` | zero |

The two header hashes are not cryptographic and do not replace per-entry
integrity. They detect accidental index/string-table corruption before the
reader trusts offsets or paths. Unknown majors and newer minors are rejected;
flags and reserved fields must be zero.

Readers reject archives larger than 8 GiB or with more than 4,194,304 entries.

### Entry (96 bytes)

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 8 | `id_hi` | stable AssetId |
| 8 | 8 | `id_lo` | |
| 16 | 4 | `kind` | product kind enum |
| 20 | 4 | `sub` | stable sub-ID |
| 24 | 8 | `offset` | absolute, `offset % align == 0` |
| 32 | 8 | `stored_size` | bytes on disk |
| 40 | 8 | `raw_size` | bytes after decompression |
| 48 | 16 | `hash` | hash of the uncompressed bytes |
| 64 | 16 | `path_hash` | hash of the normalized path |
| 80 | 4 | `name_offset` | into the string table |
| 84 | 4 | `name_size` | UTF-8 bytes, no terminator |
| 88 | 4 | `align` | power of two, 1..4096 |
| 92 | 1 | `codec` | 0 = none, 1 = zstd, 2 = WHALED delta |
| 93 | 1 | `flags` | zero |
| 94 | 2 | `reserved` | zero |

Entries are sorted by `(id, kind, sub)`; duplicate product identities, duplicate
paths, unsorted indices, and overlapping data ranges are rejected. The path
table is stored in the same order. Paths are relative, use forward slashes, and
may not contain `.`/`..` components, drive letters, or leading separators.

### Layout and compression

```text
header (112)
zero padding to the first entry alignment
blob[0] ... blob[n-1]        # each at offset % align == 0
zero padding to 16
string table                 # concatenated paths, indexed by name_offset/name_size
zero padding to 16
entry index                  # entry_count * 96, sorted
```

`--compress` requests zstd per entry. An entry is written with codec 1 only when
the single-frame zstd output is smaller than the raw blob; otherwise it falls
back to codec 0. The builder pins zstd 1.5.7 with multithreading disabled, uses
level 3 by default, zeroes padding, and never stores timestamps, absolute
paths, or host names. Requesting compression is therefore deterministic, and
`whale_pak pack --repro` builds the image twice and compares every byte.

`--align` defaults to 16; cooked block-compressed textures can request 64. The
reader validates alignment, section order, all offsets and sizes against the
file length, the index and string-table hashes, duplicate keys, and the path
hash. It verifies each blob hash on `read`; `whale_pak verify` reads every entry.

### Delta products and layered paks (minor 1)

A patch pak is an ordinary WHLPAK image that contains only changed or added
products, plus tombstones in its `WHLPATCH` manifest for removed products. An
updated product can be stored as an **WHALED delta** (codec 2): the zstd frame of
the new bytes uses the complete previous bytes as a prefix dictionary. The old
bytes are not embedded, so the runtime only needs the base layer it already
has. The patch builder falls back to a complete blob whenever the delta is not
smaller, and a delta cook does not need to recook unchanged assets.

WHALED header (64 bytes, little-endian):

| Offset | Size | Field | Notes |
|-------:|-----:|-------|-------|
| 0 | 4 | `magic` | `WHLD` (`57 48 4C 44`) |
| 4 | 1 | `version` | 1 |
| 5 | 1 | `method` | 1 = zstd with base prefix |
| 6 | 2 | `flags` | zero |
| 8 | 8 | `base_size` | bytes of the previous product |
| 16 | 8 | `raw_size` | bytes after applying the delta |
| 24 | 16 | `base_hash` | hash of the previous bytes |
| 40 | 8 | `payload_size` | zstd frame bytes |
| 48 | 16 | `reserved` | zero |

The decoder rejects a wrong base size, a base hash mismatch, a corrupt frame,
and a decoded size that disagrees with the header. The containing pak entry
then verifies its `hash` against the reconstructed bytes, so a valid delta still
cannot spoof product identity.

A layered pak is a base pak followed by an ordered patch chain. Later layers
override a path and its `(AssetId, kind, sub)` identity; a manifest tombstone
hides the path for that layer and every lower layer. Delta entries resolve
against the nearest occurrence of the same path in a lower layer. A tombstone
between a delta and its base is an error rather than a silent fallback. Layer
ordering is application order, not a priority score.

### `WHLPATCH` manifest chain

Each patch layer carries a manifest with magic `WHLPATCH`, major 1, minor 0.
The payload records:

* `sequence` (1-based), `base_build_id` (the pak build id it applies to), and
  `pak_build_id` plus `pak_digest` for the patch pak it describes;
* `parent_chain_hash` (zero for the first patch, otherwise the previous
  manifest's payload hash);
* package/platform strings;
* the changed products with final path, identity, size, hash, and a `delta`
  flag;
* the removed products with their former identity.

The payload hash is the chain link. `validate_patch_chain` requires sequence
`1..n`, each `base_build_id` to equal the previous `pak_build_id`, each parent
hash to match, a consistent package/platform, and at least one change per
layer. A patch set is therefore complete and ordered before it is mounted.

### Atomic activation and rollback

`asset::PatchStore` keeps immutable version directories:

```text
<root>/versions/<id>/version.whalelist
<root>/versions/<id>/*.whalepak
<root>/state/active.whalestate
```

`version.whalelist` lists the base and patch paks in order and the manifest for
each patch layer. `activate()` validates every file, digest, and chain link,
then replaces `active.whalestate` with one atomic rename (`MoveFileExW` with
`MOVEFILE_REPLACE_EXISTING` on Windows, `rename` on POSIX). A failed patch
leaves the previous state untouched. `rollback()` performs the same atomic swap
between the `active` and `previous` ids. Version directories are never deleted,
so a reader holding the old `LayeredPak` keeps working after a switch.

`ContentManager` and `CookedContent` can mount a store root as one source
(`ContentMount::patch_store`); `whale_game --cooked <store-root>` recognises the
`state/active.whalestate` file and opens the active version instead of treating
the directory as a loose cooked tree.

### Patch CLI

```text
whale_pak patch --base <file.whalepak> --input <dir> --output <file.whalepak>
              --manifest-out <file.whalebin>
              [--layer <file.whalepak> --parent-manifest <file.whalebin>]...
              [--removed <path>]... [--no-delta] [--compress]
              [--zstd-level N] [--align N] [--package <name>] [--platform <name>]
              [--repro]
whale_pak verify <file.whalepak> [--layer <lower.whalepak>]...
```

`whale_pak verify` builds a layered view from the `--layer` paks, in order,
before the file being verified, so a patch pak can be verified without ever
materialising the reconstructed files.

The runtime reader is graphics-independent and resolves entries by normalized
path or by `(AssetId, kind, sub)`. v1 keeps the entire archive in memory so a
single buffer is authoritative for bounds checks. The format does not encrypt
entries or the directory. Encryption and mip-tail streaming remain out of
scope. Layered paks and WHALED deltas are described above; `LayeredPak` is the
runtime primitive that consumes them.

### Pak CLI

```text
whale_pak pack --input <dir> --output <file.whalepak>
             [--manifest manifest.whalebin] [--compress] [--align N] [--repro]
whale_pak list <file.whalepak>
whale_pak extract <file.whalepak> --output <dir> [--path <packed-path>]
whale_pak verify <file.whalepak>
```

With `--manifest`, product paths take their `AssetId`, kind, and sub-ID from the
cooked manifest; every manifest product must exist in the input or packing
fails. The manifest makes the product list authoritative: any other file in the
input is refused instead of being packed under a path-derived ID. The manifest
file named by `--manifest` is the one exception and is packed as metadata. The
CLI skips the cooker state file `.whalecook-state`, `*.tmp`, and atomic
`.whaletmp<token>` files, so a cooked output directory can be packed directly.

### Design references

The v1 shape was derived from behavior in the local reference trees, not copied
code:

* `resources/kohi/kohi.core/src/platform/kpackage.{h,c}` - manifest entries with
  name/type/path, name lookup, and the binary layout's per-entry offset/size.
* `resources/godot/core/io/file_access_pack.{h,cpp}` and
  `resources/godot/core/io/pck_packer.cpp` - magic/version/flags header, file
  base and directory offsets, aligned data/index sections, path table, and
  per-file 16-byte integrity hash.
* `resources/o3de/Code/Framework/AzToolsFramework/AzToolsFramework/AssetDatabase/AssetDatabaseConnection.h`
  and `resources/o3de/Code/Tools/AssetProcessor` - product identity as source
  ID plus stable sub-ID, product hashes/flags, and typed product-dependency
  rows.
* `resources/WickedEngine/WickedEngine/wiResourceManager.{h,cpp}` - a resource
  cache keyed by name that reuses in-flight loads and reloads when the backing
  container changes; the M16c reader exposes the lookup primitive that cache
  will consume.

#### Patch and delta references (P2)

* `resources/godot/core/io/delta_encoding.{h,cpp}` - `DeltaEncoding` stores the
  new bytes as a single zstd frame with `ZSTD_CCtx_refPrefix(old_data)`, a
  4-byte magic plus version header, content-size and checksum flags. WHALED keeps
  that construction and adds the base hash/size so a wrong base is rejected
  before decoding.
* `resources/godot/core/io/file_access_patched.cpp` - a patched file is
  reconstructed by applying a *chain* of deltas to the installed bytes, one
  after another; the final bytes are then opened from memory. This is why a
  layered read resolves deltas against the nearest lower occurrence.
* `resources/godot/core/io/file_access_pack.{h,cpp}` - `PACK_FILE_DELTA`,
  `PACK_FILE_REMOVAL`, and `PACK_FILE_ENCRYPTED` are per-file flags; replacement
  files reset the delta list while delta entries append to it. WHLPATCH models
  removals as tombstones and maps the replace/append rule to layer order.
* `resources/godot/editor/export/project_export.cpp` - export presets expose
  patch lists plus `patch_delta_encoding`, `patch_delta_zstd_level`,
  `patch_delta_min_reduction`, and include/exclude filters. Our builder's
  "delta only when smaller" and `--no-delta` switch follow the same shape.
* `resources/UnrealEngine/.../BuildPatchServices/Private/BuildPatchManifest.h`
  and `Diffing/DiffManifests.cpp` - a build manifest describes files by hash and
  computes delta download sizes against a previous manifest; `DiffManifests`
  rebuilds a file when the old and new SHA1 hashes differ. The WHLPATCH chain
  records final product hashes and the exact parent pak build id instead of
  carrying a full file/chunk table.
* `resources/UnrealEngine/.../BuildPatchServices/Private/Generation/DeltaEnumeration.h`
  - delta chunks reference an existing chunk id and are enumerated separately
  from complete chunks; our codec-2 entries similarly reference a base product
  by path and validate its hash.
* `resources/kohi/kohi.tools` - the tools tree is a thin C tool host in this
  checkout; it was inspected for CLI shape only, not as a patch design source.

## Product kinds

| Value | Kind |
|------:|------|
| 0 | mesh |
| 1 | texture |
| 2 | shader |
| 3 | material |
| 4 | prefab |
| 5 | scene |
| 6 | font |
| 7 | Strata cluster hierarchy (`.kstrata`, R11; see [strata](/whale-website/strata/)) |
| 8 | virtual texture (`.kvtex`, P1; see [virtual-texturing](/whale-website/virtual-texturing/)) |
| 9 | Glint surface-cache cards (`.kcards`, L2; see [glint-surfaces](/whale-website/glint-surfaces/)) |

Sub-IDs are stable ordinals, never path- or filename-derived, and do not shift
when a sibling product disappears.

## Reserved for later milestones

* shader product `WHALES` (SPIR-V permutations and include hashes)
* pak encryption and key handling (v1 is intentionally unencrypted)
* asset dependency product keys in the incremental cache for importers that
  actually consume dependency products
* seam-aware LOD splitting and MikkTSpace tangents; the v2 header already
  stores a 1..8 level LOD table
* cube/array/layer fields in `.ktex` (the current major requires one layer)
* RHI texture upload and BC7/BC5/ASTC format support landed in M16d; see
  [texture-upload](/whale-website/texture-upload/) and
  [runtime-assets](/whale-website/runtime-assets/). A material product format is still
  reserved.
