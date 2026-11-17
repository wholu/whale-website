---
title: "Glint Probes: Reference Behavior Notes and Clean-Room Plan"
---
# Glint Probes: Reference Behavior Notes and Clean-Room Plan

Status: research note / Room A behavior spec. No implementation in This feature.
Base: `8295cbe`. Worktree: `...\worktree\8d10cd\glint-probes-notes`.
Owner: renderer research. Scope: the licensed reference engine's screen-probe and world-radiance
probe path, then a clean-room DDGI/probe plan for Glint on our RHI v2.

> Clean-room note. This document is the Room A output required by
> `docs/design/clean-room-policy.md`. It records behavior, inputs/outputs, invariants, budgets,
> and `path:line` citations. No code, shader text, headers, serialized layout, or comments were
> copied. Room B (the implementer) must see only this document plus public references and must
> not open the cited engine files. The plan below is capability parity, not API/asset parity.

Citation legend:

- `G:` = `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/`
- `S:` = `resources/UnrealEngine/Engine/Shaders/Private/Lumen/`
- `R:` = `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/`

Every citation is `prefix + file:line`.

---

## 1. Sources read, and what was skipped

### 1.1 Read in full

| File | Concrete facts extracted |
|---|---|
| `G:Lumen.cpp`, `G:Lumen.h` | Final-gather method selection, lighting-data format, trace-distance limits, 16 distance buckets, enable/disable rules. |
| `G:LumenIndirect.h` | Async step state machine: ScreenProbeGather, Reflections, Composite. |
| `G:LumenDiffuseIndirect.cpp` | Trace setup constants (step factor, sample radius, surface bias, card grid), feature gates, tracing-mode selection. |
| `G:LumenScreenProbeGather.h` | Parameter structs, probe resolutions, indirect-arg enum, irradiance format enum, 6x6 irradiance layout. |
| `G:LumenScreenProbeGather.cpp` | Every screen-probe cvar/default, probe placement/downsample math, atlas sizing, all pass wiring, history validity, temporal parameters, radiance-cache inputs. |
| `G:LumenScreenProbeFiltering.cpp` | Filter pass count/kernel, disocclusion filter, ray-intensity clamp, mip count, all filter pass wiring. |
| `G:LumenScreenProbeTracing.cpp` | Screen-trace defaults (HZB iterations, thickness, history depth, occupation), compaction, trace pass order, HWRT vs card/SDF vs global-SDF selection. |
| `G:LumenScreenProbeImportanceSampling.cpp` | BRDF PDF resolution, lighting PDF, ray refinement, history, min-PDF cutoff, supported resolutions. |
| `G:LumenRadianceCache.h`, `G:LumenRadianceCacheInterpolation.h`, `G:LumenRadianceCacheInternal.h` | Max clipmaps 6, min probe res 8, max mips 3, max adaptive 2, all update/interpolation parameters. |
| `G:LumenRadianceCache.cpp` | Defaults, clipmap geometry/snap, persistent cache, allocation/reuse, priority histogram, budgets, temp atlas, trace-tile sizing, filter/irradiance/occlusion/fixup pass order, state extraction. |
| `G:LumenIrradianceFieldGather.cpp` | Lower-quality alternative: 6 clipmaps, 64^3 grid, 16x16 probe, 6x6 irradiance, 16x16 occlusion, 100-probe budget, 2x downsample, adaptive placement. |
| `S:LumenScreenProbeCommon.ush` | Octahedral layout, jitter sequence, atlas indexing, packed speed/ray encodings, 6+2 irradiance layout. |
| `S:LumenScreenProbeGather.usf` | Downsample, interpolation weights, adaptive mark/spawn, indirect args, radiance-cache marking, tile classification, diffuse integration, rough specular, output. |
| `S:LumenScreenProbeGatherScreenData.usf` | Per-probe BRDF PDF from 64 pixels, disocclusion count, SH or octahedral PDF. |
| `S:LumenScreenProbeGatherTemporal.usf`, `.ush` | Reprojection, 3x3 clamp, fast-update mode, pack/unpack of frames+fast amount, 8-bit history. |
| `S:LumenScreenProbeFiltering.usf` | Trace composite/scatter, probe temporal filter, spatial gather, SH/oct conversion, border fixup, mip generation. |
| `S:LumenScreenProbeTracing.usf`, `S:LumenScreenProbeTracingCommon.ush` | Screen trace, compaction, card/heightfield/hair trace, global-SDF trace, sky/radiance-cache apply, ray packing. |
| `S:LumenScreenProbeImportanceSampling.usf` | BRDF/lighting PDF product, sort, subdivide high-PDF rays, merge low-PDF rays. |
| `S:LumenScreenProbeTileClassication.ush` | Tile bitmasks (simple diffuse, importance BRDF, all, reflections) and diffuse-integration selection. |
| `S:LumenRadianceCache.usf`, `S:LumenRadianceCacheCommon.ush`, `S:LumenRadianceCacheInterpolation.ush`, `S:LumenRadianceCacheMarkCommon.ush`, `S:LumenRadianceCacheTracingCommon.ush`, `S:LumenRadianceCacheUpdate.usf`, `S:LumenRadianceCacheUpdate.ush` | World-probe clipmaps, marking, allocation/priority, trace tiles, tracing, temporal filter, irradiance/occlusion, border/mips, trilinear/parallax interpolation. |
| `S:LumenIrradianceFieldGather.usf`, `S:LumenIrradianceFieldInterpolation.ush` | Marking with normal/view bias, 8-probe interpolation with Chebyshev occlusion, adaptive feedback. |

### 1.2 Pass-order excerpts only

| File | Reason |
|---|---|
| `R:IndirectLightRendering.cpp:890-1190` | Async scheduling, `RenderLumenFinalGather`, reflections ordering, composite hand-off. |
| `R:DeferredShadingRenderer.cpp:2904` | Lumen scene lighting runs before indirect lighting. |
| `G:LumenScreenProbeHardwareRayTracing.cpp` (grep) | HWRT ray-gen path, compaction, far-field second trace. |

### 1.3 Skipped (not needed for probe/radiance behavior)

- `G:LumenReSTIRGather.*` — third final-gather method; a separate sampling architecture.
- `G:LumenReflections.*`, `G:LumenReflectionTracing.*`, reflection denoisers — reflection consumer, not probe generation.
- `G:LumenScene*`, `G:LumenSurfaceCache*`, `G:LumenMeshCards*`, `G:LumenMeshSDFCulling.*` — scene representation used by tracing; only the trace call boundary matters here.
- `G:LumenTranslucency*`, hair-specific shaders, `G:LumenVisualize*`, `G:LumenRadiosity*`, `G:LumenWorldCache*`.
- `G:LumenRadianceCacheHardwareRayTracing.cpp` and `S:LumenRadianceCacheHardwareRayTracing.usf` — HWRT variant of the same cache update; the software path was read end to end.
- Debug/visualization shaders and `LumenScreenProbeDebug.usf`.

This is a deliberate sampling boundary: every file that decides probe placement, ray counts,
filtering, interpolation, temporal rules, budgets, or pass order was read. Scene-capture and
reflection-only code was not.

---

## 2. Pipeline map

### 2.1 Frame-level order

1. Lumen scene lighting updates surface-cache lighting (`R:DeferredShadingRenderer.cpp:2904`).
2. `RenderDiffuseIndirectAndAmbientOcclusion` selects the view's diffuse method and calls
   `RenderLumenFinalGather` (`R:IndirectLightRendering.cpp:1059`).
3. `RenderLumenFinalGather` picks one of three final-gather methods and then always runs the
   translucency GI volume (`G:LumenScreenProbeGather.cpp:2127-2173`):
   - irradiance-field gather (lower quality, mid-range target),
   - ReSTIR gather,
   - screen-probe gather.
4. For the screen-probe method, opaque reflections are rendered immediately after gather, either
   async or on the compute pipe (`R:IndirectLightRendering.cpp:940-970`).
5. Composite consumes the signals; async state removes ScreenProbeGather, Reflections, then
   Composite (`G:LumenIndirect.h:41-67`).

### 2.2 Screen-probe gather pass order

The exact order in `G:LumenScreenProbeGather.cpp:2178-2796`:

| # | Pass | Key fact |
|---|---|---|
| 1 | Downsample GBuffer into probe atlas | Depth, normal, speed, world position at one sample per probe tile (`:2304-2325`). |
| 2 | Adaptive placement mark + spawn | Tries 4/8/16 sub-tile samples per uniform probe; appends surviving probes to atlas (`:2333-2420`). |
| 3 | Setup indirect args | Six indirect dispatches: groups/probe, threads/probe, compaction, threads/trace, gather, gather-with-border (`S:LumenScreenProbeGather.usf:317-336`). |
| 4 | Screen data | Per-probe BRDF PDF, probe disocclusion flag, history (`G:LumenScreenProbeGather.cpp:2462-2464`). |
| 5 | Radiance-cache update | Mark used probes, allocate, trace, filter, produce interpolation parameters (`:2466-2631`). |
| 6 | Importance-sampling rays | Optional BRDF×lighting PDF; writes ray indirection (`:2633-2644`). |
| 7 | Trace | Clear → screen trace → HWRT or mesh-SDF/heightfield → global SDF + radiance cache + sky for remaining misses (`G:LumenScreenProbeTracing.cpp:695-937`). |
| 8 | Filter probes | Composite/scatter → optional probe temporal → 3 spatial passes → irradiance conversion → border fixup → mips (`G:LumenScreenProbeFiltering.cpp:463-757`). |
| 9 | Short-range AO | Full-res or downsampled screen AO / bent normal (`G:LumenScreenProbeGather.cpp:2675-2680`). |
| 10 | Integrate | Per-pixel probe interpolation, diffuse/rough-specular integration, tile-classified indirect dispatch (`:2723-2737`). |
| 11 | Temporal reprojection | Full-res history with neighborhood clamp, fast-update mode (`:2746-2760`). |
| 12 | Outputs | Diffuse, backface diffuse, rough specular; optional debug (`:2762-2795`). |

### 2.3 World radiance-cache update order

`LumenRadianceCache::UpdateRadianceCaches` (`G:LumenRadianceCache.cpp:1533-3008`) is one
multi-pass state machine, repeated per cache in the input array:

| # | Pass | Key fact |
|---|---|---|
| 1 | Update clipmap state | Snap clipmaps to view origin; reset on extent/base/pre-exposure/offset-mode change (`:1320-1363`). |
| 2 | Allocate/reuse targets | Persistent radiance/depth/irradiance/occlusion/sky atlases; temp atlas is a fraction of the main atlas (`:1568-1778`). |
| 3 | Clear indirection | Full clear or valid-only clear using previous allocated-probe list (`:1817-1832`, `:1395-1462`). |
| 4 | Mark | Consumer callbacks (screen probes, translucency volume, hair, translucency reflections) write `USED_PROBE_INDEX` into the indirection texture (`:1834-1845`). |
| 5 | Propagate/reuse | Re-project last frame's probe positions; reuse if still marked or within retention; otherwise free (`:2006-2052`). |
| 6 | Allocate | Build priority histogram; allocate atlas slots from free list (`:2120-2169`). |
| 7 | Select budget bucket | Pick the highest-priority bucket whose trace cost fits (`:2197-2218`). |
| 8 | Allocate traces | Emit probe trace records up to the budget; bucket 0 forces downsample if needed (`:2232-2275`). |
| 9 | Trace tiles | Uniform half/full/supersampled tiles, or BRDF-adaptive tile subdivision (`:2464-2557`). |
| 10 | Trace | Cone trace against cards/voxels/heightfields/hair; sky on miss (`:2642-2707`). |
| 11 | Filter + temporal | Spatial 6-neighbor filter, history blend, first-trace bypass (`:2709-2765`). |
| 12 | Irradiance/occlusion | Downsample radiance, integrate cosine-weighted irradiance, compute mean/mean-square occlusion (`:2783-2838`). |
| 13 | Fixup + mips | Octahedral border wrap, final atlas, mip chain (`:2841-2890`). |
| 14 | State extraction | Persist buffers/textures for next frame (`:2923-2988`). |

The same cache update is used by both the screen-probe gather and the irradiance-field gather;
only the inputs and marking differ (`G:LumenIrradianceFieldGather.cpp:561-609`).

---

## 3. Screen probes

### 3.1 Placement and relocation

**Uniform placement.** Screen probes sit on a regular screen tile grid:

- Default tile size (`DownsampleFactor`) = 16 px (`G:LumenScreenProbeGather.cpp:86-91`).
- At `LumenFinalGatherQuality >= 6`, the factor is halved (`:486`).
- The factor is clamped to at least the power-of-two needed to keep the trace atlas under the
  max 2D texture dimension, and at most 64 (`:489-509`).
- Probe atlas size in probes is `ceil(viewSize / factor)`; the atlas is extended vertically by
  `AdaptiveProbeAllocationFraction` (default 0.5) for adaptive probes (`:2231-2238`).
- A probe's screen position is
  `tileCoord * factor + jitter(stateFrameIndex) + viewRectMin`, clamped to the viewport
  (`S:LumenScreenProbeCommon.ush:122-145`).
- Jitter is a Hammersley-16 sequence scaled by the tile size
  (`S:LumenScreenProbeCommon.ush:72-75`); the temporal index is `StateFrameIndexMod8`, or an
  explicit fixed index for debugging (`:67-69`).
- The probe's material is a single sample at the jittered position: depth, octahedral normal,
  f16 speed with two flag bits (two-sided foliage, hair), translated world position
  (`S:LumenScreenProbeGather.usf:66-114`).

**Adaptive placement.** This is the reference engine's "relocation" for screen probes, but it is
spawn-based, not in-place relocation:

- For each uniform probe, 4/8/16 candidate screen positions are tested, distributed by a
  per-probe Hammersley sequence (`G:LumenScreenProbeGather.cpp:554-568`;
  `S:LumenScreenProbeGather.usf:1724-1730`).
- A candidate is marked if the uniform 2×2 bilinear reconstruction at that pixel has total
  weight below `MIN_PROBE_INTERPOLATION_WEIGHT = 0.01`
  (`S:LumenScreenProbeGather.usf:1767-1794`; constant at `:35`).
- Spawn pass suppresses a candidate already covered by an earlier (lower-index) candidate in the
  four surrounding tiles, using the same interpolation weight (`:1868-1911`).
- Adaptive probes are appended after uniform probes in the atlas; each uniform probe tile keeps
  a header count and an index list (`:1932-1946`).
- Total adaptive budget = `trunc(numUniformProbes * 0.5)`; per-uniform candidate count is clamped
  to 64 (`G:LumenScreenProbeGather.cpp:2251-2252`, `:2344`).
- Candidates that fail to spawn are simply not retried until the next frame; there is no age,
  hysteresis, or in-place offset for screen probes.

**Consequence for Glint.** Screen probes are a screen-space adaptive sampling scheme, not a
world-space DDGI grid. Their placement is stable only through the jitter sequence plus temporal
history; a moving camera produces a different set of screen tiles. A world-space DDGI grid must
therefore have its own placement/relocation rules (Section 8).

### 3.2 Octahedral layout and resolutions

- Trace directions use equi-area octahedral mapping: a 2D `[0,1]^2` coordinate maps to a sphere
  direction (`S:LumenScreenProbeTracingCommon.ush:102-105`).
- Tracing resolution defaults to 8 (8×8 = 64 rays/probe), is derived from
  `roundUpPow2(sqrt(LumenFinalGatherQuality) * 8)`, clamped to `[4,16]`, and forced to 32 in
  reference mode (`G:LumenScreenProbeGather.cpp:70-76`, `:452-458`).
- Gather/filter resolution is normally equal to tracing resolution, but can be scaled by an
  integer multiplier or divisor (`:78-84`, `:460-477`).
- Each gather texel has a border of `1 << (numMips - 1)` texels; the default mip count is 1, so
  the border is 1 (`:2230`; mip cvar at `G:LumenScreenProbeFiltering.cpp:60-66`).
- Irradiance is preintegrated into either:
  - full 3rd-order SH: one ambient RGB texture plus 6 directional RGBA slices, which pack the
    8 directional coefficients per channel (L1 has 3, L2 has 5), or
  - an octahedral irradiance probe of `6×6` texels plus a 1-texel border = `8×8`
    (`G:LumenScreenProbeGather.h:73-75`; `S:LumenScreenProbeCommon.ush:15-18`;
    `G:LumenScreenProbeFiltering.cpp:640-648`).
- The reference engine explicitly falls back from octahedral to SH3 when short-range AO bent
  normals are applied during integration (`G:LumenScreenProbeGather.cpp:527-537`).
- Ray direction jitter uses blue noise per tile and frame (`S:LumenScreenProbeTracingCommon.ush:8-22`);
  the temporal direction index is `StateFrameIndex % MaxRayDirections`, default 8
  (`G:LumenScreenProbeGather.cpp:2279-2284`).

### 3.3 Rays and tracing order

Per probe, the ray count is `tracingResolution²`: 16 to 256 in normal quality, 1024 in reference
mode. The trace pipeline is ordered cheapest/most reliable first:

1. **Clear** the trace radiance/hit textures (`G:LumenScreenProbeTracing.cpp:695-709`).
2. **Screen trace** if the previous frame's screen-space color exists, screen traces are enabled,
   and the view allows them (`:726-800`).
   - Hierarchical Z traversal: max 50 iterations, relative depth thickness 0.02, history depth
     test 0.005, 4 thickness steps, minimum occupancy 0 (`:67-97`).
   - Non-hierarchical fallback: 16 steps, but only within 20% of the screen-ray length
     (`S:LumenScreenProbeTracing.usf:205-211`).
   - Hits are rejected near screen edges by a vignette test and by a previous-depth test
     (`:301-322`); optional skipping of foliage/hair/unlit hits (`:324-342`).
   - Hit radiance is read from the previous frame's scene color, with pre-exposure correction
     (`:344-356`).
3. **Hardware ray tracing** if enabled; otherwise, if mesh objects are available, cull cards and
   trace **mesh SDFs + heightfields**, with hair voxels optionally composited
   (`G:LumenScreenProbeTracing.cpp:805-885`).
4. **Compaction** of misses: only rays that did not hit and either did not reach the radiance
   cache or are needed for sky apply are re-dispatched (`S:LumenScreenProbeTracing.usf:431-447`).
5. **Global SDF + radiance cache + sky** for remaining misses. The radiance cache is sampled
   where covered; otherwise sky radiance is evaluated and skylight leaking is added
   (`S:LumenScreenProbeTracing.usf:839-867`).

Ray packing is 32-bit: 30 bits of half-float distance, bit 0 = hit, bit 1 = moving,
bit 31 = reached radiance cache (`S:LumenScreenProbeCommon.ush:239-269`). Trace texel records
pack an up-to-20-bit probe index and two 5-bit octahedral coordinates
(`S:LumenScreenProbeCommon.ush:202-212`), which caps the tracing resolution at 32.

**Movement detection.** A hit is marked moving if the absolute difference between probe speed
and hit speed, normalized by probe depth, exceeds 0.005
(`S:LumenScreenProbeTracingCommon.ush:28-45`; default at
`G:LumenScreenProbeGather.cpp:219-225`). The accurate per-hit world-velocity path is compiled out
in the reference engine, so speed is the practical signal.

### 3.4 Filtering and denoise

**Trace composite.** All tracing resolutions are scattered into the gather resolution:

- Each trace texel's contribution is weighted by
  `(gatherRes / traceRes)²` (`S:LumenScreenProbeFiltering.usf:65-79`).
- Radiance is clamped to `MaxRayIntensity` (default 10, reference 100000)
  (`G:LumenScreenProbeFiltering.cpp:68-74`; `G:LumenScreenProbeGather.cpp:463-474`).
- The trace direction is dithered to one of the neighboring gather texels using blue noise
  (`S:LumenScreenProbeFiltering.usf:87-106`).
- Minimum hit distance and a movement fraction are stored per gather texel (`:116-165`).
- Extra AO is `saturate(minHitDistance / maxDistance)^exponent`, defaults 500 world units and
  exponent 0.5 (`:155-165`; `G:LumenScreenProbeGather.cpp:283-297`).

**Probe temporal filter (off by default).** `r.Lumen.ScreenProbeGather.TemporalFilterProbes`
defaults to 0 (`G:LumenScreenProbeGather.cpp:265-271`). When enabled, it reprojects the probe's
screen position, gathers a 2×2 probe neighborhood, rejects neighbors by plane distance, and
blends new radiance with history by `HistoryWeight` (default 0.5)
(`S:LumenScreenProbeFiltering.usf:200-283`; defaults at
`G:LumenScreenProbeFiltering.cpp:76-90`). This is a *probe-space* history, separate from the
full-resolution temporal reprojection.

**Spatial filter.** Default 3 passes, half-kernel 1 (`G:LumenScreenProbeFiltering.cpp:13-42`).
Each pass:

- Starts with the current texel (weight 1) if its hit distance is valid (`>= 0`).
- Adds the 4 axis neighbors; if the probe is marked moving (`> 0.01`) or the disocclusion flag is
  set, also adds the 8 diagonal/2-step neighbors (`S:LumenScreenProbeFiltering.usf:423-483`).
- Position weight is `exp2(-1000 * (relativeDepthDiff)²)`; probes with negative depth get zero
  (`:292-297`).
- Angle weight compares the neighbor's hit position to the current cone direction; it is
  `1 - saturate(angle / 10°)`, and the neighbor hit distance is clamped to the current hit
  distance before the angle test to preserve contact shadows (`:346-372`; default angle at
  `G:LumenScreenProbeFiltering.cpp:44-50`).
- Relaxing angle weight happens for disoccluded probes and moving traces (`:410-428`).
- Radiance/extra AO are normalized by total weight (`:485-495`).

**Disocclusion spatial filter.** Optional (default on):
- A probe is flagged if at least 40% of its pixels have fewer than 4 accumulated history frames
  (`G:LumenScreenProbeFiltering.cpp:21-34`; `S:LumenScreenProbeGatherScreenData.usf:150-214`).
- Flagged probes relax the angle weight in the spatial filter, effectively filtering more
  aggressively (`S:LumenScreenProbeFiltering.usf:413-420`).

**Irradiance conversion.** `ScreenProbeConvertToIrradianceCS` integrates the filtered octahedral
radiance into SH3 (`S:LumenScreenProbeFiltering.usf:632-953`):
- SH projection is `radiance * SHBasis(direction)` averaged over all gather texels.
- SH3 output is ambient + 6 directional slices.
- Octahedral output is `4π * dot(SH, diffuseTransferSH(direction))` at each of the 6×6 texels
  plus a wrapped border (`:793-819`, `:913-952`).
- Wave-ops reduction is used for 64-texel groups when available (`:594-744`).

**Borders and mips.** The final radiance atlas has a wrapped border and up to 3 mips; mips are a
plain 2×2 box average (`S:LumenScreenProbeFiltering.usf:1082-1144`; max mips in
`G:LumenRadianceCache.h:38-39` and default 1 in `G:LumenScreenProbeFiltering.cpp:60-66`).

### 3.5 Interpolation / upsampling

The integration pass reconstructs per-pixel lighting from up to 4 probes:

- Bilinear weights use the full-resolution pixel position relative to the tile origin plus a
  one-probe "expand" (`S:LumenScreenProbeGather.usf:149-176`).
- Depth weight uses the distance from the probe's reconstructed world position to the pixel's
  tangent plane:
  `relative = (planeDistance / sceneDepth)²`, `weight = exp2(depthWeightScale * relative)`.
  The encoder passes negative scales: -10000 for normal, -10000×0.25 for foliage, -10000×0.1
  for fallback (`G:LumenScreenProbeGather.cpp:2246-2249`;
  `S:LumenScreenProbeGather.usf:181-211`).
- Adaptive probes replace a corner when their weight is larger; their corner weight is
  `1 - saturate(min(|dx|,|dy|) / downsampleFactor)` (`S:LumenScreenProbeGather.usf:218-304`).
- If the normal weights sum below 0.01, the fallback weights are used; if those also fail, all
  weights are zero and the pixel is treated as invalid (`:1213-1229`).
- Optional stochastic interpolation picks one of the four probes with probability proportional to
  weight using blue noise (`:1231-1266`); the default is on (`G:LumenScreenProbeGather.cpp:340-346`).
- Irradiance is either SH-evaluated along the normal (with optional bent normal) or sampled from
  the octahedral irradiance probe (`S:LumenScreenProbeGather.usf:921-1021`).
- Foliage can gather a separate backface irradiance and blend
  `diffuseColor * front + subsurfaceColor * back` (`G:LumenScreenProbeGather.cpp:110-116`;
  `S:LumenScreenProbeGather.usf:1001-1007`).
- Material AO is applied after integration; short-range AO can be applied during integration
  (bent normal + directional visibility) or as a scalar at the end
  (`S:LumenScreenProbeGather.usf:1275-1300`, `:1339-1356`, `:1445-1450`).

### 3.6 Temporal rules (full-resolution history)

The history is a full-resolution 2D array, not the probe atlas:

- **Validity**: temporal filter enabled, no camera cut, previous transforms valid, history not
  explicitly cleared, gather cvars unchanged, and no global lighting propagation
  (`G:LumenScreenProbeGather.cpp:2442-2460`).
- **Reprojection**: history UV comes from the engine's history-screen-position helper; the
  previous depth is compared at the reprojected position (`S:LumenScreenProbeGatherTemporal.usf:347-355`).
- **Rejection**: optional per-history normal test, default off
  (`G:LumenScreenProbeGather.cpp:212-217`); history distance thresholds 0.01 (0.03 for foliage)
  and normal threshold 45° feed the tile classifier (`:174-186`, `:241-247`).
- **Neighborhood clamp**: 8 neighbors (3×3 minus center) produce min/max; history is clamped
  when fast-update mode is active (`S:LumenScreenProbeGatherTemporal.usf:174-203`, `:504-512`).
- **Accumulation length**:
  `round(10 * (1/sqrt(clamp(lightingUpdateSpeed, 0.5, 8))) * (editing ? 0.5 : 1))`
  (`G:LumenScreenProbeGather.cpp:570-575`).
- **Alpha**: `1 / (1 + N)`; if the current sample is invalid and `N >= 1`, use
  `1 / (1 + 4N)` to lean on history (`S:LumenScreenProbeGatherTemporal.usf:524-530`).
- **Fast update mode**: triggered by the fraction of moving traces. The fraction is scaled by
  `1/0.1`, remapped from `[0.2,1]`, capped at 0.9, and then stabilized by taking the max with
  the previous frame's value (`:490-501`; defaults at `G:LumenScreenProbeGather.cpp:188-202`).
  The effective history length becomes `(1 - fastAmount) * maxFrames` (`:501-502`).
- **Per-probe history** is packed into one R8 texel: 4 bits fast-update amount, 4 bits frame
  count (`S:LumenScreenProbeGatherTemporal.ush:71-91`).
- **Pre-exposure** is corrected by `currentPreExposure / previousPreExposure` on history
  (`G:LumenScreenProbeGather.cpp:1921`).
- **Invalid pixels** write zero and reset the frame count (`S:LumenScreenProbeGatherTemporal.usf:329-344`).
- **History storage** is skipped if the view state is read-only; otherwise diffuse, backface,
  rough specular, fast-update count, short-range AO, and short-range GI are all extracted
  (`G:LumenScreenProbeGather.cpp:1975-2020`).

---

## 4. World radiance cache

### 4.1 Structure and defaults

The radiance cache is a set of nested 3D clipmaps of world-space probes. It is *not* a dense
grid of traced probes: a 3D indirection texture maps each clipmap cell to an atlas slot. Only
marked cells get slots.

| Property | Default | Citation |
|---|---:|---|
| Clipmaps | 4, clamp 1..6 | `G:LumenScreenProbeGather.cpp:602-608` |
| First clipmap world extent | 2500 | `:610-616` |
| Clipmap size base | 2.0 | `:618-624` |
| Grid resolution per clipmap | 48, clamp 1..256 | `:633-639`, `:708-712` |
| Probe radiance resolution | 32 (rays = 32²) | `:641-647` |
| Final probe resolution | `probeRes + 2*(1 << (mips-1))` = 34 with 1 mip | `:724-727` |
| Mips | 1, max 3 | `:649-654`; `G:LumenRadianceCache.h:38-39` |
| Atlas size in probes | 128×128 (aligned to next pow2) | `:656-661`; `G:LumenRadianceCache.cpp:232-245` |
| Probes traced per frame | 100 | `:626-631` |
| Budget scale | `clamp(lightingUpdateSpeed, 0.5, 4)`, ×10 while editing | `:747-749` |
| Unused probe retention | 8 frames | `:671-676` |
| Reprojection radius scale | 1.5 | `:663-669` |
| Adaptive probes | max 2 per uniform probe | `G:LumenRadianceCache.h:35-36` |
| Min probe resolution | 8 | `G:LumenRadianceCacheInterpolation.h:17` |
| Sky visibility channel | off by default | `G:LumenScreenProbeGather.cpp:594-600` |

Indirection texture size is `(gridRes * numClipmaps) × gridRes × gridRes`
(`G:LumenRadianceCache.cpp:1379-1382`). With 4 clipmaps at 48³, the addressable grid is
442,368 cells; the probe atlas holds at most 16,384 allocated probes, and the engine asserts that
the atlas is not larger than the 14-bit indirection encoding supports
(`G:LumenRadianceCache.cpp:1870-1871`).

### 4.2 Clipmap geometry

- Level 0 cell size is `(2 * worldExtent) / gridRes` (`G:LumenRadianceCache.cpp:1340`).
- Each level's center is snapped to its own cell grid; the corner is
  `snappedOrigin - size/2`, converted to translated world space (`:1343-1361`).
- Probes are placed at cell centers: `corner + (coord + 0.5) * cellSize`
  (`S:LumenRadianceCacheInterpolation.ush:127-139`).
- Clipmap selection uses an edge fade: a position belongs to the first clipmap whose
  `min(edgeFade) > ditherRandom` (`S:LumenRadianceCacheInterpolation.ush:146-164`).
- Probe `TMin` is the cell diagonal times `ProbeTMinScale` (default 1), or zero when irradiance
  is calculated (`G:LumenRadianceCache.cpp:1360`; `G:LumenRadianceCacheInterpolation.h:24`).
  The interpolation coverage adds `cellSize * sqrt(3)` to `TMin` before cache sampling is allowed
  (`S:LumenRadianceCacheCommon.ush:46-47`).

### 4.3 Marking, allocation, and reuse ("relocation")

The reference engine does not relocate a probe by nudging it inside its cell on a fixed grid.
Instead:

1. **Mark**: consumers write a "used" sentinel into the indirection texture for the 8 cells
   around a position (`S:LumenRadianceCacheMarkCommon.ush:102-124`). Screen probes mark their
   own position (`S:LumenScreenProbeGather.usf:341-368`); irradiance-field marking adds a
   normal/view bias before marking (`S:LumenIrradianceFieldGather.usf:61-74`).
2. **Reuse**: last frame's allocated probes are re-projected into the new clipmaps. A probe is
   reused if its new cell is still marked, or if it was used within `NumFramesToKeepCachedProbes`
   frames (`S:LumenRadianceCacheUpdate.usf:113-211`). Reuse is what keeps the cache stable under
   camera motion.
3. **Allocate**: unmarked cells that are newly used get a slot from the free list. Existing
   probes are re-traced according to a priority histogram (`S:LumenRadianceCacheUpdate.usf:291-449`).
4. **Adaptive radiance probes**: if a probe accumulated more than 4 interpolation misses last
   frame and has fewer than 2 adaptive children, a new child probe is allocated. Its world offset
   is the average of the missed sample positions, quantized to 1/128 of a cell
   (`S:LumenRadianceCacheUpdate.usf:396-424`). This is the closest thing to in-cell relocation
   in the reference engine, but it adds a child rather than moving the parent.
5. **Retention heuristic**: if free slots would not cover this frame's trace budget, retention is
   temporarily reduced to 2 frames (`S:LumenRadianceCacheUpdate.usf:140-147`).

**Priority and budget.** Probes are bucketed into 16 logarithmic priority bins. Bucket 0 is
reserved for probes that have never been traced (new probes). Other buckets use
`log2((lastUsed - lastTraced) / (clipmap + 1))`, so recently used and less-traced probes rank
higher (`S:LumenRadianceCacheUpdate.usf:267-287`). The budget is expressed in trace cost, not
probe count:

- Downsampled probe = 1, normal = 4, supersampled = 16
  (`S:LumenRadianceCacheUpdate.ush:10-12`).
- Budget = `NumProbesToTraceBudget * 4` (`:18-21`), i.e. 400 cost units at the default.
- The pass selects the highest bucket whose cumulative cost fits, then trims the last bucket
  (`S:LumenRadianceCacheUpdate.usf:461-489`, `:519-531`).
- Bucket 0 is special: all new probes are traced, but if their cost above the downsample minimum
  exceeds the budget they are force-downsampled (`:532-545`).
- A full state reset or global lighting change sets the budget to `UINT32_MAX`, i.e. update all
  (`G:LumenRadianceCache.cpp:1785-1789`).

### 4.4 Trace tiles and rays

- A probe's radiance layout is octahedral `RadianceProbeResolution²`; default 32² = 1024 rays
  per full trace.
- Tracing is tiled in 8×8 tiles (`G:LumenRadianceCacheInternal.h:10-12`;
  `S:LumenRadianceCacheTracingCommon.ush:3-6`).
- Three uniform levels:
  - level 0 = half resolution (tile count `res/8/2`),
  - level 1 = full resolution,
  - level 2 = 2× supersampled (`S:LumenRadianceCache.usf:410-427`).
- Selection is by camera distance: beyond `DownsampleDistanceFromCamera` (default 4000) force
  level 0; inside `SupersampleDistanceFromCamera` use level 2; force-downsample overrides to
  level 0 (`S:LumenRadianceCache.usf:388-408`; defaults at
  `G:LumenRadianceCache.cpp:100-113`).
- With BRDF importance sampling, the tile tree is refined only where the probe's aggregate BRDF
  PDF exceeds a threshold (default 0.1) (`S:LumenRadianceCache.usf:435-444`, `:574-622`;
  `G:LumenRadianceCache.cpp:92-98`).
- Tiles are packed as 8×8 groups, with a 2D dispatch decomposed to avoid the 65k-per-dimension
  limit (`S:LumenRadianceCache.usf:666-683`).
- Optional tile sorting bins by 8×8 direction bins before tracing (`S:LumenRadianceCache.usf:691-768`).
- Each tile traces cone rays against cards/voxels/heightfields, then adds sky radiance on
  remaining transparency (`S:LumenRadianceCache.usf:777-798`, `:817-980`).
- Downsampled tiles write the same value to all covered texels; supersampled tiles box-filter
  down and take the minimum hit distance (`:897-978`).

### 4.5 Filtering and temporal accumulation

- Spatial filter default on. It adds the 6 axis neighbors in the same clipmap
  (`G:LumenRadianceCache.cpp:47-52`; `S:LumenRadianceCache.usf:1060-1138`).
- Neighbor weight = angle weight × occlusion weight:
  - angle: `1 - saturate(angle / SpatialFilterMaxRadianceHitAngle)`; default 0.2 rad ≈ 11.5°
    (`G:LumenRadianceCache.cpp:69-75`; `S:LumenRadianceCache.usf:1124-1129`).
  - occlusion: both directions of a depth test between the two probe centers must pass; the
    offset is 2× the probe cell/TMin (`S:LumenRadianceCache.usf:1084-1116`).
- Neighbor hit distance is clamped to the current probe's hit distance to preserve contact
  shadows (`:1118-1122`).
- Temporal accumulation is off by default in effect: `MaxFramesAccumulated` defaults to 1, so
  `NewDataAlpha = 1` (`G:LumenRadianceCache.cpp:115-120`, `:247-253`).
- When enabled, new data is `1 / maxFrames`; `bFirstTrace` bypasses history
  (`S:LumenRadianceCache.usf:1002-1011`, `:1145-1148`).
- History is stored in the *final* atlas, not the trace atlas, so probe motion does not need a
  separate reprojection (`:1002-1011`).
- Sky visibility has a one-sided temporal update with a 1/255 minimum step to avoid getting stuck
  (`:1013-1025`).

### 4.6 Irradiance and occlusion

- Radiance is downsampled to 8×8 before irradiance integration
  (`S:LumenRadianceCache.usf:1169-1216`).
- Irradiance is a cosine-weighted sum over the 8×8 radiance directions, stored in an
  `IrradianceProbeResolution + 2` atlas with a wrapped border
  (`:1218-1263`; defaults 6 and 6 in `G:LumenIrradianceFieldGather.cpp:70-84`).
- Occlusion is a mean/mean-square of hit distance with a cosine-power kernel. The exponent
  default is 128; two-sided geometry multiplies hit distance by 4 before accumulation
  (`S:LumenRadianceCache.usf:1281-1337`; `G:LumenRadianceCache.cpp:77-83`).
- The occlusion atlas is `G16R16F`; probe validity is an R8 or R32F buffer
  (`G:LumenRadianceCache.cpp:1624-1642`, `:1522-1531`).
- A probe's radiance is valid only after a trace; validity gates interpolation
  (`S:LumenIrradianceFieldInterpolation.ush:43-46`, `:135-139`).

### 4.7 Interpolation and parallax

- Sampling is trilinear over 2×2×2 neighboring probes, or a stochastic single sample that
  approximates the same filter (`S:LumenRadianceCacheInterpolation.ush:439-507`).
- The mip level is derived from the cone half-angle:
  `sqrt(1 - cos(coneHalfAngle)) * RadianceProbeResolution`, clamped to the available mips
  (`:452-454`).
- **Parallax correction**: intersect the view ray with a sphere of radius
  `ReprojectionRadiusScale * ProbeTMin`, then sample the probe in the direction from the probe
  center to the intersection. A correction factor `T² / (R * dot(reprojectedDir, rayDir))`
  removes the distance attenuation introduced by the virtual sphere
  (`:342-414`).
- The reference engine has a disabled reference path that traces through probe depth, and a
  disabled depth test for the sphere parallax; neither is active
  (`:353-409`).
- Sky visibility can replace the baked sky with a high-quality sky lookup
  (`:425-437`).
- A cache sample returns radiance, sky visibility, trace hit distance, and a backface flag
  (`:247-285`).

---

## 5. Irradiance-field gather (the cheaper alternate)

This path is the reference engine's mid-range target and is useful as a complexity reference:
it uses the same radiance cache but no screen probes.

| Property | Value | Citation |
|---|---:|---|
| Clipmaps | 6 | `G:LumenIrradianceFieldGather.cpp:23-29` |
| First clipmap extent | 5000 | `:31-37` |
| Clipmap base | 2.0 | `:39-45` |
| Grid resolution | 64 | `:54-60` |
| Radiance probe resolution | 16 (256 rays) | `:62-68` |
| Irradiance resolution | 6 | `:70-76` |
| Occlusion resolution | 16 | `:78-84` |
| Mips | 3 | `:86-91` |
| Atlas | 128×128 probes | `:93-99` |
| Trace budget | 100 probes/frame | `:47-52` |
| Interpolation downsample | 2× | `:125-131` |
| Adaptive placement | off | `:133-139` |
| Probe retention | 2 frames | `:239-240` |

Differences from screen probes:

- Marking uses a biased sample position: normal offset 0.2 + view offset up to 0.8, scaled by
  `0.75 * cellSize * occlusionBias` (`S:LumenIrradianceFieldInterpolation.ush:376-385`).
- Interpolation uses all 8 probes with:
  - wrap-shading normal weight `((dot(pixelToProbe, N)/|pixelToProbe|)+1)/2`, squared plus 0.2
    (`:97-105`);
  - Chebyshev visibility from mean/mean-square occlusion, with a weight crush below 0.2
    (`:108-128`);
  - `sqrt`-space accumulation of irradiance/reflection, squared after normalization
    (`:150-155`, `:309-311`);
  - failure when total weight < `0.0001 * 8 * 1.5` (`:313-317`).
- Feedback: one pixel per 8×8 tile (jittered) records interpolation misses and the ideal probe
  offset; >4 misses causes a radiance-cache adaptive child next frame
  (`G:LumenIrradianceFieldGather.cpp:133-147`, `:452-464`;
  `S:LumenIrradianceFieldInterpolation.ush:350-370`).
- No screen probes, no per-pixel probe interpolation, no probe-temporal filter.

---

## 6. Constants and budgets (quick reference)

### 6.1 Screen-probe constants

| Name | Value | Citation |
|---|---:|---|
| Screen tile / downsample | 16 px | `G:LumenScreenProbeGather.cpp:86-91` |
| Downsample clamp | 4..64 | `:509` |
| Adaptive probes per uniform | 8 | `:47-51` |
| Adaptive allocation fraction | 0.5 | `:54-59` |
| Candidate samples per uniform | 4, 8, or 16 | `:554-568` |
| Max adaptive per uniform | 64 | `:2344` |
| Trace octahedron | 8 default, 4..16 quality, 32 reference | `:70-76`, `:452-458` |
| Rays per probe | res² (64 default, 1024 reference) | same |
| Gather mip count | 1 default | `G:LumenScreenProbeFiltering.cpp:60-66` |
| Irradiance probe | 6×6 + 1 border | `G:LumenScreenProbeGather.h:73-75` |
| Irradiance format | octahedral default | `G:LumenScreenProbeGather.cpp:330-338` |
| Stochastic interpolation | on | `:340-346` |
| Max ray intensity | 10 | `G:LumenScreenProbeFiltering.cpp:68-74` |
| Spatial filter passes | 3 | `:13-19` |
| Spatial filter half-kernel | 1 | `:36-42` |
| Filter position scale | 1000 | `:52-58` |
| Filter max radiance angle | 10° | `:44-50` |
| Max frames accumulated | 10, scaled by update speed | `G:LumenScreenProbeGather.cpp:570-575` |
| Max ray directions | 8 | `:235-239` |
| History normal threshold | 45° | `:241-247` |
| History distance threshold | 0.01 (foliage 0.03) | `:174-186` |
| Screen trace thickness | 0.02 relative | `G:LumenScreenProbeTracing.cpp:75-81` |
| Screen trace history depth | 0.005 relative | `:83-89` |
| Screen trace HZB iterations | 50 | `:67-73` |
| Screen trace thickness steps | 4 | `:91-97` |
| Disocclusion frames | 4 | `G:LumenScreenProbeFiltering.cpp:21-27` |
| Disocclusion fraction | 0.4 | `:29-34` |

### 6.2 Radiance-cache constants

| Name | Value | Citation |
|---|---:|---|
| Max clipmaps | 6 | `G:LumenRadianceCacheInterpolation.h:15` |
| Default clipmaps | 4 | `G:LumenScreenProbeGather.cpp:602-608` |
| Grid resolution | 48 | `:633-639` |
| Probe resolution | 32 | `:641-647` |
| Final probe resolution | 34 with 1 mip | `:724-727` |
| Atlas in probes | 128×128 | `:656-661` |
| Probe budget | 100 × updateSpeed (0.5..4) | `:747-749` |
| Trace cost | 1 / 4 / 16 | `S:LumenRadianceCacheUpdate.ush:10-12` |
| Priority buckets | 16 | `S:LumenRadianceCacheUpdate.ush:6` |
| Unused retention | 8 frames | `G:LumenScreenProbeGather.cpp:671-676` |
| Max mips | 3 | `G:LumenRadianceCache.h:38-39` |
| Max adaptive children | 2 | `:35-36` |
| Min probe resolution | 8 | `G:LumenRadianceCacheInterpolation.h:17` |
| Temp atlas downsample | 6 | `G:LumenRadianceCache.cpp:24-29` |
| Trace tile | 8×8 | `G:LumenRadianceCacheInternal.h:10-12` |
| Supersample tile threshold | 0.1 BRDF PDF | `G:LumenRadianceCache.cpp:92-98` |
| Downsample distance | 4000 | `:107-113` |
| Spatial filter max angle | 0.2 rad | `:69-75` |
| Occlusion cosine exponent | 128 | `:77-83` |
| Temporal max frames | 1 (off) | `:115-120` |

### 6.3 Memory envelope (derived, not engine constants)

For the default 128×128 probe atlas and 34×34 final radiance texels:

- Final radiance atlas: `128*128 * 34*34 * 8 B` (R11G11B10) ≈ 152 MB at 8 B/texel. The engine
  uses a compressed 3-channel float format, so this is the practical upper bound per view.
- Trace atlas: `128*128 * 32*32 * 8 B` ≈ 134 MB; the reference engine keeps it as a persistent
  state resource, not a transient.
- Depth atlas: `128*128 * 32*32 * 2 B` ≈ 33 MB.
- Irradiance atlas: `128*128 * 8*8 * 8 B` ≈ 8 MB.
- Occlusion atlas: `128*128 * 18*18 * 4 B` (G16R16F) ≈ 21 MB.

These are the sizes that make the 128-probe-wide atlas the dominant memory knob. Our plan should
start much smaller (Section 8).

---

## 7. What to adopt, and what not to copy

### Adopt (behavior, not code)

1. **Screen tiles + jitter + per-probe material sample** is a cheap, effective way to decouple
   probe count from pixel count. It also gives a natural temporal sequence.
2. **Adaptive spawn at failed interpolation samples** is more robust than a fixed screen grid and
   has a clear, local criterion (`weight < 0.01`).
3. **Trace order screen → world → sky/cache** minimizes expensive world traces and naturally
   handles off-screen with a lower-frequency cache.
4. **Per-probe BRDF PDF × lighting PDF** importance sampling reallocates a fixed ray budget to
   directions that matter; the sort + merge/subdivide scheme is simple enough for a compute pass.
5. **Two-stage filtering**: per-probe spatial (position + angle + hit-distance clamp), then
   full-resolution temporal with neighborhood clamp. The hit-distance clamp is the key
   contact-shadow preserver.
6. **World cache as sparse marked probes + free list + priority budget**, not a dense traced
   grid. This is the main scalability lesson: trace 100s of probes per frame, not 100,000.
7. **Chebyshev visibility** with mean/mean-square depth is a cheap, stable occlusion estimate for
   probe interpolation; the reference engine uses it for its irradiance-field path and the same
   idea appears in classic DDGI.
8. **Parallax correction with a virtual sphere** is a small amount of math that removes most
   grid/blockiness from a coarse world grid.

### Do not copy

- The reference engine's exact atlas sizes, 3D indirection texture, 6-clipmap stack, and
  32×32 probe resolution. They are tuned for a different renderer and memory budget.
- The 8-bit packed history, 16-bucket priority histogram, and specific trace-cost constants.
  These are implementation details; our budget model should be derived from our own pass timings.
- The screen-probe tile classifier / Substrate closure machinery. We do not have Substrate and
  should not build a tile-classification system before profiling shows integration is the
  bottleneck.
- Hair, translucency, water, and ReSTIR paths. They are consumers/variants, not needed for a
  first GI probe system.
- Any shader structure, naming, packing layout, or comment. The plan below is specified from
  behavior and public algorithms.

---

## 8. Clean-room Glint DDGI/probe plan for RHI v2

### 8.1 Goal and non-goals

**Goal (L1 gate).** A world-space DDGI-style probe system that produces one-bounce diffuse GI
and a cheap rough-specular fallback on the courtyard test scene, within 10% of a path-traced
reference at 720p, at 30 fps on Intel UHD, with no probe flicker and no light leaking through the
main walls. Runs on RHI v2 compute + storage buffers/images and FrameGraph v2.

**Non-goals for L1.** Surface-cache cards, hardware ray tracing, ReSTIR, multi-bounce GI,
translucency GI, hair, water, virtual shadow maps, and per-pixel path tracing. Screen probes are
a phase-2 enhancement; the first milestone is a world grid because it is simpler to make stable
and it is the long-lived cache that screen probes would fall back to.

### 8.2 RHI v2 constraints that shape the design

Our RHI v2 has compute, storage buffers, storage images, indirect dispatch, and timestamp
queries (`engine/rhi/include/whale/rhi/Device.h:40-54`), and FrameGraph v2 schedules compute passes
with explicit reads/writes (`engine/renderer/include/whale/renderer/FrameGraph.h:80-89`). Two
constraints matter:

1. **No 3D texture descriptor.** `TextureDesc` has width/height, mips, cubemap, and array
   layers, but no depth (`engine/rhi/include/whale/rhi/Resources.h:184-194`). The reference
   engine's 3D indirection texture is therefore replaced by a flat storage buffer
   (grid coord → atlas slot) or, for a non-adaptive grid, a direct 2D atlas mapping.
2. **Limited formats.** Available color formats are Bgra8, Rgba8, Rgba16Float, Rg16Float,
   Rg11b10Float, R16Float, R32Float, depth32, and compressed (`Resources.h:37-53`). There is no
   R8/RG8/R16G16 unorm. Use:
   - Rg11b10Float for radiance (RGB, no alpha),
   - R16Float for depth/visibility and probe validity if needed,
   - Rgba16Float only where alpha or higher precision is required,
   - storage buffers for probe state, grid mapping, and indirection.

Buffers are external to the FrameGraph and need explicit barriers
(`FrameGraph.h:80-83`); Glint should own its persistent buffers in a `GlintProbeSystem` and use
`CommandList::buffer_barrier()` only at the producer/consumer boundaries.

### 8.3 Data layout

Use a single world grid first, with an optional second clipmap once the first is stable.

**Grid.** Axis-aligned, camera-centered, snapped to cell size. Start with:

- cell size 1.0 m,
- grid 32 × 16 × 32 = 16,384 cells (covers 32 m × 16 m × 32 m),
- one grid, no clipmaps.

This is 16k probes, but only a fraction is updated per frame. A 32×16×32 grid at 1 m covers a
courtyard and one building interior; it is small enough that a full update is 16k probes × 64
rays = 1M rays, which is too much for one frame on UHD. The budgeted path updates ~256
probes/frame (Section 8.5), so the full grid refreshes in ~64 frames worst case; visible probes
refresh much faster through priority and relocation.

**Probe record (storage buffer, 32 B).**

```
vec3  position;        // world-space center, already includes relocation offset
float age;             // frames since last trace, saturated
vec3  normalBias;      // optional per-probe bias from relocation
uint  flags;           // valid, active, relocated, sky-only
uint  atlasSlot;       // 0..N-1, or 0xFFFFFFFF
uint  lastUsedFrame;
uint  lastTracedFrame;
uint  hysteresisPacked; // 8-bit history weight + 8-bit frame count
```

The record is a plain storage buffer; the grid mapping is a separate `uint` buffer of
`gridSize` entries. This avoids a 3D texture and makes relocation a simple indirection update.

**Atlases.**

- `radianceAtlas`: `Rg11b10Float`, `atlasSlots * 8 * 8` (or `16 * 16` for near probes).
- `depthAtlas`: `R16Float`, same dimensions; stores mean depth in R and mean-square depth in G,
  so use `Rg16Float` instead of R16Float for the two moments. If `Rg16Float` is not filterable
  on a target, fall back to two `R16Float` atlases.
- `irradianceAtlas` (optional): `Rg11b10Float`, `atlasSlots * 6 * 6`; if we compute irradiance
  on the fly from the radiance octahedron, skip this and save memory.
- `validAtlas`: not needed if validity is in the probe record; keep a per-slot bit in the record.

Start with 2,048 slots: radiance 2048×8×8×4 B ≈ 2 MB, depth 2048×8×8×4 B ≈ 2 MB, probe records
64 KB, grid map 64 KB. This is comfortably inside a 64 MB probe budget and leaves room for a
second clipmap.

**Octahedral layout.** Use the standard 8×8 equi-area octahedral map. Encode/decode with a
single convention shared by CPU tests and shaders; the reference behavior is the same mapping
used by the engine (`S:LumenScreenProbeTracingCommon.ush:102-105`). Add a 1-texel border for
bilinear sampling; the border is a wrapped copy, not extra data.

### 8.4 Ray backends

Define one compute interface, three backends, in this order:

1. **Screen trace (Hi-Z).** March the previous frame's depth buffer using a hierarchical Z
   pyramid. Reject hits near screen edges, apply a relative thickness test, and read radiance
   from the previous frame's lit color. This is the cheapest and highest-quality backend for
   on-screen geometry.
2. **Static world trace (BVH or voxel).** Build a static-scene acceleration structure once at
   load/cook:
   - preferred: a two-level BVH over static mesh triangles, stored in storage buffers;
   - fallback: a coarse 3D distance field or voxel occupancy grid stored as a 2D atlas of
     slices (since RHI v2 has no 3D textures).
   Trace a cone by marching the BVH/voxel and sampling the surface's albedo/emissive from a
   baked irradiance/albedo atlas. Dynamic objects are intentionally ignored in the world trace;
   they are covered by screen traces or by a per-frame dynamic-object list if needed.
3. **Sky.** If both miss, evaluate the existing sky IBL and skylight leak. This guarantees the
   ray always returns a finite value.

The backend selection is a per-ray priority: screen first; if the ray's screen-space interval is
exhausted, world; if world has no hit, sky. A ray that leaves the grid uses sky. This mirrors the
reference engine's order (`G:LumenScreenProbeTracing.cpp:726-937`) without copying its
implementation.

**Ray budget.** 64 rays per probe (8×8) for the first version. One ray per octahedral texel,
jittered by a per-probe blue-noise sequence so the 8×8 pattern does not alias. A 16×16 (256-ray)
near tier can be added later for probes within 8 m.

### 8.5 Update scheduling and budget

Per frame, in one compute pass chain:

1. **Classify/mark.** Downsample the GBuffer to a coarse grid (8×8 tiles). For each tile, mark
   the grid cell containing the surface and the 8 neighboring cells (the reference marks 8
   corners; for a cell grid, mark the cell plus its 6 face neighbors). This is the set of probes
   that may be sampled by any pixel.
2. **Priority.** Each active probe gets a priority from:
   - `framesSinceTraced` (older = higher),
   - `framesSinceUsed` (more recently used = higher),
   - distance to camera (closer = higher),
   - whether it is newly allocated (highest).
   Use four buckets, not sixteen: new/urgent, near, mid, far.
3. **Budget.** Start at 256 probes/frame (16,384 rays at 64 rays/probe). On UHD, this is the
   first number to tune; the gate is 0.5 ms for tracing at 720p. If the pass exceeds that,
   drop to 128 probes/frame. Record `probe_traces` and `probe_rays` in the profiler.
4. **Allocation/relocation.** For each marked cell without a slot:
   - if a free slot exists, allocate it;
   - if the cell has a stale slot (age > 16 and not used), reclaim it;
   - if the slot pool is full and the cell is urgent, evict the lowest-priority inactive slot.
   Relocation: when a probe is re-used, keep its world position if the cell center is still
   within `0.25 * cellSize` of the average surface position in that cell; otherwise nudge it to
   the average surface position, clamped to `±0.4 * cellSize`. This is classic DDGI relocation
   and is deterministic (no random search). Record the offset so interpolation uses the actual
   probe position.
5. **Trace.** Dispatch compacted probe/ray work. Use 64 threads per probe or 64 rays per
   workgroup; indirect dispatch from a storage-buffer counter. Keep a 1-bit "hit" and a 16-bit
   distance for the depth moments.
6. **Filter.** One spatial pass (3×3 in probe space, 8 neighbors) with:
   - position weight from cell-space distance,
   - normal weight from the probe's dominant normal (stored per probe) vs. the direction to the
     neighbor,
   - hit-distance clamp to the current probe,
   - Chebyshev visibility from the depth moments.
   Then a temporal blend with per-probe hysteresis (Section 8.6).
7. **Border/mips.** Wrapped border copy for each probe; 2 mips for rough specular. Mips are a
   box average in octahedral space; do not use hardware mip generation on the atlas because
   probes are adjacent in the atlas and hardware mips would bleed across probes.

### 8.6 Temporal and relocation rules

Per probe:

- **History validity**: reset if camera cut, grid origin jumps more than one cell, lighting
  change flag is set, or the probe was relocated. This mirrors the reference engine's reset
  conditions (`G:LumenScreenProbeGather.cpp:2442-2460`,
  `G:LumenRadianceCache.cpp:1322-1325`).
- **Hysteresis**: `newWeight = 1 / (1 + min(age, 8))`; clamp old radiance to the min/max of the
  8 spatial neighbors before blending. This is the same idea as the reference full-resolution
  clamp (`S:LumenScreenProbeGatherTemporal.usf:174-203`) but applied per probe.
- **Fast reaction**: if the probe's depth moments change by more than 20% or the probe is
  within 4 m of the camera, use a minimum newWeight of 0.25. This is the probe-space analogue of
  fast-update mode (`S:LumenScreenProbeGatherTemporal.usf:490-501`).
- **Relocation hysteresis**: only relocate if the probe has age > 8 and the surface-position
  error > `0.25 * cellSize`; cap the move to `0.4 * cellSize` per frame. Never relocate a probe
  that was used in the last 2 frames.
- **Invalid probes**: if a probe's cell has no surface (sky), keep it valid but mark sky-only;
  interpolation uses the sky radiance and does not apply Chebyshev occlusion.
- **Retention**: unused probes stay allocated for 16 frames before becoming free; this avoids
  thrash at screen edges. The reference engine uses 8 (`G:LumenScreenProbeGather.cpp:671-676`);
  16 is safer for our lower update rate.

### 8.7 Pixel integration

At full or half resolution, for each pixel:

1. Compute the fractional probe coordinate from world position / cell size, minus 0.5.
2. Fetch the 8 surrounding probes through the grid map.
3. For each valid probe:
   - **normal weight**: wrap shading `((dot(pixelToProbe, N)/|pixelToProbe|)+1)/2`, squared
     plus 0.2 (same idea as `S:LumenIrradianceFieldInterpolation.ush:102-105`);
   - **Chebyshev weight** from the probe's mean/mean-square depth along the direction from the
     probe to the pixel, with a floor of 0.05 and a weight crush below 0.2;
   - **trilinear weight** from the fractional coordinate;
   - multiply by the probe's validity.
4. Accumulate `sqrt(irradiance)` (or radiance) and divide by total weight; square the result.
   The sqrt-space blend is a cheap variance reduction used by the reference engine
   (`S:LumenIrradianceFieldInterpolation.ush:150-155`).
5. If total weight is too low, fall back to the existing IBL/SH ambient; never return black.
6. Apply the material's diffuse albedo/`1/π` and the AO/multi-bounce term.
7. Rough specular: sample the radiance atlas along the reflection vector at a mip derived from
   roughness; fall back to diffuse when roughness is above the material's threshold. This
   mirrors the reference split (`S:LumenScreenProbeGather.usf:1504-1564`).

The pixel pass writes `Rgba16Float` diffuse and rough-specular targets, which the existing
deferred composite already consumes (`engine/renderer/src/DeferredLighting.cpp:200`).

### 8.8 Pass order in FrameGraph v2

```
[GBuffer] (existing)
  -> glint_mark_probes       (compute; reads depth/normal, writes grid map/records)
  -> glint_allocate          (compute; reads map, writes free list/slots)
  -> glint_trace_screen      (compute; reads previous depth/color, writes ray hits)
  -> glint_trace_world       (compute; reads static BVH, writes ray hits)
  -> glint_resolve_sky       (compute; fills misses, no storage image write conflict)
  -> glint_filter_spatial    (compute; reads/writes radiance+depth atlases)
  -> glint_filter_temporal   (compute; blends history; writes final atlases)
  -> glint_border_mips       (compute; writes final atlas + mips)
  -> glint_integrate         (compute; reads final atlases, writes GI targets)
  -> [deferred composite] (existing)
```

FrameGraph owns the transient textures; `GlintProbeSystem` owns the persistent probe record,
grid map, free list, and indirect buffers. Declare `add_pass_dependency` for the indirect-buffer
producer/consumer pairs (`FrameGraph.h:87-89`).

### 8.9 Budgets and gates

| Gate | Target | Measurement |
|---|---:|---|
| Probe trace pass | ≤ 0.6 ms at 720p on UHD | GPU timestamp around `glint_trace_*` |
| Probe filter + mips | ≤ 0.4 ms | timestamps |
| Pixel integrate | ≤ 0.5 ms | timestamps |
| Total GI added | ≤ 1.5 ms | frame time delta vs. IBL-only |
| Memory | ≤ 32 MB | allocation counters |
| Stability | no visible probe flicker over 300 frames | 300-frame capture, per-pixel temporal variance |
| Leakage | courtyard interior wall leak < 5% of reference | reference render diff |
| Quality | bounce lighting within 10% of reference | image diff on courtyard |

If the budget is missed, scale in this order: 64 → 32 rays/probe, 8×8 → 6×6 octahedron, half-res
integration, 2,048 → 1,024 slots, 32×16×32 → 24×12×24 grid.

### 8.10 Fallback and capability gates

- If `DeviceCapabilities::compute` or `storage_image` is false, skip Glint and use the existing
  IBL/SH ambient path. The deferred renderer already warns when compute/storage images are
  missing (`engine/renderer/src/GBuffer.cpp:58-60`).
- If the static BVH is unavailable, run screen trace + sky only and mark world-trace quality as
  reduced. The gate for L1 requires the BVH; the fallback is for non-reference hardware.
- If `Rg11b10Float` is not filterable on a target, use `Rgba16Float` for the radiance atlas; the
  memory budget doubles but the algorithm is unchanged.
- Keep a debug view that outputs probe irradiance, hit distance, relocation offset, and age.
  This is required to diagnose leakage and flicker.

### 8.11 Test plan

CPU/reference tests (no GPU needed):

1. Octahedral encode/decode round-trip: max angular error < 0.5° for 8×8 and 16×16.
2. Octahedral border wrap: every border texel equals its wrapped interior texel.
3. Grid map: world position → cell → atlas slot is bijective for allocated cells and stable
   under a one-cell camera move.
4. Relocation: average-position estimate, clamp to 0.4 cell, deterministic for a fixed input.
5. Chebyshev weight: monotonic in distance; equals 1 when the sample is in front of the mean;
   floor 0.05.
6. Temporal: hysteresis converges to a constant input in `1/newWeight` frames; a step input
   never overshoots the neighborhood min/max.
7. Budget: priority selection never exceeds the cost budget; bucket 0 is all-or-downsampled.

GPU/golden tests:

1. A single lit wall + floor: probe irradiance matches an analytic cosine integral within 5%.
2. Courtyard: 300-frame camera orbit, no probe popping, SSIM vs. reference ≥ 0.98.
3. Wall-leak test: a 1 m thick wall, interior probe irradiance not affected by the exterior light
   by more than 5%.
4. Screen trace on/off: if screen trace is disabled, quality drops but there is no black.
5. Capability gate: force `compute=false`, renderer still runs and logs the fallback.

### 8.12 Milestones

| Step | Deliverable | Exit criterion |
|---|---|---|
| P0 | Octahedral math, grid map, probe records, CPU tests | tests pass; no GPU dependency |
| P1 | Mark + allocate + screen trace + sky, single grid | GI visible; no flicker; ≤ 0.6 ms trace |
| P2 | Static BVH world trace | off-screen bounce; courtyard quality within 20% |
| P3 | Spatial/temporal filter + relocation | within 10%; leak < 5% |
| P4 | Pixel integrate + rough specular | deferred composite wired; no black pixels |
| P5 | Budget/scalability + golden tests | all gates; fallback verified |
| P6 (optional) | Screen probes on top of world cache | higher near-field quality; no regression |

P6 is optional and should be judged by the same 10% gate, not by feature parity. The reference
engine's screen probes exist because its world cache is too coarse for near-field detail; our
world grid may be sufficient for the L1 target.

---

## 9. Public references for Room B

Room B must implement from these plus this spec, not from the reference engine source.

1. M. Majercik, J.-P. Guertin, D. Nowrouzezahrai, M. McGuire, "Dynamic Diffuse Global
   Illumination with Ray-Traced Irradiance Fields," *JCGT* 8(2), 2019. Probe grid, octahedral
   radiance/depth, Chebyshev visibility, hysteresis, relocation.
2. Z. H. Cigolle, S. Donow, D. Evenson, C. Elastic, M. Mara, M. McGuire, "A Survey of Efficient
   Representations for Octahedral Spherical Maps," *JCGT* 3(1), 2014. Octahedral mapping and
   border handling.
3. R. Ramamoorthi, P. Hanrahan, "An Efficient Representation for Irradiance Environment Maps,"
   *SIGGRAPH* 2001. SH3 irradiance.
4. E. Heitz, "Sampling the GGX Distribution of Visible Normals," *JCGT* 7(4), 2018, and
   blue-noise mask literature (Heitz et al., "Distributed Ray Tracing Through
   Microfacet-Based Visibility," 2019). Ray direction jitter and rough-specular sampling.
5. C. Wyman, "Hierarchical Z-Buffer Visibility," 2005-era Hi-Z tracing; any public Hi-Z
   ray-march reference. Screen trace backend.
6. T. Akenine-Möller et al., *Real-Time Rendering*, 4th ed., ch. 11 (global illumination) and
   ch. 20 (efficient shading). Background and terminology.
7. P. Djeu, "Chebyshev's Inequality" note (public renderer blog). Chebyshev visibility weight.

No reference-engine code, shader, header, or comment may be consulted by Room B.

---

## 10. Open questions for the implementer

1. Can the existing shadow/BVH build produce a static-scene BVH in a storage buffer without a
   new cook step, or is a separate cook export required?
2. Is `Rg11b10Float` filterable on the Intel UHD Vulkan path? If not, the radiance atlas must be
   `Rgba16Float` from day one.
3. Does the existing deferred composite expect separate diffuse and rough-specular targets, or
   can one `Rgba16Float` target carry both? The reference path uses separate targets
   (`G:LumenScreenProbeGather.cpp:2762-2765`), but our composite is ours to define.
4. Should probe integration run at full or half resolution for the first gate? The reference
   engine supports a 1×/2× integrate downsample with a jittered reconstruction
   (`G:LumenScreenProbeGather.cpp:348-353`, `:2711-2721`); half-res is the safer first target.
5. What is the actual UHD ray budget for a 64-ray BVH trace? Measure before fixing 256
   probes/frame.
