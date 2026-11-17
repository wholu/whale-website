---
title: "Visage face depth: morphs, correctives, shading and LOD"
---
# Visage face depth: morphs, correctives, shading and LOD

This lane raises the existing Visage facial path from basic blendshape playback
to a production-shaped facial system. It extends `engine/visage` and the single
existing face shader path (`shaders/glsl/face.vert` / `face.frag` /
`include/face.glsl`); there is no second facial pipeline, no new expression
registry, and no vendor rig name or asset format.

## 0. Status

| Area | Delivered in this lane |
|---|---|
| Morph targets | Sparse named weight sets, plus the existing dense target set |
| Correctives | Single-driver, pair-combination and in-between activation modes |
| Active budget | Deterministic ranking, target cap and delta-op cap per frame |
| Skin | Thickness-aware analytic subsurface approximation, energy bounded to 1 |
| Eye | Thin corneal lens: refracted iris offset + Fresnel corneal rim |
| Teeth / lip | Separate enamel + dentine translucency and a glossier lip surface |
| Hair | Anisotropy parameter on the two-lobe strand highlight; bounded backlit term |
| LOD | Screen-error rule, hysteresis, bounded morph cost, hair card stride |
| Frame solve | Correctives and LOD solved to a fixed point; no one-frame mask lag |
| Budget report | `dropped_targets` surfaced in the demo log and debug panel |
| Parity | Shipping `face.glsl`, including the composed `face_*_lighting` entry points, compiled into a compute probe and compared to a CPU mirror |
| Low quality | `refraction = 0` removes the corneal term; `secondary = 0` removes the second hair lobe |
| Capture | `docs/screenshots/visage-face-depth.png` and `visage-face-depth-low.png`, 1280x720, validation on |

## 1. Morph system

### 1.1 Sparse weight sets

`anim::MorphWeightSet` is a named list of `{target, weight}` pairs.
`apply_morph_weight_set()` applies it into a dense weight buffer with
`Override` or `Additive` combine semantics. Keys are processed in stored order,
so duplicate keys are deterministic; validation rejects duplicate target
indices and names outside the target count. The existing dense
`FaceWeights` / `MorphSet` path is unchanged: presets, procedural layers and
user overrides still resolve to registry order first.

### 1.2 Correctives and in-betweens

`anim::MorphCorrective` writes an additive delta into `output_target`, driven by
one or two sanitized base weights:

| Mode | Activation | Use |
|---|---|---|
| `Single` | smoothstep band around `threshold_a` on driver A | classic thresholded corrective |
| `Pair` | `activation(A) * activation(B)` | shape that only exists when two drivers overlap |
| `Between` | `4*t*(1-t)` on driver A | in-between inserted halfway through a ramp |

Rules:

- Base weights are sanitized to `[0, max]` first; non-finite weights read zero.
- All correctives read only the sanitized *base* array, never the partially
  updated output. Evaluation order is declaration order, so the result is
  deterministic and independent of any hash/container order.
- A corrective is skipped when its output target or its `lod_mask` is inactive
  at the current LOD.
- The final value is clamped once; statistics count activations and clamps.
- Negative/non-finite scales read as zero.

The demo authors four correctives:

| Corrective | Mode | Output | Drivers | Scale |
|---|---|---|---|---|
| `lip_press` | Pair | `lip_upper_down` | `lip_upper_down` + `lip_lower_up` | 0.25 |
| `smile_cheek` | Pair | `cheek_raise_L` | `cheek_raise_L` + `lip_corner_pull_L` | 0.20 |
| `jaw_in_between` | Between | `lip_lower_down` | `jaw_open` | 0.18 |
| `squint_brow` | Pair | `eyelid_squint_L` | `eyelid_squint_L` + `brow_down_L` | 0.15 |

### 1.3 Bounded active-target budget

`select_active_morphs()` builds the frame's active set:

1. Keep targets active at the LOD, with a finite weight above
   `kMorphEpsilon = 1e-5`.
2. Rank by descending `|weight|`, then ascending target index for ties.
3. Take candidates while `count < max_active_targets` and the accumulated
   `delta_ops` (3 channels per delta) fits `max_delta_ops`.
4. Store the selected targets in **ascending target index** order.

Step 4 is the determinism contract: accumulation order never depends on the
ranking pass, so a budgeted apply produces the same float result as a full apply
for that selected subset. `MorphActiveSet` reports dropped targets and cost.
`apply_morphs_selected()` applies exactly that set and uses the same finite
checks and re-orthonormalization as `apply_morphs()`.

## 2. Face shading

All CPU mirrors live in `engine/renderer/include/whale/renderer/FaceShading.h`;
the GPU functions are in `shaders/glsl/include/face.glsl`. Both files must change
together.

### 2.1 Skin subsurface approximation

The skin path is analytic, not a diffusion solve:

```
wrap          = saturate((NoL + 0.35) / 1.35)
scatter       = min(saturate(scatter * (1-NoL)^2 / (1 + 2*curvature)), 0.5)
transmission  = min(saturate(scatter * 0.35 * max(-NoL,0) * exp(-3*thickness)), 0.35)
energy        = saturate(wrap + scatter + transmission)
```

`thickness` 0 is a thin lip/ear edge; 1 is a thick cheek. `scatter` is tinted
red; transmission is tinted orange. The three terms are added to albedo before
the light colour, so diffuse energy never exceeds 1. The shader call uses
`curvature = 0.45` and `scatter = 0.30`; the per-material `skin_thickness` is
0.55 for the face and 0.25 for the tongue.

### 2.2 Eye thin-lens approximation

The eye keeps the existing sclera/iris/limbal/pupil masks and adds a documented
corneal lens approximation:

```
lens_gain     = 0.12 * (0.70 + 0.60 * (cornea_ior - 1)) * refraction
iris_offset   = gaze * parallax * lens_gain * (1 - r^2)
cornea        = saturate(F0 + (1-F0)*(1-NoV)^5) * (0.30 + 0.70*iris) * refraction
F0            = ((cornea_ior-1)/(cornea_ior+1))^2
```

`cornea_ior` is clamped to `[1, 2]`, refraction to `[0, 1]`, and the result to
`[0, 1]`. This is not a traced refraction ray: it is a single tangent-plane
lens over the iris. The `refraction` factor gates both the lens offset and the
corneal Fresnel term, so low quality (`eye_params.w = 0`, `refraction = 0`)
removes parallax and the corneal rim together while keeping the
sclera/iris/limbal/pupil masks. The GPU probe and the CPU mirror assert that
`refraction = 0` produces `cornea == 0`.

### 2.3 Teeth and lip shading

Teeth (material flag `MaterialFlagTooth`, bit 17):

```
diffuse      = wrap(NoL, 0.30) * (0.86 + 0.14*coating)
translucency = min(saturate(translucency * 0.30 * max(-NoL,0)^2 * (1 - 0.5*coating)), 0.30)
enamel       = saturate(coating * saturate(NoL))
```

The shader adds a GGX highlight with `F0 = 0.045`, roughness `0.18`, weighted
by `enamel`. Lips (material flag `MaterialFlagLip`, bit 18) use wrap 0.45, a
narrow scatter (`curvature 0.20`) and a gloss weight
`saturate(gloss)*(0.35 + 0.65*NoL)` with roughness `0.30`.

Face-lane parameters are packed into the two otherwise-unused lobe vec4s:
`lobe_params = (cornea_ior, teeth_translucency, lip_scatter, hair_anisotropy)`,
`lobe_params2 = (skin_thickness, eye_refraction, hair_jitter, reserved)`.
`FaceMaterialParams::from_lobes()` / `write_lobes()` are the CPU mapping.

### 2.4 Hair anisotropy

The existing two-lobe Kajiya-Kay highlight now takes an anisotropy scalar:

```
exponent1 *= (1 + 0.35*anisotropy)
exponent2 *= (1 - 0.25*anisotropy)
primary    = lobe1*0.60*(1 - 0.25*a)
secondary  = lobe2*0.12*(1 + 0.10*a) * hair_params.y
value      = primary + secondary
```

Positive anisotropy tightens the strand highlight, negative widens it. The
composed `face_hair_lighting()` keeps the two lobes separate and applies
`hair_params.y` to the secondary lobe only, so `secondary = 0` removes the
wider shifted lobe exactly instead of dimming the primary lobe. The backlit
term is `saturate((-NoL)^2 * (0.45 + 0.55*NoV) * 0.35 * tint)`, bounded to 1.
Low quality uses `anisotropy = -0.35` and `secondary = 0`. This remains a strand
approximation, not a multiple-scattering hair model.

## 3. LOD

`engine/visage/include/whale/visage/FaceLod.h` is a pure CPU decision module.

### 3.1 Screen-error rule

```
pixels_per_world = screen_height / (2 * tan(vertical_fov/2) * distance)
projected_radius = bounds_radius * pixels_per_world
screen_error(lod) = geometry_error(lod) * pixels_per_world
```

The selector chooses the **coarsest** level whose projected error is below
`tolerance_px` (default 1.0 px). Default levels:

| LOD | geometry error (m) | morph targets | delta ops | hair stride |
|---|---|---|---|---|
| 0 | 0.0000 | 48 | 2,000,000 | 1 |
| 1 | 0.0012 | 32 | 1,000,000 | 1 |
| 2 | 0.0035 | 20 | 500,000 | 2 |
| 3 | 0.0090 | 12 | 250,000 | 3 |

### 3.2 Hysteresis and popping

Coarsening is accepted as soon as the rule asks for it. Refining back to a more
detailed level requires the current level's error to exceed
`tolerance_px * (1 + hysteresis)` (default 15% band). This pins the worst-case
screen-space geometry pop to

```
max_pop_px = tolerance_px * (1 + hysteresis) = 1.15 px
```

Tests assert `screen_error(picked_lod) <= max_pop_px()`.

### 3.3 Bounded morph update cost

Each level caps active morph targets and delta operations. If the frame's
non-zero target count exceeds the coarse level's cap, the selector steps toward
level 0 (which has the widest cap) instead of silently dropping expression
shapes. The decision reports `morph_cost_ops` and `budget_limited`. Above even the
level-0 cap the selector stops refining (level 0 is the widest cap, not an
unbounded one) and reports the shortfall in `dropped_targets`. The demo feeds
that cap into `select_active_morphs`, applies only the selected targets, and
uses `hair_card_stride` to thin the card list while always retaining the scalp
patch.

`dropped_targets` is surfaced on two paths: the debug panel prints
`MORPHS 14/48 DROP 0`, and the headless frame log prints
`morphs=14/48 dropped=0`. A test builds 64 active targets by hand and asserts
that the level-0 cap selects 48, reports `dropped_targets == 16` in both the
LOD decision and the active set, and keeps ascending target order.

### 3.4 Corrective/LOD ordering

Correctives carry their own `lod_mask`, so evaluating them with the previous
frame's level produced a one-frame mismatch: a corrective that only exists at
level 0 could be skipped for one frame after the selector had already refined.
`engine/visage/include/whale/visage/FaceFrame.h` solves the pair as a fixed point
in one frame:

1. Evaluate the correctives with the candidate level.
2. Count targets with a non-zero weight.
3. Run the screen-error/budget selector for that count.
4. If the selector picked another level, repeat from step 1.

Only the budget branch refines in reaction to the count, and refining can only
expose more masks, so the loop converges in at most `kFaceLodMaxLevels`
refinements. The final corrective pass is always evaluated at
`lod_decision.lod`, and `FaceMorphFrameStats::evaluated_lod` records that level.
The demo logs it as `corrective_lod=` beside `lod=`; a test drives both
directions (previous level 3 -> selected 0 and previous 0 -> selected 3) and
asserts the corrective output and `evaluated_lod` agree with the selected level
in the same call.

At the capture camera (0.75 m, 48 degree vertical FOV, 720 px, radius 0.175 m)
the projected face radius is about 189 px, level 0 is selected, and the measured
frame evaluates 14 active shapes out of 48 authored targets (the four
correctives add to the expression/override weights). The frame draws 11,164
triangles across 31 hair cards and reports `morph_ops = 242,046`.

## 4. CPU/GPU parity

- The CPU reference is `FaceShading.h` plus `FaceFrame.h`, `FaceLod.h` and the
  morph module.
- `tests/shaders/visage_face_probe.comp` includes the **shipping**
  `shaders/glsl/include/face.glsl` and evaluates the surface terms (skin, eye
  masks/catchlight/cornea, teeth, lip, hair lobes), the composed
  `face_skin_lighting`, `face_eye_lighting`, `face_teeth_lighting`,
  `face_lip_lighting` and `face_hair_lighting` entry points that `face.frag`
  calls, and a degenerate case whose GPU outputs must stay finite.
- The composed cases include the low-quality branches: `refraction = 0` and
  `hair_params.y = 0` (secondary lobe). The probe writes the cornea and the raw
  secondary lobe back so the test can assert `cornea == 0` and that the
  secondary switch changes the composed hair colour.
- `tests/unit/visage/test_face_depth.cpp` dispatches that compute shader through
  the real Vulkan device and compares every field against the CPU mirror.
  Tolerance is `2e-4` absolute; the measured maximum is printed by the test.
- The same file covers morph weight sets, corrective activation, budget
  determinism, LOD selection, corrective/LOD agreement, dropped-target
  reporting, parameter bounds and NaN guards without a GPU, so the headless
  configuration still exercises every rule.

## 5. Evidence

Tests (see the lane report for verbatim output):

```
whale_tests --filter visage
whale_tests --filter face
```

Capture:

```
whale_visage_demo --visage --visage-quality high --visage-expression smile \
    --visage-debug --headless --frames 120 --width 1280 --height 720 \
    --validation --dump-frame docs/screenshots/visage-face-depth.png
whale_visage_demo --visage --visage-quality low --visage-expression smile \
    --visage-debug --headless --frames 120 --width 1280 --height 720 \
    --validation --dump-frame docs/screenshots/visage-face-depth-low.png
```

Both runs print the same bounded frame:

```
face frame stats: lod=0 screen_error=0.000px morphs=14/48 dropped=0 budget=48
tris=11164 hair=31 correctives=4 corrective_lod=0 lod_solves=1 morph_ops=242046
```

The debug panel prints `LOD 0 MORPHS 14/48 DROP 0 TRIS 11164 HAIR 31`; the high
capture reads `QUALITY HIGH` and the low capture `QUALITY LOW`. Validation is
enabled in both runs and neither reports a VUID or validation error.
`--visage-quality auto` selects the low tier on the reference Intel UHD device,
so both evidence captures pin the tier explicitly.

## 6. Budgets

| Slice | Budget | Notes |
|---|---|---|
| Morph evaluation | <= 0.5 ms/frame | selected targets only; 2M delta-op cap at LOD 0 |
| Correctives | <= 0.05 ms/frame | four correctives, two driver reads each |
| LOD | < 10 us | pure scalar arithmetic |
| Hair | <= 0.05 ms | 31 cards, stable sort, stride applied after the sort |
| Memory | <= 10 MB | 48 x 5,763 vertices x 36 B deltas ~= 9.96 MB |

## 7. Limitations

- Correctives are weight-driven only; there is no wrinkle-map or tension solve.
- Skin is a bounded analytic approximation; no diffusion profile or light
  transport is evaluated.
- The eye lens is a tangent-plane approximation, not a refracted ray. The low
  tier multiplies the corneal term by `refraction`; it does not evaluate a
  cheaper lens model.
- Low-quality hair still evaluates the primary strand lobe and the backlit
  term; only the wider secondary lobe is removed.
- Hair LOD reduces card count, not strand geometry; strand cards are authored.
- The GPU probe includes the degenerate tangent/light/view case above;
  `face.frag`'s final non-finite colour replacement is still outside the probe.
- The demo character is procedural; the shape set is original and small.

## Resources read

Paths are relative to the repository root. These were read as capability
contracts only; no code, identifiers, serialized layouts or comments were
copied. See `docs/design/clean-room-policy.md` and `docs/design/naming.md`.

| Source | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Animation/MorphTarget.h:16-25` | A morph delta carries a position delta, a tangent-Z delta and a source vertex index; the source index is the sparse address. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/SkeletalMesh.h:2036-2038` | Morph targets are a mesh-owned array resolved by name; the registry is metadata over that array. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Engine/SkeletalMesh.h:1230-1250` | LOD streaming is a per-platform policy on the mesh, separate from morph weights. |
| `resources/UnrealEngine/Engine/Shaders/Private/HairBsdf.ush:40-53` | Backlit hair combines global and local scattering with an opaque-visibility term, and clamps roughness before shaping the highlight. |
| `resources/UnrealEngine/Engine/Shaders/Private/HairBsdf.ush:49-56` | The Gaussian lobe clamps its denominator at low roughness, so the specular evaluation cannot explode; our exponent growth and final saturate follow the same bounded-shape intent. |
| `resources/UnrealEngine/Engine/Shaders/Private/HairBsdf.ush:75-90` | Backlit is a bounded input rather than an unbounded multiplier, and the strand frame's N axis is the root direction. |
| `resources/UnrealEngine/Engine/Shaders/Private/HairShadingCommon.ush:23-27` | Hair transmittance carries an explicit backlit switch, which is the capability behind the demo's per-tier backlit term. |
| `resources/UnrealEngine/Engine/Shaders/Private/HairBsdf.ush:112-135` | Longitudinal/azimuthal lobes use shifted strand angles and roughness-scaled widths (read for the two-lobe contract). |
| `resources/UnrealEngine/Engine/Shaders/Private/HairShadingCommon.ush:27,44,115` | Backlit is a material switch and the strand tangent is the local Z axis of the hair frame. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Materials/Types/Eye.azsli:13-20` | Eye materials group separate iris and sclera base-color/normal/roughness inputs plus specular F0 and occlusion. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Materials/Types/Skin.azsli:17-22` | Skin materials group base color, roughness, specular F0, normal, occlusion and detail maps. |
| `resources/godot/scene/resources/mesh.cpp:234-282` | Blend-shape arrays and names are surface-level resources with a stable index/name mapping. |
| `resources/godot/scene/resources/material.cpp:48-62` | Material passes are chained explicitly; a face sub-material is a separate draw, not a shader permutation fork. |
| `docs/design/clean-room-policy.md:7-26` | Two-room split, no code copying, provenance log required. |
| `docs/design/naming.md:1-20` | Visage is the only allowed name for the facial rig/groom capability. |
| `docs/npr.md:67-81` | Existing hair/eye mode bits and the low-quality parallax gate that this lane extends. |
| `docs/material-lobes.md:175-231` | Material flag bit allocations and the constraint that new fields append; face lane reuses inert lobe vec4s instead. |
| `docs/visage.md:48-81,131-176` | Existing morph combination, LOD masks, eye parallax and groom-card contracts that this lane extends. |
