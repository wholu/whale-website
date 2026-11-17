---
title: "Native plugin ABI (P1)"
---
# Native plugin ABI (P1)

Status: implemented in `engine/plugin`, sample in `plugins/hello`, tests in
`tests/unit/plugin`, negative fixtures in `tests/plugins`.

This is the native boundary described in
[`docs/design/platform-build-spec.md`](/whale-website/design/platform-build-spec/) section 5.
A plugin is a shared library that exports one entry point and sees only a C
header. No C++ class, STL type, exception, RTTI, or engine-owned allocation
crosses the boundary.

## Contract

`engine/plugin/include/whale/plugin/PluginApi.h` is both the C and C++ include.
It is checked as C11 at build time.

```c
const WhalePluginDescriptor* whale_plugin_query(uint32_t host_abi,
                                            const WhaleHostApi* host);
```

- `host_abi` is `WHALE_PLUGIN_API_VERSION` (currently `1`).
- `host` is a table of function pointers: log, alloc/free, register system,
  register command, request unload, entity count/exists, asset lookup, and frame
  index. Every callback receives `host->user` as its first argument.
- A plugin returns a descriptor whose first fields are `struct_size` and
  `api_version`, or `NULL` to refuse the host.
- An optional `whale_plugin_last_error(char*, int32_t)` export explains a refusal.
  The buffer is `WHALE_PLUGIN_ERROR_CAPACITY` (512) bytes.
- Strings are UTF-8 pointer-plus-length. They are not NUL terminated unless
  documented.

Descriptor fields: name, version, inclusive host ABI range, platform mask,
optional initialize/shutdown hooks, and opaque plugin state.

### Versioning

- `WHALE_PLUGIN_API_VERSION` changes only for an incompatible struct or export
  change.
- `WHALE_PLUGIN_ABI_HASH` is FNV-1a 64 over `WHALE_PLUGIN_ABI_SIGNATURE`.
  `engine/plugin/src/PluginApi.cpp` static-asserts the pair, and the tests check
  the layout offsets so a field move is visible in review.
- Additive fields are appended and read only after checking `struct_size`.
  Deprecated fields last one major revision.
- `plugin.json` declares `abi.min` / `abi.max`. The host rejects a manifest or
  descriptor outside `WHALE_PLUGIN_API_VERSION` before any callback is used.

## Manifest

`plugin.json` sits next to the shared library:

```json
{
  "name": "hello",
  "version": "1.0.0",
  "entry": "whale_plugin_query",
  "abi": { "min": 1, "max": 1 },
  "platforms": [ "windows-x64", "windows-arm64", "linux-x64",
                 "linux-arm64", "macos-universal" ]
}
```

- `name`, `version`, `abi`, and a non-empty `platforms` array are required.
- `entry` defaults to `whale_plugin_query`.
- `binary` is optional. When omitted the host resolves `hello.dll`,
  `libhello.so`, or `libhello.dylib` relative to the manifest. Relative
  `binary` values must not contain `..`.
- Unknown platform tokens and duplicate JSON keys are rejected with the byte
  offset in the error.
- The manifest name must match the descriptor name.

## Load, unload, and hot reload

`whale::plugin::PluginHost` owns libraries and registrations:

```cpp
PluginHost host;
std::string error;
if (host.load("plugins/hello/plugin.json", error) != WHALE_PLUGIN_OK) { ... }

host.begin_frame();
host.run_systems(delta_seconds, error);
host.execute_command("hello.echo", "text", result, error);
host.end_frame();

host.unload("hello", error);
```

- Load: parse manifest -> check host ABI and platform -> load library -> resolve
  entry -> call query -> validate descriptor -> call initialize -> commit
  registrations.
- Every registration is validated (non-empty, unique, non-null callback). A
  rejected registration makes the whole load fail and the library is closed.
- Unload: run shutdown -> remove every registration -> close the library. No
  function pointer into the module survives.
- Unload and reload return `WHALE_PLUGIN_BUSY` while `begin_frame()` is active or
  while any plugin callback is on the stack. Native hot reload is a
  development-only feature; shipping uses restart-based updates.
- The host is a main-thread object and is not internally locked. Plugins are
  trusted and must stop their own threads before unload. Windows `FreeLibrary`
  blocks while a thread is inside the module.

## Sample and tests

- `plugins/hello` builds as `hello` with no engine link. It registers
  `hello.tick` during query and six commands during initialize. Commands cover
  echo, tick counter, reset, unload request, host allocation, and the ECS/asset
  stubs.
- `tests/unit/plugin/test_plugin.cpp` covers manifest parsing, ABI constants
  and layout, load/query/run/unload, 100 unload/load cycles, reload at frame
  boundaries, `WHALE_PLUGIN_BUSY` from a callback, duplicate names, and ABI hash,
  ABI range, platform, missing entry, missing binary, and registration-fault
  rejection.
- `tests/plugins` builds real negative shared libraries: `bad_abi`,
  `bad_hash`, `missing_entry`, and `registration_fault`.

## Integration points and gaps

- `entity_count`, `entity_exists`, and `find_asset` are deliberate stubs until a
  scene/asset bridge is assigned. The ABI shape is stable; the host can fill in
  the callbacks without changing plugins.
- Command results are limited to 64 KiB. A command that requests more fails
  with `WHALE_PLUGIN_CALLBACK_FAILED`.
- There is no thread registry. The host protects against reentrant unload by
  tracking callback depth, but it cannot prove a plugin's own threads have
  stopped. Trusted, signed plugins are required.
- The sample is not auto-loaded. Shipping auto-load is off by design; an
  integration layer chooses which manifests to load.
- The ABI hash is checked at compile time and test time; a tool that dumps the
  full descriptor for signing can be added when the plugin registry/loader UI
  lands.
