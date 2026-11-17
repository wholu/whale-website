---
title: "ADR: C++ core, C++-first gameplay, C# optional"
---
# ADR: C++ core, C++-first gameplay, C# optional

- Status: accepted (revised 2)
- Date: 2026-11-01
- Supersedes: the C++-only gameplay draft and the C#-default revision

## Revision 2: gameplay is C++-first

The engine supports both, but the default is:

- **C++ is the primary gameplay language.** Samples, shipping gameplay, and anything that
  owns simulation state are C++.
- **C# is optional.** It stays for editor extensions, tools, mods, prototyping, and teams
  that prefer it; it is not required to ship a game.
- A project may choose C# as its gameplay language, but that is a project decision, not an
  engine requirement.

Why: C++ has no interop boundary, no GC, one debugger, deterministic layout, and direct
access to ECS/physics/animation. C# wins on iteration and approachability, and the hot
reload path is already built, but paying CoreCLR size/GC/marshalling for every game is the
wrong default.

Decision rule:

| System | Language |
|---|---|
| Owns per-frame state, physics, animation, rendering, netcode | C++ |
| Gameplay systems that touch those every tick | C++ |
| Content glue, one-off behaviours, prototypes | either; C# if iteration matters |
| Editor tools, importers, mods, UI panels | C# is a good fit |
| Performance-critical shipping gameplay | C++ |

Do not implement the same system twice in both languages. One owner per system.

## Decision

- **Engine and runtime: C++23.** Renderer, RHI, ECS, physics, audio, editor, asset pipeline, job system.
- **Native gameplay: C++23.** Performance-critical systems and engine-adjacent gameplay remain C++.
- **Scripting for game developers: C#.** CoreCLR host, source-generated bindings, collectible `AssemblyLoadContext` for hot reload.
- **Data-driven scenes/prefabs** remain the first authoring layer; code is the escape hatch.
- **No Lua and no custom scripting language** in the MVP. Lua can be added later for modding; a custom VM is out of scope.

## Why C# for gameplay

1. **Audience.** Unity/UE-adjacent developers already know C#; the language is approachable without exposing engine internals.
2. **Tooling.** IDEs, debuggers, analyzers, NuGet, async, and a mature ecosystem.
3. **Iteration.** Collectible ALC hot reload is practical; compile times are acceptable for gameplay-sized assemblies.
4. **Safety.** No raw pointers by default; the binding layer exposes handles and value types.
5. **Separation.** C++ keeps the hot path; C# keeps gameplay logic and content glue.

## Why C++ stays the core

1. Direct Vulkan/Jolt/ImGui/SDL integration.
2. No marshalling in the render loop; ECS components stay blittable.
3. One native debugger and one sanitizer run for the runtime.
4. UE-class renderer work is C++ by nature.

## Architecture

```
C++ engine/runtime
  ├── C ABI / generated bindings
  ├── C# gameplay assemblies (CoreCLR, collectible ALC)
  └── C++ native gameplay modules (optional, for systems)
```

- The engine owns persistent state (ECS, assets, physics). C# behaviours are bound to entity handles.
- Bindings are **source-generated** from the reflection registry, not hand-written per type; no per-frame marshalling of component arrays.
- Structs passed across the boundary are blittable; large data stays in the engine and is accessed by handle.

## C# API shape

```csharp
public sealed class PlayerController : ScriptBehaviour
{
    [Property] public float Speed = 5.0f;
    [Property] public float JumpSpeed = 5.5f;

    public override void OnStart() { }
    public override void OnUpdate(float dt)
    {
        var transform = Entity.Get<Transform>();
        transform.Position += Input.MoveAxis * Speed * dt;
        Entity.Set(transform);
    }
}
```

Native C++ gameplay remains available for systems that need direct access.

## Hot reload

1. Game assemblies load into a collectible `AssemblyLoadContext`.
2. On rebuild, quiesce the frame, unload the old context, load the new assembly, rebind behaviours by type name + entity id.
3. Engine state survives; if the schema is incompatible, keep the old assembly and report an error.
4. Bindings carry a version hash; refuse mismatches.

## Consequences and mitigations

| Cost | Mitigation |
|---|---|
| CoreCLR hosting complexity | hostfxr bootstrap isolated in `engine/scripting`; Lumina/B3D references |
| GC pauses | keep gameplay allocations bounded; no per-frame component copies; server GC off |
| Marshalling | blittable structs, handles, source-generated accessors |
| AOT/console later | NativeAOT/IL2CPP-style path is a separate milestone; desktop first |
| Binding drift | generate from reflection data; compile-time hash check |
| Two languages | strict boundary: C# never includes engine headers; C++ never depends on C# |

## Phasing

1. **M14:** stable C++ gameplay API + reflection + serialization.
2. **M17:** C# host, source-generated bindings, hot reload, component/property access, events.
3. **M18 (optional):** Lua for modding, only if a sandbox is required.
4. Visual scripting, if ever, is an editor product on top of the same reflection data.

## Guardrails

- No engine-internal headers in C# bindings; only the public C ABI.
- No exceptions across the boundary; errors become result codes.
- No C# in the render loop or job scheduler hot path.
- Every binding has a test; every hot reload has a rollback path.
