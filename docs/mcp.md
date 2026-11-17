---
title: "MCP for AI game development"
---
# MCP for AI game development

Two MCP layers serve different jobs and must not be mixed:

| Server | Audience | Examples |
|---|---|---|
| `whale-dev` | engineers building the engine | build, tests, capture, logs, docs, bench |
| `whale-game` | AI tools building **a game** alongside a human | scene query/edit, assets, materials, lights, selection, save |

## `whale-dev`

`whale-dev` lives in `tools/mcp/whale_mcp.py`. It exposes only fixed commands (no
arbitrary shell) and a read-only docs/log surface. Its tools are `repo_status`,
`docs_search`, `build`, `tests`, `capture`, `log_tail`, `bench_latest`, and
`read_mcp_resource`.

## `whale-game`

`whale-game` drives the editor core, not the build system:

- Endpoint: `whale_automation` (`engine/automation/`), a loopback JSON-RPC session
  over a scene document, undo stack, selection, play session, and asset database.
- Hosts: `whale_editor` can attach the endpoint to its live scene, undo stack,
  selection, PIE session, and viewport; `whale_automation_host` keeps a headless
  process for CI and scripted scene work. Both pump requests on the scene thread.
- Adapter: `tools/mcp/whale_game_mcp.py`, Python standard library only. It opens
  one short-lived loopback connection per tool call and never reads project files
  directly.

Start the live editor first:

```sh
./build/windows-x64/bin/whale_editor \
  --automation-port 47831 --automation-token change-me \
  --automation-writes --automation-project .
```

The headless alternative is still available:

```sh
./build/windows-x64/bin/whale_automation_host \
  --port 47831 --token change-me \
  --project . --scene scenes/demo.whalescene --allow-writes
```

The endpoint is off by default, binds only to `127.0.0.1`, requires the token on
every request, and confines paths to the project root. Writes require
`--automation-writes` (editor) or `--allow-writes` (headless) and a current scene
revision.

### Tool surface

| Tool | Kind | Purpose |
|---|---|---|
| `scene_open`, `scene_query`, `scene_snapshot` | read/write | open a scene, read revision/counts, read the JSON at a revision |
| `scene_save` | write | atomic save with the expected revision |
| `entity_list`, `component_get` | read | entities, transforms, components |
| `entity_create`, `entity_update`, `entity_delete` | write | transactional edits with subtree delete |
| `component_set` | write | field-level component validation |
| `material_assign` | write | editor material fields and renderable material index |
| `light_create`, `light_update` | write | light component authoring |
| `selection_get`, `selection_set` | read/write | editor selection as an undoable transaction |
| `asset_list`, `asset_search`, `asset_validate`, `asset_read` | read | project asset index and validation |
| `revision`, `undo`, `redo` | read/write | monotonic revision and transaction history |
| `pie_state` | read | PIE status, play time, preview count, last capture |
| `pie_play`, `pie_pause`, `pie_step`, `pie_stop` | write | drive the live editor's play session |
| `pie_capture` | write | queue a viewport PNG, then read `whale://pie/capture` |
| `log_tail` | read | recent diagnostics for the next iteration |

Resources: `whale://scene/current`, `whale://scene/<revision>`, `whale://assets/<id>`,
`whale://pie/state`, `whale://pie/capture`.

`pie_capture` records the resolved viewport into a staging buffer with a
`ReadbackTicket` and waits only for that frame's fence (`Device::wait_readback`),
so a capture no longer stalls the whole device with `wait_idle()`. The PNG is
written after the ticket reports `Ok`. A bounded timeout leaves the capture
pending and retries on the next frame; a hard error reports a failed capture and
the client may retry.

Scene writes attempted while PIE is active are rejected with `pie_active`; the
caller sends `pie.stop` first, then retries with the returned revision. Human
edits bump the automation revision through the shared undo generation, so a
stale MCP write returns `conflict`. See [game-mcp](/whale-website/game-mcp/) for the
protocol, revision/undo/conflict model, PIE/capture semantics, security rules,
limits, and demo transcripts.

### Client configuration

```jsonc
{
  "mcp": {
    "servers": {
      "whale-dev": {
        "type": "local",
        "command": ["python", "tools/mcp/whale_mcp.py"],
        "cwd": ".",
        "codemode": false
      },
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
}
```

The engine process stays owned by the developer, not by the MCP client.
`whale-game` is disabled until the host is running with the matching token.

### Adapter checks

```sh
python tools/mcp/whale_game_mcp.py --list-tools
python tools/mcp/whale_game_mcp.py --port 47831 --token change-me --self-test
python tools/mcp/whale_game_mcp.py --port 47831 --token change-me --call revision
```

`--call` is a local debugging path; MCP clients use `tools/call` and
`resources/read` over stdio.

## Safety and review rules

1. No arbitrary file or shell access; paths are resolved under the project root.
2. Every write is validated (finite transforms, valid component fields, bounds)
   and refused with a machine-readable reason.
3. A dry-run mode returns the diff without applying it.
4. Scene saves are atomic (temp + rename); failed validation leaves the file
   untouched. `scene.save` only accepts `.whalescene` and refuses to overwrite an
   existing file that is not a scene.
5. Automation is local-only and off by default; no network listener without an
   explicit flag and token.
6. `resources/` and `assets/` are read-only.
7. Every write is one undo transaction; a stale revision returns a conflict
   instead of overwriting a human edit. The live editor bumps the revision after
   any human undo-stack mutation.
8. PIE writes are rejected with `pie_active` before touching the authored scene;
   captures only write `.png` files under the project root.
8. The endpoint has unit tests for protocol, transactions, undo, revision
   conflicts, validation failures, socket behavior and path containment.
