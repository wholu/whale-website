---
title: "Virtual texturing: 4k ASTC, combinations, tap budget"
---
# Virtual texturing: 4k ASTC, combinations, tap budget

Status: implemented. This extends the `vtex`, `vtex-deferred` and `vtex-aniso`
features with a real 4096x4096 ASTC 4x4 cook product, a manifest-level
ASTC/BC7 product choice, the deferred and forward bindless/Umbra combinations,
and measured anisotropic tap budgets. The feature-off frame is unchanged.

The base product and runtime are documented in
[virtual-texturing](/whale-website/virtual-texturing/), the deferred permutation in
[virtual-texturing-deferred](/whale-website/virtual-texturing-deferred/), and the
anisotropic sampler and heat map in [vtex-aniso](/whale-website/vtex-aniso/).

## Cook format

ASTC is a second source pass at the same 128 px page geometry as BC7:

| Property | BC7 | ASTC 4x4 |
|---|---|---|
| Container magic / version | `WHLV` 1.0 | `WHLV` 1.0 |
| Header `format` | 2 (`TextureFormat::Bc7`) | 4 (`TextureFormat::Astc4x4`) |
| Block size | 4x4, 16 bytes | 4x4, 16 bytes |
| Blocks per page | 32x32 | 32x32 |
| Page payload | 16,384 bytes | 16,384 bytes |
| 4k pages / virtual entries | 1366 / 1372 | 1366 / 1372 |
| Tail mip | 6 | 6 |
| File size | 22,441,536 | 22,441,536 |

Because both codecs use 16-byte 4x4 blocks, the page directory, packed tail,
page table, offsets, hashes and alignment padding are structurally identical.
The only header difference is `format`; the page payload is ASTC instead of
BC7. `--vtex-astc` writes `vtex/<name>.astc.kvtex` next to the always-present
BC7 `vtex/<name>.kvtex`.

The manifest records the pair as `ProductKind::VirtualTexture` with
`sub = 0` (BC7) and `sub = 1` (ASTC 4x4). `ProductInfo::codec` stays the
generic payload codec (none/zstd); it is not a texture format. The cooker cache
accepts both `sub` values so an incremental cook reuses the ASTC sibling.

`asset::find_virtual_texture_product(asset, astc_supported)` is the selection
point:

- `astc_supported == true` and `sub = 1` present: ASTC;
- otherwise `sub = 0` (BC7);
- ASTC-only manifests still return the ASTC product so the loader can report a
  codec mismatch and try its own sibling fallback.

`renderer::vtex_format_supported()` gates both device format queries
(`Astc4x4Unorm` and `Astc4x4Srgb` for sRGB products) and
`VirtualTexture::create()`. An explicit `--vtex-file foo.astc.kvtex` on a
device without ASTC falls back to `foo.kvtex` when it exists.

ASTC 6x6 is rejected by `build_virtual_texture()`: 6x6 blocks do not tile a
128 px page exactly. There is no partial-page ASTC path.

## Cook evidence

Source: a generated 4096x4096 RGB PNG with a per-128-px-page hue and 16 fine
diagonal lines per page. The same source cooks BC7 and ASTC 4x4. Times are
process wall time on the Intel UHD development machine, astcenc 4.8.0 at
`ASTCENC_PRE_MEDIUM`:

| Cook | Output | Time |
|---|---|---:|
| BC7 only (`--vtex`) | 22,370,368-byte `.ktex`, 22,441,536-byte `.kvtex` | 52.5 s |
| BC7 + ASTC (`--vtex --vtex-astc`) | both `.kvtex` siblings, 22,441,536 bytes each | 271.9 s |

The ASTC encoder dominates the combined cook. The product is cached outside the
repository and reused for every capture; the cook is not part of the test
suite. SHA-256:

- BC7 `demo_4k.kvtex`: `A2B696794C1421FFEF9672D6092D22323E8AC221392BD7D615097452BAC15618`
- ASTC `demo_4k.astc.kvtex`: `8AA6669F7CE567D9A2D866434D5E38E87B803B96270701DAE64CCFA86826D0FA`

Header and page-directory checks on the ASTC product: 4096x4096, 13 mips,
tail mip 6, 1366 physical pages, 1372 virtual entries, 32x32 pages at mip 0,
data offset 60,992, first page offset 64-byte aligned, final page ends exactly
at `file_size`, one tail page at index 1365 covering mips 6..12. The atlas is
4736x4736 (1366 slots, 21.3 MiB).

## Combination matrix

All runs are 1280x720, 60 deterministic frames, 64 MiB VTEX budget, eight taps,
and the same 4k ASTC product. The sample discovers the ASTC `sub = 1` product
through the cooked manifest (`virtual texture codec: astc4x4`) on this device.

| Combination | Flags | Pixels vs reference | VUIDs | Resident / direct |
|---|---|---|---:|---|
| Deferred + VTEX | `--deferred` | reference | 0 | 74 pages / 1.16 MiB, 98.1% |
| Deferred + bindless + VTEX | `--deferred --bindless` | MAE 0, max delta 0 vs deferred | 0 | 74 pages / 1.16 MiB, 98.1% |
| Deferred + VTEX + Umbra | `--deferred --umbra` | reference | 0 | 74 pages / 1.16 MiB, 98.1% |
| Deferred + bindless + VTEX + Umbra | `--deferred --bindless --umbra` | MAE 0, max delta 0 vs deferred+Umbra | 0 | 74 pages / 1.16 MiB, 98.1% |
| Forward + VTEX + Umbra | `--umbra` | reference | 0 | 74 pages / 1.16 MiB, 98.1% |
| Forward + bindless + VTEX + Umbra | `--bindless --umbra` | MAE 0, max delta 0 vs forward+Umbra | 0 | 74 pages / 1.16 MiB, 98.1% |

Deferred and forward are different shading paths, not a parity pair: with the
same VTEX+Umbra content they measure MAE 0.15, max delta 11, and 0% of pixels
above a 2-LSB threshold. The bindless pairs are byte-identical at this camera,
including the GBuffer permutations, so bindless changes descriptor plumbing and
not sampling or shading.

Captures:

| File | Run | SHA-256 |
|---|---|---|
| `docs/screenshots/vtex-astc.png` | forward + VTEX, ASTC 4x4, eight taps | `E68246715CC177B36231BF557696AF888E50A9B44AE5CDFB12678C43DD2F2E4B` |
| `docs/screenshots/vtex-astc-combo.png` | deferred + bindless + VTEX + Umbra, ASTC 4x4, eight taps | `F422CE104633C04CE1598E303DED385D5B8A250AAD1218AC9ED7A506711B94EE` |

Both captures are 1280x720 and were produced from the same cooked product.

## Anisotropic tap budget

`--vtex-aniso 1|2|4|8` selects `VtexRuntimeOptions::max_aniso_taps`.
`renderer::vtex_aniso_budget()` clamps the request to
`[1, kVtexMaxAnisoTaps]`, disables the path at one tap, and writes
`log2(taps)` as `max_aniso_log2`. The shader caps `ratio_cover` with that value
and rounds the tap count up to the next power of two within the budget.

Measured on the same 4k ASTC product and camera, 60 frames, 64 MiB:

| Taps | Resident | Resident bytes | Direct hit rate (direct / fallback / miss) | Wall time | MAE vs 8 taps | Pixels >2 LSB |
|---:|---:|---:|---|---:|---:|---:|
| 1 | 29 / 1366 | 0.45 MiB | 96.8% (56,363 / 1,879 / 1) | 26.4 s | 1.83 | 38.2% |
| 2 | 59 / 1366 | 0.92 MiB | 98.3% (136,916 / 2,346 / 1) | 21.6 s | 0.52 | 12.5% |
| 4 | 72 / 1366 | 1.12 MiB | 98.2% (141,707 / 2,616 / 1) | 18.2 s | 0.24 | 6.2% |
| 8 | 74 / 1366 | 1.16 MiB | 98.1% (141,641 / 2,681 / 1) | 19.5 s | reference | reference |

Wall time includes process startup and is noisy at this scene cost; it is not a
GPU sampling timer. Residency and hit counters are deterministic for the same
camera.

The rule used here:

- eight taps stays the default because the measured set is 1.16 MiB of a
  64 MiB budget (1.8%) and the extra pages buy the finest anisotropic footprint;
- two taps is the best memory/quality trade for a tight budget: it keeps 0.92
  MiB, gains 1.5 points of direct hit rate over trilinear, and is within MAE
  0.52 of eight taps;
- four taps is the conservative visual choice (MAE 0.24, 6.2% >2 LSB) at
  0.04 MiB less than eight; the cost difference between four and eight taps is
  small at this camera, so there is no adaptive-default rule. An adaptive
  default would silently change quality, so the budget stays explicit.

## Shader validation

`glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Shader | Definitions | Result |
|---|---|---|
| `pbr.frag` | `VIRTUAL_TEXTURE=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 BINDLESS=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 UMBRA=1` | pass |
| `pbr.frag` | `VIRTUAL_TEXTURE=1 BINDLESS=1 UMBRA=1` | pass |
| `gbuffer.frag` | `VIRTUAL_TEXTURE=1 VTEX_SET=2` | pass |
| `gbuffer.frag` | `VIRTUAL_TEXTURE=1 VTEX_SET=2 BINDLESS=1` | pass |
| `vtex_debug.frag` | none | pass |
| `vtex_feedback.comp` | none | pass |
| `tests/shaders/vtex_sample.frag` | `VTEX_SET=0` | pass |

The normal `whale_shaders` target also compiles all 32 `pbr_vtex`, 32
`pbr_vtex_umbra`, 32 `bindless_vtex`, 32 `bindless_vtex_umbra` and the
`gbuffer_vtex` / `gbuffer_bindless_vtex` modules. Total explicit validations:
9 modules, 0 failures.

## Tests

`tests/unit/asset/test_virtual_texture.cpp`:

- `vtex_astc_4k_cook_matches_bc7_layout`: 4k ASTC page count, virtual entries,
  tail mip, header format, block/page size, 64-byte page offsets, final-page
  end, tail coverage of mips 6..12, and byte-size/page-table equality with BC7.
- `vtex_manifest_prefers_astc_only_when_supported`: ASTC-only-on-capable,
  BC7 fallback, ASTC-only last resort, and no virtual product.
- `vtex_astc_cook_and_validation`: 256 ASTC cook/header/size and 6x6 rejection.
- `vtex_anisotropy_ratio_and_tap_count`:
  `vtex_anisotropy_mip_pair_weights_and_disabled_parity`: tap selection and
  single-tap parity.

`tests/unit/renderer/test_vtex_deferred.cpp`:

- `vtex_aniso_tap_budget_selection`: 0/2/4/8/64 requests clamp to the shader
  budget and report the expected `log2`.
- `vtex_deferred_umbra_bindless_parity`: deferred + VTEX + Umbra against the
  bindless reference, exact pixels and zero VUIDs.
- `vtex_astc_selection_and_bc7_fallback`: device capability gate and the BC7
  runtime path.

Results: `whale_tests --filter vtex` = 27 tests, 0 failures;
`whale_tests --filter cook` = 34 tests, 0 failures.

## Limitations and risks

- ASTC cooking is a configure-time dependency (`-DWHALE_BUILD_ASTC=ON`, pinned
  astcenc 4.8.0) and costs several minutes for a 4k source. CI without the
  encoder still cooks BC7 and skips the ASTC sibling.
- Both codecs use 16 bytes per 4x4 block, so ASTC 4x4 is not a size win over
  BC7 in this container; it is a device-coverage option for ASTC-only GPUs.
  The container has no per-page codec switch: each product is one codec.
- The manifest product `codec` field is not a texture format. Tooling that
  predates this change and wrote `codec = 4` for ASTC will fail manifest
  validation (values above 2 are rejected); the cooker now writes `codec = 0`
  and `sub = 1`.
- ASTC 6x6 cannot tile a 128 px page and stays rejected.
- The tap-budget wall times are whole-process times, not isolated GPU timers.
  The residency and pixel evidence is deterministic; the time column is
  indicative.
- Multi-surface feedback remains a planar UV rectangle. Arbitrary meshes still
  need the surface-id/depth-mask pass described in the deferred document.

## Resources read

No code, names, formats or shader text was copied from `resources/`.

| Path | Use |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/VT/` | page-table, page-pool and mip-tail vocabulary |
| `resources/o3de/Gems/Atom/RHI/Code/Source/RHI/StreamingImagePool.cpp` | streaming image pool lifetime and upload ordering |
| `resources/godot/servers/rendering/renderer_rd/storage_rd/texture_storage.cpp` | ASTC/BC format selection and sampler state |
| `resources/WickedEngine/WickedEngine/wiTextureHelper.h` | texture helper vocabulary |
| `docs/cooked-format.md`, `docs/virtual-texturing.md`, `docs/virtual-texturing-deferred.md`, `docs/vtex-aniso.md` | existing product, page-table, sampling and evidence contracts |
| `docs/design/clean-room-policy.md`, `docs/design/naming.md` | clean-room and naming rules |
