---
title: "Editor (M12.1 + M13 + E1)"
---
# Editor (M12.1 + M13 + E1)

`whale_editor` is the editor shell: docking layout, hierarchy, inspector, asset
browser, console, stats, and an offscreen viewport that renders the scene through
`FrameGraph` and displays it with `ImGui::Image`. M12.1 adds the scene document,
versioned save/load, dirty prompts, structural undo, a testable viewport input
contract, and the 1280x720 panel fixes. M13 adds transform gizmos, viewport
picking, and play-in-editor on top of that document model. E1 adds the asset
import pipeline, `.whalemeta` sidecars, thumbnail cache, upgraded content browser,
and missing-asset recovery; see [asset-import](/whale-website/asset-import/). E1.1 adds the
source/product/reference dependency graph, reimport matrix, bounded thumbnail
cache, validation-panel data, and undoable import settings; see
[editor-asset-depth](/whale-website/editor-asset-depth/).

![Editor](screenshots/editor.png)

![Import settings](screenshots/editor-import.png)

The merged viewport keeps both contracts: RMB/MMB/wheel/WASD camera navigation and
gizmo drag / click picking / PIE controls. See [gizmos-pie](/whale-website/gizmos-pie/) for the
gizmo math and play-session internals.

![Viewport gizmo](screenshots/editor-gizmo.png)

## Module split

| Target | Contents | Depends on |
|---|---|---|
| `whale_imgui` | Dear ImGui core + SDL3/Vulkan backends, fetched at configure time | SDL3, Vulkan |
| `whale_ui` | `ImGuiLayer` (context, SDL3/Vulkan backends, input, ini), `UiRenderer` (UNORM UI target + composite), `UiTheme` | `core`, `platform`, `rhi`, `whale_imgui` |
| `whale_editor_core` | reflection registry, selection, undo stack, asset scan, `SceneDocument`, `SceneEdit`, `ConsoleLog`, `ViewportInput`, `PlaySession`, import pipeline/`.whalemeta`, content-browser queries, thumbnail cache, file-dialog seam, missing-asset recovery | `core`, `scene`, `asset` (graphics-independent) |
| `whale_editor_app` | `EditorApp`, docking layout, panels, scene GPU cache, viewport renderer, `Gizmo`, `Picking` | `whale_editor_core`, `whale_ui`, `whale_renderer`, `whale_asset` |
| `whale_editor` | sample executable and CLI | `whale_editor_app` |

`engine/ui` never includes editor types; `engine/editor` never reaches into renderer
internals beyond the public `FrameGraph`/`Camera`/`Material`/`Mesh` APIs.

Viewport PBR descriptor sets: the viewport reuses `shaders/glsl/pbr.frag`,
which statically declares sets 0-3 (camera, material, IBL, shadow), reserves
sets 4/5 for the VTEX/bindless permutations, and binds the AmbientVolume field
at set 6. `ViewportRenderer` therefore creates empty layouts for sets 4/5 and a
disabled `AmbientVolumeField` (`counts.x == 0`, identity sample) for set 6, and
binds set 6 before every opaque draw. Validation was A/B checked: the old
four-set chain produced `VUID-VkGraphicsPipelineCreateInfo-layout-07988`
(`Set 6 ... "ambient_volumes"`) plus draw-time VUIDs, while the current chain
runs `whale_editor --validation --frames 10` with zero VUIDs.
`tests/unit/editor/test_viewport_pipeline_layout.cpp` fails if the shader's
highest set, the layout-chain length, or the set-6 bind drifts.

## Scene document and `.whalescene`

`SceneDocument` (`engine/editor/src/SceneDocument.cpp`) owns the path, dirty flag, and
file IO. `SceneSerialization` (`engine/scene/src/SceneSerialization.cpp`) writes the
versioned, hand-rolled JSON document; no JSON dependency is added.

```
{
  "format": "whalescene",
  "version": 1,
  "entities": [
    {
      "id": 0,
      "entity": 1048577,
      "parent": -1,
      "parent_entity": 0,
      "name": "Ground",
      "transform": { "position": [...], "rotation": [...], "scale": [...] },
      "components": [
        { "name": "RenderableComponent", "version": 1, "data": "..." }
      ]
    }
  ]
}
```

- `id` is the deterministic hierarchy-preorder serial; `parent` refers to it. The
  packed `entity` handle is also written so a snapshot restore keeps the exact ids.
- Every component registered in `Scene::components()` is emitted as a
  versioned hex payload: transform, name, renderable, visibility tags, audio source
  and listener, joint, navmesh, and nav agent. The editor material is an
  external codec supplied by `SceneDocument`, so the scene layer stays editor-free.
- Name, local transform, and parent link are duplicated as readable fields. On load
  they are authoritative if a component record is absent.
- The whole document is parsed and validated before the scene is cleared. Unknown
  format versions are rejected with an error; unknown component names or newer
  component versions are skipped with a warning so an old editor can open a newer
  file. Entity handles preserved by `Registry::restore()`.

Commands: **File > New / Open / Save / Save As**, `Ctrl+N`, `Ctrl+O`, `Ctrl+S`,
`Ctrl+Shift+S`. Save writes `path.tmp` then replaces the target. Autosave writes
`.whale/autosave.whalescene` every five minutes while dirty and before Play-in-Editor;
autosave never changes the document path or clears the dirty flag.

## Data safety

- Every mutating edit marks the document dirty: create, duplicate, delete, detach,
  reparent, drop-spawn, component add/remove, property edits, renames, and a completed
  gizmo drag.
- New Scene, Open, and Quit use a **Save / Discard / Cancel** modal when the document
  is dirty. The window close button follows the same path.
- Delete now removes the entity **and its descendants** after a confirmation that
  names the subtree size. Children are never silently promoted to roots.
- Create, delete, duplicate, detach, and reparent are undoable through full document
  snapshots. Undo restores exact entity handles, sibling order, local transforms, and
  every component payload. Inspector value edits keep their lighter before/after
  history.
- The snapshot format is the same `.whalescene` JSON, so structural undo and file IO
  share one serializer.

## Asset import and recovery (E1)

**File > Import Asset...** (`Ctrl+I`), the content browser's **Import...**
button, and OS file drops all feed `ImportPipeline`. A source is staged to
`assets/imported/` (or the chosen destination), `cube.gltf.whalemeta` records the
content/option hashes, and the cook hook appends a request. Reimport runs when
either hash or the importer version changes. The modal shows decoded image
dimensions or glTF triangle/vertex counts before committing.

`IFileDialogService` wraps Windows `IFileOpenDialog` with multi-select. On other
platforms the same modal's path field is the fallback. Destination traversal
(`..`, absolute escapes) and invalid asset names are rejected before staging;
conflicts are replaced, kept as `-1`/`-2`, or failed. OS drops queue and share
one set of options.

On load, `EditorAssetRefComponent` records are checked against the asset root.
Missing files open **Missing Assets** with Locate / Replace / Ignore, and the
chosen status plus resolved path are saved in the scene document. Thumbnails are
keyed by asset ID + content hash + source size under `.whale/thumbs/`, with a
bounded memory LRU and oldest-first disk eviction, and generated as deterministic
swatches, so browsing never blocks on image decode.

The sidecar also records staged products and referenced paths. `AssetDatabase`
turns those into a source -> product -> referenced-asset graph with reverse edges,
cycle detection, and a stable topological order. The same records drive the
unchanged/changed/missing/orphaned reimport matrix, the validation panel's
issue list, and `ImportSettingsSession`, which records material class, mesh
scale, and LOD bias edits on the existing undo stack. A failed reimport restores
the sidecar and product bytes. Details and evidence are in
[editor-asset-depth](/whale-website/editor-asset-depth/).



The checkout in `resources/imgui` is master 1.93.1 WIP and has no docking symbols.
`cmake/Dependencies.cmake` fetches the upstream `docking` branch pinned to:

```
d682dc41f58b98c9343ffbaa7d94f07e9024b3ca   (1.93.1 WIP, docking)
```

The reference checkout is never patched. `io.ConfigFlags` enables
`NavEnableKeyboard` and `DockingEnable`; multi-viewport (`ViewportsEnable`) stays
disabled because it needs additional swapchains and platform callbacks (M12.1).

## UI target policy and sRGB

ImGui colors and font atlases are display-referred sRGB values. The Vulkan backend
writes them unchanged, so drawing directly into the `Bgra8Srgb` swapchain would let
the hardware encode them a second time and wash out mid-gray.

```
scene viewport  Rgba16Float HDR ──tonemap (sRGB encode)──> Rgba8Unorm viewport target
                                                             │
UI pass         ImGui -> Rgba8Unorm ui_target (SRC_ALPHA, ONE_MINUS_SRC_ALPHA)
                                                             │
composite       sample ui_target as UNORM, decode sRGB -> linear, blend over the
                Bgra8Srgb swapchain (hardware re-encodes once)
```

- The UI and viewport targets are `Rgba8Unorm`; the viewport's gamma is applied by
  `TonemapPass` (`TonemapFlagEncodeSrgb`).
- `UiRenderer` selects the decode path from `device.swapchain_format()`. On a UNORM
  swapchain it copies values unchanged.
- Font RGB is white, so font alpha is unaffected by either path. The stats panel draws
  50% gray and albedo swatches as a quick visual reference.

## DPI

Layout stays in logical points; render targets use pixels. The SDL3 ImGui backend sets
`io.DisplaySize` from `SDL_GetWindowSize` and `io.DisplayFramebufferScale` from
`SDL_GetWindowDisplayScale`. `UiTheme` restores a saved base style and calls
`ScaleAllSizes` once per scale change; the 1.92+ dynamic atlas rebakes fonts, so fonts
are not rebuilt. The viewport extent is `round(content_avail * framebuffer_scale)`.

The editor polls `Window::display_scale()` every frame and reapplies the theme when it
changes (moving the window to a monitor with another DPI). `--ui-scale S` replaces the
display scale for both the style/font scale and `io.DisplayFramebufferScale`, so it is a
real UI zoom, not only a render-target resize.

## Layout

- Stable window names are the docking keys: `Hierarchy`, `Inspector`, `Viewport`,
  `Asset Browser`, `Console`, `Stats`.
- The first-launch workspace opens only those six core panels. Sequencer, Blueprint,
  Material, Landscape, Sprout, and other specialist workspaces stay available from
  **Window** without competing for the viewport by default. **Tools** groups the
  Landscape and Material authoring commands.
- The default proportions prioritize the viewport, with hierarchy/assets at left,
  inspector/stats at right, and console below. **Window > Reset Layout** restores this
  workspace after experimenting with dock tabs.
- The default layout is built only when the dockspace has no child nodes (first launch
  or **Window > Reset Layout**), never per frame.
- The default ini is `.whale/editor-v2.ini` relative to the working directory. The
  previous `.whale/editor.ini` is preserved; pass `--ini .whale/editor.ini` to
  restore that saved layout. Closing a panel hides it; **Window** reopens it.

## Orientation verification

The UI path has exactly one place that can mirror the interface: the composite UV.
ImGui's Vulkan backend writes a positive-height viewport and flips Y in its own
projection, so the UNORM UI target has a top-left origin. `fullscreen.vert` samples it
with `v_uv.y` increasing downward and the composite writes the swapchain through the
same top-left convention. `--ui-flip-y` flips only that final UV as a debug escape hatch;
it is off by default and changes no style values.

`--debug-ui-orientation` draws a screen-space cross-check with the same ImGui draw list:
a red L at the top-left, `TOP-LEFT`/`TOP-RIGHT`/`BOTTOM-LEFT` labels, and an upward
arrow at the top edge. A mirrored composite moves the L to the bottom-right, moves the
labels to the opposite corners, and points the arrow down.

Manual checklist (run each with `--debug-ui-orientation --screenshot out.ppm`):

| Case | Command | Result |
|---|---|---|
| Default | `--width 1600 --height 900 --frames 60` | upright |
| Smaller window | `--width 1280 --height 720 --frames 60` | upright |
| Runtime resize | `--width 1600 --height 900 --frames 100 --resize-stress` (ends at 1200x720) | upright |
| Render-pass fallback | `--no-dynamic --frames 30` | upright |
| DPI math, 125/150/200% | `--ui-scale 1.25`, `--ui-scale 1.5`, `--ui-scale 2.0` | upright |

The forced-DPI runs exercise `io.DisplayFramebufferScale` and a UI target sized from
`DisplaySize * FramebufferScale`; the viewport and UI stay upright. The fallback flip
can be checked with `--ui-flip-y --debug-ui-orientation`: the markers move to the
mirrored corners, proving the toggle affects only the final composite.

The debug capture is committed at `docs/screenshots/editor-orientation.png` (1280x720).
The clean non-default-size capture is `docs/screenshots/editor-1280x720.png`.

![Orientation debug overlay](screenshots/editor-orientation.png)

![Editor at 1280x720](screenshots/editor-1280x720.png)

## Panels

- **Hierarchy**: parent/child tree sorted by name, Ctrl/Shift selection, create,
  duplicate, confirmed subtree delete, detach, and drag-onto-entity reparenting
  (world-preserving). Delete is a `SmallButton` so it stays reachable at 1280.
- **Inspector**: one name field in the header (the entity id is a hover tooltip),
  transform, renderable mesh combo clamped to the mesh palette, editor material
  (sRGB base color, metallic, roughness, emissive), and add/remove for reflected
  components. Above 380 px values use a 36/64 two-column table; below that the label
  sits above a full-width field so vec3/quat digits stay readable at 1280. Value edits
  are one transaction per widget gesture.
- **Viewport**: zero-padding `Image`, camera navigation (RMB look with relative
  capture, MMB pan, wheel dolly, WASD/QE fly), drop target for glTF assets, and two
  toolbar rows. The first row is `Play/Pause/Step/Stop` plus the time-scale drag; the
  second is `Move/Rotate/Scale/World/Snap` and the navigation hint. The toolbar is
  reserved before the image instead of being painted over.
- **Asset Browser**: folder tree, breadcrumb, search, type filter, recursive
  toggle, thumbnail swatches keyed by asset ID + content hash, drag source
  (`WHALE_ASSET` payload), import/reimport context actions, copy path, and
  double-click glTF spawn. OS drops open the shared import modal. See
  [asset-import](/whale-website/asset-import/).
- **Console**: snapshots the bounded log under its mutex, then filters and draws with
  `ImGuiListClipper` without holding the lock. Rows show `[HH:MM:SS] [LEVEL]
  category: text`; the toolbar has level filters, autoscroll, configurable max lines
  (100..100000), filter, Clear, Copy, and Copy Visible. The pure
  `console_visible_range()` math is unit tested.
- **Stats**: wrapped short rows keep CPU/avg, scene/UI, counts, viewport pixels, the
  120-sample frame-time plot, and sRGB swatches readable in the narrow 1280 dock.

## Viewport input contract

`engine/editor/src/ViewportInput.{h,cpp}` owns the state machine; `Panels.cpp` only
feeds it ImGui state and applies the returned camera deltas.

| Input | Behavior |
|---|---|
| RMB press over the viewport | Starts look; relative mouse mode (hidden/locked pointer) is enabled while held. |
| RMB release, `Esc`, or app focus loss | Ends look and releases relative mode. `Esc`/focus loss do not re-acquire while RMB is still down; release and press again. |
| MMB drag over the viewport | Pans along camera right/up (`0.01 m/px`, `Shift` = 2.5x). No pointer capture. |
| Wheel over the viewport | Dollies along camera forward at `0.6 m` per wheel unit. |
| WASD/QE | Flies right/forward/up while looking, or while the viewport window is focused. `Shift` = 8 m/s vs 3 m/s. Suppressed while a text field wants keyboard input. |

Dragging outside the viewport keeps an active RMB look or MMB pan until release.
State and math are pure functions covered by `tests/unit/editor/test_editor_viewport_input.cpp`.

## Gizmos, picking, and play-in-editor

The viewport runs M13's interaction block after navigation, so the two input systems
compose instead of competing:

1. `navigate()` feeds the M12.1 `ViewportInput` state machine and applies camera
   look/pan/dolly/fly.
2. `interact()` updates the gizmo (2D hit test over projected 3D handles), draws the
   gizmo and PIE badge, then performs a scene pick only when the gizmo did not consume
   the click.
3. While a `PlaySession` is active, `navigate()` releases any editor mouse capture and
   returns early; the gizmo is hidden and viewport input belongs to the play world.

| Input | Action |
|---|---|
| `1` / `2` / `3` | Translate / Rotate / Scale gizmo |
| `X` | Toggle World / Local space |
| Hold `Ctrl` or enable **Snap** | Snap the current drag |
| LMB drag on an axis, plane, ring, or centre | Move / rotate / scale |
| LMB click, `Shift`+LMB, `Ctrl`+LMB | Replace / add / toggle selection |
| LMB double-click | Select and frame the entity |
| `F5` / `F6` / `F7` / `F8` | Play or resume / Pause / Stop / Step |
| RMB, MMB, wheel, WASD/QE | Editor camera navigation from the table above |

Play clones the edit world into a separate `Scene`, runs it, previews transforms back
into the edit scene for rendering, and restores exact handles, hierarchy, components,
and editor materials on Stop. PIE writes no undo entries. The toolbar Play button
writes the pre-PIE autosave before starting a fresh session; the Play menu and console
commands use the same `PlaySession` API. A completed gizmo drag records one transform
undo entry and marks the document dirty, so the normal Save/Discard/Cancel prompt
covers gizmo edits.

## Viewport rendering

`ViewportRenderer` builds a four-pass graph: backbuffer clear, sky (HDR + velocity +
depth), opaque PBR (MRT), and tonemap into the `Rgba8Unorm` viewport target. The
viewport target is a graph side effect because ImGui consumes it after `execute()`.
The target is rebuilt only after the requested pixel size has been stable for two
frames, so a splitter drag or `--resize-stress` cannot trigger one rebuild per frame.
When a rebuild does happen the old graph is retired after one `device.wait_idle()`:
the RHI has no deferred-destroy queue and ImGui may still sample the old viewport
texture in an in-flight submission. That single idle wait per settled size is required
for validation cleanliness; it is not on the per-frame path. The ImGui descriptor is
re-registered before the next UI frame, so size changes show one frame of stretch.

The editor viewport intentionally keeps its small render graph: one directional sun,
two point fills, no cascaded shadows, IBL, bloom, or TAA. Those renderer features are
exercised by `whale_pbr`; wiring them into the editor is later renderer work.

## Reflection and the inspector

`engine/editor/include/whale/editor/reflect/Property.h` defines an explicit, header-only
registry (`TypeRegistry`) with `PropertyInfo`/`TypeInfo`/`ReflectedComponentInfo`.
Registration is one function (`register_builtin_reflection`) called from `EditorApp`; no
code generation, RTTI, or UHT clone.

```
TransformComponent  -> Position (Vec3), Rotation (Quat), Scale (Vec3)
NameComponent       -> Name (String, drawn separately because std::string is non-trivial)
RenderableComponent -> Mesh (U32), Material (U32), Flags (read-only U32)
EditorMaterialComponent -> Base Color (sRGB Color), Metallic, Roughness, Emissive
Visible/Hidden tags -> no properties
```

`offsetof` is used only on standard-layout components. `NameComponent` is not
standard-layout (it contains `std::string`), so its offset is the documented first
member. `EditorMaterialComponent` is an editor-only component; it is not serialized and
does not enter `scene`'s component registry.

Undo captures component bytes per entity at widget activation and records the
before/after pair on release; transform restores mark the transform dirty. Structural
ops (create, delete subtree, duplicate, detach, reparent, add/remove component,
drop-spawn) record a full document before/after snapshot, which restores exact entity
handles and sibling order. Undo/redo marks the document dirty. PIE writes no editor
history.

## Live coding (E8)

The editor can rebuild a C# gameplay script and swap it into the running play
world without restarting the editor or losing entity state.

```
Scripts > Compile and Reload (F9)
        |
        v
LiveCodingService: FileWatcher -> debounce -> dotnet build (worker thread)
        |                                          |
        |                                 Roslyn diagnostics
        v
GameplayRuntime::request_reload()  (fresh collectible AssemblyLoadContext)
        |
        v
play tick -> GameplayRuntime::update() -> swap at the frame boundary
```

- `LiveCodingService` (`engine/editor/src/LiveCoding.cpp`) is graphics- and
  scripting-independent. It watches the project's `.cs` files, coalesces the
  save burst, runs `dotnet build -o <out> -p:BaseIntermediateOutputPath=<obj>/`
  on a worker thread, parses `file(line,col): error CSxxxx: ...` diagnostics, and
  publishes a result only when the output assembly content changed. Native files
  (`.cpp`, `.h`, `.csproj`, ...) passed with `--native-source` cannot be patched
  in-process; they set `RestartRequired` instead of compiling.
- `EditorLiveCoding` binds one entity in the PIE play world to one
  `GameplayRuntime` generation. The entity, its handle, and its component
  storage stay in the native `Scene`; only managed code is replaced, so
  transform values authored before the reload survive it. `PlaySession` exposes
  `tick` and `before_stop` hooks so the runtime is released before the cloned
  play world (and its ALCs) is destroyed.
- The fallback is a native hot restart: `Scripts > Hot Restart (Native)` calls
  `spawn_detached()` with the editor's original command line, releases the
  script ALCs, and quits the current process. The replacement starts a fresh
  session.

Run it against the sample script assembly:

```sh
./build/windows-x64/bin/whale_editor --live-coding \
  --script-project samples/script-game/Script/ScriptGame.csproj \
  --script-assembly build/windows-x64/managed/ScriptGame/ScriptGame.dll \
  --script-bootstrap build/windows-x64/managed/Gameplay/Whale.Gameplay.dll \
  --script-type "ScriptGame.SpinBehaviour, ScriptGame"
```

Edit `SpinBehaviour.cs`, save, and press F9 (or wait for the debounced
auto-build). The console prints the build result and the
`hot reload: <old MVID> -> <new MVID>` line; the same play entity keeps its
transform and continues with the new behaviour. `--no-live-coding` disables the
watcher. Compile-only use works without a script type or bootstrap: diagnostics
still appear in the console.

Limitations: `dotnet build` runs through the platform shell (`std::system`), so
cancellation drops the result rather than killing the compiler; the source scan
only adds newly created files (deleted files keep their watch until the next
configure); scripts must be ALC-safe (no static caches, no surviving threads);
and a native change always needs the process restart.

## Building and running

```sh
cmake --preset windows-x64
cmake --build --preset windows-x64
./build/windows-x64/bin/whale_editor --frames 120
./build/windows-x64/bin/whale_editor --frames 120 --no-dynamic
./build/windows-x64/bin/whale_editor --frames 120 --resize-stress
./build/windows-x64/bin/whale_editor --frames 60 --screenshot editor.ppm
```

Options: `--frames N`, `--width W`, `--height H`, `--validation`/`--no-validation`,
`--no-dynamic`, `--resize-stress`, `--screenshot out.ppm`, `--ini path`, `--assets dir`,
`--debug-ui-orientation`, `--ui-flip-y`, `--ui-scale S`, `--live-coding`,
`--script-project path`, `--script-assembly path`, `--script-bootstrap path`,
`--script-type name`, `--dotnet path`, `--native-source path`, `--help`.
`--screenshot` writes a binary PPM of the presented backbuffer on the final frame.

## NFC / scope boundaries

Implemented: docking, layout persistence, panels listed above, offscreen viewport,
camera navigation, entity create/select/delete-subtree/duplicate/reparent, transform/
name/material edits, add/remove reflected components, asset listing and glTF
drop-spawn, console/stats, dirty prompts, autosave, versioned `.whalescene` save/load,
structural snapshot undo, value-edit undo, translate/rotate/scale gizmos with
world/local and snapping, click picking with double-click framing, and play-in-editor
(play/pause/step/stop, time scale, and exact restore).

Deferred:
- Multi-viewport and rendered (GPU-captured) thumbnails, shadows/IBL/bloom/TAA in
  the editor viewport: later renderer work. The thumbnail cache is already
  bounded and keyed for that capture path.
- Compact collider/camera/light authoring components: this branch has no such scene
  components yet, so the serializer writes the registered scene set (transform, name,
  renderable, tags, audio, joint, navmesh, nav agent) plus the editor material.
- glTF drop-spawn uses the first mesh/material and base-color texture; full scene
  import is later.
- Play-side entity creation/destruction is not previewed in the edit world until Stop;
  the gameplay tick hook is empty in the editor shell.

## Tests

`ctest --preset windows-x64` runs the full suite (271 cases in this integration).
The editor-specific cases are:

- `test_editor_reflection.cpp`, `test_editor_undo.cpp` - reflection registry and
  value-edit undo;
- `test_editor_document.cpp`, `test_scene_serialization.cpp`,
  `test_editor_structural_undo.cpp` - document dirty/prompt state, `.whalescene`
  round-trip and version handling, subtree delete, and snapshot restore;
- `test_editor_console.cpp` - clipper visible-range math and max-line bounds;
- `test_editor_viewport_input.cpp` - RMB capture, Esc/focus-loss release, pan, dolly,
  fly speed, and text-input suppression;
- `test_gizmo.cpp`, `test_picking.cpp`, `test_play_session.cpp` - pure gizmo math,
  ray/AABB picking and framing, and PIE snapshot/clone/restore/time accounting;
- `test_live_coding.cpp` (with `WHALE_BUILD_SCRIPTING=ON`) - Roslyn diagnostics,
  native-change restart detection, restart-plan/launcher plumbing, and the full
  edit -> dotnet build -> ALC swap with entity state preserved.
