---
title: "Visage: facial rig and groom"
---
# Visage: facial rig and groom

Visage is the engine's facial-rig system: blendshape import and evaluation,
expression presets, deterministic procedural face motion, and a stylized
skin/eye/hair shading path. The implementation is self-authored; vendor engines
and rig formats are capability references only (see *Sources read*).

## 0. Status

Fourteen test cases cover the rig/morph, glTF import and shading paths (8
rig/morph, 2 glTF import, 4 shading), and the four face shader variants compile
with `glslangValidator`.

The face-depth lane adds sparse weight sets, combination correctives, a bounded
active-target set, a screen-error LOD rule, cornea/teeth/lip/hair terms and a
shipping-shader CPU/GPU parity probe. See `docs/visage-face-depth.md`.

## 1. Scope

| Area | Delivered |
|---|---|
| Morph targets | 48 named shapes, glTF import, validation, additive/override combine, per-target LOD masks |
| Expressions | 11 presets: neutral, smile, angry, sad, surprise, disgust, joy, focus, wink, kiss, smirk |
| Procedural | blink (jittered intervals, double-blink, per-eye delay), saccade, breath, deterministic viseme lip-flap |
| Skin | wrapped diffuse + pre-integrated red-shifted scatter + bounded GGX, order-independent energy bound |
| Eye | procedural sclera/iris/limbal ring/pupil, gaze parallax, catchlight; parallax fully disabled in low quality |
| Hair | groom cards with strand tangents, two-lobe anisotropic highlight, backlit term, back-to-front alpha sort, shadow coverage |
| Demo | `whale_visage_demo --visage`, `--visage-debug`, `--visage-expression NAME`, `--visage-quality`, `--visage-list`, headless PNG capture |

The registry is data-only and original: 8 regions (brow, eyelid, cheek, jaw,
lip, tongue, nose, ear) with engine-owned names. No vendor rig name, DNA file,
or ARKit naming table is used.

## 2. Module layout

```
engine/visage/include/whale/visage/Morph.h   deltas, weights, LOD, CPU apply, skin-space check
engine/visage/include/whale/visage/Face.h    shape registry, expressions, procedural layers, rig
engine/visage/src/Morph.cpp                validation/combination/application
engine/visage/src/Face.cpp                 presets, hash, blink/saccade/breath/viseme sampling
engine/renderer/include/whale/renderer/FaceShading.h   CPU mirror of the shader terms
shaders/glsl/include/face.glsl             GPU face shading helpers
shaders/glsl/face.vert, face.frag           face draw path (static/skinned, double-sided hair)
samples/visage/                            authoring + demo + debug panel
tests/unit/visage/                         weight/registry/timing/energy/LOD/NaN/import tests
```

`whale_visage` depends on `whale_core` and `whale_animation` (skeleton and stable
name hash) and has no graphics dependency. `whale_asset` consumes it for glTF
morph import; the renderer and sample consume the evaluated data.

## 3. Morph targets

A `MorphTarget` stores one `MorphDelta {position, normal, tangent}` per vertex
in `[vertex_offset, vertex_offset + deltas.size())`. This lets an importer
concatenate per-primitive target arrays without re-indexing deltas. The demo
uses a single range at offset zero.

### Import

glTF target names come from `mesh.target_names`; missing names become
`morph_<index>`. Default weights come from the mesh node, then the mesh, and
are sanitized to `[0,1]`. The importer enforces:

- `targets <= kMorphMaxTargets` (256) and a byte budget (256 MiB).
- name hash equals `hash_name(name)`; duplicate names are rejected.
- deltas are finite and inside `vertex_count`.
- per-primitive targets are concatenated into model space and transformed with
  the mesh node when the mesh is skinned.

### Combination and evaluation

- `Override` replaces the base value; `Additive` adds and clamps once.
- Short layers keep the base (override) or are a no-op (additive).
- Non-finite weights read as zero; results clamp to `[min,max]` (default 0..1).
- `apply_morphs` skips targets inactive at the LOD, weights at or below
  `kMorphEpsilon = 1e-5`, and non-finite deltas. A vertex that becomes
  non-finite is left untouched and counted in `MorphApplyStats`.
- Normals and tangents are re-orthonormalized after accumulation.
- Morphs are applied in model space **before** skinning; `skin_morph_vertices`
  is the CPU mirror used to test that ordering.

LOD masks are 8-bit. LOD 0 retains authored expression shapes; small detail
(tongue, ear) narrows to LOD 0-1 in the demo. Tests exercise LOD 0/1/2 and
verify that inactive targets contribute zero.

## 4. Expressions and rig order

Each preset is a list of `FaceKey {shape, weight}`. Keys are additive inside a
preset and clamped once. `evaluate_face_rig` is deterministic and independent
of allocation/hash order:

1. expression preset (additive keys, clamped);
2. procedural blink/breath/lip-flap (additive, clamped);
3. per-shape user overrides (replace);
4. final NaN sanitize and clamp to `[0,1]`.

This mirrors the reference animation contract where animation morph curves are
appended after designer/BP-driven curves rather than replacing them, and where
weights outside the epsilon are clamped and below-epsilon values are forced to
zero.

## 5. Procedural layers

All layers are pure functions of `(time, seed, params)`; there is no hidden
state, so resetting time or running the same frame twice is byte-identical.

### Blink

Eight hashed intervals form a loop. Each interval is
`base_interval + jitter * (hash01(seed, slot) * 2 - 1)`, floored at 0.35 s.
A blink is a smoothstep close (`close_time`), a short hold, and a smoothstep
open (`open_time`). A hashed double-blink may follow after `double_gap`.
The right eye has a small gain reduction and a delay.

### Saccade

Gaze target changes every `interval`; each target is hashed within
`[-yaw_amplitude, +yaw_amplitude]` / `[-pitch_amplitude, +pitch_amplitude]`.
Targets are eased with smoothstep across `transition`. The result drives the
eye-bone pose and the iris parallax uniform.

### Breath

A raised cosine over `period` drives nose flare, cheek raise, jaw open, and a
small head bob. All gains are additive and clamped.

### Lip-flap

A deterministic viseme track (A/E/I/O/U/M/F/L/W/N/R/T/H) is sampled with 35 ms
cross-fades. Each phoneme maps to at most four jaw/lip/tongue shapes with fixed
gains. The demo track is a placeholder word sequence; only timing and shape
coverage are contractual.

## 6. Eye shading

`eye_shading` works in eye-local tangent UV with the pupil at `(0.5, 0.5)`:

- `iris = 1 - smoothstep(iris_radius - 0.012, iris_radius + 0.012, r)`;
- `pupil = 1 - smoothstep(pupil_radius - 0.010, pupil_radius + 0.010, r)`;
- the limbal ring is a narrow band at the iris edge;
- sclera is `1 - iris`;
- parallax slides the iris center by `gaze * parallax * 0.12 * (0.70 + 0.60 * (cornea_ior - 1)) * refraction * (1 - r²)`;
- the catchlight is the bounded GGX lobe scaled to an artist-scale highlight,
  weighted toward the iris.

The face-depth lane adds the thin corneal lens described in
`docs/visage-face-depth.md` §2.2. The low-quality path sets `eye_params.w = 0`
and `refraction = 0`, disabling the parallax offset and the corneal Fresnel rim
together while keeping the iris, limbal ring, pupil, and catchlight.

## 7. Skin shading

Skin uses wrapped diffuse plus a pre-integrated scatter term:

```
wrap         = clamp((NoL + wrap) / (1 + wrap), 0, 1)
scatter      = min(clamp(scatter * (1 - saturate(NoL))² / (1 + 2*curvature), 0, 0.5), 0.5)
transmission = min(clamp(scatter * 0.35 * saturate(-NoL) * exp(-3*thickness), 0, 1), 0.35)
energy       = clamp(wrap + scatter + transmission, 0, 1)
```

The scatter is tinted toward red to suggest subsurface transport at the
terminator. The GGX highlight uses the same bounded distribution as the rest of
the toon path. The CPU mirror in `FaceShading.h` is asserted against the same
range in unit tests; the demo footer prints the sampled values.

## 8. Groom cards

Hair is 25 authored cards (bangs, side locks, back curtain), five segments each,
one submesh per card so the demo can sort them. Each vertex carries a strand
tangent and a card normal. The shader evaluates:

- a two-lobe Kajiya-Kay-style highlight along the shifted strand tangent;
- a backlit term when the light is behind the card;
- hemisphere ambient multiplied by `hair_shadow_opacity(coverage, opacity)`.

Cards are alpha blended, depth-tested, and **not** depth-written. They are
sorted back-to-front by squared distance from the camera (stable sort, farthest
first). Coverage/opacity and depth offsets follow the reference groom-card
contract: coverage is a per-texel scalar, and the depth offset shifts the card
sample behind the scalp.

## 9. Demo and capture

```
whale_visage_demo --visage --visage-expression smile --visage-debug --headless \
    --frames 120 --width 1280 --height 720 --dump-frame docs/screenshots/visage-smile.png
```

Interactive keys: Up/Down select a shape, Left/Right adjust, Shift accelerates,
`C` clears overrides, `[` `]` cycle expressions, `D` toggles the debug panel.
The panel lists all 48 shapes, their region color, the live weight bars, the
current expression, the quality tier, and the CPU energy readout.

Headless mode renders a fixed 60 Hz timeline into a persistent offscreen target
and writes a PNG through `golden::write_png` with the row flip handled once in
`capture_to_image`. Fixed seed/frame count is deterministic.

## 10. Budgets and fallback

Reference machine: Windows x64, Intel UHD (Vulkan 1.3), release build, 720p.

| Slice | Budget | Notes |
|---|---|---|
| Rig + morph CPU | <= 0.5 ms/frame | ~4.6k face vertices x 48 targets, sparse active weights |
| Hair sort | <= 0.05 ms | 25 cards, stable insertion-scale sort |
| Face draws | 4 opaque + 25 hair | panel/fill are debug-only |
| Memory | <= 8 MB | 48 x ~4.6k x 36 B deltas ~= 8 MB worst case before sparse authoring |
| Frame | 16.6 ms | full 720p face close-up |

Fallback: integrated/CPU devices select `--visage-quality low` automatically
(no iris parallax, single hair lobe). The morph path is CPU-only and independent
of ray tracing, mesh shaders, and 64-bit atomics.

## 11. Determinism and validation

- Same `(seed, time, expression, overrides)` produces the identical weight
  vector; tests compare bit-equal (`1e-6` tolerances only where float math is
  re-associated).
- Blink/saccade use SplitMix32; the sequence is part of the contract.
- No RNG, containers, or thread scheduling affect the output order.
- Vulkan validation is enabled by default in debug; the capture run must show
  zero VUID/errors.
- `resources/` is read-only and is never imported by the build or demo.

## 12. Limitations and deviations

- The demo face is procedurally authored, not a scanned/rigged character; the
  48 shapes are small local deformations designed to prove the pipeline.
- Eye refraction, corneal wet layer, advanced SSS diffusion, and groom
  simulation are out of scope for v1. Skin uses a bounded analytic scatter, not
  a diffusion profile.
- Hair depth sorting is per card, not per strand; alpha-to-coverage is not used.
- The expression set is anime-oriented and intentionally not a vendor naming
  clone. `neutral` shape offsets are reserved and zero in the demo rig.
- CPU morph evaluation uploads the full vertex stream; a GPU compute morph path
  is a follow-up, not a v1 requirement.

## Sources read

The following files were read as capability references. Paths are relative to
the repository root; vendor names appear only inside these citation paths, never
as feature, flag, module, or document names. No code, identifiers, formats, or
comments were copied.

| Source | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Components/SkeletalMeshComponent.cpp:2056-2084` | reset zeroes the full morph-weight buffer; override curves append into the active set |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Components/SkeletalMeshComponent.cpp:3471-3475` | animation morph curves append to existing designer-driven curves instead of replacing them |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Animation/AnimationRuntime.cpp:2735-2780` | weight buffer sized to target count, abs weight > epsilon, clamped to a max, below-epsilon forced to zero |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/Rendering/MorphTargetVertexInfoBuffers.h:23-25` | morph resources are initialized per LOD, with a position-error tolerance |
| `resources/UnrealEngine/Engine/Shaders/Private/HairStrands/HairCardsAttributeCommon.ush:133,147-151,161-163` | per-card depth offset, coverage scalar, and tangent attribute layout |
| `resources/UnrealEngine/Engine/Shaders/Private/HairStrands/HairStrandsMaterialCommon.ush:238-246` | strand tangent is rotated in tangent space before anisotropic lighting |
| `resources/UnrealEngine/Engine/Shaders/Private/HairStrands/HairStrandsDeepTransmittanceDualScattering.ush:40-53` | dual-scattering lobes and roughness bounds for a bounded hair highlight |
| `resources/UnrealEngine/Engine/Shaders/Private/DeferredShadingCommon.ush:444` | eye shading stores iris distance in a G-buffer channel |
| `resources/UnrealEngine/Engine/Shaders/Private/MaterialTemplate.ush:4869-4893` | iris mask/distance and iris-plane normal are the eye material contract |
| `resources/UnrealEngine/Engine/Shaders/Private/SubsurfaceProfileCommon.ush:82-105` | subsurface profile lookup: dual specular lobes, surface albedo, mean free path |
| `resources/UnrealEngine/Engine/Plugins/MetaHuman/MetaHumanCharacter/Source/MetaHumanCharacter/Public/MetaHumanCharacter.h:245-260` | face DNA import can report whether blendshapes are present |
| `resources/UnrealEngine/Engine/Plugins/Experimental/MetaHuman/MetaHumanCharacterUAF/Source/MetaHumanCharacterUAFEditor/Private/MetaHumanCharacterUAFEditorModule.cpp:207-216` | face mesh receives a post-process animation graph separate from the body |
| `resources/UnrealEngine/Engine/Plugins/MetaHuman/MetaHumanAnimator/Source/MetaHumanSpeech2Face/Private/Speech2FaceInternal.cpp:183-228` | generated blink curves are added into animation frames, not used as a separate pass |
| `resources/UnrealEngine/Engine/Plugins/MetaHuman/MetaHumanAnimationTools/Source/MetaHumanAnimationSerialization/Private/MetaHumanAnimationSerialization.cpp:32-85` | per-frame curve values and a sparse delta threshold |
| `resources/UnrealEngine/Engine/Plugins/Experimental/MetaHuman/MetaHumanRuntime/MetaHumanRuntime.uplugin:1-20` | the runtime plugin is a deprecated redirect with no runtime modules (no assembly code to copy) |
| `resources/UnrealEngine/Engine/Plugins/MetaHuman/MetaHumanCalibrationProcessing/Source/MetaHumanCalibrationCore/Private/Utils/MetaHumanCalibrationFrameResolver.cpp:20-46` | timecode-to-frame transform and duplicate-frame rejection (read for timing context, not used) |
| `resources/godot/scene/3d/mesh_instance_3d.cpp:177-181` | blend-shape value is stored per instance and forwarded to the render server |
| `resources/godot/scene/3d/mesh_instance_3d.cpp:608-617` | CPU blend-shape bake skips weights at or below 1e-4 |

`resources/UnrealEngine/Engine/Plugins/MetaHuman/MetaHumanRuntime`,
`MetaHumanAnimationTools`, `MetaHumanAnimator`, and
`MetaHumanCalibrationProcessing` were inspected for rig/anim/expression
contracts. The Experimental `MetaHumanRuntime` and `MetaHumanCharacterUAF`
directories were also inspected; the former contains only a redirect manifest.
