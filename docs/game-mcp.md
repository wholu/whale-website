---
title: "Game scene automation (MCP)"
---
# Game scene automation (MCP)

`whale_automation` is the editor automation endpoint for game scenes. It is not the
build/test tool server: it opens a scene, serves local JSON-RPC, and lets an MCP
client inspect and edit entities while a human developer works on the same
project. The endpoint is off unless the host is started with `--port` (headless)
or `--automation-port` (live editor); every request requires the configured token.

The headless host and the live editor share one command layer. The editor
attaches an `AutomationSession` to its existing `SceneDocument`, `UndoStack`,
`Selection`, and `PlaySession`; the headless host keeps owning private copies.
See [Live editor attachment](#live-editor-attachment).

## Architecture

```
MCP client (OpenCode, editor agent, ...)
        │  stdio JSON-RPC: initialize, tools/*, resources/*
        ▼
tools/mcp/whale_game_mcp.py          thin adapter, no shell and no direct file IO
        │  line-delimited JSON-RPC + token over 127.0.0.1
        ▼
whale_automation_host (headless)  OR  whale_editor (live ImGui editor)
        │  own state                      │  borrowed SceneDocument / UndoStack /
        │                                 │  Selection / PlaySession / viewport
        │  AutomationServer::pump() once per host loop iteration
        ▼
whale_automation::AutomationSession
        │  scene tools, revision/undo transactions, PIE control, capture
        ▼
Scene (.whalescene JSON) + assets/ (read-only) + PIE play clone
```

| Target | Contents | Depends on |
|---|---|---|
| `whale_automation` | JSON DOM, JSON-RPC dispatch, revision/undo transactions, loopback server/client, `LightComponent`, PIE and capture commands | `whale_core`, `whale_scene`, `whale_asset`, `whale_editor_core` |
| `whale_automation_host` | CLI host, argument validation, main-thread pump loop | `whale_automation` |
| `whale_editor` | ImGui editor; optional live endpoint attached to its own state and viewport | `whale_editor_app` + `whale_automation` |
| `tools/mcp/whale_game_mcp.py` | MCP stdio tools/resources mapped to endpoint methods | Python standard library only |

No target in the headless slice includes RHI, renderer, Strata, script-vm, or UI
headers. `whale_automation` itself stays graphics-independent; the editor supplies
the viewport capture hook, so `whale_automation_host` can run with
`WHALE_BUILD_GRAPHICS=OFF`.

## Start the live editor

The endpoint is off unless `--automation-port` is given. The token is mandatory
whenever the port is set.

```sh
./build/windows-x64/bin/whale_editor \
  --automation-port 47831 --automation-token change-me \
  --automation-writes --automation-project .
```

| Flag | Meaning |
|---|---|
| `--automation-port N` | Required to enable the live endpoint. Binds `127.0.0.1:N`; `0` asks the OS. |
| `--automation-token TOKEN` | Required with the port. Every request must carry it. |
| `--automation-writes` | Enables scene edits, PIE controls, and captures. |
| `--automation-project DIR` | Project root for path containment. Default: cwd. |

The editor prints one readiness line on stdout:

```json
{"event":"automation-ready","port":47831,"project":"C:/work/game","write":true}
```

The endpoint stops when the editor loop exits; `AutomationServer::stop()` joins
the socket threads before the borrowed scene is destroyed.

## Start the headless host

```sh
./build/windows-x64/bin/whale_automation_host \
  --port 47831 --token change-me \
  --project . --scene scenes/demo.whalescene --allow-writes
```

| Flag | Meaning |
|---|---|
| `--port N` | Required. Loopback TCP port; `0` asks the OS for a free port. |
| `--token TOKEN` | Required. Every JSON-RPC request must carry it. |
| `--project DIR` | Project root. Requested paths are resolved and contained here. Default: cwd. |
| `--scene PATH` | Optional scene opened at startup, relative to the project root. |
| `--allow-writes` | Enables entity/component/light/selection/save and PIE/capture tools. |
| `--timeout-ms N` | Queue deadline before a request is rejected. Default 5000. |
| `--max-line-bytes N` | Longest accepted request line. Default 1048576. |
| `--max-snapshots N` | Retained revision snapshots. Default 32. |
| `--serve-seconds N` | Stop after N seconds; `0` serves until Ctrl+C. |

The host prints one readiness line to stdout:

```json
{"event":"ready","port":47831,"project":"C:/work/game","write":true}
```

## Protocol

JSON-RPC 2.0, one object per line, one response per line. The token is a
top-level field (or `params.token`):

```json
{"jsonrpc":"2.0","id":7,"method":"entity.create","params":{"revision":2,"name":"Box","position":[1,0.5,2]},"token":"change-me"}
```

Errors use a numeric JSON-RPC code plus a machine-readable `error.data.code`:

| `error.data.code` | Meaning |
|---|---|
| `unauthorized` | Missing or wrong token. |
| `forbidden` | Write tool while `--allow-writes` is off. |
| `conflict` | The request revision is not the current revision; nothing applied. |
| `invalid_argument` | Bad field. `error.data.field` names it. |
| `unknown_field` | A component or entity field is not part of the schema. |
| `not_found` | Entity, component, file, or revision is absent. |
| `invalid_path` | Path escapes the project root. |
| `read_only_path` | Write to `assets/`, `resources/`, or `.git/`. |
| `dirty_document` | `scene.open` without `force` while the document is dirty. |
| `revision_unavailable` | The requested snapshot left the bounded history. |
| `timeout` | The request waited past `--timeout-ms` before dispatch. |
| `method_not_found` | Unknown tool. |
| `parse_error`, `invalid_request`, `invalid_params` | JSON-RPC framing errors. |

`id` may be a number, string, or null. A request without `id` is a notification
and receives no response; the endpoint still executes it.

## Read tools

| Tool | Params | Result |
|---|---|---|
| `automation.capabilities` | none | protocol, limits, `write_enabled`, tool list |
| `revision` | none | `{revision}` |
| `scene.query` | none | path, revision, dirty flag, entity/undo counts, selection |
| `scene.snapshot` | `revision?` | full `.whalescene` JSON for the current or retained revision |
| `entity.list` | `offset?`, `limit?` | entities with name, parent, position, component names |
| `component.get` | `entity`, `component?` | one component value or all component values |
| `asset.list` | `offset?`, `limit?`, `kind?` | files under `assets/` |
| `asset.search` | `query`, `limit?` | case-insensitive path search under `assets/` |
| `asset.validate` | `path` | exists/readable/kind/size/valid; parses scene and JSON payloads |
| `asset.read` | `path`, `max_bytes?` | UTF-8 text or base64 payload for `whale://assets/<id>` |
| `selection.get` | none | ordered selection and active entity |
| `log.tail` | `lines?` | recent log lines |

`scene.open` replaces the in-memory document, so it is a write tool: it requires
`--allow-writes` and the current revision, bumps the revision, and never writes a
file. It refuses to discard unsaved changes unless `force` is true.

## Write tools

All write tools require `revision` equal to the revision the caller read, and
`--allow-writes`. `dry_run: true` applies the mutation, computes the diff,
restores the pre-write snapshot, and returns without changing the revision or
the undo stack.

| Tool | Params | Result |
|---|---|---|
| `entity.create` | `name`, `parent?`, `position?`, `rotation?`, `scale?`, `mesh?`, `material?` | new entity id, revision, diff, undo entry |
| `entity.update` | `entity`, `name?`, `parent?`, `position?`, `rotation?`, `scale?` | applied, revision, diff |
| `entity.delete` | `entity` | removed subtree ids and count |
| `component.set` | `entity`, `component`, `value` | applied, revision, diff |
| `material.assign` | `entity`, `base_color?`, `metallic?`, `roughness?`, `emissive_strength?`, `flags?`, `renderable_material?` | material values |
| `light.create` | `name?`, `parent?`, `position?`, `kind?`, `color?`, `intensity?`, `range?`, `inner_angle?`, `outer_angle?`, `cast_shadows?`, `enabled?` | light entity and values |
| `light.update` | `entity` plus any light field | applied, revision, diff |
| `selection.set` | `entities`, `active?` | selection and selection-only undo entry |
| `undo` | none | applied, revision, diff, undo/redo depths |
| `redo` | none | applied, revision, diff, undo/redo depths |
| `scene.save` | `path?` | atomic save result, path, bytes; does not bump revision |
| `scene.open` | `path`, `force?` | replaces the live document; requires write access and the current revision |

Supported component names: `TransformComponent`, `NameComponent`,
`RenderableComponent`, `LightComponent`, `EditorMaterialComponent`, `VisibleTag`,
`HiddenTag`. Component setters accept only the documented fields; unknown
fields are rejected rather than ignored.

Validation is field-level. Positions, rotations, and scales must be finite
32-bit values; quaternions must have non-zero length; metallic/roughness are in
`[0,1]`; light intensity and range are non-negative/positive; angles are in
`[0,180]` with `outer_angle >= inner_angle`. Any rejected write restores the
pre-write scene snapshot.

## Play-in-editor and viewport capture

`pie.*` tools borrow the editor's real `PlaySession`. A headless session has no
play world or viewport hook, so `pie.state` reports `available: false` and the
control/capture tools return `pie_unavailable` or `capture_unavailable`. Scene
tools keep working in both hosts.

| Tool | Params | Result |
|---|---|---|
| `pie.state` | none | `available`, `status` (`stopped`/`playing`/`paused`/`unavailable`), flags, `play_time`, `preview_count`, and the last capture record |
| `pie.play` | `revision` | starts a fresh clone or resumes a paused one; no revision bump |
| `pie.pause` | `revision` | pauses a playing clone; `applied: false` when already paused/stopped |
| `pie.step` | `revision` | advances one `1/60 s` tick and leaves the session paused; starting from stopped plays first |
| `pie.stop` | `revision` | discards the clone and restores the authored world exactly; no revision bump |
| `pie.capture` | `revision`, `path?` | queues the viewport PNG; result carries `path`, `resource`, `captured`, `queued` |
| `pie.capture.read` | none | last completed PNG as base64 for `whale://pie/capture` |

PIE controls are writes: they require `--allow-writes`/`--automation-writes` and
the current revision. Play, step, and stop change what the edit scene reports
(the play clone's transforms are previewed into the edit world; stop restores the
authored snapshot), so they bump the revision. Pause does not. The play clone is
never the automation target.

A scene write (create/update/delete/component/material/light/selection/undo/
redo/save/open) arriving while PIE is active is rejected with `pie_active` and
does not touch the play session or the document. The caller must send `pie.stop`
first; the stop restores the authored world and bumps the revision, so the next
write carries a revision that matches what `scene.snapshot` returns. This keeps a
malformed write from ending a human's play session and keeps a preview frame out
of the authored document.

### Capture contract

- The default path is `captures/pie-<revision>.png`.
- Only `.png` inside the project root is accepted; `..` escapes and
  `assets/`, `resources/`, and `.git/` return `invalid_path`/`read_only_path`.
- The editor records the resolved viewport texture during the next rendered
  frame, reads the staging buffer after `end_frame()`, and writes the PNG through
  the same `golden::write_png` path as screenshots.
- `pie_capture` therefore returns `queued: true` in the live editor. Poll
  `pie_state` until `capture.ready` is true, then read `whale://pie/capture`
  (base64 `blob`, `image/png`) or the project-relative file. Unit fakes can
  complete during the call and return `captured: true`.
- A second capture before the first frame completes returns `capture_pending`.
- Capture is not an undo transaction and does not mark the document dirty.

## Revision and conflict model

The session owns a monotonic revision:

1. Initial scene/revision is 1.
2. Every applied write, undo, redo, or `scene.open` increments it.
3. Reads do not increment it.
4. `AutomationSession::sync_external_edits()` increments it when a human editor
   changed the same document. It compares `UndoStack::generation()` with the last
   value the session observed; `record()`, `undo()`, `redo()`, and `clear()` bump
   that generation. Automation's own writes update the observed value so they are
   not reported as external edits.
5. A write carries the revision the caller read. If it does not match the
   current revision, the write returns `conflict` and applies nothing; the error
   carries `{expected, revision}`.

The last 32 revisions (configurable) keep their `.whalescene` snapshot, which is
what `whale://scene/<revision>` serves. Older revisions return
`revision_unavailable`.

## Undo transactions

- One scene write is one undo entry. The entry stores the before and after
  `.whalescene` snapshot, matching the editor's snapshot-based structural undo
  (`engine/editor/src/SceneEdit.cpp`, `docs/editor.md`).
- Selection changes get a selection-only undo entry; they do not mark the
  document dirty.
- `undo`/`redo` bump the revision so other clients know the document moved.
- `scene.save` is not an undo transaction and does not bump the revision.
- A failed write restores the scene and selection before returning its error.
- A dry run never records an undo entry.

## Security

- Binds only `127.0.0.1`; no remote interface is created.
- A non-empty token is required for every request.
- Every path is canonicalized and must remain under `--project`.
- Writes to `assets/`, `resources/`, and `.git/` are rejected.
- `asset.*` tools only read `assets/`, `scenes/`, and `resources/`; they cannot
  read source, build, or tool directories.
- `scene.save` writes `path.tmp` and renames it into place; a crash leaves the
  old file or the new file, never a partial primary.
- No shell, process launch, dynamic library load, or arbitrary file mutation.
- Request lines are bounded; queue waits are bounded; malformed JSON is rejected
  before dispatch.

## Limits

| Limit | Default | Behavior |
|---|---|---|
| Request line | 1 MiB | Longer lines are rejected and the connection is closed. |
| Queue timeout | 5 s | Expired requests return `timeout` without dispatch. |
| Snapshot history | 32 revisions | Older `whale://scene/<revision>` reads fail. |
| Asset read | 1 MiB | Larger assets return `too_large`; `max_bytes` may lower it. |
| Response | 8 MiB | A larger response is replaced with `response_too_large`; the MCP adapter enforces the same cap. |
| Capture read | 1 MiB | `whale://pie/capture` uses the same bound as asset reads. |
| Captures in flight | 1 | A second `pie_capture` before the next frame returns `capture_pending`. |
| Scene entities | Editor-sized | Snapshot undo serializes the whole document. |
| Write threads | 1 | Commands run on the host's main thread. Readers connect in parallel. |

## MCP adapter

`tools/mcp/whale_game_mcp.py` implements MCP `initialize`, `tools/list`,
`tools/call`, `resources/list`, `resources/templates/list`, and
`resources/read`. It opens one short-lived loopback connection per call and never
reads files or runs commands itself.

Configuration:

| Environment | Meaning |
|---|---|
| `WHALE_GAME_MCP_HOST` | Endpoint host, default `127.0.0.1`. |
| `WHALE_GAME_MCP_PORT` | Endpoint port, default `47831`. |
| `WHALE_GAME_MCP_TOKEN` | Required token. |
| `WHALE_GAME_MCP_TIMEOUT` | Socket timeout in seconds, default `5`. |

OpenCode example (keep it disabled until the host is running):

```jsonc
{
  "mcp": {
    "whale-game": {
      "type": "local",
      "command": ["python", "tools/mcp/whale_game_mcp.py"],
      "enabled": false,
      "environment": {
        "WHALE_GAME_MCP_PORT": "47831",
        "WHALE_GAME_MCP_TOKEN": "change-me"
      }
    }
  }
}
```

The repository has no `opencode.jsonc`; add this entry to the user or project
configuration when needed. Do not enable it before starting the host.

Adapter helpers:

```sh
python tools/mcp/whale_game_mcp.py --list-tools
python tools/mcp/whale_game_mcp.py --port 47831 --token change-me --self-test
python tools/mcp/whale_game_mcp.py --port 47831 --token change-me \
  --call scene_query
```

## Resources

| URI | Contents |
|---|---|
| `whale://scene/current` | Full `.whalescene` JSON at the current revision. |
| `whale://scene/<revision>` | Retained snapshot for that revision. |
| `whale://assets/<id>` | Asset payload. `<id>` is the URL-encoded path under `assets/` (or `scenes/`/`resources/` for validation workflows). Text is returned as `text`; binary as base64 `blob`. |
| `whale://pie/state` | The `pie.state` result as JSON text. |
| `whale://pie/capture` | Last completed viewport capture as a base64 `blob` (`image/png`). |

`resources/templates/list` advertises the revision and asset templates. The two
PIE resources are static URIs because there is exactly one active play session and
one retained capture per endpoint.

## Live editor attachment

`whale_editor` now hosts the same endpoint. The attachment is one session over the
editor's live objects, not a second editor:

1. `EditorApp::Impl::start_automation()` builds `AutomationBindings` pointing at
   `scene`, `document`, `undo`, `selection`, and `play_session`, plus a capture
   hook that queues the viewport path. It constructs one `AutomationSession` and
   one `AutomationServer`, then starts the server. The startup scene and selection
   exist first, so revision 1 is the document the human sees.
2. The frame loop calls `automation_server->pump()` once, before scene update.
3. Human edits are detected at the end of the frame, after every panel, menu,
   dialog, and shortcut: `sync_automation_external_edits()` calls
   `AutomationSession::sync_external_edits()`. The exact call site is
   `engine/editor/src/EditorApp.cpp`, in `EditorApp::Impl::run()`, between
   `draw_shortcuts()` and `imgui->end_frame()`. The session compares
   `UndoStack::generation()` with its last observed value; any difference bumps
   the revision, so a stale MCP write returns `conflict`.
4. `pie_capture` sets a pending path; the same frame's `viewport.render()` is
   followed by `device.capture_texture()` on the viewport target. After
   `end_frame()` and `wait_idle()`, the editor encodes the PNG and calls
   `note_capture_complete()`. `ViewportRenderer` adds `TextureUsage::TransferSrc`
   to the viewport target for this copy.
5. On exit, `AutomationServer::stop()` runs before `AutomationSession` and the
   borrowed scene/play session are destroyed.

Limits and interaction rules:

- One endpoint per editor process and one capture in flight.
- The play world is a clone; automation edits always target the authored world.
  A scene write while PIE is active returns `pie_active`; call `pie.stop` first.
- External-edit detection is undo-generation based. A transient drag that has not
  committed a history entry bumps when it commits; editor paths that mutate the
  scene without recording an undo entry are not detected.
- Human selection changes do not bump the revision, matching scene semantics;
  automation `selection.set` does because it records a selection undo entry.
- A human edit made in the same frame as an automation write is serialized in
  frame order: pump first, human input second, revision sync last.
- Do not run the headless host on the same file as the live editor. Each process
  has its own revision; they cannot see each other's undo generation.
- `resources/` and `assets/` remain read-only. Captures must be `.png` paths
  inside `--automation-project`.

## Demo transcript

The host was started on an empty temporary scene, then the adapter was called.
The scene ended with two entities and a saved `.whalescene`.

```text
$ ./build/headless/bin/whale_automation_host --port 47831 --token demo-token \
    --project %TEMP%/whale-automation-demo --scene scenes/demo.whalescene \
    --allow-writes --serve-seconds 180
{"event":"ready","port":47831,"project":"C:/Users/Niaow/AppData/Local/Temp/whale-automation-demo","write":true}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token --call scene_query
{
  "revision": 1,
  "path": "scenes/demo.whalescene",
  "project_root": "C:/Users/Niaow/AppData/Local/Temp/whale-automation-demo",
  "dirty": false,
  "entity_count": 0,
  "undo_depth": 0,
  "redo_depth": 0,
  "selection": [],
  "active": 0,
  "write_enabled": true
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call entity_create \
    --arguments '{"revision":1,"name":"Box","position":[1,0.5,2],"mesh":0,"material":0}'
{
  "applied": true,
  "revision": 2,
  "diff": [{"op":"create","entity":1048576,"name":"Box"}],
  "undo": {"name":"entity.create","undo_depth":1,"redo_depth":0},
  "entity": 1048576,
  "name": "Box"
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call material_assign \
    --arguments '{"revision":2,"entity":1048576,"base_color":[0.8,0.2,0.1,1.0],"metallic":0.2,"roughness":0.35}'
{
  "applied": true,
  "revision": 3,
  "diff": [{"op":"update","entity":1048576,"name":"Box","fields":["components"]}],
  "undo": {"name":"material.assign","undo_depth":2,"redo_depth":0},
  "entity": 1048576,
  "material": {
    "base_color": [0.800000011920929,0.20000000298023224,0.10000000149011612,1],
    "metallic": 0.20000000298023224,
    "roughness": 0.3499999940395355,
    "emissive_strength": 0,
    "flags": 0
  },
  "renderable_material": 0
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call light_create \
    --arguments '{"revision":3,"name":"Key Light","kind":"point","position":[2,3,1],"color":[1.0,0.95,0.9],"intensity":8.0,"range":12.0}'
{
  "applied": true,
  "revision": 4,
  "diff": [{"op":"create","entity":1048577,"name":"Key Light"}],
  "undo": {"name":"light.create","undo_depth":3,"redo_depth":0},
  "entity": 1048577,
  "name": "Key Light",
  "light": {
    "kind": 1,
    "color": [1,0.949999988079071,0.8999999761581421],
    "intensity": 8,
    "range": 12,
    "inner_angle": 0,
    "outer_angle": 45,
    "cast_shadows": false,
    "enabled": true
  }
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token --call entity_list
{
  "revision": 4,
  "count": 2,
  "entities": [
    {
      "entity": 1048576,
      "name": "Box",
      "parent": -1,
      "position": [
        1,
        0.5,
        2
      ],
      "components": [
        "NameComponent",
        "RenderableComponent",
        "TransformComponent",
        "EditorMaterialComponent"
      ]
    },
    {
      "entity": 1048577,
      "name": "Key Light",
      "parent": -1,
      "position": [
        2,
        3,
        1
      ],
      "components": [
        "LightComponent",
        "NameComponent",
        "TransformComponent"
      ]
    }
  ]
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call component_get --arguments '{"entity":1048576,"component":"EditorMaterialComponent"}'
{
  "revision": 4,
  "entity": 1048576,
  "component": "EditorMaterialComponent",
  "value": {
    "base_color": [0.800000011920929,0.20000000298023224,0.10000000149011612,1],
    "metallic": 0.20000000298023224,
    "roughness": 0.3499999940395355,
    "emissive_strength": 0,
    "flags": 0
  }
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call undo --arguments '{"revision":4}'
{
  "applied": true,
  "revision": 5,
  "diff": [{"op":"delete","entity":1048577,"name":"Key Light"}],
  "undo": {
    "can_undo": true,
    "can_redo": true,
    "undo_name": "material.assign",
    "redo_name": "light.create",
    "undo_depth": 2,
    "redo_depth": 1
  }
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token --call entity_list
{
  "revision": 5,
  "count": 1,
  "entities": [
    {
      "entity": 1048576,
      "name": "Box",
      "parent": -1,
      "position": [
        1,
        0.5,
        2
      ],
      "components": [
        "NameComponent",
        "RenderableComponent",
        "TransformComponent",
        "EditorMaterialComponent"
      ]
    }
  ]
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call redo --arguments '{"revision":5}'
{
  "applied": true,
  "revision": 6,
  "diff": [{"op":"create","entity":1048577,"name":"Key Light"}],
  "undo": {"can_undo":true,"can_redo":false,"undo_name":"light.create","redo_name":"",
           "undo_depth":3,"redo_depth":0}
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call scene_save --arguments '{"revision":6,"path":"scenes/demo.whalescene"}'
{
  "applied": true,
  "saved": true,
  "revision": 6,
  "path": "scenes/demo.whalescene",
  "bytes": 1399
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token \
    --call asset_validate --arguments '{"path":"scenes/demo.whalescene"}'
{
  "revision": 6,
  "path": "scenes/demo.whalescene",
  "kind": "Scene",
  "size": 1399,
  "valid": true,
  "read_only": false,
  "errors": []
}

$ python tools/mcp/whale_game_mcp.py --port 47831 --token demo-token --call scene_query
{
  "revision": 6,
  "path": "scenes/demo.whalescene",
  "project_root": "C:/Users/Niaow/AppData/Local/Temp/whale-automation-demo",
  "dirty": false,
  "entity_count": 2,
  "undo_depth": 3,
  "redo_depth": 0,
  "selection": [],
  "active": 0,
  "write_enabled": true
}
```

The saved document contains `NameComponent`, `RenderableComponent`,
`TransformComponent`, `EditorMaterialComponent`, `LightComponent`, and the exact
entity handles (`1048576`, `1048577`).

### Live editor PIE transcript

Captured on 2026-11-04 from `whale_editor` at 914x477 viewport, project root
`%TEMP%/whale-pie-evidence`, with validation enabled:

```text
$ ./build/windows-x64/bin/whale_editor --automation-port 47901 \
    --automation-token demo-token --automation-writes \
    --automation-project %TEMP%/whale-pie-evidence --validation
{"event":"automation-ready","port":47901,"project":".../whale-pie-evidence","write":true}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token --call pie_play --arguments '{"revision":1}'
{"status":"playing","playing":true,"paused":false,"preview_count":5,"applied":true,"action":"play", ...}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token --call pie_step --arguments '{"revision":1}'
{"status":"paused","play_time":1.2332434616982937,"preview_count":5,"applied":true,"action":"step", ...}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token \
    --call pie_capture --arguments '{"revision":1,"path":"captures/pie-evidence.png"}'
{"applied":true,"captured":false,"queued":true,"revision":1,
 "path":"captures/pie-evidence.png","resource":"whale://pie/capture"}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token --call pie_state
{"status":"paused","capture":{"ready":true,"pending":false,
 "path":"captures/pie-evidence.png","width":914,"height":477,"bytes":99498, ...}}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token --call pie_stop --arguments '{"revision":1}'
{"status":"stopped","applied":true,"action":"stop","revision":1, ...}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token \
    --call entity_create --arguments '{"revision":1,"name":"MCP Box","position":[0,1,0],"mesh":0}'
{"applied":true,"revision":2,"undo":{"name":"entity.create","undo_depth":1}, ...}

$ python tools/mcp/whale_game_mcp.py --port 47901 --token demo-token \
    --call entity_create --arguments '{"revision":1,"name":"Stale Box"}'
{"code":"conflict","message":"the scene changed since the revision this request read",
 "data":{"expected":1,"revision":2}}
```

`whale://pie/state` returned the same JSON and `whale://pie/capture` returned
132664 base64 characters. The PNG decoded to the five startup entities and the
viewport lighting; no Vulkan validation message referenced the capture copy,
image barrier, or transfer-source usage. The editor's pre-existing material
pipeline messages (`Set 6 ambient_volumes`) appeared before any automation call
and are unrelated to this lane.

## Tests

The automation tests run headlessly as part of `whale_tests`:

```sh
./build/windows-x64-fast/bin/whale_tests --filter automation
```

Observed output:

```text
[ RUN  ] automation_json_roundtrip
[ RUN  ] automation_protocol_auth_and_errors
[ RUN  ] automation_capabilities_lists_tools
[ RUN  ] automation_write_requires_flag
[ RUN  ] automation_revision_snapshot_history
[ RUN  ] automation_path_containment
[ RUN  ] automation_invalid_component_and_nan_rejected
[ RUN  ] automation_open_dirty_guard
[ RUN  ] automation_create_update_delete_undo_redo
[ RUN  ] automation_stale_revision_conflict
[ RUN  ] automation_dry_run_does_not_mutate
[ RUN  ] automation_atomic_save_and_replace
[ RUN  ] automation_external_edit_bumps_revision
[ RUN  ] automation_hierarchy_and_subtree_delete
[ RUN  ] automation_assets_query_and_log
[ RUN  ] automation_socket_auth_and_roundtrip
[ RUN  ] automation_socket_parallel_reader_during_write
[ RUN  ] automation_socket_reaps_short_lived_connections
[ RUN  ] automation_client_reports_a_closed_server_without_crashing
[ RUN  ] automation_socket_timeout
[ RUN  ] automation_attached_session_shares_editor_state
[ RUN  ] automation_pie_state_machine_capture_and_edits
[ RUN  ] automation_headless_session_has_no_pie_or_capture
[ RUN  ] automation_live_endpoint_pie_lifecycle_over_socket

25 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
```

The socket tests cover token rejection, a reader querying while another client
writes, a queued request that expires before the main-thread pump runs, and a
full PIE play/step/capture/stop sequence over the live endpoint. The attachment
tests cover shared document/undo/selection identity, generation-driven conflict
after a human edit, capture path containment, and the headless fallback
(`pie_unavailable`/`capture_unavailable`). `editor_undo_generation_tracks_every_mutation`
covers the editor-side counter that feeds the external-edit hook.

## Sources read

The design was informed by behavior, not copied code. No renderer, RHI, Strata,
or script-vm source was touched.

| Path | What was learned |
|---|---|
| `resources/godot/editor/editor_undo_redo_manager.h:41,62,92,127` | Editor action boundaries, saved-version tracking, separate undo/redo stacks, `create_action` + `commit_action`. |
| `resources/godot/core/debugger/remote_debugger.cpp:353,623,785` | Polling a command queue and dispatching named commands on the engine thread. |
| `resources/o3de/Code/Editor/Undo/Undo.h:25,37,68,75,227` | A single undo step groups objects; transactions have explicit begin/end. |
| `resources/o3de/Code/Editor/Undo/IUndoManagerListener.h:9` | Transaction notifications are a separate listener contract. |
| `resources/UnrealEngine/Engine/Plugins/Editor/EditorScriptingUtilities/Source/EditorScriptingUtilities/Public/EditorLevelLibrary.h` | Editor scripting exposes actor spawn/update/save operations as named calls. |
| `resources/UnrealEngine/Engine/Plugins/Editor/EditorScriptingUtilities/Source/EditorScriptingUtilities/Public/EditorAssetLibrary.h` | Asset operations are separated from level operations. |
| `engine/editor/src/SceneDocument.cpp` | `.whalescene` open/save, dirty flag, atomic temp+rename. |
| `engine/editor/src/SceneEdit.cpp` | Snapshot-based structural undo and subtree delete. |
| `engine/editor/src/UndoStack.cpp`, `engine/editor/src/Selection.cpp` | Delta undo entries, generation counter, and ordered selection pruning. |
| `engine/editor/src/PlaySession.cpp` | Clone/restore contract; preview mirrors into the edit world and stop restores it. |
| `engine/editor/src/EditorApp.cpp`, `engine/editor/src/ViewportRenderer.cpp` | Frame pump point, external-edit call site, viewport texture copy source. |
| `docs/editor.md`, `docs/ecs.md`, `docs/design/save-format.md` | Document model, ECS handles, and atomic save conventions. |

Clean-room status: no Unreal Engine code, layout, or naming was copied. The
Unreal paths are cited only for editor scripting contracts; the implementation
uses the in-tree editor core and public protocol patterns.
