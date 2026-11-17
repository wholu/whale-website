---
title: "C# scripting host prototype (M17)"
---
# C# scripting host prototype (M17)

`engine/scripting` embeds CoreCLR in-process through `hostfxr` and resolves a
managed static entry point by name. This document describes the M17 host
skeleton. The gameplay binding surface, collectible-generation reload, and
frame-boundary swap built on top of it are documented in
`docs/gameplay-scripting.md` (M17.3).

The target is graphics-independent: it links `whale_core` only, never `platform`,
`rhi`, or the renderer. It is added outside the `WHALE_BUILD_GRAPHICS` block and
builds with `-DWHALE_BUILD_GRAPHICS=OFF`.

## What works

- Dynamic `hostfxr` discovery and loading, with no link-time dependency on .NET.
- One process-lifetime CoreCLR runtime shared by every host instance.
- Loading a managed assembly and resolving
  `[UnmanagedCallersOnly(CallConvs = new[] { typeof(CallConvCdecl) })]`
  `static int Method()` entry points through
  `load_assembly_and_get_function_pointer`.
- Repeated create/load/call/destroy cycles in one process.
- Thread-local error reporting across the C ABI.
- A collectible `AssemblyLoadContext` smoke type that loads the test assembly
  into a second context, unloads it, and verifies collection.

## Layout

```
engine/scripting/
  include/whale/scripting/ScriptApi.h   public C ABI (C-compatible)
  src/HostFxr.h/.cpp                  discovery, dynamic loading, runtime init
  src/ScriptHost.cpp                  C ABI implementation, host lifetime
  CMakeLists.txt                      whale_scripting (core only)
tests/scripting/Smoke/                net10.0 managed smoke assembly
tests/unit/scripting/test_script_host.cpp
```

`ScriptApi.h` is the only contract across the native/managed boundary. It uses
fixed-width integers, pointers, and an opaque `WhaleScriptHost`; no C++ types
cross it. `WHALE_SCRIPT_API_VERSION` is `2`, and `WHALE_SCRIPT_ABI_HASH` is the
FNV-1a 64 of the canonical `WHALE_SCRIPT_ABI_SIGNATURE` in the same header. The
signature covers the host config, entry shape, all exports, and the gameplay
callback table.
`ScriptHost.cpp` static-asserts that the constant matches the signature, so an
edits-without-bump mistake fails the C++ build.

## Host lifetime

```c
WhaleScriptHostConfig config = {0};
config.struct_size = sizeof(config);
config.abi_version = WHALE_SCRIPT_API_VERSION;
config.runtime_config_path = "path/to/Smoke.runtimeconfig.json";

WhaleScriptHost* host = whale_script_host_create(&config);
WhaleScriptEntryPoint run = NULL;
whale_script_host_load_assembly(host, "path/to/Smoke.dll",
                              "Smoke.SmokeRunner, Smoke", "Run", &run);
int result = run();          /* 42 */
whale_script_host_destroy(host);
```

- `whale_script_host_create` validates the ABI and config, discovers/loads
  `hostfxr` once, initializes the runtime from the `.runtimeconfig.json`, and
  caches `load_assembly_and_get_function_pointer`.
- `whale_script_host_load_assembly` accepts an absolute assembly path, an
  assembly-qualified type name, and a public static method name. The method must
  use the C calling convention. Its function pointer stays valid until process
  exit; the assembly is not unloadable through this prototype API.
- `whale_script_host_destroy` frees only the host object. CoreCLR and `hostfxr`
  remain loaded, because CoreCLR cannot be safely unloaded. Never call a
  resolved entry point after destroying its host.
- `whale_script_last_error` returns the calling thread's last error as UTF-8.
  Ask for the length with `buffer = NULL`, then call again with a buffer.

The C ABI is thread-affine: create, load, destroy, and every resolved entry
point must be called on the same thread. The eventual script runtime will
marshal all managed entry points onto the main thread.

### hostfxr discovery

Discovery is dynamic and ordered:

1. `config.dotnet_root` (explicit developer override).
2. `DOTNET_ROOT` and, on Windows, `DOTNET_ROOT(x86)`.
3. App-local `<exe dir>/runtime/<rid>`, `<exe dir>/runtime`, and
   `<exe dir>/dotnet`.
4. `DOTNET_HOST_PATH`, then any `PATH` directory containing the `dotnet` host.
5. Platform defaults: `%ProgramFiles%\dotnet`, `%ProgramFiles(x86)%\dotnet`,
   `/usr/share/dotnet`, `/usr/lib/dotnet`, `/usr/local/share/dotnet`,
   `/opt/dotnet`, and `$HOME/.dotnet`.

Under the chosen root, the host scans `host/fxr/*/hostfxr.dll` (`.so`/`.dylib`
elsewhere) and picks the numerically highest version. If nothing is found, the
error names every `<root>/host/fxr` path searched. A missing runtime is a hard
test failure, not a skip: `tests/unit/scripting/test_script_host.cpp` prints the
last error and fails the test.

## Building and testing

```sh
cmake --preset windows-x64 -DWHALE_BUILD_GRAPHICS=OFF -DWHALE_BUILD_SAMPLES=OFF
cmake --build build/windows-x64
ctest --test-dir build/windows-x64 --output-on-failure
```

CMake finds `dotnet` (or fails configure with a clear message when
`WHALE_BUILD_SCRIPTING=ON`), then runs:

```sh
dotnet build tests/scripting/Smoke/Smoke.csproj -c Release \
  -o build/windows-x64/scripting/smoke-build \
  -p:BaseIntermediateOutputPath=build/windows-x64/scripting/smoke-obj/
```

The `whale_scripting_smoke` target copies `Smoke.dll`,
`Smoke.runtimeconfig.json`, and `Smoke.deps.json` to
`build/windows-x64/managed/Smoke/`, and `whale_tests` depends on it. The
`runtimeconfig.json` is generated by the SDK for `net10.0` with workstation
concurrent GC, tiered compilation, and invariant globalization. Nothing is
written into the source tree: both `obj` and build output live under the build
directory.

Set `-DWHALE_BUILD_SCRIPTING=OFF` on hosts that cannot install the .NET SDK; the
native target and its test source are then omitted entirely.

## Managed smoke assembly

`tests/scripting/Smoke/SmokeRunner.cs` exposes two entry points:

- `Run()` returns `42`, proving assembly load, type resolution, calling
  convention, and return marshalling.
- `CollectibleLoadContextSmoke()` loads `Smoke.dll` into a collectible
  `AssemblyLoadContext`, touches `CollectibleProbe`, calls `Unload()`, and
  forces a bounded `GC.Collect()` loop. It returns `0` when the loaded assembly
  was reclaimed, `2` when it survived the loop, and a negative value if loading
  failed.

## Limitations (prototype)

- **No reflection registry / bindings in the core host.** The M17.3 gameplay
  layer (`engine/scripting/gameplay` + `managed/Gameplay`) adds generated
  bindings for `Transform`, `Name`, `SpinnerComponent`, and `Entity`. The host
  in this file remains deliberately scene-independent.
- **No hot reload in this prototype API.** `whale_script_host_load_assembly`
  still resolves from the default context. M17.3 adds a separate gameplay
  callback table (`whale_script_host_load_gameplay`) with collectible
  `AssemblyLoadContext` generations and a frame-boundary swap; see
  `docs/gameplay-scripting.md`.
- **One entry shape.** Only `static int32_t Method(void)` with
  `CallConvCdecl` is supported. Arguments, structs, delegates, exceptions, and
  callbacks are future work.
- **No managed shutdown hook.** `destroy` does not call managed teardown; the
  runtime remains alive until process exit. This matches the CoreCLR embedding
  contract but means no managed finalizers are run by the engine.
- **Synchronous, main-thread host.** No `SynchronizationContext`, task pumping,
  per-frame tick, or thread-affine assertions yet.
- **Host runtime is not bundled.** Discovery relies on a machine-wide .NET 10
  runtime during the prototype. Shipped builds must ship a pinned runtime under
  `runtime/<rid>` (discovery already prefers that layout).
- **No diagnostics policy.** `DOTNET_EnableDiagnostics=0`, GC/heap counters,
  allocation budgets, and throttled logging arrive with the real runtime layer.
- **Test assembly is built for the test only.** There is no
  `engine/scripting/managed/Whale.Scripting` bootstrap assembly yet.

## Next steps

1. **Reflection registry.** Add `whale/core/Reflect.h` (`TypeInfo`, `FieldInfo`,
   offsets/sizes/flags), extend `ComponentInfo` with field metadata and
   `schema_hash`, and add a deterministic dump target.
2. **Bindgen.** Generate the append-only C ABI (`WhaleApi`, status codes), C++
   thunks, and C# mirrors from the registry, with CI checking a clean tree.
3. **Managed bootstrap.** Add `Whale.Scripting` with a `Bootstrap(args)` entry,
   ABI/manifest check, layout validation, main-thread `SynchronizationContext`,
   and `ScriptHost`.
4. **Bindings.** ECS component read/write, views/snapshots, `TransformSystem`
   routing, names as UTF-8, and event subscriptions.
5. **Lifecycle and hot reload.** Generation state, collectible ALC per script
   build, schema validation, property rebind/rollback, and bounded unload
   verification. See `docs/design/scripting-adr.md` and
   `resources/.analysis/specs/M17-csharp.md`.
6. **Packaging.** Ship a pinned self-contained CoreCLR under `runtime/<rid>`,
   add a `--no-scripts` mode, and disable diagnostics in shipped builds.

## Merge notes

The target is self-contained, but `tests/CMakeLists.txt` and
`engine/CMakeLists.txt` are shared hotspots. Other milestones touching those
files should keep the `WHALE_BUILD_SCRIPTING` block outside
`WHALE_BUILD_GRAPHICS`, keep the `whale_scripting_smoke` dependency on
`whale_tests`, and preserve the `WHALE_SCRIPTING_TEST_*` compile definitions.
