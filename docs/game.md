---
title: "Standalone game (M14b)"
---
# Standalone game (M14b)

`whale_game` is the playable vertical slice: it loads the M14 courtyard, spawns a
`CharacterVirtual` player, follows the player with a spring-arm camera, animates
the player and a navigation-driven patrol character, renders through the
existing `FrameGraph` stack, and exposes a HUD, pause/settings menu, save game,
rotating log, and headless mode. V2/A11 adds optional C# gameplay: a managed
behaviour is bound to the player and patrol entities, receives the sampled
`PlayerIntent`, and hot-reloads at a frame boundary without restarting the game. M36 adds a runtime cooked-content path: the
environment mesh and texture products can come from a loose cooked tree or an
`WHLPAK` archive mounted through `asset::ContentManager`, while the scene
layout, colliders, navmesh, lights, player, and character animation stay on the
source assets.

![Courtyard](screenshots/game.png)

![HUD and pause menu](screenshots/game-hud.png)

## Build and run

```sh
cmake --preset windows-x64
cmake --build --preset windows-x64

./build/windows-x64/bin/whale_game --frames 600
./build/windows-x64/bin/whale_game --frames 60 --headless
./build/windows-x64/bin/whale_game --frames 60 --headless --print-stats
./build/windows-x64/bin/whale_game --scene assets/demo/scene.json --frames 120
./build/windows-x64/bin/whale_game --frames 60 --screenshot game.ppm
./build/windows-x64/bin/whale_game --cooked build/cooked --frames 600
./build/windows-x64/bin/whale_game --cooked build/cooked.whalepak --frames 600
./build/windows-x64/bin/whale_game --frames 60 --headless --cooked build/cooked
./build/windows-x64/bin/whale_game --frames 600 --script build/windows-x64/managed/GameScript/GameScript.dll
./build/windows-x64/bin/whale_game --frames 60 --headless --script build/windows-x64/managed/GameScript/GameScript.dll
./build/windows-x64/bin/whale_game --frames 600 --no-scripts
./build/windows-x64/bin/whale_game --bench --width 1280 --height 720 --frames 300 `
  --csv bench/out/game-720.csv --json bench/out/game-720.json
```

CLI:

| Flag | Meaning |
|---|---|
| `--frames N` | Stop after N rendered frames (windowed) or N fixed ticks (headless). |
| `--headless` | No window, Vulkan, ImGui, or audio. Runs the same `GameWorld::tick` path. |
| `--scene PATH` | Load an `.whalescene` / demo placement document. Missing or unsupported files fall back to the procedural courtyard. |
| `--cooked PATH` | Mount a loose cooked directory (watched), an `WHLPAK` file, or a patch store root (`state/active.whalestate`, active base+patch version). Repeatable; later mounts shadow earlier ones by priority. Omit for the unchanged source glTF path. |
| `--intro PATH` | Plays a `.whalecine` cutscene before the first gameplay tick. See [cutscene](/whale-website/cutscene/). |
| `--services PATH` | Achievement/stat progress file (default `saves/services.json`). See [platform-services](/whale-website/platform-services/). |
| `--services-catalog PATH` | Authored achievement/stat manifest; the built-in catalog is used when omitted. |
| `--language ID` | UI language (`en`, `vi`, `zh`, ...). Defaults to `Settings::language`. See [localization](/whale-website/localization/). |
| `--locale-dir DIR` | Directory of `<id>.json` catalogs; default `<assets>/locale`. |
| `--ui-font PATH` / `--fallback-font PATH` | UI typeface and the CJK fallback merged into the same atlas. |
| `--strict-locale` | Exit code 2 when the UI asks for a string no catalog provides (CI gate). |
| `--save PATH` | Save slot (default `saves/slot0.json`). Loaded on launch when present. |
| `--settings PATH` | Settings file (default `%APPDATA%\whale\settings.json`). |
| `--print-stats` | Print a one-line summary at exit. |
| `--start-paused` | Start with the pause/settings menu open (used for the HUD screenshot). |
| `--width` / `--height` | Window size (default 1280x720). |
| `--screenshot PATH` | Binary PPM of the presented backbuffer on the final frame. |
| `--validation` / `--no-validation` | Vulkan validation (on by default in debug builds). |
| `--bench` | Record M28 frame/pass timings for the courtyard. `--frames` becomes the measured count; settings and save slots are ignored. |
| `--warmup N` | Bench warm-up frames (default 30). |
| `--csv PATH` / `--json PATH` | Per-frame CSV and summary JSON. |
| `--baseline PATH` / `--compare PATH` | Compare against a committed baseline and set the exit code. |
| `--run-index N` / `--label TEXT` | Bench metadata for a three-run series and dashboard labels. |
| `--no-dynamic` | Exercise the RHI render-pass fallback. |
| `--assets DIR` / `--shaders DIR` | Override the executable-relative asset/shader directories. |
| `--script PATH` | C# gameplay assembly to load (default: `<exe>/managed/GameScript/GameScript.dll`, then the build-tree script). |
| `--script-type TYPE` | Assembly-qualified behaviour type (default `GameScript.PlayerBehaviour, GameScript`). |
| `--no-scripts` | Do not create a scripting host; run the native game unchanged. |
| `--no-script-reload` | Load the script once and do not watch the DLL for hot reload. |

Controls: `WASD` move, `Shift` run, `Space` jump, mouse orbit, wheel zoom,
`Esc` pause. The pause menu exposes Resume, Save, Settings (resolution scale,
V-Sync request, mouse sensitivity, master volume, display mode), and Quit.

## Module split

| Target | Contents | Depends on |
|---|---|---|
| `whale_game_core` | `GameWorld`, `CookedContent` (CPU manifest/plan mapping), `GameScripts` (C# gameplay bridge), `GameRenderer`-independent scene/settings/save/input/spring-arm code, JSON, rotating log, headless runner | `core`, `animation`, `asset`, `audio`, `input`, `navigation`, `physics`, `scene`; `whale_scripting_gameplay` when `WHALE_BUILD_SCRIPTING` |
| `whale_game_app` | `GameApp` (window/device/ImGui/audio/frame loop), `GameRenderer`, cooked GPU upload/retirement | `whale_game_core`, `platform`, `rhi`, `renderer`, `ui` |
| `whale_game` | Sample entry point and CLI | `whale_game_app` |

`GameRenderer` adds scene bindings and passes only; it reuses
`renderer::FrameGraph`, `Camera`, `Mesh`, `Material`, `ShaderLibrary`, `Ibl`,
`Shadow`, `Bloom`, and `Tonemap`. There is no second RHI or render graph.

## World and scene source

`SceneSource` accepts two schemas:

- `whale.m14.demo-scene/1` — the shipped `assets/demo/scene.json`, 24 entities,
  four materials, sun plus two colonnade lamps, spawn `(0, 0.05, 12)`.
- `whale.whalescene/1` (and `whale.scene/*`) — a small placement document with
  `spawn`, `entities` (`mesh`/`model`, `primitives`, TRS, `collider` or
  `rigid_body`), and optional `lights`.

The loader resolves mesh and texture paths relative to the scene document. If
the explicit `--scene` file is missing, unreadable, or uses an unsupported
schema, `load_scene()` returns a populated **procedural courtyard** (ground,
four walls, six columns, statue, crates, sun and two lamps) and a warning in the
log. A headless run therefore works without any asset checkout.

`GameWorld` instantiates the definition:

- One static mesh collider for the baked courtyard (the three architecture
  entries share one mesh; it is registered once).
- Box/sphere bodies from each entity's collider, including the eight dynamic
  crates and six spheres.
- A static ground box only when no scene collider covers the floor.
- A Recast/Detour navmesh from the courtyard triangle soup, with a flat
  courtyard fallback if Recast rejects it. Near-horizontal ground triangles are
  wound upward before the build because the M14 slab is authored downward and
  Recast derives walkability from winding.
- A capsule `CharacterVirtual` at the spawn, 0.35 m radius, 0.55 m half-height,
  45 degree slope limit, 0.35 m step height, 5.5 m/s jump. Walk is 3 m/s, run is
  6 m/s; gravity comes from `PhysicsConfig` (-9.81). Its fixed-step move is split
  into segments of at most 8 cm (`CharacterDesc::max_substep_distance`) so a
  sprint, a fast fall, or moving ground never sweeps a thin prop or wall in a
  single long step.
- A second skinned character driven by `NavAgent` around four patrol points.

The player and patrol rigs reuse the existing `assets/character.gltf` clips.
`idle_loop`/`walk_loop` are selected by a two-state machine; running raises the
walk playback speed. Footsteps are distance-driven (no authored animation event
exists in `character.gltf`), and each event plays a small procedurally generated
48 kHz click through the existing mixer.

## Render interpolation

Simulation stays on the fixed 1/60 step. `GameWorld` keeps the previous and
current transform of every moving instance, the player, the patrol, and the
vehicle; `GameApp` sets `world.set_render_alpha(interpolation_alpha(accumulator,
fixed_step))` after stepping and the renderer samples the pair (translation and
scale linearly, rotation by shortest-arc slerp). `Interpolation.h` holds the pure
helpers. Gameplay and animation always read the unsampled state, so a display
frame that runs zero, one, or two ticks renders smoothly without changing the
simulation; `alpha` 1 is the latest tick and is the default used by headless
runs and tests.

## Camera

`SpringArm` is a pure, unit-tested helper. Yaw/pitch orbit around the player's
head. The arm resolves the nearest of a Jolt raycast and the scene AABB list,
pulls in immediately on a hit, and eases back out at 7 s^-1. Pitch is clamped to
[-1.05, 0.55] rad and zoom to [1.6, 10] m. The pivot is the interpolated player
position, so the arm target is as smooth as the rendered character.

## Vehicle

`V` toggles the drivable car. It is a Jolt `VehicleConstraint` (not a joint)
with a 4-wheel independent suspension, automatic gearbox, and front/rear
differentials; `VehicleComponent` mirrors it into the ECS. The chase camera
pulls back with speed and reuses the spring-arm obstruction clamp. See
`docs/vehicles.md` for the API, presets, courtyard lane, and test coverage.

## C# gameplay (V2/A11)

`GameScripts` (`engine/game/include/whale/game/GameScripts.h`) owns a private
`Scene` and one `gameplay::GameplayRuntime` host. It binds two live actors:

| Entity | Components | Access |
|---|---|---|
| `Player` | `Transform`, `Name`, `PlayerIntent` | read/write |
| `Patrol` | `Transform`, `Name` | position/rotation read/write; no input component |

Before each rendered frame the game mirrors `PlayerState`/`NpcState` into the
scene, writes the sampled `PlayerIntent` into the player entity, polls the
script DLL, and calls `OnUpdate` once per scripted entity. The resulting intent
is what `GameWorld::tick` consumes for that frame's fixed steps, so a behaviour
can read the player's input and author the intent it wants instead (the sample
forces sprint while holding forward and jumps every two seconds). A player
transform authored by the script is applied through
`GameWorld::teleport_player()`, which keeps the character controller, camera,
animation, and save state coherent. The patrol transform is mirrored from the
simulation into the script scene; a script-authored patrol transform is not
written back because the nav agent owns that character.

Managed access is through the generated `PlayerIntentAccessor`:

```csharp
public override void OnUpdate(UpdateContext context)
{
    if (!context.PlayerIntent.IsValid) return;   // patrol entity
    if (context.PlayerIntent.Move.Y > 0.5f) context.PlayerIntent.Sprint = true;
    context.PlayerIntent.Jump = false;           // consume/clear an edge if desired
}
```

`PlayerIntent` is the same `whale::input::PlayerIntent` value the simulation
reads; the reflection manifest exposes it directly, so there is no parallel
mirror struct. The C ABI carries the three mirrors (transform, spinner, player
intent) as optional pointers, and `WHALE_SCRIPT_API_VERSION` is `3`.

Hot reload follows the M17.3 frame-boundary rule: a rebuilt `GameScript.dll` is
detected by `poll_reload()`, each bound entity gets a fresh collectible
generation, and after that frame's `update()` the pending generations become
active while the old ALCs unload. The native `GameWorld`, the player body,
tick count, camera, and `PlayerIntent` component are never recreated. The HUD
shows the active generation and reload count, and the reload log prints both
assembly versions.

Scripts are optional. `--no-scripts`, a build without `WHALE_BUILD_SCRIPTING`, or
a missing managed assembly keeps the native path and logs why scripting is off;
an explicit `--script` with a broken path fails the launch so the error is not
silent. `--headless` uses the same `GameScripts::update` path and reports
`scripts`, generation, and reload count in `--print-stats`.

### A11 demo

```powershell
# keep the game running
.\build\windows-x64\bin\whale_game --frames 0

# edit samples/game/Script/PlayerBehaviour.cs, then rebuild only the script
dotnet build samples/game/Script/GameScript.csproj -c Release `
  -o build/windows-x64/managed/GameScript `
  -p:BaseIntermediateOutputPath=build/windows-x64/scripting/game-script-obj/ `
  -p:WhaleGameplayDir=build/windows-x64/managed/Gameplay
```

The next frame prints `hot reload: ... -> ...` and the same player continues
with the edited behaviour. The shipped default is the build-tree
`managed/GameScript/GameScript.dll`; a distribution can place
`managed/Gameplay` and `managed/GameScript` next to `whale_game.exe`.

## Renderer

Per frame the graph is rebuilt only on a swapchain size change and then records:

1. Two 2048² shadow cascades (depth-only, opaque then alpha-masked casters).
2. Procedural sky into HDR + velocity + depth.
3. Opaque PBR (static, dynamic, and skinned) with IBL, direct sun, two point
   lamps, cascaded shadows, and MRT velocity.
4. Exposure-space bloom (five levels).
5. ACES tonemap into the swapchain.
6. The ImGui overlay via `UiRenderer`, composited after the graph.

The scene uses the existing PBR shaders and material UBO contract. base-colour
textures are cached by path; absent normal/ORM/emissive maps use the existing
1x1 fallbacks. The sample geometry in `whale_pbr` is authored for this renderer's
flipped front-face convention; the M14 courtyard and props are standard glTF
(counter-clockwise front faces, outward normals). `GameRenderer` therefore gives
scene glTF items the glTF convention (`front_face_clockwise=false`) and
double-sided shading, so the shader flips `N` on back faces. That makes the
paving slab receive the sun and the inner courtyard walls visible and lit.
Procedural fallback geometry and the skinned character keep the engine
convention.

## Cooked content mode (M36)

`--cooked <dir|pak>` routes the environment through
`asset::ContentManager`:

- A directory mount is indexed recursively and watched through
  `AssetReloader`; a regular file is mounted as an `WHLPAK` archive and is
  immutable at runtime.
- Each `--cooked` argument becomes a mount with increasing priority, so the
  last one wins. `--cooked loose --cooked game.whalepak` prefers the archive;
  the reverse order prefers the loose tree.
- `open()` reads `manifest.whalebin` through the registry, so a manifest stored
  inside the pak is visible. `CookedContent::build_plan()` maps the manifest
  onto the already-loaded `SceneDefinition`.

Without `--cooked` the content mode is `source` and behaviour is unchanged.

### What stays on source assets

The placement document (`assets/demo/scene.json` or `--scene`), spawn,
lights, collider bodies, mesh colliders, the Recast navmesh, the player, and
both skinned character instances always come from the source assets. The
environment switch is deliberately narrow:

| Data | Cooked mode |
|---|---|
| Environment mesh geometry | `meshes/<name>.kmesh` product |
| Base-colour texture | `textures/<name>.ktex` product |
| Scalar material factors (`base_color`, metallic, roughness, alpha cutoff) | source glTF material (until material products exist) |
| Normal / ORM / emissive maps | source material factors only; absent maps use the 1x1 defaults |
| Scene layout, colliders, navmesh, lights, spawn | source scene document |
| Character mesh, skeleton, clips, palette | source `character.gltf` |

The character boundary is explicit in `GameRenderer::add_character_items()`:
cooked skeletons and animation products do not exist yet, so the character
path never consults the cooked plan.

### Mapping and fallback rules

A scene entity maps to a cooked mesh when the manifest has a `Mesh` product
whose `source` path equals the entity's `mesh` path, or whose source stem /
asset name equals the mesh stem. The entity's authored `primitives` selection
is preserved, so the three courtyard architecture entities still draw their
floor, wall, and accent submeshes from one cooked mesh.

A material maps to a cooked texture when a `Texture` product's asset name or
source stem equals the scene entity's `material` name. The cooked texture's
alpha mode/cutoff drives the alpha-mask permutation; the mesh is drawn with
the glTF front-face convention, matching the source path.

Fallbacks are per entity and never fatal:

- A missing mount, missing manifest, missing product, invalid `.kmesh`/
  `.ktex`, or a primitive outside the cooked submesh range keeps the entity on
  its source glTF draw.
- A material without a cooked texture keeps the source texture (or the white
  default when the source material has none).
- If no entity produces a cooked draw, the whole run reports content mode
  `source` and logs the reasons. The sample never fails because a cooked set is
  incomplete.
- Source glTF meshes remain resident because physics, navigation, scalar
  material factors, and the per-entity fallback still use them. This costs CPU
  memory and one extra hidden draw item per cooked entity, but avoids a second
  asset-loading path and keeps fallback instantaneous.

Diagnostics are logged at startup and on every reload:

```text
[game.content] mounted directory 'build/cooked' (priority 10, watching)
[game.content] manifest package 'whale-demo' platform 'windows' profile 'shipping': 10 asset(s) from 1 mount(s)
[game.content] content mode: cooked (generation 4, 1 mount(s), 1 watched; manifest 10 asset(s), 6 mesh product(s), 4 texture product(s); 24 cooked entities, 4 cooked material(s), 0 source fallback(s))
[game.content] fallback: <reason>
```

The HUD shows the active content mode and the number of cooked draw items.
Headless runs print the same mode/count line and report it in
`HeadlessReport::content`.

### Hot reload and GPU retirement

`GameApp` polls the content manager every frame while a loose directory is
mounted. A manifest or product event rebuilds the CPU plan, which holds its own
`AssetBlobHandle`s and parsed products. The renderer receives the new plan
through `queue_cooked_plan()` and applies it in `render()`, which runs after
`Device::begin_frame()`:

1. `AssetUploader::retire_for_frame(frame_index)` releases objects whose drop
   frame has passed, so the slot fence has been observed.
2. The previous cooked generation's materials, meshes, and textures are handed
   to the uploader with `frame_boundary_drop_frame()` (current frame + two).
3. The new products upload through `AssetUploader::upload_mesh()` /
   `upload_texture()` and new draw items are appended.
4. Source draws for entities covered by the new plan are disabled; entities
   that fall out of the plan are re-enabled.

Pak mounts are immutable, so paks have no watcher. `content.retire()` releases
superseded loader blobs; the plans keep old CPU bytes alive until they are
replaced. This ordering keeps a command buffer from frame N valid while frame
N+1 records against the new mesh or texture.

### Producing a cooked set for the demo

The demo project manifest lives next to its sources (the asset pipeline owns
it) and lists the environment meshes and textures:

```json
{
  "package": "whale-demo",
  "platform": "windows",
  "profile": "shipping",
  "assets": [
    { "name": "courtyard", "type": "mesh", "source": "courtyard.gltf" },
    { "name": "column", "type": "mesh", "source": "column.gltf" },
    { "name": "stone_floor", "type": "texture", "source": "stone_floor.png",
      "format": "rgba8", "srgb": true }
  ]
}
```

```sh
./build/windows-x64/bin/whale_cook --manifest assets/demo/cook.json \
    --out build/cooked --texture-format rgba8
./build/windows-x64/bin/whale_pak pack --input build/cooked \
    --output build/cooked.whalepak \
    --manifest build/cooked/manifest.whalebin --compress
```

`--manifest` on `whale_pak` is required for identity lookup: without it the
packer derives IDs from file paths, and `ContentManager::resolve(id, kind,
sub)` will not find the products. Path lookup inside a pak still works.

## Settings, save, and log

`Settings` is versioned JSON: `resolution_scale`, `vsync`,
`mouse_sensitivity`, `master_volume`, `display_mode`. Resolution scale resizes
the swapchain live; mouse sensitivity is consumed by the camera; master volume
is applied through `AudioMixer::set_master_gain`; display mode uses SDL3 desktop
fullscreen. V-Sync is persisted and logged, but the M14 RHI presents with
`VK_PRESENT_MODE_FIFO_KHR` and has no runtime present-mode setter, so the live
switch is a documented gap.

`SaveGame` stores `tick_count`, player position/yaw, and a settings snapshot in
`saves/slot0.json`. It is loaded on launch when present; the snapshot wins over
the settings file for that session.

`RotatingLog` adds a file sink to the core logger: `logs/whale.log`, rotating
to `logs/whale.log.1` at 5 MB (two files total).

## Headless and tests

`--headless` runs the identical `GameWorld` tick for 600 frames by default; the
first 120 ticks hold forward input so the run proves collision, navigation, and
animation advancement. It creates no SDL window, Vulkan device, ImGui context,
or audio thread.

Tests cover JSON, settings/save round-trips, spring-arm and ray/AABB math, the
gameplay action map, missing/unsupported scene fallback, the shipped demo
document, and a 600-tick headless run. M36 adds CPU-side cooked tests:

- manifest products -> scene entity/material mapping, including the shared
  courtyard mesh and per-entity fallback for a missing mesh;
- a declared-but-missing product falling back to source without failing;
- pak-over-loose and loose-over-pak priority;
- a loose-directory product change producing a new generation while the old
  plan keeps its CPU bytes;
- a 600-tick headless run whose scene is backed by a synthetic cooked set.

## Sources read

| Reference | Concrete behavior used |
|---|---|
| `resources/kohi/kohi.runtime/src/core/engine.c` | Frame loop pumps platform messages, updates clock/systems, calls `app->update`, `prepare_frame`, `render_frame`, then submits; shutdown is ordered after the loop. `GameApp` mirrors poll → fixed ticks → build/render → present → graceful teardown. |
| `resources/kohi/kohi.runtime/src/systems/asset_system.c` | Assets are addressed by package + name through a VFS; sync/async requests resolve against the default package. `ContentManager` mounts packages in priority order and resolves cooked products by `(AssetId, kind, sub)` or path. |
| `resources/godot/core/io/file_access_pack.cpp` | `FileAccessPack`/`PackedData` resolve `res://` paths across mounted pack sources and keep pack contents read-only at runtime. The `WHLPAK` mount is the equivalent: one immutable archive indexed by path and identity, shadowed by mount priority. |
| `resources/WickedEngine/WickedEngine/wiResourceManager.cpp` | The resource manager keys loaded resources by name/hash and hands out shared references; replacing an entry retires the previous reference after consumers release it. Our `AssetBlobHandle` generation swap and `AssetUploader` drop-frame retirement follow the same ownership rule. |
| `resources/godot/scene/main/scene_tree.cpp` | `physics_process()` flushes transforms before/after physics, processes timers, and flushes deletes; `process()` handles idle work separately. `GameWorld` keeps simulation on a fixed 1/60 step and leaves render/interpolation to the frame loop. |
| `resources/B3DFramework/Source/Engine/Core/Scene/B3DScene.cpp` | `Scene::Create` clones a hierarchy and initializes it; `Instantiate` clones the root into a runtime collection. `SceneSource` + `GameWorld` perform the equivalent: a document is instantiated into runtime entities, bodies, and instances. |
| `resources/LuminaEngine/Engine/Editor/Source/Play/StandaloneLauncher.cpp` | Standalone launch validates the game binary/project, passes explicit project/map arguments, and uses a separate `--logfile=Standalone` so it cannot rotate the editor's log. `whale_game` owns `--scene`/`--cooked`/`--save`/`--settings` and its own `logs/whale.log`. |
| `resources/JoltPhysics/Jolt/Physics/Character/CharacterVirtual.h` | `Update` moves a velocity-driven virtual character and requires the caller to apply gravity; `ExtendedUpdate` combines stick-to-floor and walk-stairs, and slope/step limits are settings. Our controller feeds desired horizontal velocity + jump through `PhysicsWorld` and uses its evolved character implementation. |
| `resources/WickedEngine/WickedEngine/wiScene.cpp` | `Scene::Update` runs scripts first, then animation/camera/scene systems, and `camera.UpdateCamera()` refreshes the view. `GameWorld::tick` updates the player, navigation, and both animation rigs before the camera is positioned. V2 follows the same ordering: `RunScriptUpdateSystem` (line 48) runs before spline/animation/scene work because scripts may create entities and components, so `GameScripts::update` runs before the frame's fixed ticks and its script-authored transform is applied through `teleport_player` before `GameWorld::tick`. |
| `resources/godot/scene/main/scene_tree.cpp` | `SceneTree::physics_process()` flushes transform notifications before the physics callback and again after it (lines 643, 664). `GameScripts` mirrors player/patrol transforms into the script scene before `OnUpdate`, then calls `resolve_dirty()` after copying the authored transform back, which is the same "state is coherent on both sides of the step" rule. |

## Known gaps

- **Skeleton/animation cooking.** The cooker emits mesh and texture products
  only. `assets/character.gltf` (15 bones, `idle_loop`/`walk_loop`) is still
  loaded from source for both skinned characters, and `GameRenderer` never
  routes the character through the cooked plan. Cooked skeleton, skin, and
  clip products are the next step.
- **Material products.** Scalar material factors still come from the source
  glTF material. Cooked normal, ORM, and emissive maps are not wired, so those
  slots use the renderer's 1x1 defaults in cooked mode.
- **Source assets stay resident.** Environment glTF meshes are still loaded for
  colliders, navmesh, material factors, and fallback. There is no streaming and
  no GPU memory budget for keeping both representations.
- **Pak mounts are immutable.** Only loose directories are watched. Hot reload
  of a pak requires restarting with the new archive.
- **The demo project manifest is pipeline-owned.** This feature does not commit
  `assets/demo/cook.json`; the asset pipeline owns source manifests. The
  documented commands produce a set from any manifest placed next to the
  sources.
- **Script scope.** Only the player and patrol entities are exposed; scene
  props, lights, and the dynamic crates are not script entities yet. The patrol
  has no `PlayerIntent` component, so a behaviour must check
  `context.PlayerIntent.IsValid` before using it.
- **Script state is generation-local.** Entity and component state survives a
  hot reload, but managed fields inside the behaviour (for example `_elapsed`)
  restart because a new instance is created in the fresh ALC.
- **No script packaging step.** The sample ships as a loose
  `managed/GameScript/GameScript.dll`; there is no cooked/pak path for managed
  assemblies, and the DLL is not signed.
- V-Sync cannot be switched live because the RHI hard-codes FIFO; the setting is
  persisted and applied on a future device/present-mode path.
- The display-mode setting uses desktop fullscreen for both Fullscreen and
  Borderless; exclusive mode selection is deferred.
- `assets/character.gltf` has no run clip and no authored footstep event; run
  uses the walk clip at a higher playback speed and footsteps are distance-driven.
- No TAA, UI viewport, editor play-in-editor integration, or multi-viewport.
