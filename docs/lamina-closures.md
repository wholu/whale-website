---
title: "Lamina closures: weighted closure authoring"
---
# Lamina closures: weighted closure authoring

Status: implemented. Owner: renderer/materials.
Last updated: 2026-11-06.

Scope: extend Lamina from the fixed layered-slab path to closure authoring. A material may
declare up to four weighted BSDF closures (`diffuse`, `specular`, `transmission`, `clearcoat`,
`custom`), each with a weight, base color, metallic, roughness, IOR/F0, normal, thickness and a
layer mask. The closures are normalized and combined with a documented Fresnel/transmission rule
so the reflected + transmitted budget cannot exceed the incident energy.

The existing single-layer PBR path is untouched. The S1 slab record layout, the `--deferred`
courtyard output, the forward/toon paths and the S1 `.whalematerial`-less scene path remain
byte-identical. The closure form is a second interpretation of the same 528-byte Lamina record
and the same deferred lighting pass; no second material pipeline or fullscreen pass was added.

Naming: `docs/design/naming.md` assigns **Lamina** to this capability. Types use `ClosureType`,
`MaterialClosure`, `ClosureMaterial` and `layered_closure_compose`; the docs and CLI use
"closure". No names or text were copied from the reference implementations.

## 1. Closure description

CPU: `engine/material/include/whale/material/ClosureModel.h`

```
ClosureMaterial
  closure_count   0..4              (0 = empty / single-layer fallback)
  closures[4]     MaterialClosure   (authored order is the deterministic evaluation order)
  coverage_mask   bool              (GBuffer albedo alpha masks closures 1..N)
MaterialClosure
  type            diffuse | specular | transmission | clearcoat | custom
  weight          0..1
  base_color      linear RGB
  metallic        0..1              (specular F0 = mix(0.04, base_color, metallic))
  roughness       0.045..1
  ior             1.0001..3         (transmission/clearcoat F0, dielectric specular)
  f0              linear RGB        (custom only; every other type derives F0)
  normal          world space       (zero = geometric normal)
  thickness       cm                (transmission attenuation metadata)
  layer_mask      0..1              (multiplies weight)
  emissive        linear RGB
```

The GPU interpretation reuses the S1 std430 slab stride:

| Slab vec4 | Closure field |
|---|---|
| `base_roughness` | rgb base color, a IOR |
| `normal_metallic` | xyz world normal, a metallic |
| `emissive_thickness` | rgb emissive, a thickness (cm) |
| `coverage_ior_fuzz` | x layer mask, y weight, z closure type, w roughness |
| `fuzz_color_thin` | rgb explicit F0 (custom), a reserved |
| `thin_params`, `lobe_params`, `reserved` | reserved |

`LayeredMaterialGpu::header.w` selects the form: `0` = S1 slabs, `1` = closures. Because the
record size and field offsets do not change, the sample uploads one buffer and the deferred pass
still reads one 528-byte record per layered pixel. Material ids remain 1..127 with id 0 reserved
for the single-layer path.

## 2. Combine rules

The CPU reference is `material::evaluate_closure_material`
(`engine/material/src/ClosureModel.cpp`). The GLSL twin is `layered_closure_compose`
(`shaders/glsl/include/layered.glsl`). Both execute the same operations in the same order.

### 2.1 Weight normalization

For closure `i`:

```
raw_i  = saturate(weight_i) * saturate(layer_mask_i)
if coverage_mask and i > 0: raw_i *= saturate(gbuffer_alpha)
S      = sum(raw_i)
scale  = S > 1 ? 1 / S : 1          // never boosts an under-unity stack
w_i    = raw_i * scale              // sum(w_i) <= 1
coverage = min(1, S)
```

`weight = 0` or `layer_mask = 0` disables the closure without renormalizing the survivors. The
base closure (index 0) is never multiplied by the spatial mask, matching S1's base-slab rule.

### 2.2 Fresnel and transmission

```
F0_diffuse      = 0
F0_specular     = saturate(mix(0.04, base_color, metallic))
F0_transmission = ior_f0(ior) = ((clamp(ior,1.0001,3) - 1) / (ior + 1))^2
F0_clearcoat    = ior_f0(ior)
F0_custom       = saturate(authored f0)
F(x, u)         = saturate(x + (1 - x) (1 - u)^5)
```

The forward PBR lobe now uses the same `F0_clearcoat = ior_f0(ior)` conversion through
`MaterialUniforms::clearcoat_ior`; the 0 sentinel means "not authored" and keeps the exact 0.04
default. The Lamina slab form uses the same convention through `LayeredSlab::coat_ior`
(`LayeredSlabGpu::reserved.x`), converts per slab and blends the resulting F0 with the coverage
weights before `deferred_light.comp` feeds the coat lobe and its attenuation. See
`docs/material-lobes.md` section 1.3.

A transmission closure is a thin-sheet interface: it returns `F` to reflection and
`1 - F` to the transmitted Lambertian tint, so its total directional albedo is exactly its
weight. The surface tint is `saturate(base_color)`; `thickness` is carried as an informational
attenuation length and does not add volumetric transport (section 8).

### 2.3 Clearcoat attenuation

Clearcoat contributions are evaluated at the view angle and subtracted from the energy available
to the closures below:

```
coatE = saturate(sum over clearcoat closures of w_i * max(F(F0_i, NoV)))
atten = 1 - coatE
w_i  *= atten        for every non-clearcoat closure
```

Clearcoat weights are not attenuated. Every per-closure directional albedo is `<= 1`, so:

```
total <= coatE + (sum(non-coat w_i)) * atten
      <= coatE + (1 - sum(coat w_i)) * (1 - coatE)
      <= 1
```

`closure_directional_albedo` returns the un-clamped sum used by the tests; the test gate is
`<= 1 + 1e-4`.

### 2.4 Case analysis

| Case | Allocation | Bound |
|---|---|---|
| Opaque | one diffuse and/or specular closure, `S = 1` | `diffuse * (1-F) + F <= 1`; a metal has `diffuse = 0` |
| Clearcoat | coat energy `coatE` reserved first, `atten = 1-coatE` on the base | coat + attenuated base `<= 1` |
| Thin transmission | transmission weight contributes `F` reflected + `1-F` transmitted | exactly the closure weight, `<= 1` |
| Masked layers | upper closures multiply `layer_mask * gbuffer_alpha`; the base stays unmasked | `S` and every `w_i` shrink, never grow |
| Custom | explicit clamped F0 with a GGX lobe | Fresnel bound `<= 1` |
| Four closures | if `S > 1`, all weights scale by `1/S` | `sum(w_i) = 1` |

Emissive is additive light, not reflected energy, and is excluded from the energy bound.

## 3. Evaluation path

### 3.1 Deferred lighting

`shaders/glsl/deferred_light.comp` reads `header.w`. For slab records it runs the S1
`layered_compose` path unchanged. The composed `clearcoat_f0` is converted from each slab's
authored `coat_ior` (0 = not authored -> 0.04) and drives the slab coat attenuation and specular
lobe with the same equation as the closure path. For closure records it calls
`layered_closure_compose`, then:

- direct sun and every point light evaluate each closure independently with
  `evaluate_brdf_lobes` and multiply by the effective closure weight;
- the IBL half uses the aggregate `diffuse`, `F0`, `roughness` and `metallic` from the closure
  pass, which keeps the existing split-sum terms and the S1 ambient behavior;
- `closure.emissive` is added once after IBL;
- debug view 14 shows `closure_count / 4` on the left and
  `(w0, w1, coverage)` on the right for closure materials; slab materials keep the S1
  top/under/coverage view.

The direct-light loop is bounded at four closures. The shader uses the same fixed array sizes,
scalar math and `LAYERED_MAX_SLABS = 4` loop as S1, so the Intel UHD fallback cost stays bounded.

### 3.2 Forward/toon subset

The forward PBR and toon paths are unchanged. They continue to consume `MaterialUniforms` and the
single-surface lobes from `docs/material-lobes.md`; they do not read the closure table. A
material authored as closures is therefore a deferred-path feature. `--lamina` already implies
`--deferred`; `--toon`/`--strata` keep their existing scenes and log the existing warning.
The closure subset that reaches the forward path is exactly the first closure's base color,
metallic and roughness, which the sample writes into `MaterialUniforms` for the GBuffer pass.

## 4. Material graph and serialization

### 4.1 Graph node

`engine/material/include/whale/material/MaterialGraph.h` adds `NodeKind::Closure` at the end of the
enum. A closure node carries:

- `value` = base color rgb + weight;
- `closure_params` = metallic, roughness, IOR, layer mask;
- `closure_f0` = explicit F0 rgb + thickness (cm);
- `closure_normal` = world normal xyz;
- `closure_type` and `closure_flags` (bit 0 = coverage mask).

`compile_closure_material` (`MaterialClosureGraph.h`) collects closure nodes in ascending node-id
order and fills a `ClosureMaterial`. More than four closure nodes fails with a message and keeps
the first four. The surface compiler ignores closure nodes completely, so a graph with surface
nodes only produces the same `graph_hash`, `source_hash`, `artifact_key` and source text as before
the node kind existed. The test asserts all four values.

### 4.2 `.whalematerial` v2 and v1 fallback

`engine/material/include/whale/material/MaterialSerialization.h` implements a deterministic,
locale-classic text document:

```
whalematerial 2
name "..."
nodes N
node <id> <kind> <value_type> <value> <mask> <scalar> <boolean> <collection> "<name>" <closure...>
edges E
edge <from> <from_output> <to> <to_pin>
outputs 8
output <property> <node> <output>
closures C <coverage_mask>
closure <type> <weight> <base_color> <metallic> <roughness> <ior> <f0> <normal> <thickness> <mask> <emissive>
end
```

Floats are written with `max_digits10`, so parse/serialize is byte-stable. v1 is the original
graph-only document (no `closures` section); the loader accepts v1 and v2 and yields
`has_closures = false` for v1. Loading a v1 (or a v2 graph-only) document then compiling gives the
same plan and source as the in-memory graph.

`.whalescene` embedding uses the scene module's existing `SceneTextExtension`: the payload is the
document above under the extension name `lamina.materials`. The test wires the save/load
functions into `save_scene_json` / `load_scene_json` and verifies the graph hash and closure
table survive the full scene round-trip. The scene module remains unaware of material semantics.

## 5. Tests and evidence

Commands (from the lane root, Windows build):

```
build\windows-x64\bin\whale_tests.exe --filter material
build\windows-x64\bin\whale_tests.exe --filter lamina
build\windows-x64\bin\whale_tests.exe --filter layered
build\windows-x64\bin\whale_tests.exe --filter deferred
```

| Test | Kind | What it proves |
|---|---|---|
| `material_closure_weight_normalization` | CPU | over-unity scaling, under-unity non-boost, zero mask |
| `material_closure_energy_bounds` | CPU | directional albedo `<= 1 + 1e-4` for opaque, clearcoat, thin, masked, custom |
| `material_closure_fresnel_and_transmission` | CPU | IOR F0, grazing Fresnel, F + T = weight, coat attenuation |
| `material_closure_mask_behavior` | CPU | base never masked, upper closures follow alpha/layer mask |
| `material_closure_graph_compile_and_v1_plan_invariance` | CPU | closure node order/limit and byte-identical surface plan/source |
| `material_closure_document_round_trip_v2` | CPU | v2 closure table and graph hash round-trip, canonical bytes |
| `material_closure_document_v1_fallback` | CPU | v1 graph-only load and identical plan/source |
| `material_closure_whalescene_extension_round_trip` | CPU | `.whalescene` extension round-trip |
| `material_closure_degenerate_inputs_are_finite` | CPU | NaN/inf, zero normals, IOR 100, negative thickness |
| `layered_closure_pack_round_trip` | CPU | 528-byte closure record, header form, field round-trip |
| `material_layered_slab_coat_ior_f0_parity` | CPU | slab coat IOR 1.5/1.8/absent/zero/invalid uses the same F0 conversion as the closure IOR |
| `material_layered_slab_coat_ior_layout` | CPU | slab coat IOR lives in `reserved.x`; record stride and later offsets unchanged |
| `layered_closure_gpu_matches_cpu` | GPU | `closure_eval.comp` vs `evaluate_closure_composite` |

GPU tests skip cleanly when no Vulkan device is available. On the Intel UHD reference device the
closure white-furnace sweep reports a worst directional albedo of **1.000000** and
`layered_closure_gpu_matches_cpu` reports **2.980e-08** max channel error. The S1 layered parity
stays **5.960e-08**.

## 6. Capture

1280x720, deterministic, Vulkan validation on, 3 frames:

```
whale_pbr --deterministic --frames 3 --width 1280 --height 720 --validation \
        --deferred --lamina --lamina-closures --lamina-layers 4 \
        --dump-frame lamina-closures.png
```

![Lamina closure spheres](screenshots/lamina-closures.png)

The scene contains four closure-form materials: a metal + coat stack, a thin dielectric, a
spatially masked coat, and a custom-F0 fabric. The capture log reports **4 materials, 13 authored
closures, limit 4** for the 1280x720 frame. `--lamina-layers 1..4` clips the same scene for the
cost sweep. The capture ran with Vulkan validation on and produced **0 VUID messages**.

## 7. Budgets and reported cost

| Item | Budget |
|---|---|
| Closures per material | 4 |
| Materials per frame | 127 |
| Packed record | 528 B (same as S1) |
| Per-scene buffer | <= 66 KB |
| Per-pixel work | one closure pass (<= 4 normalizations) + up to 4 BRDF evaluations per direct light; IBL stays one split-sum fetch pair |
| Descriptor sets | 8 (unchanged) |
| GPU traffic | one 528 B record read per closure pixel |

The closure branch is data-gated. A frame with only slab or single-layer materials executes the
same code as S1; `header.w` is 0 and no closure arithmetic is evaluated.

## 8. Limitations

- No closure tree, horizontal mixing, weight operator chain or select operator. The authored order
  is the evaluation order.
- Per-closure normals are authored in world space; the deferred GBuffer has no per-closure
  tangent frame, so anisotropy direction on the deferred path is derived from the normal.
- Transmission is a thin-sheet tint. `thickness` is stored and reported but there is no mean free
  path, rough refraction, absorption or backlight transport.
- IBL uses the aggregate closure values, not four independent split-sum evaluations. Direct lights
  are per-closure. This is a visual approximation, not an energy leak (the energy gate is
  directional).
- The forward/toon path does not evaluate closures; it sees the first closure's surface values
  only.
- The record id remains limited to 7 bits by the GBuffer flags byte.
- Emissive remains additive and is excluded from the energy bound.

## 9. Resources read

Two-room split: room A read the licensed reference and wrote the behaviour notes below. Room B
(implementation) used those notes and public BSDF/optics literature only. No file under
`resources/` was modified, staged or committed; no shader text, identifier or comment was copied.

| File:line | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Shared/SubstrateDefinitions.h:15-22` | Up to 8 closures and 15 operators; closure offsets are bit-packed. This feature caps its own closure array at 4 for the UHD budget and uses a fixed record. |
| `resources/UnrealEngine/Engine/Shaders/Shared/SubstrateDefinitions.h:62-68` | Operator kinds include weight, vertical, horizontal, add, select and BSDF. This feature keeps a bounded weighted closure list instead of an operator tree. |
| `resources/UnrealEngine/Engine/Shaders/Private/Substrate/Substrate.ush:249-274` | `FSubstrateBSDF` carries state, coverage, emissive, thickness in cm and a top-layer data weight; the closure model keeps coverage/mask, emissive, thickness and a per-closure normal. |
| `resources/UnrealEngine/Engine/Shaders/Private/Substrate/Substrate.ush:1243-1281` | Operators summarize coverage, throughput and transmittance for vertical/horizontal layering, with separate top/bottom coverage. This feature uses the coverage fraction for the mask and does not store throughput/refraction fields. |
| `resources/UnrealEngine/Engine/Shaders/Private/Substrate/Substrate.ush:2794-2897` | `SubstrateAdd`, `SubstrateWeight`, `SubstrateHorizontalMixing` and `SubstrateVerticalLayering` build operators from parent/child indices; weight is saturated. This feature saturates the authored weight/mask and keeps deterministic authored ordering. |
| `resources/UnrealEngine/Engine/Shaders/Private/Substrate/Substrate.ush:3303-3325` | Vertical layering normalizes layer parameters by coverage, adds top thickness scaled by top coverage, and blends roughness/fuzz by a top-to-bottom factor. The S1 slab path already uses that algebra; the closure path keeps thickness per closure and reports it. |
| `resources/UnrealEngine/Engine/Shaders/Private/ShadingCommon.ush:221-238` | Uncorrelated vertical layering: `SurfaceTop = Top`, `SurfaceBottom = (1-Top)*Bottom`, `Coverage = SurfaceTop + SurfaceBottom`. The S1 path implements this; the closure normalization conserves the same unit budget. |
| `resources/UnrealEngine/Engine/Shaders/Private/Substrate/SubstrateDeferredLighting.ush:113-125` | Deferred lighting loops over `ClosureCount`, unpacks each BSDF, evaluates a shared shadow term and integrates per closure. This feature evaluates up to four closures per direct light with one shared shadow factor. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Substrate/Substrate.cpp:105-168` | The reference exposes closure-count, tile and material-buffer allocation modes as render-thread CVars. This feature mirrors only the closure-count limit and the fixed record size. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Public/Materials/MaterialInterface.h:381-418,737-738` | The public material contract exposes material/instance inheritance and a Substrate compilation config; this feature keeps the closure plan as material data and does not change the scene-facing contract. |
| `resources/o3de/Gems/Atom/Feature/Common/Assets/Materials/Types/StandardPBR.materialtype:20-46` | Standard PBR groups base color, metallic, roughness, specular, normal, occlusion, emissive and clearcoat as separate material inputs; the closure fields mirror that grouping. |
| `resources/godot/scene/resources/material.cpp:566-643` | Godot exposes albedo/roughness/metallic/clearcoat names and clearcoat roughness as distinct material properties; the closure record keeps the same channel split and a separate clearcoat roughness. |
| `docs/design/clean-room-policy.md` | Two-room reading and independent implementation rules followed by this lane. |
| `docs/design/naming.md` | Lamina is the sanctioned feature name; engine identifiers use closure/layered terminology. |
| `docs/material-lobes.md:1-160` | Existing lobe equations, energy measurements and the `evaluate_brdf_lobes` contract reused by the closure direct-light path. |
| `docs/lamina.md:1-336` | S1 slab model, packed layout, energy bound and default-path invariance inherited by the closure form. |
