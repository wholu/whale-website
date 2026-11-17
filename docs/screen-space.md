---
title: "Screen-space ambient occlusion and reflections (R3)"
---
# Screen-space ambient occlusion and reflections (R3)

Status: implemented. Forward remains the default; `--deferred` selects the
GBuffer path (`docs/deferred.md`). The screen-space effects are opt-in
(`--ssao`, `--ssr`) so every existing golden is bit-identical. `--ssr-hiz`
additionally enables the optional Hi-Z traversal; `--ssr` alone keeps the
linear march. `--ssr-cone` opts into the tile-classified, cone-footprint trace
described in section 4.5 (combine it with `--ssr-hiz` for the Hi-Z walk on
complex tiles). The default linear/Hi-Z path is unchanged when `--ssr-cone` is
absent.

## 1. Summary

| Piece | Kind | Output | Notes |
|---|---|---|---|
| `ssao.raw` | half-res `8x8` compute | `ssao_raw` RGBA8 (AO in RGB) | 16-sample hemisphere kernel, 64x64 blue-noise rotation |
| `ssao.blur` | half-res `8x8` compute | `ssao_ao` RGBA8 | 5x5 bilateral (linear depth + normal) |
| `ssr.trace` | half-res `8x8` compute | `ssr_trace` RGBA16F + optional `ssr_tile_class` RGBA8 | 12-step linear march (fallback), optional Hi-Z traversal over the shared Strata min/max pyramid, or opt-in `--ssr-cone` 8x8 tile classification + deterministic cone footprint; IBL fallback on a miss |
| `ssr.temporal` | half-res `8x8` compute | `ssr_history_accum` RGBA16F + persistent history ring | reprojection, rejection ladder, 3x3 clamp and roughness-aware blend |
| `ssr.resolve` | full-res raster | `ssr_reflection` RGBA16F | depth-aware 3x3 upsample, alpha = hit confidence |
| `screen.composite` | full-res raster | `screen_space_hdr` RGBA16F | forward-only merge of AO + reflection |

The AO target is the exact input a deferred lighting pass wants. Until R1's
`deferred.lighting` consumes it, the forward composite applies AO to the lit image; on the
`--deferred` path the same composite runs after lighting. Section 8 records the small diff that
moves AO into the lighting compute (and removes it from the composite); the module and target
already exist, so that is a wiring change, not a redesign.

The RHI has no `R8_UNORM` in R0, so the half-resolution AO targets use `RGBA8_UNORM` (4 B/px, the
same storage bandwidth as Godot's `RG8`). The spec's "R8_UNORM" line is therefore an
implementation note, not an API requirement.

## 2. Input contract

`engine/renderer/include/whale/renderer/ScreenSpace.h` defines the shared inputs:

| Input | Format (R1) | Required | Used by |
|---|---|---|---|
| `depth` | `D32_SFLOAT`, sampled | yes | SSAO raw/blur, SSR trace/resolve, composite |
| `normals` | `RGBA16F`, world-space normal | no | SSAO/SSR (otherwise reconstructed from depth) |
| `material` | `RGBA8_UNORM`, `r` = roughness | no | SSR (otherwise uniform `material_roughness`) |
| `scene_color` | `RGBA16F` lit HDR | SSR/composite | SSR hit shading, composite source |
| `fallback_ibl` | prefiltered environment cube | no | SSR misses/materials over the roughness cutoff |
| `hzb` | flat interleaved `vec2` min/max depth (Strata buffer) | no | SSR Hi-Z traversal; the linear march is used when absent |
| `velocity` | RG16F screen-space UV motion | no | temporal reprojection; the opt-in cone path's tile classifier |

`hzb` is the only input that is not a texture: it is the read-only storage buffer owned by
`strata::StrataHzbPass` (2.34 MB per frame slot at 1280x720, half-resolution mip 0; see
`docs/strata-hzb.md`). SSR does not allocate a second pyramid. `SsrHzbLayout` pins the level
extents, the flat offsets and the `(min, max)` encoding; `SsrPass::add_to_graph()` validates the
layout against the depth extent and degrades to the linear march on any mismatch. The buffer is
external to the FrameGraph, so the sample adds an explicit `ssr.trace` ->
`strata.hzb.build` dependency and the trace pass issues a `ShaderWrite -> ShaderRead` buffer
barrier.

`normals_encoded` selects `rgb * 2 - 1` decoding for `RGBA8` normal targets; R1's raw world-space
`RGBA16F` normal uses `false`. The sample wires `gbuffer.normal` / `gbuffer.material` on
`--deferred` and passes only depth on the forward path, which exercises the reconstruction and
uniform-roughness fallbacks.

`ScreenSpaceView` carries the **unjittered** view/projection, near/far and the render size. The
graph is rebuilt only on resize or a toggle, so the pass classes expose `set_view()`; the sample
calls it every frame before `FrameGraph::execute()`. The passes write their uniform blocks in
`record_*()`, never at graph-build time.

## 3. SSAO

### 3.1 Sampling

- One invocation per half-resolution pixel (`8x8` workgroups). The centre depth is fetched from
  the full-resolution depth texture at the centre of the 2x2 block.
- View-space position comes from `inverse_projection`; the normal is the GBuffer normal or, when
  absent, reconstructed from the four depth neighbours and oriented towards the camera.
- A 16-entry cosine-weighted hemisphere kernel (`ssao_sample_kernel()`) is uploaded in the
  parameter block. The shader and the unit tests use the same values, and the kernel length grows
  with the sample index so a lower tap count would still cover the disk.
- A deterministic 64x64 void-and-cluster blue-noise tile rotates the kernel per pixel. The
  generator (`generate_blue_noise()`) runs the Ulichney exchange on a torus with a 9x9 Gaussian
  cluster filter, then assigns ranks 0..N-1, so the tile is a permutation with a flat histogram
  and no seam when repeated.
- Occlusion rules match `ssao_visibility()`:
  - the occluder must be in front of the sample point (`delta.z > bias`);
  - occluders farther in front than `thickness` are rejected (the halo guard);
  - samples behind the tangent plane (`dot(N, occluder - P) <= 0`) do not count;
  - the contribution falls off with `radius / distance` over the depth range.
- `visibility = clamp(1 - (occlusion / 16) * intensity, 0, 1)^power`. Background pixels write 1,
  so silhouettes never darken the sky.

### 3.2 Bilateral blur

`ssao_blur.comp` is a 5x5 blur at half resolution. The weight for each tap is
`exp(-|linear(center) - linear(sample)| * depth_sigma) * max(dot(Nc, Ns), 0)^normal_power`.
Taps with a background depth next to geometry are skipped. The centre pixel always has weight 1,
so a rejected neighbourhood leaves the raw AO intact. That is the direct fix for halos: a depth
step of one metre at `depth_sigma = 10` gets a weight below `1e-3` (unit-tested).

## 4. SSR

### 4.1 Trace

`ssr_trace.comp` runs at half resolution:

1. Reconstruct the view position and normal; read roughness from the material target if bound.
   A zero, near-zero or non-finite normal writes the confidence-0 miss immediately: tracing a
   reflection from no surface would fabricate a hit.
2. Reject `roughness >= max_roughness` (0.7 by default) before marching and write the IBL
   fallback with confidence 0 (Godot does the same cutoff at line 125).
3. Reflect the view direction around the normal, bias the origin along the normal, and clip the
   ray at the near plane.
4. Project the start/end points to UV, clip the UV segment to `[0,1]^2`, and march `steps`
   (default 12) evenly spaced points. This is the fallback path; section 4.4 describes the
   optional Hi-Z traversal and the runtime selection rule.
5. A hit requires the surface to be in front of the ray (`delta.z > 0`) and within `thickness`
   (0.35 m default); that is the self-intersection/thickness test. Four binary-refinement steps
   localise the crossing.
6. Confidence = screen-edge fade × distance fade × roughness fade. On a miss, the prefiltered IBL
   cube is sampled in the reflection direction with the roughness mip and written with confidence
   0. The target is therefore complete for a deferred specular merge, while the forward composite
   only blends credited hits (no double-counted IBL).

### 4.2 Resolve

`ssr_resolve.frag` upsamples the half-resolution trace to a full-resolution `RGBA16F` target with
a 3x3 bilateral kernel over linear depth (`exp(-|Δdepth| / threshold)`, 0.2 m default). Taps are
fetched with `texelFetch` and each tap contributes `rgb * confidence * depth_weight`; the output
alpha is the weighted confidence. Multiplying by confidence before the gather keeps a miss's IBL
fallback out of a neighbouring hit's colour, which a bilinear sample cannot do. Reflections do not
bleed across a silhouette because a tap one metre away is rejected by the same exponential as the
SSAO blur.

Each half-resolution tap maps to the representative full-resolution pixel
`min(2 * tap + 1, full_max)`, the same mapping `ssr_trace.comp` uses for its centre pixel; deriving
it by scaling the UV would truncate to the left/top neighbour at odd extents. The CPU mirror
`ssr_resolve_gather()` and `ssr_resolve_tap_pixel()` implement the same clamp, mapping and
`exp(-|Δlinear depth| / max(threshold, 1e-3))` weight. The unit test pins the two properties the
shader relies on: one hit next to eight misses at the same depth resolves to the hit colour (not a
bilinear 0.75), and a confident tap at a far different depth contributes nothing.
`screen_space_ssr_resolve_gpu_oracle_parity` now drives the real `ssr.resolve` pass at 13x9 full
over 7x5 half, reads back both the full-resolution target and the half-resolution trace the GPU
consumed, and replays `ssr_resolve_gather()` on every output texel. The measured maximum error is
4.88e-4 in colour and 1.19e-4 in confidence. The captured trace contains two real hits and 33
misses: a mixed neighbourhood (one red hit among eight green confidence-0 fallbacks) resolves to
red (0.9995, 0, 0) at confidence 0.0955, an all-miss neighbourhood resolves to black/0, and a
confident far-depth tap (confidence 0.8599) gets a gather weight of 5.53e-4. This focused test
uses a synthetic 13x9 plane; §9.4 adds the same gather replay on the courtyard's production
deferred GBuffer.

### 4.3 Temporal accumulation

`ssr_temporal.comp` runs between the trace and the resolve when a velocity target is bound and
`SsrTemporalSettings::enabled` is set:

1. **Jitter.** The trace UV is offset by a deterministic R2 (plastic-constant) sequence in
   `[-0.5, 0.5]` half-res texels; sample 0 is the unjittered centre. Depth, normal and material
   still come from the nearest full-res pixel. The sequence resets on the first frame, a resize,
   a render-scale change, `SsrSettings::temporal.reset` and a detected camera cut.
2. **Reprojection.** `previous_uv = uv - velocity`, where velocity is the GBuffer RG16F
   screen-space motion in UV units (`0.5 * (current_ndc - previous_ndc) * (1, -1)`). An
   off-screen or above-`max_velocity` reprojection writes the current sample.
3. **Rejection ladder** (same order in the shader and `ssr_temporal_reject()`): reset/sky →
   off-screen → velocity magnitude/non-finite → relative linear-depth mismatch → normal dot
   below `normal_rejection` → roughness change → no positive-confidence history. A rejected
   pixel writes the current trace sample with its own confidence.
4. **Clamp.** The reprojected history is clamped to the min/max box of the current 3x3 trace
   taps that have positive confidence; misses are excluded so an IBL fallback cannot widen the
   box. `clamp_scale` shrinks or expands the box around its centre.
5. **Blend.** A sample only accumulates when it is a credited hit: if the centre is a miss (or,
   defensively, no tap has confidence), the resolve input becomes `vec4(current.rgb, 0)`, because
   the miss colour is the IBL fallback (or black), not a reflection. The persistent history keeps
   the reprojected history instead, so a later hit can still accumulate from the last valid sample
   rather than restarting every time the stochastic ray misses. Otherwise
   `alpha = clamp(history_alpha + roughness_boost * (roughness / max_roughness), 0, 0.98)`,
   `history_weight = alpha * history_confidence`, and
   `result = (current * current_confidence + clamped * history_weight) /
   (current_confidence + history_weight)`. Confidence accumulates as
   `current + history_weight * (1 - current)`.
6. **History handoff.** An accepted pixel writes the same blended value to the resolve input and to
   `history_[slot + 1]`; a miss writes confidence 0 to the resolve input and the preserved history
   to `history_[slot + 1]`. Each slot reads `history_[slot]` and writes the next slot, so no copy
   pass or fixed graph handle is involved; the ring is advanced by the device frame index. The
   textures are RGBA16F with `rgb` colour and `a` confidence. `ssr_history_slots()` in
   `ScreenSpace.h` is the single source of truth for `read = frame % 3`,
   `write = (read + 1) % 3`, and `record_temporal()` uses it. The CPU test replays a hit, a miss and
   a second hit through that mapping to prove the miss forwards the persistent history into the slot
   the next frame reads.

Disabling the velocity input or `SsrTemporalSettings::enabled` restores the pre-temporal
fresh-trace resolve exactly: no temporal pass is registered and the trace target feeds the
resolve directly.

### 4.4 Hi-Z

`ssr_trace.comp` implements the optional Hi-Z variant over the shared Strata min/max pyramid. The
linear march is the fallback and is selected at runtime; it is not a separate shader.

**Encoding.** The input is the flat buffer written by `strata_hzb_build.comp` (section 2 of
`docs/strata-hzb.md`). Level 0 is half resolution by default: each texel reduces the 2x2 sampled
depth block at `2 * position`, clamped at the last odd row/column. Level `l` is
`max(mip0_width >> l, 1) x max(mip0_height >> l, 1)`, packed immediately after level `l - 1`.
Every texel is an interleaved `(min, max)` pair of raw `[0, 1]` depth values (`0` = near) with no
padding. The build marks a cell complete only when every covered child is non-empty; an incomplete
or empty cell stores `(1, 0)`. SSR therefore treats `max == 0` as **unknown**, never as "contains
no geometry", and refines through it instead of skipping it. `SsrHzbLayout` in `ScreenSpace.h` and
the shader's `hiz_level_width()`, `hiz_level_height()` and `hiz_texel()` are the single source of
truth for the layout; `ssr_hzb_level_extent()` / `ssr_hzb_level_offset()` mirror them in the CPU
oracle, `ssr_hiz_cell_bounds()` pins the coverage of one cell, and the test suite checks the level
extents/offsets against `strata_hzb_build_cpu()` plus the bounds at the odd 127x97 extent.

**Traversal.** One cell at a time, starting at `hiz_start_level` (default 3, clamped to the level
count - 1) and at the clipped ray start `t_begin`. The prelude (reflection flip when the reflected
direction faces the surface, origin bias along the normal, near-plane clip and UV-segment clip) is
shared with the linear path; Hi-Z only replaces the march between `t_begin` and `t_end`:

1. Intersect `uv_start + delta * t` with the current cell's UV rectangle to obtain the parameter
   interval `[t0, t1]`. The interval is clamped to `[t, t_end]`. Cell bounds are coverage-exact:
   `ssr_hiz_cell_bounds()` returns
   `[cell * cell_size, min((cell + 1) * cell_size, full)) / full`, where
   `cell_size = (half_mip0 ? 2 : 1) << level`. This matches the build's `[2x / W, (2x + 2) / W)`
   coverage at odd extents; the old `cell / ceil(W / 2)` form stretched every cell and mis-bounded
   the last column/row. The shader and the CPU oracle select the cell from the full pixel and use
   the same bounds.
2. Convert the cell's `min`/`max` raw depths to view-space `z` (`-linearize_depth(...)`) and test
   the ray's depth interval at `t0`/`t1`. A cell can contain a hit only when
   `0 < surface_z - ray_z <= thickness` is possible somewhere in the interval, i.e.
   `near_z > ray_z(t1)` and `far_z < ray_z(t0) + thickness`. This is the same thickness rule as
   the linear march, evaluated conservatively over the whole cell.
3. **Rejected cell** (no possible hit): advance `t` to `t1 + 1e-5` and raise the level by one
   (bounded by the level count). The ray never moves backwards.
4. **Candidate cell** (or an incomplete cell): descend one level and re-test at the same `t`. The
   descent is bounded by the pyramid height, so a cell is refined, never re-walked.
5. **Mip 0**: sample the cell interval with a deterministic set of taps. The tap count is
   `max(refine_steps, 1) + 1` for a normal 2x2 cell; when the cell interval is longer than one
   linear-march step (a ray projected to nearly a point, for example) it is raised to `steps` so
   Hi-Z never samples a wide cell more coarsely than the fallback. Each tap applies the exact
   linear-march point test (surface in front, within `thickness`, valid depth). A tap that hits is
   localised with the same binary refinement as the linear march. A thin occluder that falls
   between two uniform linear steps is therefore found when it occupies a level-0 cell on the ray;
   a sub-texel occluder, or one outside the thickness rule, can still be missed. There is no
   stochastic tap and no stochastic ray reuse.

**Termination and budget.** `t` is monotone, the level changes are bounded by the pyramid height,
the loop stops at `t_end` or the screen edge, and the traversal visits at most
`clamp(SsrSettings::hiz_max_cells, 1, kSsrHzbMaxCells)` cells (`kSsrHzbMaxCells = 128 (v2; default budget 64)`, the same
bound WickedEngine uses at `ssr_raytraceCS.hlsl:28`). Exhausting the budget, leaving the screen or
reaching `t_end` without a hit is a miss: the pass writes the IBL fallback with confidence 0. The
CPU oracle `trace_ssr_ray_hiz()` implements the same loop, the same cell test, the same tap count
and the same binary refinement; `trace_ssr_ray_hiz()` delegates to `trace_ssr_ray()` unchanged
when the setting is off, the layout is invalid or no sampler is supplied.

**CPU parity.** The oracle now mirrors the shader prelude instead of diverging from it: there is no
`direction.z >= -1e-5` reject (the shader clips at the near plane and traces whatever segment
remains), both sides treat raw depth `>= 0.999999` as sky (`kSsrSkyDepth`), and the Hi-Z cell test
uses a private f32 `hiz_linearize_depth()` with the shader's arithmetic and clamp order. The public
`linearize_depth()` keeps its f64 intermediate for the far-plane contract; the two differ by less
than one f32 ULP. The CPU test includes a tilted normal whose reflection has `z > 0` and checks that
the clipped march still finds the surface. The Hi-Z parity test also dispatches the shader with
`params5.x = 0`, the value the per-frame gate writes on a failed build, and checks it against
`trace_ssr_ray()`.

**Runtime selection.** `SsrInputs::hzb` is optional. `SsrPass::add_to_graph()` validates the
layout against the depth extent, binds the buffer at set 0/binding 7 and sets `params5.x = 1`.
With no pyramid (or `hiz_enabled == false`) it binds a 2-float `(1, 0)` placeholder and sets
`params5.x = 0`; the shader then runs the original linear loop, which is the same source and the
same arithmetic as before this feature. The pyramid is not a FrameGraph resource: the sample adds
`ssr.trace` -> `strata.hzb.build` and the trace pass issues the buffer barrier. The temporal
accumulator's contract (section 4.3) is unchanged; Hi-Z only changes where the fresh trace lands.

The layout being bound is not enough: the pyramid producer reports per frame through
`SsrHzbInput::frame_ready`. `record_trace()` combines that answer with the per-frame ring resolver
in `ssr_hzb_trace_active()`. When the build failed or the resolver returned null, the pass writes
`params5.x = 0`, skips the ring rebind and the buffer barrier, and does not read stale pyramid
data. The sample's `strata.hzb.build` callback sets the flag false at entry and true only after
`StrataHzbPass::record()` succeeds. `--ssr-hiz` only opts SSR into this trace; it does not enable
Strata HZB occlusion or repair, which stay behind `--strata-hzb`/`--strata-hzb-no-repair`. The
sample's cut census reports pyramid availability and HZB occlusion as separate fields.

**Determinism.** Given the same HZB, view, depth and settings, the traversal order, tap positions
and refinement are fixed. The only sub-pixel variation remains the temporal R2 jitter documented in
4.3.

Section 4.5 adds the opt-in 8x8 tile classification and cone footprint on top of
this traversal; it remains off unless `--ssr-cone` is passed.

### 4.5 Opt-in tile classification and cone footprint (`--ssr-cone`)

`--ssr-cone` switches `ssr_trace.comp` to a second, independent branch. Every new parameter is
zero/off on the default path, the extra classification target is not allocated, and the shader
never writes the classification binding, so the linear and Hi-Z images above are unchanged.

**Tile classification.** Each half-resolution invocation classifies the 8x8 full-resolution tile
containing its representative full pixel (`/8`, clamped at the last row/column). The classifier
samples every pixel in that tile:

- raw depth, treated as sky at `>= 0.999999`; non-sky pixels contribute their f32-linearized
  view depth (the same arithmetic as the Hi-Z cell test);
- the GBuffer world normal, rotated to view space and normalized; `normal_coherence` is
  `|sum(unit normals)| / valid_normal_count`;
- the GBuffer velocity, whose maximum UV magnitude is kept.

`ssr_tile_stats()` and `ssr_classify_tile()` in `ScreenSpace.h`/`ScreenSpace.cpp` mirror this
exactly. A tile is:

| Class | Rule | Trace selection |
|---|---|---|
| `Sky` | `sky_fraction >= 0.875` | a non-sky centre is a silhouette: full linear march, cone taps disabled |
| `Planar` | coherence `>= 0.985`, relative linear-depth range `<= 0.08`, max velocity `<= 0.02` | linear march with `max(4, round(steps * 0.5))` steps, cone taps enabled |
| `Complex` | everything else | Hi-Z walk when a pyramid is active, otherwise the full linear march; cone taps enabled |

The classifier writes the enum (`0/1/2`) into the half-resolution `ssr_tile_class` RGBA8 target
(each byte stores the class value). The target is graph-owned and exists only on this path; a
readback compares it byte-for-byte with the CPU classifier. There is no separate classification
dispatch: each half pixel redundantly classifies its containing tile. That is a deliberate
trade for a one-shader path and is a reported limit, not a tile-list dispatch optimisation.

**Cone footprint.** At each march candidate the cone path first applies the strict centre test
(`0 < surface_z - ray_z <= thickness`) and the existing binary refinement. If that fails, a fixed
pattern of 16 taps tests the screen-space disk around the candidate: eight directions at radius
1.0 and the same eight at radius 0.5. There is no random tap, no per-pixel rotation and no
temporal jitter beyond the existing accumulator R2 sequence.

The footprint radius in full-resolution pixels is

```text
radius_px = (base + roughness * roughness_radius + t * distance_radius) * (full_height / 720)
```

with defaults `base = 1`, `roughness_radius = 6`, `distance_radius = 4`. A tap accepts a surface
inside `thickness + thickness_scale * radius_px * (max_distance / full_height)` with
`thickness_scale = 0.5`; the centre always keeps the strict `thickness`. The first accepting tap in
the fixed order wins, and its UV is the reported hit UV. Taps are not individually binary-refined,
so a tap hit is the sampled candidate, not a sub-texel crossing. Taps are tested even when the
centre sample is sky, which is how a cone footprint finds a silhouette-adjacent surface that a
single ray steps over.

**Parity and measurement.** The CPU oracle `trace_ssr_ray_cone()` takes the classifier result
explicitly and mirrors the march, footprint, tap order, thickness rule and confidence tail.
`screen_space_ssr_cone_gpu_cpu_parity` drives the real shader at 64x64 full / 32x32 half:
512 sky / 256 planar / 256 complex half-pixel classifications, 333 GPU and 333 CPU hits, zero
class mismatches, zero hit-mask mismatches, maximum confidence error 2.09e-4 and zero colour error
(the scene is constant). On the 480x270 courtyard GBuffer (240x135 half) the same replay classifies
12,256 sky / 10,032 planar / 10,112 complex half pixels with zero class mismatches; GPU and CPU
both report 408 hits but eight pixels flip on a thickness boundary. For the 400 agreed hits the
maximum confidence error is 2.04e-4 and the maximum colour error is 1.13e-3 (0 over 5e-3). A
four-frame accumulation run on the same cone path accepts 422 samples through
`ssr_temporal_accumulate()` with zero resolve-input and persistent-history mismatches (maximum
colour 6.92e-4, maximum confidence 4.12e-4), so the existing temporal contract is unchanged.

## 5. Forward composite

`screen_space_composite.frag` applies:

- `color *= mix(1, ao, ao_strength)` when an AO target is present;
- `color = mix(color, reflection.rgb, reflection.a * roughness_weight * strength)` when a
  reflection target is present;
- `roughness_weight = 1 - roughness / max_roughness`, with per-pixel roughness on the deferred
  path and the uniform fallback otherwise;
- when normals are bound, a Schlick term modulates the weight between 0.35 and 1.0 (the forward
  path's approximation of the grazing-angle rise; the deferred merge will use F0 directly).

The composite writes a new `RGBA16F` target. TAA (which stays after it) reads that target, so
temporal history sees the AO/reflection result instead of the raw lit image.

## 6. Pass order

Forward (`--ssao --ssr`):

`shadow.cascade*` → `pbr.sky` → `pbr.opaque` → `ssao.raw` → `ssao.blur` → `ssr.trace` →
`ssr.temporal` → `ssr.resolve` → `screen.composite` → `taa.resolve` → `bloom` → `post.tonemap`

Deferred:

`shadow.cascade*` → `gbuffer` → `deferred.lighting` → `pbr.forward_overlay` (masked only) →
`ssao.raw` → `ssao.blur` → `ssr.trace` → `ssr.temporal` → `ssr.resolve` → `screen.composite` →
`taa.resolve` → `bloom` → `post.tonemap`

`ssr.temporal` is absent when temporal accumulation is disabled or no velocity target is bound.

With `--ssr-hiz` the same graphs gain `strata.hzb.build` immediately after the opaque/GBuffer
depth write. The pyramid is shared with Strata, but this flag only feeds the SSR trace: Strata HZB
occlusion and repair stay behind `--strata-hzb`/`--strata-hzb-no-repair`. `ssr.trace` is ordered
after the build by an explicit pass dependency because the pyramid is an external storage buffer,
not a graph texture. The pass is created for SSR even when `--strata` is off.

The graph culls nothing here: the composite/taa/tonemap chain keeps every producer alive, and the
SSAO/SSR reads declare their inputs, which inserts the `DepthAttachment → ShaderRead` barrier and
keeps the GBuffer pass alive.

## 7. Memory and budgets

At 1920x1080 (half res = 960x540):

| Target | Format | Bytes | Comment |
|---|---|---:|---|
| `ssao_raw` | RGBA8 | 2.07 MB | 4 B/px half res |
| `ssao_ao` | RGBA8 | 2.07 MB | 4 B/px half res |
| `ssr_trace` | RGBA16F | 4.15 MB | 8 B/px half res |
| `ssr_history_accum` | RGBA16F | 4.15 MB | 8 B/px half res; temporal resolve input |
| `ssr_history` ring | RGBA16F | 12.44 MB | 3 frame slots; 8 B/px half res each |
| `ssr_reflection` | RGBA16F | 16.59 MB | 8 B/px full res |
| `ssr_tile_class` | RGBA8 | 2.07 MB | cone path only; 4 B/px half res |
| `screen_space_hdr` | RGBA16F | 16.59 MB | forward only; deferred can consume AO/reflection directly |

The Hi-Z path adds no SSR allocation: it reads the Strata min/max pyramid (5.5 MB per frame slot at
1080p, 2.3 MB at 720p; 2 slots with the default frames-in-flight = 2). The pyramid is shared with
Strata when both features are on and is created by `--ssr-hiz` even when Strata is off.

Total R3 additions: ~41.5 MB at 1080p (21.0 MB at 720p), plus 2.07 MB at 1080p (0.92 MB at
720p) when `--ssr-cone` allocates `ssr_tile_class`. The design's 27 MB post line assumes
transient aliasing (off in the R0-R2 FrameGraph and not added here). Once deferred lighting
consumes AO and merges the reflection, `screen_space_hdr` disappears and the total drops to
~25 MB; a half-resolution deferred specular lookup would remove `ssr_reflection` as well
(~8 MB). The per-pass GPU budgets are 0.95/2.30 ms (SSAO) and 0.90/2.20 ms (SSR) at
720p/1080p in `docs/design/renderer2-spec.md`; measured numbers on the reference Intel UHD are in
section 9.

## 8. Wiring for R1 deferred lighting (next step)

The merged R1 lighting compute (`engine/renderer/src/DeferredLighting.cpp`,
`shaders/glsl/deferred_light.comp`) evaluates IBL diffuse/specular internally. To follow the
spec's "AO modulates ambient and diffuse IBL, before SSR" rule:

1. Add `const rhi::Texture* ao` to `DeferredLightingResources` and a set 5 layout with one
   combined image sampler; `create()` allocates the per-frame set, `add_to_graph()` writes it.
2. Add `layout(set = 5, binding = 0) uniform sampler2D ao_texture;` to `deferred_light.comp` and
   multiply the diffuse IBL (and any ambient fallback) by `texture(ao_texture, uv).r`. Do **not**
   multiply the direct sun/point terms.
3. Call `ssao_pass.add_to_graph()` before `deferred_lighting.add_to_graph()`, pass the AO handle,
   and set `screen_space_settings.ao_enabled = false` so the composite only merges reflections.

Because the SSAO/SSR modules were written against the R1 handle/format contract, this is a
handle-passing change; no SSAO shader or CPU reference changes.

## 9. Tests and gates

CPU tests (`tests/unit/renderer/test_screen_space.cpp`):

| Test | Proves |
|---|---|
| `screen_space_ssao_kernel_is_hemisphere` | 16 samples, `z > 0`, length increases, deterministic |
| `screen_space_blue_noise_is_deterministic_and_uniform` | reproducible permutation, no empty histogram bucket, bounded counts |
| `screen_space_depth_linearization_matches_projection` | `linearize_depth` agrees with the RH ZO projection at 0.5-40 m |
| `screen_space_ssao_visibility_hemisphere` | in-front occluders darken, behind/far ones do not |
| `screen_space_ssao_bilateral_rejects_edges` | 1 m depth step and a 90-degree normal step are rejected |
| `screen_space_ssr_hits_and_rejects` | plane hit, max-distance miss, thickness rejection, backwards ray |
| `screen_space_ssr_resolve_uses_confidence_weighting` | one hit next to eight misses resolves to the hit colour; all-miss is black/0; far-depth taps contribute nothing |
| `screen_space_ssr_resolve_tap_mapping_is_coverage_exact` | `min(2 * tap + 1, full - 1)` mapping at 13x9/7x5 and 320x180 extents |
| `screen_space_ssr_resolve_gpu_oracle_parity` | GPU: real `ssr.resolve` at 13x9/7x5 read back with the trace input; every texel matches `ssr_resolve_gather()` (max colour 4.88e-4, confidence 1.19e-4); mixed hit/miss, all-miss and depth-rejected neighbourhoods are found by scanning |
| `screen_space_ssr_history_slots_and_miss_handoff` | `read = frame % 3`, `write = (read + 1) % 3` for 8 frames; miss forwards persistent history across two frames |
| `screen_space_ssr_hzb_frame_gate_falls_back_to_linear` | any false gate input selects the no-HZB reference path |
| `screen_space_ssr_towards_camera_reflection_is_traced` | a tilted normal with `reflection.z > 0` is clipped and traced, not rejected |
| `screen_space_ssr_hiz_layout_matches_strata` | shader level extents/offsets match `strata_hzb_build_cpu()` for half and full mip 0 |
| `screen_space_ssr_hiz_hits_same_plane_as_linear` | Hi-Z lands on the same plane as the linear march within two level-0 cells and half the thickness |
| `screen_space_ssr_hiz_finds_a_thin_occluder` | a 4-pixel occluder between two uniform linear steps is found by the mip-0 sub-sampling |
| `screen_space_ssr_hiz_odd_extent_finds_the_last_column` | 127x97 half mip 0: direct cell bounds are [126/127, 1] (not [63/64, 1]) and a one-pixel occluder in full column 126 is found |
| `screen_space_ssr_hiz_misses_and_clamps` | far surfaces and all-unknown sky cells return a confidence-0 miss |
| `screen_space_ssr_hiz_refines_to_the_plane` | mip-0 binary refinement converges to the analytic crossing (0.02 m) |
| `screen_space_ssr_hiz_no_pyramid_is_byte_identical` | disabled setting, invalid layout and missing sampler reproduce `trace_ssr_ray()` field for field |
| `screen_space_ssr_hiz_gpu_cpu_parity` | GPU `ssr_trace.comp` matches the CPU Hi-Z oracle on hit/miss, confidence and colour over a hit/sky split; with `params5.x = 0` it matches `trace_ssr_ray()` |
| `screen_space_ssr_cone_tile_classification` | tile aggregation over depth/normal/velocity and the Sky/Planar/Complex thresholds, including a depth step, normal break and velocity rejection |
| `screen_space_ssr_cone_footprint_is_deterministic_and_wide` | the fixed +X tap finds a one-texel surface 8 px off the centre ray that the strict march misses; a Sky class disables taps; the result repeats exactly; a Planar class uses the reduced budget and still lands on the plane |
| `screen_space_ssr_cone_gpu_cpu_parity` | GPU: real `ssr_trace.comp` at 64x64/32x32 with the cone gate on; every half pixel's classification and trace match the CPU oracle (512 sky / 256 planar / 256 complex, 333 hits, 0 mismatches, max confidence 2.09e-4) |
| `screen_space_ssr_courtyard_cone_trace_readback` | GPU: 480x270 courtyard with `--ssr-cone --ssr-no-temporal`, 240x135 half. 12,256 sky / 10,032 planar / 10,112 complex classifications, 0 class mismatches; 408/408 hits with 8 thickness-boundary flips, agreed max confidence 2.04e-4 / colour 1.13e-3. A four-frame temporal run accepts 422 samples with 0 resolve-input/persistent mismatches |
| `screen_space_ssr_multiframe_ring_readback` | GPU: six real `begin_frame`/`end_frame` submissions through one cached `SsrPass`; the actual read/write slots rotate 0→1→2→0 with distinct ring textures, a hit accumulates confidence 0.501→0.731→0.836→0.884, a miss resolves at 0 while forwarding the persistent 0.884, and the next hit resumes at 0.907 |
| `screen_space_ssr_hzb_gate_multiframe_readback` | GPU: a real pyramid frame, a `frame_ready=false` frame and a null-resolver frame; B and C are byte-identical to a pass with no HZB bound, the Hi-Z frame differs in 648 texels, and `last_trace_hzb_active()` records the `params5.x` value each frame actually used |
| `screen_space_ssr_odd_extent_hiz_frame_slot_readback` | GPU: 127x97 over 64x49; slot A vs linear differs in 2,620 texels, slot B vs A in 16,080, and `frame_ready=false` is byte-identical to no HZB |
| `screen_space_ssr_odd_extent_temporal_camera_readback` | GPU: 127x97 over 64x49 with a yawed camera and exact reprojection velocity; witness (29,1) accumulates 0.5010→0.7305→0.8359, misses to 0 while keeping 0.8359, recovers to 0.8843 |
| `screen_space_ssr_courtyard_trace_resolve_readback` | GPU: 480x270 deferred courtyard GBuffer, production linear trace + resolve. 32,400 half texels compared with `trace_ssr_ray()`: 416 hits, 0 hit mismatches, max confidence 2.04e-4, max hit colour 1.13e-3. 129,596 of 129,600 full texels compared with `ssr_resolve_gather()`: max colour 9.77e-4, max confidence 2.44e-4; 4 silhouette texels are reported separately because every bilateral weight underflows f32 on the GPU |
| `screen_space_ssr_courtyard_temporal_readback` | GPU: 480x270 courtyard, four real frames, temporal ring slots 0→1; 32,400 half texels compared with `ssr_temporal_accumulate()` (about 430 accepted). Resolve input and persistent history have 0 mismatches at the 2e-3 gate, max colour 6.9e-4 and max confidence 4.8e-4 |
| `screen_space_ssr_courtyard_hiz_trace_resolve_readback` | GPU: 480x270 courtyard over the 240x135 half mip 0 pyramid, production Hi-Z trace + resolve. The dumped HZB matches `strata_hzb_build_cpu()` exactly (0 worst min/max error; 26,044 complete / 17,011 unknown cells). 32,400 half texels compared with `trace_ssr_ray_hiz()`: 369 GPU hits / 368 oracle hits, 1 classification flip at a thickness boundary (GPU confidence 0.283), agreed max confidence 1.98e-4 (0 over 2e-3), max hit colour 4.63e-2 (30 of 368 agreed hits over 5e-3, sub-texel edge sampling). `ssr_resolve_gather()` matches 129,596 of 129,600 full texels, max colour 4.88e-4 / confidence 2.44e-4. A second `--ssr-readback-force-linear` run has an identical GBuffer/HZB, `hzb_trace_active=0`, and matches `trace_ssr_ray()` exactly (416 hits, 0 mismatches, max confidence 2.04e-4, max colour 1.13e-3). The Hi-Z and forced-linear GPU traces differ in 403 half texels and 51 hit-mask texels |
| `screen_space_ssr_courtyard_hiz_multiframe_readback` | GPU: 480x270 courtyard, six real frames with the sample's existing deterministic frame-indexed camera pan (0.25 m/frame), trailing five dumped by `--ssr-readback-frames 5`. HZB slots 1,0,1,0,1 of 2; every 240x135/8-level dump matches `strata_hzb_build_cpu()` exactly (0 min/max error, 25,747-26,073 complete / 17,019-17,308 unknown cells). Per frame, `trace_ssr_ray_hiz()` hits 459/479/486/445/404 GPU vs 457/476/481/445/397 oracle, with 2/3/5/10/25 thickness-boundary flips out of 32,400 and agreed max confidence 1.98e-4/4.92e-4/1.98e-4/1.04e-3/8.99e-4. Replaying the same GBuffer/depth with the farthest frame's HZB changes 6/1/4/6/72 expected confidences (max delta 2.83e-1), so the trace consumed this frame's pyramid. `ssr_resolve_gather()` on `resolve_input` stays within 9.77e-4 colour / 4.88e-4 confidence (0-10 silhouette underflow texels). `ssr_temporal_accumulate()` reproduces resolve input and persistent history with 0 mismatches, and each frame's GPU `history_read` equals the previous frame's CPU persistent value over all 32,400 texels (max 9.31e-4 colour / 1.45e-4 confidence; about 300-390 accepted per frame). Witness (110,77): trace 0.2827 → miss (resolve 0, persistent 0.4727) → recovery 0.6001 |
| `screen_space_ssr_edge_fade` | 0 at the border, 1 past the fade band |
| `screen_space_passes_register_in_graph` | GPU: SSAO+SSR+composite descriptor sets/pipelines and live pass count |
| `screen_space_ssr_temporal_first_frame_resets` | reset writes the current sample with no history |
| `screen_space_ssr_temporal_box_clamp` | 3x3 neighbourhood clamp and miss exclusion |
| `screen_space_ssr_temporal_rejects_disocclusion` | depth, normal, roughness, velocity, off-screen and no-history rejection |
| `screen_space_ssr_temporal_blend_is_roughness_aware` | higher roughness retains more history |
| `screen_space_ssr_temporal_is_deterministic` | R2 jitter and the blend replay exactly |
| `screen_space_ssr_camera_cut_detects` | angle and distance cuts reset history |
| `screen_space_ssr_camera_cut_detects_compound_turns` | yaw+pitch and pure roll reset history |
| `screen_space_ssr_temporal_miss_consumes_no_history` | a miss resolves at confidence 0 but preserves the persistent history |
| `screen_space_ssr_temporal_rejects_a_degenerate_normal` | zero, near-zero, NaN and infinite normals reject on both sides, even with a zero threshold |
| `screen_space_ssr_temporal_gpu_cpu_parity` | GPU shader matches the CPU oracle on the rejection ladder, clamp, blend, the miss handoff and both outputs |
| `screen_space_ssao_requires_depth` | missing depth returns `kInvalid` and adds no pass |

### 9.1 Temporal capture and multi-frame readback

The temporal ring and the accumulator wiring are now covered by
`screen_space_ssr_multiframe_ring_readback`. It records one cached `SsrPass` graph through six
`Device::begin_frame()`/`end_frame()` submissions, so `record_trace()`/`record_temporal()` see a real
monotonically increasing `frame_index()`. After every frame the test copies the persistent ring slot
named by `last_history_write_slot()` and the resolve input named by `resolve_input_texture()`.

Measured witness (half-resolution pixel 10,1):

| Frame | Ring read → write | Resolve alpha | Persistent alpha |
|---:|---|---:|---:|
| 0 | 0 → 1 | 0.5010 | 0.5010 |
| 1 | 1 → 2 | 0.7305 | 0.7305 |
| 2 | 2 → 0 | 0.8359 | 0.8359 |
| 3 | 0 → 1 | 0.8843 | 0.8843 |
| 4 (miss) | 1 → 2 | 0.0000 | 0.8843 |
| 5 (hit again) | 2 → 0 | 0.9067 | 0.9067 |

The test also checks that every observed read slot equals the previous frame's write slot, that
read and write never name the same ring texture, and that the slot sequence over the first four
frames is exactly 0→1→2→0. The miss frame therefore proves both halves of the contract: the resolve
input drops to confidence 0 while the persistent history that the next frame reads still holds the
pre-miss value.

The documented capture is image evidence, not a cross-driver golden. 1280x720 courtyard,
deferred, 4 frames, `--deterministic --no-taa --validation`, five fresh processes per mode
(2026-11-05, Intel UHD Graphics, Vulkan 1.3.286):

| Run | Passes | Image | SHA-256 |
|---|---:|---|---|
| no SSR (5/5 identical) | 20 | 1,030,946 B | `45ad199a…7d538` |
| SSR (5/5 identical) | 24 | 1,033,277 B | `733c4734…93808` |
| SSR Hi-Z (5/5 identical) | 25 | 1,031,849 B | `a4c3d20c…fbdf5` |
| SSR (`--ssr-no-temporal`, 3/3 identical) | 23 | 1,032,703 B | `18bc5af9…c3e60` |
| SSR Hi-Z (`--ssr-no-temporal`, 3/3 identical) | 24 | 1,031,918 B | `5bbeb7bc…51092` |

All fifteen logs report zero VUIDs and zero validation errors. The two no-temporal modes are
also run twice in fresh processes by
`screen_space_ssr_no_temporal_capture_is_byte_identical`, which compares the PNG bytes.

Earlier builds split five `--ssr` processes into `3e1a75c7…` (4) and `c8686ffe…` (1), and five
`--ssr-hiz` processes into `90bf421f…` (4) and `516ccf24…` (1), with a 1-2/255 channel delta in
33-359 pixels confined to the SSR reflection region. That variance required the cross-frame
history read (disabling temporal accumulation or forcing a reset removed it) and was never
root-caused; serializing frames with `wait_idle()` moved it to a different hash. The variance is
intermittent rather than gone: a later 10-process batch reproduced the same default linear hash
in 9/10 runs (§9.4), so the table above is one measured batch, not a guarantee. The shader-level
CPU/GPU parity tests (`screen_space_ssr_temporal_gpu_cpu_parity`,
`screen_space_ssr_hiz_gpu_cpu_parity`) remain the byte-level determinism gate, and the captured
hashes are evidence for this machine only.

### 9.2 Hi-Z capture and gate readback

`screen_space_ssr_hzb_gate_multiframe_readback` runs a real `SsrPass` on three frames:

1. frame A with a valid pyramid and `frame_ready = true`;
2. frame B with the same pyramid bound but `frame_ready = false`;
3. frame C with `frame_ready = true` but the per-frame resolver returning `nullptr`.

A separate pass with no `SsrHZB` bound at all is the linear reference. The test reads back the
full-resolution `ssr_reflection` target produced by the real `ssr.resolve` pass. B and C are
byte-identical to the linear reference (0 differing half-float texels), while A differs in 648
texels, so `params5.x` selects a genuinely different trace path rather than only flipping a flag.
`last_trace_hzb_active()` records true for A and false for B/C.

The same gate is exercised at the odd 127x97 extent over a 64x49 half-resolution pyramid by
`screen_space_ssr_odd_extent_hiz_frame_slot_readback`. Two different pyramids are resolved on
consecutive frames: slot A versus the linear reference differs in 2,620 texels (max 14,485
half-float ULP), and replacing A with slot B changes 16,080 texels, which proves `record_trace()`
consumed the per-frame slot. The `frame_ready=false` frame reproduces the no-HZB pass exactly
(0 differing texels).

1280x720 courtyard, deferred, 4 frames, `--deterministic --no-taa --validation`, five fresh
processes (2026-11-05, Intel UHD Graphics, Vulkan 1.3.286):

| Run | Passes | Image | SHA-256 |
|---|---:|---|---|
| SSR (linear fallback, `--ssr`) | 24 | 1,033,277 B | `733c4734…93808` (5 of 5) |
| SSR + Hi-Z (`--ssr-hiz`) | 25 | 1,031,849 B | `a4c3d20c…fbdf5` (5 of 5) |
| SSR + Hi-Z (`--ssr-no-temporal`, 3/3 identical) | 24 | 1,031,918 B | `5bbeb7bc…51092` |

All logs report zero VUIDs and zero validation errors. The pyramid log is
`Hi-Z trace: 10 level(s), mip 0 640x360 (half-res mip 0) over 1280x720 depth` and the build
reports `HZB build pass recorded (half-res mip 0)` in every run.

Earlier builds produced small variants in both the linear and Hi-Z paths (four or five distinct
hashes across five processes, 33-720 differing pixels, 2/255 maximum), and disabling temporal
accumulation stabilized both. That was the SSR temporal-history variance described in §9.1. A
later 10-process batch reproduced the default linear hash in 9/10 runs, so the variance is
intermittent rather than removed; the removing change was not bisected. `--ssr-hiz` only creates
the pyramid for the SSR trace; Strata occlusion/repair stay off unless `--strata-hzb` is also
passed.

```text
whale_pbr --courtyard --deferred --ssr --headless --deterministic --width 1280 --height 720
        --frames 4 --no-taa --validation --dump-frame <out.png>
whale_pbr --courtyard --deferred --ssr-hiz --headless --deterministic --width 1280 --height 720
        --frames 4 --no-taa --validation --dump-frame <out.png>
```

The committed reference images remain `docs/screenshots/ssr-hiz-off.png` and
`docs/screenshots/ssr-hiz-on.png`. They predate the SSAO-normal and bloom-order fixes, so they
are on/off evidence rather than a pixel match for the current build. Their on/off delta:
only the reflection region differs, bbox (428, 227)-(753, 669), 0.14% of pixels above 8/255 and a
maximum of 12/255. Exposure and geometry are identical.


### 9.3 Odd-extent, moving-camera readbacks

Two readbacks extend the GPU coverage past the original 64x64 synthetic scene. Both still use a
synthetic infinite plane, not the courtyard sample; they add the odd 127x97 full / 64x49 half
extent and a real per-frame view matrix.

`screen_space_ssr_odd_extent_temporal_camera_readback` yaws the camera between frames, builds the
GBuffer velocity by reprojecting each world-space point through the previous view, and runs the
production kRing accumulator for five frames. Frame 0 is unjittered; frame 3 is an IBL-less miss
and frame 4 restores the hit. Witness half pixel (29,1) moves by (-0.02647, -0.00051) UV and
reports:

| Frame | Resolve alpha | Persistent alpha |
|---:|---:|---:|
| 0 | 0.5010 | 0.5010 |
| 1 | 0.7305 | 0.7305 |
| 2 | 0.8359 | 0.8359 |
| 3 (miss) | 0.0000 | 0.8359 |
| 4 (hit) | 0.8843 | 0.8843 |

The full-resolution `ssr_reflection` target is also read back: its alpha is >0.2 on frames 0 and
4 and <=1e-3 on the miss frame. The test observes the 0→1→2→0 read mapping and asserts that every
read slot equals the previous write slot.

### 9.4 Courtyard production-GBuffer readback

`screen_space_ssr_courtyard_trace_resolve_readback`,
`screen_space_ssr_courtyard_temporal_readback` and
`screen_space_ssr_courtyard_hiz_trace_resolve_readback` close the synthetic-scene gap by running the
real sample on the courtyard's deferred GBuffer. The sample's diagnostic mode is:

```text
whale_pbr --courtyard --deferred --ssr --headless --deterministic --no-taa --validation \
        --width 480 --height 270 --frames <n> --ssr-readback <dir>
```

`--ssr-readback` records the final frame without adding a graph pass or changing the normal image.
It writes a small, documented directory: `meta.txt` (size, view/projection, SSR/temporal/Hi-Z
settings, frame index, ring slots, reset flag), `depth.f32`, `normal.rgba16f`, `material.rgba8`,
`velocity.rg16f`, `scene.rgba16f`, `trace.rgba16f`, `resolve_input.rgba16f`,
`history_read.rgba16f`, `history_write.rgba16f` and `reflection.rgba16f`. With `--ssr-hiz` it also
writes `hzb.rg32f`: the exact raw `(min, max)` f32 pairs of the pyramid slot the frame consumed,
level 0 first and every level packed with no padding (`ssr_hzb_level_offset()` texels per level).
With `--ssr-cone` it also writes `class.rgba8` (half resolution, one class byte per pixel). The
matching `meta.txt` keys are `hzb_present`, `hzb_levels`, `hzb_mip0_width`, `hzb_mip0_height`,
`hzb_half_mip0`, `hzb_slot`, `hzb_slot_count`, `hzb_bytes`, `hzb_build_ready`,
`hzb_trace_active`, `cone_enabled` and the `cone_*` classifier/footprint settings;
`hiz_enabled`, `hiz_start_level` and `hiz_max_cells` replay the traversal settings. The test subprocess owns the device; the directory is temporary and removed after the
comparison. The mode requires `--deferred`; `--headless --deterministic` and a fixed `--frames`
count make it reproducible.

The trace test runs with `--ssr-no-temporal --frames 1`. Every half-resolution texel is replayed
through `trace_ssr_ray()` using the recorded depth and world normal, with the per-texel GBuffer
roughness passed as the oracle's `material_roughness` (the oracle's confidence tail is the same
roughness fade the shader applies). The replay finds 416 hits, matching the GPU hit mask exactly;
the maximum confidence error is 2.04e-4 and the maximum hit-colour error is 1.13e-3 (the hit colour
is a bilinear sample of the recorded scene target). The full-resolution resolve is then replayed
with `ssr_resolve_gather()` on the recorded trace and depth: 129,596 of 129,600 texels match within
9.77e-4 colour / 2.44e-4 confidence. The four skipped texels are silhouette cases where every
bilateral tap is tens of metres away, so the GPU's `exp` flushes all weights to zero while the CPU
double-precision result normalises a single subnormal tap; they are counted and reported rather
than hidden.

The Hi-Z test runs the same 480x270 GPU scene with `--ssr-hiz --ssr-no-temporal --frames 1`. The
recorded HZB is 240x135 half-resolution mip 0 with 8 levels and is byte-identical to
`strata_hzb_build_cpu()` on the recorded depth (0 worst min/max error; 26,044 complete and 17,011
unknown `(1, 0)` cells). Replaying `trace_ssr_ray_hiz()` on those bytes finds 368 hits against 369
GPU hits: one half texel flips classification at a thickness boundary (GPU confidence 0.2827,
oracle miss). For the 32,399 texels whose classification agrees, the maximum confidence error is
1.98e-4 (none over 2e-3). The hit colour comes from a bilinear sample of the HDR scene; a sub-texel
hit-UV shift at a high-frequency edge moves 30 of the 368 agreed hits by more than 5e-3, with a
maximum of 4.63e-2. The hit *parameter* agrees (that is what the confidence tail measures), so the
colour spread is sampling sensitivity, not a different intersection. `ssr_resolve_gather()` on the
recorded Hi-Z trace matches 129,596 of 129,600 full texels within 4.88e-4 colour / 2.44e-4
confidence.

A second run adds `--ssr-readback-force-linear`. The pyramid still builds (`hzb_build_ready=1`) but
the sample reports `frame_ready=false` to `SsrPass`, so the trace takes the linear branch. Its
depth/normals/material/scene/velocity and `hzb.rg32f` are byte-identical to the Hi-Z run
(`hzb_trace_active=0`). It matches `trace_ssr_ray()` exactly: 416 hits, 0 mismatches, max confidence
2.04e-4, max hit colour 1.13e-3, and the resolve matches within 9.77e-4 / 2.44e-4. Comparing the two
GPU traces proves the production Hi-Z path is genuinely different: 403 of 32,400 half texels differ,
51 of them in the hit mask. `--ssr-readback-force-linear` is diagnostic-only and requires
`--ssr-hiz` plus `--ssr-readback`.

### 9.5 Courtyard multi-frame Hi-Z and temporal readback

`--ssr-readback-frames N` records the trailing `N` frames of the same deterministic run instead
of only the final frame. Each frame keeps the complete single-frame layout in
`frame_<index>/`; `multiframe.txt` is `version 1`, `count N`, then
`entry <ordinal> <directory> <frame_index>` in capture order. With temporal accumulation on,
`meta.txt` also carries `trace_jitter <x> <y>`: the exact `params4.xy` half-resolution offset the
trace consumed, so the CPU oracle starts at the same UV. `--ssr-readback-frames 1` is the default
and leaves the original single-frame directory byte-for-byte unchanged (the jitter key is only
written when temporal accumulation is active).

`screen_space_ssr_courtyard_hiz_multiframe_readback` drives the real sample:

```text
whale_pbr --courtyard --deferred --ssr-hiz --headless --deterministic --no-taa --validation \
        --width 480 --height 270 --frames 6 --glint-world-motion 0.25 \
        --ssr-readback <dir> --ssr-readback-frames 5
```

The motion is the sample's existing frame-indexed `--glint-world-motion` pan, so the GBuffer
velocity is a real reprojection from the previous view; no synthetic velocity is uploaded. The
test consumes the five trailing frames (indices 1-5) and checks, per frame:

1. **Slots advance with the frame.** The Strata HZB ring is `1,0,1,0,1` of two slots and
   `hzb_slot == frame_index % slot_count`; the temporal history ring is `1→2, 2→0, 0→1, 1→2,
   2→0` and each frame's read slot equals the previous frame's write slot.
2. **The dumped HZB is this frame's pyramid.** Each `hzb.rg32f` is byte-identical to
   `strata_hzb_build_cpu()` on the same frame's depth (0 worst min/max error; 25,747-26,073
   complete and 17,019-17,308 unknown cells), and replaying the same GBuffer/depth with the
   farthest captured frame's HZB changes the oracle's expected confidence at 6/1/4/6/72 half
   texels (max delta 2.83e-1). The GPU trace matches the CPU Hi-Z oracle on that dumped pyramid.
3. **Hi-Z, resolve and temporal stay consistent.** Per frame, 459/479/486/445/404 GPU hits
   against 457/476/481/445/397 oracle hits; 2/3/5/10/25 thickness-boundary classifications
   differ out of 32,400 (the moving camera plus R2 jitter moves the sampled surface by up to one
   full-resolution texel), while every agreed classification is within 1.04e-3 confidence.
   `ssr_resolve_gather()` on the temporal accumulator (`resolve_input`, not the raw trace) is
   within 9.77e-4 colour / 4.88e-4 confidence, with 0-10 silhouette texels excluded because the
   GPU `exp` flushes the only surviving tap (measured maximum weight 1.54e-38). The temporal
   oracle reproduces both resolve input and persistent history with 0 mismatches over 32,400
   texels, and each frame's GPU `history_read` equals the previous frame's CPU persistent value
   over all 32,400 texels (max 9.31e-4 colour / 1.45e-4 confidence).
4. **A real miss and recovery.** Witness half pixel (110,77) traces at confidence 0.2827, then
   misses in the next frame (resolve confidence 0) while the persistent slot forwards 0.4727,
   then recovers to 0.6001 on the following hit. The CPU oracle writes the same persistent value
   and accepts the recovery.

The single-frame `--ssr-readback` runs in §9.4 are unchanged. The manual
`--validation` run of the command above (and the single-frame run) produced zero VUIDs and a
normal 480x270 courtyard image.

The synthetic 13x9 resolve, 64x64 ring/gate and 127x97 Hi-Z scenes remain the focused byte-level
tests for their specific mappings and odd extents. The courtyard readback now covers the production
Hi-Z traversal, the per-frame gate fallback, the resolve and a real multi-frame Hi-Z temporal
sequence on the real deferred GBuffer; the remaining synthetic-only case is the odd 127x97 extent.

### 9.6 Cone-path captures and determinism

The opt-in path is measured with the same 1280x720 courtyard command as §9.2, adding
`--ssr-cone` (and optionally `--ssr-hiz`). Five fresh processes per mode:

```text
whale_pbr --courtyard --deferred --ssr {, --ssr-hiz} --headless --deterministic \
        --width 1280 --height 720 --frames 4 --no-taa --validation --dump-frame <out.png>
whale_pbr ... --ssr-cone {, --ssr-hiz} ... --dump-frame <out.png>
```

| Mode | Passes | Image | SHA-256 | Fresh-process result |
|---|---:|---|---|---|
| `--ssr` (default linear) | 24 | 1,033,277 B | `733c4734…93808` | 9/10 identical, one pre-existing temporal-history variant |
| `--ssr-cone` (temporal on) | 24 | 1,033,113 B | `066068b4…9bcfb` | 9/10 identical; one `50e0326e…dc888` history variant |
| `--ssr-hiz` (default Hi-Z) | 25 | 1,031,849 B | `a4c3d20c…fbdf5` | 5/5 identical |
| `--ssr-cone --ssr-hiz` (temporal on) | 25 | 1,033,277 B | `b2726d5e…41666` | 10/10 identical |
| `--ssr-cone --ssr-no-temporal` | 23 | 1,032,474 B | `e9e9a74b…0a9a` | 5/5 identical |
| `--ssr-cone --ssr-hiz --ssr-no-temporal` | 24 | 1,033,146 B | `7a0fc6ac…0f348` | 5/5 identical |

All captured runs report zero VUIDs, zero validation errors and no leak/not-destroyed message. The
new trace is therefore 5/5 deterministic in both linear and Hi-Z modes when the existing temporal
history read is off; the Hi-Z cone mode was also 10/10 with accumulation on. The temporal-on linear
cone outlier is the same cross-frame history variance already documented in §9.1/§9.2, not a
cone-trace ordering change. The cone path adds no pass, so the pass counts match the existing
no-cone modes (23/24 for no-temporal, 24/25 with temporal).

A/B pair metrics (`whale_image_pair_check`, channel tolerance 0): default linear vs cone linear
differs in 5,297/921,600 pixels (0.57%), maximum channel delta 4/255, SSIM 1.000000; default Hi-Z
vs cone Hi-Z differs in 9,484/921,600 pixels (1.03%), maximum delta 11/255, SSIM 1.000000. At a
2/255 channel tolerance the differences are 189 and 648 pixels (0.02% and 0.07%). The documented
cone gate is therefore SSIM >= 0.9999 with a non-zero difference (>= 0.1% at tolerance 0), not
bit-identity with the default: the footprint intentionally changes rough/low-confidence
reflections while leaving the default image alone.

Golden tests (`WHALE_GOLDEN_TESTS=ON`, off by default because baselines are device-specific):

| Test | What |
|---|---|
| `whale_golden_deferred` | R1 deferred baseline (`pbr_deferred.png`) |
| `whale_golden_ssao` | forward + `--ssao` (`pbr_ssao.png`) |
| `whale_golden_ssr` | forward + `--ssr` (`pbr_ssr.png`) |
| `whale_golden_deferred_ssao_ssr` | deferred + both (`pbr_deferred_ssao_ssr.png`) |
| `whale_golden_ssao_pair`, `..._ssr_pair`, `..._deferred_pair` | `whale_image_pair_check` proves each on-image differs from its baseline by >= 0.2% / 0.1% pixels |

Measured on the reference Intel UHD, 1280x720 headless, 30 frames, TAA/auto-exposure off
(the golden configuration). **Not measured in This feature** (no build slot); the integrator should
run the matrix and fill this table from the bench JSON/CSV pass summaries:

| Run | GPU graph p50 | GPU graph p95 | Validation |
|---|---:|---:|---|
| forward (baseline) | pending | pending | pending |
| forward + SSAO | pending | pending | pending |
| forward + SSR | pending | pending | pending |
| deferred + SSAO + SSR | pending | pending | pending |

## 10. Gaps

- AO is applied to the whole lit image in the forward composite (and after lighting on deferred)
  until the deferred lighting merge in section 8. Direct light is therefore darkened slightly by
  AO; `ao_strength` defaults to 0.70 to keep that artifact small.
- The forward path has no per-pixel roughness/metallic; SSR/composite use a uniform roughness
  (0.22) and the no-normal Fresnel fallback. The deferred path uses the real GBuffer material and
  normals.
- The default Hi-Z path is a depth-pyramid traversal, not a cone trace. `--ssr-cone` now adds an
  opt-in 8x8 tile classifier (sky/planar/complex) and a fixed 16-tap cone footprint; it is not the
  default, it reuses the same single-ray march for planar/sky tiles and only widens acceptance at
  candidates. The 8x8 classifier is computed redundantly per half pixel instead of a separate
  tile-list dispatch, so it is not the reference renderer's indirect-dispatch optimisation. Taps are
  not individually binary-refined, the footprint radius is a simple distance/roughness heuristic
  rather than a BRDF-derived lobe, and there is still no stochastic ray reuse beyond the temporal
  accumulator's R2 jitter and no spatial denoiser. A tap can therefore accept a nearby surface the
  exact ray misses; eight of 32,400 courtyard half texels flip on a thickness boundary against the
  CPU oracle. The traversal is still bounded by `kSsrHzbMaxCells = 128 (v2; default budget 64)`; a long ray that exhausts
  the budget is a miss, not a fall back to the linear march. An incomplete cell (any sky pixel in
  it) is refined to mip 0 rather than skipped, so silhouettes and sky-heavy rays cost more cells
  than solid interiors. `--ssr-cone` adds a half-resolution RGBA8 classification target (2.07 MB
  at 1080p, 0.92 MB at 720p), which is only allocated on that path. The shared pyramid build costs
  2.3 MB per frame slot at 720p (5.5 MB at 1080p) and is created by `--ssr-hiz` even when Strata is
  off; it is not free and is not yet amortised by a persistent/previous-frame pyramid.
- The resolve gather, temporal ring mapping and Hi-Z per-frame gate are covered by CPU mirrors and
  unit tests plus the multi-frame GPU readbacks that drive the real `SsrPass`. The ring test
  reads the persistent slots and the resolve input across six frames; the Hi-Z gate test reads the
  full-resolution resolve output for a valid pyramid frame, a `frame_ready=false` frame and a
  null-resolver frame (forced-linear frames are byte-identical to a no-HZB pass); the resolve
  parity test drives the real gather over 13x9/7x5 and compares every texel with
  `ssr_resolve_gather()`; the odd-extent tests add 127x97/64x49 Hi-Z and moving-camera temporal
  readbacks; and the courtyard production readbacks (§9.4/§9.5) replay the linear trace, the
  production Hi-Z trace (on the dumped pyramid), the temporal accumulator and the resolve on a real
  480x270 deferred GBuffer, including the `frame_ready=false` linear fallback and five consecutive
  Hi-Z temporal frames with a real moving camera and a miss/recovery witness. The opt-in cone path
  adds a CPU/GPU classifier+trace parity test at 64x64/32x32 and a courtyard cone readback that
  replays `ssr_classify_tile()` + `trace_ssr_ray_cone()` and a four-frame temporal run (§4.5/§9.6).
  Remaining: the odd 127x97 Hi-Z extent is still measured only on the synthetic plane, the 1280x720
  default linear capture reproduced one historical temporal-history variant in ten fresh processes
  (the cone modes were 5/5 identical), and the shader-level parity tests are the byte-level gate.
- The full-resolution resolve and composite targets are separate images (no graph aliasing yet),
  so R3 adds ~41.5 MB at 1080p. Section 7 records the two reductions (deferred merge, half-res
  specular lookup) that bring it under the design's 27 MB post line.
- The SSR trace samples the full-resolution lit color with a linear sampler; it does not build a
  mip chain for rough reflections. The roughness fade and cutoff keep the result plausible.
- SSAO and SSR are not wired into `engine/game` or the editor viewport yet; both consume the same
  module through `ScreenSpaceView`.
- Motion-vector reprojection and the 3x3 clamp live in `ssr.temporal` (§4.3); TAA still runs
  after the composite on the full-resolution result.
- The forward sky raster pass still uses a positive viewport while geometry uses a negative one
  (the pre-existing orientation caveat in `docs/deferred.md`). Reflections that hit the sky sample
  the stored rows directly and can appear vertically mirrored. Fixing it changes the forward
  golden and the deferred compute sky together; it was left out of This feature to keep R3's
  references focused on SSAO/SSR.

## 11. Sources read

| File | Concrete fact used |
|---|---|
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/ssao.glsl` | `local_size_x/y = 8` (line 70); a 32-entry disk pattern (26-36); `num_taps = {3,5,12}` with each tap taking two symmetric depth samples (39-40); obscurance is `max(0, N·D - threshold) * falloff` (177-184); the haloing-reduction weight is `0.6 * clamp(-hit_delta.z * -1/radius + 2, 0, 1) + 0.4` (197-201); depth edges are slope-sensitive (156-162). |
| `resources/godot/servers/rendering/renderer_rd/shaders/effects/screen_space_reflection.glsl` | `num_steps` is a push constant (line 26); roughness `>= 0.7` returns before marching (125-129); the Hi-Z loop lowers a level on a hit and raises it on a miss (184-220); confidence uses a depth-tolerance smoothstep (252-257); a 5% screen-margin blend fades reflections at the border (259-268). |
| `resources/UnrealEngine/Engine/Shaders/Private/HZBTracing.ush` | Stackless HZB traversal: the loop is bounded by `NumIterations < MaxIterations` (114-115), `bAboveSurface = RayScreenUV.z > TileZ` (157), the mip advances by `bSkippedTile ? 1 : -1` (175), and the final hit compares ray/scene depth against `RelativeDepthThickness` (198). Behavior reference only; no code or layouts copied. |
| `resources/WickedEngine/WickedEngine/shaders/ssr_raytraceCS.hlsl` | Hi-Z technique only: `HiZTraceMostDetailedLevel = 0` and `HiZTraceIterationsMax = 64` (27-28), `HierarchicalRaymarch` (84-127) advances `currentMip += skippedTile ? 1 : -1` (120). Our cell budget and the level-advance/descent rule follow that bound. |
| `engine/renderer/strata/StrataHzb.h`, `strata/StrataHzb.cpp`, `shaders/glsl/strata_hzb_build.comp` | The pyramid defaults to a half-resolution mip 0 (shader comment lines 3-12, `pc.b.w` flag bit 1), stores interleaved `(min, max)` raw depth in one flat storage buffer, and stores `(1, 0)` for a cell containing any empty child (line 58). SSR reuses the buffer and treats `(1, 0)` as unknown, never as empty. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ScreenSpaceReflectionTiles.cpp` | SSR is classified in 8x8 tiles: `GetGroupSize()` returns `SSR_TILE_SIZE_XY` (118-121), `TiledViewRes = DivideAndRoundUp(ViewRes, SSR_TILE_SIZE_XY)` (148), and the comment names "8x8 tiles used by SSR pixels" (138). The opt-in classifier follows that tile extent but computes the class inline instead of building indirect tile lists. |
| `resources/UnrealEngine/Engine/Shaders/Private/ScreenSpaceReflectionTileCommons.ush` | `SSR_TILE_SIZE_XY` defaults to 8 (8-10); `IsSSRTileUsed` maps a pixel to `PixelPos / SSR_TILE_SIZE_XY` and indexes the 32-bit mask (16-23). Used to justify the 8x8 size and the tile-index clamp. |
| `docs/design/renderer2-spec.md` | Post order: SSAO before lighting, SSR after lighting, half-res targets, `R8_UNORM` SSAO, 12-step Hi-Z SSR with roughness < 0.7 and probe fallback (101-115); budgets 0.95/2.30 ms SSAO and 0.90/2.20 ms SSR at 720p/1080p (191-211); SSAO 9/20 MB and SSR 33/75 MB bandwidth (182). |
| `docs/deferred.md` (R1) | GBuffer B is `RGBA16F` world-space normal + facing sign; GBuffer C is `RGBA8_UNORM` roughness/metallic/AO/flags; depth is `D32_SFLOAT`; deferred lighting is the first post-GBuffer consumer (sections 2-3). This is the texture contract the SSAO/SSR inputs use. |
| `engine/renderer/include/whale/renderer/DeferredLighting.h` | The lighting pass owns set 0 camera/lights/view, set 1 GBuffer, set 2 IBL, set 3 shadow and set 4 the storage output (lines 39-44, 68-74), which is where the AO set 5 from section 8 attaches. |
| `engine/renderer/src/FrameGraph.cpp` | Compute reads transition to `ShaderRead` (627-633) and storage writes to `General` (754); raster reads transition before the draw. Used for the SSAO/SSR barriers. |

`resources/` exists in the main checkout (`C:\Users\Niaow\whale`), was read read-only, and was
not modified.

For the multi-frame readback follow-up (§9.5) no `resources/` file was read. The work was derived
from the in-tree contract and checked against `docs/design/clean-room-policy.md`:
`engine/renderer/include/whale/renderer/ScreenSpace.h`, `engine/renderer/src/ScreenSpace.cpp`,
`shaders/glsl/ssr_trace.comp`, `shaders/glsl/ssr_temporal.comp`,
`shaders/glsl/ssr_resolve.frag`, `samples/pbr/main.cpp`,
`tests/unit/renderer/test_screen_space.cpp`, `engine/renderer/strata/StrataHzbPass.cpp` and
`engine/rhi/src/VulkanDevice.cpp` (frame counter and immediate-submit lifetime).

For the cone follow-up the reference files read read-only were
`resources/UnrealEngine/Engine/Shaders/Private/ScreenSpaceReflectionTileCommons.ush`,
`resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/ScreenSpaceReflectionTiles.cpp`
and `resources/WickedEngine/WickedEngine/shaders/ssr_raytraceCS.hlsl` (the 64-iteration bound at
lines 27-28 and the linear depth-tolerance confidence at 222). No reference code, layout,
identifier, shader text or comment was copied.

Two-room split: **not used** for this follow-up. The resolve gather, temporal slot handoff, Hi-Z
per-frame gate and odd-extent bounds were implemented from the in-tree shader/CPU contract and the
review findings; the reference files in the table above were read read-only for behaviour
cross-checks only. No reference code, layout, identifier, shader text or comment was copied.
