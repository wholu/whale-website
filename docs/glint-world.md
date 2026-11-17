---
title: "Glint world: camera-relative probe selection"
---
# Glint world: camera-relative probe selection

Status: implemented, opt-in behind `--glint-world`. Owner: renderer lane. Last updated: 2026-11-04.
Scope: turn the fixed courtyard probe volume of `docs/glint.md` into a world-scale field:
deterministic camera-relative selection, a resident tile set with a hard update budget, a coarse
far-field fallback, and a bounded temporal rule. The renderer core stays one path; every world
term is gated by `GlintGpuVolume::world.x`, so `--glint` without `--glint-world` keeps the R12
output byte-identical.

## 1. Flags

```
--glint-world                   enable the camera-following probe clipmap
--glint-world-radius F          half extent in x/z, metres (default 16, clamp 1..4096)
--glint-world-budget N          probes updated per frame (default 256, clamp 1..2048)
--glint-world-far F             coarse far-field weight outside the volume (default 0.5, 0..1)
--glint-world-motion F          headless-only camera pan in metres per frame (capture aid)
```

`--glint-world` implies `--glint` (and therefore requires `--deferred`, like the rest of Glint).
`--glint-world-budget` writes `GlintVolume::update_budget`, the same hard dispatch cap used by
the fixed path. The y origin, y extent and `--glint-bounds` y range are unchanged: the world
selection moves in x/z only so the ground alignment is preserved.

## 2. Selection rule

Inputs: authored volume `B` (origin `B.o`, extent `B.e`, dims `N`), radius `R`, core fraction
`C = 0.6`, snap fraction `F = 0.5`, camera `p`.

```
s        = (2R / N.x, B.e.y / N.y, 2R / N.z)      // world spacing, x/z follow the radius
k.x      = max(1, round(R * F / s.x))             // snap step in whole cells
k.z      = max(1, round(R * F / s.z))
step     = k * s
core     = R * C
a        = round((p - B.centre) / step)           // only recomputed outside the core
centre   = B.centre + a * step
origin   = (centre.x - R, B.o.y, centre.z - R)
rotation = (a * k) mod N                          // component-wise, y is 0
```

The anchor `a` is an integer, so two cameras that cross the same core boundary produce the same
anchor regardless of frame timing or floating-point jitter. While `|p - centre| <= core` on an
axis, the previous anchor is kept. This is a hysteresis band, not a continuous follow: a camera
hovering at a boundary cannot oscillate between two origins. `GlintWorldSelection::generation`
increments on a snap and is uploaded for diagnostics; it does not affect shading.

Probe positions are `origin + (local + 0.5) * s`, exactly as in the fixed path. A probe cell keeps
its world position while it is resident; the camera moves the *window*, not the lattice.

### Resident atlas set

The dense atlas is indexed by a resident slot, not by the local coordinate:

```
slot(local) = (local + rotation) mod N
```

With `rotation == 0` the slot equals the R12 probe index, which is why the fixed path is
unchanged. Moving the volume by one cell rotates this mapping instead of moving atlas texels:
every retained cell keeps the same slot and therefore its history. The one cell that enters on
the leading face and the one that leaves on the trailing face share a slot. This is a ring buffer
in world space, and it is the entire residency rule: no free list, no atlas copy and no
reallocation.

The reused slot's old history belongs to the evicted cell. World mode stores a 24-bit tag of the
absolute cell in `GlintProbeState::normal[3]` (the same field the fixed path uses for its
diagnostic backface ratio, which nothing reads). The update and bounds passes compare the tag and
treat a mismatch as untraced: the tile takes the new sample with `alpha = 1` and does not blend
the evicted cell's irradiance. The deferred sampler performs the same comparison per probe and
skips a mismatched probe, so the entering tile falls back toward IBL for that frame instead of
lighting the surface with the evicted cell's irradiance. The tag is a hint; a 24-bit collision can
only delay one tile's reset, and the tile is at the volume boundary.

### Popping rule

Only the boundary band can change on a snap. Coverage uses the existing
`glint_edge_fade`/`kGlintEdgeFade = 0.04` smoothstep in normalised volume units (about 1.7 m at
`R = 16`), and both the entering and the leaving cells sit at that boundary. Interior probes keep
their history and their world position, so camera motion produces no interior popping. The
documented exception is the boundary band itself, where coverage already ramps to zero and the
IBL/far-field fallback takes over.

## 3. Hard per-frame budget

`GlintPass::update_frame` builds a schedule of at most `min(update_budget, probe_count, 2048)`
entries and writes it to a per-frame `u32` storage buffer. The trace, bounds, update and border
dispatches use exactly that many workgroups. There is no over-dispatch and no deferred work.

The schedule has two modes, selected by whether the caller supplies the per-probe
last-scheduled-frame shadow:

| Mode | Rule |
|---|---|
| Legacy (no shadow span) | `budget / 2` nearest probes by squared distance to the camera, ties by local index; a contiguous round-robin block of the rest starting at `(frame * block) % probe_count`, skipping selected probes. With `budget == 1` the single slot alternates: even frames take the nearest probe, odd frames advance the round-robin cursor, because a zero-size block would otherwise starve every probe but the nearest. |
| **Staleness-priority (shadow span supplied)** | Never-traced probes take bucket 0 in index order. Every other probe lands in bucket `1..15` by `floor(log2(staleness / (1 + proximity_class)))` — staleness is frames since the probe was last scheduled, and the four proximity classes (0 within four spacing steps of the camera, 3 beyond twelve) normalize it so near probes age into importance faster. Each bucket is walked starting at `(frame_index + bucket * 37) % probe_count`, so membership inside a bucket rotates per frame and nothing freezes. Every probe falls in exactly one bucket, so the budget always fills. |
| Excess | When the budget exceeds the grid, the schedule is clamped to `probe_count`. |
| Eviction | State is never destroyed by a budget change. A smaller budget only removes probes from this frame's schedule; the atlas tile stays resident and keeps its history. |
| Snap reset | The shadow is host-side bookkeeping indexed by *local* probe. When a world snap advances the selection generation, the whole grid remaps onto new world cells, so the shadow resets to never-traced and bucket 0 takes the next frame. |

The round-robin half of the legacy mode is what prevents starvation when the camera is still; both
legacy halves are pure functions of `(volume, selection, camera, budget, frame)`, mirrored by
`glint_world_schedule`. The staleness-priority mode is what the reference implementation builds as
a GPU histogram: probes age into higher-priority buckets, never-traced probes force their way in
first, and the fixed trace budget lands on the most-stale-and-relevant set instead of a uniform
sweep. The shadow is pure host-side bookkeeping (stamped from the schedule each frame); the GPU
probe state still owns its own hysteresis history and nothing reads back.

| Cost | Fixed path | World path |
|---|---|---|
| Probes dispatched per frame | `min(update_budget, probe_count)` | `min(update_budget, probe_count, 2048)` |
| Ray records | `budget * rays` (stride stays `rays`) | same |
| Atlas allocation | unchanged by radius | unchanged by radius |
| Schedule buffer | one `u32` per probe per frame slot | same |

The radius changes `spacing` and therefore probe world positions, but not the dims or the atlas
size. `--glint-world-radius` never reallocates the atlases.

## 4. Far-field fallback

A ray that leaves the local volume, or that hits nothing inside it, uses one documented fallback
shared by the GPU and the CPU reference:

```
exit_distance = distance at which the ray leaves [origin, origin + s * N]
trace_distance = min(--glint max distance, exit_distance)        // world mode only
miss radiance  = sky + sun_color * max(dot(dir, L), 0) / pi
                       * kGlintFarSunVisibility * far_weight
```

`sky` is the baked IBL cube sample (or `GlintSun::ambient` in the uniform-sky reference path), so
the sky is counted once. The coarse term is `kGlintFarSunVisibility = 0.25`: a documented
world-scale average of how much sun reaches an unoccluded far point. Shader
`glint_far_field_irradiance`/`glint_far_field_radiance` and CPU
`glint_far_field_irradiance`/`glint_far_field_radiance` share the constants and operation order.

The two forms are not equal, and the code does not pretend they are:

- `irradiance(dir)` is the E/pi term a Lambertian surface facing `dir` receives, used by the
  deferred fallback.
- `radiance(dir) = 1.5 * irradiance(dir)` is what a probe trace stores. The factor 1.5 is chosen
  so that the probe update's cosine-weighted average of the lobe equals the pixel irradiance for
  a probe facing the sun. It is a coarse cosine lobe, not a sun-disc convolution, so the angular
  shape still differs away from the main lobe; the far field is an ambient term, not a physically
  exact sun.

Pixels use the same term. The near probe coverage already replaces the sky IBL where probes are
valid; outside it the deferred pass adds

```
far_diffuse = albedo * kD * far_irradiance(N) * ao * far_weight * (1 - probe_coverage)
ambient     = near_ambient + far_diffuse
```

so a pixel with full probe coverage is untouched and a pixel outside the volume gets the sky IBL
plus the coarse sun lobe. `--glint-world-far 0` disables the addition exactly. The CPU mirror is
`glint_blend_world_ambient`.

## 5. Temporal rule

World mode keeps the R12 age/hysteresis base but bounds the retained history weight:

```
ceiling = clamp(max_history, 0, 0.99)            // --glint-world uses 0.95
alpha   = max(1 / (1 + min(age, 8)), 1 - min(base_hysteresis, ceiling))
change  = |current - previous| / (|previous| + |current| + 1e-4)
alpha   = max(alpha, kGlintWorldRejectAlpha)      // 0.75 when change > 0.5
alpha   = clamp(alpha, 1 - ceiling, 1)
resident change -> alpha = 1
```

- **Camera motion.** Probe cells are world-anchored, so moving the camera does not invalidate
  history. Only probes in the entering boundary band have a resident change and reset.
- **Disocclusion.** A probe whose lit estimate changes by more than 50% relative to its history
  takes at least 75% of the new sample in one update. This is the rejection path; it is bounded
  (never more than one update of full replacement) and deterministic.
- **Ceiling.** `history_weight = 1 - alpha <= max_history <= 0.95`, so a probe always accepts at
  least 5% of new data. `glint_world_alpha` (GLSL) and `glint_world_temporal_alpha` (C++) are the
  same function.

The fixed path keeps its R12 formula exactly; the alpha helper is only called when
`world.x > 0.5`.

## 6. Data layout

`GlintGpuVolume` grows from 208 to 256 bytes (std140, 16-byte aligned):

| Offset | Field | Meaning |
|---:|---|---|
| 192 | `quality` | P1 bits, frame, debug mode |
| 208 | `world` | x enabled, y far-field weight, z max retained history, w far sun visibility |
| 224 | `residency` | xyz atlas tile rotation, w snap generation |
| 240 | `anchors` | x/z integer anchor biased by 2^20, y reserved |

Every shader that declares the block (probe trace/update/border/bounds, deferred lighting and the
L2 surface helper) uses the same 256-byte contract. The probe-state, ray and bounds record sizes
are unchanged. `GlintProbeState::normal[3]` changes meaning only when world mode is enabled.

## 7. Evidence

CPU tests (`--filter glint`):

| Test | Proves |
|---|---|
| `glint_world_selection_snaps_in_probe_steps` | core hysteresis, whole-cell snap, rotation = anchor modulo dims, deterministic repeat |
| `glint_world_budget_is_hard_and_evicts_far_probes` | hard cap, unique schedule, nearest priority, farthest probe excluded from the priority half, full round-robin coverage, clamp above the grid |
| `glint_far_field_fallback_is_shared_and_bounded` | cosine falloff, exact weight scaling, zero-weight no-op, exit distance, blend is bit-identical when off or fully covered |
| `glint_world_temporal_clamp_is_bounded_and_rejects_disocclusion` | history ceiling, resident reset, rejection alpha, age monotonicity |
| `glint_gpu_world_far_field_matches_cpu` | GPU trace/update/atlas against the CPU reference with a nonzero rotation, box hits, shadow rays and far-field misses |

Measured: `whale_tests --filter glint` runs 72 tests with 0 failures; the world GPU/CPU parity
worst irradiance delta is **0.000243** (tolerance 2e-3) on a 2x2x2 volume with a nonzero tile
rotation. `--filter fog` runs 2 tests with 0 failures.

## 8. Captures and validation

Captures are 1280x720 with the section 16 settings of `docs/glint.md`:

```powershell
.\build\windows-x64\bin\whale_pbr.exe --deferred --courtyard --glint --glint-world `
    --headless --frames 60 --width 1280 --height 720 --no-taa --no-auto-exposure --no-bloom `
    --validation --dump-frame docs\screenshots\glint-world.png
.\build\windows-x64\bin\whale_pbr.exe --deferred --courtyard --glint --glint-world `
    --glint-world-motion 0.2 --headless --frames 60 --width 1280 --height 720 --no-taa `
    --no-auto-exposure --no-bloom --validation --dump-frame docs\screenshots\glint-world-motion.png
```

The checked-in images are `docs/screenshots/glint-world.png` and
`docs/screenshots/glint-world-motion.png`. The motion capture translates the camera 11.8 m in
x while turning it toward the courtyard focus, which crosses one 8 m snap and exercises the
resident rotation and the temporal rule. Both captures report no VUID; the validation-enabled
run printed no error or warning.

Feature-off evidence: the pre-change main binary and this build were run on
`--deferred --courtyard` and `--deferred --courtyard --glint` at 320x180 x 6 frames with the
same fixed-exposure flags. Both PNG pairs are byte-identical (SHA-256 equal), i.e. absent
`--glint-world` the deferred path and the fixed probe path are unchanged.

| Check | Result |
|---|---|
| `whale_tests --filter glint` | 72 executed, 0 failures |
| `whale_tests --filter fog` | 2 executed, 0 failures |
| World GPU/CPU parity | worst delta 0.000243 |
| Validation, both captures | zero VUIDs |
| Off path (`--glint` absent) | byte-identical to main |
| Fixed path (`--glint` only) | byte-identical to main |

## 9. Resources read

Two-room split was used: the reference contracts below were read read-only from
`C:\Users\Niaow\whale\resources`; no code, shader text, comment or bit layout was copied. The
implementation is our own C++/GLSL from the behavior notes and the public algorithms listed at
the end of `docs/glint.md` section 14.

| Resource and lines | Contract used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenRadianceCache.cpp` 163-169, 213-222 | A clipmap uploads its corner, cell size and t-min per level; marking receives the same per-clipmap corner/cell data. This informed the per-selection origin/spacing/rotation upload and the rule that selection data must be identical for trace and interpolation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenRadianceCache.cpp` 357-442 | The update is split into free-list clear, probe-use update and per-probe update passes. Confirms the need for a bounded, explicit probe update set rather than updating everything every frame. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenRadianceCacheUpdate.ush` 14-20, 56-90 | `NumProbesToTraceBudget` is converted to a trace-cost budget and probes carry a priority bucket. This is the behavior contract behind our hard `budget` and the priority half of the schedule. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenRadianceCacheInterpolation.ush` 108-143 | Probe coordinates are `(position - clipmap corner) / cell size`; interpolation adds a per-probe world offset and validates the clipmap coverage. Our `coordinate`/relocation offset and rotation mapping follow the same contract. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenScreenProbeGather.cpp` 47-57 | Screen probes allocate an adaptive fraction of the probe budget. Confirms a fixed per-frame budget with a distance/importance priority rather than a uniform sweep. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenScreenProbeGatherTemporal.ush` 17-44 | History samples are reconstructed in a sub-pixel grid and combined with normalized bilinear weights. Supports the rule that history is reused only while the sample identity is valid. |
| `resources/godot/servers/rendering/renderer_rd/shaders/environment/gi.glsl` 194-282, 331-368 | Cascades accumulate diffuse irradiance and blend at cascade edges; the result replaces the ambient. We keep one density level but preserve the replacement contract and the edge fade behavior. |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/ReflectionProbe/ReflectionProbe.cpp` 121-130 | Probe influence has inner/outer extents and a separate blend-weight pass. Confirms a soft boundary contract instead of a hard on/off switch. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenRadianceCacheUpdate.usf` 267-287 | `"uint FramesBetweenTracedAndUsed = LastUsedFrameIndex > LastTracedFrameIndex ? LastUsedFrameIndex - LastTracedFrameIndex : 1;` `float UpdateImportance = FramesBetweenTracedAndUsed / (ClipmapIndex + 1.0f);` `BucketIndex = PRIORITY_HISTOGRAM_SIZE - 1 - clamp(log2(UpdateImportance), 0, PRIORITY_HISTOGRAM_SIZE - 2);` — a probe's update priority is a log2 histogram of frames-since-traced normalized by its level. This is the contract the staleness-priority schedule mode implements: our staleness divided by a camera-proximity class, buckets walked ascending. |
| `resources/UnrealEngine/Engine/Shaders/Private/Lumen/LumenRadianceCacheUpdate.usf` 316-331 | `"if (LastTracedFrameIndex == PROBE_FRAME_INDEX_NEVER_TRACED) { BucketIndex = 0; }"` with the histogram accumulated by `InterlockedAdd(RWPriorityHistogram[PriorityBucketIndex], ProbeTraceCost)` — never-traced probes force bucket 0 ahead of everything, and each bucket accumulates trace cost. Our bucket 0 is the same never-traced-first rule; our per-probe cost is uniform, so the budget walks buckets directly. |
| `docs/design/clean-room-policy.md` | Two-room split, no copied identifiers/comments, provenance table. |
| `docs/design/naming.md` | Feature name and flag rules (`Glint`, `--glint*`; the reference engine names are citations only). |

Engine files read and extended: `engine/renderer/include/whale/renderer/Glint.h`,
`engine/renderer/src/Glint.cpp`, `shaders/glsl/include/glint.glsl`,
`shaders/glsl/glint_probe_{trace,update,border,bounds}.comp`, `shaders/glsl/deferred_light.comp`,
`shaders/glsl/include/glint_surface.glsl`, `samples/pbr/main.cpp`,
`tests/unit/renderer/test_glint.cpp`, `docs/glint.md`. The staleness-priority schedule mode
extends `engine/renderer/include/whale/renderer/Glint.h` (`kGlintProbeNeverTraced`,
`glint_world_schedule` shadow span), `engine/renderer/src/GlintCpuReference.cpp` (bucket walk),
`engine/renderer/src/GlintPassImpl.cpp` (last-scheduled shadow, snap reset) and
`tests/unit/renderer/test_glint_world.cpp` (bucket/fairness/legacy gates).

## 10. Risks and limits

- One density level. A multi-level clipmap would reduce far-field probe cost further; the
  selection contract here is deliberately one window plus a coarse term.
- The resident rotation keeps history only while the volume moves in whole cells. A radius change
  changes `spacing`, so the first update after a radius change is a full reset of the tag mapping
  (the atlas is reused; the tags invalidate the affected tiles).
- Far-field is a sun lobe plus the sky IBL, not a traced distant radiance field. It is a
  documented coarse approximation, not a reference solution.
- The 24-bit resident tag can collide. The consequence is bounded to one delayed reset in the
  boundary band.
- The L2 surface cache consumes the same rotated slots through `glint_probe_slot`; it has no
  separate far-field term, so `--glint-world` with `--glint-surfaces` uses the L1 far field only
  as the L1 fallback.
