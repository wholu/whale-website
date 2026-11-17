---
title: "Material Editor"
---
# Material Editor

Status: editor-side implementation complete against a stub compiler boundary. The R8
material graph compiler was not merged at base `f682db7`; see "R8 boundary" below for the
exact rebase.

## Scope delivered

- Graph canvas in the editor: pan/zoom, click and box selection, node drag, snap grid,
  wire drag/click linking, right-click add/delete/duplicate/copy, comments and reroutes.
- Node library of 42 V1 nodes in seven categories (output, constants, parameters,
  inputs, math, vector, utility), including the full spec list plus two collection
  readers.
- GUID-based nodes/pins/edges. Indices are never persisted, so reordering and reload
  keep wires attached.
- Pin typing: numeric widths interconnect (the compiler pads/broadcasts), `Texture` and
  `StaticBool` are strict. Inputs are single-link; connecting replaces the old edge.
  Cycles, self-links, duplicate edges, and Output duplication/deletion are rejected with
  a diagnostic result.
- Coalesced undo snapshots (0.4 s window, 64 entries). Node drags and slider scrubs are
  one entry per gesture, not one per mouse move.
- Debounced compile (300 ms) through `MaterialCompileScheduler`; the editor app runs it
  on a worker thread and polls results each frame. Tests use the deterministic clock and
  `run_due()` path.
- Diagnostics carry severity, code, node GUID, pin GUID, and message. Clicking a row
  focuses/selects the node; the canvas draws an error/warning border. Failure keeps the
  last good result and sets `stale()`.
- Parameter layout is sorted by name with stable slots; duplicate names with conflicting
  types are errors, duplicate names with the same type are warnings.
- Static switches become permutation bits. Switch overrides recompile without dirtying
  the `.whalemat`.
- Five transient preview meshes (Sphere, Cube, Plane, Cylinder, Cone). The selection is
  never serialized.
- `.matinst` instances (parent + scalar/vector/texture/static-switch overrides) with
  chain resolution up to 8 levels, cycle rejection, inherited-value provenance, and
  `.matinst` round-trip.
- Named, versioned parameter collections. Editing an entry bumps the version and hash;
  the hash participates in the material source hash, so dependents are invalidated.

## File formats

### `.whalemat`

Line-oriented text, versioned (`whalemat 1`), deterministic serialization with nodes and
edges sorted by GUID. Keys:

```
whalemat 1
id <u64 hi> <u64 lo>          # stable asset identity for .matinst parents
name "..."
next <guid>
node <guid> <kind> <x> <y>
  title|param|texture|comment "..."
  value r g b a
  switch 0|1
  collapsed 0|1
  pin <guid> in|out <type> "..."
  default r g b a
end
edge <guid> <from node> <from pin> <to node> <to pin>
```

Parsing rejects unknown keywords, unsupported versions, duplicate GUIDs, and edges that
reference missing nodes/pins. Loading repairs a stale `next` value from the highest GUID
in the file so a hand-edited document can never mint a colliding ID.

### `.matinst`

```
matinst 1
name "..."
parent <u64 hi> <u64 lo>
scalar  "Roughness" 1 0.2
vector  "BaseColor" 1 0.8 0.4 0.3 1
texture "Albedo" 1 "textures/albedo.ktx2"
switch  "UseFlatColor" 1 1
```

Absence is "inherit". A disabled override keeps its stored value so it can be re-enabled
without losing it, and the UI names the ancestor that supplies the effective value.

## R8 boundary

`MaterialCompile.h` is the seam the spec assigns to the renderer2 gap spec:

```
(graph IR, switch map, collection hashes)
    -> MaterialCompiler::compile
    -> (stages, parameter layout, source hash, diagnostics)
```

No UI or ImGui type crosses. `MaterialCompileJob` owns a graph copy, so a worker can
outlive an edit. `MaterialCompileResult::generation` lets the editor discard a result
whose graph was superseded.

`StubMaterialCompiler` validates the graph, resolves switches, lays out parameters,
computes `source_hash` (FNV-1a 128 over canonical graph text + stage sources + collection
hashes + permutation key) and emits readable GLSL-shaped source. It is not a shader
backend.

### Rebase steps when R8 lands

1. Implement `MaterialCompiler` over R8's `(graph IR, switch map)` entry point.
2. Map R8 diagnostics to `MaterialDiagnostic` (node GUID, pin GUID, severity, message).
3. Replace the stub's emitted source with R8's stages; keep `source_hash` and
   `permutation_key` from R8 when it provides them, otherwise keep the current
   deterministic hashing over its canonical IR.
4. Keep `MaterialCompileScheduler` (debounce + worker + generation discard).
5. Delete `StubMaterialCompiler` and the `stub-r8-boundary` backend name once parity
   tests in `test_material_graph.cpp` are ported to R8.

Nothing in `MaterialGraph`, `MaterialEditor`, `MaterialInstance`, or `MaterialPanel`
depends on the stub.

## Editor integration

- New panel: **Material Editor** (Window menu; docked as a tab next to the viewport).
- Material menu: New Material, Author Toon Material, Compile, Save.
- Console: `mat`, `mat stat`, `mat new`, `mat toon`, `mat compile`, `mat save`,
  `mat load <path>`.
- The app ticks `MaterialEditorState` every frame, so compilation completes even when the
  tab is hidden.
- Save defaults to `assets/materials/<sanitized name>.whalemat` from the panel; the Material
  menu uses the configured asset root. The toolbar path field overrides both.

## Acceptance gate

`tests/unit/editor/test_material_graph.cpp`, case
`material_editor_author_save_load_recompile_gate`:

1. `author_toon_material("Toon Hero")` builds a graph with a BaseColor parameter, a
   Shadow Tint color, a `UseFlatColor` static switch, Roughness/Metallic/RimPower
   parameters, Fresnel, Multiply, and the seven-pin Output.
2. Compile succeeds through the boundary, emitting pixel source and a parameter layout.
3. Save to a temporary `.whalemat`; load into a fresh editor; both compile to the same
   source hash.
4. Editing, undoing, redoing, clipboard paste, switch overrides, and a forced compile
   failure are covered by the surrounding cases.

## Gaps / follow-ups

- R8 backend and its golden-image parity test are pending (stub only).
- Preview meshes are a selection + transient state; wiring them to `ViewportRenderer`
  GPU meshes waits on R8/the renderer material product.
- The canvas draws with ImGui primitives and does not yet implement comment resize,
  named reroutes, snapping-to-grid UI, or a minimap; those are polish, not gate items.
- Instance value editing in the panel only exposes scalar overrides; vector/texture and
  per-instance switch editing are in the model and file format but need UI rows when the
  instance editor gets its own view.
- Collection editing UI supports scalar entries; vector entries round-trip through the
  model.

## Sources read

| Path | Fact used |
|---|---|
| `docs/design/editor-tools-spec.md` §3 | ~40 nodes, GUID edges, coalesced undo, 300 ms debounce, diagnostics focus, five preview meshes, `.matinst` parent/overrides, collections, `(graph IR, switch map)` boundary. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/Material/MaterialGraphCompile.h` | `FMaterialGraphCompileResult` carries success, errors, warnings populated on success, pixel/vertex source, source hash, and stage commit log; permutation target carries switch map, key, and manifest generation. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/AssetEditors/MaterialEditor/MaterialEditorTool.h` | `FCompilationError` stores the node pointer for focus; warnings are a separate vector so they do not fail the compile; `EDebugMesh` has five meshes (Sphere, Cube, Plane, Cylinder, Cone). |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/Material/MaterialNodeGraph.h` | Graph root is the Output node; diagnostics are stamped back onto nodes; pin tooltips show declared vs received type; texture-handle pins stay out of the float schema. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/Material/MaterialGraphTypes.h` | `EMaterialInputType` is Float/Float2/Float3/Float4/Texture/TextureHandle; component masks drive type compatibility and width display. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Assets/AssetTypes/Material/MaterialInterface.h` | Parent chain depth cap is 8; parameters resolve by walking parents; instance children register/unregister. |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Assets/AssetTypes/Material/MaterialInstance.h` | Overrides store only divergent values; disabled overrides keep their value; static switch overrides are keyed by name; reparenting guards cycles and depth. |
| `resources/UnrealEngine/Engine/Source/Editor/MaterialEditor/Private/MaterialEditor.h` | Editor is an `FEditorUndoClient`; compile errors carry expressions for focus; preview material/recompile hooks and `bLivePreview` live on the editor. |
| `resources/UnrealEngine/Engine/Source/Editor/MaterialEditor/Private/MaterialEditor.cpp` | Compile errors are indexed per failing expression and clicking the token focuses/selects that node (`FocusedGraphEd->SetNodeSelection`); error hash drives the banner refresh. |
| `resources/imgui/imgui.h`, `imgui.cpp`, `cmake/Dependencies.cmake` | `1.93.1 WIP`; the reference checkout has no docking symbols, so the build fetches the docking branch pinned at `d682dc41` and the canvas draws with `ImDrawList` plus the existing dockspace. |
| `engine/editor/src/Panels.cpp`, `engine/editor/src/EditorApp.cpp` | Panel contract (`Panel`, `EditorContext`), dockspace layout, console dispatch, and the per-frame tick order the material panel hooks into. |
| `engine/editor/include/whale/editor/UndoStack.h` | Existing undo is function-pair based (128 entries), so the graph keeps its own snapshot history instead of forcing structural commands through it. |
| `engine/renderer/include/whale/renderer/Material.h` | The renderer's material UBO has base color, metallic/roughness, emissive, toon parameters; a toon material is a renderer permutation, not an Output pin, which is why the template selects base color via a static switch. |
