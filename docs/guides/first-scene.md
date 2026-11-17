---
title: "Your first scene: camera, light, and a mesh"
---
# Your first scene: camera, light, and a mesh

whale does not yet have a scene file loader that a sample can open by path. A "scene" is assembled from two layers:

- a CPU-side `whale::Scene` with entities, hierarchy, and `TransformComponent`s, and
- GPU-side `renderer::Mesh`, `renderer::Material`, descriptor sets, and a `renderer::Camera` wired into a `FrameGraph`.

The samples perform that wiring explicitly. `whale_pbr` is the most complete example; `whale_mesh` is the smallest with a textured glTF, depth, and a free-fly camera. The editor has an `EditorScene` cache connecting ECS entities to GPU meshes, but it is still an M12 shell: gizmos and play-in-editor are M13. There is no stable public scene format yet.

## Start from a known-good frame

Run the smallest path first:

```powershell
./build/windows-x64/bin/whale_mesh --frames 120
./build/windows-x64/bin/whale_pbr --frames 120
```

`whale_mesh` creates a window, initializes Vulkan, loads `assets/cube.gltf`, uploads `checker.png`, builds a depth-tested pipeline, and renders one cube through `FrameGraph`. `whale_pbr` adds IBL, cascaded shadows, HDR/tonemap, bloom, auto exposure, TAA, and the character. Both are single-file programs and are the reference for wiring order.

Useful flags while iterating:

```powershell
# Validation is on by default in a debug-style build.
./build/windows-x64/bin/whale_mesh --frames 120 --validation

# Force the VkRenderPass fallback instead of dynamic rendering.
./build/windows-x64/bin/whale_mesh --frames 120 --no-dynamic

# Exercise swapchain recreation.
./build/windows-x64/bin/whale_mesh --frames 120 --resize-stress

# Capture a PBR frame for visual review (PPM).
./build/windows-x64/bin/whale_pbr --frames 120 --dump-frame first.ppm
```

## Camera

`whale::renderer::Camera` is a perspective camera with a right-handed, Y-up basis and a [0, 1] depth range. It looks down **-Z** when yaw and pitch are zero. Yaw and pitch are **radians**; the field of view is **degrees**.

```cpp
#include "whale/renderer/Camera.h"

using namespace whale;

renderer::Camera camera;
camera.set_position({0.0f, 1.7f, 5.0f});
camera.set_orientation(0.0f, -0.12f);      // yaw, pitch (radians)
camera.set_perspective(55.0f, 0.1f, 200.0f); // fovY degrees, near, far

const f32 aspect = static_cast<f32>(device.width()) /
                   static_cast<f32>(device.height() > 0 ? device.height() : 1);
const Mat4 view = camera.view();
const Mat4 projection = camera.projection(aspect);
const Mat4 view_projection = camera.view_projection(aspect);
```

The PBR sample starts at `(0, 6.4, 14)` with yaw `0`, pitch `-0.44` radians, and a 55° FOV. The mesh sample starts at `(0, 0.35, 3.4)` with pitch `-0.06`.

For mouse look, call `camera.look(delta_x, delta_y)`: positive X turns right, positive Y looks down. For movement, build local `(right, up, forward)` and call `camera.move(direction, distance)`. The samples map WASD to local X/Z, Q/E to local Y, and apply `speed * delta_time`.

Upload `view`, `projection`, `view_projection`, and `Vec4(camera.position(), 1.0f)` to camera UBO set 0. `whale_mesh` uses a 208-byte std140 block; `whale_pbr` uses a larger block with previous-frame matrices, jitter, and exposure. Check each sample's `static_assert` before reusing a layout.

## A minimal ECS scene

The ECS layer is graphics-independent. Include `whale/scene/Scene.h` and `whale/scene/Components.h`:

```cpp
#include "whale/scene/Components.h"
#include "whale/scene/Scene.h"

using namespace whale;

Scene scene;

Entity cube = scene.create_with_transform();
scene.registry().emplace<NameComponent>(cube, "Cube");
scene.transforms().set_local(
    cube, Transform{{0.0f, 0.5f, 0.0f}, Quat::identity(), {1.0f, 1.0f, 1.0f}});

Entity pivot = scene.create_with_transform();
scene.transforms().set_local(
    pivot, Transform{{0.0f, 0.0f, 0.0f}, Quat::from_euler(0.0f, 0.785f, 0.0f), {1.0f, 1.0f, 1.0f}});

scene.set_parent(cube, pivot);       // cube keeps its local transform
scene.transforms().resolve_all();    // world = parent * local

const Mat4 world = scene.transforms().world_matrix(cube);
```

Important details:

- `TransformComponent::local` is authored data. Direct writes are forbidden by convention because the cached local matrix and dirty queue would go stale. Use `set_local(...)`, or patch and call `mark_transform_dirty(entity)`.
- `create_with_transform()` adds a `TransformComponent`; `create()` does not. Call `add_transform(entity)` when needed.
- `set_parent(child, parent)` rejects self-parenting, cycles, invalid entities, and endpoints without a transform. It preserves the child's local transform; `set_parent_preserve_world` rewrites it so the world matrix stays put.
- `resolve_all()` walks hierarchy preorder. `resolve_dirty()` is the incremental path. A renderer that reads `world_matrix` must resolve first.
- `scene.update()` runs registered scheduler systems, not an implicit transform pass.

This entity is still only CPU data. To draw it, put its world matrix in `renderer::MaterialUniforms::model` and draw the matching `renderer::Mesh`. The editor's `EditorScene::sync()` and `ViewportRenderer` show that bridge; there is no general extraction system in `whale::scene` yet.

## Lighting

There is no `LightComponent` in `engine/scene/include/whale/scene/Components.h`. Current lighting is uniform data, not an entity:

- `whale_pbr` declares a sample-local `LightUniforms` block with a directional light, eight light slots, ambient, and counts, written to descriptor set 0, binding 1, every frame. At `samples/pbr/main.cpp` lines ~1176-1186: direction `normalize({0.72, 0.45, 0.28})`, color `{2.6, 2.5, 2.3}`, ambient zero, and two point fills. The shader treats the directional vector as **surface-to-light**. The shadow fit uses `-directional_direction`; do not negate it twice.
- The editor viewport has a fixed sun `normalize({0.72, 0.45, 0.28})`, two point fills, and no cascaded shadows or IBL. That is intentional M12 scope.
- `whale::RenderWorld` / `LightData` in `RenderPacket.h` defines a renderer-neutral payload, but no sample or engine system consumes it yet. Treat it as an intended bridge, not a working feature.

For a first non-PBR scene, follow `samples/mesh/main.cpp`: a 48-byte `LightingUniforms` with direction, color, and ambient at set 0 binding 1. For PBR, copy the `whale_pbr` block and shadow setup. Keep the direction normalized.

## Getting the mesh into the frame

Use the glTF loader, then copy its CPU data into the renderer's mesh type. The conversion is explicit because `asset` does not know about GPU objects:

```cpp
#include "whale/asset/Gltf.h"
#include "whale/renderer/Mesh.h"

asset::Model model;
std::string error;
if (!asset::load_gltf("assets/cube.gltf", model, &error)) {
    // log error
}

std::vector<renderer::MeshVertex> vertices;
vertices.reserve(model.vertices.size());
for (const asset::MeshVertex& source : model.vertices) {
    vertices.push_back({source.position, source.normal, source.uv, source.tangent,
                        source.joints, source.weights});
}

std::vector<renderer::Submesh> submeshes;
submeshes.reserve(model.submeshes.size());
for (const asset::Submesh& source : model.submeshes) {
    submeshes.push_back({source.first_index, source.index_count, source.material_index});
}

renderer::Mesh mesh;
if (!mesh.create(device, vertices, model.indices, submeshes)) {
    // log error
}
```

`load_gltf` supports POSITION, NORMAL, TEXCOORD_0, tangents (or derives them), 32-bit or smaller indices, one mesh referenced by one node, metallic-roughness base color, skins, and clips. It does not import a full scene graph. `assets/demo/scene.json` is future placement metadata; `load_gltf` does not read it.

Then follow the `whale_mesh` pattern:

1. Create a sampler and a 1×1 white fallback texture.
2. Create descriptor set 0 for camera/lighting and set 1 for material + texture.
3. Build a pipeline with `vertex_stride = sizeof(renderer::MeshVertex)`, depth test/write, back-face culling, and `front_face_clockwise = true`.
4. Create a `FrameGraph`, import the backbuffer, and add a raster pass that binds the pipeline, sets a negative-height viewport, binds set 0, binds the mesh, binds set 1 per submesh, and calls `mesh.draw(commands, submesh_index)`.
5. Update camera/light uniforms from the frame's buffer slot, then call `graph->set_backbuffer(device.backbuffer())` and `graph->execute(device.command_list())` inside `begin_frame()` / `end_frame()`.

Copy `samples/mesh/main.cpp` for the first version; replacing the cube with `character.gltf` adds skinning and is a larger step. For PBR, start from `samples/pbr/main.cpp` and keep its descriptor layouts, shadow passes, and IBL bake.

## Authoring in the editor (M12, in progress)

Run the editor without `--frames` to keep it open:

```powershell
./build/windows-x64/bin/whale_editor --assets assets
```

- **Hierarchy** creates, duplicates, deletes, and reparents entities. **Inspector** edits name, transform, mesh, and material.
- **Asset Browser** scans the asset directory; drag a glTF tile into the **Viewport** to spawn it, or double-click it.
- **RMB/MMB** look, **wheel** dollies, **WASD/QE** moves, **Ctrl+Z/Ctrl+Y** undo/redo, **Del** deletes. **Window > Reset Layout** restores the dockspace and saves `.whale/editor-v2.ini`.

Missing: Play/Pause is disabled until M13, so there is no play-in-editor; gizmos are M13; scene saving and structural undo are M12.1. Viewport lighting is fixed; adding a light entity is not supported yet.

## Debugging the first scene

- **Validation:** debug-style builds default to `enable_validation = true`; `--no-validation` turns it off and `--validation` forces it on. A clean run prints no `VUID-` messages.
- **RenderDoc:** launch from RenderDoc and inspect draw calls and targets. The engine emits no Vulkan debug labels, so identify passes by order and the `FrameGraph` log. `whale_framegraph` writes `framegraph.dot`; render it to see culling.
- **Fallback and resize:** `--no-dynamic` exercises `VkRenderPass`/`VkFramebuffer`; `--resize-stress` catches resources rebuilt without `device.wait_idle()` or a stale depth target.
- **PBR profiling:** `--profile` / `--profile-csv out.csv` report per-pass GPU timestamps. `--no-taa`, `--no-bloom`, and `--shadow-off` isolate passes.

Common first-scene failures:

| Symptom | Likely cause |
|---|---|
| Black screen, no validation error | Camera looks away from the mesh; default forward is -Z. Check position, yaw/pitch, and near/far. |
| Mesh invisible from one side | Wrong winding. The Vulkan path uses a negative-height viewport and clockwise front faces. |
| Everything upside down or mirrored | A second Y flip, or a positive viewport height with clockwise front faces. |
| Mesh stretches or disappears at distance | Depth range is [0, 1], not [-1, 1]. Use `Camera::projection`, not a hand-written OpenGL matrix. |
| Object jumps when parented | Direct write to `TransformComponent::local` without `set_local`/`mark_transform_dirty`, or no `resolve_all`/`resolve_dirty`. |
| Lighting looks inverted | Directional vector points the wrong way. `whale_pbr` expects surface-to-light; cascades use the negated travel direction. |
| Shader load fails | `bin/shaders` is stale or missing. Rebuild the `whale_shaders` target. |
| `cube.gltf` not found | Run from the repository root or `build/windows-x64/bin`, or pass `--assets <repo>/assets` to the editor. |

## References read

API checks: `engine/renderer/include/whale/renderer/{Camera,Mesh,Material}.h`, `engine/scene/include/whale/scene/{Scene,Components,TransformSystem,RenderPacket}.h`, `engine/asset/include/whale/asset/Gltf.h`, `engine/editor/include/whale/editor/EditorScene.h`, `engine/editor/src/ViewportRenderer.cpp`, `samples/mesh/main.cpp`, `samples/pbr/main.cpp`, `samples/editor/main.cpp`, `assets/README.md`, `docs/demo-assets.md`, `docs/editor.md`, and `docs/architecture.md`.

Lifecycle checks: `resources/kohi/kohi.runtime/src/core/engine.c`, `resources/kohi/kohi.core/src/assets/kasset_types.h` and `resources/kohi/kohi.core/src/assets/kasset_utils.c`, `resources/WickedEngine/Editor/Editor.cpp`, `resources/WickedEngine/WickedEngine/wiApplication.cpp`, `resources/godot/main/main.cpp`, `resources/godot/scene/main/scene_tree.cpp`, and `resources/imgui/imgui.cpp`. No code was copied.
