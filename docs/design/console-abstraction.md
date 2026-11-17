---
title: "Console Abstraction and NDA Boundary (P4)"
---
# Console Abstraction and NDA Boundary (P4)

Status: implemented seam, desktop stub. Owner: platform. Last updated: 2026-11-01.

Scope: public platform interface, null/desktop stub backend, build gating, the
NDA boundary, and save/network stubs. It does not ship a console SDK adapter,
certification forms, or a console RHI. Gate: the desktop build compiles with the
stub and the public tree contains no adapter code.

## 1. What is public

Three graphics-independent headers under `engine/platform/include/whale/platform/`:

| Header | Purpose |
|---|---|
| `Console.h` | Lifecycle, power state, user/profile, storage, network status, and system-UI function table plus the null backend and main-thread facade. |
| `SaveData.h` | Fixed-slot `SaveStorage` interface, desktop `FileSaveStorage`, and an adapter-backed store factory. |
| `Network.h` | `NetworkService` connectivity seam, desktop stub, and an adapter-backed service factory. |

The table is C-representable by construction: fixed-width integers, opaque
`void*` user state, and plain function pointers. No platform-holder type, header,
namespace, or name crosses it. `ConsoleApi::struct_size` is the first field and
`ConsoleApi::api_version` the second, so a host validates layout before reading
anything else. `kConsoleApiVersion` changes only for a layout break; additive
fields are appended and gated by `struct_size`.

Required entry points are `initialize` and `shutdown`. Every other pointer may be
null, in which case the facade reports `ConsoleStatus::Unsupported` instead of
dereferencing it. `power_state` defaults to `Running`, so a desktop boot never
waits for console lifecycle.

The facade (`Console`) is main-thread only, allocation-free, non-throwing, and
non-blocking. It routes to the registered adapter or to the static
`unsupported_console_api()` table. Registration rejects a null/empty name, a
version mismatch, a table smaller than this build's `ConsoleApi`, a missing
required entry point, or registration after initialization. `unregister`
restores the null backend after calling `shutdown` when needed.

## 2. Adapter boundary

The adapter is compiled from an out-of-tree directory selected at configure
time:

```powershell
cmake --preset windows-x64 `
  -DWHALE_ENABLE_CONSOLE_ADAPTER=ON `
  -DWHALE_CONSOLE_ADAPTER_DIR=C:\path\outside\the\repo
```

The directory must:

1. live outside `${CMAKE_SOURCE_DIR}` (CMake rejects an inside path);
2. contain a `CMakeLists.txt`;
3. define an OBJECT library named `whale_console_adapter`;
4. export `extern "C" void whale_console_adapter_register()`, which calls
   `whale::platform::register_console_api()` with a process-lifetime table.

`whale_platform_services` calls the registration entry point lazily from the first
`Console::initialize()`, so no static-initialization order couples the adapter to
the engine. If the option is on and the symbol is missing, the link fails; that
is the intended gate.

`WHALE_ENABLE_CONSOLE_ADAPTER=OFF` (the default) compiles the null backend. The
headless builds and tests the same target because the seam has no SDL,
Vulkan, or platform-holder dependency: `whale_platform` (the SDL window) is gated
inside `engine/platform/CMakeLists.txt`, while `whale_platform_services` always
builds.

## 3. Null and desktop behavior

| Surface | No adapter | Desktop adapter |
|---|---|---|
| `Console::initialize` | `Unsupported` | `Ok` after adapter initialization |
| `power_state` | `Running` | Adapter value; suspend/resume are normal paths |
| `poll_event` | no events | Drains until `false` |
| `current_user` | `Unsupported` | Sign-out, guest, signed-in, restricted |
| `storage_*` | `Unsupported` | Adapter quota/slots; see §4 |
| `network_info` | `Unsupported` | Connectivity, NAT, latency; see §5 |
| `show_system_ui` | `Unsupported` | Account, message, keyboard, store, error |

## 4. Save stub

`FileSaveStorage` is the desktop implementation, not a final save system:

- one `<root>/slot_NN.whalesave` file per slot, configurable quota and slot count;
- a 20-byte header: magic, format version, slot, payload size, CRC-32;
- writes stage through `slot_NN.whalesave.tmp`, flush, then atomically replace the
  slot (`MoveFileExW` with replace/write-through on Windows, `rename` elsewhere);
- reads reject wrong magic/version/slot, truncation, CRC mismatch, and
  undersized output buffers;
- quota accounting subtracts the slot being replaced, so an in-place save is not
  charged twice.

`make_console_save_storage()` returns an adapter-backed store only when an
adapter is registered, mapping `ConsoleStatus` to `SaveStatus`. It returns null
on desktop so callers can fall back to `FileSaveStorage` without platform
strings. G6 owns versioned migration, asynchronous writes, corruption recovery
policy, and cloud conflicts; this backend deliberately stops at atomicity and
integrity.

## 5. Network stub

`DesktopNetworkService` reports online, exposes a forced-offline switch for
offline-play testing, tracks suspend state, and never touches a socket or waits
on one. `make_console_network_service()` maps an adapter's `network_info` and
tracks suspend locally; if the adapter has no network entry point the status is
`Unknown` rather than a fabricated `Online`. Real transports stay in M18, and
certification reconnect/NAT behavior remains an M27 row with no owner yet.

## 6. Public-tree guard

`scripts/check-console-boundary.cmake` walks `engine/`, `samples/`, `managed/`,
and `tests/`, rejecting:

- paths containing `nda`, `console_sdk`, or `vendor_sdk` directory components;
- adapter-style `_console_adapter` directories;
- the markers `WHALE_NDA_BEGIN` / `WHALE_NDA_ONLY`;
- public includes under `whale/console/`.

It runs as the `whale_console_boundary` CTest and can be invoked directly:

```powershell
cmake -DSOURCE_DIR=. -P scripts/check-console-boundary.cmake
```

This guard catches accidental committed adapter material. It is not a legal
review and it does not prove the adapter itself is clean; that review stays
outside the repository.

## 7. Tests

`tests/unit/platform/test_console.cpp` covers:

- null backend: every call reports `Unsupported`, `shutdown` is safe, power state
  does not block;
- registration: version, layout, null API/name, missing entry point, duplicate
  registration after initialization;
- routing: lifecycle, suspend event drain, user/profile, storage info, network
  info, system UI, shutdown call count;
- optional entries reporting `Unsupported`;
- save round-trip, overwrite, delete, quota, slot bounds, buffer-too-small,
  CRC corruption, truncated header, bad magic;
- desktop network online/offline/suspend;
- adapter-backed save/network factories and `ConsoleStatus` → `SaveStatus`
  mapping.

## 8. Gaps

- No console SDK, kit, certification pass, or adapter exists; only the seam does.
- `FileSaveStorage` is not crash-durable under power loss: it flushes the stream
  but does not issue an OS-level flush (G6 owns durable async writes).
- Save format versioning/migration and cloud conflicts are G6, not P4.
- Network has no transport, reconnect policy, or NAT traversal; M18 owns those.
- `Console::initialize` is not idempotent by design; a second call re-enters the
  adapter. Callers own the boot/shutdown sequence.
- Registration and facade calls are documented as main-thread only. The adapter
  table pointer is atomic, but the adapter's own state is not synchronized.

## Sources read

| Source | Concrete fact used |
|---|---|
| `docs/design/platform-build-spec.md` §6 | Publish only `whale/platform/Console.h`: lifecycle, storage, user/profile, network, system-UI function pointers with a null `Unsupported` implementation; NDA adapter outside the public tree and no SDK types. |
| `docs/design/platform-build-spec.md` §8 P4 row | Deliverable includes the console stub and NDA skeleton; acceptance includes "stub builds everywhere". |
| `resources/.analysis/specs/M27-console-cert.md` §2.1 | One `rhi::Device` contract; console backend behind an NDA-only adapter directory; no SDK types in public headers; device loss/suspend are normal paths; null backend in CI. |
| `resources/.analysis/specs/M27-console-cert.md` §2.3 | Save-on-suspend reserve and tagged memory budgets; motivated the storage quota surface. |
| `resources/.analysis/specs/M27-console-cert.md` §3 | Save must be atomic (temp + flush + rename), versioned, quota-checked, corruption-detecting; sign-out/profile switch; offline playable, no blocking wait, clean suspend; boot/resume lifecycle. |
| `resources/.analysis/specs/M27-console-cert.md` §6 | Evidence policy: categories are public industry vocabulary; no platform-holder document is copied; public tree stays buildable without an NDA backend. |
| `resources/o3de/Code/Framework/AzCore/AzCore/PlatformId/PlatformId.h` | Restricted platforms expand only under `AZ_EXPAND_FOR_RESTRICTED_PLATFORM`; the public enum names public platforms only. |
| `resources/o3de/Code/Framework/AzCore/AzCore/PlatformRestrictedFileDef.h` | `AZ_RESTRICTED_FILE(f)` compiles to `<platform>/f_<platform>.inl`; restricted content is selected by macro, not committed beside public code. |
| `resources/o3de/Code/Framework/AzCore/AzCore/Platform.h` | Platform identity uses fixed-width `ProcessId`/`MachineId` and plain accessor functions; kept our table free of richer types. |
| `resources/o3de/Code/Framework/AzCore/AzCore/PlatformId/PlatformDefaults.h` | `PlatformId`, `PlatformFlags`, and an `UnrestrictedPlatforms` mask separate public from restricted platform identities. |
| `resources/godot/platform/SCsub` | Platform sources are assembled per platform into a `platform` library; platform-exclusive APIs are registered through a generated file. |
| `resources/godot/platform/linuxbsd/os_linuxbsd.h` | The OS subclass overrides config/data/cache paths, crash handler, unique id, and initialize/finalize lifecycle; path and crash services belong to the platform layer. |
| `resources/godot/platform/windows/windows_terminal_logger.cpp` | Desktop logging writes to the OS console handle and flushes only in debug builds; confirmed the stub backend needs no logging dependency. |
