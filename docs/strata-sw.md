---
title: "Strata software raster and visibility buffer"
---
# Strata software raster and visibility buffer

Status: implemented, experimental. Owner: renderer. Last updated: 2026-11-06.
Scope: a compute software raster for Strata micro-triangles, a two-buffer 32-bit
depth/id visibility target, a CPU reference, a debug resolve view, the
`--strata-sw` sample gate, and the deferred GBuffer resolve described in
`docs/strata-visibility-shading.md`.

`docs/strata.md` describes the cluster product, cut and indirect draws. This
document is the depth stage that was missing from R11: the visibility target the
cluster cut can eventually draw into.

## 1. What ships

| Piece | File | Role |
|---|---|---|
| CPU reference | `engine/renderer/strata/StrataSwRaster.{h,cpp}` | top-left fill, depth/id key, cull, subpixel fallback, deterministic synthetic scene |
| GPU pass | `engine/renderer/strata/StrataSwPass.{h,cpp}` | per-slot visibility/preview resources, clear + raster + resolve dispatch, readback |
| Clear shader | `shaders/glsl/strata_sw_clear.comp` | depth/id sentinels and stats |
| Raster shader | `shaders/glsl/strata_sw_raster.comp` | one workgroup per triangle, two depth/id modes, skin/WPO vertex stage |
| Skin records | `engine/renderer/strata/StrataSwPass.{h,cpp}` | per-triangle joints/weights, palette indices and resolved clip positions |
| Resolve shader | `shaders/glsl/strata_sw_resolve.comp` | triangle / cluster / depth debug views |
| Preview shaders | `shaders/glsl/strata_sw_preview.{vert,frag}` | full-resolution composite of the resolve image |
| GBuffer resolve | `shaders/glsl/strata_sw_gbuffer.{vert,frag}`, `StrataSwPass::record_gbuffer()` | visibility -> deferred GBuffer; see `docs/strata-visibility-shading.md` |
| Sample gate | `samples/pbr/main.cpp` | `--strata-sw`, `--strata-sw-res WxH`, `--strata-sw-mode triangles|clusters|depth`, `--strata-sw-gbuffer`, `--strata-sw-ab`, `--strata-sw-skin` |
| Tests | `tests/unit/renderer/test_strata_sw.cpp` | CPU rules and GPU/CPU visibility parity |

The flag is off by default. Without it nothing in this document is created and
the existing mesh/Strata raster path is unchanged.

## 2. CPU reference

`strata_sw_rasterize_cpu()` transforms each vertex by the supplied
view-projection, maps clip space to a Y-down screen, and tests `(x + 0.5, y +
0.5)` pixel centres with three edge functions. The rules are the shader rules:

| Rule | Contract |
|---|---|
| front face | positive screen-space area after the viewport Y flip |
| backface | `view.backface_cull` rejects negative area; a double-sided triangle keeps its winding and is tested with signed edges |
| degenerate | zero area is rejected |
| near plane | any clip `w <= 1e-6` or non-finite clip position rejects the triangle (no near-plane clipping) and increments `stats.clipped` |
| invalid screen | a finite clip position is still rejected when a screen coordinate is non-finite or beyond `1e7`; `stats.invalid` counts it, not `stats.clipped` |
| inside | signed edge functions: positive area uses `e >= 0`; a backface flips the edge and endpoints |
| top-left | an exactly-zero edge is included only when `dy < 0` or (`dy == 0` and `dx > 0`) |
| depth | NDC z clamped to `[0, 1]`, quantised to 24 bits: `uint(z * 16777215 + 0.5)` |
| key | `u64(depth24) << 32 | (triangle index + 1)`; smaller wins |
| empty | depth `0xFFFFFFFF`, triangle id `0` |
| subpixel | a triangle that covers no pixel centre is sampled at its centroid once |

The key's high half is the depth and its low half is the 1-based triangle index.
A depth tie therefore resolves to the lower index, independent of traversal or
dispatch order. The CPU raster is a pure function of the triangle list and view;
the determinism test reruns it and compares every key.

The centroid fallback is deliberately not conservative. A triangle smaller than
a pixel produces exactly one fragment instead of disappearing. `stats.subpixel`
counts those triangles, and turning the fallback off makes the same triangle
invisible. The shader performs the same fallback once per workgroup and only in
the depth dispatch, so the CPU and GPU counters agree. The fallback is gated on
geometric coverage, not on a surviving fragment: if the only covered pixel centre
is alpha-cut, the triangle owns no pixel and does not retry at its centroid, so a
cut-out never writes a spurious pixel.

## 3. GPU layout

The visibility target is two `R32_UINT` storage buffers per frame slot rather
than one `R32G32_UINT` image:

| Buffer | Element | Clear | Meaning |
|---|---|---:|---|
| depth | `uint` | `0xFFFFFFFF` | 24-bit quantised NDC z, far sentinel |
| id | `uint` | `0xFFFFFFFF` | 1-based triangle index, empty sentinel |
| stats | `uint[4]` | `0` | fragments, subpixel fallbacks and alpha-discarded fragments (the shader writes slots 0, 2 and 3); covered/triangle counts come from the readback |

The 64-bit key is assembled in the CPU readback as
`(depth << 32) | id`. The shaders never need a 64-bit atomic. A triangle record
is 256 bytes and matches the fragment shader's `TriangleRecord`:

```text
vec4 p0, p1, p2;        // clip-space positions, w included
vec4 n0, n1, n2;        // world normals
vec4 t0, t1, t2;        // tangents + handedness
vec4 uv0, uv1, uv2;     // UVs
vec4 prev_p0, prev_p1, prev_p2; // previous clip positions
uvec4 meta;             // cluster id, RGB8 colour, flags, material id
```

A parallel skin record carries the optional vertex-stage input and the raster's output. Its
per-positional-triangle size is 432 bytes:

```text
vec4 bind_p[3];         // current positions (world, or bind space with the skin flag)
vec4 prev_bind_p[3];    // previous-frame positions in the same space
vec4 joints[3];         // four joint indices per corner
vec4 weights[3];        // four weights per corner
vec4 wpo;               // current uniform world-space offset
vec4 prev_wpo;          // previous uniform world-space offset
vec4 wpo_corner[3];     // current per-corner addition to wpo (affine WPO field)
vec4 prev_wpo_corner[3];// previous per-corner addition to prev_wpo
uvec4 meta;             // current palette, previous palette, triangle flags, reserved
vec4 clip_p[3];         // depth-dispatch output: current clip positions
vec4 prev_clip_p[3];    // depth-dispatch output: previous clip positions
```

The table is compact. One record is uploaded per triangle whose flags set Skinned or
WorldPositionOffset, assigned in submission order; a static triangle owns no record. A parallel
u32 side table has one entry per submitted triangle and stores that record slot, or
`0xFFFFFFFF` for a static triangle. The side table is a separate storage buffer, so the 256-byte
`TriangleRecord` keeps its size, offsets and bytes. A static triangle never reads the side table
or the skin table. A missing or out-of-range slot is treated as static: the shader falls back to
the triangle record's baked bind positions instead of reading past the table, and
`strata_sw_resolve_skin_record()` is the CPU mirror of that guard. A fully static scene therefore
uploads one 432-byte dummy record and one never-read 4-byte sentinel index entry.

The depth dispatch evaluates the vertex stage for positional triangles and writes
`clip_p`/`prev_clip_p` into their compact slots from lane 0; the id dispatch and the fragment
resolve read the same slot after the Compute -> Compute barrier. `StrataSwPass::visibility_bytes()`
reports the per-slot depth/id buffers, the triangle table, the compact skin table, the u32 side
table and the palette table, so the compact allocation is visible in the pass budget. The palette
table is two frame matrices followed by up to 64 palettes of 128 matrices; uploads pad each
palette with identity and triangles reference it by index, never by copying it. Rules, capacity
and fallbacks are in `docs/strata-visibility-shading.md` §2.1.

The GBuffer resolve binds the same palette table a second time (fragment binding 7) and deforms a
positional triangle's bind-space attributes through the triangle's deformation gradient `J`. `J`
is built from the three bind corners and the three deformed corners (skin palette + per-corner
WPO) so that `J * (b_i - b_0) = d_i - d_0` for the two independent edges; the third axis is carried
by the deformed triangle normal. The normal uses `normalize(cofactor(J) * n)` (the inverse-transpose
direction) and the tangent uses `normalize(J * t)`, with the imported handedness unchanged. For a
single bone, or an identical per-corner blend, `J` equals the blended 3x3 `A`, so a rigid bone gives
exactly `pbr.vert`'s result and non-uniform scale keeps the normal perpendicular to the surface. For
differing per-corner influences it is the affine map matching all three deformed vertices: the exact
tangent of the piecewise-linear surface over that triangle, and the first-order (affine) tangent of
a higher-frequency field. A constant WPO is a translation, so `J` is the identity and the recorded
bytes are already final. A spatially varying WPO (per-corner offsets) now bends the normal/tangent.
A degenerate or non-finite triangle falls back to the per-corner blended basis, then to the bind
direction, never NaN. The 256-byte triangle record, the 432-byte skin record, the compact side
index, the static path, depth/velocity and the chunked two-dispatch raster are unchanged. `pbr.vert`
has one `v_normal`, so the resolve shades the current frame only; the CPU helper also implements the
previous-palette form for tests.

The material record used by the raster and the GBuffer resolve is 96 bytes:
`vec4 base_color`, `vec4 params`, `vec4 uv_transform`, `uvec4 textures` (x
albedo, y normal, z ORM, w alpha), `uvec4 meta` (x MaterialFlag bits, y packed
GBuffer flags, z/w float bits), `float alpha_cutoff` and three scalar pad fields.
The pads are scalars, not `vec3 pad`: std430 aligns a `vec3` to 16 bytes, which
would put the padding at offset 96 and round the record to 112 while the C++
upload stays 96. When
`kStrataSwMaterialAlphaMask` is set and `alpha_texture` is valid, the raster
samples alpha at the perspective-correct, UV-transformed fragment coordinate
(mip 0 with the shared linear/repeat sampler) before either atomic write and
discards `alpha < alpha_cutoff`. A clear flag, a missing/out-of-range/invalid
slot keeps the fragment opaque; `stats[3]` counts discarded fragments.

The raster has two modules from the same source: the base module (no
sampled-image array; every material opaque) and
`strata_sw_raster_textured.comp` (`-DSTRATA_SW_ALPHA_TEXTURED=1`, descriptor
indexing, binds the shared material and texture tables). `StrataSwPass` selects
the textured module for the GBuffer path when descriptor indexing is available.

Each frame slot owns depth, id, stats and a `Rgba8Unorm` preview texture. The
preview is sampled in the same frame, so it must not alias the previous frame;
the sample imports every slot into the graph and the callbacks select
`frame_index % slot_count`. `record_preview()` composites the slot written by the
last `record()`, not the device's current frame index, so an explicit frame index
cannot sample a stale or uninitialised slot.

## 4. Two-pass 32-bit key

The RHI exposes compute, storage buffers and storage images, but no
`VK_EXT_shader_atomic_int64` / `shaderBufferInt64Atomics` capability. Adding that
to the RHI is outside this change. The equivalent result is produced with two
dispatches over the same triangle list:

```text
depth pass   atomicMin(depth[pixel], quantised_z)
barrier
id pass      if (depth[pixel] == quantised_z) atomicMin(id[pixel], triangle + 1)
```

After the depth pass, `depth[pixel]` is the nearest surface. The id pass then
selects the smallest triangle at exactly that depth. That is precisely the
minimum 64-bit `(depth << 32 | id)` key. The cost is a second traversal of the
covered fragments and one extra dispatch; the ordering and tie-break are
identical, not approximate. Atomic ops are on 32-bit `uint` and therefore work
on the Intel UHD reference device.

A future RHI capability can collapse the two dispatches into one
`atomicMax`/`atomicMin` on a 64-bit image. The CPU key and tests are already the
contract for that switch.

## 5. Raster dispatch

`strata_sw_raster.comp` is dispatched once per triangle with 64 lanes. Each
workgroup:

1. reads its 256-byte record, resolves the current and previous clip positions
   (static copy, or the optional four-influence linear blend plus WPO through the
   palette table), and rejects non-positive `w`, degenerate area and backfaces
   (unless double sided);
2. maps the three vertices to screen coordinates and computes an inclusive
   bounding box clamped to the target;
3. walks the box with `gl_LocalInvocationIndex` stride 64, evaluating the edge
   functions at pixel centres;
4. writes a depth in mode 0, or an id in mode 1;
5. votes through `group_hit`; lane 0 evaluates the centroid when no centre was
   covered, and the stats buffer records the fallback.

Binning is not implemented. A triangle larger than its workgroup's bounding box
is still correct, but one workgroup loops over every covered pixel. Small
Strata clusters are the intended case; the next step is a tile/brick list for
large triangles (the reference's raster binning is the technique, not copied
code). This is listed in 9.

## 6. Resolve and preview

`strata_sw_resolve.comp` reads depth/id at the preview resolution and maps the
id back to its 256-byte record:

| `--strata-sw-mode` | Output |
|---|---|
| `triangles` (default) | triangle RGB8 colour, multiplied by a near-bright depth term |
| `clusters` | stable hash of the cluster id |
| `depth` | near-orange to far-blue heat map |

Empty pixels are dark blue. The resolve image is sampled by the fullscreen quad
in `strata_sw_preview.vert/.frag` after tone mapping. The quad uses explicit
top-left UVs; the shared three-vertex fullscreen triangle has a viewport-sign
dependent coverage and left a stale corner on the reference device.

The preview is a debug view. The shading consumer is the visibility GBuffer
resolve: it interpolates the winning triangle's attributes at the pixel
barycentrics and writes albedo/normal/material/velocity/depth through the
existing `GBuffer` contract. `--strata-sw-gbuffer` feeds the unchanged
`deferred.lighting` pass; `docs/strata-visibility-shading.md` has the rules,
fallbacks, tolerance and A/B evidence. The preview remains available when the
GBuffer flag is off.

## 7. Sample gate

```text
--strata-sw                 enable the software-raster debug view
--strata-sw-res WxH         internal visibility/preview extent (default output)
--strata-sw-mode M          triangles | clusters | depth
--strata-sw-ab              deterministic A/B fixture (mesh vs visibility GBuffer)
--strata-sw-skin            replace the A/B fixture with a two-bone skinned item
                            carrying a constant world-position offset
```

`--strata-sw-skin` only selects the fixture; the visibility run still needs
`--strata-sw --strata-sw-gbuffer`, while the mesh reference run uses
`--strata-sw-ab --strata-sw-skin` alone. The two-bone palette and the WPO value are
shared by both paths. The mesh path receives the palette through
`Material::update_palette()` and the offset through its model translation; the
visibility path stores the palette once and the offset per triangle. The fixture at
1280x720 is a golden PASS (4 bad pixels, MAE 0.000001, SSIM 0.999994).

The synthetic scene is a deterministic clip-space mosaic: `cells_x * cells_y`
quads per layer, three overlapping layers in positive clip space (0.15 + 0.16 * layer), two
triangles per cell, plus a
deeper sliver every seventh cell. Every eight triangles share a cluster id. The
scene exercises depth overlap, the id tie-break and the cluster view without
depending on cooked content. `--strata-sw` is independent of `--strata`; the
preview replaces the final image and the normal geometry path is untouched.

Measured on the Intel UHD reference host at 1280x720, 4 headless frames with
validation:

```text
whale_pbr --strata-sw --headless --deterministic --frames 4 \
        --width 1280 --height 720 --validation \
        --dump-frame docs/screenshots/strata-sw.png
# 2 frame slots; visibility 14.06 MB; preview 7.37 MB (7.03 MiB); two-pass 32-bit depth/id
# 7,856 triangles, 459 clusters
# CPU reference: 921,600 covered px, 0 subpixel, ~219-327 ms (debug -O0)
# GPU readback: 5,695,596 fragment writes, 921,600 covered, 0 subpixel
# 0 validation errors, 0 leaked objects
```

The fragment count is the sum of both raster passes; it is intentionally higher
than the 921,600 pixels because each pass tests the same covered fragments. The
GPU readback is the exact visibility target, not a screenshot estimate.

## 8. Tests

`tests/unit/renderer/test_strata_sw.cpp`:

| Test | Assertion |
|---|---|
| `strata_sw_top_left_rule_owns_the_shared_edge_once` | four triangles tile 8x8; samples exactly on the shared vertical edge belong to the left-edge triangle; no hole or double cover |
| `strata_sw_depth_tie_breaks_on_triangle_id` | identical geometry/depth resolves to the lower index; cluster and keys are byte-identical on a rerun |
| `strata_sw_backface_and_off_screen_are_culled` | reversed winding is culled, double-sided draws it, off-screen stays empty and does not use the centroid fallback; a huge-screen triangle counts `invalid` while a `w <= 1e-6` clip counts `clipped` |
| `strata_sw_subpixel_triangle_uses_the_centroid_fallback` | a sub-pixel triangle writes one pixel, records the fallback, and disappears when disabled |
| `strata_sw_alpha_cut_covered_centre_suppresses_the_centroid_fallback` | exactly one pixel centre is covered on a transparent texel and the opaque centroid is in another pixel; the cut centre owns no pixel and the fallback is not taken (`covered == 0`, `subpixel == 0`) |
| `strata_sw_clear_is_empty_and_budget_is_bounded` | clear sentinel, empty raster, 12 B/pixel CPU image, 320x180 synthetic scene, no subpixel quads |
| `strata_sw_gpu_visibility_matches_cpu` | GPU and CPU agree on every pixel: triangle id exact, depth within 1 quantum, cluster id exact, covered and subpixel counts equal |
| `strata_sw_gpu_clear_matches_an_empty_cpu_image` | empty triangle list leaves the sentinel image and zero fragments |
| `strata_sw_gpu_alpha_cut_covered_centre_matches_cpu` | GPU and CPU both report `covered == 0`, `subpixel == 0` and one alpha-cut for the same cut-centre/opaque-centroid fixture |
| `strata_sw_gpu_visibility_bytes_use_one_dummy_skin_record_for_static_scenes` | `visibility_bytes()` is `area * 8 * slots + 432 + 4` for a static scene; a mixed scene with one positional triangle among N pays `432 + N * 4`, not `N * 432`; a static re-upload shrinks back to the dummy |
| `strata_sw_compact_skin_index_bounds_and_static_fallback` | the side table stores `0xFFFFFFFF` for static triangles and dense slots in submission order; an absent/out-of-range slot resolves to the static bind-position branch |
| `strata_sw_gpu_mixed_scene_compact_skin_table_matches_cpu` | one positional triangle plus three static ones: GPU/CPU id, depth, albedo, normal, material and velocity parity; a static re-upload reproduces every captured GBuffer byte |
| `strata_sw_skinned_position_and_velocity_use_both_palettes_and_wpo` | two-bone current/previous blend of the current and previous vertex positions, WPO current/previous, previous-palette reuse, zero-bone identity blend, empty/out-of-range fallback, depth and velocity |
| `strata_sw_non_finite_skin_joint_indices_are_safe` | NaN/±Inf joints map to index 0 and 1e30 clamps to 127; the position stays finite and matches the weighted identity/bone sum |
| `strata_sw_static_path_stays_byte_identical_with_skin_fields_present` | skin fields without the flags leave keys, clusters and GBuffer bytes unchanged |
| `strata_sw_gpu_visibility_gbuffer_skinned_wpo_matches_cpu` | GPU/CPU current depth, previous-position velocity and `gl_FragDepth` against a distinct previous view; capacity rejection against a populated table and an empty-table re-record |
| `strata_sw_gpu_positional_camera_motion_matches_cpu` | a `Skinned \| WorldPositionOffset` triangle with `PreviousPosition` clear and a distinct previous view produces the CPU's camera-only velocity (`0.045, 0.025`) on the GPU, so the previous clip is not collapsed to the current one |
| `strata_sw_gpu_zero_bone_palette_and_missing_previous_view_match_cpu` | identity blend for `bone_count == 0` with non-unit weights; zero velocity when no previous view is supplied |
| `strata_sw_skinned_normals_and_tangents_follow_a_rotating_two_bone_palette` | two rigid bones share a 90-degree Z rotation with opposite translations; the CPU normal is the rotated bind normal, the tangent the rotated bind tangent, and the previous palette rotates the other way |
| `strata_sw_skinned_plane_shades_with_the_rotated_basis_not_the_bind_pose` | a 90-degree bone on a plane whose bind normal is perpendicular to the result; the resolved GBuffer normal is the rotated direction (bind dot < 1e-4) and a constant tangent-space map reconstructs the rotated tangent |
| `strata_sw_skinned_normal_and_tangent_scale_fallbacks_are_finite` | non-uniform scale uses the inverse-transpose direction (`normalize(1, 4, 0)`) and `J * tangent` (equal to `A * tangent` for a uniform basis); zero-scale, NaN and zero-bone palettes stay finite and normalized with the bind-direction fallback |
| `strata_sw_linear_wpo_shear_bends_normals_and_tangents` | a per-corner +Z WPO lift on a planar triangle tilts the resolved normal to `normalize(cross(f1, f2))` and the +X tangent to `normalize(f1)`; the bind direction is visibly wrong and a constant tangent-space map reconstructs the deformed tangent |
| `strata_sw_degenerate_wpo_attributes_stay_finite` | a NaN per-corner offset and a collinear bind triangle reject the Jacobian and fall back to the finite bind direction, never NaN |
| `strata_sw_static_render_bytes_ignore_a_rotating_palette` | a rotating palette table alone leaves static keys, clusters and every GBuffer byte identical |
| `strata_sw_gpu_skinned_normal_and_tangent_match_cpu` | GPU/CPU parity for both attribute channels via constant tangent-space maps; 642 compared, normal dot 0.999519, both the rotated normal and rotated tangent observed |
| `strata_sw_gpu_linear_wpo_bends_normal_and_tangent_matches_cpu` | WPO-only GPU/CPU parity for the tilted geometry normal and the `J * t` tangent through constant maps; 642 compared, normal dot 0.999523 |
| `strata_sw_gpu_non_uniform_skin_tangent_matches_cpu` | diag(2, 0.5, 1) skin: GPU/CPU normal is the inverse-transpose `normalize(1, 4, 0)` and the tangent remains `(0, 1, 0)`; the CPU result differs from `pbr.vert`'s forward `mat3(skin)` normal by construction |
| `strata_sw_geometry_pages_append_is_transactional` | a later-page failure leaves the destination vector byte-identical while `stats` reports the completed prefix |
| `strata_sw_visibility_gbuffer_skinned_wpo_matches_mesh_capture_720p` | 1280x720 skinned/WPO A/B through the unchanged deferred lighting pass |

Commands run on the reference machine:

```powershell
whale_tests --filter strata      # 116 tests, 0 failures
whale_tests --filter visibility  # 19 tests, 0 failures
whale_tests --filter deferred    # 25 tests, 0 failures
```

The GPU test prints `GPU 64x64: 6 triangles, 1894 fragments, 756 covered, 1
subpixel`. No test fakes a GPU result: when compute or storage images are absent
the fixture skips and the CPU tests still run.

## 9. Limits and next work

| Limit | Consequence |
|---|---|
| one workgroup per triangle | a large triangle serialises its bounding-box walk; no tile binning yet |
| two raster passes | the id pass re-tests covered fragments; one 64-bit atomic pass would halve this |
| 24-bit depth | `1 / 16,777,215` quantisation; the GBuffer resolve inherits it, the mesh path keeps exact D32 |
| no near-plane clipping | a triangle crossing `w = 0` is rejected rather than clipped |
| constant-material resolve | closed: albedo/normal/ORM maps and velocity are supported; descriptors without descriptor indexing use the untextured permutation |
| skin attributes | closed: the GBuffer resolve derives the triangle-space deformation gradient `J` (skin palette + per-corner WPO) and deforms bind-space normals/tangents (cofactor/inverse-transpose normal, `J * tangent`, handedness copied from `pbr.vert`); a rigid rotating skin and a linear WPO field now shade like the mesh path |
| WPO Jacobian | closed: the resolve derives the triangle-space deformation gradient from the three deformed corners and applies it to the attributes. A linear (per-corner) WPO field is exact on the triangle; a higher-frequency field is reduced to the three corner samples |
| non-uniform skin scale | contract: the tangent follows `J * t` (equal to `pbr.vert`'s `A * t` for a uniform basis), the normal uses the inverse-transpose direction. `gbuffer.frag` still rebuilds `B = cross(N, T) * w`, which is the same orthonormal reconstruction `pbr.frag` uses; a strongly sheared basis is therefore an orthonormalized tangent frame, not the exact transformed bitangent. The normal channel itself is the correct inverse-transpose direction |
| no previous normal/tangent consumer | `pbr.vert` has a single `v_normal`, so the GBuffer shades the current frame only. The CPU helper and the skin record carry the previous palette, but no channel stores a previous normal |
| 64 palettes × 128 bones | fixed palette table; larger per-item counts need a bigger layout or reuse |
| no skin on page geometry | the quantized page format has no joint/weight stream; skinned callers build triangles directly |
| CPU reference at debug `-O0` | the 200-300 ms figure is the unoptimised test build, not a shipping CPU raster |
| preview is not a scored image | the mosaic is a visibility/debug view, not a scene-quality golden |

Next stages, in order:

1. **Tile binning.** Split large triangles into tile workgroups and add a
   raster-work list, so screen coverage no longer serialises inside one group.
2. **64-bit key.** Add a device capability and a single atomic path where the
   RHI reports it; keep the two-pass path as the fallback.
3. **Shade buckets.** Group pixels by cluster/material and dispatch per-bucket
   shading, then virtual textures.
4. **Budget gates.** Timestamp clear, depth, id and resolve separately at 720p
   and 1080p; fail a stage above 1.5x its target.

## 10. Validation matrix

Direct `glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Shader | Direct compile | Build (`whale_shaders`) | Runtime |
|---|---|---|---|
| `strata_sw_clear.comp` | pass | pass | validation clean |
| `strata_sw_raster.comp` (`-DSTRATA_SW_ALPHA_TEXTURED=0`) | pass | pass | validation clean |
| `strata_sw_raster.comp` (`-DSTRATA_SW_ALPHA_TEXTURED=1`) | pass | pass | validation clean (GBuffer/textured permutation) |
| `strata_sw_resolve.comp` | pass | pass | validation clean |
| `strata_sw_preview.vert` | pass | pass | validation clean |
| `strata_sw_preview.frag` | pass | pass | validation clean |
| `strata_sw_gbuffer.frag` (`-DSTRATA_SW_TEXTURED=1`) | pass | pass | validation clean (GBuffer MRT) |
| `strata_sw_gbuffer.frag` (`-DSTRATA_SW_TEXTURED=0`) | pass | pass | validation clean (untextured permutation) |

The sample gate uses `--validation`; the 1280x720 run reports no
`vkDestroyDevice` leak. Permutation defines are used: `STRATA_SW_ALPHA_TEXTURED=1`
builds the textured raster with the sampled material array, `STRATA_SW_TEXTURED=0`
builds the untextured GBuffer resolve, and each has a matching `=0`/untextured or
`=1`/textured build.

The GBuffer fragment now also binds the padded palette table at set 0 binding 7 and reads the live
palette count from the second push-constant `uvec4`; no record layout changed. Both GBuffer
permutations pass the direct compile and run the 1280x720 `--validation` capture with no VUID.

## 11. Resources read

Reference tree (read-only, in the main checkout). Only the technique is used;
no code, identifiers, shader text or byte layout was copied.

| Path:line | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterizer.ush:14-32` | raster triangle state, edge vectors, depth plane, backface flag |
| `.../NaniteRasterizer.ush:46-143` | setup: bounding rect, fixed-point subpixel origin, half-edge constants, top-left nudge for CCW, depth plane |
| `.../NaniteRasterizer.ush:165-197` | rectangle traversal with an incremental edge walk |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteWritePixel.ush:20-37` | one visibility write: depth-only `InterlockedMax`, otherwise a packed 64-bit max |
| `.../NaniteWritePixel.ush:48-63` | early depth test against the stored depth/id |
| `.../NaniteRasterizer.usf:85-90` | 64-lane raster workgroup for micro-triangles |
| `.../NaniteRasterizer.usf:500-520` | cluster raster entry and per-bin material setup |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterClear.usf:17-27` | clear to the empty visibility sentinel |
| `.../NaniteRasterClear.usf:33-59` | pixel and tiled clear dispatches |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteVertexDeformation.ush:120-148` | current and previous bone-transform offsets and a separately skinned previous position |
| `.../NaniteVertexDeformation.ush:495-503` | previous world position is transformed by the previous world-to-clip before velocity |
| `resources/godot/servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl:777-815` | previous vertex is evaluated through the previous scene data and previous transforms |
| `.../scene_forward_clustered.glsl:3200-3205` | motion vector from the previous clip position |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterizationCommon.ush:50-95` | subpixel coordinates, perspective-correct barycentrics |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteDepthExport.usf:83-96` | unpack the visibility pixel into depth/cluster/triangle |
| `.../NaniteDepthExport.usf:113-149` | compare against scene depth, then export depth/velocity/shading mask |
| `.../NaniteDepthExport.usf:190-207` | shading-mask packing and tile min/max depth |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteVisualize.usf:25-31` | debug output and visibility buffer inputs |
| `.../NaniteVisualize.usf:172-204` | triangle/cluster visualisation modes and Sobel edge filter |
| `.../NaniteVisualize.usf:285-295`, `822-825` | read the visibility pixel and write the debug image |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteRasterBinning.usf:1-45` | raster bin pass structure (read for the future binning step; not implemented here) |
| `resources/WickedEngine/WickedEngine/Utility/meshoptimizer/clusterizer.cpp:243-262` | triangle/vertex caps when forming a meshlet |
| `.../clusterizer.cpp:940-945` | recursive group split with triangle and vertex budgets |

Our contracts used for integration: `engine/renderer/strata/StrataSwRaster.h`
(key/fill rules), `engine/renderer/strata/StrataSwPass.h` (slot layout and
readback), `shaders/glsl/strata_sw_*.comp` (GPU mirror), and
`engine/renderer/include/whale/renderer/GBuffer.h:59-87` (the attribute contract
the visibility GBuffer resolve fills).
