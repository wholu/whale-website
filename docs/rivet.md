---
title: "Rivet: temporal super resolution (lane T1)"
---
# Rivet: temporal super resolution (lane T1)

Status: implemented (v1). Base `c384cdc`, branch `rivet`.
Owner: renderer lane. Reference behavior spec: `docs/design/rivet-behavior-spec.md`
(room-A notes, written before the implementation).

Rivet renders the scene at a reduced internal resolution with a sub-pixel jitter, resolves a
temporal history at that internal resolution, and reconstructs the output resolution with an
edge-aware reconstruction filter and a sharpening pass. TAA (`--no-taa`, default on) is
untouched: `--rivet` selects Rivet and disables TAA for that run, and a build without `--rivet` is
pixel-identical to the pre-lane path.

## 1. Usage

```
whale_pbr --rivet                       # 2x: 1280x720 internal -> 2560x1440 output at 1440p
whale_pbr --rivet --rivet-scale 2         # explicit 2x upscale
whale_pbr --rivet --rivet-scale 1.5       # 1.5x upscale
whale_pbr --rivet --rivet-mode quality    # performance | balanced | quality (v4 ladder)
whale_pbr --rivet --rivet-sharpness 0.3   # 0..1, overrides the ladder profile
whale_pbr --rivet --rivet-debug 2         # 1 history, 2 rejection, 3 clamp, 4 confidence, 5 COP
whale_pbr --rivet --rivet-hud             # presentation-resolution checker (UI-smear gate)
whale_pbr --rivet --rivet-ghost           # synthetic moving box + ghosting measurement
whale_pbr --rivet --rivet-thin            # thin emissive rod + ghosting measurement
whale_pbr --rivet --rivet-cop             # closest-occluder packing (v3)
whale_pbr --rivet --rivet-cop-radius 2    # 5x5 previous-frame gather
whale_pbr --rivet --rivet-cop-debug       # COP candidate mask (debug 5)
```

`--rivet` composes with `--deferred`, `--courtyard`, `--post-*`, `--strata` and the golden
harness. It is forced off by `--deterministic` and the golden capture modes, exactly like TAA.
If Rivet pipeline creation fails, the sample logs a warning and falls back to TAA when TAA is
available.

## 2. Pipeline

| Stage | Resolution | Graph pass(es) | Notes |
|---|---|---|---|
| Scene (shadow, sky, opaque/GBuffer, lighting, fog, SSAO/SSR, outline) | `output / upscale` | existing passes | targets sized from `FrameGraph::scene_extent()` |
| Jitter | - | - | Halton(2,3), 16 samples, `+-0.5` internal pixels |
| History resolve | internal | `rivet.resolve` | reprojection, rejection, clamp, rectification, blend |
| History stores | internal | `rivet.history`, `rivet.history_depth`, `rivet.history_normal` | colour, linear depth, world normal |
| Reconstruction | output | `rivet.upscale` | Lanczos-lite weights + depth similarity |
| Sharpen | output | `rivet.sharpen` | energy-preserving 3x3 unsharp (skipped at 0) |
| Exposure, bloom, grading, tonemap/UI | output | existing passes | exposure meters the upscaled image |

The scene passes use the reduced extent for their render targets, viewport/scissor and
projection aspect. Shadow cascades and the sky-view LUT keep their own fixed resolutions. The
tonemap/UI composite is the only presentation pass and stays at the output extent, which is
what keeps a HUD crisp under Rivet (`--rivet-hud` draws a 2x2-pixel checker at output resolution
for exactly this gate).

### 2.1 Render scale in the frame graph

`FrameGraph::set_render_scale()` stores the internal-resolution multiplier and
`render_extent(output, scale)` (in `RenderScale.h`) computes the rounded internal extent. The
graph exposes `scene_extent()`, `scene_width()` and `scene_height()`; the sample creates the
scene targets and viewports from those values. `1.0` returns the output extent exactly, so the
default path has no extra rounding. Values are clamped to `[0.25, 1.0]`; the CLI's
`--rivet-scale` is the inverse (output / internal) and is clamped to `[1, 4]`.

Because rounding can change the aspect ratio slightly (for example 1281x721 at 0.5), every
consumer of the projection — camera, shadow view, Strata view, SSAO/SSR view — uses the scene
aspect, never the output aspect.

### 2.2 Resolve math (`engine/renderer/rivet/Rivet.cpp`, `rivet_resolve.frag`)

1. **Reprojection.** If the velocity buffer is non-zero, `previous_uv = uv - velocity`. For
   static pixels and sky (velocity is zero for the sky pass) the previous UV is reconstructed
   through `prev_view_projection * inverse(current_view_projection)`, so camera rotation still
   reprojects the sky. Both matrices are unjittered.
2. **Disocclusion.** `|linear_depth - previous_linear_depth|` is compared against
   `2 * tan_half_fov_y * depth / viewport_height * reject_pixels * 2` (`reject_pixels = 3`,
   matching the reference's 3-pixel radius doubled). Sky has no depth test. On the deferred
   path the previous world normal is stored and `dot(n_prev, n_cur) < 0.9` also rejects.
3. **Luminance rejection.** `|luma(cur) - luma(hist)| / max(luma(cur), luma(hist)) > 0.45`
   raises the current-frame weight to at least 0.5 for that pixel.
4. **Rectification.** The reprojected history gets a high-pass restoration
   `h + 0.25 * (h - blur(h))` clamped to `>= 0`, where `blur` is a 4-tap bilinear average. This
   counteracts the repeated resampling blur of the exponential history.
5. **Neighbourhood clamp.** Variance clipping over the current 3x3 colour neighbourhood:
   `[mean - gamma*stddev, mean + gamma*stddev]`, `gamma` rising from 1.0 to 2.0 with the pixel
   velocity (`smoothstep(0, 8 px)`). History is clamped into the box before blending.
6. **Blend.** `alpha = 1 / min(sample_count + 1, 16)` for accepted history, with a motion floor
   of `mix(1/16, 0.25, min(pixels/16, 1))` (static pixels may trust the whole history, fast
   pixels converge towards a fresh sample); reset, off-screen and disocclusion use `alpha = 1`.
   The stored sample count is `min(count + 1, 16)` (1 after any rejection). A non-finite result
   is replaced by the current frame, so a NaN can never enter the history.

### 2.2.1 v2 quality knobs (opt-in)

`docs/rivet-quality.md` covers the temporal-quality pass: a YCoCg variance clamp with a
3x3/5x5 radius and gamma, velocity validation (NaN/Inf and >25% screen/frame rejected),
a luma-guarded 3x3 spatial fallback for disoccluded history, and a history-confidence debug
view (`--rivet-debug 4`). All knobs default to the v1 behavior described above; hosts enable
them through `RivetSettings`/`TaaSettings`. The CPU oracle in
`engine/renderer/include/whale/renderer/TaaCpu.h` mirrors the forward resolve and pins the
defaults, clamp bounds and flicker/ghost budgets without a Vulkan device.

### 2.2.2 v3 closest-occluder packing (opt-in)

`docs/rivet-cop.md` covers `--rivet-cop`: a `(2r+1)^2` previous-depth/normal gather around
the reprojected UV, a normal-consistency weight, a guide-velocity guard, and a
candidate-texel history fetch for thin geometry. The packed closest depth replaces the single
previous-depth sample in the disocclusion test and the velocity guard. Defaults are off;
radius 1 (3x3) and 2 (5x5) are exposed through `--rivet-cop-radius`.

### 2.2.3 v4 quality ladder

`docs/rivet-temporal.md` documents the reprojection/rejection/jitter/resolve rules and the
`performance` / `balanced` / `quality` ladder: history-filter and reconstruction kernel selection,
the bounded history weight (`<= 15/16`), the Catmull-Rom reconstruction, GPU/CPU parity and the
1280x720 captures. `--rivet-mode` selects a profile; explicit `--rivet-sharpness` and
`--rivet-cop` flags still override it.

### 2.3 Reconstruction (`rivet_upscale.frag`, `rivet_sharpen.frag`)

- For each output pixel, its centre is mapped into internal texel space. A `(2r+1)^2` support
  (`r = ceil(1/upscale) + 1`, i.e. a 5x5 grid at 2x and 1.5x) is weighted by
  `w = saturate(1 - 1.9x^2 + 0.9x^4)`, `x^2 = saturate(|delta|^2 / upscale^2)`. This is the
  quartic falloff documented in the behavior spec. Taps whose linear depth differs from the
  centre pixel are suppressed down to 5%, so a foreground tap cannot ring into the background.
  The `quality` ladder profile replaces this with a 4x4 Catmull-Rom kernel and `performance`
  with a 2x2 bilinear kernel; see `docs/rivet-temporal.md`.
- Sharpening applies the 3x3 kernel `centre = 1 + 8s/9`, other taps `-s/9`. The weights sum to
  1 for every strength, so a flat field is unchanged and the kernel's energy is preserved.
- Debug views bypass both filters and use nearest-neighbour so the masks stay readable. The
  resolve writes the real resolved colour to a separate history attachment, so a debug mask can
  never be copied into the next frame's history and misread as an image.

## 3. History lifetime and reset

`rivet::HistoryGuard` runs once per frame and requests a reset when the first frame is seen, the
camera moves more than 2 m in one frame, the forward axis turns more than 15 degrees, or the
internal extent changes. `RivetPass::resize()` also resets on graph rebuilds. The request is
consumed by the next recorded resolve (once per frame, not only at graph-build time), which
writes the current frame with `alpha = 1` for three consecutive frames (`pending_resets_ = 3`),
the same pattern as the TAA pass, so the first resolve after a resize or camera cut never samples
undefined or stale memory. NaN/Inf are additionally filtered per pixel.

## 4. Constants

| Constant | Value | Where |
|---|---:|---|
| History sample cap | 16 | `rivet::kHistorySampleCap` |
| History weight cap | 15/16 (0.9375) | `rivet::kMaxHistoryWeight` |
| Quality ladder | performance / balanced / quality | `rivet::quality_profile` |
| Reconstruction | bilinear / Lanczos-lite / Catmull-Rom | `RivetSettings::reconstruction` |
| Jitter | Halton(2,3), 16 frames, +-0.5 internal px | `rivet::jitter_offset` |
| Depth rejection radius | 3 pixels, doubled | `RivetSettings::depth_reject_pixels` |
| Normal rejection | `dot < 0.9` | `rivet_resolve.frag` |
| Luma rejection | 0.45 relative | `RivetSettings::luma_rejection` |
| Clamp gamma | 1.0 -> 2.0 with motion | `rivet_resolve.frag` |
| Rectification | 0.25 high-pass | `RivetSettings::rectification` |
| Upscale kernel | quartic falloff, 5x5 taps | `rivet_upscale.frag` |
| Sharpen | `centre = 1 + 8s/9`, `-s/9` | `rivet::sharpen_kernel` |
| COP normal threshold | `dot >= 0.9` | `RivetSettings::cop_normal_threshold` |
| COP velocity tolerance | 1.5 px | `RivetSettings::cop_velocity_tolerance` |
| COP radius | 1 (3x3) or 2 (5x5) | `RivetSettings::cop_radius` |
| Reset budget | 3 frames | `RivetPass::pending_resets_` |

## 5. Quality gates

### 5.1 720p -> 1440p

`whale_pbr --headless --frames 4 --courtyard --width 2560 --height 1440 --rivet --rivet-scale 2`
renders the scene into 1280x720 targets and presents 2560x1440. The log reports the internal
and output extents; the capture is the full 2560x1440 image.

### 5.2 Ghosting budget

`--rivet-ghost` adds a saturated emissive box that sweeps horizontally at 0.075 m/frame
(~10 output pixels/frame at 720p). The object is the only strongly red content in the scene.
On capture, the sample finds the red bounding box and counts red pixels outside it (2 px
margin). Those are trailing history samples. It logs:

```
ghosting: <N> px (<M> object px, <P>% of area), trail <T> px
```

Budget: **<= 1 % of the object's area and <= 2 internal pixels of trail**. Measured values for
this branch are in section 7.

### 5.3 UI smearing

`--rivet-hud` draws a 64x64 checker with 2x2-pixel cells in the tonemap pass at the output
resolution. With Rivet active the scene behind it is upscaled, but every cell boundary must stay
on an exact output-pixel edge: a cell may never be blended. A capture can be inspected directly
or compared against the same run without `--rivet`.

### 5.4 No NaN/Inf in history

The resolve replaces non-finite blends with the current frame. The unit tests feed NaN and
Inf history and assert finite output. A GPU run with validation enabled reports no errors for
the default and `--rivet` paths.

## 6. Limitations and fallback

- **Motion blur and DoF are disabled under `--rivet`.** Both read the scene depth/velocity with
  device-sized targets and texel fetches; they need their own render-scale plumbing. Rivet logs
  one warning at startup. The rest of the post stack (exposure, bloom, grading, vignette,
  grain, tonemap) runs at output resolution unchanged.
- History is stored at the internal resolution, not the 100-200% of output that the reference
  supports. This keeps memory and bandwidth proportional to the render cost; it also means
  history details cannot exceed the internal sample grid.
- The reference's atomic closest-occluder scatter, stored previous-velocity history, spatial AA
  on disocclusion, flickering heuristic and shading-rejection convolution network are out of
  scope. `--rivet-cop` (`docs/rivet-cop.md`) adds a gather-form closest-occluder pack and
  thin-geometry handling on top of the v1 rejection set (depth + normal disocclusion +
  luminance + neighbourhood clamp).
- Velocity is assumed to be the existing UV-space buffer from `pbr.vert` (unjittered). Skinned
  velocity uses the material's previous model matrix, which is the engine's existing
  limitation for skeletal animation.
- Vulkan formats: the resolve writes linear depth into an `R32Float` colour attachment and
  copies it into the history (a depth-aspect copy is not exposed by RHI v1). Devices without
  `R32Float` colour attachment support fall back through the normal Rivet creation failure path.
- Fallback: no `--rivet` -> existing TAA/no-TAA path, byte-identical targets and output. Rivet
  creation failure -> TAA. `--rivet` failure after target creation -> tonemapped internal image
  (logged), never a crash.
- Integration scope: the render-scale plumbing is wired into `whale_pbr` only. The editor/game
  viewports keep their pre-lane full-resolution paths (they do not expose `--rivet` yet).
- Debug masks are presented through the normal tonemap (exposure + ACES), so their values are
  diagnostic, not colorimetric. They still use nearest-neighbour upscaling and skip sharpening.
- Timing: This feature was built and validated with the debug `windows-x64` preset. The quality-bar
  Rivet budget (1.5 ms on the release build) was not measured here; the capture commands above are
  for correctness, not performance claims. The Rivet graph adds up to six passes (resolve, three
  history copies, upscale, sharpen when enabled) and one extra internal RGBA16F target for
  history-safe debug output.

## 7. Measured results

Reference machine: Windows x64, Intel UHD Graphics (Vulkan 1.3.286), debug build, headless.

| Run | Internal | Output | Ghost px | Object px | Ghost % | Trail px |
|---|---|---:|---:|---:|---:|---:|
| Rivet 2x, frame 11 | 640x360 | 1280x720 | 0 | 7040 | 0.000 | 0 |
| Rivet 2x, frame 12 | 640x360 | 1280x720 | 0 | 6880 | 0.000 | 0 |
| Rivet 2x at 1440p, frame 11 | 1280x720 | 2560x1440 | 0 | 27840 | 0.000 | 0 |
| Rivet 1.5x, frame 12 | 853x480 | 1280x720 | not measured | - | - | - |

The Rivet 1.5x run used `--rivet-sharpness 0.3` and is the non-integer-scale smoke test; the ghost
harness forces the courtyard scene and was run at 2x only. There is no TAA reference row because
`--rivet-ghost` requires `--rivet`.

Validation: every capture above was rendered with Vulkan validation enabled and the logs contain
no VUID/error lines. Determinism: two runs of the same Rivet command produced byte-identical
captures. Default path: a `--deterministic` 1280x720 courtyard capture is byte-identical to the
same run on base `c384cdc` (SHA-256 `58506e914a9ef5aedccfc9f626a561ef05e8837c8f447adf988ea235dde3a1d6`).
The non-deterministic (TAA + auto-exposure) path differs by at most 12 LSB on 626/921600 pixels
between two separate runs of the *base* build as well, i.e. that is existing run-to-run noise, not
a lane regression.

HUD gate: `--rivet --rivet-hud` produces 1024 uniform 2x2 cells in the 64x64 top-left region; all 4096
pixels are exactly 0 or 255, so no cell is blended or upscaled.

Committed evidence (1280x720, headless, 12 frames, courtyard):

| Image | Command |
|---|---|
| `docs/screenshots/rivet-baseline.png` | default path, feature off (TAA) |
| `docs/screenshots/rivet.png` | `--rivet --rivet-scale 2` |
| `docs/screenshots/rivet-ghost.png` | `--rivet --rivet-ghost`, frame 12 |
| `docs/screenshots/rivet-hud.png` | `--rivet --rivet-hud` |
| `docs/screenshots/rivet-debug.png` | `--rivet --rivet-debug 2` |
| `docs/screenshots/rivet-cop.png` | `--rivet --rivet-cop` (v3) |
| `docs/screenshots/rivet-cop-mask.png` | `--rivet --rivet-cop-debug` (v3 COP mask) |
| `docs/screenshots/rivet-cop-thin-mask.png` | `--rivet --rivet-thin --rivet-cop-debug` (v3 thin scene) |

The v3 COP rows are covered in `docs/rivet-cop.md`: the 12-frame ghost gate stays at 0 px
for the box and the thin rod, while the thin-rod history-sample debug view rises from mean
100.5 to 137.9. Radius 1 costs about 2.1 ms extra in `rivet.resolve` on Intel UHD at 640x360
internal.

Unit tests: `whale_tests --filter taa` executes 20 cases and `--filter rivet` executes 17 cases,
0 failures on this branch (7 COP cases are in the TAA set, 1 in the Rivet set).

## 8. Tests

`tests/unit/renderer/test_rivet.cpp` (CPU, no Vulkan device):

| Test | What it pins |
|---|---|
| `rivet_jitter_is_bounded_unique_and_deterministic` | 8/16 frame bounds, uniqueness, zero-mean, determinism |
| `rivet_reprojection_matches_direct_projection` | previous VP reprojection equals direct projection of the same world point |
| `rivet_reprojection_reports_offscreen_and_rejects_behind_camera` | off-screen/behind-camera handling |
| `rivet_reprojection_is_identity_for_a_static_camera_and_sky_depth` | static/sky identity |
| `rivet_depth_tolerance_scales_linearly_with_depth` | tolerance formula and disocclusion threshold |
| `rivet_luminance_rejection_uses_a_relative_threshold` | luma rejection threshold |
| `rivet_neighbourhood_box_clips_only_outside_history` | variance box, clamping, gamma widening |
| `rivet_rectification_restores_contrast_and_never_goes_negative` | rectification |
| `rivet_resolve_static_history_converges_to_the_sample_cap` | 16-sample convergence and static alpha |
| `rivet_resolve_rejects_reset_disocclusion_and_offscreen` | reset/disocclusion/off-screen alpha = 1 |
| `rivet_resolve_motion_and_luminance_change_raise_the_current_frame_weight` | motion and luma floors |
| `rivet_resolve_is_deterministic_and_sanitises_non_finite_history` | determinism, NaN/Inf |
| `rivet_lanczos_lite_weight_is_a_partition_of_unity_in_shape` | reconstruction kernel shape |
| `rivet_sharpen_kernel_preserves_energy_and_flat_fields` | kernel sums to 1, flat identity, edge contrast |
| `rivet_history_resets_on_first_frame_cut_and_resize` | teleport, snap turn, resize, explicit reset |
| `rivet_render_extent_keeps_the_ui_at_output_resolution` | 2560x1440 -> 1280x720, 1.5x, rounding, min 1 |

The v3 COP CPU oracle is exercised by the `taa_cop_*` cases in
`tests/unit/renderer/test_taa.cpp` (closest-depth selection, dilation, thin-object history,
normal/velocity mismatch, radius 1 vs 2, disabled parity); see `docs/rivet-cop.md`.

## 9. Sources read

Room A read the licensed reference read-only from `C:\Users\Niaow\whale`; no file under
`resources/` was modified. The extraction is in `docs/design/rivet-behavior-spec.md`; the
implementation uses different names, layouts and formulas where noted.

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PostProcess/TemporalSuperResolution.cpp` | Default history cap is 16 samples, encoding caps at 32 (lines 56-63); history resolution is a 100-200% multiplier of output (lines 65-71); rejection mode 1 is documented as stable but prone to ghosting (lines 134-139). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRCommon.ush` | Off-screen = camera cut or projected position outside [-1,1]; disocclusion only on screen (lines 487-494); prev-weight multiplier `(1-blend)/blend` (496-504); prediction completeness ramp (481-484). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRUpdateHistory.usf` | Input colour min/max box is accumulated over the kernel taps (1329-1359); history is clamped to that box before the blend (1519-1524); validity is reduced by pixel velocity and raised by relative luma difference (1526-1543); rejection factor maps to a blend factor used for the previous weight (1218-1274). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRClosestOccluder.ush` | World-depth tolerance for parallax rejection: pixel world radius * 3 * 2 plus depth error, with a `saturate(2 - delta/epsilon)` rejection amount (273-282). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRKernels.ush` | Catmull-Rom is evaluated as a 5-tap Stubbe decomposition (355-395); upscale weight is the quartic `saturate(1 - 1.9x^2 + 0.9x^4)` with `x^2 = saturate(upscaleFactor^2 * |delta|^2)` (439-447). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRVisualize.usf` | Visualize ids 1/2/3 are parallax disocclusion, history rejection and history clamp (620-635). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRConvolutionNetwork.ush` | The network contains a 3x3 sharpen stage (line 644). |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRSpatialAntiAliasing.ush` | Spatial AA is enabled on rejected/disoccluded history (206-208); documented as a v1 limitation here. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRResolveHistory.usf` | History is resolved to output resolution with a convolution and bilinear clamped sampling (345-399); informed the separation of resolve and reconstruction. |
| `engine/renderer/src/Taa.cpp`, `engine/renderer/include/whale/renderer/Taa.h` | Existing history import/copy/reset pattern and ring-buffer descriptor style reused (kept intact). |
| `shaders/glsl/taa_resolve.frag` | 9-tap Catmull-Rom history sampling and the Y-down texel convention reused for the Rivet history. |
| `shaders/glsl/pbr.vert` | Velocity convention `0.5 * (NDC_now - NDC_prev) * (1, -1)` with unjittered matrices (lines 63-74). |
| `engine/renderer/src/FrameGraph.cpp`, `docs/rhi-v2.md` | MRT raster passes, imported persistent textures, copy-pass semantics, and the compute/indirect limits used by the graph integration. |
| `docs/design/renderer2-spec.md`, `docs/design/post-stack.md` | Post-stack order and the rule that TAA precedes motion blur/DoF; Rivet replaces the TAA slot. |
| `docs/design/clean-room-policy.md` | Two-room rules, naming policy and the required provenance table. |
