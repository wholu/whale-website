---
title: "Rivet / TAA closest-occluder packing"
---
# Rivet / TAA closest-occluder packing

Status: implemented, opt-in.
Builds on `docs/rivet-quality.md` (v2 clamp, velocity validation, depth/normal rejection,
spatial fallback, confidence view). Reference behavior notes:
`docs/design/rivet-behavior-spec.md`; clean-room policy `docs/design/clean-room-policy.md`.
All knobs default off, so the v1/v2 image is unchanged.

This closes the remaining temporal-quality gap: the resolve gathers a previous-frame
depth/normal neighbourhood around the reprojected UV, keeps the closest candidate whose
normal and guide velocity agree with the current pixel, and uses that packed candidate for
the disocclusion test, the velocity guard and the history colour fetch.

## 1. What changed

| Area | v2 | v3 (This feature) |
|---|---|---|
| Previous surface sample | one point/bilinear sample at `previous_uv` | closest candidate from a 3x3 (or 5x5) previous-frame neighbourhood |
| Disocclusion | raw previous depth/normal | packed closest depth/normal, normal-consistency weight |
| Velocity guard | current velocity finite/in budget | also requires the packed candidate's guide velocity to agree |
| Thin geometry | one-texel sample can miss the previous surface | dilation finds the neighbouring thin surface and fetches its own history |
| History colour | Catmull-Rom at `previous_uv` | Catmull-Rom at `previous_uv` when the centre wins; candidate texel when a dilated candidate wins |
| Debug | 1 history, 2 rejection, 3 clamp, 4 confidence | 5 = COP candidate mask |
| Cost | 1 depth + 1 normal read | `(2r+1)^2` depth + normal + guide-velocity reads (27 at r=1, 75 at r=2) |

### 1.1 Defaults preserve v1/v2

| Setting | Default | Behavior |
|---|---:|---|
| `RivetSettings::cop` | `false` | no COP gather, no new rejections |
| `RivetSettings::cop_radius` | `1` | unused while COP is off |
| `RivetSettings::cop_normal_threshold` | `0.9` | unused while COP is off |
| `RivetSettings::cop_velocity_tolerance` | `1.5` px | unused while COP is off |
| `TaaSettings::cop` | `false` | TAA resolve is byte-identical to v2 |
| `--rivet-cop` | off | sample output is unchanged |

## 2. Algorithm

### 2.1 Candidate gather

For a current pixel `p` with validated velocity `v`, the reprojected previous UV is
`previous_uv = uv - v`. COP gathers the `(2r+1)^2` previous texels around that position:

```
candidate(x, y):
    previous_pixel = clamp(previous_uv * resolution + (x, y))
    depth          = history_depth[previous_pixel]          // linear, metres
    normal         = history_normal[previous_pixel]         // world normal (Rivet)
    guide_velocity = velocity_texture[p + (x, y)]           // current-frame guide
```

The guide velocity is the current-frame velocity of the corresponding current neighbour. It
is what makes the gather *velocity-guided*: a thin rod and the background behind it move
differently, so a background tap cannot stand in for the rod's previous surface (and vice
versa). TAA has no previous normal history, so it uses the current-frame normal at the
previous texel, exactly like its existing opt-in normal test.

### 2.2 Normal-consistency weight

With `d = dot(normalize(n_current), normalize(n_candidate))` and threshold
`t = cop_normal_threshold`:

```
weight = 1                                  if d >= t
       = clamp((d - 0.5) / (t - 0.5))       if 0.5 < d < t
       = 0                                  if d <= 0.5
```

A candidate is normal-consistent when `d >= t`. Missing normals (forward path, sky) make the
weight 1, so COP still works with depth only.

### 2.3 Selection

Candidate ranking is by linear depth, nearest first. Ties prefer the centre tap, then the
lower row-major index.

1. Keep the closest **consistent** candidate (`normal-consistent` and
   `|guide_velocity - current_velocity| <= cop_velocity_tolerance` pixels).
2. If the centre candidate is consistent and its depth is within 5% of that closest depth,
   return the centre. This keeps the sub-pixel reprojected UV (and the jitter accumulation) on
   a smooth surface; a thin or foreground candidate is farther from the centre depth than that
   and still wins.
3. If none is consistent, keep the closest candidate overall. The caller's guards then reject
   it, which is the conservative choice at a silhouette: a closer surface from another motion
   or normal must not silently supply history.

The packed result carries `depth`, `normal`, `uv`, `normal_weight`, `velocity_error`, `center`
and `consistent`. `pack_closest_occluder()` in `engine/renderer/rivet/Rivet.cpp` is the CPU
oracle; both resolve shaders mirror it.

### 2.4 Use in the resolve

| Test | v3 behavior |
|---|---|
| Depth disocclusion | `abs(current_linear - packed.depth) > max(1e-5, epsilon)`; `epsilon` is the existing `pixel_world * depth_reject_pixels * 2` |
| Normal disocclusion | `dot(n_current, packed.normal) < 0.9` (only when normals are bound) |
| Velocity guard | `packed.velocity_error > cop_velocity_tolerance` rejects the history |
| Missing candidate | a current non-sky pixel with no previous candidate is a disocclusion, not a reason to trust the centre sample |
| Confidence / debug | rejected candidates report confidence 0; debug 5 colours the candidate class |

When the selected candidate is the centre texel, the history keeps the sub-pixel reprojected
UV and the usual Catmull-Rom filter. When a dilated neighbour wins, the history is fetched at
that candidate's texel centre (Catmull-Rom evaluates to the exact texel at a pixel centre), so
a thin surface never blends the background behind its silhouette into its own history. The
dilated candidate also bypasses Rivet's high-pass rectification and the neighbourhood variance
clamp: the current 3x3 is background-dominated, so either operation would pull the thin
surface back towards the background. The candidate has already passed the normal, velocity
and depth guards, so its history is trusted unclamped for that frame. A static sub-pixel
surface that keeps the centre candidate still uses the normal clamp; a future thin-geometry
coverage flag (as in the reference's `TSRThinGeometryCommon`) would relax that case too.

### 2.5 Radius

| Radius | Taps | Previous reach | Cost per pixel (Rivet) |
|---:|---:|---:|---:|
| 1 | 9 | +/-1 texel | 9 depth + 9 normal + 9 velocity reads |
| 2 | 25 | +/-2 texels | 25 depth + 25 normal + 25 velocity reads |

Radius 2 is for very thin or sub-pixel geometry whose previous surface is more than one texel
away from the reprojected position. The CPU test pins the difference.

## 3. Flags

```
whale_pbr --rivet --rivet-cop
whale_pbr --rivet --rivet-cop --rivet-cop-radius 2
whale_pbr --rivet --rivet-cop --rivet-cop-debug
whale_pbr --rivet --rivet-cop --rivet-ghost
whale_pbr --rivet --rivet-cop --rivet-thin
```

| Flag | Effect |
|---|---|
| `--rivet-cop` | enables the COP gather (requires `--rivet`) |
| `--rivet-cop-radius N` | `1` (3x3, default) or `2` (5x5) |
| `--rivet-cop-debug` | selects debug view 5 (COP candidate mask); implies `--rivet-cop` |
| `--rivet-thin` | thin emissive rod variant of the synthetic ghost scene; moves ~1 internal pixel/frame and reports zero velocity (thin-geometry velocity dropout) |

Debug 5 colours:

| Colour | Meaning |
|---|---|
| green | centre candidate accepted |
| cyan | dilated neighbour candidate accepted (thin geometry) |
| orange | closest candidate failed the normal guard |
| yellow | closest candidate failed the guide-velocity guard |
| magenta | no candidate in the previous neighbourhood |
| red | reset or off-screen |
| grey | COP is disabled |

## 4. Measured numbers

### 4.1 CPU oracle (`tests/unit/renderer/test_taa.cpp`)

Deterministic, no Vulkan device. The thin probe is a one-pixel bright bar moving one pixel per
frame with a zero velocity buffer (thin-geometry velocity dropout), 64x8, 24 frames.

| Probe | Before COP | After COP |
|---|---|---|
| Thin probe mean luma on the bar (true level 1.000) | 0.145 | 1.000 |
| Thin probe ghost ratio / trail (25% contrast) | 0.000% / 0 px | 0.000% / 0 px |
| Existing moving 96x8 bar ghost ratio / trail | 0.000% / 0 px | 0.000% / 0 px (unchanged path) |
| Existing static 64x8 edge, frame-119 mean / p99 / max | 0.000541 / 0.034640 / 0.034640 | same (COP off) |

The thin probe is the informative number: without COP the background history is blended into
the rod (10% current weight, so 0.05 + 0.9 * 0.05 = 0.145); with COP the previous rod texel is
selected and the bar keeps its own 1.000 history. The existing ghost probe is already clean on
the v2 path, which is why its ghost count does not move.

### 4.2 GPU capture and cost

Reference machine: Windows x64, Intel UHD Graphics (Vulkan 1.3.286), debug build, headless,
validation enabled. Internal 640x360 -> output 1280x720 (`--rivet-scale 2`), 12-frame capture,
`--courtyard`.

```
whale_pbr --headless --frames 12 --courtyard --width 1280 --height 720
        --rivet --rivet-cop --dump-frame docs/screenshots/rivet-cop.png
whale_pbr --headless --frames 12 --courtyard --width 1280 --height 720
        --rivet --rivet-cop-debug --dump-frame docs/screenshots/rivet-cop-mask.png
whale_pbr --headless --frames 12 --courtyard --width 1280 --height 720
        --rivet --rivet-thin --rivet-cop-debug
        --dump-frame docs/screenshots/rivet-cop-thin-mask.png
```

| Image | Shows |
|---|---|
| `docs/screenshots/rivet-cop.png` | 1280x720 courtyard with COP radius 1 |
| `docs/screenshots/rivet-cop-mask.png` | debug 5: green centre candidates, cyan dilated candidates on the character/ground silhouettes (7,692 cyan pixels, 0.83% of the image) |
| `docs/screenshots/rivet-cop-thin-mask.png` | debug 5 on the thin-rod scene; 7,724 cyan pixels |

Ghost harness, same 12-frame capture (`--rivet-ghost` for the box, `--rivet-thin` for the
one-pixel rod with zero velocity):

| Scene | COP | Ghost px | Object px | Ghost % | Trail px |
|---|---|---:|---:|---:|---:|
| Box (exact velocity) | off | 0 | 6,880 | 0.000 | 0 |
| Box (exact velocity) | on | 0 | 6,880 | 0.000 | 0 |
| Thin rod (zero velocity) | off | 0 | 1,040 | 0.000 | 0 |
| Thin rod (zero velocity) | on | 0 | 1,040 | 0.000 | 0 |

The red-ghost gate is already clean because Rivet's depth test rejects the wrong crossed
surface, so the ghost count is not the discriminating metric here. History retention is: debug
view 1 (accumulated sample count) over the rod's bounding box has mean 100.5 without COP and
137.9 with COP (tonemapped 0-255 grey; higher is more history). That is the visual difference
the gather is for, and the CPU probe above isolates it without the depth test.

Cost, `--bench --frames 120`, 1280x720 output / 640x360 internal, Intel UHD, debug:

| Run | `rivet.resolve` GPU p50 | graph GPU p50 |
|---|---:|---:|
| COP off | 1.286 / 1.321 ms (two runs) | 16.217 / 16.393 ms |
| COP radius 1 | 3.442 / 3.397 ms | 19.104 / 18.384 ms |
| COP radius 2 (`--frames 120`) | 7.937 ms | 27.374 ms |

Radius 1 adds about 2.1 ms to the resolve and 2-3 ms to the graph on this machine; radius 2
adds about 6.6 ms to the resolve. These are debug-build, integrated-GPU numbers, not a
release-frame budget claim. The sample runs at ~16 ms graph GPU without COP, so The feature is
GPU-bound and the extra reads are visible.

Validation: every capture above reports `Vulkan instance created (validation=true)` and the
logs contain no VUID/validation-error lines.

### 4.3 Determinism and default parity

The COP path is off unless `--rivet-cop` is present, so the default TAA/Rivet images are the
v2 images. The CPU test `taa_cop_disabled_path_ignores_the_candidate_neighbourhood` pins that
supplying the candidate neighbourhood with `cop = false` returns the same colour/alpha as the
v2 resolve, and the existing `taa_legacy_defaults_match_the_v1_resolve_formula` still passes.

Default-path capture parity, `--headless --deterministic --frames 4 --courtyard --width 1280
--height 720`: the main tree and this branch both write SHA-256
`EEC5381FE85F627E418C99D2BC81E789F45A85E8E83D48A4C622C39FEC8AF7BC` (byte-identical).

## 5. Shader validation

Both changed shaders compile with the Vulkan SDK 1.4.363.0 compiler and pass the SPIR-V
validator:

```
glslangValidator -V --target-env vulkan1.2 shaders/glsl/taa_resolve.frag
glslangValidator -V --target-env vulkan1.2 shaders/glsl/rivet_resolve.frag
spirv-val taa_resolve.frag.spv
spirv-val rivet_resolve.frag.spv
```

| Shader | glslangValidator | spirv-val |
|---|---|---|
| `shaders/glsl/taa_resolve.frag` | pass | pass |
| `shaders/glsl/rivet_resolve.frag` | pass | pass |
| `shaders/glsl/taa_resolve.frag` with the v2 default branches | pass (same module) | pass |
| `shaders/glsl/rivet_resolve.frag` with the v2 default branches | pass (same module) | pass |

The CMake `whale_shaders` target compiles the same modules into `build/windows-x64/bin/shaders/`
during the sample build.

## 6. Tests

`tests/unit/renderer/test_taa.cpp` (added cases; the v2 cases remain):

| Test | Pins |
|---|---|
| `taa_cop_packs_the_closest_depth_candidate` | nearest-depth selection and centre tie-break |
| `taa_cop_dilation_accepts_a_neighbour_and_reports_its_sample_uv` | a neighbour depth is accepted and its history UV is reported |
| `taa_cop_rejects_a_normal_mismatched_thin_candidate` | normal weight and inconsistent-candidate rejection |
| `taa_cop_radius_two_reaches_the_outer_ring` | radius 1 misses a 2-texel candidate; radius 2 accepts it |
| `taa_cop_velocity_guard_rejects_a_different_surface` | guide-velocity tolerance rejects a mixed surface |
| `taa_cop_disabled_path_ignores_the_candidate_neighbourhood` | COP off is identical to the current resolve |
| `taa_cop_thin_object_keeps_its_history` | one-pixel moving bar: background bleed before COP, clean history after |

Run:

```
build/windows-x64/bin/whale_tests.exe --filter taa
build/windows-x64/bin/whale_tests.exe --filter rivet
```

## 7. Resources read

Read-only; nothing under `resources/` was modified or staged. Contracts and public technique
only; no shader text, identifier or format was copied.

| File | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRClosestOccluder.ush` | Closest-occluder history is packed per previous pixel and validated with a world-depth tolerance `pixel_world_radius * 3 * 2 + depth_error`, rejection `saturate(2 - delta/epsilon)` (lines 99-158, 190-331). Our gather uses the public closest-depth contract with a different packing, layout and guard. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/TSRThinGeometryCommon.ush` | Thin geometry is encoded as a coverage/history-relaxation value (lines 44-142); the takeaway is that thin surfaces need their own history trust, not a background sample. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalAA.usf` | Nearest-depth neighbourhood search (`AA_CROSS`) supplies the motion vector from the closest of the 3x3/2-pixel-cross depth taps (lines 2133-2236), and the LDS depth cache. Our gather keeps depth/normal per tap and uses the candidate for the guards, not only the motion vector. |
| `resources/UnrealEngine/Engine/Shaders/Private/TemporalSuperResolution/` (directory) | History validation contracts and the separation of rejection from blending; no TSR code copied. |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/taa_resolve.glsl` | 3x3 closest-depth search selects the motion vector used for reprojection (`get_closest_pixel_velocity_3x3`, lines 145-171). Our guide velocity is a consistency guard, not the reprojection vector. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders/PostProcessing/Taa.azsl` | Nearest-depth neighbour supplies the motion vector for an edge pixel (lines 182-222). |
| `resources/WickedEngine/WickedEngine/shaders/temporalaaCS.hlsl` | 3x3 closest-depth search, closest-pixel velocity and a depth-history disocclusion fallback (lines 47-90). |
| `engine/renderer/rivet/Rivet.h`, `Rivet.cpp` | Existing CPU oracle, depth tolerance and resolve conventions extended here. |
| `engine/renderer/include/whale/renderer/TaaCpu.h`, `src/TaaCpu.cpp` | Existing forward-resolve oracle extended with the COP result fields. |
| `shaders/glsl/taa_resolve.frag`, `shaders/glsl/rivet_resolve.frag` | Existing resolve stages; the new gather is a separate function and the default branches are untouched. |
| `docs/design/rivet-behavior-spec.md`, `docs/rivet.md`, `docs/rivet-quality.md` | Existing contracts, budgets and debug ids. |

## 8. Limitations and risks

- This is a **gather** approximation of closest-occluder packing, not the reference's atomic
  scatter into a packed previous-depth buffer. It reads the same history depth/normal targets
  and adds no pass, target or history format.
- The guide velocity is the current-frame velocity at the corresponding neighbour. A previous
  velocity buffer would be a stronger test (Godot-style velocity disocclusion); it is still
  future work.
- A missing candidate rejects the history. At a silhouette this is conservative and can
  increase flicker slightly on a newly revealed surface; the spatial fallback (when enabled)
  absorbs it.
- TAA's candidate normal is the current-frame normal at the previous texel, not a stored
  previous normal (the forward path has no normal history). Rivet uses the true previous
  normal.
- Cost is opt-in and radius-dependent: radius 1 adds ~27 texture reads per resolve pixel on
  Rivet (three per tap), radius 2 ~75. The GPU capture is correctness evidence, not a
  release-frame p50/p95 claim.
- The sample's `--rivet-thin` rod is a synthetic 1-3 px object; it exercises velocity dropout
  and silhouette dilation, not a full production thin-geometry workload.
