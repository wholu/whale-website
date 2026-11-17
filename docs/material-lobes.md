---
title: "Material lobes: clearcoat, sheen, anisotropy, thin transmission"
---
# Material lobes: clearcoat, sheen, anisotropy, thin transmission

Status: implemented on the `material-lobes` lane (lane 3 of

Scope: extend the Lambert + GGX material model with four energy-conserving lobes, expose them on
both the forward material UBO and the Lamina slab record, add feature-gated shader permutations,
and gate the result with a CPU white-furnace/reciprocity suite plus a CPU/GPU parity probe.

No reference source was copied. Equations were written from the behaviour notes in the
"Resources read" table and from standard microfacet literature. Forbidden feature names from
`docs/design/naming.md` are not used; the capability is called "material lobes".

## 1. Model and evaluation order

The base surface is unchanged Lambert + GGX:

```
r   = clamp_roughness(roughness)
a2  = r^4
D   = a2 / (pi * (NoH^2 (a2 - 1) + 1)^2)
Vis = 0.5 / (lambda_v + lambda_l)          // height-correlated Smith, / (4 NoL NoV)
F   = F_Schlick(F0, VoH)                    // f90 = saturate(50 * dot(F0, 0.33))
spec = D * Vis * F
kD  = (1 - F_Schlick(F0, NoV)) * (1 - metallic)
out = spec + kD * albedo / pi
```

A per-sample evaluation then applies, in order:

1. anisotropic replacement of the base specular term,
2. sheen lobe and its convex base attenuation,
3. clearcoat lobe and its Fresnel attenuation,
4. thin-surface transmission mix.

Every step is guarded by its weight. When all four weights are zero the function returns the
baseline value without executing any lobe arithmetic; `material_lobes_zero_weights_match_baseline`
asserts exact float equality against `evaluate_brdf_baseline()`.

### 1.1 Anisotropy

Perceptual roughness maps to two axis alphas (geometric mean preserved):

```
alpha = clamp_roughness(roughness)^2
a     = clamp(anisotropy, -1, 1)
ax    = max(alpha * sqrt(1 + a), 1e-4)
ay    = max(alpha * sqrt(1 - a), 1e-4)
```

The base GGX distribution and visibility are replaced by their anisotropic forms:

```
Q  = (ToH/ax)^2 + (BoH/ay)^2 + NoH^2
D  = 1 / (pi * ax * ay * Q^2)

lambda_v = NoL * length(ax*ToV, ay*BoV, NoV)
lambda_l = NoV * length(ax*ToL, ay*BoL, NoL)
Vis      = 0.5 / (lambda_v + lambda_l)
```

`T` is the interpolated mesh tangent in the forward path. The deferred GBuffer has no tangent, so
`brdf_tangent(N)` derives a stable orthonormal tangent from the normal; the anisotropy direction
is therefore not authorable on the deferred path yet. `a = 0` gives `ax = ay = alpha` and is
algebraically identical to the isotropic path.

### 1.2 Sheen (Charlie)

```
r_s   = clamp_roughness(sheen_roughness)
alpha_s = r_s^2
D_c   = (2 + 1/alpha_s) * (1 - NoH^2)^(alpha_s/2) / (2 pi)
V_n   = 1 / (4 * (NoL + NoV - NoL*NoV))
lobe  = sheen * tint * D_c * V_n

s     = sheen * max(tint.r, tint.g, tint.b)
out   = out * (1 - s) + lobe
```

The base loses exactly the tint-weighted budget the sheen lobe receives, so a white sheen cannot
add energy. `fuzz`, `fuzz_color` and `fuzz_roughness` in `LayeredSlab` are the weight, tint and
roughness of this lobe (S1 used them as an F0/roughness approximation instead).

### 1.3 Clearcoat

```
Nc     = normalize(lerp(N, coat_normal, coat_normal_blend))
ior    = authored coat IOR, or the exact default when the field is absent (sentinel 0)
F0c    = ((ior - 1) / (ior + 1))^2       // 0.04 for ior 1.5
Fc(u)  = F0c + (1 - F0c) (1 - u)^5
atten  = clearcoat * Fc(NoVc)
coat   = clearcoat * D_GGX(NoHc, clamp_roughness(clearcoat_roughness)^4)
                    * V_Kelemen(LoH) * Fc(VoH)

out    = out * (1 - atten) + coat
```

`V_Kelemen(LoH) = 0.25 / max(LoH^2, 1e-4)`. The coat Fresnel is evaluated at `VoH`, matching the
microfacet interface; the underlying stack is attenuated by the view Fresnel. The forward
`MaterialUniforms::clearcoat_ior` channel, the deferred closure path (`ClosureModel.cpp`
`closure_ior_f0`) and the Lamina slab record (`LayeredSlab::coat_ior`, packed into
`LayeredSlabGpu::reserved.x`) all use the same `((ior-1)/(ior+1))^2` conversion. An unauthored IOR
(the 0 sentinel) keeps the literal pre-lane `0.04` so existing captures stay byte-identical. The
slab path blends the per-slab F0 with the same coverage weights as `clearcoat` and
`clearcoat_roughness`, then `deferred_light.comp` feeds the result into both the coat attenuation
and the coat specular lobe. `coat_normal_blend = 0` is exactly the shading normal. The forward path
cannot author a separate coat normal map, so it passes `N`; Lamina slabs can use their authored
normal through the blend factor.

### 1.4 Thin-surface transmission

```
F0_t = ((ior - 1) / (ior + 1))^2
T    = transmission * (1 - Fc(F0_t, NoV))
out  = out * (1 - T) + tint * T / pi
```

`tint` is the clamped base color. The added term is a Lambertian BRDF, so the cosine-weighted
hemisphere integral of the transmitted term is exactly `T`; the earlier form without `/pi` leaked
3.06x energy in the first white-furnace run. At grazing incidence `Fc -> 1`, so `T -> 0` and the
surface returns to the reflected lobe. This is a thin-surface tint, not volumetric refraction: it
has no backlight transport, mean free path or rough refraction.

## 2. Parameter ranges

| Parameter | Range | Default | Notes |
|---|---|---|---|
| `clearcoat` | 0..1 | 0 | zero keeps the pre-lane base |
| `clearcoat_roughness` | 0.045..1 | 0.10 | clamped like the base roughness |
| `clearcoat_ior` | 1.0001..3 | 0 (absent -> 0.04) | 0 = not authored, exact pre-lane dielectric F0; authored values use `((ior-1)/(ior+1))^2`. Forward UBO, closure IOR and Lamina slab `coat_ior` share it |
| `coat_normal_blend` | 0..1 | 0 | 0 = shading normal, 1 = authored coat normal |
| `sheen` (`fuzz`) | 0..1 | 0 | zero keeps the pre-lane base |
| `sheen_tint` (`fuzz_color`) | 0..1 per channel | 0.5,0.5,0.5 (Lamina) / white (material) | also sets the base attenuation |
| `sheen_roughness` | 0.045..1 | 0.50 | |
| `anisotropy` | -1..1 | 0 | -1 = minor axis on the tangent, +1 = major axis on the tangent |
| `transmission` | 0..1 | 0 | thin-surface mix weight |
| `transmission_ior` | 1.0001..3 | 1.50 | values outside are clamped |

The forward UBO stores the sheen tint implicitly as `base_color` (the base color of the material);
Lamina stores an explicit per-slab tint. `MaterialUniforms::lobe_params` is
`(clearcoat, clearcoat_roughness, sheen, sheen_roughness)` and `lobe_params2` is
`(anisotropy, transmission, coat_normal_blend, transmission_ior)`.

## 3. Energy measurements

Method: deterministic hemisphere quadrature, 128 theta x 256 phi samples, cosine weighted, over
`cos(theta)` 0.02..1. Values are the maximum per-channel directional albedo found across the
roughness/view sweep. The gate tolerance is `1 + 2e-3` because the angular grid slightly
overestimates the sharpest peaks; the exact integrals are bounded by 1.

| Case | Max directional albedo |
|---|---|
| Base Lambert + GGX | 1.001525 |
| Clearcoat only (black base) | 0.374281 |
| Sheen only (black base) | 0.658697 |
| Anisotropic white metal, `a = +/-0.8` | 1.001615 |
| Thin transmission, full weight | 1.000074 |
| All four lobes, white furnace | 0.968020 |

Clearcoat Fresnel sweep (roughness 0.20): normal incidence 0.039667, grazing (`NoV = 0.05`)
0.170139, a 4.3x increase. `thin_transmission_fraction(1, 1.5, 0.01) = 0.0466`, so 95% of the
incident energy returns to reflection at that grazing angle.

The anisotropy quadrature uses `+/-0.8` rather than the exact `+/-1` extreme: at `a = 1`,
`ay = 1e-4` makes the distribution a sub-grid delta and a fixed angular grid aliases the peak.
The exact extremes are covered by the analytic D-lobe mirror test instead.

CPU/GPU parity on the Intel UHD reference device: **5.960e-08** max channel error over the lobe
case set (`material_lobes_gpu_matches_cpu`, shader `tests/shaders/material_lobes_eval.comp`).
Lamina composite parity is also **5.960e-08** (`layered_gpu_matches_cpu`), and its white-furnace
range remains **[0.969341, 1.000000]**.

## 4. Shader permutations

### 4.1 Feature bits

`MaterialFlags` (runtime UBO flags) and `ShaderPermutationBits` (PSO key):

| Bit | Material flag | Permutation bit | Meaning |
|---|---|---|---|
| 13 | `MaterialFlagClearcoat` | 5 `ShaderPermutationClearcoat` | clearcoat lobe authored |
| 14 | `MaterialFlagSheen` | 6 `ShaderPermutationSheen` | sheen lobe authored |
| 15 | `MaterialFlagAnisotropy` | 7 `ShaderPermutationAnisotropy` | anisotropy authored |
| 16 | `MaterialFlagTransmission` | 8 `ShaderPermutationTransmission` | transmission authored |

Bits 0-4 keep their pre-lane meanings (alpha mask, normal map, double sided, toon, skinned).
`uber_shader_permutation()` maps the four runtime flags to the four permutation bits, and
`test_material_permutation_bridge` sweeps all 2^17 flag words against the renderer.

### 4.2 Module matrix

The four lobe bits collapse into one `MATERIAL_LOBES` module family. `ShaderLibrary` selects:

```
fragment_index = (shader_key & 15) + ((shader_key & lobe_mask) != 0 ? 16 : 0)
```

| Module | Defines | Count |
|---|---|---|
| `pbr.0..15.frag.spv` | base bits only | 16 |
| `pbr.16..31.frag.spv` | base bits + `MATERIAL_LOBES=1` | 16 |
| `umbra/pbr.0..31.frag.spv` | same + `UMBRA=1` | 32 |
| `pbr_vtex.0..31.frag.spv` | same + `VIRTUAL_TEXTURE=1` | 32 |
| `deferred_light.comp.spv` | single module, data-gated lobes | 1 |
| `deferred_light_umbra.comp.spv` | same + `UMBRA=1` | 1 |

The full cartesian product would be 256 forward modules per family. Collapsing the four lobe bits
keeps the PSO count at 32 while the weights inside the module decide which lobes execute. A
material with no lobe flag uses modules 0-15, i.e. exactly the old code path.

### 4.3 Validation matrix

Every changed shader was validated with
`glslangValidator -V --target-env vulkan1.2 -I shaders/glsl/include`:

| Family | Variants | Result |
|---|---|---|
| `pbr.frag` | 32 (alpha/normal/double/toon x 2 lobe families) | pass |
| `umbra/pbr.frag` | 32 (`UMBRA=1`) | pass |
| `pbr_vtex.frag` | 32 (`VIRTUAL_TEXTURE=1`) | pass |
| `deferred_light.comp` | 2 (plain, `UMBRA=1`) | pass |
| `tests/shaders/layered_eval.comp` | 1 | pass |
| `tests/shaders/material_lobes_eval.comp` | 1 | pass |

**100/100 validations pass, 0 failures.** The layered evaluation shader also exercises the
shipping `layered.glsl`; the material-lobe parity shader includes the shipping `lobe.glsl` and
`brdf.glsl`.

## 5. Data plumbing

### 5.1 Forward material

The 432-byte `MaterialUniforms` block keeps every pre-existing offset. The lobe lane appended two
vec4s after `hair_params`; the clearcoat-IOR lane reuses the former pad slot:

| Offset | Field |
|---|---|
| 252 | `clearcoat_ior` (former `pad1`; 0 = absent, forward PBR reads it) |
| 352 | `hair_params` |
| 368 | `lobe_params` (clearcoat, clearcoat roughness, sheen, sheen roughness) |
| 384 | `lobe_params2` (anisotropy, transmission, coat normal blend, transmission IOR) |
| 400 | `texture_indices` (bindless tail, unchanged) |
| 416 | `bindless_params` (bindless tail, unchanged) |

The clearcoat IOR reuses the former pad slot between `layered_index` and `uv_transform`, so the
432-byte block and every later bindless offset are unchanged. `pbr.frag`, `gbuffer.frag` and
`face.frag` declare the same slot; only `pbr.frag` reads it. The lobe fields are only read when at
least one lobe flag is set, so a stale UBO value cannot change a default material.

### 5.2 Lamina slab record

`LayeredSlabGpu` grows from 6 to 8 vec4s (96 -> 128 B) and `LayeredMaterialGpu` from 400 to
528 B. `thin_params.z` carries the coat normal blend; the new `lobe_params` vec4 carries
clearcoat, clearcoat roughness, anisotropy and transmission; `reserved.x` carries the authored
coat IOR (0 = not authored -> exact 0.04), with `reserved.yzw` left zero. `LayeredComposite`
carries the same fields with the coverage blend weights, and `layered.glsl` mirrors the CPU mix.
`deferred_light.comp` feeds the composite into `evaluate_brdf_lobes` with a derived tangent and
uses the composed `clearcoat_f0` for both the coat attenuation and the coat specular lobe.

## 6. Default-path invariance

- A zero-weight material calls `evaluate_brdf_standard()`/`evaluate_brdf_baseline()` and the
  CPU test asserts exact equality with the pre-lane expression.
- Forward permutations 0-15 remain the old modules; no lobe code is selected.
- The deferred lighting module always includes `lobe.glsl` because layered materials share one
  pipeline, but the zero-weight branch is the same baseline call. The default deferred scene has
  no layered material, so its output is unchanged.
- Existing `MaterialUniforms` offsets and every shader block before offset 368 are unchanged.
  Existing Lamina test values with `fuzz == 0` are unchanged; `fuzz > 0` now drives the real
  sheen lobe instead of the old F0/roughness approximation.

## 7. Tests

| Test | Kind | What it proves |
|---|---|---|
| `material_lobes_zero_weights_match_baseline` | CPU | exact bit equality over a view/light grid |
| `material_lobes_white_furnace_energy` | CPU | <= 1 + 2e-3 per lobe and all four combined |
| `material_lobes_reciprocity_where_applicable` | CPU | base/aniso/sheen and bare coat lobe are reciprocal |
| `material_lobes_grazing_fresnel` | CPU | coat Fresnel rises at grazing; transmission returns to reflection |
| `material_lobes_anisotropy_axis_extremes` | CPU | tangent/bitangent mirror at +/-1, bounded energy at +/-0.8 |
| `material_lobes_thin_transmission_bounds` | CPU | fraction in [0,1], output in [0,1], 0.01-grazing bound |
| `material_lobes_degenerate_inputs_are_finite` | CPU | zero normal/tangent, roughness 0/1, IOR 100, no NaN |
| `material_lobes_clearcoat_ior_forward_deferred_parity` | CPU | 1.5 -> 0.04 and 1.8 -> 0.0816 in forward and deferred; absent IOR == 0.04 exactly |
| `material_lobes_forward_clearcoat_ior_layout` | CPU | UBO offset 252, 432-byte block, packed 1.8 round-trip |
| `material_layered_slab_coat_ior_f0_parity` | CPU | slab 1.5 -> 0.04 and 1.8 -> 0.0816; absent/zero/invalid == 0.04 exactly; coverage-weighted F0 blend; pack round-trip |
| `material_layered_slab_coat_ior_layout` | CPU | `LayeredSlabGpu::reserved.x` offset 112, 128-byte slab and 528-byte record unchanged |
| `layered_gpu_matches_cpu` | GPU | shipping `layered.glsl` + `lobe.glsl` slab F0 and coat lobe parity incl. IOR 1.5/1.8/absent/invalid |
| `material_lobes_permutation_bits` | CPU | flags and permutation bits stay disjoint from the base bits |
| `material_lobes_gpu_matches_cpu` | GPU | 5.96e-08 max channel error incl. coat IOR 1.5/1.8, skips without compute |
| `clearcoat_deferred_courtyard_validation_clean_1280x720` | GPU | 1280x720 `--courtyard --deferred --validation`, zero VUID |
| `clearcoat_forward_toon_fixture_validation_clean_1280x720` | GPU | 1280x720 `--toon --validation` forward fixture, zero VUID |

Command:

```
build\windows-x64\bin\whale_tests.exe --filter material
build\windows-x64\bin\whale_tests.exe --filter deferred
build\windows-x64\bin\whale_tests.exe --filter post
build\windows-x64\bin\whale_tests.exe --filter toon
build\windows-x64\bin\whale_tests.exe --filter lamina
build\windows-x64\bin\whale_tests.exe --filter layered
```

## 8. Captures

No sample CLI flag authors the forward lobe weights, so the forward clearcoat-IOR path is
exercised by `material_lobes_gpu_matches_cpu` (the shipping `lobe.glsl`/`pbr.frag` conversion) and
by the forward/toon validation fixture below. The deferred and forward captures are gated against
the pristine `38f80505` binary from `C:\Users\Niaow\whale\build\windows-x64\bin\whale_pbr.exe`:

```
whale_pbr --headless --courtyard --deferred --deterministic --frames 4 \
        --width 1280 --height 720 --validation --dump-frame deferred.png
whale_pbr --headless --toon --deterministic --frames 4 \
        --width 1280 --height 720 --validation --dump-frame toon.png
whale_pbr --headless --courtyard --deterministic --frames 4 \
        --width 640 --height 360 --validation --dump-frame forward.png
```

Results:

| Capture | Before vs after | Validation |
|---|---|---|
| `--courtyard --deferred` 1280x720 | byte-identical, SHA-256 `45AD199A210F017F148EF404A9D00E7EF17513FC092C16DEF0B22ED66097D538`, 0 differing bytes | 0 VUID, 0 `validation error` |
| `--toon` 1280x720 | byte-identical, SHA-256 `8A6C58F2...A1DBC`, 0 differing bytes | 0 VUID, 0 `validation error` |
| `--courtyard` forward 640x360 | byte-identical, SHA-256 `259351EF...39F4`, 0 differing bytes | 0 VUID, 0 `validation error` |

The 1280x720 deferred capture was re-run after the slab coat-IOR lane and still hashes to
`45AD199A...97D538`: the sample scene authors no slab coat IOR, so every slab takes the explicit
absent sentinel and keeps the exact 0.04 default. Authored slab IOR values are covered by the
CPU/GPU probes because no sample CLI flag authors one.

The 1280x720 deferred and toon captures are also automated as
`clearcoat_deferred_courtyard_validation_clean_1280x720` and
`clearcoat_forward_toon_fixture_validation_clean_1280x720`.

## 9. Limitations and risks

- The deferred path has no tangent frame; anisotropy direction is derived from the normal and is
  not authorable per material on that path.
- `MaterialUniforms::clearcoat_ior` and `LayeredSlab::coat_ior` are runtime authoring channels;
  the forward lobe and Lamina slab forms are not serialized in `.whalescene`/`.whalematerial`. The
  closure form serializes its per-closure IOR (`MaterialSerialization.cpp`) and drives the
  deferred path.
- IBL still uses the base split-sum diffuse/specular terms. The lobes affect direct lights only;
  a clearcoat is not added to the prefiltered reflection. This is a visual limitation, not an
  energy leak (the directional gate is direct-light).
- Thin transmission is a front-light tint. There is no backlight term, refraction vector, rough
  refraction or absorption. Real thin-surface transmission needs the forward transparent pass.
- The forward material has no separate coat normal map; `coat_normal_blend` therefore only moves
  between the shading normal and `N`. The TOON branch keeps its cel response and does not evaluate
  the four lobes; lobe flags are meaningful on the PBR permutations.
- Lobe feature bits collapse to one PSO family (32 modules per prefix, not 256). Per-lobe PSO
  granularity was traded for build time and UHD memory; the runtime weights still gate each lobe.
- `MaterialUniforms` and the Lamina record change size. The integrator must rebuild every shader
  and sample; shaders with shorter blocks remain valid.
- The exact `+/-1` anisotropy extreme is a delta-thin distribution; use `+/-0.8` for numerical
  integration and the analytic D test for the exact extreme.

## 10. Resources read

Two-room split: the reference was read for behaviour only. No file under `resources/` was
modified, staged or committed. Equations and identifiers are original.

| File:line | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/ShadingModels.ush:171-184` | Anisotropic specular uses remapped axis alphas, an anisotropic GGX D, anisotropic Smith visibility and Schlick F. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadingModels.ush:365-434` | Clearcoat is a second GGX lobe with hard-coded IOR 1.5 / F0 0.04, a roughness floor and a clearcoat weight. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli:79-82` | `iorToF0(transmittedIor, incidentIor) = ((transmittedIor - incidentIor)/(transmittedIor + incidentIor))^2`; the forward coat uses the incident-IOR-1.0 case and the same `ior_f0`/`closure_ior_f0` conversion. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:93-99` | The clearcoat F0 helper is documented as the IOR 1.5 approximation (`iorTof0(f0ToIor(f0), 1.5)`), i.e. 0.04 is the default coat IOR rather than an arbitrary constant. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:206-218` | Clearcoat uses `Fr = mix(0.04, 1.0, cLdotH5) * clearcoat`, `D_GGX`, `V_Kelemen` and `1 - Fr` attenuation; the Whale lobe keeps the same shape with F0 from the authored IOR. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadingModels.ush:493-568` | Clearcoat refraction is carried through dot products; the bottom lobe is tinted by a transmission term and lerped by the clearcoat weight. |
| `resources/UnrealEngine/Engine/Shaders/Private/BRDF.ush:319-332` | Anisotropic GGX distribution uses `a2 = ax*ay` and the axis-projected half-vector. |
| `resources/UnrealEngine/Engine/Shaders/Private/BRDF.ush:390-395` | Anisotropic Smith visibility uses `length(ax*ToV, ay*BoV, NoV)` per axis. |
| `resources/UnrealEngine/Engine/Shaders/Private/BRDF.ush:550-575` | Anisotropy maps to `ax = Alpha*(1+A)`, `ay = Alpha*(1-A)` (and a sqrt variant), clamped to [-1,1]. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:61-74` | Anisotropic D/V formulation with axis projections and `1/pi` normalization. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:206-218` | Clearcoat uses `D_GGX`, `V_Kelemen`, a Schlick Fresnel and a `1 - Fr` attenuation on the base. |
| `resources/godot/servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl:268-292` | Anisotropy aspect remap and clearcoat attenuation applied to the base specular. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli:19-31` | Anisotropic GGX distribution form. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli:33-40` | Charlie sheen distribution with `invAlpha = 1/roughness` and `(2 + invAlpha)` prefactor. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli:56-77` | Anisotropic Smith visibility and the Neubelt visibility used with Charlie. |
| `resources/WickedEngine/WickedEngine/shaders/brdf.hlsli:156-204` | Lobe order: sheen adds `D*V`, clearcoat attenuates base and adds its GGX, and diffuse is scaled by the same coat Fresnel. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/PBR/Microfacet/Brdf.azsli:110-149` | Anisotropic D/V and the `D*G*F` composition. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/PBR/Microfacet/Brdf.azsli:151-185` | Clearcoat lobe plus `specular * (1 - clearCoatF) + clearCoatSpecular`. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/ShaderLib/Atom/Features/PBR/Surfaces/ClearCoatSurfaceData.azsli:13-26` | Coat surface data is factor + roughness + normal; The feature keeps the same three inputs with a normal blend. |
