---
title: "Material Graph Compiler (R8)"
---
# Material Graph Compiler (R8)

Status: implemented, graphics-independent.
Code: `engine/material/**` (target `whale_material`). Tests: `tests/unit/material/**`,
`tests/unit/renderer/test_material_permutation_bridge.cpp`.

## 1. Boundary

The renderer2 spec and the editor-tools spec split material work at one interface:

```
(graph IR, switch map) -> (stages, parameter layout, source hash, diagnostics)
```

The editor owns canvas interaction and `.mat`/`.matinst` serialization. The renderer owns
shader ABI, permutation keys, the artifact cache, and the material product. R8 implements the
middle: a pure, GPU-free compiler that can run on an editor worker thread, in the cooker, and in
headless CI. No UI type crosses the boundary.

`whale_material` depends only on `whale_core`. `whale_renderer` links it, and
`renderer::shader_permutation` now delegates to `material::uber_shader_permutation` so the graph
path and the fixed uber-shader cannot drift.

## 2. Graph IR

`MaterialGraph` is plain data:

- **Nodes** carry a stable `NodeId` (GUID) and a `NodeKind`. Input pins are derived
  (`pin = node * 8 + index + 1`), so serialization, copy/paste, and undo do not renumber pins.
  Diagnostics carry both the node and the pin.
- **Edges** are keyed by destination pin. Connecting an input replaces its previous edge; there
  is one producer per input.
- **Result pins** mirror Unreal's result node: base color, metallic, roughness, normal, emissive,
  opacity, ambient occlusion, world position offset. Values are converted into the property type
  (scalar splat, widened vectors zero-fill, narrowed vectors truncate).
- **Value types** are scalar, float2/3/4, texture, and bool. Numeric types promote; textures and
  bools never mix with numbers. Numeric `Invalid` denotes "any numeric" in node input metadata.
- **Node library**: constants; scalar/vector/texture parameters; collection scalar/vector
  parameters; UV, vertex color, world normal, world position; texture sample; add/sub/mul/div,
  min/max/power, lerp/clamp, saturate/abs/one-minus/frac/floor/sin/cos/sqrt, dot/normalize/cross;
  component mask; static switch; fresnel. This covers the E3 V1 math and sampling set.
- **Canonical hash**: nodes sorted by id, edges sorted by (destination, pin, source), outputs in
  property order, floats hashed by their bit pattern. Insertion order never affects the hash.

## 3. Compile pipeline

`compile_material(graph, options)` is deterministic and side-effect free:

1. **Manifest.** Collect named `StaticSwitch` nodes, unify identical declarations, reject
   conflicting defaults and more than 64 switches, assign bits by sorted name.
2. **Layout.** Scan every parameter node (not only reachable ones) and assign slots in sorted
   (kind, name) order. This is the Lumina `SeedManifest` rule: a pruned branch must not shift the
   slot of a parameter that remains, so scalar/vector changes never invalidate the permutation.
3. **Collection binding.** Resolve each `(collection id, parameter name)` reference against the
   bound collection descriptions; bind at most two collections at set 2. Unknown collections and
   unknown/typed-wrong parameters are errors with node focus. Bindings are sorted by collection
   id.
4. **Reachability.** Walk all result pins and all inputs structurally (both switch branches) to
   produce `unused_node` warnings, matching UE's unused-expression report.
5. **Build.** Walk from each connected result pin. Static switches select one branch and alias the
   surviving instruction, so dead branches never reach the plan or source. Cycles, missing
   required inputs, texture/vector mismatches, and invalid constants are errors.
6. **Fold and DCE.** Only reachable instructions are emitted. Constant arithmetic folds to a
   literal; the plan records `folded` and the folded value, and the evaluator uses the same value.
7. **Hash and emit.** The graph hash plus the resolved switch key, collection content hashes,
   target, stage, and compiler version form the source/artifact hash. GLSL 450 and HLSL emission
   are deterministic SSA over the plan; the same plan can be interpreted on CPU by
   `evaluate_plan`.

Parameter packing is std140-compatible and target-independent:

| Region | Offset |
|---|---:|
| `base_color`, `emissive`, `params`, `toon_skin_tint`, `uv_transform` | 0, 16, 32, 48, 64 |
| `alpha_cutoff`, two pad floats | 80, 84, 88 |
| scalar parameters, four per `vec4` (`slot/4`, component `slot%4`) | 96 + `(slot/4)*16 + (slot%4)*4` |
| vector parameters, one `vec4` each | `vector_base + slot*16` |

Budgets are 24 scalars, 24 vectors, 24 textures, and two collections per material, matching the
Lumina shared constants the current uber-shader ABI uses. Over-budget graphs fail with
`parameter_budget_exceeded` rather than silently dropping parameters.

## 4. Permutation key

- **Switch bits**: one bit per named static switch, assigned by sorted name. `SwitchManifest`
  exposes the switch key, a generation hash (changes when names/defaults change), and a combined
  `MaterialPermutationKey { switch_bits, feature_bits, manifest_generation, value }`.
  `value` is the map key; the components remain available for serialization and comparison.
- **Feature bits**: `uber_shader_permutation(flags)` reproduces the fixed uber-shader mapping
  (alpha mask, normal map, double-sided, toon/skin/hair) from `renderer::Material.h`.
  `MaterialInstance::permutation()` combines the instance's gathered switch values with the
  material's feature flags.
- Scalar/vector/texture override changes do not alter the key; static-switch changes do. The
  compiler's source hash also changes because the dead branch is pruned from source.

## 5. Instances and collections

`MaterialDefinition` owns the graph, authored parameter defaults, switch manifest, and the last
good `MaterialPlan`. `MaterialInstance` stores only divergent overrides:

- Scalar/vector/texture overrides carry an `enabled` flag. A disabled override keeps its stored
  value but inherits again, so re-enabling is lossless.
- Resolution walks the parent chain nearest-first and reports the supplying instance name, which
  is what the instance UI needs to label inherited values.
- Static switch overrides are sparse; absence means inherit. Gathering writes ancestors first so
  the nearest override wins.
- Reparenting rejects cycles and chains deeper than 8 levels.
- `resolve_all` flattens the chain into the evaluator's value maps.

`ParameterCollection` is a named, versioned 4 KB block:

- Up to 128 scalars and 128 vectors; names are unique across both kinds.
- Scalars pack four per `vec4`; vectors follow at 16-byte stride. `build_block()` returns the
  exact 4096-byte std140 payload.
- Any add/remove/set bumps `version()` and `content_hash()`; add/remove also bump
  `layout_generation()`. The content hash joins the material artifact key, so editing a collection
  invalidates every dependent compiled material.

## 6. Cache, errors, and last-good behavior

`MaterialCache` is a strict LRU keyed by `material_artifact_key(graph, options)`. The key can be
computed before emission, so a hit avoids codegen entirely. Failed compiles are not cached.
`MaterialDefinition::apply_compile_result`:

- success replaces the plan, clears `stale()`, refreshes authored defaults and switches;
- failure records diagnostics, keeps the previous plan and its source hash, and marks the material
  stale. This mirrors Lumina's `FMaterialGraphCompileResult` contract (errors and warnings,
  last-good bytecode, source hash).

`MaterialDiagnostic` carries severity, code, node id, pin id, and message. `format_diagnostics`
produces stable text for the editor and CI. Warnings are reported on success too (unused nodes,
duplicate parameters, unknown switch overrides).

## 7. Verification

`tests/unit/material/test_material_parity.cpp` builds five materials (`pbr`, `toon`,
`toon_skin`, `toon_hair`, `alpha_mask`) and compares every surface output against a reference
implementation of the surface half of `shaders/glsl/pbr.frag`:

- base color = tint * base texture; skin blend = `mix(albedo, albedo*tint, blend)`;
- `metallic = saturate(scale * orm.b)`, `roughness = saturate(scale * orm.g)`;
- `ao = saturate(1 + scale * (orm.r - 1))`;
- `emissive = tint.rgb * emissive texture`; `opacity = sample.a * scale`;
- UV transform uses the same `uv * zw + xy` as `transform_uv`.

The emitted GLSL for all five is compiled with `glslangValidator -V --target-env vulkan1.2`
on graphics lanes, including the vertex stage (`.vert`). HLSL is compiled with `dxc -T ps_6_0`
and `-T vs_6_0` when the Vulkan SDK ships dxc; otherwise the test checks the expected
cbuffer/register/Sample/SV_Target shape. The graphics-only
`test_material_permutation_bridge.cpp` checks all 512 material-flag combinations against
`renderer::shader_permutation` and asserts every enum value matches.

Other coverage: pin identity/edge replacement/hash order, cycle/missing-input/type diagnostics,
static-switch pruning and stable slot assignment, std140 offsets, budgets, HLSL/vertex emission,
collection binding/invalidation, instance chains/cycles/depth, cache hits/eviction/failure
behavior.

## 8. Integration notes and gaps

- **Renderer**: `whale_renderer` links `whale_material`; `renderer::shader_permutation` delegates.
  `ShaderLibrary` still loads precompiled `pbr.<permutation>.frag.spv` modules. To consume generated
  source, the editor/cooker must run it through the offline shader compiler (glslang/glslc) and
  place the resulting modules under the existing permutation naming, or `ShaderLibrary` needs an
  artifact-loading entry point. R8 deliberately stops at source + hash; it does not invoke a shader
  compiler at runtime.
- **Editor (E3)**: use `MaterialDefinition` + `MaterialCache` on the debounced worker, surface
  `MaterialDiagnostic` directly, and let the last-good plan keep drawing after a failure. Instance
  UI can use `resolve_*` source names for inheritance labels. `MaterialGraph` is trivially
  serializable; the editor owns the `.mat`/`.matinst` format.
- **Collections at runtime**: the compiler emits set-2 blocks and uses `content_hash` for
  invalidation. The renderer still needs a collection table/UBO that consumes
  `ParameterCollection::build_block()`.
- **Uber-shader parity** is surface-level (the material-input half of `pbr.frag`). Lighting
  responses, GBuffer writing, alpha-to-coverage, and the deferred path remain renderer work.
- **No vertex attribute contract yet**: emitted vertex code validates as GLSL but assumes a
  placeholder position; the renderer must bind the real attribute layout when it consumes the
  vertex stage.
- **No texture asset binding**: texture parameters use opaque slot ids; the renderer/cook resolves
  asset ids to descriptors.
- **HLSL** is validated with dxc when the SDK provides it; headless lanes still exercise the
  deterministic text/shape checks.

## 9. Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Editor/MaterialEditor/Public/MaterialGraph/MaterialGraph.h` | Graph owns material/function, root node, ordered material inputs (`FMaterialInputInfo`), and `UpdatePinTypes`; graph is a `UEdGraph`. |
| `resources/UnrealEngine/.../Private/MaterialGraph/MaterialGraph.cpp` | `UpdatePinTypes` runs after link; `GetUnusedExpressions` reports disconnected expressions; `GetValidOutputIndex` matches mask values when a pin narrows. |
| `resources/UnrealEngine/.../Private/MaterialGraph/MaterialGraphSchema.cpp` | Connection validity compares material value types (`CanConnectMaterialValueTypes`) and broken links are replaced; pin colors come from value type. |
| `resources/UnrealEngine/.../Public/MaterialGraph/MaterialGraphNode_Base.h` | Nodes expose input/output pins by index and value type; single input pins hold one connection. |
| `resources/UnrealEngine/.../Private/MaterialGraph/MaterialGraphNode_Root.cpp` | Result pins map to `EMaterialProperty` (base color, metallic, roughness, normal, emissive, opacity, AO, WPO, ...), confirming the property set. |
| `resources/UnrealEngine/.../Private/MaterialGraph/MaterialGraphNode.cpp` | Node configuration warnings are surfaced per node; inputs are traversed by index until null. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/Material/MaterialGraphCompile.h` | `FMaterialGraphCompileResult` carries errors, warnings on success, pixel/vertex source, source hash, stats; failed stages keep last-good bytecode; target carries switch values, key, generation. |
| `resources/LuminaEngine/.../MaterialGraphCompile.cpp` | Compile walks a graph into stages, fills textures/parameters, and keys artifact entries by material source; switch permutations are separate compile targets. |
| `resources/LuminaEngine/.../MaterialCompiler.h` | Compiler exposes `FShaderStats`, `SetStaticSwitchOverrides`, `SeedManifest` (pins slots so pruned branches do not renumber), parameter definition helpers, and stage routing. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Assets/AssetTypes/Material/MaterialTypes.h` | `kMaxStaticSwitches = 64`; switch `BitIndex` assigned by name order; parameter types are scalar/vector/texture; collection uniforms are 16-byte aligned. |
| `resources/LuminaEngine/.../Material.cpp` | `MakeStaticSwitchKey` folds overrides over authored defaults; artifact key = hash(SourceHash, shader template hash, artifact version, permutation key); recompiles drop permutations because bits renumber. |
| `resources/LuminaEngine/.../MaterialInstance.h` | Overrides store only divergence, disabled override keeps its value, static-switch overrides are sparse, chain depth is bounded. |
| `resources/LuminaEngine/.../MaterialInstance.cpp` | Resolution seeds from the parent block and re-applies enabled overrides; static switches gather parent-first so nearer levels win; artifact cache is checked before an editor permutation build; reparent rejects cycles and depth overflow. |
| `resources/LuminaEngine/.../MaterialParameterCollection.h/.cpp` | Collection parameters are addressed by declaration index; defaults replay into the block; over-budget declarations are reported and read zero; targeted scalar/vector uploads use field offsets. |
| `resources/LuminaEngine/Engine/Resources/Shaders/Shared/SharedConstants.h` | `MAX_VECTORS/SCALARS/TEXTURES = 24`, `MAX_MATERIAL_COLLECTIONS = 2`, `MAX_COLLECTION_VECTORS/SCALARS = 16`, collection block layout mirrors the shader. |
| `resources/LuminaEngine/Engine/Source/Runtime/Tests/MaterialParameterCollectionTests.cpp` | Declaration order *is* the shader index; an undeclared name is refused rather than created; edits replay defaults. |
| `resources/LuminaEngine/Engine/Editor/Tests/MaterialPermutationCompileTests.cpp` | Slot assignment is walk-order dependent unless seeded; a seeded manifest keeps indices stable when branches drop. |
| `docs/design/editor-tools-spec.md` | Section 3: compiler returns stages, parameter layout, source hash, diagnostics; diagnostics carry node GUID/pin/severity; failure keeps last-good shader and marks stale; instances walk parent chains; collections bump a hash that invalidates dependents. |
| `docs/design/renderer2-spec.md` | Section 4: typed node IR, constant folding, DCE, GLSL emission; instances are parameter overrides; static-switch change creates a permutation, scalar change does not; collections are 4 KB UBOs; cache key is source hash + compiler version; 64-bit PSO key. |
| `shaders/glsl/pbr.frag` | Uber surface math used by the parity reference: `base = base_color * texture`, `metallic = saturate(params.x*orm.b)`, `roughness = saturate(params.y*orm.g)`, `ao = saturate(1+params.w*(orm.r-1))`, skin tint blend, emissive flag, UV transform. |
| `shaders/glsl/include/material.glsl` | `transform_uv(uv, t) = uv * t.zw + t.xy` and the material flag bit values. |
| `engine/renderer/include/whale/renderer/Material.h` | `MaterialFlags` and `ShaderPermutationBits` numeric values; 336-byte per-draw UBO contract. |
| `engine/renderer/src/Material.cpp` | The previous `shader_permutation` mapping that the bridge now delegates to and the bridge test locks down. |
| `engine/renderer/src/ShaderLibrary.cpp` | Pipeline cache key combines permutation, attachment formats, and raster state; fragments are precompiled `pbr.<permutation>.frag.spv`. |
| `engine/material/**` (this change) | IR, compiler, permutation, instances, collections, cache, evaluator, and tests described above. |
