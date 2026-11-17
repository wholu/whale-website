---
title: "Strata HZB occlusion (R11b/R11c)"
---
# Strata HZB occlusion (R11b/R11c)

Status: implemented, default off (`--strata-hzb`).

This is runtime-notes section 10.9 item 4: a hierarchical-Z
pyramid built from the previous frame's scene depth, tested against the next
frame's cluster cut, plus a current-frame repair pass that re-tests the rejected
subset after the opaque pass. The pyramid's mip 0 is half resolution, matching
the reference's hard-coded half-resolution start. The detailed repair/half
design, cost matrix and capture are in `docs/strata-hzb-repair.md`.

## 1. What ships

| Piece | Path | Role |
|---|---|---|
| CPU reference | `engine/renderer/strata/StrataHzb.h/.cpp` | pyramid build (half/full mip 0), box test, rect rounding, main filter, repair filter, frame pair, view stamp |
| GPU builder | `engine/renderer/strata/StrataHzbPass.h/.cpp` | per-slot storage ring, per-level dispatch, depth sampler, half/full mip 0, extent resize with retired generations |
| Build shader | `shaders/glsl/strata_hzb_build.comp` | one invocation per level texel; level 0 reduces 2 x 2 in half mode |
| Cull integration | `shaders/glsl/strata_cull.comp`, `engine/renderer/strata/StrataCuller.h/.cpp` | main mode + repair mode, rejected list, second indirect draw |
| Sample | `samples/pbr/main.cpp` | `--strata-hzb` wiring, build + repair passes, camera-cut gate, census/CSV, moving-occluder demo |
| Tests | `tests/unit/renderer/test_strata_hzb.cpp` | mip parity, rect rounding, repair set exactness, GPU build/cull/repair |
| Captures | `docs/screenshots/strata-hzb.png`, `docs/screenshots/strata-hzb-repair.png`, `docs/screenshots/strata-hzb-resize.png` | courtyard 1280x720; moving-occluder repair frame 1280x720; post-resize courtyard 960x540 |

The plain mesh path, `--strata` without `--strata-hzb`, and a device without
compute are unchanged. When the pass is off the culler binds a two-texel
empty pyramid and writes `hzb_enabled = 0`; the shader returns "visible"
before touching the buffer, so the cut is byte-identical to R11.

## 2. Algorithm

Two frames are involved, and each frame has a main and a repair cull:

```text
frame N-1  cull against slot N-1  -> draw -> build HZB into slot N-1
frame N    cull against slot N-1  -> main indirect draw
           build HZB into slot N  (after this frame's opaque depth is complete)
           repair cull            (only slot N-1's rejected clusters, against slot N)
           repair indirect draw   (survivors only)
```

The build runs after the opaque geometry pass and reads the scene depth that
pass just wrote. The next frame's main cull reads the same buffer through the
other descriptor slot. The two-slot ring matches the engine's two-frame
history convention used by TAA/Rivet; the uniform block already had a
two-slot ring.

The main cull order is:

1. CPU/GPU top-down DAG cut (existing R11 rule).
2. Frustum sphere test (existing).
3. Material / acceptance test (existing).
4. **HZB box test (new).** It can only remove a cluster the cut already
   selected, so the filtered set is a strict subset of the unfiltered cut.

Rejected clusters are frozen into a compact list. The repair cull has one job:
re-test that list against the current-frame pyramid and emit a second indirect
argument list for the survivors. The HZB test still never promotes a cluster,
so the *main* cut remains monotonic; repair can only restore a cluster the main
pass removed, which is what removes one-frame popping behind a moving occluder.

The CPU filter preserves the input cut order, so its output list is deterministic;
the GPU keeps R11's atomic compaction order for the draw arguments, so tests
compare the visible *sets* and the CPU reference owns the deterministic order.
The same split applies to repair (`rejected` order in, input order out).

### 2.1 Pyramid layout

Standard `[0, 1]` clip depth (0 = near, 1 = far), cleared to 1.0. The flat
storage buffer holds one `vec2` per texel:

```text
x = min depth (nearest covered surface; 1 when empty/incomplete)
y = max depth (farthest covered surface; 0 when empty/incomplete)
```

Level rules, identical in `strata_hzb_build_cpu()` and
`strata_hzb_build.comp`:

* Mip 0 is half resolution by default: `max((extent + 1) / 2, 1)` per axis
  (`strata_hzb_mip0_extent()`). Rounding up keeps the trailing odd row/column.
* `levels = floor(log2(max(mip0_width, mip0_height))) + 1`.
* Level `l` is `(max(mip0_width >> l, 1), max(mip0_height >> l, 1))`.
* Offsets are cumulative texel counts; the chain always ends at 1×1.
* Level 0 samples the depth either 1:1 (full mode) or as a 2 × 2 reduction
  (half mode), clamping at the sampled extent.
* A depth `>= 0.99999` (or `< 0`) is an empty texel and stores `(1, 0)`.
* A coarse texel is **complete** only when all four children are complete
  and non-empty. It then stores `(min(child.x), max(child.y))`; otherwise
  `(1, 0)`.

Requiring complete coverage is the load-bearing conservatism. A cell that
contains any sky, disocclusion, or far-plane texel must not reject a box: the
box could be visible through that pixel. Half mip 0 changes the cell size, not
this rule: half level 0 equals full level 1 exactly, and every half level `l`
equals full level `l + 1`.

At 1280x720: 10 levels over 640x360 and 2.34 MB per slot (half) vs 11 levels
over 1280x720 and 9.37 MB per slot (full).

### 2.2 Cluster test

`strata_hzb_test_bounds_cpu()` and `cluster_occluded()` in
`strata_cull.comp` implement the same steps:

1. Transform the cluster's eight local AABB corners by `model`, then by
   `view_projection`.
2. Return "visible" if any corner has `w <= 1e-4` or `z < 0` (near-plane
   crossing; the projected rect would be unbounded).
3. Convert to NDC and an inclusive pixel-centre rect in the *sampled depth*
   extent (`pixel_width`/`pixel_height`, passed as `view_params.zw`), clamp to
   the viewport, and reject a rect that covers no pixel centre.
4. Return "visible" when the rect area exceeds half the screen
   (large-cluster fallback).
5. Map the pixel rect down to mip 0 and pick the coarsest level whose fully
   covered texel range is non-empty and touches at most 64 texels.
6. From that level down to 0, test every fully covered texel. A texel
   occludes when `max > 0` and `nearest > max + bias`, with
   `bias = 1.5e-4 + 2e-3 * nearest`. If all texels at a level occlude, the
   box is rejected; otherwise descend one level.
7. If level 0 does not reject, the box is visible.

The rect rounding rule is shared by `strata_hzb_texel_rect_cpu()` and
`hzb_rect()`:

```text
span(level) = 1 << (level + (half_mip0 ? 1 : 0))
x0 = ceil(px0 / span)
x1 = (px1 >= last_pixel) ? level_width - 1 : (px1 + 1) / span - 1
```

The last-texel special case handles an odd extent whose final texel is clipped;
the full-resolution reference maps pixels 1:1 at level 0.

## 3. Fallbacks

The cut falls back to the unfiltered result in every one of these cases:

| Condition | Where |
|---|---|
| `--strata-hzb` absent, shader missing, allocation/pipeline failure | sample / `StrataCuller` |
| first frame (`frame_index == 0`) | `StrataHzbPass::ready_for_cull` |
| previous slot not built for this extent | `ready_for_cull` |
| resize, aspect/FOV/near change | `strata_hzb_view_compatible_cpu` |
| first frame after an HZB reallocation | `StrataHzbPass::resize` resets every history slot |
| camera moved > 0.5 units or turned > 2° since the build | same |
| near-plane crossing (`w <= 1e-4` or `z < 0`) | box test |
| sub-pixel rect (no pixel centre) | box test |
| rect covers > 50% of the screen | box test |
| empty or incomplete cell (`max == 0`) | box test |
| disabled (`hzb_enabled == 0`) | uniform early-out |
| build extent exceeds the allocated slot (caller did not resize) | `StrataHzbPass::record` |

The repair pass is skipped entirely when the build did not record, when
`--strata-hzb-no-repair` is set, or when the scene has no Strata items. A
rejected cluster that is still behind a current surface stays rejected; an
invalid current pyramid restores nothing. `record_repair()` also refuses a frame
that did not run `record()` for the same culler, so a stale rejected list can
never be replayed.

## 4. Runtime integration

`StrataCullUniforms` stays 208 bytes: `view_params.zw` now carry the sampled
depth extent, and `material.w` is a flag word (bit 0 = half mip 0). The HZB
uniform keeps the mip 0 extent and level count.

Bindings: 5 = HZB, 6 = rejected indices, 7 = rejected count. Every culler owns
two descriptor sets per frame slot:

* main reads `hzb_buffers[(slot + 1) % 2]` (previous frame) and writes the main
  args/count/visible buffers;
* repair reads `hzb_buffers[slot]` (current frame) and writes the repair
  args/count/visible buffers.

Both share the frame's uniform block and the rejected list. `record()` zeroes
the main count and the rejected count; `record_repair()` zeroes the repair count
and dispatches over `capacity_` entries with a GPU-side early-out. A second
`draw_indexed_indirect_count` consumes the repair buffers in
`gbuffer.repair` (deferred), `pbr.opaque.repair` (forward) or
`pbr.forward_overlay.repair` (alpha-masked deferred items, after lighting).

The build pass is registered in the geometry branch, after the opaque/GBuffer
pass and before lighting, so its depth read is a true read-after-write. The
repair cull depends explicitly on both `strata.cull` and `strata.hzb.build`, and
the repair draw depends on the repair cull. The graph keeps the chain live
through the repair draw's colour/depth writes.

### 4.1 Extent resize

The pyramid is allocated for the scene extent the graph will render into, not
the startup device extent. `samples/pbr/main.cpp` compares
`StrataHzbPass::max_width()/max_height()` with `FrameGraph::scene_width()/height`
at every graph build (which already waits for the previous graph) and calls
`StrataHzbPass::resize()` when they differ. This covers grow, shrink, aspect
change and a render-scale change.

`resize()` allocates a complete new buffer/descriptor generation into
temporaries, then commits it. The old generation moves to a retire list and is
freed once the frame that may have read it has completed
(`Device::frame_completed()`); the queue is never waited on. History is reset
for every ring slot, so the first frame after the change culls without
occlusion and the second frame's previous-frame pyramid re-enables it at the
new extent. A failed allocation leaves the old generation live and logs an
error instead of silently disabling the path.

Every `StrataCuller` caches the slot buffers in its descriptor sets. After a
successful resize the sample calls `StrataCuller::set_hzb_buffers()` with the
new ring. That method builds a fresh descriptor ring and retires the old one
until its last use completes, so an in-flight frame never observes a rewritten
binding. The lifecycle is documented in `docs/strata-hzb-resize.md`.

Memory: at 1280×720 the half chain is 10 levels and 2.34 MB per slot, 4.68 MB
for the ring. At 1920×1080 it is ~5.3 MB per slot. Full mode doubles the extent
and is 9.37 MB per slot at 720p.

## 5. Cost (Intel UHD, 1280x720, validation on)

Measured with `--profile --profile-csv`, 30 headless frames, default PBR
scene (1,874 clusters). Mean GPU milliseconds over frames 1-29:

| Pass | HZB off | half + repair | full + repair | half, no repair |
|---|---:|---:|---:|---:|
| `strata.cull` (GPU) | 0.944 | 1.500 | 1.707 | 1.368 |
| `strata.hzb.build` (GPU) | — | 0.312 | 1.558 | 0.301 |
| `strata.repair.cull` (GPU) | — | 0.362 | 0.389 | — |
| repair draw (GPU) | — | 0.059 | 0.052 | — |
| frame graph total | 19.553 | 21.595 | 22.072 | 20.033 |

Half-res mip 0 removes 80% of the build cost. Repair adds about 0.42 ms and the
half+repair pair is cheaper than full+repair by 0.48 ms. The frame total includes
run-to-run noise on the shared UHD; the stable per-pass costs are the build, the
cull delta and the repair dispatch.

Cluster counts in the sample:

| Scene | HZB off | HZB on (half + repair) |
|---|---:|---:|
| `--courtyard --strata --deferred` | 30 / 132 | 30 / 132 |
| `--strata --deferred` (default PBR scene) | 1,874 / 1,874 | 1,874 / 1,874 |
| `--strata-hzb-demo` (frame 8) | — | 1,462 / 1,901 (841 rejected, 402 repaired) |

Neither production sample scene produces a rejection: the courtyard cut is
already frustum-tight at this cluster granularity, and the default scene's
clusters all have some visible pixels. The controlled GPU tests and the demo
scene exercise the cut: the demo hides a 9×3 box grid behind a moving wall and
the repair pass restores 402 clusters on the frame the wall uncovers them.

## 6. Shader validation matrix

`glslangValidator -V --target-env vulkan1.2 -Ishaders/glsl/include`:

| Shader | Result |
|---|---|
| `shaders/glsl/strata_hzb_build.comp` | pass (half mip 0 level 0) |
| `shaders/glsl/strata_cull.comp` | pass (repair mode, bindings 6/7, half rect math) |

Both are also compiled by `samples/CMakeLists.txt` and
`tests/CMakeLists.txt` on every build.

## 7. Tests

`tests/unit/renderer/test_strata_hzb.cpp`:

| Test | Assertion |
|---|---|
| `strata_hzb_mip_dimensions_and_values` | 8×4 chain is 8×4, 4×2, 2×1, 1×1; min/max values match a hand-computed reduction; empty texels are `(1, 0)`; a partial coarse cell is incomplete |
| `strata_hzb_box_visibility_and_conservative_cases` | behind-wall box rejected; in-front box visible; near-plane crossing visible; screen-covering box visible; empty pyramid visible; invalid pyramid visible; sub-pixel rect visible |
| `strata_hzb_partial_footprint_stays_visible` | a box fully over a wall is rejected, the same box straddling the silhouette into sky is visible |
| `strata_hzb_filter_is_monotonic_deterministic_and_disabled_is_identity` | filtered count ≤ input, the near cluster survives, two runs are identical, invalid pyramid returns the input cut byte-for-byte |
| `strata_hzb_view_compatibility_rejects_camera_cuts` | small move accepted; 2-unit move, 20° turn, resize and near-plane change rejected |
| `strata_hzb_half_mip_matches_full_reduction` | mip0 rounding (even/odd/1 px); every half level equals full level + 1; flat-wall decisions match |
| `strata_hzb_half_rect_rounding` | 2 px/texel coverage, half-cell rects rejected, odd-extent tail texel, full-res 1:1 |
| `strata_hzb_repair_restores_exactly_the_newly_visible_set` | previous wall rejects A/C, current wall restores only A; no double draw; still-hidden stays hidden; deterministic; wall removed restores both; invalid current pyramid restores nothing |
| `strata_hzb_gpu_build_matches_cpu` | every full-mip level's min/max equals the CPU reference (worst delta 0.0); `ready_for_cull` frame/resize rules |
| `strata_hzb_gpu_half_build_matches_cpu` | every half-mip level equals the CPU reference (worst delta 0.0 over 21 texels) |
| `strata_hzb_gpu_cull_is_a_subset_and_off_matches_the_cut` | GPU cull with HZB 1 → 0 clusters, CPU filter agrees, HZB off 1 → 1 with the same cluster index |
| `strata_hzb_gpu_repair_restores_the_dynamic_occluder` | main rejects 2, repair restores exactly 1, CPU agrees, still-rejected control, no double draw |
| `strata_hzb_resize_reallocates_ring_and_rebinds_cullers` | 2 and 3 frames in flight: grow 32×24 → 64×48 → shrink/aspect 48×32, generation bump, every slot pointer replaced, history reset, over-extent record rejected, culler rebind matches the pass pointers, retired generations drain |
| `strata_hzb_resize_resets_history_and_repair_resumes` | a 64×64 record against a 32×32 startup ring is rejected like the original startup-extent bug; after resize the first frame disables occlusion, the next frame re-enables it, and the repair pass restores exactly the newly visible cluster |

`tests/unit/renderer/test_deferred.cpp` adds
`strata_hzb_active_is_a_subset_and_off_matches`: it runs the sample twice on the
courtyard (with and without `--strata-hzb`), asserts the build/active log lines,
and compares the frames at 0 LSB tolerance.

Run: `build\windows-x64\bin\whale_tests.exe --filter strata` → 116 tests,
0 failures (19 of them match `--filter hzb`). `--filter frames_in_flight` → 6 tests,
0 failures.

## 8. Capture

`docs/screenshots/strata-hzb.png`, 1280×720 (courtyard, no rejections):

```text
whale_pbr --courtyard --strata --strata-hzb --deferred --headless --deterministic
        --width 1280 --height 720 --frames 6 --dump-frame docs/screenshots/strata-hzb.png
        --validation
```

`docs/screenshots/strata-hzb-repair.png`, 1280×720 (moving occluder, 402 repaired):

```text
whale_pbr --strata-hzb-demo --deferred --headless --deterministic
        --width 1280 --height 720 --frames 9 --strata-census-frame 8 --validation
        --dump-frame docs/screenshots/strata-hzb-repair.png
```

Logs: `HZB pyramid 1280x720 (mip 0 640x360, 10 levels, half-res mip 0)`,
`repair cull recorded 83 culler(s)`, `HZB occlusion active: 10 levels`,
`cut census: pre-repair rejected 841, repaired 402, final visible 1462 of 1901`,
exit 0, no validation errors, no leaked objects. The same frame with
`--strata-hzb-no-repair` loses the repaired columns, which is the visual proof.

`docs/screenshots/strata-hzb-resize.png`, 960x540, is the second frame after a
stress resize (1280x720 -> 960x540 at frame 30):

```text
whale_pbr --courtyard --strata --strata-hzb --deferred --headless --deterministic
        --width 1280 --height 720 --frames 33 --resize-stress --validation
        --dump-frame docs/screenshots/strata-hzb-resize.png
```

The log shows `HZB pyramid resized ... history reset, 4 culler(s) rebound`, then
`HZB occlusion active: 9 levels over 960x540`. A fresh 960x540 run of the same
frame is pixel-identical (SHA-256
`E54ECC62...BCDAE6754`, 651,674 bytes), so the resize does not perturb a static
camera. Full lifecycle and validation table: `docs/strata-hzb-resize.md`.

## 9. Follow-ups

1. **Dynamic-occluder history rejection.** Mark meshes that moved or skinned
   this frame and seed a conservative far depth (or keep their clusters out of
   the HZB test) instead of relying on the camera-cut gate alone. Repair removes
   the popping, not the wasted culling against a stale occluder.
2. **Scene-granularity gate.** Move to per-material instance cullers (N2 item
   3) so a single culler covers many instances; the repair dispatch then scales
   with the rejected set instead of the number of draw items.
3. **HZB debug view.** A debug mode that tints repaired clusters would make the
   capture self-documenting; the census CSV and the `--strata-hzb-no-repair`
   frame are the current evidence.
4. **Cheaper repair shading.** A depth-only or Hi-Z pre-pass variant could
   avoid re-shading a large restored set; the current draw is a full
   GBuffer/forward draw.
5. **Retired-generation pooling.** A resize allocates a new ring and keeps the
   previous one until its submission retires (at most `frames_in_flight`
   generations under pathological resize churn). A size-bucketed pool would
   avoid the alloc/free on every alternating extent.

## 10. Resources read (read-only, main checkout)

No reference code, shader text, identifiers, or layouts were copied. The
following contracts/technique documents informed the behavior:

| Path | What was used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteHZBCull.ush` | hard-coded half-resolution mip 0, rect/mip selection, conservative far-depth test, near-plane and large-rect fallbacks |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteCullingCommon.ush` | culling AABB contract via `docs/design/strata-runtime-notes.md` (not re-read) |
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteClusterCulling.usf` | occlusion pass ordering context (file inventory + runtime notes) |
| `resources/UnrealEngine/Engine/Shaders/Private/HZB.ush`, `HZB.usf`, `HZBTracing.ush` | path inventory and the main/post ordering contract |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/HZB.cpp`, `HZB.h` | path inventory only; pass ordering follows this engine's FrameGraph/TAA history pattern |
| `resources/WickedEngine/WickedEngine/shaders` | path search only; no cluster HZB occlusion path found |
| `resources/godot/servers/rendering/renderer_rd` | path search only; no HZB occlusion path found |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders` | path search only; no cluster depth-pyramid occlusion path found |

The algorithm itself is the public hierarchical-Z contract (Greene, Kass,
Miller 1993; Wyman 2016), also cited by
`docs/design/strata-runtime-notes.md:1034`. The repair pair is the standard
main-pass + post-pass contract.
