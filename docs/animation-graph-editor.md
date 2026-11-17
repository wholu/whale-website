---
title: "Animation Graph Editor (A1)"
---
# Animation Graph Editor (A1)

Status: implemented.

This is the authoring half of the A1 backlog item: a node canvas for
Clip/Sequence/Blend1D/Layered/Additive/StateMachine graphs, a compiler that lowers the
document to the existing `whale::anim` runtime, versioned save/load, and a live preview
inside the editor.

## 1. Boundary

- `engine/editor/include/whale/editor/AnimGraphDocument.h` and
  `engine/editor/src/AnimGraphDocument.cpp` are graphics-independent (editor core).
  They own the authoring model, validation, JSON codec, compiler, and preview clock.
- `engine/editor/src/AnimGraphPanel.cpp` is the ImGui panel (editor app). It owns no
  runtime semantics: every preview frame goes through `AnimGraphPreview`.
- The only animation-runtime change is `AnimationGraph::add_external_pose()` /
  `set_external_pose()` / `node_pose()` in `engine/animation`. State-machine nodes use
  the external-pose source to inject a `Player` pose; there is no second evaluator.

## 2. Authoring model

Nodes carry a stable `u64` ID, a canvas position, and a kind. Edges are pose wires with
a named destination pin. Pin types are `Pose` today; the type tag is kept so Value or
StateFlow pins can be added without changing the file format.

| Kind | Inputs | Output | Authored data |
|---|---|---|---|
| Clip | - | Pose | clip reference, play rate, loop |
| Sequence | - | Pose | ordered clip list, play rate, loop |
| Blend1D | - | Pose | `(position, clip)` samples, live position, play rate, loop |
| Layered | Base, Layer | Pose | alpha, optional per-bone mask |
| Additive | Base, Additive | Pose | alpha |
| StateMachine | - | Pose | states, transitions, default state |
| Output | Pose | - | single graph root |

Clip references are names. A name that does not match falls back to `#N` or a bare
integer index, which keeps graphs authored before a source had clip names usable.
Blend samples are sorted by the runtime, so the editor does not reorder them.

Connections are rejected when the source has no pose output, the destination pin does
not exist, the target is the node itself, or the wire would close a cycle. A second
wire to the same input replaces the first. The Output node is not removable.

### State machines

A state machine node owns its states and transitions inline (the Lumina model: the
state-machine canvas is a sub-graph owned by the node). A state is `(name, clip, speed,
loop)`; a transition is `(from, to, conditions, blend duration, priority, exit time,
reset target, consume trigger)`. Conditions compare a graph parameter with one of the
six `CompareOp` values. Parameters are graph-scoped `float`/`bool`/`trigger` entries.

Compilation maps states to `anim::State`, transitions to `anim::Transition`, and
conditions to `anim::Condition` with `hash_name`. The preview seeds
`anim::ParameterSet` from the document defaults and exposes live overrides.

## 3. Compilation

`compile_anim_graph(document, skeleton, clips)`:

1. Runs `validate()` and returns the diagnostics unchanged if any error exists.
2. Walks the pose inputs from the Output node with a DFS, detecting cycles and
   producing a deterministic topological order.
3. Emits existing runtime nodes in that order:
   - Clip -> `AnimationGraph::add_clip`
   - Sequence -> `add_sequence`
   - Blend1D -> `add_blend1d`
   - Layered -> `add_layered(base, layer, alpha, mask)`
   - Additive -> `add_additive(base, additive, alpha)`
   - StateMachine -> `add_external_pose()` plus a compiled
     `StateMachine`/`Player`/`StateMachineRuntime`
   - Output -> aliases its input's runtime index; it emits no node.
4. Binds the graph and every state-machine player to the source.

`evaluate(graph_time, dt, out)` first ticks each state machine
(`update_state_machine` + `Player::update`), injects the resulting pose into its graph
node, then calls `AnimationGraph::evaluate`. Pausing passes `dt = 0`, which still
evaluates parameters but does not advance clocks.

The DFS order guarantees every composition input is emitted before its consumer, so
`add_layered`/`add_additive` cannot see a forward reference. Because the Output node
emits nothing and is last in DFS order, the graph's last runtime node is the Output
input; `AnimationGraph::evaluate` writes that pose.

## 4. Validation and diagnostics

`validate(clips, skeleton)` reports errors for: missing/duplicate node IDs, missing or
multiple Output nodes, dangling or duplicate wires, missing pose outputs, cycles,
unknown clips, empty sequences/blends, missing Layered/Additive inputs, missing Output
input, empty/duplicate states, out-of-range default state, unknown transition states,
unknown condition parameters, negative durations/exit times, and non-finite values.
Warnings cover orphan nodes, alpha outside `[0,1]`, mask length mismatches, duplicate
blend positions, trigger conditions with a comparison, and bool comparisons outside
`{0,1}`.

A failed compile leaves the previous compiled graph untouched (last-good behaviour),
matching Lumina's `AnimGraphOps::Compile` contract. Diagnostics are presented in the
panel and clicking one focuses its node.

## 5. Asset format

`.whaleanim` is versioned JSON with stable IDs and document order preserved, so a
save/load round trip is byte stable:

```json
{
  "format": "whale-anim-graph",
  "version": 1,
  "name": "Locomotion",
  "source": "character.gltf",
  "next_id": 9,
  "output": 8,
  "parameters": [{ "name": "speed", "type": "float", "default_float": 0, "default_bool": false }],
  "nodes": [
    { "id": 1, "kind": "clip", "title": "", "x": 20, "y": 20, "clip": "Idle", "play_rate": 1, "loop": true }
  ],
  "edges": [{ "from": 1, "to": 8, "to_pin": "Pose" }]
}
```

Writes are temp+rename; a failed parse leaves the previous document intact. The source
path is stored relative to the asset root when possible.

## 6. Editor panel

`Animation Graph` is registered with the editor panels and docked as a tab with the
viewport. It is hidden by default (`PanelState::anim_graph = false`) and toggled from
View.

- Canvas: pan (middle drag), zoom (wheel), node drag, output-to-input wiring, input
  click to disconnect, right-click add menu, Delete, Frame All.
- Source: glTF combo from the asset database, Reload source.
- Node tab: kind-specific editors including per-bone masks (all/none/subtree) and the
  full state/transition editor.
- Parameters tab: default values and live float/bool/trigger controls.
- Preview tab: play/pause, speed, scrubbable time, stick-figure skeleton preview, and
  "show selected node".
- Diagnostics tab: error/warning list with focus-on-node.
- Local snapshot undo/redo for graph edits (64 entries) and compile-on-edit (toggle).

## 7. Tests

`tests/unit/editor/test_anim_graph.cpp` covers:

- compiled Layered/Blend1D/Additive graph matches an equivalent hand-built
  `AnimationGraph` pose at the same time;
- byte-stable JSON round trip across every node kind, parameters, transitions, and
  edges;
- cycle rejection, input replacement, and node removal cleaning incident edges;
- structural validation errors (unknown clip, missing Layered input) and compile
  failure/success transitions;
- state-machine preview transition on a live float parameter;
- preview keeps the last good compile when a new compile fails.

## 8. Gaps

- No cooker product (`.kanim`) yet; the runtime consumes the document only through the
  editor compiler. A cook step can lower the same `AnimGraphDocument` to a binary
  product without changing the runtime mapping.
- State-machine states reference a single clip, not a nested blend tree. Nested
  machines/blend trees need an extra authoring layer; the compiler boundary is ready
  for it.
- No sync groups, notifies, montages, or 2D blend spaces (A2 scope).
- The preview is a 2D stick figure; a 3D viewport preview would reuse
  `ViewportRenderer` and the palette path.
- Multi-select/box-select/copy-paste and edge picking are not implemented.
- The clip reference is by name; renaming a clip in a reimport requires a relink pass.
- The asset browser does not classify `.whaleanim` yet, and the save/open path is typed
  rather than chosen through the native file dialog. Both are editor-shell integration
  work outside This feature's graph core.

## Sources read

| Path | Concrete fact used |
|---|---|
| `resources/LuminaEngine/Engine/Editor/Source/Animation/AnimGraphOps.h` | `Compile` leaves bytecode untouched when the compiler reports an error; state-machine canvases expose transitions separately |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/Animation/AnimGraphPin.h` | Pin types Pose/Value/StateFlow/Object; schema only connects equal types; unconnected value inputs compile to defaults; `bAllowMultipleConnections` |
| `resources/LuminaEngine/.../Animation/AnimGraphNode.h` | Nodes build pins and emit bytecode; the compiler walks topological order; unconnected pose input emits a bind-pose RefPose; per-pin saved defaults |
| `resources/LuminaEngine/.../Animation/Nodes/AnimGraphNode_ClipPlayer.h` | A clip player samples on a persistent looping clock with loop mode and speed pins |
| `resources/LuminaEngine/.../Animation/Nodes/AnimGraphNode_LayeredBlendPerBone.h` | Layered node exposes Base/Overlay/Alpha/Result; per-bone mask is alpha times mask weight |
| `resources/LuminaEngine/.../Animation/Nodes/AnimGraphNode_StateMachine.h` | State machine is a node inside the blend tree, outputs the active state pose, owns its own canvas, optional reset-on-entry |
| `resources/LuminaEngine/.../Animation/Nodes/AnimGraphNode_State.h` | States own blend trees and connect through StateFlow; Entry node selects the start state |
| `resources/UnrealEngine/Engine/Source/Editor/AnimGraph/Public/AnimGraphNode_StateMachineBase.h` | Editor state-machine graph is owned by the node and compiles to `FAnimNode_StateMachine` |
| `resources/godot/editor/animation/animation_tree_editor_plugin.cpp` | Tree editor provides pan-to-node and a bottom error panel (lines ~86-107, 511-590) |
| `engine/animation/include/whale/animation/Graph.h`, `src/Graph.cpp` | Nodes are topological; forward pass evaluates Clip/Sequence/Blend1D/Layered/Additive and returns the last pose |
| `engine/animation/include/whale/animation/StateMachine.h`, `src/StateMachine.cpp` | Float/bool/trigger parameters; transition priority then declaration order; triggers consumed on fire; `update_state_machine` drives a Player |
| `engine/animation/include/whale/animation/Player.h` | Single-track player with two clocks for cross-fades |
| `docs/design/editor-tools-spec.md` | Canvas GUIDs not indices; diagnostics focus nodes; failed compile keeps last good; graph undo is a snapshot |
