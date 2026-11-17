---
title: "Lamina: layered materials (S1)"
---
# Lamina: layered materials (S1)

Status: implemented on the `lamina` lane. Owner: renderer/materials lane. Last updated:
2026-11-02.

Scope: a bounded layered-material model for the deferred path. Up to four slabs, per-boundary
blend operators (linear blend, add, thin film), per-slab coverage, a Charlie sheen lobe, clearcoat,
anisotropy and thin-surface transmission, and an energy-conserving composite. The existing
single-layer `Material` path is the default and is bit-for-bit unchanged when no layered material
is present. The extended BSDF equations, ranges and energy measurements live in
`docs/material-lobes.md`. The closure-authoring extension (up to four weighted
`diffuse`/`specular`/`transmission`/`clearcoat`/`custom` closures, energy-conserving combine,
`.whalematerial` v2 and the graph node) is documented in `docs/lamina-closures.md`.

Naming: `docs/design/naming.md` assigns **Lamina** to this capability. The feature, the CLI flag
(`--lamina`, `--lamina-debug`) and this file use it; engine types and shaders use
`LayeredMaterial`, `LayeredSlab` and `layered_compose`.

No engine source was copied. The implementation was written from the behaviour notes in the
"Sources read" table and from standard thin-film optics (Airy summation) and vertical-layering
coverage algebra.

## 1. Data model

CPU: `engine/renderer/include/whale/renderer/LayeredMaterial.h`

```
LayeredMaterial
  slab_count   1..4
  slabs[4]     LayeredSlab
  coverage_mask  bool  (GBuffer albedo alpha multiplies slabs 1..N)
LayeredSlab
  base_color, normal (world), roughness, metallic, emissive
  thickness (cm), ior, coverage (0..1)
  fuzz, fuzz_color, fuzz_roughness        (sheen weight, tint, roughness)
  clearcoat, clearcoat_roughness, coat_ior (0 = absent -> 0.04), coat_normal_blend
  anisotropy (-1..1), transmission (0..1)
  thin_film_nm, thin_film_ior
  blend        LinearBlend | Add | ThinFilm
```

GPU: a std430 record, 528 B, uploaded once per scene into a storage buffer:

| Offset | Field | Contents |
|---|---|---|
| 0 | `header` | x slab count, y material id, z coverage-mask flag, w reserved |
| 16 | `slabs[0].base_roughness` | rgb base color, a roughness |
| 32 | `slabs[i].normal_metallic` | xyz world normal, a metallic |
| 48 | `slabs[i].emissive_thickness` | rgb emissive, a thickness (cm) |
| 64 | `slabs[i].coverage_ior_fuzz` | x coverage, y ior, z sheen, w sheen roughness |
| 80 | `slabs[i].fuzz_color_thin` | rgb sheen tint, a thin-film thickness (nm) |
| 96 | `slabs[i].thin_params` | x thin-film ior, y blend mode, z coat normal blend, w reserved |
| 112 | `slabs[i].lobe_params` | x clearcoat, y clearcoat roughness, z anisotropy, w transmission |
| 128 | `slabs[i].reserved` | x coat IOR (0 = not authored -> 0.04), yzw reserved; keeps the stride a power of two |

Each slab is 128 B, so the four-slab record is 16 + 4 x 128 = 528 B.
`LayeredMaterialLibrary` reserves index 0 as an all-zero record, so material id 0 means
"single-layer PBR" and ids are 1..127. The buffer is at most 128 x 528 B = 66 KB.

## 2. Evaluation

The composite is evaluated once per shaded pixel for one view direction. The CPU reference
(`evaluate_layered_material`) and the shader (`layered_compose` in
`shaders/glsl/include/layered.glsl`) perform the same operations in the same order.

### 2.1 Slab parameters

For slab `i`:

```
diffuse_i = clamp01(base_color_i)
F0_i      = clamp01(mix(0.04, diffuse_i, metallic_i))
rough_i   = clamp_roughness(roughness_i)
sheen_i   = clamp01(fuzz)
tint_i    = clamp01(fuzz_color)
sheen_r_i = clamp_roughness(fuzz_roughness)
```

`fuzz*` is now the sheen lobe's weight, tint and roughness. It is no longer folded into F0 or the
base roughness, so a zero-weight slab is unchanged but a sheen slab gets a separate Charlie lobe.
Clearcoat, anisotropy and transmission fields are carried through the same composite and feed the
lobe evaluation described in `docs/material-lobes.md`.

### 2.2 Vertical layering (linear blend)

Layers stack from slab 0 (bottom) upwards. For a new top slab with coverage `ct` over a stack
with coverage `cb`:

```
total = ct + (1 - ct) * cb
w_top = ct / total
w_under = (1 - ct) * cb / total
coverage' = total
attribute' = w_top * attribute_top + w_under * attribute_under
```

`w_top + w_under = 1` whenever `total > 0`; `total = 0` produces a fully uncovered pixel.
Diffuse, F0, roughness, metallic, normal and emissive are all mixed with the same weights, so a
white stack reflects exactly as much as a white single layer. This is the uncorrelated-coverage
surface algebra also used by the reference implementation's vertical layering helper.

### 2.3 Add

Add is a bounded additive layer, not an unbounded sum:

```
denominator = max(1, ct + cb)
w_top = ct / denominator
w_under = cb / denominator
coverage' = min(1, ct + cb)
emissive' = emissive_under + emissive_top * ct
```

Reflectance attributes stay in [0, 1] by construction. Emissive is additive and is excluded from
the energy bound (it is a light source, not reflected energy).

### 2.4 Thin film

A `ThinFilm` slab replaces the top interface with a lossless dielectric film over the current
stack. The Airy reflectance is evaluated at three representative wavelengths (680, 550, 450 nm):

```
n2        = clamp(film_ior, 1.01, 3)
cos_t     = sqrt(max(1 - (1 - cos^2 theta_i) / n2^2, 0))
r12       = ((1 - n2) / (1 + n2))^2
n3        = (1 + sqrt(F0_under)) / (1 - sqrt(F0_under))
r23       = ((n2 - n3) / (n2 + n3))^2
phase     = 2*pi * 2*n2*d*cos_t / lambda
R(lambda) = (r12 + r23 + 2*sqrt(r12*r23)*cos(phase)) /
            (1 + r12*r23 + 2*sqrt(r12*r23)*cos(phase))
```

The under-layer is treated as an effective dielectric derived from its F0 (clamped to 0.95). The
film fades in over the first 20 nm so a zero-thickness film leaves the stack untouched. The
composite then applies:

```
R            = R_rgb * fade
T            = 1 - R
film_diffuse = under.diffuse * T * tint
film_F0      = R + T*T*under.F0 / (1 - R*under.F0)
```

and blends the film surface with the bare under-stack using the same `ct`/`cb` weights as 2.2.
`film_F0 <= 1` and `film_diffuse <= under.diffuse`, so the film cannot add reflected energy.

### 2.5 Energy bound

`layered_directional_albedo` evaluates

```
F  = Fresnel(F0, NoV)
kD = (1 - F) * (1 - metallic)
directional = diffuse * kD + F
```

per channel and returns the maximum. The white-furnace test asserts this stays <= 1 + 1e-4 for
1..4 slab stacks using every blend mode and grazing views.

Measured on the Intel UHD reference device: over the four white stacks (4x linear, 4x additive,
thin film, fuzz) and `cos(theta)` 0.05..1.0 the directional albedo range is
**[0.969341, 1.000000]**. The lower bound is conservative coverage/thin-film absorption, not
energy gain; no sample exceeds 1.0. The shader/CPU parity error for the same stacks is
`5.96e-08` (GPU `layered_eval.comp` vs `evaluate_layered_material`).

## 3. GPU integration

### 3.1 GBuffer

The GBuffer layout is unchanged (four color targets + depth). `gbuffer_material.a` is the 8-bit
flags byte:

| Bits | Meaning |
|---|---|
| 0 | `NoShadow` (R1 contract) |
| 1..7 | layered material id (0 = single-layer PBR) |

`gbuffer.frag` writes the packed byte from `MaterialUniforms::layered_index` (which reuses the
former `pad0` slot, so the 336-byte UBO and every permutation are unchanged). A material with
id 0 writes exactly the R1 byte.

`MaterialFlagLayeredCoverageMask` makes `gbuffer.frag` write a 3x3 UV checker coverage value into
`gbuffer_albedo.a`. The lighting pass reads it only when the record's mask flag is set and
multiplies the coverage of slabs 1..N. The base slab is never masked.

### 3.2 Lighting pass

`deferred_light.comp` gains set 7 binding 0: the layered-material storage buffer. When the frame
has no layered materials the pass binds a built-in zeroed record and ids are 0, so the shader
takes the original path. For layered pixels the pass:

1. reads the flags byte, extracts the id,
2. evaluates `layered_compose(id, N, V, mask)`,
3. replaces albedo, normal, roughness, metallic and F0,
4. adds the composite emissive after IBL (the single-layer deferred path still does not evaluate
   emissive, see `docs/deferred.md` section 4).

Ordering note: decals are applied to the GBuffer values before the layered composite. A layered
surface therefore replaces the decal result; per-slab decal DBuffers are out of scope for S1.

### 3.3 Debug view

`--lamina-debug` sets debug view 14 (12 is the Glint probe-validity view):

- left half: slab count as `count / 4` grey,
- right half: visible surface weights as `(top_weight, under_weight, coverage)`.

Both halves show live geometry, so the capture proves the layered branch and its weights.

### 3.4 Captures

1280x720, deterministic (hidden window, fixed 60 Hz step, no TAA/auto-exposure), 3 frames:

```
whale_pbr --deterministic --frames 3 --width 1280 --height 720 \
        --deferred --courtyard --dump-frame courtyard.png
whale_pbr --deterministic --frames 3 --width 1280 --height 720 \
        --deferred --courtyard --lamina --dump-frame courtyard-lamina.png
whale_pbr --deterministic --frames 3 --width 1280 --height 720 \
        --lamina --dump-frame lamina.png
whale_pbr --deterministic --frames 3 --width 1280 --height 720 \
        --lamina --lamina-debug --dump-frame lamina-debug.png
```

![Layered spheres](screenshots/lamina.png)

![Courtyard with the layered spheres](screenshots/lamina-courtyard.png)

![Lamina debug view 14](screenshots/lamina-debug.png)

Orientation: the historical row flip in `capture_to_image()` was fixed on `main`, so the images
above are direct `--dump-frame` output and match the window. `--deferred --courtyard` off-path
pixels are unchanged: the branch capture differs from `main` in 1 of 921,600 pixels with a max
channel delta of 1 (rounding in the 8-bit capture path).

The earlier crash in `lamina_sample_renders_layered_scene` was an out-of-bounds
`std::array<bool, 32>` index in the capture-diversity histogram (a 4-column stride was used for an
8x8 bucket grid, so bright pixels produced index 35). The test now uses a 64-entry array and a
`lamina_color_bucket_bounds` regression sweeps every 8-bit `(r, g)` pair.

## 4. Budgets

| Item | Budget |
|---|---|
| Slabs per material | 4 |
| Materials per frame | 127 |
| Packed record | 528 B |
| Per-scene buffer | <= 66 KB |
| Per-pixel work | up to 3 boundary evaluations, each ~50 ALU + 3 cos/sqrt for thin film; lobe evaluation adds one GGX, one Charlie and one Fresnel pair when the weights are non-zero |
| Descriptor sets | 8 (was 7); one extra storage-buffer set |
| GPU memory traffic | one 528 B record read per layered pixel |

The cost is bounded and independent of scene size. In the sample the layered branch is a small
fraction of the deferred lighting pass (four spheres at 1280x720); the pass remains dominated by
shadow sampling, point lights and IBL. The feature does not add a second fullscreen pass.

## 5. Intel UHD and fallbacks

- The feature is only available on the deferred path. `--lamina` implies `--deferred`; with
  `--toon` or `--strata` the sample keeps its existing scene and logs a warning.
- The shader uses one readonly std430 buffer, a fixed 4-iteration loop and scalar math. It does
  not require 16-bit storage, ray tracing or compute features beyond the ones the R1 deferred
  pass already uses.
- Thin film is an analytic three-wavelength approximation, not a spectral LUT. It needs no
  texture and no extra bandwidth, which keeps the UHD fallback cost low. The approximation is
  the fallback: there is no lower-quality branch that disables it, because it is already cheap.
- If a device cannot create the storage descriptor set or the deferred path, the sample fails
  the same way the existing R1 path does (`deferred rendering is not supported`). A frame with
  no layered materials is unaffected.

## 6. Default-path invariance

- `MaterialUniforms` size, offsets and every existing shader block are unchanged; only the
  meaning of the unused pad slot changed.
- With `layered_index == 0`, `gbuffer.frag` writes the R1 flags byte and the original albedo
  alpha, and `deferred_light.comp` skips the composite. The `--deferred --courtyard` capture is
  compared against the pre-lane baseline.
- The `--lamina` scene is separate; it does not alter the default PBR, toon or courtyard
  scenes.

## 7. Tests

| Test | Kind | What it proves |
|---|---|---|
| `layered_pack_layout_round_trip` | CPU | record size/offsets, id/count/mask packing, unpack round-trip |
| `layered_library_ids` | CPU | reserved id 0, 1-based ids, clear |
| `layered_three_layer_blend` | CPU | 3-layer weights, coverage arithmetic, partial coverage |
| `layered_white_furnace_energy` | CPU | directional albedo <= 1 + eps for 4 stacks and grazing views |
| `layered_thin_film_hue_monotonic` | CPU | interference peak moves monotonically with thickness, R in [0,1] |
| `layered_coverage_edge_cases` | CPU | mask 0, all-zero coverage, empty material, 4 slabs, count clamp |
| `layered_gbuffer_flags_packing` | CPU | id 0 reproduces the R1 byte; ids round-trip |
| `material_layered_slab_coat_ior_f0_parity` | CPU | slab coat IOR 1.5/1.8/absent/zero/invalid F0 parity, blend and pack round-trip |
| `material_layered_slab_coat_ior_layout` | CPU | coat IOR at `reserved.x` offset 112; 128-byte slab and 528-byte record unchanged |
| `layered_gpu_matches_cpu` | GPU | packed-buffer shader evaluation incl. slab coat F0 and coat lobe matches the CPU reference |
| `lamina_color_bucket_bounds` | CPU | capture histogram stays inside its 8x8 bucket array for every 8-bit r/g |
| `lamina_sample_renders_layered_scene` | GPU (sample) | `--lamina` and `--lamina-debug` render non-black scenes |

GPU tests skip cleanly when no Vulkan device is available.

## 8. Limitations

- Four slabs, one operator per boundary. No operator tree, no weight/horizontal/select operators,
  no per-slab tangent frames.
- Normals are authored in world space; the deferred GBuffer has no per-slab tangent basis.
- One composite lobe per pixel. A metal under a dielectric coat is approximated by weighted F0,
  not by two independently integrated lobes.
- Thin film uses an effective dielectric under-layer derived from F0. It has no conductor complex
  IOR, no dispersion, no absorption, and no rough-film scattering.
- Sheen, clearcoat, anisotropy and transmission are separate lobes after S1's material-lobes
  extension; see `docs/material-lobes.md` for their limits.
- No mean free path, subsurface scattering or rough refraction. Thickness is stored for future
  work; transmission is a thin-surface tint, not volumetric transport.
- Decals override the layered result instead of layering on top of each slab.
- Emissive is evaluated only for layered materials on the deferred path.
- The packed record id is limited to 7 bits by the GBuffer flags byte.

## 9. Sources read

Two-room split: room A read the licensed reference and wrote the behaviour notes below. Room B
(implementation) used only those notes and public optics/BRDF literature. No file from
`resources/` was modified.

| File:line | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Shared/SubstrateDefinitions.h:16-22` | Maximum closure count is 8 and maximum operator count is 15; The feature caps its own stack at 4 slabs for the UHD budget. |
| `resources/UnrealEngine/.../Shared/SubstrateDefinitions.h:46-47` | Material classification tiles are 8x8; The feature keeps the existing 8x8 deferred compute group. |
| `resources/UnrealEngine/.../Shared/SubstrateDefinitions.h:62-68` | Operator kinds are weight, vertical, horizontal, add, select and BSDF; S1 implements vertical layering, a bounded add and a BSDF-level thin-film modifier. |
| `resources/UnrealEngine/.../Shaders/Private/Substrate/Substrate.ush:250-324` | `FSubstrateBSDF` stores per-BSDF coverage, thickness, fuzz amount/color/roughness and a thin-film state bit; The feature keeps the same per-slab parameter set. |
| `resources/UnrealEngine/.../Substrate/Substrate.ush:1243-1281` | Operators carry summarised coverage, throughput and transmittance for vertical/horizontal layering; S1 uses the coverage fractions only and drops the throughput/refraction fields. |
| `resources/UnrealEngine/.../Substrate/Substrate.ush:2794-2897` | `SubstrateAdd`, `SubstrateHorizontalMixing` and `SubstrateVerticalLayering` construct operators by parent/child indices; S1 stores an ordered stack and one blend mode per boundary instead of a tree. |
| `resources/UnrealEngine/.../Substrate/Substrate.ush:3303-3325` | Vertical layering normalises layer parameters by coverage, adds the top thickness scaled by top coverage, and blends roughness/fuzz with a top-to-bottom factor; S1 keeps the normalised weights and stores thickness per slab without accumulating it. |
| `resources/UnrealEngine/.../Shaders/Private/ShadingCommon.ush:221-238` | Vertical layering with uncorrelated coverage: `TransmittanceTopAndBottom = Top*Bottom`, `SurfaceBottom = (1-Top)*Bottom`, `SurfaceTop = Top`, `Coverage = SurfaceTop + SurfaceBottom`; this is the exact algebra in section 2.2. |
| `resources/UnrealEngine/.../Shaders/Private/ThinFilmBSDF.ush:102-145` | Thin film is limited to the top layer under air, clamps the film IOR to 1..3, converts thickness from micrometres to a 0..10 um range, and fades the film index towards air as thickness approaches zero via `smoothstep(0, 0.03, Dinc)`; S1 reproduces the top-layer restriction, IOR clamp and the 20 nm fade. |
| `resources/UnrealEngine/.../Shaders/Private/Substrate/SubstrateDeferredLighting.ush:113-125` | Deferred lighting loops over closures, unpacks each BSDF, evaluates a shadow term that is independent of the closure and integrates per BSDF; S1 evaluates one composite function per pixel and reuses the existing single shadow term. |
| `resources/UnrealEngine/.../Shaders/Private/Substrate/SubstrateMaterialClassification.usf:143-196` | The reference splits pixels into simple/single/complex/special tile categories; S1 deliberately keeps one shader permutation and a data-dependent loop to avoid a classification pass on UHD. |
| `resources/UnrealEngine/.../Source/Runtime/Renderer/Private/Substrate/Substrate.cpp:105-168` | The reference exposes closure-count, tile and material-buffer allocation modes as render-thread CVars; S1 mirrors only the closure count limit and fixed 400 B record. |

Public references used for the implementation: the Airy summation for thin-film interference
(standard optics), the coverage algebra above, and the existing engine BRDF (`brdf.glsl`) and
vertical-layering notes. No reference code, names, formats or comments were copied.
