---
title: "Virtual texturing: anisotropic sampling, heat map, ASTC"
---
# Virtual texturing: anisotropic sampling, heat map, ASTC

Status: implemented on branch `vtex-aniso`. It extends the `vtex` and
`vtex-deferred` lanes without changing the default feature-off frame. The
product format keeps version 1: the format field always existed, and the reader
now accepts the ASTC 4x4 value it reserved.

The base feature is documented in
[virtual-texturing](/whale-website/virtual-texturing/); the deferred permutation and
multi-surface ownership are in
[virtual-texturing-deferred](/whale-website/virtual-texturing-deferred/).

## What ships

| Piece | Where |
|---|---|
| Anisotropic tap budget, ratio clamp, major-axis taps, mip pair blend | `shaders/glsl/include/vtex.glsl` |
| Feedback LOD mirror of the sampler | `shaders/glsl/vtex_feedback.comp` |
| CPU reference `sample_cpu_aniso()` | `engine/asset/src/VtexResidency.cpp` |
| Per-page LRU recency in the page table's unused alpha | `engine/asset/include/whale/asset/VirtualTexture.h`, `pack_vtex_page_table_entry()` |
| CPU heat-map colour mirror | `asset::vtex_heat_color()` |
| Full page-state heat map, views 0/1/2/5 | `shaders/glsl/vtex_debug.frag` |
| Runtime tap/debug options | `renderer::VtexRuntimeOptions::max_aniso_taps`, `debug_view` |
| ASTC 4x4 cook, validation, BC7 fallback | `engine/asset/src/VirtualTextureCook.cpp`, `engine/asset/src/VirtualTexture.cpp`, `engine/renderer/src/VirtualTexture.cpp` |
| Cooker ASTC sibling | `tools/cooker/src/Cooker.cpp` (`--vtex-astc`) |
| Sample flags | `samples/pbr/main.cpp` (`--vtex-aniso`, `--vtex-debug [0|1|2|5]`) |
| RHI compressed copy bound check | `engine/rhi/src/VulkanDevice.cpp` (`copy_buffer_to_texture`) |

## Anisotropic sampling

The old reduction used `max(length(ddx * size), length(ddy * size))` and one
sample per mip. The new path keeps the same page/atlas resolver and changes
only how many samples are taken and where.

1. Scale the UV derivatives by the mip-0 size and split them into a major and a
   minor axis: `len_major = max(px, py)`, `len_minor = min(px, py)`.
2. `ratio_cover = min(log2(len_major / len_minor), log2(max_taps))`. The tap
   budget is 1, 2, 4 or 8, selected with `--vtex-aniso`; the default is 8.
3. The continuous LOD is `log2(len_major) - ratio_cover`. This is exactly the
   old isotropic LOD when the budget is one or the footprint is 1:1.
4. `mip_low = floor(lod)`, `mip_high = min(mip_low + 1, mip_count - 1)` and
   `weight = fract(lod)`. Both levels resolve independently through the page
   table, including ancestor sub-rectangles and the packed tail.
5. With more than one tap, spread the taps along the major derivative vector
   over `len_minor * (2^ratio_cover - 1)` texels, centred on the sample. Each
   tap cross-fades its own mip pair; the valid taps are averaged. A missing
   page still falls back through its ancestor, so anisotropic taps never open
   a hole.

`sample_cpu_aniso()` mirrors the shader: it reports the raw ratio, the clamped
ratio, LOD, mip pair, blend weight, tap count and each tap's lower/upper
`CpuSample`. `enabled == false` or `max_taps == 1` delegates to
`sample_cpu_trilinear()` and returns byte-identical page indices and weights.

The feedback pass applies the same reduction, so it requests the finer level
that the sampler actually reads. With the default eight-tap budget a 4k view
requests more mip-0/1 pages than the trilinear run; that is the expected
trade-off and shows up in the residency numbers below.

## Residency heat map

The page table's second texel had an unused alpha byte. It now carries a
0..255 recency value derived from the resident page's LRU touch sequence:
255 is the freshest, and four touch events cost one step. The value is
rebuilt whenever residency changes, so the heat map needs no second texture
and no extra upload.

`--vtex-debug 5` draws every mip level at once:

- one horizontal band per mip, each row a page row;
- the x axis is the page column;
- green = direct page, amber = resident ancestor, red = no valid entry;
- brightness is recency within each state, so a static camera keeps a visible
  gradient instead of saturating;
- empty cells in short rows use a faint alternating mip tint, and horizontal
  row separators keep adjacent pages distinct at 720p.

The legend strip along the bottom is four swatches (fresh direct, stale
direct, ancestor, missing) followed by a left-to-right fresh-to-stale ramp.
`asset::vtex_heat_color()` and the shader use the same piecewise mapping.

Views 0 (legacy split), 1 (sampled texture only) and 2 (residency only) are
unchanged; `--vtex-debug` without a number still selects view 0.

## ASTC alongside BC7

Both page codecs use 4x4 blocks of 16 bytes, so a 128x128 page remains exactly
16 KiB and the page directory, tail packing and page-table layout are
unchanged. The header `format` field is now validated as either
`TextureFormat::Bc7` (2) or `TextureFormat::Astc4x4` (4); no version bump is
needed because v1 already reserved the field for this. ASTC 6x6 is rejected:
its 6x6 blocks cannot tile a 128 px page exactly.

The cooker's `--vtex-astc` flag cooks a second source pass at ASTC 4x4 and
emits `vtex/<name>.astc.kvtex` next to the always-present BC7
`vtex/<name>.kvtex`. The manifest records the ASTC sibling as
`ProductKind::VirtualTexture`, `sub = 1`; the BC7 product is `sub = 0`. The
manifest `codec` field stays the generic payload codec (none/zstd), not a
texture format.

Selection is at load:

- `asset::find_virtual_texture_product()` returns the ASTC sibling when the
  device reports both `Astc4x4Unorm` and `Astc4x4Srgb` support, otherwise BC7;
- an explicit `--vtex-file foo.astc.kvtex` on a device without ASTC falls back
  to the sibling `foo.kvtex` when it exists, and otherwise fails with a
  codec-specific error;
- `renderer::vtex_format_supported()` is the single gate used by both the
  loader and `VirtualTexture::create()`.

`WHALE_BUILD_ASTC=ON` builds pinned astcenc 4.8.0. With it enabled the 4k source
cooks a real 4k ASTC sibling; both products are 22,441,536 bytes and share the
same page table. See [vtex-astc](/whale-website/vtex-astc/) for the cook, combination and
tap-budget evidence.

## Evidence

Captures are 1280x720, 60 deterministic frames, 64 MiB budget, forward PBR,
cooked from a generated 4096x4096 BC7 source with per-page hue and fine
diagonal detail. The BC7 cook took 39.5 s and produced 1366 physical pages,
1372 virtual entries, tail mip 6 and 22,441,536 bytes.

| Run | Tap budget | Resident | Direct hit rate | Frame time | Capture |
|---|---:|---|---:|---:|---|
| Anisotropic off (trilinear) | 1 | 29 / 1366 pages, 0.45 MiB | 96.8% (56,363 / 1,879 / 1) | 1.06 s | - |
| Anisotropic 2 taps | 2 | 59 / 1366 pages, 0.92 MiB | 98.3% (136,916 / 2,346 / 1) | 1.08 s | - |
| Anisotropic 4 taps | 4 | 72 / 1366 pages, 1.12 MiB | 98.2% (141,707 / 2,616 / 1) | 1.06 s | - |
| Anisotropic on | 8 | 74 / 1366 pages, 1.16 MiB | 98.1% (141,641 / 2,681 / 1) | 1.10 s | `docs/screenshots/vtex-aniso.png` |
| Heat map | 8 | 74 / 1366 pages, 1.16 MiB | 98.1% | 1.09 s | `docs/screenshots/vtex-heatmap.png` |

The tap budget trades atlas residency for sampling quality: 8 taps raise the
direct hit rate by 1.3 points over trilinear but hold 45 more pages (0.71 MiB),
because the minor-axis LOD is finer than the old max-axis LOD. Two taps capture
most of that gain at 0.47 MiB less than eight. Wall time is flat within
run-to-run noise at this camera and budget (sampling cost is hidden by the
deferred/forward scene work, not measured as a separate GPU timer).

The trilinear and eight-tap images differ by MAE 1.94 in 8-bit units, max
delta 67, with 35.4% of pixels above a 2-LSB threshold. Against eight taps,
two taps measure MAE 0.52 (12.5% >2 LSB) and four taps MAE 0.24 (6.2% >2 LSB).
That difference is concentrated on the tiled floor, which is the intended
target of the change.

## Shader validation

`glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Shader | Definitions | Result |
|---|---|---|
| `vtex_debug.frag` | none | pass |
| `vtex_feedback.comp` | none | pass |
| `gbuffer.frag` | `VIRTUAL_TEXTURE=1 VTEX_SET=2` | pass |
| `gbuffer.frag` | `VIRTUAL_TEXTURE=1 VTEX_SET=2 BINDLESS=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 BINDLESS=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 UMBRA=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 BINDLESS=1 UMBRA=1` | pass |
| `tests/shaders/vtex_sample.frag` | `VTEX_SET=0` | pass |

The CMake `whale_shaders` target additionally compiled all 32 `pbr_vtex` and 32
`pbr_vtex_umbra` permutations plus the bindless GBuffer modules, so the VTEX set
layout changes are covered by the normal shader build. Total explicit
validations: 9 modules, 0 failures.

## Tests

`tests/unit/asset/test_virtual_texture.cpp`:

- `vtex_anisotropy_ratio_and_tap_count`: 1:1 -> 1 tap, 4:1 -> 4, 8:1 -> 8,
  32:1 clamped to a 4-tap budget, and the LOD offset from the clamp.
- `vtex_anisotropy_mip_pair_weights_and_disabled_parity`: fractional LOD,
  lower/upper weights, per-tap resolution, distinct outer tap coordinates, and
  exact disabled/single-tap parity with `sample_cpu_trilinear()`.
- `vtex_heat_map_colour_mapping`: missing/direct/ancestor ramps and the
  recency byte round-trip through the packed page-table alpha.
- `vtex_astc_cook_and_validation` and `vtex_astc_4k_cook_matches_bc7_layout`:
  ASTC 4x4 cook, header/format/size checks, 4k page/tail/atlas layout,
  deterministic page-table equality with BC7, invalid codec rejection, and
  ASTC 6x6 rejection.
- `vtex_manifest_prefers_astc_only_when_supported`: ASTC/BC7 product selection
  from the manifest for capable and fallback devices.

`tests/unit/renderer/test_vtex_deferred.cpp`:

- `vtex_astc_selection_and_bc7_fallback`: device capability gate, BC7 runtime
  creation, ASTC creation only when supported, and the codec-specific error on
  unsupported hardware.
- `vtex_aniso_tap_budget_selection`: 1/2/4/8 tap clamping and the log2 budget
  written to the shader.
- `vtex_deferred_umbra_bindless_parity`: deferred + VTEX + Umbra against the
  bindless reference, exact pixels and zero VUIDs.

`whale_tests --filter vtex`: 27 tests, 0 failures.

## Limitations and follow-ups

- The tap count rounds up to the next power of two within the budget, so a
  2.5:1 footprint uses four taps. The taps are not weighted by their coverage.
- Feedback still requests one page per tile (the finer level of the pair).
- ASTC 6x6 virtual pages remain unsupported because 6x6 blocks do not tile a
  128 px page; ASTC 4x4 is the only virtual codec beyond BC7.
- The cooker emits both products only when `--vtex-astc` is explicit; there is
  no manifest-level per-asset ASTC switch yet.
- The ASTC 4k product is byte-identical in layout to BC7; only the page payload
  differs. ASTC 6x6 remains rejected.
- The heat map shows residency state and LRU recency, not a feedback histogram
  or per-tile request count.
- Multi-surface feedback is still a planar UV rectangle; arbitrary meshes need
  the surface-id/depth-mask pass noted in the deferred document.

## Resources read

The brief's `Private/VirtualTexturing` and
`Gems/Atom/Feature/Common/Code/Source/StreamingImage` directories are not
present in this trimmed `resources/` checkout. The closest available contracts
were read; no code, names, formats or shader text was copied.

| Path | Use |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VT/VirtualTextureShared.h` | page-table update and physical tile location vocabulary |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VT/` | available virtual-texture producers, page map and page pool contracts |
| `resources/o3de/Gems/Atom/RHI/Code/Include/Atom/RHI/StreamingImagePool.h` | tail-mip baseline residency and expansion/trim requests |
| `resources/o3de/Gems/Atom/RHI/Code/Source/RHI/StreamingImagePool.cpp` | streaming image pool lifetime and upload ordering |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/material_storage.cpp` | anisotropy sampler state (`anisotropy_max = 1 << level`) |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/texture_storage.h` | texture/sampler storage contracts |
| `resources/WickedEngine/WickedEngine/wiTextureHelper.h` | texture helper vocabulary; no virtual residency path |
| `docs/design/clean-room-policy.md` | clean-room rules |
| `docs/design/naming.md` | naming vocabulary |
| `docs/virtual-texturing.md`, `docs/virtual-texturing-deferred.md` | existing product, page-table and sampling contracts |
