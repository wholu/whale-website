---
title: "Strata geometry pages"
---
# Strata geometry pages

Status: implemented, experimental. Last updated: 2026-11-06.
Scope: the v2 `.kstrata` quantized geometry tier, its CPU/GPU decode contract,
the optional per-vertex skin stream, the shared page residency rule, the
forward and deferred instanced page draw paths, the virtual-textured page
permutations, and the flat `.kmesh` fallback.

This is the geometry-streaming tier of Strata. v1 pages carried only cluster
draw records; every vertex and index still came from the sibling `.kmesh`.
v2 adds one self-describing quantized blob per page and one fixed-stride
geometry pool on the GPU, so a resident page can be drawn without reading the
source mesh.

## 1. Product changes

`kStrataMinor` is 2. v1 products are rejected at parse time with:

```text
legacy Strata product; recook to write geometry pages
```

The rejection is deliberate. `StrataPage` grew from 88 to 128 bytes, the
header's last `u64` changed from `reserved` to `geometry_offset`, and the page
payload hash now covers a second section. Accepting v1 would mean a second
layout branch in the parser, the page table and the streamer for a product that
has no geometry anyway. Recooking is deterministic and cheap.

The skin stream is an additive v2 extension, not a new minor. The geometry
blob header's last word (formerly `reserved`, always zero) is now
`skin_offset`; it stays zero for every static page, and the skin records plus
`kStrataGeometryFlagSkinned` are written only for a source mesh whose
`CookedMesh::skinned` hint is set. A static product therefore remains
byte-identical to the pre-skin cooker output, and a v2 product cooked before
this extension still parses: no page has the flag, so a skinned item keeps the
flat draw. A product that does carry the stream also sets the header bit
`kStrataFlagSkinPages`, which a pre-extension runtime rejects as an unknown
header flag instead of drawing the bind pose. A minor bump would rewrite every
static product's header and break the byte-identity, so the compatibility rule
is the header/page flag pair.

`kCookerVersion` is 8 (`p1-l2-3-skinned-pages`). The bump is cache-only: it
forces old skinned products (cooked before the joint stream existed) to recook,
while a static recook still produces the same `.kstrata` bytes.

The `.kmesh` v2 product is unchanged and remains the fallback.

## 2. File layout (`.kstrata` v2)

Section order:

```text
header (128 B)
cluster table        cluster_count * 88 B, 16-aligned
page directory       page_count * 128 B, 16-aligned
child list           child_count * 4 B, 16-aligned
cluster page slots   page_count * page_stride, 16-aligned
geometry directory   page_count * 80 B, 16-aligned (flag bit 0)
geometry blobs       contiguous, each 16-aligned, ends at file_size
```

`header.flags` bit 0 (`kStrataFlagGeometryPages`) says whether the geometry
section exists. Bit 1 (`kStrataFlagSkinPages`) says the product's geometry
pages carry the skin stream: a skinned source writes it for every page, so the
parser rejects a mixed product. A product without geometry is valid and selects
the flat path. `header.geometry_offset` is zero in that case. A static product
leaves bit 1 clear and is byte-identical to the pre-skin layout; the parser
rejects a header flag that disagrees with the per-page flags. A runtime that
predates the extension rejects the unknown bit instead of drawing the bind
pose, while an old product without the bit still parses and falls back flat.

The whole-file hash covers both new sections. Every blob also stores its own
content hash, so a single flipped byte fails validation even after the file
hash is recomputed.

### 2.1 Page directory record (128 bytes)

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 4 | `first_cluster` | first cluster record |
| 4 | 4 | `cluster_count` | 1..`clusters_per_page` |
| 8 | 4 | `level` | highest source LOD in the page |
| 12 | 4 | `flags` | bit 0 = root page |
| 16 | 4 | `first_index` | union of source `.kmesh` index ranges (fallback) |
| 20 | 4 | `index_count` | union length in the source mesh |
| 24 | 4 | `material_first` | |
| 28 | 4 | `material_count` | |
| 32 | 12 | `bounds_min` | `f32[3]`, page AABB |
| 44 | 12 | `bounds_max` | `f32[3]` |
| 56 | 4 | `max_error` | largest world-space cluster error |
| 60 | 4 | `page_id` | virtual id, equals the page index |
| 64 | 8 | `page_offset` | cluster-slot byte offset (`page_id * page_stride`) |
| 72 | 4 | `page_stride` | cluster slot size |
| 76 | 4 | `page_capacity` | `clusters_per_page` |
| 80 | 4 | `content_hash` | hash of the cluster slot |
| 84 | 4 | `reserved` | zero |
| 88 | 8 | `geometry_offset` | relative to the geometry data base |
| 96 | 4 | `geometry_bytes` | padded blob size, multiple of 16 |
| 100 | 4 | `geometry_vertex_count` | |
| 104 | 4 | `geometry_index_count` | |
| 108 | 4 | `geometry_flags` | `kStrataGeometryFlag*` |
| 112 | 4 | `geometry_hash` | blob hash |
| 116 | 4 | `geometry_alignment` | 16 |
| 120 | 4 | `reserved2` | zero |

### 2.2 Geometry directory record (80 bytes)

| Offset | Size | Field |
|---:|---:|---|
| 0 | 4 | `page_id` |
| 4 | 4 | `first_cluster` |
| 8 | 4 | `cluster_count` |
| 12 | 4 | `lod` |
| 16 | 4 | `vertex_count` |
| 20 | 4 | `index_count` |
| 24 | 4 | `vertex_stride` (16 or 24) |
| 28 | 4 | `index_width` (2 or 4) |
| 32 | 4 | `quantization` (0 = UNORM16, 1 = FLOAT32) |
| 36 | 4 | `flags` |
| 40 | 8 | `data_offset` (relative to the geometry data base) |
| 48 | 4 | `data_bytes` |
| 52 | 4 | `content_hash` |
| 56 | 12 | `bounds_min` |
| 68 | 12 | `bounds_max` |

`data_offset` is relative to the byte after the geometry directory, so the
directory is position-independent and the blob section has no per-page slack.

### 2.3 Geometry blob

```text
StrataGeometryPageHeader   96 B
cluster index bases        cluster_count * u32, page-local index run starts
padding                    to 16 B
vertex records             vertex_count * vertex_stride
skin records               vertex_count * 12 B, only when kStrataGeometryFlagSkinned
page-local indices         index_count * index_width
padding                    to 16 B (blob size is a multiple of 16)
```

Blob header (96 bytes):

| Offset | Field |
|---:|---|
| 0 | `page_id` |
| 4 | `first_cluster` |
| 8 | `cluster_count` |
| 12 | `lod` |
| 16 | `vertex_count` |
| 20 | `index_count` |
| 24 | `vertex_stride` |
| 28 | `index_width` |
| 32 | `quantization` |
| 36 | `flags` |
| 40 | `vertex_offset` (from blob start) |
| 44 | `index_offset` (from blob start) |
| 48 | `content_hash` |
| 52 | `bounds_min` `f32[3]` |
| 64 | `bounds_max` `f32[3]` |
| 76 | `uv_min` `f32[2]` |
| 84 | `uv_max` `f32[2]` |
| 92 | `skin_offset` (from blob start; zero when absent) |

The blob hash covers the whole padded blob with the header `content_hash` field
treated as zero, so the skin records are covered by the same hash as the
vertices and indices. The page directory stores the same hash, so a
directory/blob mismatch is rejected before either is used. `skin_offset` is
only nonzero when `kStrataGeometryFlagSkinned` is set; the parser rejects a
flag without a section, a section without the flag, an offset before the end of
the vertex records, a section that overlaps the index array, and any nonzero
weight that names a joint at or above the 128-bone palette.

### 2.4 Determinism

`finalize_strata_geometry()` walks pages in page id order, clusters in table
order and indices in cluster order, and inserts a page vertex the first time an
index refers to it. Two builds of the same mesh produce identical directory
records, blob bytes, offsets and hashes; `encode_strata()` is byte-identical.
Empty output is a build error, never a crash.

## 3. Quantization

### 3.1 Vertex records

Position is 16-bit per axis by default, quantized against the page AABB. The
builder switches a page to 32-bit float positions when

```text
max(page_extent) / 65535 > 1e-3
```

(or when `StrataBuildOptions::force_geometry_position32` is set). The choice is
recorded per page in `quantization` and `kStrataGeometryFlagPosition32`; the
file may mix page formats.

| Field | UNORM16 record (16 B) | FLOAT32 record (24 B) |
|---|---|---|
| position | 3 * u16 at 0, 2, 4 | 3 * f32 at 0, 4, 8 |
| normal | octahedral i16 x2 at 6, 8 | octahedral i16 x2 at 12, 14 |
| uv | u16 x2 at 10, 12 | u16 x2 at 16, 18 |
| tangent sign | u8 at 14 (1 = positive w) | u8 at 20 |
| padding | 1 B | 3 B |

Normals use the standard octahedral map: project onto the L1-normalized
octahedron, fold the negative-z hemisphere, store two signed 16-bit components
(`round(component * 32767)`). UVs are quantized against the page's `uv_min` /
`uv_max` (not clamped to [0,1]), so tiled UVs survive.

The vertex shader derives a tangent basis from the quantized normal and a
reference axis, then applies the stored handedness sign. The page format does
not carry an authored tangent xyz.

### 3.2 Skin records

Only a skinned source mesh writes this section; `kStrataGeometryFlagSkinned` and
a nonzero `skin_offset` mark it. One 12-byte record per page vertex:

| Offset | Size | Field | Notes |
|---:|---:|---|---|
| 0 | 2 | `joint0` | `u16`, 0..127 |
| 2 | 2 | `joint1` | `u16` |
| 4 | 2 | `joint2` | `u16` |
| 6 | 2 | `joint3` | `u16` |
| 8 | 1 | `weight0` | UNORM8 |
| 9 | 1 | `weight1` | UNORM8 |
| 10 | 1 | `weight2` | UNORM8 |
| 11 | 1 | `weight3` | UNORM8 |

The cooker normalizes the four source weights and applies largest-remainder
rounding, so a nonzero blend has encoded weights summing to exactly 255. The
shader decodes each byte as `value / 255` and uses the same
`whale_skin_matrix()` blend as `pbr_skinned.vert`: `sum(weight * palette[joint])`,
no extra renormalisation. A source vertex whose weight sum is zero encodes four
zero weights; the vertex stage treats that as the bind-pose fallback rather
than scaling the vertex by a zero matrix. Joint indices are stored as `u16` for
explicit headroom but validated against the 128-matrix palette; a joint outside
that range with a nonzero weight is a cook and parse error.

The page record stays 12 bytes rather than packing joint+weight into one word
because the palette is capped at 128 bones and the renderer's existing palette
is a 128-matrix `mat4` array; an explicit `u16` joint and an explicit UNORM8
weight keep both the CPU decoder and the GLSL reader branch-free and leave the
joint range room to grow without changing the stride.

### 3.3 Indices

The builder selects 16-bit page-local indices while `vertex_count <= 65535`
and 32-bit indices above that, recorded in `index_width` and
`kStrataGeometryFlagIndex32`. With 64 clusters per page and 64 vertices per
cluster the practical maximum is 4096 vertices, so production pages are 16-bit;
`StrataBuildOptions::force_geometry_index32` exercises the wide path for tests
and future wider cluster caps. Indices are page-local and always address the
page's own vertex array.

### 3.4 Decode tolerances

`decode_strata_vertex()` is the CPU reference and
`shaders/glsl/strata_geometry_decode.comp` is the GPU reference. They share the
same byte offsets and the same octahedral math.

| Quantity | Bound |
|---|---|
| UNORM16 position | per axis `<= extent_axis / 131070` |
| FLOAT32 position | bit-identical to the cooked `f32` |
| octahedral normal | `dot(decoded, source) >= 0.9994` in tests (about 2 deg; measured error is far smaller) |
| UV | per axis `<= (uv_max - uv_min) / 131070` |
| tangent sign | exact |
| index | exact |
| skin joint | exact, and `< 128` when its weight is nonzero |
| skin weight | per influence `<= 1 / 255`; a nonzero blend sums to `1.0` after the largest-remainder encode |
| zero-weight vertex | decodes as four zero weights and keeps the bind pose on both CPU and GPU |

The GPU parity test decodes every vertex of every page and compares against the
CPU decoder with `2e-4` position, `2e-5` UV and `0.99999` normal-dot bounds.

## 4. Runtime residency

### 4.1 One page table, two payloads

Geometry follows the existing `StrataPageTable`; there is no second residency
policy. A physical slot now costs

```text
slot_cost = page_stride + geometry_stride
geometry_stride = align_up(max(page.data_bytes), 256)
effective_slots = min(slot_capacity, byte_budget / slot_cost, page_count)
```

`configure()` takes the geometry directory as an optional span. Root pages are
still pinned, the wanted set is still root pages + requested pages + nearest
pages by camera distance, and eviction is still LRU. `resize()` uses the
combined slot cost. `StrataPageStats::resident_bytes` reports both payloads and
`geometry_stride` reports the geometry share.

The streamer copies the cluster slot and the geometry blob for every uploaded
page through the same staging ring, into `pool_` and `geometry_pool_` at
`slot * stride`. The skin records are inside the blob, so they arrive in the
same copy and the combined `slot_cost` already accounts for them:
`geometry_stride = align_up(max(page.data_bytes), 256)` grows by
`vertex_count * 12` only on pages that carry the flag. There is no second
residency slot, budget or eviction policy for skin data.
`mark_resident()` is still called before the page table is published, so a
shader can never see a slot before both payloads arrived.

### 4.2 Budget flags

```text
--strata-geometry-pages        enable geometry pages (implies --strata-pages)
--strata-geometry-budget MB    combined cluster+geometry slot budget (default 256)
```

When the geometry tier is active the geometry budget replaces the page budget
for the same culler. A budget that cannot pin the root tier disables paging and
logs the reason; the sample then uses flat indexed draws.

### 4.3 Fallback rule

The cull shader resolves an unmapped page through the existing per-cluster
fallback map before it appends a draw. Because every root page is pinned, the
ancestor is resident and its geometry blob is in the pool. The page draw
therefore draws the coarser ancestor, never an unmapped slot.

The vertex stage adds a second guard: a zero slot, a page-id mismatch, an index
past `vertex_count`, or a vertex past `cluster.index_count` emits a degenerate
clip position and no attribute reads. A malformed table cannot draw garbage.

The flat `.kmesh` path is used when:

- the product has no geometry section;
- the culler cannot allocate or validate the geometry pool or shaders;
- the draw item is skinned but the product has no page skin stream, the
  skinned page module did not compile, or the set-1 palette is not bound;
- the draw item reads the GPU skin cache (the page stage cannot fetch the
  cache buffers);
- the draw item is bindless (the page fragment permutation is the
  per-material forward path);
- the draw item is alpha-masked but the page ALPHA_MASK permutation for its
  class did not compile, its material is not representable by the cutout
  module, or it is also virtual-textured (there is no combined
  ALPHA_MASK+VIRTUAL_TEXTURE page module). The static class pairs the static
  page vertex module with the cutout module and the skinned class pairs the
  SKINNING page vertex module with the same cutout module, so the two are
  separate pipelines and each is reported separately;
- the draw item is virtual-textured but the page VTEX permutation for its
  static/skinned class did not compile, the runtime descriptor set is invalid,
  or the frame uses `--umbra` (the page VTEX library uses the ordinary shadow
  receiver at set 3). A VTEX item with a working page permutation takes the
  page draw through the same fragment module and descriptor set as the flat VTEX
  draw (see §5.3);
- the frame graph is deferred and any deferred page gate fails: the deferred
  page pipeline is unavailable or the material is not representable by the
  opaque GBuffer module (see §5.1);
- the current-frame HZB repair pass redraws the frozen rejected list (the main
  page pass already emitted the page draw; see §5.2).

The sample logs `geometry page vertex stage ready (set 7, quantized pool)` when
the forward page pipeline is live and
`geometry page GBuffer stage ready (deferred, set 7, quantized pool)` when the
deferred page pipeline is live. The skin permutations add
`geometry page skinned vertex stage ready (set 1 palette, set 7 pool)` and
`geometry page skinned GBuffer stage ready (deferred, set 1 palette, set 7
quantized pool)`. The cutout permutations add `geometry page alpha GBuffer
stage ready (deferred, ALPHA_MASK, set 7 quantized pool)` and `geometry page
skinned alpha GBuffer stage ready (deferred, ALPHA_MASK, set 1 palette, set 7
quantized pool)`. The VTEX permutations add `geometry page VTEX vertex stage
ready (set 4 VTEX, set 7 quantized pool)`, `geometry page skinned VTEX vertex
stage ready (set 1 palette, set 4 VTEX, set 7 pool)`, `geometry page VTEX
GBuffer stage ready (deferred, set 2 VTEX, set 7 quantized pool)` and `geometry
page skinned VTEX GBuffer stage ready (deferred, set 1 palette, set 2 VTEX, set
7 pool)`, so a capture can prove which path ran.

## 5. GPU page draw

`StrataCuller` publishes one `VkDrawIndirectCommand` per material batch:

```text
args = { indexCount = 384, instanceCount = visible_count, 0, 0, 0 }
```

`strata_geometry_args.comp` runs after the cull and turns `visible_count` into
`instanceCount`. The sample issues one instanced, non-indexed draw.

`shaders/glsl/strata_geometry.vert`:

```text
gl_InstanceIndex -> visible[] -> cluster -> page -> page table slot
gl_VertexIndex   -> cluster base + page-local index -> page-local vertex
```

It reads set 7:

| Binding | Resource |
|---:|---|
| 0 | geometry pool (`slot * geometry_stride`) |
| 1 | page table (slot + 1, zero = unmapped) |
| 2 | resident cluster table |
| 3 | compacted visible cluster list |
| 4 | per-cluster page-local index base |

Push constant `uvec4`: geometry slot words (bytes / 4), fixed index count, two
reserved words. The vertex stage writes the same varyings as `pbr.vert`, so the
unchanged `pbr.*.frag` modules shade page geometry.

### 5.1 Deferred GBuffer page draw

The deferred frame graph uses the same `shaders/glsl/strata_geometry.vert` and
the unchanged `shaders/glsl/gbuffer.frag`; there is no second material
evaluator. The pipeline is the flat GBuffer pipeline with the vertex input
removed, `push_constant_size = 16` and a layout of
`{camera, material, empty x5, geometry set 7}`. Attachment formats, depth test,
winding and the four-channel GBuffer contract are identical, so the page path
writes the same albedo/normal/material/velocity values and velocity convention
as `pbr.vert`:

| Channel | Source on both paths |
|---|---|
| albedo | `base_color * texture(albedo)`; alpha = opacity |
| normal | interpolated world normal (page normal is reconstructed from the octahedral record); optional tangent-space map |
| material | R roughness = `params.y * orm.g`, G metallic = `params.x * orm.b`, B AO, A packed flags |
| velocity | `0.5 * (ndc - prev_ndc) * (1, -1)` from the unjittered view-projection |
| depth | interpolated clip depth from the decoded page positions |

The skinned permutation is the same source compiled with `-DSKINNING=1`
(`strata_geometry_skinned.vert`). It reads the page skin record and the palette
from set 1 binding 5, the same binding `pbr_skinned.vert` uses, and never
touches set 7. The set-1 material layout already declares binding 5, so the
page pipeline layout is unchanged. Position, normal and the derived tangent are
blended through the same `whale_skin_matrix()`; a zero weight sum keeps the bind
pose. Velocity uses the skinned local position with `material.prev_model`, which
is exactly `pbr.vert`'s skinned velocity convention (the single live palette
serves both current and previous model transforms). The static permutation
still derives the tangent basis from the bind normal, so its bytes and pixels
are unchanged.

v2 opt-in previous-palette path. The compiled
`strata_geometry_prev_palette.vert.spv` permutation (define
`WHALE_PREV_PALETTE`) reads a second 128-matrix palette at set 1 binding 7 and
uses it only for the previous-clip position, leaving the current position,
normal and tangent on the live binding-5 palette. The PBR material layouts
declare binding 7 and `Material::update_prev_palette()` fills it; the sample's
`--strata-prev-palette` flag builds a deferred page pipeline from that module
and feeds the previous frame's character palette. On the validation device the
descriptor is covered by `gpu_material_prev_palette_descriptor_is_wired`; the
sample routes 1 skinned page item through it over two frames and exits 0, while
the default bindless path routes 0 such items. Numeric readback gate:
`strata_gpu_prev_palette_page_gbuffer_matches_flat_draw` compares the 64x64
GBuffer over 289 covered pixels with the flat skinned draw: max velocity error
2.742e-06, depth 7.987e-06, normal dot 0.9999999, albedo/material 0. The
previous palette equals the live one in this test, so it gates the binding-7
read and velocity formula. A differential case (live palette identity,
previous palette translating every bone by (0.15, 0.05, 0)) is checked by
`strata_gpu_prev_palette_velocity_matches_deformation_oracle`: 256 pixels,
max velocity error 1.863e-04 (~0.4% relative) against the analytic oracle.

Per-item selection is the pure helper in
`engine/renderer/strata/StrataPageDraw.h`. A page draw is selected only when all
of these hold:

- the product carries a geometry section and the culler accepted the page
  table, geometry pool and descriptor set;
- the deferred page GBuffer pipeline compiled;
- the item is opaque, or is alpha-masked and the page ALPHA_MASK permutation
  for its class compiled and the material is representable by the cutout
  module; a combined ALPHA_MASK+VIRTUAL_TEXTURE item keeps the flat path;
- a skinned item additionally has a product skin stream, the skinned page
  pipeline, and a bound set-1 binding-5 palette; a GPU skin-cache item keeps
  the flat path because the page stage cannot fetch the cache arrays;
- a virtual-textured item additionally has the deferred page VTEX pipeline for
  its static/skinned class and a valid runtime descriptor set (see §5.3);
- the item is not bindless;
- the material permutation is representable by the opaque GBuffer module
  (toon, layered lobes, transmission and alpha-mask permutations keep the flat
  path);
- the frame graph is deferred.

The skin gates are evaluated before the alpha gates, so a skinned cutout that
is missing its skin stream, its skinned page module or its palette names that
skin reason rather than the alpha reason. A skinned cutout that clears every
skin gate but has no cutout permutation names `skinned alpha page pipeline
unavailable`. The gate order and the reason strings are the unit-tested
contract (see §6.1).

A skinned cutout pages through the SKINNING page vertex module paired with the
unchanged `gbuffer_alpha.frag` cutout module. The cutout module is independent
of the vertex source: it reads the same base-color alpha slot and the same
material cutoff and applies the same `base.a < material.alpha_cutoff` discard,
so the skin blend and the alpha test compose exactly as they do in the flat
skinned cutout draw. The flat skinned cutout draw uses `pbr_skinned.vert` with
the same fragment module, and the two write the same five GBuffer channels
(albedo with the cutout applied, normal, the roughness/metalness material
buffer, velocity and depth). The flat skinned cutout therefore needs its own
GBuffer pipeline: the pre-lane flat alpha pipeline was static-attributes-only.

Everything else keeps the flat indirect GBuffer draw. The sample logs the
chosen split once per deferred GBuffer graph:

```text
geometry page GBuffer stage ready (deferred, set 7, quantized pool)
geometry page skinned GBuffer stage ready (deferred, set 1 palette, set 7 quantized pool)
geometry page alpha GBuffer stage ready (deferred, ALPHA_MASK, set 7 quantized pool)
geometry page skinned alpha GBuffer stage ready (deferred, ALPHA_MASK, set 1 palette, set 7 quantized pool)
deferred GBuffer path: page geometry N item(s) (K skinned, V VTEX, A alpha), flat M item(s)
```

A skinned alpha item is counted in both the skinned and the alpha counters,
because it is both. `A` is the number of paged items that took a cutout
permutation.

The forward graph logs its own split with the same shape, so a forward capture
shows which items took the page path there:

```text
forward page path: page geometry N item(s) (K skinned, V VTEX, A alpha), flat M item(s)
```

When `--strata-sw-gbuffer` owns the GBuffer (the visibility resolve replaces the
mesh GBuffer callback), the deferred page path is not entered at all; the
visibility resolve and the page draw never mix. The static forward page module,
selection gates and draw command are unchanged. The forward graph consumes the
same shared selection helper and adds the skinned module only for an item that
passes the skin gates, so a static item takes exactly the pre-lane path and a
skinned item without a product skin stream stays flat. The forward page library
loads the same `pbr.<permutation>.frag.spv` modules as the flat forward library,
including the `ALPHA_MASK=1` cutout permutations, so a forward skinned cutout
pages through the SKINNING page vertex module and the unchanged cutout fragment
module, exactly like the deferred graph.

### 5.2 HZB repair stays flat

The current-frame repair pass keeps drawing the frozen rejected list through the
flat per-cluster indirect arguments. The main page pass and the repair pass are
disjoint: the main cull does not draw clusters it rejected, and repair draws only
those rejected survivors. The repair geometry therefore comes from the source
`.kmesh` (the same positions/indices as the flat draw), not from the quantized
page. This is deliberate: the repair list is a frozen set of cluster ids with
source index ranges, and re-encoding it as page draws would need a second
indirect list built from the geometry pool. No cluster is drawn twice and no
unmapped page is ever used by repair.

### 5.3 Virtual-textured page draws

Virtual texturing is a fragment-module permutation, not a different sampling
path. The page VTEX pipelines keep the shipped `strata_geometry.vert` (or its
`SKINNING` permutation) and the shipped VTEX fragment modules:

| Path | Vertex module | Fragment module | VTEX set | Geometry set |
|---|---|---|---:|---:|
| Forward | `strata_geometry.vert` | `pbr_vtex.<permutation>.frag.spv` | 4 | 7 |
| Forward skinned | `strata_geometry_skinned.vert` | `pbr_vtex.<permutation>.frag.spv` | 4 | 7 |
| Deferred GBuffer | `strata_geometry.vert` | `gbuffer_vtex.frag.spv` | 2 | 7 |
| Deferred skinned GBuffer | `strata_geometry_skinned.vert` | `gbuffer_vtex.frag.spv` | 2 | 7 |

Those are the same modules, descriptor-set layout and `VirtualTexture` object
the flat VTEX draws bind. The page pipeline layouts only add the culler's set 7:
in the deferred page layout sets 3..6 stay empty and set 2 is the VTEX layout.
`pbr_vtex` compiles with `VTEX_SET=4`; `gbuffer_vtex` compiles with `VTEX_SET=2`.
No page-specific sampler, atlas, page table or feedback buffer exists.

Per-item selection adds two shared gate fields to
`engine/renderer/strata/StrataPageDraw.h`:

- `page_vtex_pipeline_ready`: the page VTEX module for the item's static or
  skinned class compiled;
- `vtex_descriptor_valid`: the runtime descriptor set exists.

A virtual-textured item pages only when the product has geometry pages, the
culler pool/table is valid, the normal page gates pass, the page VTEX module is
ready, the VTEX descriptor is valid, and the item is otherwise representable.
The first failing gate keeps the flat VTEX draw and names the reason
(`VTEX page pipeline unavailable`, `VTEX descriptor unavailable`). Bindless VTEX
still keeps the flat path because the page fragment module is the per-material
stream; `--umbra` also stays flat because the forward page VTEX library declares
the ordinary shadow receiver at set 3. The deferred log reports the VTEX share:

```text
deferred GBuffer path: page geometry N item(s) (K skinned, V VTEX), flat M item(s)
```

Feedback is unchanged: the deferred graph still adds
`VirtualTexture::add_feedback_pass()` over `gbuffer.depth`, and the page draw
writes that depth. A VTEX item that pages therefore requests its pages from the
page-rendered GBuffer depth; there is no page-specific residency or readback
ring.

## 6. Evidence

### 6.1 Tests

```text
whale_tests --filter strata     116 test(s), 0 failure(s)
whale_tests --filter pages      20 test(s), 0 failure(s)
whale_tests --filter geometry   18 test(s), 0 failure(s), 1 skipped
whale_tests --filter vtex       28 test(s), 0 failure(s)
whale_tests --filter visibility 19 test(s), 0 failure(s)
whale_tests --filter deferred   25 test(s), 0 failure(s)
whale_tests --filter skin       37 test(s), 0 failure(s), 1 skipped
```

New coverage:

| Test | Assertion |
|---|---|
| `strata_geometry_pages_round_trip_and_are_aligned` | every blob offset is 16-aligned and contiguous; directory/header/counts/hashes agree; file tail is exact; corruption and truncation rejected |
| `strata_geometry_decode_matches_source_within_quantization_bounds` | every decoded position/normal/UV/sign matches the source mesh inside the documented bounds |
| `strata_geometry_index_width_selection_is_per_page` | default pages are 16-bit; forced pages are 32-bit; forced float32 positions use the 24-byte record; both round-trip |
| `strata_pages_geometry_slots_share_the_residency_budget` | combined slot cost, geometry stride, root-tier rejection, shrink/grow and fallback |
| `strata_geometry_gpu_decode_matches_cpu` | compute decode equals the CPU decoder for every vertex of every page |
| `strata_geometry_gpu_page_miss_falls_back_to_a_resident_page` | root-only budget draws exactly the CPU ancestor set; page args carry the visible count; no unmapped clusters |
| `strata_deferred_page_draw_capability_matrix` | every deferred page gate independent: geometry section, pool, pipeline, opaque/static, VTEX page pipeline/descriptor, bindless, alpha-mask and material representability; supported items select page geometry; a missing VTEX page permutation or descriptor keeps the flat VTEX draw |
| `strata_forward_page_draw_capability_matrix` | the shared forward selector accepts a VTEX item when its page permutation and descriptor are valid, and keeps flat on either missing gate or a bindless material |
| `strata_gpu_page_vtex_deferred_gbuffer_matches_flat_draw` | 64x64 GPU readback of `gbuffer_vtex.frag` through the page vertex stage vs the flat indexed draw, using a real 256x256 `.kvtex` product with direct mip 0 and mip 1 pages plus the packed tail; albedo, normal, ORM/material, depth and velocity match at UV scales selecting mip 0, mip 1 and the tail |
| `strata_page_gbuffer_cpu_oracle_matches_material_contract` | CPU mirror: decoded page normal and the same material table fields produce the documented albedo/roughness/metalness/AO and a zero velocity under an unchanged transform |
| `strata_gpu_page_alpha_deferred_gbuffer_matches_flat_draw` | 64x64 GPU readback at alpha cutoffs 0.25 and 0.75: depth, normal, albedo, material, velocity and cut coverage match the flat cutout draw, with the same cut count |
| `strata_gpu_page_deferred_gbuffer_matches_flat_draw` | 64x64 GPU readback: page GBuffer depth (position proxy), normal, albedo, roughness/metalness and velocity match the flat indexed draw over the same cull set |
| `strata_gpu_page_deferred_gbuffer_falls_back_to_ancestor` | root-only residency makes the cull substitute coarser ancestors; the page GBuffer matches a flat draw built from exactly that fallback index set |
| `strata_static_geometry_bytes_ignore_skin_attributes` | a static mesh with arbitrary joint/weight attributes writes no skin flag/section, keeps the old blob offsets, and is byte-identical to the same mesh with clean attributes |
| `strata_skinned_geometry_quantizes_and_round_trips_the_joint_stream` | every skinned page carries the section; decoded joints are in range, nonzero weights sum to 1 within one byte step, the zero-weight vertex decodes to an all-zero blend, and a skin byte flip fails the blob hash |
| `strata_skinned_geometry_rejects_joint_indices_outside_the_palette` | a cook with joint 200 fails with a clear joint error; a parsed record rewritten to joint 200 (all three hashes refreshed) is rejected; a flag without a section and a header skin flag that disagrees with the pages are rejected |
| `strata_gpu_skinned_page_deferred_gbuffer_matches_flat_draw` | 64x64 GPU readback of `pbr_skinned.vert` vs the SKINNING page module with a real 128-matrix palette: depth, normal, albedo, material and velocity match |
| `strata_gpu_skinned_page_alpha_deferred_gbuffer_matches_flat_draw` | 64x64 GPU readback of a two-bone skinned cutout grid (real palette, hole alpha) at alpha cutoffs 0.25 and 0.75: the SKINNING page module plus the cutout fragment module matches the flat skinned cutout draw in depth, normal, albedo, material and velocity, and the cut pixel counts are identical |
| `strata_gpu_no_geometry_pages_keeps_the_flat_gbuffer` | clearing the geometry section leaves a valid cluster/page product with `geometry_pages_enabled() == false` and the capability check selects flat |

### 6.2 Capture

```powershell
whale_pbr --courtyard --strata --headless --deterministic --frames 6 `
        --width 640 --height 360 --validation --no-taa --no-auto-exposure `
        --dump-frame flat-forward-640.png

whale_pbr --courtyard --strata --strata-geometry-pages --strata-geometry-budget 1 `
        --strata-pages-debug --strata-census-frame 3 --headless --deterministic `
        --frames 6 --width 640 --height 360 --validation --no-taa `
        --no-auto-exposure --golden flat-forward-640.png `
        --dump-frame page-forward-640.png
```

Observed:

```text
geometry page vertex stage ready (set 7, quantized pool)
geometry page skinned vertex stage ready (set 1 palette, set 7 pool)
cut census: final visible 30 of 132
page census: virtual 4, resident 4, root 4, slots 4 bytes 185600/185600,
             stream-in 0, stream-out 0, evicted 0, fallback clusters 0,
             unmapped 0, geometry tiers 4, resident geometry bytes 162048,
             cluster page hits 1.0000
golden PASS: 640x360, 110 bad pixel(s) / 230400 (0.0477% > 2 LSB,
             limit 0.5000%), max delta 78, MAE 0.000024 linear,
             SSIM 0.999933
```

The geometry share is 162,048 B of the 185,600 B resident slot bytes at the
1 MiB budget; the extra 4,352 B over the static-only figure are the skin
records inside the same blobs. The small difference is the expected
quantization, skin-weight and tangent reconstruction, not a different draw set:
the cut selects the same 30 clusters and the page table is fully resident.

Large-mesh check (1,002,528-triangle synthetic grid, 64 MiB budget, 640x360,
validation on):

```text
page census: virtual 309, resident 309, root 309, slots 309,
             bytes 20520448/20520448, geometry tiers 57,
             resident geometry bytes 18701056, cluster page hits 1.0000
0 validation errors, 0 leaked objects
```

### 6.3 Deferred GBuffer A/B

The deferred capture uses the same 1280x720 courtyard, 6 deterministic
headless frames, `--no-taa --no-auto-exposure` and validation on. The off
reference is the ordinary flat deferred GBuffer; the on run adds
`--strata-geometry-pages --strata-geometry-budget 1`:

```powershell
whale_pbr --courtyard --deferred --strata --strata-pages `
        --headless --deterministic --frames 6 --width 1280 --height 720 `
        --validation --no-taa --no-auto-exposure `
        --dump-frame flat-deferred.png

whale_pbr --courtyard --deferred --strata --strata-pages `
        --strata-geometry-pages --strata-geometry-budget 1 `
        --strata-pages-debug --strata-census-frame 3 `
        --headless --deterministic --frames 6 --width 1280 --height 720 `
        --validation --no-taa --no-auto-exposure --golden flat-deferred.png `
        --dump-frame docs/screenshots/strata-deferred-pages.png
```

Observed:

```text
geometry page vertex stage ready (set 7, quantized pool)
geometry page skinned vertex stage ready (set 1 palette, set 7 pool)
geometry page GBuffer stage ready (deferred, set 7, quantized pool)
geometry page skinned GBuffer stage ready (deferred, set 1 palette, set 7 quantized pool)
deferred GBuffer path: page geometry 4 item(s) (1 skinned), flat 0 item(s)
cut census: final visible 30 of 132
page census: virtual 4, resident 4, root 4, slots 4 bytes 185600/185600,
             stream-in 0, stream-out 0, evicted 0, fallback clusters 0,
             unmapped 0, geometry tiers 4, resident geometry bytes 162048,
             cluster page hits 1.0000
golden PASS: 1280x720, 751 bad pixel(s) / 921600 (0.0815% > 2 LSB,
             limit 0.5000%), max delta 77, MAE 0.000027 linear (0.0162 LSB),
             SSIM 0.999895
```

The four page items are the three static courtyard submeshes plus the skinned
character; the character now selects the page path because its product carries
the joint stream and the skinned GBuffer module is live. The `1 skinned` count
is the direct evidence that the skinned item did not silently stay flat. The
0.0815% is the same order as the forward page A/B and comes from position and
skin-weight quantization plus the derived tangent basis, not from a different
cluster set (`final visible 30 of 132` on both runs).

Hashes (SHA-256, full): flat deferred reference
`3EC718228F39B849CD7A3D996A3D4CF65ECB9C53941F84B25DC5B591284398C3`,
skinned page deferred
`25BE7D98637AD8BF08F2D46393D5698F413EE4AFB8155F3B052F5AC8B514A49F`.
No line in either 1280x720 log names a VUID, a validation error or a leaked
object; the sample exits 0.

Disabled-path identity was checked against the current `main` binary at the
same extent and flags:
- flat deferred (`--courtyard --deferred --strata --strata-pages`, feature off)
  is byte-identical, SHA-256 `3EC71822…398C3`;
- flat forward (`--courtyard`, no Strata) is byte-identical,
  SHA-256 `72EA6C68…FC042`;
- the static-only forward page capture (`--scene neutral` with
  `--strata-geometry-pages`) is byte-identical,
  SHA-256 `C7A2B2E7…6FCF`, with page census
  `virtual 10, resident 10, geometry tiers 10, resident geometry bytes 205312`.
The on-run screenshot is `docs/screenshots/strata-deferred-pages.png`
(this lane does not overwrite the screenshot asset; the hash above is the
temp capture).

The no-geometry product case is covered by
`strata_gpu_no_geometry_pages_keeps_the_flat_gbuffer`: it clears the v2 geometry
section from a valid cluster/page product, asserts
`geometry_pages_enabled() == false`, and the capability check returns `flat`
with reason `product has no geometry pages`. The 1280x720 off run above is the
practical no-geometry-tier capture (page census `geometry tiers 0`).

### 6.4 Alpha-mask page GBuffer

The cutout fixture is the deterministic `--strata-sw-ab` grid (textured,
two-bone-free, non-skinned, with a shared hole alpha):

```powershell
whale_pbr --strata-sw-ab --strata-geometry-pages --strata-geometry-budget 1 \
        --deferred --headless --deterministic --frames 4 --width 1280 --height 720 \
        --validation --no-taa --no-auto-exposure --dump-frame <out.png>
```

Observed:

```text
geometry page alpha GBuffer stage ready (deferred, ALPHA_MASK, set 7 quantized pool)
deferred GBuffer path: page geometry 1 item(s) (0 skinned, 0 VTEX, 1 alpha), flat 0 item(s)
0 VUIDs, 0 validation errors, 0 leaked objects
```

SHA-256 `2591756DF09BFD56F3CA09B55622CFDC39E52B9F617502C562FFD151E519CFF0`,
535,549 B, exit 0. `strata_gpu_page_alpha_deferred_gbuffer_matches_flat_draw`
also compares 64x64 page and flat cutout GBuffer pixels at alpha cutoffs 0.25
and 0.75: depth, normal, albedo, material, velocity and cut coverage all match
(`176/48` compared texels, same cut count as the flat draw). Alpha VTEX keeps
the flat path because no combined page permutation exists.

### 6.5 Skinned alpha-mask page GBuffer

The skinned cutout fixture is the deterministic `--strata-sw-skin-alpha` grid:
the two-bone A/B item keeps its palette and world-position offset and adds the
hole alpha mask, so the flat skinned cutout draw and the paged skinned cutout
draw describe the same vertices.

```powershell
whale_pbr --strata-sw-skin-alpha --strata-geometry-pages --strata-geometry-budget 1 \
        --deferred --headless --deterministic --frames 4 --width 1280 --height 720 \
        --validation --no-taa --no-auto-exposure --dump-frame <out.png>
```

Observed:

```text
geometry page alpha GBuffer stage ready (deferred, ALPHA_MASK, set 7 quantized pool)
geometry page skinned alpha GBuffer stage ready (deferred, ALPHA_MASK, set 1 palette, set 7 quantized pool)
deferred GBuffer path: page geometry 1 item(s) (1 skinned, 0 VTEX, 1 alpha), flat 0 item(s)
0 VUIDs, 0 validation errors, 0 leaked objects
```

SHA-256 `37F147B8D73E65B39F1A6500E17581095AAF4E32BCCFE1CDD4571EF5F7C1E128`,
565,248 B, exit 0. The item is counted in both the skinned and the alpha
counters because it is both.

`strata_gpu_skinned_page_alpha_deferred_gbuffer_matches_flat_draw` compares the
64x64 paged and flat skinned cutout GBuffer pixels at alpha cutoffs 0.25 and
0.75:

```text
skinned-alpha-cutoff-0.25 page GBuffer parity: 198 compared, depth 7.987e-06,
  normal dot 0.9999999, albedo 1.000e+00, material 0.000e+00, velocity 2.742e-06,
  coverage 0 (cut 3510/3510)
skinned-alpha-cutoff-0.75 page GBuffer parity: 64 compared, depth 7.987e-06,
  normal dot 0.9999999, albedo 0.000e+00, material 0.000e+00, velocity 2.444e-06,
  coverage 0 (cut 3599/3599)
```

The albedo and material deltas are byte units (the channel tolerance is 2
bytes); the cut counts are identical, so the paged cutout throws away exactly
the pixels the flat cutout throws away.

The same fixture in the forward graph pages the skinned cutout through the
SKINNING page vertex module and the unchanged forward cutout module:

```powershell
whale_pbr --strata-sw-skin-alpha --strata-geometry-pages --strata-geometry-budget 1 \
        --headless --deterministic --frames 4 --width 1280 --height 720 \
        --validation --no-taa --no-auto-exposure --dump-frame <out.png>
```

Observed:

```text
geometry page skinned vertex stage ready (set 1 palette, set 7 pool)
forward page path: page geometry 57 item(s) (2 skinned, 0 VTEX, 1 alpha), flat 0 item(s)
0 VUIDs, 0 validation errors, 0 leaked objects
```

SHA-256 `4C261C783A21993C5AE097C03837CDAE2D6A09183C17E10A1C2E11AF4B6BD53D`,
420,470 B, exit 0. The `1 alpha` item is the skinned cutout. The raster parity
test above covers the deferred GBuffer path only: the forward page draw uses
the quantized page vertices, so its pixels differ from the flat draw by the
page quantization and the two forward captures are not byte-identical
(flat forward SHA-256
`805683E8D46929A4C17C8677D87AA32B58099FD701C45FE5A02A1DDB9E711D86`,
424,701 B).

### 6.6 VTEX page capture and non-VTEX identity

The VTEX capture cooks a 512x512 BC7 source into a real `.kvtex` product
(22 physical pages, 28 virtual entries, tail mip 3, 362,112 bytes) and renders
the default PBR scene, whose checker floor is the virtual-textured item. The
page path is on and the deferred GBuffer feeds feedback:

```powershell
whale_pbr --vtex-file brick_wall.kvtex --vtex-budget-mb 8 --vtex-uploads 16 `
        --strata-geometry-pages --strata-geometry-budget 256 --deferred `
        --headless --deterministic --frames 6 --width 1280 --height 720 `
        --validation --no-taa --no-auto-exposure `
        --dump-frame page-vtex-deferred-1280.png
```

Observed:

```text
geometry page VTEX vertex stage ready (set 4 VTEX, set 7 quantized pool)
geometry page skinned VTEX vertex stage ready (set 1 palette, set 4 VTEX, set 7 pool)
geometry page VTEX GBuffer stage ready (deferred, set 2 VTEX, set 7 quantized pool)
deferred GBuffer path: page geometry 56 item(s) (1 skinned, 1 VTEX), flat 0 item(s)
page census: virtual 56, resident 56, root 56, slots 56 bytes 2001152/2001152,
             stream-in 0, stream-out 0, evicted 0, fallback clusters 0,
             unmapped 0, geometry tiers 56, resident geometry bytes 1671424,
             cluster page hits 1.0000
virtual texture: resident 22 / 22 pages, direct hit rate 42.4%
                 (2147 direct / 2913 fallback / 1 miss)
```

The `1 VTEX` count is the direct evidence that the virtual-textured floor
item took the page GBuffer path, not the flat VTEX draw. Residency still comes
from `gbuffer.depth` (the page draw's depth): the 22 pages stream in and settle
at 42.4% direct with zero evictions. The process exits 0; the 1280x720 log has
no `VUID`, validation-error or leaked-object line. SHA-256 of the page+VTEX
frame is
`162312CC88FEC962CEE900AD0EDB917BEAED68CDDEB1D93FDA5992FAE7050961`.

The flat VTEX reference at the same extent and camera (same flags without
`--strata-geometry-pages`) hashes
`EDEA026BDE5F3DC2B4990C0CFE254BA053B4000359D65FAE48DC19B9A926E3BC`.
Comparing the page frame against it with the sample's own `--golden` gate gives:

```text
golden PASS: 1280x720, 7 bad pixel(s) / 921600 (0.0008% > 2 LSB,
             limit 0.5000%), max delta 42, MAE 0.000002 linear (0.0006 LSB),
             SSIM 0.999997 (min 0.9800), ghost 0.1538% (limit 100.0000%)
```

The remaining difference is the expected page position/UV quantization on the
BC7 atlas, not a different page-table state: both runs settle at 22 / 22
resident pages and the page census reports the same 56 clusters.

Non-VTEX identity was checked against the current `main` binary at 640x360,
6 deterministic frames and validation on. All four captures are byte-identical
on both binaries:

| Capture | Flags | SHA-256 |
|---|---|---|
| Flat forward | (no Strata flags) | `3C5212C149B24CC8B29D79CFC78CD57164D0CF9C004E09C3620F8D4B9EF6840C` |
| Flat deferred | `--deferred --strata --strata-pages` (feature off) | `F30675F797A55D0E69941AEB2860D29303000B422E10EA2CD9EFC4623C0162F1` |
| Page forward | `--strata-geometry-pages --strata-geometry-budget 1` | `BC258849D54E967BC89C43FC6F8DDE91B9E018C33339D9AF973F33219476BB5A` |
| Page deferred | `--deferred --strata-geometry-pages --strata-geometry-budget 1` | `F06BE65C443AD013E8038CEEB120DEEBCE94A06960A05B778C13424AE1EA93C4` |

The forward page VTEX path was also rendered at 640x360 with validation on and
exits 0 (SHA-256 `4795DEF4679277AB88F8A8B2A852FBD19E83CFB4DDEBB457A536A615A0C094EE`).
The VTEX page image is not expected to be byte-identical to the flat VTEX
image: the page positions/UVs are quantized. The GPU parity test above isolates
that difference on one cull set and reports albedo max 1 LSB, normal dot 1.0,
material max 0, depth max 0 and velocity max 5.96e-8.

## 7. Limits

- **Root pages still pin every single-LOD page.** The sample meshes are
  single-LOD, so eviction is exercised by the multi-LOD tests, not the capture.
- **No relative encoding or fixups.** A page blob is absolute and independent.
- **CPU-driven residency.** There is no GPU request buffer; requests still come
  from the CPU cut/camera.
- **Forward and deferred page draws only.** The forward path keeps its existing
  page pipeline and adds the SKINNING module for a skinned item that passes the
  skin gates. The deferred `gbuffer` path selects page geometry for opaque items,
  plus alpha-masked items once the page ALPHA_MASK module compiled for their
  static/skinned class, and a VTEX item additionally needs the deferred page VTEX
  module for its static/skinned class and a valid runtime descriptor. A skinned
  cutout pairs the SKINNING page vertex module with the same cutout fragment
  module, so it needs its own pipeline; combined ALPHA_MASK+VIRTUAL_TEXTURE,
  bindless materials, GPU skin-cache items, toon/lobe/transmission materials and
  a missing/unusable geometry tier keep the flat indexed draw. `--umbra` VTEX
  items also keep the flat VTEX draw because the page VTEX family uses the
  ordinary shadow receiver. `--strata-sw-gbuffer` owns the GBuffer and never
  mixes with the page draw.
- **The software visibility page bridge still emits static triangles.** The
  `--strata-sw-gbuffer` resolve consumes page geometry through
  `strata_sw_append_geometry_pages()`, which does not read the new skin stream;
  a skinned caller must keep building `StrataSwTriangle` records from its
  bind-pose vertex stream and flagging them `kStrataSwTriangleSkinned`. The
  forward and deferred page draws are the shipped skin consumers. Closing: feed
  the page skin records into the visibility bridge and its compact skin table.
- **Page skinning has no previous palette.** The page vertex stage follows
  `pbr_skinned.vert`: one live palette, previous world from
  `material.prev_model` applied to the current skinned position. Bone motion
  therefore appears as a mesh transform change, not as a second palette. The
  software visibility path can carry an explicit previous palette; the page
  path does not yet. Closing: a second palette binding or a per-item previous
  palette stream.
- **Repair is flat.** `--strata-hzb` main cull emits the page draw; the
  current-frame repair draw uses the frozen flat per-cluster list over source
  `.kmesh` ranges. The two lists are disjoint, so no cluster is drawn twice and
  no page draw is replaced by source geometry inside the same pixel.
- **Per-cull slot pool.** The sample still creates one culler per draw item;
  each has its own geometry pool and budget. A mesh-level shared pool is the
  next scaling step.
- **Skinned page culling uses bind-pose cluster bounds.** The cut reads the
  cluster spheres built from the bind pose; there is no per-frame skinned
  bound, so a strongly deformed item can be rejected at the frustum edge while
  its animated vertices would still be visible. The sample expands the item
  AABB for its own CPU cull, but the per-cluster Strata cut is still bind-pose.
  Closing: a conservative whole-instance skinned sphere per draw (matching the
  reference engines' "use the whole instance bounds for skinned" rule) or
  per-frame bounds refresh.
- **Tangent basis is derived.** Only handedness is stored, so normal-mapped
  detail can differ slightly from the authored tangent, as the 0.0477% pixel
  difference shows. A skinned page adds weight quantization on the same order.

## 8. Sources read

Two-room split: used. The implementer read behavior contracts from the Room A
notes and the read-only reference tree, then wrote independent code. No
reference identifiers, shader text, comments or byte layout was copied.

### 8.1 Reference tree (read-only)

| Path:line | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteDataDecode.ush:65-104` | page header carries cluster count, index offset and bits per index; decode info is a separate page-relative offset |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteDataDecode.ush:499-539` | cluster unpack pulls index offset and bits-per-index from packed cluster records |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteDataDecode.ush:649-...` | page header is unpacked once per page before cluster decode |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteStreaming.ush:9-46` | streaming request carries a resource/page-range key and priority; count lives in the first record |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/NaniteSceneProxy.h:178-207,427-457` | resource mesh info and Nanite's custom LOD streaming contract. The `.cpp` named in the brief is not present in this read-only tree; only the public header is. |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/meshletcodec.cpp:108-197` | meshlet triangle/vertex encode shape; used only to understand index-width and bounded decode, not copied |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/meshletcodec.cpp:324-371` | explicit decode bounds checks before writing vertices/triangles; informed the "reject, never draw garbage" rule |
| `resources/o3de/Gems/Atom/RPI/Code/Source/RPI.Reflect/Model/ModelAsset.cpp:260-268` | a model mesh exposes a separate position buffer view and index buffer view; geometry and index buffers have independent lifetimes |
| `resources/WickedEngine/WickedEngine/shaders/objectHF_mesh_shading.hlsli:23-55` | cluster LOD selection keeps a crack-free cut by choosing one level per cluster group; used only to confirm the cull cut is a level decision, not copied |
| `resources/WickedEngine/WickedEngine/shaders/meshlet_prepareCS.hlsl:18-60` | per-instance meshlet prepare writes a compact visible list and an atomic global offset; informed the "visible list + one indirect record" split |
| `resources/WickedEngine/WickedEngine/wiRenderer.cpp:5446-5475` | meshlet prepare is a compute pass before the geometry pass and hands the GPU a shader-visible buffer |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/Pipeline/Deferred/VisibilityBuffer.azsli:1-13` | a deferred pass carries mesh/triangle/front-face identity plus barycentrics; the material attributes are reconstructed after the visibility raster |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/Pipeline/Deferred/DeferredPassVertexData.azsli:91-100` | the deferred pass is a fullscreen triangle and reconstructs vertex data rather than binding a mesh vertex stream |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:1015-1038` | deferred-style outputs are separate normal/roughness and motion-vector channels, not a single lit colour |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:3112-3122` | normal/roughness packing and the per-instance static/dynamic bit; used only to check that the roughness channel is the material factor |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:3198-3205` | motion vector is previous UV minus current UV after jitter removal; matches the `0.5 * (ndc - prev_ndc) * (1, -1)` form used here |
| `resources/WickedEngine/WickedEngine/shaders/objectHF_mesh_shading.hlsli:41-42` | skinned/soft-body geometry deforms away from the simplified bind pose, so it always uses full-detail clusters; informed the decision to keep the page cut on bind-pose clusters and not claim a skinned LOD bound |
| `resources/WickedEngine/WickedEngine/shaders/objectHF_mesh_shading.hlsli:105-115` | a skinned object takes the whole-instance cull sphere because per-meshlet skinned transforms are not computed; informed the conservative skinned cut caveat |
| `resources/WickedEngine/WickedEngine/shaders/skinningCS.hlsl:126-172` | per-vertex joint/weight decode, weighted matrix accumulation for position/normal/tangent, and the `weisum < 1` early-out; used only to compare blend shape, not copied |
| `resources/godot/servers/rendering/renderer_rd/shaders/skeleton.glsl:158-175` | two u16 joints per word plus `unpackUnorm2x16` weights and a weighted `mat4` sum; confirmed a compact u16-joint/unorm-weight stream is a normal shipping layout |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/SkinnedMesh/LinearSkinningCS.azsl:95-131` | paired 16-bit joint ids, separate float weights, weighted bone matrices, and inverse-transpose normal handling; used only as a behavior contract |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/SkinnedMesh/LinearSkinningPassSRG.azsli:30-39` | skin indices, weights and the bone transform array are separate per-draw streams; informed keeping joints and weights explicit in the page record |
| `resources/VulkanEngine_Izana/Renderer/shaders/mesh.vert:15-36` | checked: its mesh vertex stage is static only (model/normal/UV/color, no joint stream), so no page-skin behavior was taken from it |
| `resources/VulkanEngine_Izana/Renderer/shaders/mesh.frag:5-21` | checked: that engine's opaque pass is forward with an alpha-mask branch, so no deferred GBuffer convention was taken from it |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapArray.h:70-86` | a virtual texture is defined by page size, level-0 page dimensions, max mip levels and a physical page address; used to confirm a page table/atlas split is a normal shipping VT contract |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VirtualShadowMaps/VirtualShadowMapCacheManager.h:43-88` | a cache entry carries page-space location, projection data and HZB view parameters; informed leaving page requests and feedback on the shared runtime rather than a page-format copy |
| `resources/o3de/Gems/Atom/RHI/Code/Include/Atom/RHI/StreamingImagePool.h:30-44,90-100` | tail-mip slices form the baseline resident set and expansion/trimming move mip levels in and out; used to check the packed-tail preload rule |
| `resources/WickedEngine/WickedEngine/shaders/meshlet_prepareCS.hlsl:13-60` | a prepare pass compacts visible meshlets with an atomic global offset and stores per-instance/meshlet offsets; informed the visible-list plus single indirect record split |
| `resources/WickedEngine/WickedEngine/shaders/objectHF_mesh_shading.hlsli:25-115` | one cluster-LOD cut per group stays crack-free and skinned geometry uses the whole-instance bounds; already the basis for the page cut and skinned cull caveats |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/Pipeline/Deferred/VisibilityBuffer.azsli:3-12,44-47` | the deferred visibility buffer stores mesh/triangle identity, front face and barycentrics; used only to confirm the GBuffer page path must write the same material contract as the flat draw |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/Pipeline/Deferred/DeferredPassVertexData.azsli:97-175` | the deferred pass reconstructs world and local position rather than binding a mesh vertex stream; checked against the page vertex stage's reconstructed position |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:1016-1037,3113-3122` | deferred-style outputs are separate normal/roughness and motion-vector channels; used to confirm the page material channel convention |
| `resources/VulkanEngine_Izana/Renderer/shaders/mesh.vert:15-36` | static vertex stage writes world position, inverse-transpose normal, UV and material index; checked that the flat reference and page stage agree on those varyings |
| `resources/UnrealEngine/Engine/Shaders/Private/MaterialTemplate.ush` | 1941-1952 | `MaterialFloat MaterialClip(MaterialFloat Value, MaterialFloat Threshold) { #if ALLOW_CLIP && PIXELSHADER clip(Value - Threshold); #endif return Value; }` | the clip helper only *executes* the discard in a pixel shader and compiles to a pass-through elsewhere; the alpha test therefore belongs to the fragment module, so a skinned page draw can reuse the same cutout module |
| `resources/UnrealEngine/Engine/Shaders/Private/MaterialTemplate.ush` | 3824-3829 | `// This is the clip value constant that is defined in the material (range 0..1)` `half GetMaterialOpacityMaskClipValue()` | the opacity-mask clip value is a material constant in the 0..1 range, so the alpha cutoff travels with the material and the paged cutout must read the same cutoff as the flat cutout |
| `resources/UnrealEngine/Engine/Shaders/Private/MaterialTemplate.ush` | 4560-4575 | `float OriginalMask = GetMaterialMaskInputRaw(PixelMaterialInputs);` `float MaskClip = GetMaterialOpacityMaskClipValue();` … `clip(OriginalMask - MaskClip);` | the coverage path compares the sampled mask against the clip value per pixel and clips the difference; the cutout decision is per pixel and independent of how the vertex was produced |
| `resources/WickedEngine/WickedEngine/shaders/shadingHF.hlsli` | 577-586 | `// Without Temporal AA and MSAA, regular alpha test behaviour will be used:` `const half cutout_pattern = dither(svposition.xy) - dithering;` … `alpha -= alphaTest;` | the alpha test is applied in the fragment stage after the screen-space dither and is independent of the vertex stage; informed pairing one cutout fragment module with the static and the skinned page vertex modules |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl` | 1346-1360, 2980-2992 | `#ifdef ALPHA_SCISSOR_USED` `#ifdef MODE_RENDER_MATERIAL` `if (alpha < alpha_scissor_threshold) { alpha = 0.0; }` `#else` `if (alpha < alpha_scissor_threshold) { discard; }` `#endif` | the alpha scissor discards per pixel in the fragment stage in both the depth-only and the forward path; confirmed the same cutout fragment module can serve a skinned and a static vertex source |

### 8.2 Our contracts

| Path:line | Fact |
|---|---|
| `engine/asset/include/whale/asset/StrataFormat.h:20-31` | `.kstrata` major/minor and the v2 recook rule |
| `engine/asset/include/whale/asset/StrataFormat.h:77-160` | 128-byte page record, 96-byte blob header, 80-byte directory record, page flags |
| `engine/asset/include/whale/asset/StrataFormat.h:240-260` | blob-size, CPU vertex decode and page decode declarations |
| `engine/asset/src/Strata.cpp:468-600` | deterministic page geometry build: unique vertices, quantization choice, index width, bounds/UV ranges, hashes |
| `engine/asset/src/StrataFormat.cpp:239-270` | geometry section placement and file tail |
| `engine/asset/src/StrataFormat.cpp:703-820` | blob size, CPU vertex decode and full page decode |
| `engine/renderer/strata/StrataPageTable.cpp:55-120` | combined slot cost, geometry stride, root pinning |
| `engine/renderer/strata/StrataPageTable.cpp:160-215,480-495` | resize and stats use combined slot bytes |
| `engine/renderer/strata/StrataPageStreamer.cpp:25-80` | geometry pool and per-cluster index-base buffer allocation |
| `engine/renderer/strata/StrataPageStreamer.cpp:130-225` | both payloads copied through the same staging ring |
| `engine/renderer/strata/StrataCuller.cpp:180-270` | shared set-7 layout, geometry args pipeline, geometry enable gates |
| `engine/renderer/strata/StrataCuller.cpp:380-420` | finalize dispatch after the cull |
| `shaders/glsl/strata_geometry.vert:102-205` | page lookup, index fetch, vertex decode and the degenerate miss guard |
| `shaders/glsl/strata_geometry_args.comp:1-25` | visible count to one instanced draw record |
| `shaders/glsl/strata_geometry_decode.comp:1-90` | CPU/GPU decode parity reference |
| `engine/renderer/strata/StrataPageDraw.h` | shared forward/deferred page capability check, skin stream/palette gates and the material-representability mask |
| `samples/pbr/main.cpp` (deferred GBuffer pipeline and draw) | deferred page pipeline layout, set-7 bind, skinned page pipelines, push constants and the flat fallback |
| `tests/unit/renderer/test_strata_pages_gpu.cpp` (page GBuffer parity) | GPU readback oracle for the same cull set, skinned palette parity, fallback and no-geometry product cases |
| `samples/pbr/main.cpp` (flags, page pipeline, opaque draw) | `--strata-geometry-pages`, `--strata-geometry-budget`, set 7 bind and `draw_indirect` |
| `engine/asset/include/whale/asset/StrataFormat.h` (`kStrataGeometryFlagSkinned`, `StrataDecodedSkin`, `decode_strata_skin`) | skin flag, 12-byte record contract and CPU decode |
| `engine/asset/src/Strata.cpp` (`encode_strata_skin`, `finalize_strata_geometry`) | largest-remainder weight quantization, joint validation and skin-section placement |
| `engine/asset/src/StrataFormat.cpp` (blob validation and `decode_strata_skin`) | skin offset/flag/hash checks, joint-bound rejection and CPU decode |
| `shaders/glsl/strata_geometry.vert` (`SKINNING`) | page skin fetch, zero-weight bind-pose fallback and the shared palette blend |
| `tests/unit/asset/test_strata.cpp` (skin round-trip and byte-identity) | static byte identity, quantization bounds, zero-weight fallback and joint rejection |
| `tests/unit/renderer/test_strata_deferred.cpp` (capability matrix) | positive skinned page case plus no-stream/no-pipeline/no-palette/skin-cache fallbacks, plus the forward/deferred VTEX page and missing-pipeline/descriptor cases |
| `engine/renderer/strata/StrataPageDraw.h` (`page_vtex_pipeline_ready`, `vtex_descriptor_valid`) | shared VTEX page gates; a missing entry names the reason and keeps the flat VTEX draw |
| `samples/pbr/main.cpp` (page VTEX libraries and GBuffer permutations) | static/skinned `pbr_vtex` forward libraries at set 4, static/skinned `gbuffer_vtex` deferred pipelines at set 2, set-7 geometry bind, VTEX page count |
| `tests/unit/renderer/test_strata_pages_gpu.cpp` (`strata_gpu_page_vtex_deferred_gbuffer_matches_flat_draw`) | real `.kvtex` product, feedback-driven mip 0/mip 1/tail residency, page-vs-flat GBuffer readback |

Clean-room policy and naming: `docs/design/clean-room-policy.md:13-27`
(no copied layouts, two-room split, provenance log, no UE names) and
`docs/design/naming.md:22-27` (virtual geometry is **Strata**, flags
`--strata*`). Names introduced here (`geometry page`, `geometry stride`,
`page-local index base`, `cluster page hit`) are ours.
