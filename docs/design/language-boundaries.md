---
title: "Language Boundaries"
---
# Language Boundaries

One engine, a few languages, sharp boundaries. No language is added for fashion.

## C++23 (core)

Renderer, RHI, FrameGraph, ECS, physics, navigation, animation, audio mixer, asset runtime,
cooker, editor shell. Hot paths, deterministic simulation, Vulkan/Jolt/CoreCLR interop.

## C# (gameplay)

Gameplay scripts, tooling UI extensions, editor automation. CoreCLR host, generated bindings,
collectible ALC hot reload. Never in the render loop or the fixed-step simulation core.

## Rust (safety-critical leaves)

Use Rust only where memory safety buys real risk reduction and the boundary is a C ABI or a
process boundary:

| Candidate | Why Rust | Boundary |
|---|---|---|
| Asset validators/auditors (`.kmesh`, `.ktex`, `.whalepak`, manifests, glTF) | parsers are the main memory-safety surface; fuzz-friendly | standalone CLI + C ABI over `whale_asset` |
| New codecs/compression/format tools | no UB, strong bounds checks | CLI, not linked into renderer |
| Fuzz harnesses for parsers | cargo-fuzz/corpus tooling | separate binaries, CI only |
| Build/CI/release tooling | safe filesystem/archive handling | scripts replaceable |
| Editor extension host (later) | sandboxed plugins | WASM or process boundary |

Rust lives **inside the engine process** as a leaf static library, not as a second runtime:

```
whale client process
  C++ engine/rhi/renderer/ecs/physics
  C# gameplay (CoreCLR)
  Rust safety leaf (staticlib, C ABI)
    - parse/validate .kmesh/.ktex/.whalepak/manifest/glTF bytes
    - bounds-checked accessors, no panics across FFI
    - returns validated spans/offsets or an error code
```

Rules:

- Rust never owns renderer, RHI, ECS, physics, or gameplay hot paths.
- Link as `staticlib` behind a versioned C ABI (the `engine/safety` target,
  `WHALE_BUILD_RUST_SAFETY=ON` on desktop; can be OFF on constrained targets).
  **Landed:** the crate, the ABI header, the opt-in CMake wiring and the
  differential tests exist; Corrosion v0.5.2 imports the staticlib, the
  cbindgen header is committed, and the default stays OFF. The OFF build is
  Rust-free (proven by `tests/unit/safety/test_safety.cpp`, which branches on
  `bridge_available()` rather than on a build-time macro, so the same file
  exercises both configurations).
- FFI boundary: caller-owned buffers, explicit lengths, `catch_unwind` at the boundary,
  no Rust allocation crossing into C++ without a matching free.
- Called on asset load/validation, never per frame.
- Apache/MIT-compatible crates only; audit in `THIRD_PARTY_NOTICES.txt`.

## Rust services (optional, outside the engine)

Backend services (version/manifest, patch CDN, auth, matchmaking, telemetry) may be written
in Rust (`axum`/`tokio`) or any server language. The engine only sees HTTP/gRPC/WebSocket.

Rules:

- No service runtime is linked into the client.
- No service logic in `engine/`; services live under `services/` in their own workspace.
- Real-time netcode stays C++ (`engine/net`); services never sit in the frame loop.
- If Rust is used for services, keep the same license/audit rules and a separate lockfile.

## Decision table

| Problem | Language |
|---|---|
| 16 ms frame budget | C++ |
| Gameplay behaviour | C# |
| Untrusted file parsing / validation | Rust (leaf, in-process) |
| Matchmaking/auth/telemetry/CDN | Rust service (or any server language) |
| Editor UI shell | C++ + ImGui, C# for extensions |
| Build/release scripts | PowerShell/Python for now; Rust if safety matters |

## Anti-goals

- No polyglot for its own sake.
- No server runtime inside the client process.
- No Rust rewrite of the engine; Rust is a leaf, not the core.
- Every new language must pay for its toolchain, CI, packaging, and debugging cost.
