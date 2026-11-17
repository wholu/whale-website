---
title: "Online Architecture (multiplayer + live updates)"
---
# Online Architecture (multiplayer + live updates)

Two separate problems, two separate paths:

- **Gameplay traffic** - C++ `engine/net`, UDP/QUIC, authoritative server, 20-30 Hz snapshots.
- **Service traffic** - backend services over HTTPS/gRPC/WebSocket: version, patch, auth,
  matchmaking, telemetry.

## Client (C++ engine)

```
Launcher / Game
  |-- VersionService (HTTPS) -> build id, patch chain, CDN urls, signatures
  |-- PatchDownloader -> delta/full WHLPAK -> verify hash/signature -> PatchStore activate
  |-- ContentManager -> mount active patch store (already exists, P2)
  |-- NetClient (UDP/QUIC) -> handshake (protocol hash, build id) -> snapshots/prediction
  |-- Telemetry/Crash uploader (HTTPS, opt-in)
```

Rules:

- The client trusts only signed manifests; hash chains are integrity, signatures are
  authenticity.
- Patch activation is atomic and rollback-capable (P2 already provides `PatchStore`).
- Version/protocol mismatch is rejected at handshake with an actionable message.
- No gameplay traffic over HTTPS; no service logic inside the engine.

## Backend services (Rust or any server language)

| Service | Responsibility | Protocol |
|---|---|---|
| Version/manifest | latest build, patch chain, min client version, feature flags | HTTPS JSON |
| Patch CDN | immutable pak/objects, signed URLs, range requests | HTTPS |
| Auth | accounts, sessions, device tokens | HTTPS/OIDC |
| Matchmaking/lobby | queues, parties, session assignment | gRPC/WebSocket |
| Session registry | dedicated server heartbeat, capacity, region | gRPC |
| Telemetry/crash | opt-in counters, minidump upload, symbol lookup | HTTPS |
| Admin | rollout %, kill switch, bans | HTTPS + RBAC |

Rust services (axum/tokio) are a good fit here: concurrency, HTTP/gRPC, fast iteration, easy deployment. They never run
inside the 16 ms frame loop.

## Multiplayer model

- Authoritative dedicated server (`whale_server`, headless, `--headless` path already exists).
- Client prediction + reconciliation, interest management, dormancy, lag compensation
  (N0-N3 implemented; N4 = dedicated server + session + matchmaking integration).
- Co-op first (2-8 players); competitive later.
- Server tick 30 Hz, snapshot budget 24 KB/s/client (already gated), interpolation 100 ms.

## Live update flow

1. Launcher asks VersionService for the current build and patch chain.
2. Downloads only missing/delta paks; verifies SHA-256 and Ed25519 signature.
3. Stages into `PatchStore`, flips `active.whalestate` atomically, keeps previous for rollback.
4. Game starts, mounts the active store, sends build id/protocol hash in the net handshake.
5. Server rejects mismatched clients with "update required" and the expected build id.
6. Rollout controls: percentage, region, kill switch, mandatory-update flag.

## Security baseline

- TLS everywhere for services; certificate pinning optional.
- Signed manifests and paks; never execute unsigned code from a patch.
- Rate limits on auth/matchmaking; per-IP and per-account.
- Crash/telemetry is opt-in and scrubbed (P3 privacy tools).
- Anti-cheat: server authority, input validation, movement bounds; kernel AC out of scope.
