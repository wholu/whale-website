---
title: "M13: Gizmos, viewport picking, and play-in-editor"
---
# M13: Gizmos, viewport picking, and play-in-editor

![Viewport gizmo](screenshots/editor-gizmo.png)

M13 turns the M12 viewport into an editing surface: translate/rotate/scale gizmos
with world/local space and snapping, click-to-select with double-click framing, and a
play-in-editor session that runs a cloned world and restores the edit world exactly on
Stop.

## Controls

| Input | Action |
|---|---|
| `1` / `2` / `3` | Translate / Rotate / Scale gizmo |
| `X` | Toggle World / Local space |
| Hold `Ctrl` or enable **Snap** | Snap the current drag (0.25 m, 15 deg, 0.1 scale) |
| LMB drag on an axis | Translate/rotate/scale along that axis |
| LMB drag on a plane quad | Translate on the XY, YZ, or XZ plane |
| LMB drag on a ring | Rotate around that axis (three projected ellipses) |
| LMB drag on the centre square | Uniform scale |
| LMB click | Select the entity under the cursor |
| `Shift` + LMB | Add to the selection |
| `Ctrl` + LMB | Toggle the entity in the selection |
| LMB click on empty space | Clear the selection |
| LMB double-click | Select and frame the entity (slide along the view axis) |
| `F5` / `F6` / `F7` / `F8` | Play or resume / Pause / Stop / Step |
| RMB / MMB / wheel / WASD/QE | Editor camera look / pan / dolly / fly (M12.1 contract) |

The viewport toolbar has `Play`, `Pause`, `Step`, `Stop`, a `x0.05..x4.00` time-scale
drag, and a second row with `Move` / `Rotate` / `Scale` / `World` / `Snap`. While PIE
is active a red `PLAYING` (or amber `PAUSED`) badge shows the session time and time
scale, the editor camera input is suspended so gameplay can own the viewport, and the
gizmo is hidden. The toolbar Play button writes M12.1's pre-PIE autosave before a fresh
session; the Play menu and console accept `play`, `pause`, `step`, `stop`, and the same
commands work while the viewport has focus. Navigation runs first, then the gizmo/pick
block, so RMB look never starts a gizmo drag and a consumed gizmo click never selects
through to the scene.

## Gizmo model

`engine/editor/include/whale/editor/Gizmo.h` contains the pure math and the public
`Gizmo` model; `engine/editor/src/Gizmo.cpp` adds ImGui draw-list rendering. Everything
below is unit tested without a GPU.

- **Projection.** `project_to_screen` returns viewport-local pixels (top-left origin,
  y down) with the NDC depth; points behind the camera or outside `[0, 1]` depth are
  rejected. `screen_ray` unprojects the near/far clip points with the inverse
  view-projection.
- **Screen-constant size.** The gizmo is 110 logical pixels long regardless of camera
  distance:

  ```
  world_per_pixel = 2 * tan(fov_y / 2) * distance / viewport_height_px
  gizmo_length    = world_per_pixel * 110
  ```

  A 60 degree vertical FOV, 720 px viewport, and 10 m distance give 0.01604 m/px and a
  1.76 m gizmo. Moving twice as far doubles the world length, keeping the on-screen
  size constant. This mirrors WickedEngine's `dist = distance * 0.05 * tool_scale`
  approach, expressed in pixels instead of a magic world constant.
- **Axis drag.** `closest_ray_axis` solves the closest pair between the mouse ray and
  the axis line. The drag delta is `current_axis_t - start_axis_t`; the entity moves
  along the axis, and a parented entity maps the world axis into parent space.
- **Plane drag.** `intersect_ray_plane` intersects the mouse ray with the plane through
  the gizmo origin; the delta is projected onto the two tangent axes. The plane normal
  is the omitted axis (XY → Z, YZ → X, XZ → Y).
- **Rotate drag.** The hit point is projected onto the plane perpendicular to the ring
  axis and converted to an angle with `atan2`. The delta is wrapped to `(-pi, pi]`,
  snapped in degrees, and pre-multiplied as `rotation_delta(axis, delta) * start`.
  Pre-multiplying with the world-space image of the local basis also gives local-space
  rotation.
- **Scale drag.** An axis drag scales one component by `1 + axis_delta / gizmo_length`;
  the centre handle scales all three uniformly by the screen-distance ratio. Results
  clamp to `0.01`.
- **Hover.** Axis segments and rotation-ring segments use a 9 px screen-distance
  tolerance. Plane handles use a projected convex quad hit test. The hovered handle is
  drawn in yellow; the drag stays active until the left button is released.
- **Undo.** One entry (`Move`, `Rotate`, or `Scale`) is recorded per completed gesture
  with before/after local TRS. No entry is recorded during PIE.

Rendering uses `ImGui::GetForegroundDrawList()` with a clip rect equal to the viewport
image rectangle. All geometry is built from projected 3D points (including 48-point
rotation ellipses and plane quads), so the gizmo does not need a depth buffer or a
renderer pass. It is intentionally drawn over the scene in the MVP.

## Picking

`engine/editor/include/whale/editor/Picking.h` provides the pure query:

1. `camera_ray` builds a world ray from the viewport-local mouse point through the
   editor camera's view-projection.
2. Every live entity with a `TransformComponent` contributes its world AABB.
   Renderable entities use `EditorScene::mesh_bounds(mesh).transformed(world)`;
   transform-only entities fall back to a unit box. Hidden entities are skipped.
3. `intersect_ray_aabb` is a slab test; a ray that starts inside reports `t = 0`.
4. `pick_nearest` keeps the smallest non-negative `t`.

The gizmo updates first and reports `consumes_mouse()` while a handle is hovered or a
drag is active, so handle clicks never fall through to scene picking. A plain click
replaces the selection, `Shift` adds, `Ctrl` toggles, and an empty click clears the
selection. Double-click also frames the camera (`frame_camera`) at
`radius / sin(fov/2) * 1.2`, keeping yaw/pitch and sliding along the current view axis.
The framing pivot is stored for a future orbit control; the renderer camera has no
orbit target yet.

## Play-in-editor

`engine/editor/include/whale/editor/PlaySession.h` and `src/PlaySession.cpp` implement
the session; `EditorApp` owns one and calls `PlaySession::update(dt)` once per frame.

State machine: `Stopped -> Playing -> Paused -> Playing -> ... -> Stopped`. `Step`
starts a session if needed, advances exactly one `1/60 s * time_scale` tick, and leaves
the session paused.

**Snapshot and clone.** On Play the session snapshots the edit world: entity handles,
parent links, every registered component payload (serialized with the scene's own
`ComponentRegistry` save functions), plus editor-only `EditorMaterialComponent` values.
The play world is a separate `Scene` built from that snapshot with a stable edit→play
handle map, component-by-component `load`, and hierarchy links applied after components.
Strings and entity-valued fields therefore survive the copy. Play never mutates the edit
world's structure.

**Preview.** Each advanced tick calls the optional `tick(Scene&, f32)` hook against the
clone, runs `Scene::update()`, resolves transforms, then copies the clone's transform
and editor material values onto the matching edit entities so the viewport renders the
running world. Tick order is: game hook, scheduler, preview.

**Stop.** The play scene is destroyed and every snapshot payload is loaded back onto the
same edit entities; hierarchy links are re-applied when they differ, transforms are
queued for resolve, and editor materials are restored. Entity count, handles, hierarchy,
transforms, component values and names return exactly to their pre-play state. Because
the edit scene was never structurally modified, IDs cannot drift.

**Undo.** `PlaySession` has no `UndoStack` reference and never records. Undoing while
playing would still be an editor value change; use Stop first. M13 leaves the existing
undo stack untouched by PIE.

**Known PIE gaps.** Play-side entity creation is not previewed (the edit world cannot
show new handles without breaking exact restore); play-side destruction leaves the edit
entity visible until Stop; the game hook is empty in the editor because gameplay
systems are M14b; the play camera is the editor camera.

## Tests

`tests/unit/editor/test_gizmo.cpp`, `test_picking.cpp`, and `test_play_session.cpp` add
16 cases. With the M12.1 document, serialization, structural-undo, console, and
viewport-input suites the merged editor run reports 271 cases; `ctest --preset
windows-x64` passes all of them.

- projection/unprojection, closest ray-axis, ray/plane, axis and plane drags, rotation
  quaternion and signed-angle wrapping, scale factor/clamping, snapping, screen-constant
  sizing, segment/circle pick tolerances;
- ray/AABB hit, miss and inside cases, nearest-hit ordering, `max_distance`, skipped
  entities without bounds, world bounds from a matrix, unit-box fallback, framing
  distance;
- PIE snapshot restore (count, handles, hierarchy, transforms, materials, names), clone
  independence, undo stack untouched by play/pause/step/resume/stop, time scale and step
  accounting.

Run with the standard `ctest --preset windows-x64`.

## Sources consulted

| Reference | Concrete fact used |
|---|---|
| `resources/WickedEngine/Editor/Translator.cpp` | Gizmo constants (`origin_size=0.2`, `axis_length=3.5`, `plane_min=0.5`, `plane_max=1.5`, `circle_radius=3.5`, `circle2_radius=4.2`, `pick_tolerance=0.3`); `dist = max(distance(center, eye) * 0.05, 0.0001) * tool_scale` makes the gizmo screen-constant; snap is `round(value / snap) * snap`; axis picking tests ray-plane parameters against `pick_tolerance`; rotate/translate/scale share one state machine (`TRANSLATOR_X/Y/Z/XY/...`). |
| `resources/WickedEngine/Editor/Editor.cpp` | Gizmo actions and tooltip order (`Translate`/`Rotate`/`Scale`, local/global toggle); `translator.IsInteracting()` gates left-mouse selection; empty selection clears; gizmo picking uses capsule/segment intersection and only object-picks while a mouse button is down. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/FSceneEditorTool.cpp` | Viewport rectangle (`ViewportScreenMin`/`Size`) is the pick region; `ScreenToPickerPixel` maps mouse pixels to picker coordinates; `SetSingleSelectedEntity` treats re-clicking the singular selection as a no-op and clears stale selection tags. |
| `resources/godot/editor/scene/scene_tree_editor.cpp` | `nothing_selected -> _deselect_items` clears `editor_selection`; `_cell_multi_selected` adds/removes nodes; RMB empty-space selection is separate from left-click selection. |
| `resources/B3DFramework/Source/Engine/Core/Scene/B3DSceneInstance.cpp` | Component state machine `Running/Paused/Stopped`; Stop triggers `onDisable` on active components but `AlwaysRun` components keep running; the editor scene instance (`mEditorSceneInstance`) is a separate interface from the runtime scene instance. |
| `resources/B3DFramework/Source/Engine/Core/Scene/B3DSceneInstance.h` | `ComponentState::{Running,Paused,Stopped}` and `SceneInstance::GetTime()` separate simulation time from the editor; `IEditorSceneInstance` is editor-only. |
| `resources/imgui/imgui.cpp` | `io.WantCaptureMouse` is true when a window/popup is hovered or a mouse button is down; `ImDrawList::PushClipRect` only affects the renderer while `ImGui::PushClipRect` clips widgets; `GetForegroundDrawList()` is the overlay layer used for the gizmo. |

## Files

| File | Role |
|---|---|
| `engine/editor/include/whale/editor/Gizmo.h`, `src/Gizmo.cpp` | Pure gizmo math, interactive state, ImGui rendering |
| `engine/editor/include/whale/editor/Picking.h`, `src/Picking.cpp` | Ray/AABB query, camera ray, framing |
| `engine/editor/include/whale/editor/PlaySession.h`, `src/PlaySession.cpp` | Snapshot, clone, tick, preview, restore |
| `engine/editor/src/Panels.cpp` | Viewport toolbar and one marked input block |
| `engine/editor/src/EditorApp.cpp` | PlaySession ownership, one update call, menu/shortcut/console hooks |
| `engine/editor/include/whale/editor/EditorState.h` | `PlayState` gains time scale, play time, and the session pointer |
| `tests/unit/editor/test_gizmo.cpp`, `test_picking.cpp`, `test_play_session.cpp` | 16 unit cases |
| `docs/screenshots/editor-gizmo.png` | Deterministic capture (`--frames 120 --screenshot`) |
