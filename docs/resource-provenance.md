---
title: "Reference Resources Provenance"
---
# Reference Resources Provenance

Status: living table. Owner: engine. Scope: every `resources/` citation in
`docs/`.

The reference tree under `C:\Users\Niaow\whale\resources` is the clean-room
reference (see `docs/design/clean-room-policy.md`). Every `resources/` path cited
in this repo pins the tree checked out at the time the doc was written; this
file is the single source of truth for "which checkout does the repo actually
cite".

## Current checkout (after the 2026-11-06 `git pull --ff-only`)

| Repo | Branch | Commit | Date (author) | Cited by |
|---|---|---|---|---|
| `B3DFramework` | master | `915e538` | 2026-11-04 | |
| `CrystalEngine` | master | `5744440` | 2026-03-17 | |
| `entt` | main | `1dcd7aab` | 2026-10-07 | engine ECS contract notes |
| `godot` | master | `b47a795aa5` | 2026-11-05 | audio/render/animation/material docs |
| `imgui` | master | `dbb30112c` | 2026-11-05 | editor + multi-edit + material-editor docs (`1.93.1 WIP`) |
| `JoltPhysics` | master | `6224410b` | 2026-11-05 | destruction/cloth/physics docs |
| `kohi` | main | `05a5193d` | 2026-10-29 | |
| `LuminaEngine` | main | `d044cfa8` | 2026-11-05 | animation-graph-editor docs |
| `o3de` | development | `19c096e51f` | 2026-11-03 | audio/asset/animation docs |
| `qu3e` | master | `1f519c9` | 2021-05-08 | |
| `UnrealEngine` | the reference tree | `82f3b1b43bfe` | 2026-11-05 | render/audio/animation docs (pin `c7ba8aa3d` still in history, verified) |
| `VulkanEngine_Izana` | main | `b3949a6` | 2026-10-17 | |
| `WickedEngine` | master | `d2fa901` | 2026-11-05 | render/audio docs |

`.analysis/` is not a git repository; it is a notes folder, not cited.

## What moved in the 2026-11-06 pull

Exactly four repositories moved; every other citation was untouched:

- `godot` `bf194eb5bd…b47a795aa5` (27 files). The ONE cited file that changed,
  `servers/rendering/rendering_device.cpp`, was cited at lines 1513-1528 for
  `storage_buffer_create()`; after the pull it is still at line 1513 with the
  same body, so `docs/rhi-v2.md` remains correct.
- `LuminaEngine` `dc85d133…d044cfa8` (40 files, applications/tools only). None
  of the cited animation files changed; every cited `AnimGraph*` file was last
  touched by the pre-pull pin `dc85d133`.
- `imgui` `a1af3c1a5…dbb30112c` (2 commits, `ColorButton/ColorEdit` and
  `Drags …WrapAround` fixes). The cited file `imgui_tables.cpp` is unchanged;
  the version is still `1.93.1 WIP` (`IMGUI_VERSION_NUM 19302`), so the
  `docs/editor.md` / `docs/design/material-editor.md` notes stay correct.
- `JoltPhysics` `0f69a6b8…6224410b` (1 commit, `AGENTS.md` only). No cited file
  changed.

## Verification

`scripts/check-resource-citations.ps1` scans every `resources/` citation in
`docs/` (175 documents, 1220 citations at the time of writing) and reports:

- `path + range resolved`: path exists and every cited line range is inside the
  file;
- `no line numbers cited`: a bare path (weak citation, counts as an audit
  finding);
- `not readable (ACL)`: a directory this machine is not allowed to open
  (currently `resources/o3de/Code/Tools/AssetProcessor`); environment limit,
  not a broken citation;
- `unresolvable path`: the cited path does not exist (an audit finding);
- `out-of-range lines`: the cited line range no longer exists (a broken
  citation).

Any `--resources` update must be followed by a re-run of that script and, for
every `out-of-range` finding, a re-read of the cited file at the new checkout.
Do not edit a line range to make the gate green; find the cited code again in
the current tree or mark the citation stale in `docs/known-gaps.md`.

At the time of the 2026-11-06 pull the gate reported a set of out-of-range citations,
but those were computed with a broken line-count measurement (`Get-Content |
Measure-Object -Line` under-counts empty lines vs `(Get-Content).Count`) and were
later confirmed to be false positives by direct verification of the first cases
(`TwoBoneIK.cpp`, `LimbSolver.cpp`, `shadingHF.hlsli`, `scene_forward_clustered.glsl`).
The corrected gate is tracked in `docs/known-gaps.md`; do not trust any count that
is not produced by the current `scripts/check-resource-citations.ps1`.
