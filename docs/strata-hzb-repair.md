---
title: "Strata HZB repair pass and half-resolution mip 0 (R11c)"
---
# Strata HZB repair pass and half-resolution mip 0 (R11c)

Status: implemented; `--strata-hzb` now runs the full main + repair pair with a
half-resolution mip 0. Owner lane: `strata-hzb2`. Base commit: `bd012cd`.
Last updated: 2026-11-03. See `docs/strata-hzb.md` for the base pyramid and box
test; this document covers the follow-up slice.

This finishes the two open items from `docs/strata-hzb.md` §9: the
current-frame post/repair pass that removes one-frame popping behind a moving
occluder, and the half-resolution mip 0 that removes the full-resolution build
dispatch.

## 1. Flags

| Flag | Meaning |
|---|---|
| `--strata-hzb` | Previous-frame pyramid + main cull + current-frame repair; half-res mip 0 |
| `--strata-hzb-half` | Explicitly select half-res mip 0 (the default) |
| `--strata-hzb-full` | Full-resolution mip 0 for the cost matrix / old behaviour |
| `--strata-hzb-no-repair` | Main cull only (the merged R11b behaviour) |
| `--strata-hzb-demo` | Deterministic moving-occluder scene used by the capture |
| `--strata-census-frame N` | Frame index for the one-shot cut census (default 3) |
| `--strata-census-csv PATH` | Write the census as one CSV row |

`--strata-hzb-no-repair` and `--strata-hzb-full` are measurement and fallback
switches; plain `--strata-hzb` is the supported path.

## 2. Frame contract

```text
frame N-1  cull vs slot N-1  -> main indirect draw -> build slot N-1
frame N    cull vs slot N-1  -> main indirect draw
           build slot N      (after this frame's opaque depth is complete)
           repair cull       (re-test only main's rejected list against slot N)
           repair indirect draw (survivors only)
```

The build pass was previously registered before the geometry pass, which made
the frame-graph WAR edge run it *before* the depth write; it now lives in the
same branch as the geometry pass, after it and before lighting. The build reads
the current frame's depth, so the pyramid frame `N+1` culls against is exactly
one frame old.

Two indirect draws per material batch:

* main: `args_buffer()` / `count_buffer()` (unchanged);
* repair: `repair_args_buffer()` / `repair_count_buffer()` (new).

The lists are disjoint by construction: the main path either appends to the
visible list or to the rejected list, never both. A cluster is therefore drawn
at most once per frame. The repair raster pass loads the colour/depth it
re-enters (`load_color = true`, `load_depth = true`), so the repaired clusters
depth-test against the already rendered occluders.

## 3. Shader modes

`strata_cull.comp` has one pipeline and one push constant (`uvec4 mode`):

| Mode | Input | Output |
|---|---|---|
| 0 (main) | full cluster table, cut + frustum + HZB | main args/count/visible, or the rejected list |
| 1 (repair) | the frozen rejected list only | repair args/count/visible |

Repair reads binding 5 from the *current* slot; main reads the previous slot.
Both use the same uniform block, so the model matrices, error threshold and HZB
shape cannot drift between the two dispatches. `record_repair()` refuses a frame
index that did not run `record()` for the same culler.

## 4. Half-resolution mip 0

Mip 0 extent is `max((extent + 1) / 2, 1)` per axis
(`strata_hzb_mip0_extent()` in `StrataHzb.h`). Rounding up keeps the trailing
odd row/column represented; the last texel of an odd extent is treated as fully
covered as soon as the rect reaches the last pixel.

* Level 0 reduces the 2 x 2 full-resolution depth block at `2 * position`,
  clamping at the sampled extent.
* Level `l` still reduces a 2 x 2 block of level `l-1`.
* A level-`l` texel covers `2^(l+1)` full-resolution pixels, so the covered-rect
  math uses `span = 1 << (level + 1)` for half and `1 << level` for full. The
  CPU mirror is `strata_hzb_texel_rect_cpu()`; the shader mirror is `hzb_rect()`.
* Half and full pyramids are bit-identical in content: half level 0 equals full
  level 1, half level 1 equals full level 2, ... (pinned by
  `strata_hzb_half_mip_matches_full_reduction` and the GPU parity test).

At 1280x720 the chain drops from 11 full-resolution levels (1,229,760 texels,
9.37 MB per slot) to 10 levels over a 640x360 mip 0 (2.34 MB per slot).

## 5. Cost (Intel UHD, 1280x720, 30 headless frames, default PBR scene)

Mean GPU milliseconds over frames 1-29 from `--profile --profile-csv`:

| Pass | HZB off | half + repair | full + repair | half, no repair |
|---|---:|---:|---:|---:|
| `strata.cull` | 0.944 | 1.500 | 1.707 | 1.368 |
| `strata.hzb.build` | — | **0.312** | 1.558 | 0.301 |
| `strata.repair.cull` | — | 0.362 | 0.389 | — |
| `gbuffer.repair` | — | 0.059 | 0.052 | — |
| frame graph total | 19.553 | 21.595 | 22.072 | 20.033 |

Half-res mip 0 removes 80% of the build cost (1.558 → 0.312 ms). Repair costs
about 0.42 ms (0.362 cull + 0.059 draw) and is cheaper than the full-mip build it
replaces: half+repair adds 2.04 ms over HZB off, full+repair adds 2.52 ms. The
sample scenes still produce no rejections (1,874 / 1,874 clusters); the demo and
the controlled GPU tests are where the cut does work.

## 6. Census

The one-shot census now reports all three counts:

```text
cut census: pre-repair rejected 841, repaired 402, final visible 1462 of 1901
            (HZB on, mip 0 half, repair on)
```

`--strata-census-csv` writes
`frame,scene,hzb,mip0,repair,clusters,pre_repair_rejected,repaired,final_visible`.
The same numbers are also visible per pass in the profiler CSV
(`strata.repair.cull`, `gbuffer.repair` / `pbr.opaque.repair`).

## 7. Deterministic moving-occluder proof

`--strata-hzb-demo` adds a wall that sweeps right at 0.5 units per rendered
frame in front of a 9 x 3 grid of Strata boxes. At frame 7 the wall's left edge
covers the left columns; at frame 8 it has passed them. The frame-7 pyramid
rejects them in the main pass, and the frame-8 repair pass restores exactly the
newly visible columns on the same frame.

Measured at frame 8, 1280x720, half mip 0:

```text
cut census: pre-repair rejected 841, repaired 402, final visible 1462 of 1901
```

`--strata-hzb-no-repair` at the same frame shows 1,060 visible: the repaired
columns are missing. The capture pair is the visual proof;
`docs/screenshots/strata-hzb-repair.png` is the repair frame.

The demo wall uses one `Material` per frame slot. A `Material` owns a single
host-visible uniform block, and the CPU can run ahead of the GPU; ringing the
wall material keeps each frame's model stable while that frame is in flight.
This is a demo correctness detail, not part of the HZB algorithm.

## 8. Fallbacks

Everything in `docs/strata-hzb.md` §3 still holds. Repair adds:

| Condition | Result |
|---|---|
| HZB build failed or the extent exceeds the slot | repair cull is not recorded; main list is final |
| repair disabled / no Strata items | no repair passes are registered |
| invalid current pyramid | repair list is empty; nothing extra is drawn |
| rejected cluster still occluded | stays out of both lists |
| alpha-masked deferred item | repaired in `pbr.forward_overlay.repair` after lighting |
| `record_repair()` on a frame without `record()` | returns false; no draw is issued |

The HZB still never promotes a cluster the cut did not select, and the enabled
path remains a subset of the unfiltered cut. Half mip 0 changes *which* occlusions
are found (coarser cells), not the conservatism: incomplete cells and empty
pixels still force "visible".

## 9. Shader validation matrix

`glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include`:

| Shader | Result |
|---|---|
| `shaders/glsl/strata_hzb_build.comp` | pass (half mip 0 level 0) |
| `shaders/glsl/strata_cull.comp` | pass (repair mode, bindings 6/7, half rect math) |

Both are also compiled by `samples/CMakeLists.txt` and `tests/CMakeLists.txt`
on every build.

## 10. Tests

`tests/unit/renderer/test_strata_hzb.cpp` (15 tests, 0 failures):

| Test | Assertion |
|---|---|
| `strata_hzb_half_mip_matches_full_reduction` | mip0 rounding (even/odd/1 px); every half level equals full level + 1; flat-wall decisions match |
| `strata_hzb_half_rect_rounding` | 2 px/texel coverage, half-cell rects rejected, tail texel at odd extents, full-res 1:1 |
| `strata_hzb_repair_restores_exactly_the_newly_visible_set` | previous wall rejects A/C, current wall restores only A; no double draw; still-hidden stays hidden; deterministic; wall removed restores both |
| `strata_hzb_gpu_half_build_matches_cpu` | GPU half pyramid == CPU reference (worst delta 0.0 over 21 texels) |
| `strata_hzb_gpu_repair_restores_the_dynamic_occluder` | GPU main rejects 2, repair restores exactly 1, CPU agrees, still-rejected control, no double draw |

The existing full-resolution tests and the off-path parity test
(`strata_hzb_active_is_a_subset_and_off_matches`) still pass.

## 11. Capture

`docs/screenshots/strata-hzb-repair.png`, 1280x720, validation on:

```text
whale_pbr --strata-hzb-demo --deferred --headless --deterministic
        --width 1280 --height 720 --frames 9 --strata-census-frame 8
        --validation --dump-frame docs/screenshots/strata-hzb-repair.png
```

Log: `HZB pyramid 1280x720 (mip 0 640x360, 10 levels, half-res mip 0)`,
`repair cull recorded 83 culler(s)`, `HZB occlusion active: 10 levels ...`,
`cut census: pre-repair rejected 841, repaired 402, final visible 1462 of 1901`,
exit 0, no validation errors, no leaked objects.

## 12. Resources read (read-only, main checkout)

No reference code, shader text, identifiers or layouts were copied.

| Path | What was used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteHZBCull.ush` | hard-coded half-resolution HZB mip 0, rect -> mip selection, conservative far test |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteCullingCommon.ush` | AABB/cull contract via the runtime notes (technique only) |
| `resources/UnrealEngine/Engine/Shaders/Private/HZB.ush`, `HZBTracing.ush` | path inventory and the main/post ordering contract |
| `resources/WickedEngine/WickedEngine/shaders` | path search only; no cluster HZB path found |
| `resources/godot/servers/rendering/renderer_rd` | path search only; no HZB occlusion path found |

The algorithm remains the public hierarchical-Z contract; the repair pair is the
standard "main pass + post pass" contract, documented in
`docs/design/strata-runtime-notes.md`.

## 13. Risks / open items

1. **Repair dispatch granularity.** One repair dispatch per culler, over
   `capacity_` entries with a GPU-side early-out. A scene-granularity culler
   (many instances per culler) would make this proportional to the rejected set
   rather than to the number of draw items.
2. **Repair re-shades.** The second indirect draw is a real GBuffer/forward draw;
   a large newly visible set costs shading again. The current scenes restore
   <25% of the cut, so the measured draw is 0.05-0.06 ms.
3. **Alpha-masked items.** They are excluded from the GBuffer pyramid and get a
   separate repair pass after lighting, because the overlay loads the lit HDR.
   Excluding them from the pyramid only weakens occlusion, never accepts a hidden
   cluster.
4. **Dynamic-occluder history rejection** is still open: the camera-cut gate is
   the only history reset. The repair pass removes the popping, not the redundant
   work of culling against a stale occluder.
5. **Descriptor pool.** A Strata culler now owns two descriptor sets per frame
   slot (main + repair), each with seven storage bindings; the engine pool's
   storage-buffer budget was raised from 1,024 to 8,192 to keep dense scenes
   (83 cullers in the demo) valid.
6. **Half mip 0 precision.** The coarser cells can miss an occlusion that the
   full-resolution test would find; that is the measured 0.312 vs 1.558 ms trade.
   The tests pin parity with the CPU reference, not a fixed rejection count.
