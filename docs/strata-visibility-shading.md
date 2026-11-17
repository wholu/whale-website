---
title: "Strata visibility shading"
---
# Strata visibility shading

Status: implemented, experimental. Owner: renderer. Last updated: 2026-11-06.
Scope: resolve the Strata software-raster visibility buffer into the existing deferred GBuffer,
then light it with the unchanged `deferred.lighting` pass. The `--strata-sw` debug preview
remains available but is no longer the only consumer of the visibility result.

The visibility target and its CPU raster are defined in `docs/strata-sw.md`. This document adds
the missing stage between that target and deferred lighting:

```text
StrataSwPass::record()
    clear -> depth raster -> id raster -> visibility (depth24 | triangle id)
StrataSwPass::record_gbuffer()
    fullscreen fragment pass: key -> triangle record -> attributes -> GBuffer + gl_FragDepth
DeferredLightingPass::add_to_graph()
    unchanged lighting shader reads albedo/normal/material/depth
```

There is one Strata rasterizer, one visibility target and one deferred lighting pipeline. The new
work is a resolve consumer, not a second deferred path.

## 1. What ships

| Piece | File | Role |
|---|---|---|
| Attribute record | `engine/renderer/strata/StrataSwRaster.h` | per-triangle positions, previous positions, normals, tangents, UVs, cluster and material id |
| Material table | `engine/renderer/strata/StrataSwRaster.h` | base colour, metallic/roughness constants, UV transform, albedo/normal/ORM texture slots |
| Texture mirror | `engine/renderer/strata/StrataSwRaster.{h,cpp}` | RGBA8 CPU payload plus deterministic bilinear sampling for the oracle |
| CPU resolve | `engine/renderer/strata/StrataSwRaster.cpp` | visibility key -> perspective-correct attributes -> GBuffer pixels, textures and velocity |
| Page decoder bridge | `engine/renderer/strata/StrataSwRaster.cpp` | quantized geometry pages -> StrataSwTriangle records, optional previous model |
| Skin/WPO vertex stage | `shaders/glsl/strata_sw_raster.comp`, `StrataSwRaster.cpp` | per-corner linear-blend skin, previous palette, world-space offset, resolved clip positions |
| Palette table | `engine/renderer/strata/StrataSwPass.{h,cpp}` | bounded current/previous palette upload, referenced by index from each triangle |
| GPU resolve | `shaders/glsl/strata_sw_gbuffer.{vert,frag}` | fullscreen MRT + gl_FragDepth, sampled material array, motion vectors |
| Untextured permutation | `shaders/glsl/strata_sw_gbuffer.frag` (`-DSTRATA_SW_TEXTURED=0`) | constant-factor resolve for devices without descriptor indexing |
| Pass owner | `engine/renderer/strata/StrataSwPass.{h,cpp}` | per-slot resolve descriptors, texture upload, material table, pipeline |
| Sample gate | `samples/pbr/main.cpp` | `--strata-sw-gbuffer`, `--strata-sw-ab`, textured A/B fixture |
| Tests | `tests/unit/renderer/test_strata_sw.cpp` | key/attribute, textured parity, velocity, fallback, page decode, GPU parity, capture |

`desc.gbuffer` is off by default. The preview-only path does not read the new shader modules and
the existing `--strata-sw` behaviour is unchanged. Texture upload is opt-in through
`StrataSwPass::set_textures()`; without it the resolve uses the material constants.

## 2. Visibility key to triangle

The GPU keeps two `R32_UINT` buffers per frame slot. On readback and in the resolve they form
the same 64-bit key as the CPU reference:

```text
depth24  = high 32 bits
triangle = low  32 bits, 1-based; 0 is empty
```

The resolve reads the key at the pixel centre, then:

1. `triangle == 0` -> empty pixel.
2. `triangle > triangle_count` -> missing-triangle fallback.
3. otherwise the record is `triangles[triangle - 1]`.

No resolve path trusts the depth half to select a record. The id half is authoritative, so a
corrupt or stale depth cannot fabricate an index. The triangle record is now 256 bytes:

```text
vec4 p0, p1, p2;        // clip-space positions, w included
vec4 n0, n1, n2;        // world normal (bind-space for a Skinned triangle)
vec4 t0, t1, t2;        // world tangent xyz + handedness w (bind-space for a Skinned triangle)
vec4 uv0, uv1, uv2;     // texture coordinates
vec4 prev_p0, prev_p1, prev_p2; // previous-frame clip positions for velocity
uvec4 meta;             // cluster, RGB8 debug colour, flags, material id
```

`StrataSwPass::set_triangles()` transforms positions by the caller's view-projection and bakes
previous clip positions from `prev_view_projection` (and the triangle's previous position when
flagged). For a static triangle, normals and tangents are already in world space because the page
bridge applies the model and inverse-transpose normal matrix before upload; a Skinned triangle
uploads bind-space attributes and the GBuffer resolve deforms them through the palette (§2.1).
`gbuffer.frag` and the visibility resolve therefore consume the same attribute convention.

A second record carries the optional vertex-stage data. Its per-triangle ceiling is 432 bytes:

```text
vec4 bind_p[3];        // current vertex position per corner (world, or bind space if skinned)
vec4 prev_bind_p[3];   // previous-frame vertex position per corner, same space as bind_p
vec4 joints[3];        // four joint indices per corner
vec4 weights[3];       // four blend weights per corner
vec4 wpo;              // current uniform world-space position offset
vec4 prev_wpo;         // previous-frame uniform world-space position offset
vec4 wpo_corner[3];    // current per-corner addition to wpo (affine WPO field)
vec4 prev_wpo_corner[3]; // previous per-corner addition to prev_wpo
uvec4 meta;            // current palette, previous palette, triangle flags, reserved
vec4 clip_p[3];        // raster output: current clip position
vec4 prev_clip_p[3];   // raster output: previous clip position
```

The existing 256-byte `TriangleRecord` is unchanged, so a static triangle's bytes are identical to
before. The 432-byte table is compact: one record per triangle that sets
`kStrataSwTriangleSkinned` or `kStrataSwTriangleWorldPositionOffset`, assigned in submission
order. A parallel u32 side table has one entry per submitted triangle and stores the compact slot,
or `0xFFFFFFFF` for a static triangle. A fully static scene uploads one dummy skin record and one
never-read sentinel index entry instead. A static triangle never reads the side table or the skin
table; a missing or out-of-range slot is treated as static and falls back to the record's baked
bind positions, matching `strata_sw_resolve_skin_record()`, so the shader never indexes outside
the table. The raster's depth dispatch writes `clip_p`/`prev_clip_p` into the positional triangle's
compact slot (lane 0 of the workgroup); the id dispatch and the fragment resolve read that slot.
Static triangles take the old arithmetic exactly and read the baked `TriangleRecord` clip values
bit-for-bit.

### 2.1 Skinning, WPO and previous positions

The palette table is a storage buffer with two leading `mat4` frame matrices (current and previous
view-projection) followed by at most `kStrataSwMaxSkinPalettes = 64` palettes. A palette is always
`kStrataSwMaxSkinBones = 128` matrices wide and is padded with identity on upload, matching the
mesh path's set-1 palette. A triangle stores palette indices, never a palette copy.

Rules (identical in `strata_sw_skin_position()` and `strata_sw_raster.comp`):

| Case | Current position | Previous position |
|---|---|---|
| no skin, no WPO | `position[corner]` | `prev_position[corner]` when `PreviousPosition` is flagged and a previous view was supplied, else current |
| no skin, WPO | `position[corner] + wpo` | `prev_position[corner] + prev_wpo` when `PreviousPosition` is flagged and a previous view was supplied, else current |
| skinned | `sum_i w_i * palette_current[joint_i] * position` then `+ wpo` | `sum_i w_i * palette_previous[joint_i] * prev_position` then `+ prev_wpo` when `PreviousPosition` is flagged and a previous view was supplied; else current. A missing previous index reuses the current palette |

The blend is the mesh path's `whale_skin_matrix()` form: `ivec4(joints + 0.5)` clamped to `[0, 127]`
and accumulated in x, y, z, w order without renormalisation. Entries past a palette's live
`bone_count` read identity. A present palette with `bone_count == 0` is therefore an all-identity
blend: the vertex is scaled by the imported weight sum, matching the mesh path's padded set-1
palette. A missing or out-of-range palette leaves the vertex position unchanged (plus WPO), so the
fallback is the static path, never garbage. `prev_skin_palette = kStrataSwNoSkinPalette` reuses the
current palette, which is what `pbr.vert` does (it has one live palette per draw and derives
previous world from `prev_model`). `prev_position` is in the same space as `position`: world for a
static triangle, bind space for a skinned one.

WPO is applied after skinning in world space, before the view-projection. It has a uniform part
(`wpo_offset`) and a per-corner addition (`wpo_corner[3]`); the sample writes the same offset to
every triangle of the item, which is the per-item case. Static triangles ignore both unless
`kStrataSwTriangleWorldPositionOffset` is set. The previous offset is read only when
`kStrataSwTrianglePreviousPosition` is also set. The attribute stage reconstructs the triangle's
deformation gradient from the three deformed corners (§2.1), so a linear WPO field bends the normal
and tangent exactly on that triangle; a constant WPO is a translation and leaves them unchanged.

#### Skinned normals and tangents

A positional triangle's record normals/tangents are bind-space (WPO-only attributes are already
world-space). The GBuffer resolve derives one triangle-space deformation gradient `J` from the three
bind corners `b_i` and the three deformed corners `d_i = skin(b_i) + wpo_i`:

* `J * (b_1 - b_0) = d_1 - d_0` and `J * (b_2 - b_0) = d_2 - d_0`;
* the third axis is the deformed plane normal, so `J` also carries a mirroring winding flip.

`J` is the exact affine map for a single bone or an identical per-corner blend (`J == A`), and it is
the exact piecewise-linear surface tangent when the per-corner influences or WPO samples differ.
For a higher-frequency field it is the first-order (affine) approximation over the triangle: the
three vertices are matched exactly and the interior error is the deviation of the field from its
linear interpolant. The CPU mirror is `strata_sw_skin_normal()`/`strata_sw_skin_tangent()`; the
fragment helpers are `deform_normal()`/`deform_tangent()`/`triangle_jacobian()` in
`strata_sw_gbuffer.frag`.

| Attribute | Rule |
|---|---|
| normal | `normalize(cofactor(J) * bind_normal)`. `cofactor(J) = det(J) * inverse-transpose(J)`; for a rigid bone this is exactly the rotation, matching `pbr.vert`'s `mat3(skin) * in_normal`. For non-uniform scale it is the inverse-transpose direction that keeps the normal perpendicular to the deformed surface. The determinant is not divided out, which keeps the cofactor finite at a singular basis and carries the winding flip of a mirroring deformation |
| tangent | `normalize(J * bind_tangent)`, because a tangent follows the surface parameter gradient. For a uniform basis this is exactly `pbr.vert`'s `mat3(skin) * in_tangent.xyz`; for differing per-corner influences it is the triangle-consistent affine tangent. The imported handedness `w` is copied unchanged, exactly like `pbr.vert` |
| degenerate | a non-finite/collinear triangle falls back to the per-corner blended basis, then to the normalized bind normal/tangent, then `(0, 0, 1)`/orthogonal-tangent; no path produces NaN |
| previous frame | the CPU helper accepts the previous palette and previous WPO corners (same selection as positions). The GBuffer stores one normal, like `pbr.vert`'s single `v_normal`, so it shades the current frame only |

A static triangle returns the recorded world-space bytes unchanged, so the static path stays
byte-identical. A constant WPO is a translation, so its gradient is the identity and the recorded
bytes are also final. The A/B fixture's two bone matrices are translations and its WPO is constant,
so its normals are unchanged on both the mesh and visibility paths; rotating-skin and per-corner-WPO
coverage comes from the unit tests in §7. The pass binds the same padded palette table to the
fragment stage at set 0 binding 7 and adds the live palette count to the GBuffer push constants;
neither the 256-byte triangle record nor the 432-byte skin record changes after upload. With a
non-uniform or sheared basis the GBuffer's stated `B = cross(N, T) * w` reconstruction is the same
orthonormal reconstruction `pbr.frag` uses, not the exact transformed bitangent; the normal channel
itself is the documented inverse-transpose direction.

The bounded upload and capacity are deliberately small: 64 palettes × 128 matrices × 64 B = 512 KiB
at 64 B per `Mat4`, plus 128 B of frame matrices. Exceeding 64 palettes is rejected and leaves the
previous table live. `set_skin_palettes({})` installs one identity palette and sets the count to 0;
a triangle that names a palette then falls back to its bind pose.

## 3. Quantized geometry pages

`strata_sw_append_geometry_pages()` is the bridge from cooked pages to software triangles:

1. `asset::decode_strata_geometry_page()` decodes positions, octahedral normals, UVs and tangent
   sign through the existing CPU decoder.
2. The page header's `index_offset`/`index_width` and the asset's per-cluster index base are used
   to read page-local indices.
3. Every source triangle becomes one `StrataSwTriangle`; `material_id` is the cluster's
   `material_index`.
4. Positions use the model matrix; normals use `inverse-transpose(model)`; tangents use the model
   direction; UVs and handedness are the decoded page values.
5. A caller that supplies `prev_model` gets per-corner previous world positions; the resolve turns
   them into motion vectors. A null `prev_model` marks the primitive static.
6. An index outside the page's vertex count is skipped and counted; a structurally invalid page
   fails the call with an error string. The destination vector is built locally and appended only
   after every requested page succeeds, so a later-page failure leaves the caller's list unchanged
   (nothing is drawn from a partially decoded request). `stats` still reports the pages completed
   before the failure; `missing_pages` counts an out-of-range page id.

The quantized page format now carries an optional per-vertex joint/weight stream
(`docs/strata-geometry-pages.md` §3.2), but the software visibility bridge
`strata_sw_append_geometry_pages()` still emits static triangles: it does not
read that section. A skinned caller must build `StrataSwTriangle` records from
its bind-pose vertex stream directly and set `kStrataSwTriangleSkinned`; the
sample's `--strata-sw-skin` fixture does that. The forward and deferred Instanced
page draws are the shipped consumers of the page skin stream; the software
visibility path and the mesh page draw share the raster, resolve, material and
velocity rules but not the page joint decode yet. Closing: feed the page skin
records into the bridge's compact skin table (known-gaps).

The sample A/B fixture cooks one grid + floor mesh, builds its Strata pages, and then decodes
those pages for the visibility path. The mesh path draws the same source vertices/indices. The
test `strata_sw_geometry_pages_decode_into_the_visibility_resolve` verifies the page path and the
documented decode bounds in `docs/strata-geometry-pages.md`.

## 4. GBuffer rules

The resolve writes exactly the channels defined in
`engine/renderer/include/whale/renderer/GBuffer.h`:

| Attachment | Rule |
|---|---|
| `gbuffer_albedo` (RGBA8 sRGB) | `base_color * albedo_texture` (sRGB-sampled), alpha = product |
| `gbuffer_normal` (RGBA16F) | interpolated world normal (skinned triangles deform each bind-space corner first), optionally perturbed by the tangent-space normal map; alpha = 1 front / 0 back |
| `gbuffer_material` (RGBA8 UNORM) | R roughness, G metallic, B AO, A packed flags / 255 |
| `gbuffer_velocity` (RG16F) | per-corner `0.5 * (ndc - prev_ndc) * (1, -1)`, perspective-correct interpolated |
| `gbuffer_depth` (D32) | 24-bit visibility depth / 16777215 |

Barycentrics are reconstructed from the record's clip positions with the same screen mapping as
the raster. They are made perspective-correct with clip `w`:

```text
lambda_i = (b_i / w_i) / sum_j (b_j / w_j)
```

A winner pixel whose centre lies outside the triangle can only be the documented centroid
fallback; it uses `(1/3, 1/3, 1/3)` and increments `stats.subpixel`. A pixel inside uses the
exact screen barycentrics.

### 4.1 Texture rules

The material record carries the UV transform, the normal scale/occlusion strength and one slot per
channel: albedo, normal, ORM. Slots come from the material id, never from the triangle id:

```text
slot = material.textures[channel]
valid = slot != 0xFFFFFFFF && slot < bound_slots
```

On the GPU, `StrataSwPass::set_textures()` uploads the RGBA8 payloads and returns descriptor-array
slots (slot 0 is the internal 1x1 fallback). Each call replaces the previous table, so repeated
setup calls cannot exhaust the 15 usable slots. The replacement is validated before anything is
swapped: an over-capacity table, an invalid payload or a failed upload returns false with the
previous textures and descriptor sets still active. On the CPU the same fields are indices into the
`StrataSwTexture` span handed to `strata_sw_resolve_gbuffer_cpu()`.

Sampling matches `gbuffer.frag`:

| Channel | Format | Rule |
|---|---|---|
| albedo | `Rgba8Srgb` | `base_color * texture(uv * uv_transform.zw + uv_transform.xy)`; RGB is decoded by the sampler |
| normal | `Rgba8Unorm` | tangent-space `rgb * 2 - 1`, `xy *= normal_scale`, `z = sqrt(max(1 - x² - y², 0))`, `N = normalize(T, B, N) * n` |
| ORM | `Rgba8Unorm` | R = AO, G = roughness, B = metallic; `roughness = saturate(params.y * orm.g)`, `metallic = saturate(params.x * orm.b)`, `ao = saturate(1 + occlusion_strength * (orm.r - 1))` when the occlusion bit is set |

The tangent basis is built from the interpolated record tangent (a skinned triangle's tangent is
deformed by `A` per corner before interpolation, §2.1). A degenerate tangent falls back
to the orthogonal axis used by `gbuffer.frag`; `B = cross(N, T) * (handedness < 0 ? -1 : 1)`. A
double-sided backface flips `N` and `T` *before* the TBN is assembled, so the normal map keeps its
orientation relative to the visible side. A material only perturbs the normal when it sets the
normal-map bit, matching `gbuffer.frag`; a flat map is ignored.

The CPU oracle samples bilinearly at mip 0 with repeat addressing, decoding each sRGB texel to
linear before filtering (Vulkan's Texel Decode -> Texel Filtering order). The GPU uses the pass
sampler: linear, repeat, mipmapped. The A/B
fixture keeps UVs inside `[0, 1]` at magnification, so both select mip 0 and the same texels.
Minified or wrapped UVs can differ by the sampler's mip/wrap choice; that is a property of the
CPU oracle, not of the GBuffer contract.

### 4.2 Velocity

`StrataSwPass::set_triangles()` takes the current and previous view-projection and stores them in
the palette table's frame header. During the depth dispatch, the raster's vertex stage resolves the
current and previous world positions per corner (`strata_sw_skin_position()` rules in §2.1) and
forms both `clip = view_projection * world` and `prev_clip = prev_view_projection * prev_world`,
then stores them in the skin record. The fragment resolve reads those resolved clip positions; it
does not recompute the vertex stage. For a static triangle `prev_world` is the flagged
`prev_position` or the current position; the page bridge fills `prev_position` from an optional
`prev_model`. For a skinned triangle it skins the previous vertex position through the previous
palette; for WPO it adds the previous offset. If no previous view is supplied, the upload collapses
the previous vertex position, palette and WPO to the current values, so the stored `prev_clip`
equals `clip` exactly. When a previous view *is* supplied but `PreviousPosition` is clear, the
upload collapses only the previous vertex/palette/WPO; the previous view-projection remains, so a
positional (skinned or WPO) triangle reports camera-only motion instead of a hard zero. The
`strata_sw_gpu_positional_camera_motion_matches_cpu` test pins that case. The shader then writes the
same quantity as `pbr.vert`:

```text
velocity_i = 0.5 * (ndc_i - prev_ndc_i) * (1, -1)
velocity   = lambda_0 * velocity_0 + lambda_1 * velocity_1 + lambda_2 * velocity_2
```

`pbr.vert` computes the velocity per vertex and the rasteriser interpolates it with the same
perspective weights, so a moving static primitive and/or moving camera produces the same RG16F
value on both paths. For a skinned item, passing a previous palette captures bone motion that
`pbr.vert`'s single live palette cannot; passing no previous index reuses the current palette and
reproduces the mesh path's convention. The A/B fixture uses a static pose and a constant WPO, so
both paths write zero velocity and the image comparison isolates the position stage.

The chosen approximation: current NDC comes from the view-projection the visibility raster used,
not from the camera's separate unjittered matrix. When TAA jitter is active the mesh path subtracts
it from the current NDC, so the visibility velocity differs by the jitter delta (sub-pixel). Pass
the unjittered matrix as `view_projection` when jitter is enabled, or accept the delta. Previous
positions are baked at upload time; there is no previous-frame visibility/transform buffer yet, so
a primitive whose transform changes after `set_triangles()` keeps the velocity it was uploaded
with.

### 4.3 Fallbacks (never garbage)

| Case | Result | Counter |
|---|---|---|
| empty key (`triangle == 0`) | all channels zero, depth 1.0; GPU discards, leaving the pass clear | `stats.empty` |
| unknown triangle id | same cleared values; no record read | `stats.missing_triangle` |
| invalid/degenerate projected triangle | same cleared values | `stats.missing_triangle` |
| material id outside the table | white base, metallic 0, roughness 1, AO 1, flags 0 | `stats.missing_material` |
| non-finite clip position | same cleared values | `stats.missing_triangle` |
| subpixel winner | centroid attributes | `stats.subpixel` |
| double-sided backface | normal/tangent flipped | `stats.backface` |
| albedo slot absent/out of range | constant base colour | `stats.missing_albedo` |
| normal slot absent/out of range while the normal-map bit is set | geometry normal | `stats.missing_normal` |
| ORM slot absent/out of range | constant roughness/metallic (`params.y`/`params.x`); AO stays 1.0, matching the white ORM fallback. `params.z` is not read | `stats.missing_orm` |
| skin flag set but palette index absent/out of range | vertex position (plus WPO); static-equivalent | none |
| skin palette present with `bone_count == 0` | identity blend scaled by the weight sum, then WPO | none |
| joint index past the live bone count | that influence reads identity | none |
| previous palette absent | reuses the current palette | none |
| `PreviousPosition` set but no previous view supplied | previous frame equals the current one, so velocity is zero | none |

Counters are per covered pixel on the CPU. The GPU does not increment them; it takes the same
branch, and the CPU/GPU parity tests pin the sampled values. A valid texture sample increments
`stats.textured` once per pixel.

On the GPU, an empty key, an unknown/out-of-range triangle id and an invalid, degenerate or
non-finite projection `discard`: the four colour targets and depth keep the graph clear values
(depth 1.0), so the lighting pass treats those pixels as sky. A material id outside the table is
**not** a discard: it resolves the documented default (white base, metallic 0, roughness 1, AO 1,
flags 0). An absent or out-of-range texture channel is also not a discard: it resolves the material
constants (and an absent ORM map leaves AO at 1.0). Neither branch reads a stale record or samples
an unbound descriptor slot.

## 5. Deferred integration

`--strata-sw-gbuffer` (requires `--deferred`) replaces the mesh `gbuffer` pass callback with
`StrataSwPass::record_gbuffer()`:

- the graph still clears the same four targets and depth;
- the pass binds the resolve pipeline with a positive-height viewport, so `gl_FragCoord` addresses
  the visibility rows directly;
- `gl_FragDepth` writes the resolved 24-bit depth;
- the graph has an explicit `gbuffer <- strata.sw.raster` dependency because the visibility
  buffers are external storage buffers, not graph textures;
- `deferred.lighting`, TAA, fog, bloom and tonemap are unchanged.

The visibility raster runs at the scene extent in this mode. `--strata-sw-res` is ignored with an
informational log, because the resolve is one output pixel per visibility pixel. When the window or
render scale changes the extent, `build_graph()` calls `StrataSwPass::resize()` after
`wait_idle()`; the triangle records, materials and texture slots survive, while the per-slot
visibility buffers and preview textures are reallocated. A failed resize disables the visibility
path and falls back to the mesh GBuffer instead of resolving at a mismatched extent.

The debug preview is now optional. With `--strata-sw-gbuffer`, the preview texture is still
produced and kept alive, but it is not composited over the final image.

### 5.1 Interaction with the Strata page GBuffer

`--strata-sw-gbuffer` replaces the entire mesh GBuffer callback with
`StrataSwPass::record_gbuffer()`. While it is active the deferred page-geometry
GBuffer path is not entered, so the visibility resolve is the only producer of
the GBuffer. The page path (see `docs/strata-geometry-pages.md` §5.1) is used
only in the ordinary deferred mesh GBuffer, for static/opaque/per-material items
that pass the capability check; its fragment module is the unchanged
`gbuffer.frag`, so both paths write the same channel contract documented in §4
and deferred lighting consumes one GBuffer, not two. The visibility raster's
alpha-masked, skinned and WPO coverage is unaffected by the page path because
those items never select it.

### 5.2 FrameGraph dependency fix

The first declared pass has index 0. `FrameGraph::add_edge()` previously rejected any edge whose
source or destination equalled `kInvalid` (0), so a dependency targeting the first pass was
silently discarded. It now rejects only the dense-endpoint sentinel
`std::numeric_limits<u32>::max()`. The visibility GBuffer resolve depends on this fix; without it
the first declared `gbuffer` pass could run before the visibility compute pass.

## 6. Tolerance and evidence

### 6.1 CPU vs mesh GBuffer

`strata_sw_gbuffer_matches_mesh_reference_within_quantization` rasterises a perspective quad with
an independent exact-depth mesh reference and evaluates the existing `gbuffer_surface()` CPU
mirror of `gbuffer.frag`. Measured at 64x48:

```text
parity 64x48: 458 pixels, depth 2.38e-07, normal dot 0.9999999, albedo 0
```

`strata_sw_gbuffer_samples_textures_and_velocity_like_the_mesh_path` repeats it with all three
map channels and a primitive translated between frames. Measured at 64x48:

```text
textured parity 64x48: 448 pixels, albedo 7.45e-07, material 1.01e-06,
                       normal dot 0.9999999, depth 2.38e-07, velocity 1.86e-09
```

Rules pinned by the tests:

| Quantity | Bound | Why |
|---|---|---|
| depth | <= `4 / 16,777,215` (2.38e-7) | 24-bit visibility key; CPU reference uses exact float NDC z |
| normal dot | >= 0.9999 | perspective interpolation, renormalisation and the normal-map TBN |
| albedo | <= 1e-6 | same base colour and bilinear CPU sample |
| roughness/metallic/AO | <= 1e-5 | same material factors and ORM sample |
| velocity | <= 1e-5 | same per-corner interpolation as `pbr.vert` |
| coverage | exact on interior pixels | both use the same top-left rule; the parity quad avoids shared edges |

The GPU readback tests exclude one-pixel raster edges and measure the target quantisation. The
constant-material case (`strata_sw_gpu_visibility_gbuffer_matches_cpu`):

```text
GPU GBuffer 48x32: 299 pixels, albedo 1.93e-3, material 9.80e-4,
                   normal dot 0.999511, depth 1.19e-7
```

The textured case (`strata_sw_gpu_visibility_gbuffer_samples_textures`, previous view supplied):

```text
GPU textured GBuffer 48x32: 299 pixels, albedo 1.76e-3, material 1.97e-3,
                            normal dot 0.999505, depth 1.19e-7, velocity 5.48e-6
```

The albedo bound is the sRGB8 sample round-trip plus bilinear precision, the material bound is
UNORM8, the normal bound is RGBA16F after the normal-map TBN, velocity is RG16F, and depth is
within two 24-bit quanta (the GPU and CPU fuse the perspective-correct z differently).

The skinned/WPO parity case (`strata_sw_gpu_visibility_gbuffer_skinned_wpo_matches_cpu`) uses two
translation bones, a different previous palette, current/previous WPO offsets and a previous vertex
position that differs from the current bind position. At 64x48:

```text
GPU skinned/WPO 64x48: 900 compared, depth mismatches 0, velocity 4.15e-05, depth 5.96e-08
```

The same test now uses a distinct previous view-projection, so both the previous view and the
previous vertex/palette/WPO contribute to velocity instead of only the primitive delta. A
separate case (`strata_sw_gpu_positional_camera_motion_matches_cpu`) leaves `PreviousPosition`
clear and feeds a distinct previous view, then asserts camera-only velocity `(0.045, 0.025)`:
`GPU positional camera motion 64x48: 899 compared, velocity 1.71e-05, depth 5.96e-08`.

The same test checks that a 65-entry palette table is rejected while the populated table stays
usable, that an empty table is accepted with a bind-pose fallback, and that the empty table survives
a real re-record. `strata_sw_gpu_zero_bone_palette_and_missing_previous_view_match_cpu` adds a
`bone_count == 0` palette with non-unit weights (identity blend) and a null previous view (zero
velocity); it reports `velocity 1.37e-06 -> 0, depth 5.96e-08` at 48x32.

`strata_sw_gpu_skinned_normal_and_tangent_match_cpu` closes the rotating-skin attribute limit. Two
triangles use a rigid 90-degree Z palette (two bones with opposite translations that cancel in the
0.5/0.5 blend); their bind positions are pre-rotated by the inverse so skinning restores the
requested screen footprint. Constant tangent-space maps `(0, 0, 1)` and `(1, 0, 0)` make the one
RGBA16F normal target carry the deformed geometry normal and the deformed tangent respectively. The
record bind normal is `+X` and the bind tangent `+Y`, which the palette maps to `+Y` and `-X`; the
test asserts both directions are observed and that every interior pixel matches the CPU resolve:

```text
GPU skinned normals/tangents 64x48: 642 compared, normal dot 0.999519,
                                    normal-probe 1 tangent-probe 1
```

The acceptance bound is `normal dot >= 0.999`, which is the RGBA16F storage quantum; the CPU and GPU
apply the same cofactor/tangent rule. The per-corner WPO twin
(`strata_sw_gpu_linear_wpo_bends_normal_and_tangent_matches_cpu`) lifts one corner by `+0.8` along Z
and reports `642 compared, normal dot 0.999523, normal-probe 1 tangent-probe 1`; the non-uniform-skin
twin (`strata_sw_gpu_non_uniform_skin_tangent_matches_cpu`) reports `normal dot 0.999512` and asserts
the inverse-transpose normal and the unchanged `A * t` tangent. The CPU-only cases pin the exact
directions and the fallbacks:
`strata_sw_skinned_normals_and_tangents_follow_a_rotating_two_bone_palette`,
`strata_sw_skinned_plane_shades_with_the_rotated_basis_not_the_bind_pose` (bind-pose dot `< 1e-4`),
`strata_sw_skinned_normal_and_tangent_scale_fallbacks_are_finite` and
`strata_sw_static_render_bytes_ignore_a_rotating_palette`.

### 6.2 End-to-end A/B

The A/B fixture now uploads one sRGB albedo, one tangent-space normal map and one ORM map. The
mesh material and the visibility material use the same payloads, base colour, factors and flags
(normal map + occlusion), so the capture exercises the texture and normal-map paths end to end.

Commands (Intel UHD reference host, 1280x720, 4 deterministic headless frames, validation on,
shadows off so unrelated casters do not colour the comparison):

```powershell
whale_pbr --deferred --strata-sw-ab --shadow-off --headless --deterministic --frames 4 `
        --width 1280 --height 720 --validation --no-taa --no-auto-exposure `
        --dump-frame mesh.png

whale_pbr --deferred --strata-sw --strata-sw-gbuffer --strata-sw-ab --shadow-off `
        --headless --deterministic --frames 4 --width 1280 --height 720 --validation `
        --no-taa --no-auto-exposure --golden mesh.png `
        --dump-frame docs/screenshots/strata-visibility-shading.png
```

The skinned/WPO variant changes the fixture flag and leaves the lighting pass untouched:

```powershell
whale_pbr --deferred --strata-sw-ab --strata-sw-skin --shadow-off --headless `
        --deterministic --frames 3 --width 1280 --height 720 --validation `
        --no-taa --no-auto-exposure --dump-frame mesh.png

whale_pbr --deferred --strata-sw --strata-sw-gbuffer --strata-sw-ab --strata-sw-skin `
        --shadow-off --headless --deterministic --frames 3 --width 1280 --height 720 `
        --validation --no-taa --no-auto-exposure --golden mesh.png --dump-frame skin.png
```

Observed visibility path:

```text
visibility GBuffer: 50 triangles from 1 geometry pages (0 skipped)
software raster 1280x720: 50 triangles (2 clusters), CPU reference 409120 covered px,
                          0 subpixel, 21672 alpha-cut, 157.37 ms; visibility 14.06 MB
visibility GBuffer CPU resolve: 409120 covered, 512480 empty, 0 missing triangle,
                                0 missing material, 0 subpixel; 409120 textured,
                                0 missing albedo, 0 normal, 0 ORM
visibility GBuffer GPU readback: 50 triangles, 930656 fragments, 409122 covered,
                                 0 subpixel, 21670 alpha-cut, 2 cluster slots
golden PASS: 1280x720, 7 bad pixel(s) / 921600 (0.0008%), max delta 178,
             MAE 0.000003 linear (0.0019 LSB), SSIM 0.999984
0 VUIDs, 0 validation errors, 0 leaked objects
```

The seven tolerated pixels are raster-edge samples where the two rasterisers differ by a fraction
of a texel; the smooth fixture fields keep the MAE low. The same 50 triangles are decoded from one
quantized geometry page, and the 21672/21670 cut fragments agree between CPU and GPU within 0.1%.
Both paths use the unchanged deferred lighting pass.

The skinned/WPO A/B (`--strata-sw-skin`) replaces the static fixture with the same grid carrying a
two-bone blend across X and a constant world-space offset. The mesh path receives the palette
through `Material::update_palette()` and the offset through its model translation; the visibility
path receives the same palette and offset in the skin record. Both bone matrices are translations,
so the mesh path's normal transform is identity and the unskinned visibility normals are exact.
Observed at 1280x720:

```text
visibility GBuffer: 50 triangles from 0 geometry pages (0 skipped), skinned/WPO palette 1
software raster 1280x720: 50 triangles (1 clusters), CPU reference 549910 covered px,
                          0 subpixel, 0 alpha-cut, 65.32 ms; visibility 14.08 MB
visibility GBuffer CPU resolve: 549910 covered, 371690 empty, 0 missing triangle,
                                0 missing material, 0 subpixel; 549910 textured
visibility GBuffer GPU readback: 50 triangles, 1264254 fragments, 549910 covered,
                                 0 subpixel, 0 alpha-cut, 2 cluster slots
golden PASS: 1280x720, 4 bad pixel(s) / 921600 (0.0004%), max delta 120,
             MAE 0.000001 linear (0.0007 LSB), SSIM 0.999994
```

The static and skinned fixtures are both 50 triangles because the skinned path builds the same
vertex/index stream directly (the software page bridge does not consume the page joint stream).
The test also runs the static
fixture at the same extent and asserts a different CPU-covered count (409120 vs 549910), so a
silent fallback to the static triangle list cannot pass. The mesh reference is a temporary file,
not a committed golden.

`docs/screenshots/strata-visibility-shading.png` is the visibility-GBuffer capture. The mesh
reference is a temporary file, not a committed golden.

## 7. Tests

Commands:

```powershell
whale_tests --filter strata      # 116 tests, 0 failures
whale_tests --filter visibility  # 19 tests, 0 failures
whale_tests --filter deferred    # 25 tests, 0 failures
```

| Test | Assertion |
|---|---|
| `strata_sw_visibility_resolves_triangle_key_and_attributes` | every covered key resolves its triangle; albedo/normal/material/depth match the material factors and key depth |
| `strata_sw_gbuffer_matches_mesh_reference_within_quantization` | constant-material CPU resolve vs independent mesh GBuffer; depth/normal/albedo/material bounds above |
| `strata_sw_gbuffer_samples_textures_and_velocity_like_the_mesh_path` | albedo/normal/ORM/depth/velocity match the mesh mirror for a moving primitive; no missing textures |
| `strata_sw_gbuffer_missing_textures_fall_back_and_count` | absent maps use the constants and increment the three counters; no normal-map flag means no normal counter |
| `strata_sw_gbuffer_backface_flips_the_normal_map_basis` | a double-sided backface flips the tangent basis and the mapped normal |
| `strata_sw_gbuffer_subpixel_textured_pixel_is_defined` | centroid fallback samples the maps and writes finite, normalised values |
| `strata_sw_gbuffer_empty_and_degenerate_are_defined` | empty, unknown id, missing material, degenerate and double-sided backface; no stale record |
| `strata_sw_geometry_pages_decode_into_the_visibility_resolve` | cooked page -> decoded triangles -> GBuffer; decode bounds and coverage |
| `strata_sw_gbuffer_shader_modules_are_present` | textured and untextured SPIR-V modules exist and carry the SPIR-V magic |
| `strata_sw_material_record_stride_matches_the_cpp_struct` | both the textured raster and GBuffer fragment modules carry 96/256/432 array strides and reject 112/288/320/336/352/384/416 |
| `strata_sw_gpu_visibility_gbuffer_matches_cpu` | GPU MRT + depth readback equals the CPU resolve inside the documented bounds |
| `strata_sw_gpu_visibility_gbuffer_samples_textures` | GPU texture slots and velocity readback equal the CPU resolve inside the texture/velocity bounds |
| `strata_sw_gpu_alpha_cut_covered_centre_matches_cpu` | a cut covered centre and an opaque centroid produce `covered == 0` and `subpixel == 0` on both paths |
| `strata_sw_gpu_visibility_bytes_use_one_dummy_skin_record_for_static_scenes` | `visibility_bytes()` proves the compact 432-byte table is one dummy record for static scenes and one record per positional triangle (`+ N * 4` side-table bytes), never `N * 432` |
| `strata_sw_compact_skin_index_bounds_and_static_fallback` | the side table is `0xFFFFFFFF` for static triangles and dense in submission order; absent/out-of-range slots take the bind-position branch without an OOB read |
| `strata_sw_gpu_mixed_scene_compact_skin_table_matches_cpu` | one positional plus three static triangles: id, depth, albedo, normal, material and velocity match the CPU; a static re-upload reproduces every GBuffer byte |
| `strata_sw_skinned_position_and_velocity_use_both_palettes_and_wpo` | two-bone current/previous blend of the current and previous vertex positions, WPO current/previous, previous-palette reuse, zero-bone identity blend, empty/out-of-range fallback, depth and RG16 velocity |
| `strata_sw_non_finite_skin_joint_indices_are_safe` | NaN/±Inf joints map to index 0 and 1e30 clamps to 127 without an undefined float-to-int conversion |
| `strata_sw_static_path_stays_byte_identical_with_skin_fields_present` | skin fields without the flags produce identical keys, clusters and GBuffer bytes |
| `strata_sw_gpu_visibility_gbuffer_skinned_wpo_matches_cpu` | GPU/CPU current depth, previous-position velocity and `gl_FragDepth` against a distinct previous view; 65-palette table rejected against a populated table; empty table accepted and re-recorded |
| `strata_sw_gpu_positional_camera_motion_matches_cpu` | `Skinned \| WorldPositionOffset` with `PreviousPosition` clear and a distinct previous view produces the CPU's camera-only velocity |
| `strata_sw_gpu_zero_bone_palette_and_missing_previous_view_match_cpu` | `bone_count == 0` with non-unit weights blends identity by the weight sum; a null previous view makes GPU and CPU velocity exactly zero |
| `strata_sw_skinned_normals_and_tangents_follow_a_rotating_two_bone_palette` | two bones share a 90-degree rotation with opposite translations; current/previous normals and tangents are the rotated bind directions, and a missing palette keeps the bind bytes |
| `strata_sw_skinned_plane_shades_with_the_rotated_basis_not_the_bind_pose` | a 90-degree bone makes the bind-pose normal wrong (dot `< 1e-4`); the resolved normal is the rotated direction and a constant normal map reconstructs the rotated tangent |
| `strata_sw_skinned_normal_and_tangent_scale_fallbacks_are_finite` | non-uniform scale uses the inverse-transpose direction and `A * tangent`; singular, NaN and zero-bone palettes stay finite and normalized |
| `strata_sw_static_render_bytes_ignore_a_rotating_palette` | a rotating palette table leaves static keys, clusters and GBuffer bytes byte-identical |
| `strata_sw_gpu_skinned_normal_and_tangent_match_cpu` | GPU/CPU parity for the deformed normal and tangent channels through constant normal maps; normal dot 0.999519 at 64x48 and both rotated directions observed |
| `strata_sw_linear_wpo_shear_bends_normals_and_tangents` | per-corner +Z WPO lift tilts the CPU normal to `normalize(cross(f1, f2))` and the +X tangent to `normalize(f1)`; a constant map reconstructs the tilted tangent |
| `strata_sw_degenerate_wpo_attributes_stay_finite` | NaN per-corner offsets and a collinear bind triangle fall back to finite bind directions |
| `strata_sw_gpu_linear_wpo_bends_normal_and_tangent_matches_cpu` | WPO-only GPU/CPU normal and tangent parity for a per-corner lift; normal dot 0.999523 at 64x48 and both tilted directions observed |
| `strata_sw_gpu_non_uniform_skin_tangent_matches_cpu` | diag(2, 0.5, 1) skin: GPU/CPU inverse-transpose normal `normalize(1, 4, 0)` and unchanged `(0, 1, 0)` tangent; the CPU normal differs from `pbr.vert`'s forward matrix by construction |
| `strata_sw_geometry_pages_append_is_transactional` | a later-page failure leaves `out` unchanged and reports the completed prefix in `stats` |
| `strata_sw_visibility_gbuffer_matches_mesh_capture` | two sample runs; visibility log contains `visibility GBuffer:`, golden PASS, no VUID, no leak |
| `strata_sw_visibility_gbuffer_skinned_wpo_matches_mesh_capture_720p` | 1280x720 skinned/WPO A/B; `skinned/WPO palette` marker, golden PASS, no VUID or leak |

GPU tests skip cleanly when compute, storage images, descriptor indexing or the GBuffer formats
are unavailable.

### 7.9 Alpha-masked coverage

A material with kStrataSwMaterialAlphaMask and a valid alpha_texture slot is a
cutout. The visibility raster samples the texture's alpha channel at the
perspective-correct, UV-transformed fragment coordinate, at mip 0 with the same
linear/repeat sampler the GBuffer resolve uses, and discards the fragment before
either depth/id atomic write when alpha < alpha_cutoff. A discarded fragment
therefore owns no pixel; the resolve never sees it. The CPU
strata_sw_rasterize_cpu(triangles, view, materials, textures) mirrors the same
test.

Coverage is decided before the alpha test. If the only covered pixel centre is
cut, the triangle reports `alpha_discarded == 1` and `covered == 0`; the centroid
fallback is gated on geometric coverage, so it does not probe a second, opaque
pixel and write a spurious fragment.

Opaque is the fallback in every ambiguous case: the flag clear, kStrataSwNoTexture,
an out-of-range slot, or an invalid texture payload keeps the fragment. The
comparison is alpha < cutoff (so alpha == cutoff and NaN survive), matching
pbr.frag. StrataSwStats::alpha_discarded counts the cut fragments.

The raster has two permutations: the base module (no sampled-image array, every
material opaque) and strata_sw_raster_textured.comp (descriptor indexing, binds
the shared material table and texture array). StrataSwPass selects the textured
permutation when desc.gbuffer and descriptor indexing are available. The mesh
A/B path uses gbuffer.frag compiled with -DALPHA_MASK, which tests the same
cutoff against the base-colour alpha; the sample binds the same mask bytes to
both the albedo alpha and the dedicated alpha slot.

## 8. Limits and risks

| Limit | Consequence |
|---|---|
| texture path needs descriptor indexing | without it the pass builds the untextured permutation and uses the constant factors; alpha masks then stay opaque |
| alpha test samples mip 0 | minified cutouts can differ from the mesh path mip selection; magnification is the A/B case |
| 15 material textures | `kStrataSwGbufferTextureCapacity` reserves slot 0 for the fallback; larger tables need a bigger layout |
| CPU oracle samples mip 0 with repeat | minified UVs can differ from the GPU's mip selection; wrap and sRGB decode order now match |
| sample A/B re-bakes the projection on resize only | a moving camera in the A/B path would need a per-frame triangle re-upload |
| velocity jitter approximation | current NDC comes from the raster view-projection; with TAA jitter the value differs by the jitter delta |
| velocity is baked per upload | no previous-frame visibility/transform buffer; a transform changed after `set_triangles()` keeps the old velocity |
| synthetic page tangent | the page format stores only tangent handedness, so the bridge uses the model-space +X axis; a mesh whose UV tangent differs can produce a different normal-map basis than the mesh path |
| WPO Jacobian is per triangle | closed: the resolve derives `J` from the three deformed corners and applies it to the attributes. A linear (per-corner) WPO field is exact on the triangle; a higher-frequency field is reduced to its three corner samples, which is the documented piecewise-linear contract |
| non-uniform tangent contract | the tangent follows `J * t` (equal to `pbr.vert`'s `A * t` for a uniform basis) and the normal uses the inverse-transpose direction. `B = cross(N, T) * w` is the same orthonormal reconstruction `pbr.frag` uses, so a strongly sheared basis is an orthonormalized tangent frame rather than the exact transformed bitangent. `pbr.vert` uses `mat3(skin)` for the normal and does not inverse-transpose, so a non-uniformly scaled skin intentionally differs from the forward mesh normal while the tangent contract matches |
| no previous-normal channel | the GBuffer stores one normal, matching `pbr.vert`'s single `v_normal`. The CPU helper implements the previous-palette attribute rule for tests, but no GBuffer channel consumes a previous normal |
| 64 palettes × 128 bones | the table is a fixed 512 KiB storage buffer; larger per-item counts need a bigger layout or palette reuse |
| one palette pair per triangle | current and previous palette indices are per triangle, so an item's triangles repeat the same pair; there is no per-item record yet |
| previous vertex position is caller-supplied | a moving skinned/WPO primitive reports motion only when it fills `prev_position`; palette or WPO motion alone is invisible without `kStrataSwTrianglePreviousPosition` and a previous view |
| skin side-table granularity | one u32 side-table entry is uploaded per submitted triangle; positional triangles no longer pay a 432-byte record, but a per-item record would shrink the mapping further. A fully static scene still uploads the never-read dummy skin record and sentinel index entry |
| skinned page geometry | the quantized page format now has an optional joint/weight stream, but the software bridge does not read it; skinned callers still build triangles from their bind-pose vertex stream. The forward/deferred Instanced page draws do consume the stream |
| previous palette is caller-supplied | a missing previous index reuses the current palette (the pbr.vert convention). Bone motion only reaches velocity when the caller uploads a previous palette |
| single visibility layer | no transparency or MSAA coverage; alpha-mask cutouts are raster-owned |
| fullscreen fragment resolve | one output pixel per visibility pixel; `--strata-sw-res` scaling is not used in GBuffer mode |
| 24-bit depth | one quantum is 5.96e-8 NDC; the mesh GBuffer keeps exact D32 depth |
| sample A/B disables shadows | keeps the comparison independent of unrelated shadow casters; the deferred pass itself is unchanged |
| first-pass dependency | fixed in `FrameGraph`; other lanes that add a dependency to the first declared pass now get the edge they asked for |

The sample A/B fixtures are static in time, so they pass no previous view and both paths write zero
velocity. The unit tests cover the other cases: the moving-primitive and previous-palette/WPO-delta
paths in `strata_sw_skinned_position_and_velocity_use_both_palettes_and_wpo`, camera motion in
`strata_sw_gpu_positional_camera_motion_matches_cpu` (a `Skinned | WorldPositionOffset` triangle
with `PreviousPosition` clear and a distinct previous view), and the alpha-cut fallback case in
`strata_sw_alpha_cut_covered_centre_suppresses_the_centroid_fallback` and its GPU twin.

Next steps: shade buckets, per-item skin records, transparency and virtual textures, and a 64-bit
single-pass atomic path.

## 9. Resources read

Two-room split: used. Behaviour contracts and public decode shapes were read read-only in the
main checkout. No reference code, identifiers, comments or byte layout was copied. Our names
(`visibility resolve`, `material table`, `geometry page bridge`, `A/B fixture`) are independent.

### 9.1 Reference tree (read-only)

The brief named `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteExportCommon.ush`; that
file is not present in this tree. The visibility-export and shading-selection facts were read from
`NaniteDepthExport.usf` instead, and the material grouping from the O3DE BasePBR/StandardPBR pair.
The brief's `NaniteSkinning.ush` is also absent; the skinning and previous-position contract was
read from `NaniteVertexDeformation.ush` and the vertex fetch in `NaniteVertexFetch.ush`.

For the skinned/WPO stage:

| Path:line | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteVertexDeformation.ush:120-148` | current and previous bone-transform offsets, per-influence blend, and a separately skinned previous position |
| `.../NaniteVertexDeformation.ush:369-443` | current and previous position loops over the triangle's three vertices, previous palette kept separate |
| `.../NaniteVertexDeformation.ush:495-503` | previous world position is transformed by the previous world-to-clip and turned into velocity |
| `.../NaniteVertexFetch.ush:16-21` | a vertex carries both current and previous positions and a skinning-enable flag |
| `.../NaniteVertexFetch.ush:60-66` | the initial previous position equals the fetched position; deformation may replace it |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterizationCommon.ush:526-536` | world-position offset is evaluated in the vertex/raster stage, not the fragment stage |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterizationCommon.ush:489-500` | the vertex parameter block is built with WPO and a current/previous position selector |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:62-74` | skeleton bone indices plus separate previous vertex/normal attributes |
| `.../scene_forward_clustered.glsl:777-815` | previous vertex is evaluated through the previous scene data and previous transforms |
| `.../scene_forward_clustered.glsl:3200-3205` | motion vector from the previous clip position |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Skinning/` | not present in this tree; no O3DE skinning file was used |

| Path:line | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteDepthExport.usf:83-91` | read the visibility pixel, then unpack depth / cluster / triangle |
| `.../NaniteDepthExport.usf:119-121` | depth comparison before exporting a visibility result |
| `.../NaniteDepthExport.usf:143-149` | shading bin/material selection from the cluster and triangle, then depth write |
| `.../NaniteDepthExport.usf:168-185` | velocity export from the resolved instance/cluster/triangle (fixed-function path first) |
| `.../NaniteDepthExport.usf:189-198` | packed shading mask export |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteWritePixel.ush:20-35` | one visibility write: packed 64-bit max on capable platforms, depth-only max otherwise |
| `.../NaniteWritePixel.ush:48-65` | early depth test against the stored visibility value |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterizationCommon.ush:91-102` | subpixel clip-to-screen coordinates |
| `.../NaniteRasterizationCommon.ush:104-108` | perspective-correct barycentrics from screen weights and inverse w |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:1440-1446` | tangent-space normal decode (`xy * 2 - 1`, reconstructed z) and TBN evaluation |
| `.../forward_clustered/scene_forward_clustered.glsl:1638-1640` | ORM channel order: R = AO, G = roughness, B = metallic |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Materials/Types/StandardPBR.azsli:15-23` | base colour / roughness / metallic / normal / occlusion option grouping |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/Materials/BasePBR/BasePBR_SurfaceEval.azsli:55-96` | surface evaluation order and per-channel texture gating: normal, base colour, metallic, roughness |
| `resources/WickedEngine/WickedEngine/shaders/objectHF.hlsli:603-609` | tangent/bitangent basis built from the vertex normal and tangent handedness |
| `.../objectHF.hlsli:667-675` | normal-map sample gated on a valid map binding |
| `.../objectHF.hlsli:789` | normal reconstruction through the TBN (technique only) |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/meshletcodec.cpp:324-357` | bounded quantized decode shape: control stream, data bound check, explicit length, rejection on overrun (technique only) |
| `.../meshletcodec.cpp:359-374` | index width selects the decoder and decode failure stops the meshlet |
| `resources/o3de/Gems/Atom/RPI/Code/Source/RPI.Reflect/Model/ModelAsset.cpp:260-288` | a mesh exposes independent position/index buffer views with element size, count and offset; positions are 3 floats (the brief's `RPI/Model/ModelAsset.cpp` path is not present in this tree) |

### 9.2 Our contracts

| Path:line | Fact |
|---|---|
| `engine/renderer/strata/StrataSwRaster.h:50-61` | triangle flags, texture slot sentinel, material bits |
| `engine/renderer/strata/StrataSwRaster.h:68-107` | CPU texture mirror and bilinear sampler |
| `engine/renderer/strata/StrataSwRaster.h:96-202` | triangle attributes (including prev positions) and 96-byte material record |
| `engine/renderer/strata/StrataSwRaster.h:263-298` | GBuffer pixel/stats/container with missing-texture counters |
| `engine/renderer/strata/StrataSwRaster.h:333-362` | resolve declaration and texture/velocity rules |
| `engine/renderer/strata/StrataSwRaster.cpp:91-146` | bilinear RGBA8 sampling, sRGB decode after filtering |
| `engine/renderer/strata/StrataSwRaster.cpp:431-683` | CPU key -> triangle -> attributes -> textures -> GBuffer, velocity and every fallback |
| `engine/renderer/strata/StrataSwRaster.cpp:704-835` | geometry-page bridge, model/normal/previous-model transform, index bounds |
| `engine/renderer/strata/StrataSwPass.h:48-51` | texture-array binding and capacity |
| `engine/renderer/strata/StrataSwPass.h:116-131` | `set_triangles()` previous view, transactional upload, replacement `set_textures()` contract |
| `engine/renderer/strata/StrataSwPass.h:206-268` | compact 256-byte triangle record and 432-byte positional-skin record shared with the shaders |
| `engine/renderer/strata/StrataSwPass.cpp:83-165` | module selection (textured/untextured), descriptor layouts, sampler/fallback |
| `engine/renderer/strata/StrataSwRaster.h:50-78` | skin palette capacity, compact-side-table contract and triangle skin/WPO flags |
| `engine/renderer/strata/StrataSwRaster.h:141-181` | per-corner positions, prev positions, joints/weights, WPO offsets and palette indices |
| `engine/renderer/strata/StrataSwRaster.cpp:176-239` (`strata_sw_skin_position`) | deterministic current/previous vertex + skin + WPO + fallback rules |
| `engine/renderer/strata/StrataSwPass.h:217-268` | compact 432-byte skin record and palette table bindings |
| `engine/renderer/strata/StrataSwPass.cpp:695-730` (`set_skin_palettes`, `build_skin_palette_buffer`) | bounded upload, identity padding, frame matrices |
| `shaders/glsl/strata_sw_raster.comp:90-122,219-289` (`resolve_positions`, `skin_position`, slot guard) | vertex-stage GPU mirror; compact side-table lookup, lane-0 clip store |
| `shaders/glsl/strata_sw_gbuffer.frag:94-115,208-233` | reads resolved/static clip positions through the compact slot for depth and velocity |
| `engine/renderer/strata/StrataSwPass.cpp:491-657` | transactional triangle upload, compact side table and current/previous clip positions |
| `engine/renderer/strata/StrataSwPass.cpp:716-772` | texture upload, slot assignment and descriptor writes |
| `engine/renderer/strata/StrataSwPass.cpp:834-836` | fullscreen draw push constants (material count and bound slots) |
| `shaders/glsl/strata_sw_gbuffer.frag:32-58` | 256-byte triangle and 96-byte material shader records |
| `shaders/glsl/strata_sw_gbuffer.frag:226-268` | UV transform, albedo/normal/ORM sampling and constant fallbacks |
| `shaders/glsl/strata_sw_gbuffer.frag:273-299` | per-corner velocity, interpolation and GBuffer outputs |
| `shaders/glsl/strata_sw_gbuffer.vert:1-14` | explicit two-triangle fullscreen quad |
| `engine/renderer/src/FrameGraph.cpp:477-486` | dense pass-index edge fix |
| `samples/pbr/main.cpp:1977-2060` | textured A/B payload generation (sRGB albedo, normal, ORM) |
| `samples/pbr/main.cpp:3158-3200` | A/B mesh material uses the same maps and flags |
| `samples/pbr/main.cpp:6350-6455` | texture upload, material slots, page decode and CPU resolve log |
| `samples/pbr/main.cpp:1141-1146` | `--strata-sw-gbuffer` and `--strata-sw-ab` |
| `tests/unit/renderer/test_strata_sw.cpp:845-1100` | textured CPU parity, velocity, fallback, backface and subpixel tests |
| `tests/unit/renderer/test_strata_sw.cpp:1477-1690` | textured GPU readback parity and the A/B capture test |
| `engine/renderer/strata/StrataSwRaster.h:225-237` | stats contract: `clipped` (w/non-finite clip) is separate from `invalid` (huge/non-finite screen) |
| `engine/renderer/strata/StrataSwRaster.cpp:254-429` | CPU raster: coverage signal before the alpha test, split clip/screen counters |
| `engine/renderer/strata/StrataSwRaster.cpp:176-238` (`strata_sw_skin_position`) | float-domain joint clamp and non-finite-to-index-0 fallback |
| `engine/renderer/strata/StrataSwRaster.cpp:704-835` (`strata_sw_append_geometry_pages`) | transactional page decode, local list committed on success |
| `engine/renderer/strata/StrataSwPass.cpp:491-657` | compact side-table build and one dummy skin/index entry for static scenes |
| `shaders/glsl/strata_sw_raster.comp:226-241` | joint clamp in float space with the non-finite mask |
| `shaders/glsl/strata_sw_raster.comp:430-487` | geometric coverage (group_hit) is set before the alpha test |

Clean-room and naming: `docs/design/clean-room-policy.md:13-27` (no copied layouts, two-room
split, provenance log, no UE names) and `docs/design/naming.md:22-27` (virtual geometry is
**Strata**, flags `--strata*`).
