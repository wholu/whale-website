---
title: "Virtual texturing (P1)"
---
# Virtual texturing (P1)

Status: implemented on branch `vtex`, extended on `vtex-deferred`,
`vtex-aniso` and `vtex-astc`. Default output is unchanged; the feature is
opt-in with `--vtex`. The demo below is a cooked 4096x4096 source with 128 px
pages, a packed mip tail, a CPU residency model, GPU tile/mip feedback, a
frame-counted readback ring, staged atlas uploads, anisotropic mip-pair
sampling, and mip/parent/fallback sampling with no holes. The deferred GBuffer
permutation, multi-surface ownership and the cross-fade evidence are in
[virtual-texturing-deferred](/whale-website/virtual-texturing-deferred/). Anisotropic
taps, the full residency heat map and the ASTC 4x4 sibling are in
[vtex-aniso](/whale-website/vtex-aniso/); the 4k ASTC cook, combination matrix and
tap-budget table are in [vtex-astc](/whale-website/vtex-astc/).

## What ships

| Piece | Where |
|---|---|
| Deterministic `.kvtex` cook product | `engine/asset/src/VirtualTextureCook.cpp` |
| Product reader and validator | `engine/asset/src/VirtualTexture.cpp` |
| CPU page table, residency, LRU, CPU sampler | `engine/asset/src/VtexResidency.cpp` |
| GPU atlas, page table, feedback ring, uploads, debug | `engine/renderer/src/VirtualTexture.cpp` |
| Feedback compute shader | `shaders/glsl/vtex_feedback.comp` |
| Sampling include, anisotropic taps, debug views | `shaders/glsl/include/vtex.glsl`, `shaders/glsl/vtex_debug.frag` |
| ASTC 4x4 cook sibling and BC7 fallback | `engine/asset/src/VirtualTextureCook.cpp`, `engine/renderer/src/VirtualTexture.cpp` |
| Deferred GBuffer permutation | `shaders/glsl/gbuffer.frag` (`VIRTUAL_TEXTURE=1`, set 2) |
| Cooker flag and manifest product | `tools/cooker/src/Cooker.cpp` (`--vtex`) |
| Sample flags | `samples/pbr/main.cpp` (`--vtex`, `--vtex-debug`, `--vtex-surfaces`) |

The format is documented in [cooked-format.md](cooked-format.md#kvtex-virtual-texture-product).
The sibling `.ktex` product is always cooked; `.kvtex` is additive.

## Page math

A 4096x4096 source has 13 mip levels. Pages are 128x128 BC7 texels (32x32
blocks, 16 KiB). Levels that are too small for a page are packed into one shared
tail page, largest level first:

| Mip | Size | Pages | Storage |
|---:|---:|---:|---|
| 0 | 4096 | 32x32 = 1024 | regular |
| 1 | 2048 | 16x16 = 256 | regular |
| 2 | 1024 | 8x8 = 64 | regular |
| 3 | 512 | 4x4 = 16 | regular |
| 4 | 256 | 2x2 = 4 | regular |
| 5 | 128 | 1x1 = 1 | regular |
| 6..12 | 64..1 | 1 each | packed tail |

The product has 1366 physical pages (1365 regular + 1 tail) and 1372 virtual
page-table entries. On disk it is 22,441,536 bytes; the sibling `.ktex` is
22,370,368 bytes. The product is byte-identical across cooks (the cook hash and
the unit test both cover this).

## Runtime

1. **Page table.** A flattened `u32` table is resolved on the CPU and packed
   into an Rgba8 texture: two texels per entry hold
   `(slot_lo, slot_hi, offset_x, offset_y)` and
   `(region_x, region_y, flags, unused)`.
2. **Residency.** Pages are identified by their physical index. Feedback is
   deduplicated per physical page and per frame. `schedule()` admits missing
   pages in coarse-mip-first order, then LRU-evicts when the atlas has no free
   slot. The atlas slot count is derived from `budget_bytes / 16384`, so the
   hard budget is enforced by construction.
3. **Tail preload.** The packed tail page is requested and scheduled at
   creation. Every virtual page therefore has a valid ancestor from frame zero;
   the fallback colour is only reachable with a sub-page budget.
4. **GPU feedback.** A compute pass reprojects the opaque depth buffer onto the
   one virtual-textured plane, computes screen-space UV derivatives, selects a
   mip, and writes the virtual page index as four raw bytes into an Rgba8
   storage image. Tiles with no surface write `0xFFFFFFFF`.
5. **Frame-slot ring.** The request image is copied to a host-visible staging
   buffer in the same frame. `begin_frame(N)` reads the slot copied on frame
   `N - R`, where `R = Device::frames_in_flight()` (two by default, three with
   `--frames-in-flight 3`), so no frame waits on a GPU readback and only a slot
   whose fence retired is read. Ring slots are sentinel-filled with `0xFF` and
   are not read before `R` complete frames have been recorded. At depth 3 the
   feedback latency is one frame longer; that is the cost of not waiting on the
   `N - 2` fence.
6. **Uploads.** Missing pages are copied from a host-visible page staging ring
   into the BC7 atlas at their slot origin; the page table is re-uploaded in the
   same command buffer whenever residency changed. Atlas and table are
   transitioned `TransferDst -> ShaderRead` before the opaque pass.
7. **Sampling.** `vtex.glsl` wraps UV per material repeat, splits the
   derivatives into major/minor axes, and offsets the LOD by the anisotropy
   that the tap budget can cover. Each tap resolves the lower and upper mip
   independently and cross-fades them; up to eight taps are averaged along the
   major axis. Each level fetches both page-table texels and maps the local
   page coordinate into the stored resident sub-rectangle. Parent pages use a
   scaled sub-rectangle; the packed tail uses the block region recorded per
   level. A missing entry uses the product fallback colour. Linear filtering is
   clamped inside the resident sub-rectangle so a page cannot bleed into its
   atlas neighbour. A tap budget of one reproduces the old isotropic trilinear
   path exactly.
8. **Budget.** `--vtex-budget-mb N` sets `VtexRuntimeOptions::budget_bytes`. The
   unit tests cover the LRU order, the budget cap, and feedback dedup; the demo
   runs use 64 MiB and 2 MiB to show the full and tight cases.

The 4k product's atlas is 4736x4736 (1366 slots, 21.3 MiB). At 64 MiB the
eight-tap demo settles at 74 resident pages / 1.16 MiB and a 98.1% direct hit
rate (141,641 direct, 2,681 ancestor fallback, 1 cold miss) after 60 frames.
The remaining surface is covered by the packed tail, so there are no holes while
pages stream in. The tap-budget trade-off is tabulated in
[vtex-astc.md](vtex-astc.md#anisotropic-tap-budget).

## Sample usage

```sh
whale_cook -m manifest.json -o cooked --vtex --vtex-astc --repro
whale_pbr --deterministic --frames 60 --width 1280 --height 720 \
        --cooked cooked --vtex --vtex-budget-mb 64 \
        --dump-frame vtex-on.png
whale_pbr ... --vtex-file cooked/vtex/demo_4k.astc.kvtex --vtex-budget-mb 64 \
        --dump-frame vtex-astc.png
whale_pbr ... --deferred --bindless --umbra --dump-frame vtex-astc-combo.png
whale_pbr ... --vtex-debug --dump-frame vtex-debug.png
whale_pbr ... --vtex-aniso 8 --dump-frame vtex-aniso.png
whale_pbr ... --vtex-debug 5 --dump-frame vtex-heatmap.png
```

`--vtex-aniso 1|2|4|8` sets the anisotropic tap budget; one is the old
isotropic path. The default remains eight: at 64 MiB the measured residency is
well below the budget, so changing the default would be a silent quality
change. Use two or four taps to cut the resident set when memory is tight; the
full trade-off is in [vtex-astc.md](vtex-astc.md#anisotropic-tap-budget).
`--vtex-debug` keeps the legacy split view; `--vtex-debug 5` selects the full
page-state heat map described in [vtex-aniso.md](vtex-aniso.md#residency-heat-map).

`--vtex` replaces the checker floor's base colour with the virtual product and
works on both the forward PBR path and the deferred GBuffer path. `--deferred`
selects the `gbuffer_vtex` permutation (set 2); the forward path uses
`pbr_vtex` (set 4). With `--strata-geometry-pages`, a virtual-textured item can
also take the Strata page draw: the page vertex stage feeds the same
`pbr_vtex`/`gbuffer_vtex` fragment module and the runtime's descriptor set
(forward set 4, deferred set 2), and the page GBuffer depth continues to drive
virtual-texture feedback and residency. See
[virtual-texturing-deferred.md](virtual-texturing-deferred.md#permutations-and-descriptor-layout). `--vtex-file` loads a product directly; without it, the
first asset in a `--cooked` manifest with a virtual product is used, and
`asset::find_virtual_texture_product()` prefers the ASTC sibling only on a
device that reports both ASTC 4x4 formats, otherwise it selects BC7.
`--vtex-uploads` caps pages per frame (default 32) and `--vtex-tile` sets the
feedback tile size (default 16). `--vtex-surfaces 2` adds a second independent
surface (a backdrop wall) with its own page table, atlas and feedback plane.
The other material maps (normal, ORM, emissive) stay on the regular material
set. With `--bindless` they move to the shared bindless array instead: the
dedicated `BINDLESS+VIRTUAL_TEXTURE` forward and GBuffer permutations take base
colour from the virtual product and sample normal/ORM/emissive through the
array. The combined `BINDLESS+VIRTUAL_TEXTURE+UMBRA` forward permutation keeps
the paged receiver at set 3; the non-bindless `VIRTUAL_TEXTURE+UMBRA`
reference uses its own family so both runs resolve the same shadows.

The debug view splits the screen: the left half samples the virtual product at
mip 3 over the floor's 10x UV tiling; the right half shows the residency state
of the page selected for that UV — green direct, yellow ancestor fallback, red
missing. `--vtex-debug` is shown in `docs/screenshots/vtex-debug.png`.

## Evidence on this branch

| Check | Result |
|---|---|
| Build | `scripts/build-with-lock.ps1 -Lane vtex -Priority normal -Configure -Parallel 2` exits 0 |
| Tests | `whale_tests`: 981 tests, 0 failures; `ctest`: 17/17 |
| 4k cook | 1366 pages, 1372 virtual entries, tail mip 6, 22,441,536 bytes |
| 4k A/B | `docs/screenshots/vtex-baseline.png` vs `docs/screenshots/vtex-on.png` (1280x720, 60 deterministic frames) |
| Debug | `docs/screenshots/vtex-debug.png` |
| Validation | zero VUID/errors in the feature-on and debug logs |
| Budget | 64 MiB: 19-20 pages / 0.30-0.31 MiB, 98.3% direct; 2 MiB: 20 pages, 99.3% direct; 0.1 MiB: 6 pages, 82.3% direct + ancestor fallback, 0 holes |
| Default | feature-off path never creates a `VirtualTexture`; two 1280x720 captures taken before/after the VT integration are byte-identical (SHA-256 `A3B1829A75C938CA675B039F2B0700E33B9658392E223313E6BE7C95E77827AB`) |
| Deferred + trilinear + 2 surfaces | `vtex-deferred` lane: 15 vtex tests / 12 deferred tests pass, 39 shaders validate, captures `docs/screenshots/vtex-deferred-*.png`; details in [virtual-texturing-deferred](/whale-website/virtual-texturing-deferred/) |
| Anisotropic + heat map + ASTC | `vtex-aniso` lane: 23 vtex tests pass, 8 explicit shader modules validate, 8-tap run 98.1% direct at 74 pages / 1.16 MiB, captures `docs/screenshots/vtex-aniso.png` and `docs/screenshots/vtex-heatmap.png`; details in [vtex-aniso](/whale-website/vtex-aniso/) |
| 4k ASTC + combinations + tap budget | `vtex-astc` lane: `WHALE_BUILD_ASTC=ON`, 4096x4096 ASTC 4x4 sibling 22,441,536 bytes (1366 pages / 1372 entries / tail mip 6), identical container layout to BC7; 27 vtex tests pass; deferred+VTEX, deferred+bindless+VTEX, deferred+VTEX+Umbra and forward+bindless+VTEX+Umbra are pixel-identical to their non-bindless references (MAE 0, 0 VUIDs); captures `docs/screenshots/vtex-astc.png` and `docs/screenshots/vtex-astc-combo.png`; details in [vtex-astc](/whale-website/vtex-astc/) |
| Bindless + VTEX | `--bindless --vtex` vs `--vtex` and `--deferred --bindless --vtex` vs `--deferred --vtex` are pixel-identical (MAE 0, SSIM 1, max delta 0, 0 bad pixels); `--bindless --vtex --umbra` vs `--vtex --umbra` is also exact. 1280x720 capture `docs/screenshots/bindless-vtex.png`; validation clean. See [bindless.md](bindless.md#capture-and-validation) |
| Strata page + VTEX | `--deferred --vtex` with `--strata-geometry-pages` reports `page geometry 56 item(s) (1 skinned, 1 VTEX), flat 0 item(s)`, settles at 22 / 22 resident pages / 42.4% direct, and matches the flat VTEX reference at 7 bad pixels / 921,600 (0.0008% > 2 LSB), SSIM 0.999997; 1280x720 SHA-256 `162312CC…0961`, zero VUID/leaks. See [strata-geometry-pages.md](strata-geometry-pages.md#64-vtex-page-capture-and-non-vtex-identity) |

## Tests

New asset tests in `tests/unit/asset/test_virtual_texture.cpp`:

* 4k page table math (page counts, tail mip, tail slot layout, page range)
* deterministic cook, parse round-trip, corrupt manifest/page/payload rejection
* pak round-trip of a `.kvtex` product
* mip fallback (tail and parent sub-rectangles)
* LRU eviction and budget cap
* feedback dedup and per-frame upload cap
* page-table texel packing, including the recency byte in the unused alpha
* tail-preload coverage of every virtual page
* CPU sampler vs shader math (mip selection, atlas coordinate, anisotropy clamp)
* anisotropic ratio, 1/4/8 tap counts, clamp, mip-pair weights and disabled parity
* heat-map colour mapping for direct, ancestor, missing and stale states
* ASTC 4x4 cook/header/size validation, 4k page/tail/atlas parity with BC7,
  manifest ASTC/BC7 product selection and ASTC 6x6 rejection
* runtime ASTC capability selection and BC7 fallback

The texture cooker test also checks that `--vtex` emits the sibling product,
sets the manifest flag, and records the expected product list. The `whale_tests`
suite passes with 27 vtex tests and 34 cook tests.

## Limitations and deviations

* BC7 is the default and always-present sibling. `--vtex-astc` adds an ASTC
  4x4 `.astc.kvtex` product when the cooker is configured with
  `-DWHALE_BUILD_ASTC=ON`; the manifest records it as `sub = 1` and
  `asset::find_virtual_texture_product()` selects it only on capable devices,
  falling back to BC7 otherwise. ASTC 6x6 pages are not supported because 6x6
  blocks do not tile a 128 px page. See
  [vtex-astc.md](vtex-astc.md#cook-format).
* Mip selection follows the minor axis and cross-fades two levels. Up to eight
  anisotropic taps run along the major axis (`--vtex-aniso`, default 8); one
  tap is the old isotropic path. The CPU sampler exposes the same ratio, tap,
  mip and weight math for tests.
* `--vtex-surfaces 2` creates a second planar surface (the wall) with its own
  residency, page table and feedback plane. Arbitrary meshes still need a
  surface-id/depth-mask pass; feedback is a plane-rectangle test, not a
  per-pixel surface id.
* LRU is per surface/product. There is no global atlas allocator across
  products yet.
* Feedback requests the lower mip of the trilinear pair; the upper level is
  covered by ancestor fallback until it is requested directly.
* `--vtex --umbra` runs on both paths. The forward path selects
  `pbr_vtex_umbra` and binds the paged receiver at set 3; the deferred path
  leaves shadows to the Umbra deferred lighting pass. The bindless combinations
  use the matching `bindless_vtex` / `bindless_vtex_umbra` families with
  identical shading.
* `--vtex --gpu-skin` still falls back to the per-material path when combined
  with `--bindless`, because the cache read path owns forward set 4 and has no
  bindless vertex module.
* Debug view 0 is still a residency preview pinned to mip 3. View 5 is the
  full page-state/mip/recency heat map; it is not a feedback histogram.
* At a very tight budget, a static view keeps the already-resident pages and
  serves the rest from ancestors rather than thrashing every frame. The LRU
  order is exercised by the unit tests and by camera movement in interactive
  runs.

## Sources read

| Path | Use |
|---|---|
| `docs/cooked-format.md:1` | `.ktex`/manifest/pak conventions reused by `.kvtex` |
| `engine/asset/include/whale/asset/CookedTexture.h:1` | mip chain and BC7 block layout |
| `engine/asset/src/CookedTexture.cpp:1` | mip generation and edge-block clamping |
| `engine/asset/include/whale/asset/Pak.h:1` | product-kind and pak path vocabulary |
| `engine/renderer/src/FrameGraph.cpp:1` | pass liveness, imported resources, read/write versioning |
| `engine/renderer/src/ShaderLibrary.cpp:40` | permutation and fragment-module loading |
| `engine/rhi/include/whale/rhi/Resources.h:184` | texture/buffer/descriptor contracts |
| `shaders/glsl/pbr.frag:113` | base-colour sample point replaced by the vtex include |
| `shaders/glsl/fullscreen.vert:1` | debug fullscreen triangle |

Public references for the technique (design only; no code or formats copied):
van Waveren, "Software Virtual Textures" and id Tech 5 virtual-texturing talks;
the classic page-table + feedback + LRU structure is used with this project's
own constants and byte layouts.

`resources/` was not modified. The `vtex-aniso` lane read the closest
available VT/streaming contracts; the exact paths are listed in
[vtex-aniso.md](vtex-aniso.md#resources-read).
