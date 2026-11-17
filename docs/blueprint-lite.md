---
title: "Blueprint-lite (E7)"
---
# Blueprint-lite (E7)

Status: implemented. Module: `engine/blueprint` (graphics-free) plus
`engine/editor/.../BlueprintSession` and the editor `Blueprint` panel.
Contract: `docs/design/editor-tools-spec.md` section 7 and the E7 behavior spec.

The runtime never interprets authoring nodes. `Compiler` lowers a `Graph` to
register bytecode; `VM` executes only that program. The editor owns the graph,
the runtime owns compiled assets and instances, and the debugger is a policy
object called from the VM instruction loop.

## Graph model

`engine/blueprint/include/whale/blueprint/Graph.h`

- Two graph kinds: `Event` and `Function`.
- Nodes, pins, links and variables have stable `u64` GUIDs allocated from
  `Graph::next_guid`; moving a node never renumbers them.
- Pins carry `Exec | Bool | Int | Float | String`, a direction, a default
  literal, and a `required` flag. An input pin accepts exactly one link; an
  output can fan out.
- V1 nodes: `Event`, `FunctionEntry`, `FunctionResult`, `Branch`, `Sequence`,
  `Compare` (`== != < <= > >=`), `Arithmetic` (`+ - * /`), `Call`, `VariableGet`,
  `VariableSet`, `Literal`, all with pure/impure flags where they apply.
- V1 events: `BeginPlay`, `Tick`, `Interact`, `TriggerEnter`, `TriggerExit`,
  `Timer`, `Custom`. Payloads enter parameter registers: Tick/Timer get a float,
  Interact/Trigger get an entity handle.
- `validate_graph()` checks GUID uniqueness and ownership, link direction/type,
  single input links, missing node pins, variable references, per-kind graph
  rules, duplicate event keys, and execution/data cycles.
- `Graph::connect()` enforces direction, type, self-link and one-link-per-input;
  `remove_node()` drops the node's links.

The demo graph (`build_demo_door_graph`) is the editor's `BP_CourtyardDoor`:
BeginPlay sets `Gold=3, DoorOpen=true`; Tick branches on `Gold > 0`, calls
`door.open(DeltaSeconds)`, decrements `Gold`, otherwise calls `door.closed`.

## `.whalebp` format

`engine/blueprint/include/whale/blueprint/GraphIO.h`

Versioned JSON, format 1, written in graph order with GUIDs as decimal strings.
Nodes, pins, links and variables keep their order, so a save/load/save cycle is
byte-identical and graphs diff cleanly. Unknown versions are rejected. Authoring
JSON is never loaded by the runtime; the editor compiles it into a `Program`.

## Bytecode

`engine/blueprint/include/whale/blueprint/VM.h`

Each instruction is `u16 opcode`, `u8 dst`, `u8 a`, `u8 b`, `s32 imm`
(12 bytes with alignment; static-asserted). A program owns:

- `code` and a parallel `code_nodes` array (instruction -> source node, used by
  the debugger and execution-wire highlight);
- one `Chunk` per event or function, with parameter/return types, `[begin,end)`,
  and a register high-water mark;
- interned constants and strings (strings are indices, not owning values, so
  stepping does not allocate);
- a variable schema (`GUID`, name, type, default, exposed).

Opcodes: `Nop, LoadConst, Move, CopyVar, StoreVar, Add/Subtract/Multiply/Divide,
Compare{Equal,NotEqual,Less,LessEqual,Greater,GreaterEqual}, Not, Jump,
JumpIfFalse, CallNative, CallGraph, Return, Trace, End`.

Execution flow is linearized from each event/function entry. Branch emits
`JumpIfFalse` plus a jump over the false arm; Sequence concatenates its exec
outputs (deterministic link order); VariableSet lowers its value expression then
`StoreVar`; FunctionResult lowers its return expression then `Return`. Data
expressions are compiled into caller-provided registers with a free-list
allocator. Each call frame has its own register window and parameters are copied
into registers `0..n-1`. Call depth is capped at 16.

`CallNative` goes through `NativeLibrary` (`std::unique_ptr` storage keeps
function pointers stable when the host registers more functions after compile).
`CallGraph` is implemented in the VM and used by function-graph execution; the
current compiler only emits native calls from graph nodes, so a function graph is
invoked through `Runtime::call_function`.

The VM keeps one instance variable block (`GUID`-indexed at compile time),
persistent frames across a breakpoint pause, and no per-step heap allocation.
Errors (bad index, division by zero, incompatible comparison, native throw) stop
the run and return a concrete message. The instruction budget defaults to 10,000
per event invocation; exceeding it returns `BudgetExceeded`, clears frames, logs
`blueprint.vm`, and lets the runtime disable the offending instance.

## Runtime, events, hot reload

`engine/blueprint/include/whale/blueprint/Runtime.h`

- `add_asset(name, graph)` compiles and caches `Program` by FNV-1a graph hash.
  Compilation failure stores diagnostics and a null program.
- `spawn(asset)` creates an instance with default variables.
- `dispatch(kind,args,target)`, `dispatch_custom(name,...)`, `begin_play()`, and
  `tick(dt)` run event chunks. Dispatch stops at the first debugger pause so a
  paused VM keeps its frame; the next tick does not restart it.
- `call_function(instance,args,count,out)` runs a function-graph chunk and
  returns the `Return` value.
- `reload_asset(id, graph)` recompiles on a worker-free synchronous path, swaps
  the program at the next safe call, and migrates variables:
  - match by GUID, then by name + type;
  - same type -> preserve the live value;
  - type change, new variable -> reset to default with a warning;
  - removed variable -> warning;
  - compile failure keeps the last good program and every live value;
  - graph hash cache reuses an identical program (`from_cache`).
- A paused instance is unpaused on reload because its frames point at the old
  program; breakpoints are GUID-based and survive.

## Debugger

`engine/blueprint/include/whale/blueprint/Debugger.h`

- Node breakpoints (fire on node entry, not every lowered instruction) and
  instruction breakpoints (`chunk,pc`).
- Pause-all arms one pause; continue/step/clear breakpoints.
- Step executes exactly one instruction and stops at the next.
- Capture: entry name, chunk/pc, instruction count, call frames, variables, and
  watches sampled by name.
- `previous_node` feeds the editor's orange wire; `node` feeds the green
  execution wire.
- `notify_finished` reports completion, watchdog, and error status.

## Editor panel

`engine/editor/src/Panels.cpp` (`Blueprint`), `BlueprintSession`.

- Toolbar: BeginPlay, Tick, Continue, Step, Pause All, Compile, Hot Reload +1,
  Save, Load, Add, Frame All, Delete Node.
- Canvas: pan (middle drag), zoom (wheel), node drag, output->input link drag,
  right-click node menu (toggle breakpoint/delete), right-click canvas add menu,
  Frame All fit, graph grid, type-coloured pins and wires.
- Debug pane: enabled toggle, pause reason, entry/pc/instruction count,
  variables table, watch add/remove, breakpoint list with clear, diagnostics,
  and hot-reload preserved/reset/warning summary.
- Paused node gets a green border and "executing" tag; current wires are green,
  previous-node wires orange; breakpoint nodes show a red dot.
- `--blueprint` loads the demo, runs BeginPlay, sets a breakpoint on the
  decrement node, runs one tick, and focuses the panel. This is the
  `editor-e4-debugger.png` capture path.

## Tests

`tests/unit/blueprint/test_blueprint.cpp` (headless, no GPU):

- byte-stable `.whalebp` round-trip and disk load;
- demo Tick/Branch/variable/native-call behavior and determinism (two runs);
- every V1 event kind plus a custom event dispatch;
- function graph call returning a value;
- node breakpoint, watch, step, continue, previous-node capture, instruction
  breakpoint;
- pause-all;
- hot reload preserving matching values, resetting new ones, cache reuse, and
  keeping the last good program on compile failure;
- VM watchdog budget and frame teardown;
- validation diagnostics (type mismatch, exec cycle) and unknown-native compile
  error; unknown format version rejection.

## Sources read

| File | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/CoreUObject/Public/UObject/Script.h` | `EX_Breakpoint = 0x50`, `EX_JumpIfNot`, `EX_Let`, `EX_VirtualFunction`/`EX_FinalFunction`, and the `FFrame` execution model; breakpoints are editor-only and otherwise behave like `EX_Nothing` |
| `resources/UnrealEngine/Engine/Source/Editor/BlueprintGraph/Classes/K2Node_IfThenElse.h` | Branch exposes `GetConditionPin()` and `GetElsePin()` and delegates lowering to an `FNodeHandlingFunctor`; our Branch carries condition/true/false pins and compiles inline |
| `resources/UnrealEngine/Engine/Source/Editor/BlueprintGraph/Classes/K2Node_CallFunction.h` | `FunctionReference`, `bDefaultsToPureFunc`, and `ENodePurityOverride` (`Unset/Pure/Impure`); our Call node stores a native name and a `pure` flag |
| `resources/UnrealEngine/Engine/Source/Editor/BlueprintGraph/Classes/K2Node_Event.h` | `EventReference`, `bOverrideFunction`, `CustomFunctionName`, `DrawNodeAsEntry`; our Event node carries kind/custom name and is a chunk entry |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/EdGraph/EdGraphPin.h` | `FEdGraphPinType` (`PinCategory`/`PinSubCategory`), `EEdGraphPinDirection`, `DefaultValue`, and the input-pin connection rule; mirrored by `PinType/PinDirection/default_value` and single input links |
| `resources/UnrealEngine/Engine/Source/Editor/Kismet/Private/BlueprintDebugger.h` | Debugger is a global service with `SetDebuggedBlueprint` and a pimpl; we keep a per-runtime `Debugger` policy instead of editor globals |
| `resources/UnrealEngine/Engine/Source/Editor/Kismet/Public/BlueprintEditor.h` | `ClearAllBreakpoints`, `DisableAllBreakpoints`, `EnableAllBreakpoints`, and custom debug objects; our Clear/breakpoint toggle covers the V1 subset |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/EdNodeGraph.h` | `FGraphDebugContext` carries `bEnabled`, `bFlowLinks`, `PinValues`, and `ActiveNodes` for the debug overlay; our panel draws the same concepts (green current wire/node, values) from `DebuggerState` |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/NodeGraphOps.h` | `ConnectPins` applies the schema and the single-link input rule; `EdNodeGraph.h` stores connections as pin-id pairs; our `Graph::connect` mirrors both |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/NodeGraph/EdNodeGraph.h` | Nodes are looked up by stable id (`FindNode(int64)`) and `FindPinByGUID`; our graph uses `Guid` for nodes, pins and links |

## Gaps / deferred

- Latent nodes, timelines, arrays/maps, delegates, casting, inheritance,
  interfaces, macros, replication, and construction scripts (explicitly
  deferred by the spec).
- Graph-to-graph calls inside an event graph: the VM supports `CallGraph` and
  frames, but the compiler only emits native calls; function graphs run through
  `Runtime::call_function`.
- No per-node `CallGraph` authoring UI; `BlueprintSession` invokes function
  assets directly.
- Autosave/undo integration for graph edits is not wired; the editor marks the
  graph dirty and `Compile`/`Hot Reload` applies it. The existing scene undo
  stack does not yet record graph snapshots.
- Function graphs use one entry/result pair per asset. Multiple functions per
  asset, events on scene entities (component wiring), and replication are
  follow-ups.
- The demo's `door.open`/`door.closed` natives are editor host functions, not
  scene component bindings; attaching instances to `Registry` entities is the
  V2 integration point.
- UI regression coverage is the manual `--blueprint --frames` screenshot; the
  headless suite covers VM/debugger/reload semantics.
