---
title: "Editor and Tools Gap Specification (P2, UE4-Class)"
---
# Editor and Tools Gap Specification (P2, UE4-Class)

Baseline: `7ee58d1` (M12 shell, M16 cooker, M17.2 bindgen, M23 reload). This is the
E0-E5 contract, not UE compatibility: no UE code, formats, layout, or UX copied.

## 1. Inventory and gap against UE4

Six dock panels (Hierarchy, Inspector, Viewport, Asset Browser, Console, Stats) live
in a 1,009-line `Panels.cpp`: ini layout, offscreen clear/sky/opaque/tonemap viewport,
eleven property kinds, ordered multi-selection, and a 128-entry value-undo stack.
Scene save/load, dirty state, and structural undo are absent; `EditorApp.cpp:147`
defers save to M12.1.

| Area | Today at `7ee58d1` | UE4 reference | Gap |
|---|---|---|---|
| Asset import | OS/asset drop; first mesh only | Presets, advanced options, reimport | No settings, preview, sidecar |
| Content browser | Synchronous flat scan, kind color | Tree, thumbnails, watcher | No thumbnails or virtualization |
| Material editor | Base color + 3 scalars | Graph to shader, instances | No graph, compile UI, instances |
| Sequencer | `PlayState` stub | LevelSequence tracks/keys | No timeline model or evaluator |
| Prefabs | `.prefab` classified only | Prefab assets, overrides, nesting | No loader, overrides, undo |
| Multi-edit | Selection many; active-only edit | Details multi-edit | No bulk transaction |
| Property matrix | None | Objects x properties grid | No grid or pinning |
| Landscape/foliage | None | Terrain and foliage painting | No terrain, splat, instancing |
| Blueprint-lite | None; C++/C# only | Event/function graphs, VM | No graph, bytecode, debugger |
| Live coding | C# host + bindgen, no reload | C++/BP live coding | No generation swap or native reload |
| Crash/log UI | 10k-line console, no clipper | Crash reporter, log viewer | No dump, recovery, virtualization |
| Reliability | Value undo; device errors logged | Autosave, device recovery | No autosave or recreation |

Landscape/foliage is late (E5), pending renderer terrain/instancing.

## 2. Asset pipeline UX

**Drag-in.** SDL drop and `WHALE_ASSET` feed one serial queue. Sources copy into
`assets/` only after a confirmed destination, never overwrite, and reject paths
outside the project. Failures stay listed with source and log category; bulk drops ask
once for shared defaults.

**Settings and sidecar.** Importers own versioned settings exposed via reflection with
enums, ranges, categories. Mesh: scale, up-axis, normals/tangents, collision,
clips, material mode. Texture: sRGB, normal-map, BC7/BC5/RGBA8/ASTC, mips, alpha,
cutoff. Each asset gets `name.whalemeta`: stable `AssetId`, importer version, source/
settings hashes, products, dependencies, cook state. Rename keeps the ID, closing the
cooker's rename gap (`docs/cooker.md`).

**Preview and reimport.** A 256 px preview reuses `ViewportRenderer` with a fixed rig;
128 px thumbnails cache under `.whale/thumbnails/<id>-<hash>.png`, generate on idle,
and invalidate by product hash. Until then a text badge replaces color-only kind.
Reimport reruns stored settings, warns before slot/bone/clip loss, preserves overrides
with live targets.

**Dependencies, cook, recovery.** Forward/reverse graphs come from `.whalemeta` plus
`manifest.whalebin`; cycles and missing nodes are flagged, and referencers appear before
delete or move. Cook state is `Current`, `Stale`, `NotCooked`, or `Error`; the editor
drives `whale_cook --watch` or reads an external cook, while `AssetReloader` supplies
generation-tagged blobs. Missing sources/products become stable-ID placeholders with a
relink action. A scene missing a prefab, sequence, or material keeps its entity and
prints a dependency report.

## 3. Material editor

**Canvas and library.** Pan/zoom, box select, comments, reroutes, copy/paste, snap.
Node and pin GUIDs, not indices, identify edges. Undo is a coalesced
graph snapshot. V1 ships ~40 nodes: output; scalar/vector/color constants and
parameters; UV, vertex color, time, camera depth; add/subtract/multiply/divide, lerp,
saturate, power, dot, normalize, cross; texture sample; fresnel; static switch;
comment/reroute. Output exposes base color, metallic, roughness, normal, emissive,
opacity, and world offset. New permutation types are renderer work.

**Compile and preview.** Compile is debounced 300 ms on a worker. Diagnostics carry
node GUID, pin, severity, and message; clicking focuses the node. Failure keeps the
last good shader and marks the material stale; warnings also appear on success
(Lumina's `FMaterialGraphCompileResult`). Preview uses five meshes under the editor
rig; transient overrides are never saved.

**Instances and collections.** `.matinst` stores parent ID, scalar/vector/texture and
static-switch overrides. Resolution walks the parent chain; the UI names the ancestor
supplying each value. Collections are named, versioned global uniform blocks; editing
one bumps a hash that invalidates dependents.

**Renderer boundary.** The renderer2 gap spec owns the shader ABI, permutation key,
artifact cache, and material product. The editor owns graph serialization, node
metadata, diagnostics, and previews. The renderer accepts `(graph IR, switch map)` and
returns `(stages, parameter layout, source hash, diagnostics)`; no UI types cross.

## 4. Sequencer-lite

**Model.** A sequence has `duration_ticks`, 24,000 tick resolution, 30 fps display
rate, bindings (stable entity or spawnable prefab IDs), and tracks. V1 tracks:
Transform (nine channels), Camera Cut, Event, Audio; float tracks are deferred. Keys
store tick, value, Step/Linear/Cubic interpolation, and cubic tangents. Transform keys
are selected by time across all nine channels, so re-sorting keeps the selection.

**Playback.** Editor playback snapshots bound transforms, drives them per frame, and
restores them exactly on stop. PIE and the game run the same evaluator every fixed
step. Events fire once per crossing, including scrub-back; audio tracks emit start/
stop/seek; camera cuts switch at the exact tick. Auto-key is opt-in.

**Format and tests.** `.seq` is versioned JSON with stable GUIDs and arrays sorted by
tick/channel, so changes diff and merge. The cooker emits `.kseq` (magic `WHALESQ`,
shared rules from `docs/cooked-format.md`); runtime never parses authoring JSON. Tests:
linear midpoint, step hold, cubic continuity, exact camera cut, single event with
scrub-back re-fire, byte-stable save/load, exact PIE restore.

## 5. Prefabs and level instances

**Asset and instance.** `.prefab` stores an entity subtree with stable local IDs (u64)
and a root. A scene instance stores the prefab asset ID plus a map from local ID to
scene entity; that map, not names, resolves overrides.

**Overrides.** An override is a sparse diff keyed by
`(instance, local_id, component_type, field)`, plus added/removed records. Revert
removes only the selected keys. "Apply to prefab" shows every affected instance before
writing; there is no automatic push.

**Nesting and undo.** Prefab paths nest as `(outer local ID, inner local ID, ...)`.
Cycles are rejected at save and instantiate. Parent edits propagate only through
"Refresh instances", which lists conflicts and never overwrites an override.
Instantiate, override, revert, apply, unpack, add/remove child, and reparent capture
the map and diff before/after. Undo of instantiate removes the subtree; redo recreates
IDs where possible, otherwise a repair pass runs. PIE writes no prefab history.

**Migration.** Scene v1 entities load as ordinary entities; v2 adds instance/override
tables. Prefabs carry a schema version and upgrader chain. Unknown components with a
registry entry are preserved as opaque bytes; otherwise the load reports and drops
that component only. Flattened copies cannot be inferred, so a tool offers "convert
selected subtree to prefab instance" and lists what will be lost.

## 6. Multi-edit and property matrix

`Selection` already stores an ordered set. The Inspector intersects reflected
components, shows mixed values as an em dash, and commits one transaction containing
all targets' before/after bytes. Per-axis mixed vectors are allowed; read-only
properties are excluded; mesh selection becomes a combo, not an unbounded drag.

Reflection is the constraint. `PropertyKind` has eleven kinds and no asset handle,
entity reference, nested struct, or array. Add `AssetRef`, `EntityRef`, `BitFlags`, and
named enum metadata, plus min/max/step/units/read-only. Unsupported kinds render as a
disabled row with the type name, never silently vanish.

The matrix is a virtualized table: rows are selected objects of one common
component type; columns are pinned, filtered properties. A cell edit applies to every
selected row, or only its row when unselected, matching Lumina's matrix. One edit is
one undo entry with a per-row baseline. Mixed component types make the matrix read-only
with an explanation.

## 7. Blueprint-lite

Two graph kinds: event and function. Nodes have stable GUIDs, execution and typed data
pins, and pure/impure flags. The VM is register bytecode (`u16 opcode`, `u8 dst/a/b`,
`s32 imm`), a constant pool, call frames, and no per-step allocation. Each instance
owns a GUID-keyed variable block. V1 events: BeginPlay, Tick, Interact, TriggerEnter/
Exit, Timer, custom. V1 flow: Branch, Sequence, comparisons, arithmetic, calls. A depth
cap and 10k instruction/entity/frame budget with a watchdog that disables offenders
and logs diagnostics. Deferred: latent nodes, timelines, arrays/maps, delegates,
casting, inheritance, interfaces, macros, replication, construction scripts.

Debugger: node/instruction breakpoints, pause one or all, step, continue, locals/watch,
and execution-wire highlight. Hot reload recompiles, compares variable schemas,
preserves matching values, resets broken ones with a warning. Bytecode is cached by
graph hash; runtime never interprets the graph.

## 8. Live coding

**C#.** The current host resolves a C-cdecl entry pointer valid until process exit and
has no active-generation unload (`docs/scripting-host.md`). Live coding needs a pinned
bootstrap in the default ALC dispatching through a mutable generation table. User code
loads into a collectible ALC per build; native calls go through the table, never a
cached user pointer. State migrates by bindgen schema hash and offsets; mismatch rolls
back to the previous generation. Old generations unload after two frames, with at most
two retained. Managed objects/delegates never cross generations; events are POD.

The watcher polls the `.csproj` and sources (`FileWatcher` coalesces bursts), runs
`dotnet build` out of process, and swaps at a frame boundary. Target: <3 s.

**Native.** In-place patching waits for a stable plugin ABI: Windows DLLs with static
objects, vtables, TLS, and outstanding callbacks cannot be safely unloaded. V1 is hot
restart: build, snapshot PIE, unload, reload, restore. It meets iteration speed without
pretending to be safe patching; function-level patching is a P5 experiment.

## 9. Editor reliability

**Crash and logs.** Install a Windows SEH/minidump handler before device creation;
write dump, log tail, and build ID to `.whale/crashes/`; next launch offers recovery.
Replace the console's raw `TextColored` loop with structured records (time, level,
category, message), a 100k ring, snapshot outside the lock, clipper, text severity,
search, copy, wrap, and "open log folder".

**Device loss.** Detect `VK_ERROR_DEVICE_LOST` on acquire, submit, and present. Stop
the frame, autosave, recreate the device, then rebuild every GPU owner: `EditorScene`
meshes/materials/textures, `ViewportRenderer` targets, `UiRenderer` targets, and the
ImGui backend texture. Two failures show a fatal modal; current code only logs the
error.

**Autosave.** Dirty-track scenes, sequences, graphs, and prefabs. Autosave at 60 s, on
focus loss, and before PIE/cook, via temp+rename under `.whale/recovery/`; never
overwrite the user file and never enter undo. Recovery opens the newest valid file
read-only until accepted.

**Large scenes.** Targets: 10k entities, 10k assets, 100k log lines, UI p95 under 8 ms
on the reference i3/UHD. Virtualize hierarchy, assets, console, and matrix; cache child
lists; scan on a worker; throttle stats to 4 Hz; batch transform/material updates. The
viewport stays 16.6 ms at 720p for 2k visible entities.

## 10. Milestones E0-E5

Each milestone needs code, tests, docs, a 1600x900 screenshot at 100% scale, and a
parity-matrix update. UI shots are manual; only viewport crops use `--golden`
(2/0.5%/0.98). E0 adds PNG to editor `--screenshot`.

| ID | Scope | Acceptance | Screenshot |
|---|---|---|---|
| E0 | Dirty/save/load, structural undo, status, log viewer, crash modal, autosave, panel minimums | Byte-identical round-trip; subtree undo restores all; killed process recovers; 100k logs at 60 fps | `editor-e0-recovery.png` |
| E1 | Import queue/settings, `.whalemeta`, thumbnails, reimport, dependencies, cook status, placeholders | Three glTF imports; texture reimport; missing source relinks; cook status live | `editor-e1-import.png` |
| E2 | Material graph, 40 nodes, async compile, preview, instances, collections | Error focuses node, keeps last shader; precedence; collection invalidation; preview golden | `editor-e2-material.png` |
| E3 | Prefabs, nested overrides, sequencer, `.seq`/`.kseq` | Nested override survives refresh; unpack/undo exact; camera cut; one event; PIE restore | `editor-e3-sequencer.png` |
| E4 | Blueprint-lite VM/debugger, C# live coding, native hot restart | BP door event; breakpoint step; C# edit <3 s; native restart restores 100 entities | `editor-e4-debugger.png` |
| E5 | Landscape/foliage, large-scene perf, device-loss recovery, polish | 4-layer 512x512 terrain; 10k foliage; UI p95 at 10k entities; forced device loss recovers | `editor-e5-landscape.png` |

E0 gates all later work. E2 needs the renderer2 compiler; E3 needs E0's save format;
E4 needs bindgen on real scene components. E5 is the P2 exit gate: a designer builds,
lights, animates, and scripts the courtyard without touching C++.

## Sources read

Lumina paths elided as `.../` are under
`resources/LuminaEngine/Engine/Editor/Source/UI/`; Crystal paths are under
`resources/CrystalEngine/Engine/Source/FusionCore/Public/Widget/`.

| File | Concrete fact used |
|---|---|
| `resources/WickedEngine/Editor/Editor.cpp` | `:5669` routes glTF to `ImportModel_GLTF`; `:438-447` blocks unsaved-scene exit |
| `resources/godot/editor/editor_node.cpp` | Registers mesh/image/audio/font importers; `:610` updates texture imports |
| `resources/godot/editor/docks/import_dock.cpp` | Presets, advanced options, `reimport_resources()` at `:375` |
| `resources/godot/editor/docks/scene_tree_dock.cpp` | Instantiates with `GEN_EDIT_STATE_INSTANCE`; rejects cycles `:394`; one undo action `:415-426` |
| `resources/godot/editor/inspector/editor_inspector.cpp` | Listing uses `PROPERTY_USAGE_*` flags; includes multi-node edit |
| `resources/godot/editor/inspector/multi_node_edit.cpp` | One "Set %s on %d nodes" undo action with `MERGE_ENDS` (`:66`) |
| `.../MaterialEditor/MaterialEditorTool.h` | `FCompilationError` holds a node pointer for focus; five preview meshes |
| `.../Material/MaterialGraphCompile.h` | Permutation key carries switch manifest/generation; warnings on success; keeps last good bytecode |
| `.../MaterialEditor/MaterialInstanceEditorTool.h` | Instance UI shows inheritance chain and switch overrides |
| `.../Tools/SequencerEditMode.h` | Binds entities, keys nine transform channels plus camera cuts; auto-key/loop/rate |
| `.../Tools/PropertyMatrixTool.h` | Rows are objects, columns properties; bulk edit keeps per-row baselines |
| `.../PrefabEditor/PrefabEditorTool.h` | Variants have a parent slot; root cannot be deleted or duplicated |
| `.../ContentBrowserEditorTool.cpp` | Import dialog supports "Apply to all" and "Reimport From File" (`:2480`, `:3132`) |
| `resources/CrystalEngine/.../Docking/FDockspace.h` | `FDockspaceFilter` filters by major/minor type and allowed dock IDs |
| `resources/CrystalEngine/.../Docking/FDockTabItem.h` | Tabs expose `CanBeDetached`, `DetachItem`, `IsDetached` |
| `resources/imgui/imgui.h`, `imgui.cpp`, `imgui_demo.cpp` | `1.93.1 WIP`; no docking symbols; demo has Property Editor/Multi-Select examples, not widgets |
| `engine/editor/src/EditorApp.cpp` | `:147` warns save is deferred; `reset_scene()` clears with no dirty prompt |
| `engine/editor/src/Panels.cpp` | Assets draw every entry (`:740-777`); console keeps 10k lines, no clipper (`:849-887`) |
| `engine/editor/src/AssetDatabase.cpp` | Synchronous recursive scan; `.prefab`/`.mat` classified, not loaded |
| `engine/editor/include/whale/editor/reflect/Property.h` | Eleven `PropertyKind` values; no asset/entity/array kind |
| `engine/editor/include/whale/editor/UndoStack.h` | 128-entry function-pair stack, not structural commands |
| `engine/editor/include/whale/editor/Selection.h` | Ordered multi-selection with stale-handle pruning |
| `engine/editor/include/whale/editor/EditorScene.h` | Owns GPU meshes/textures and two material instances per entity; device loss rebuilds them |
| `tools/bindgen/src/EmitCSharp.cpp` | Emits blittable/`fixed` mirrors, not function or event bindings |
| `docs/golden-images.md` | `--golden` disables TAA/auto-exposure; mismatch exits 2; 2/0.5%/0.98 defaults |
