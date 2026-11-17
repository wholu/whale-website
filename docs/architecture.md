---
title: "Architecture"
---
# Architecture

## Layering

```
core
  -> platform
    -> rhi
      -> renderer
        -> scene
          -> game
            -> ui
              -> editor
```

Dependencies point downward only. A module may include public headers of a lower module, never the reverse. `ui` depends on `platform` and `rhi` (not `renderer`); `editor` depends on `ui`, `renderer`, `asset`, and `scene`.

| Module | Responsibility | Must not know about |
|---|---|---|
| `core` | types, assertions, logging, time, allocators, containers, math | OS, GPU, scene |
| `reflection` | stable type ids, type/field metadata, registration macros, field access, visitor hooks | scene, GPU, platform, editor |
| `animation` | skeletons, poses, clips/sampling, blending, 1D blend spaces, state machines, events, two-bone/foot IK math | asset, GPU, physics, scene |
| `platform` | window, input, filesystem, paths, threads | GPU, renderer |
| `rhi` | device, command lists, buffers, textures, samplers, descriptor sets, pipelines, swapchain | scene, gameplay |
| `asset` | glTF and image decoding to CPU-side meshes, materials, pixels, skins, and clips | GPU objects, scene |
| `renderer` | frame graph, passes, materials, meshes, camera, shadow cascades, skin palette | gameplay rules |
| `renderer::FrameGraph` | read/write declarations, depth-only cascade passes, culling, topological order, layout transitions, transient textures, DOT output | GPU object creation (delegated to `rhi::Device`) |
| `renderer::Camera` | perspective view/projection, free-fly input math | window/input polling |
| `renderer::Mesh` | vertex/index buffers and submesh draw ranges | asset parsing |
| `scene` | ECS, components, systems, serialization, animation update/root-motion bridge | editor UI |
| `audio` | device boundary, mixer, clips/streaming, ECS audio bridge | GPU, platform windowing, renderer |
| `game` | gameplay systems, player, physics glue | editor internals |
| `ui` | ImGui context/backends, input sink, UNORM UI target + sRGB composite, theme | scene, editor panels |
| `editor` | panels, docking layout, viewport, reflection, selection, undo | renderer internals (uses public APIs) |

## Ownership

- `core` owns nothing global except the log sink and the process allocator.
- `reflection::Registry` owns immutable `TypeInfo` metadata for the process lifetime.
- `platform::Window` owns the native window, surface handle, and input state.
- `rhi::Device` owns GPU objects; every GPU resource is created and destroyed through it.
- `asset` owns only CPU-side decoded data; textures and buffers are created by the caller through `rhi`.
- `renderer::FrameGraph` owns transient resources for one frame.
- `renderer::Mesh` owns its vertex and index buffers; `renderer::Material` references a texture owned elsewhere and owns its 8 KiB skin palette.
- `scene::Registry` owns entities and component pools.
- `whale::anim` is stateless infrastructure; `AnimationPlayerComponent` owns per-entity pose/fade state.
- `ui::ImGuiLayer` owns the ImGui context and backends; `ui::UiRenderer` owns the UI target and composite pipeline.
- `editor` owns editor state only; it mutates the scene through commands.

## Forward rendering data (M4–M6)

- Set 0: camera UBO (view, projection, view-projection, position/exposure), lighting UBO (sun,
  point/spot lights) and view UBO (debug flags, sky/sun). One copy per frame in flight.
- Set 1: material UBO (model matrix, base color, metallic/roughness/ORM, flags, UV transform),
  four combined image samplers, and an 8 KiB skin palette at binding 5 (identity for static
  materials; see `docs/animation.md` and ADR 0002).
- Set 2: IBL (irradiance cube, prefiltered cube, BRDF LUT).
- Set 3: shadow UBO (`view_proj[4]`, split/fade/texel data, bias parameters) plus a comparison
  `sampler2DArrayShadow` and a raw depth array for debug views.
- The backbuffer owns a `D32_SFLOAT` depth attachment per swapchain image. Pipelines request
  depth test/write through `PipelineDesc`; `FrameGraph` raster passes clear depth on the first
  pass and preserve it afterwards.
- `FrameGraph` also records depth-only passes into one array layer each. The whole shadow array is
  one graph resource; consecutive cascade passes are ordered by write-after-write dependencies and
  the receiver's `add_read` inserts the `DepthAttachment -> ShaderRead` barrier.
- Textures are uploaded through a staging buffer and transitioned to `ShaderRead`. M4 uses one
  mip level and linear sampling; mip generation is an M5 task.
- `whale_mesh` flips clip-space Y with a negative viewport height and requests clockwise front
  faces so glTF's counter-clockwise winding remains correct on screen.
- Shadow cascades use a stable bounding-sphere fit with XY texel snapping. The depth pass renders
  front faces (`cull_back`) and uses the same clockwise front-face convention as the forward pass;
  two-sided materials disable culling.

## Animation data flow (M10)

- `asset::Model` carries an optional skeleton, clips, node bindings, and 80-byte vertices with
  `JOINTS_0`/`WEIGHTS_0`; vertices are baked to model space and static models keep the M4 path.
- `AnimationSystem` runs at the start of each fixed step, before `physics sync_in`. It samples
  clips, cross-fades, applies root motion as velocity/local delta, and leaves poses for extraction.
- The renderer composes `global * inverse_bind` palettes, uploads them through `Material`, and
  selects the skinned PBR/shadow vertex module. No skeleton or asset pointer crosses into
  `RenderWorld`; palettes are plain matrices in the snapshot.

## Frame model (target)

1. **Platform**: poll events, update input.
2. **Game**: fixed-step simulation (physics, gameplay).
3. **Scene**: transform propagation, dirty extraction.
4. **Render thread**: consume a scene snapshot, build the frame graph, record, submit.
5. **Present**.

M0 implements only the foundations; the frame model is documented here so later modules fit without reshuffling.

## Error handling

- Programmer errors: `WHALE_ASSERT` (debug) and fail-fast.
- Recoverable errors: `std::expected<T, Error>`.
- GPU/device loss: reported through `rhi::Device` status, handled at the application boundary.
- No exceptions across module boundaries.

## Testing

- `tests/unit` contains deterministic tests for core, math, animation, scene/ECS, physics, and audio.
- Animation tests cover hierarchy/IBM, palette identity, sampling (step/linear/cubic/loop/seam),
  blending/masks, state machines, cross-fades, root motion, IK reach/bend, glTF import, and the
  fixed-step ECS bridge.
- Renderer tests will be golden-image based and run on software Vulkan in CI.
- Every public core type has at least one test for its invariants.

## Class model: parity with a AAA engine, Whale naming

The goal is the *structure* a mature engine exposes to gameplay and tools, not a copy of anyone's headers:
every Whale type keeps its own name (`Scene`, `Entity`, `Component`, `System`, `Subsystem`, `Asset`), no
`U`/`F`/`A`/`T` prefixes, no engine-specific macro vocabulary. What follows is the taxonomy every module
is being normalised onto, and the rules that make it safe to do so module by module.

| Role | Whale type | Rules |
|---|---|---|
| Object root | `whale::Object` (`core`) | stable `TypeId` from `reflection`, virtual `type_name()`, non-copyable, own/borrow tracked |
| Owned, reflected data | `whale::Asset` (`asset`) | immutable after cook, referenced by `AssetId`, never by pointer across frames |
| Scene container | `whale::scene::Scene` | owns entities, components, systems, and the render bridge; no GPU handles |
| Entity | `whale::scene::Entity` | 64-bit generational id; handles only, never pointers |
| Component | `whale::scene::Component<T>` | trivially relocatable, reflected fields, one storage array per type |
| System | `whale::scene::System` | ordered, phase-tagged (`PrePhysics`, `Tick`, `PostTick`, `Render`), no frame-graph knowledge |
| Runtime service | `whale::Subsystem` | process-lifetime singleton reached through `Engine::subsystem<T>()`, explicit `initialize/shutdown` |
| Render data | `whale::renderer::SceneData` | flat arrays of primitives/lights/instances uploaded per frame; no gameplay types |
| Frame renderer | `whale::renderer::SceneRenderer` | owns the frame graph for one view family, builds and executes it once per frame |
| Pass | `whale::renderer::Pass` | declare/execute split, device objects owned by the pass, registered by name |

Rules that apply to every level:

1. **Direction of knowledge.** A class may not reference a type from a layer above it (see Layering). A
   `System` never includes `renderer`; it writes components, `SceneData` picks them up.
2. **Ownership is explicit.** A container owns (`std::unique_ptr`, `std::vector` by value); a reference is
   borrowed for the duration of one call, or is a handle (`Entity`, `AssetId`, `TextureHandle`). Raw owning
   pointers are a defect.
3. **Lifetime is phase-bound.** `initialize()` may fail and must report why; `shutdown()` is idempotent;
   destructors never touch a device that has already been destroyed (the sample's explicit teardown lists
   exist because of this and are the pattern for every new device-owning class).
4. **Reflection is metadata, not magic.** A type is reflected by registering fields; nothing serialises by
   guessing layout, and no runtime code depends on registration order.
5. **One class, one job, one file pair.** `X.h` / `X.cpp`, both under the owning module, with the class's
   invariants stated at the top of the header. Helper types used by exactly one class live in that class's
   anonymous namespace, not in a shared header.


## Step 1 landed: `whale::Subsystem` + `SubsystemCollection` (`core`)

The service level is now code, not prose: `engine/core/include/whale/core/Subsystem.h` with
`src/Subsystem.cpp`. Reading the reference engine's `Subsystem.h` at depth 1 gave four hooks and one
collection; Whale's version keeps the semantics and none of the naming:

- `name()`, `should_create()`, `dependencies()`, `initialize()` (returns false with a logged reason),
  `shutdown()` (idempotent). No `instance()` accessor — the collection owns the object, so a caller cannot
  reach a service that was never started.
- `SubsystemCollection::add()` refuses services that declined this run and refuses late registration, because
  a service added after start-up would contradict what the earlier ones concluded about the graph.
- `initialize_all()` starts in dependency order even when a dependency is registered *after* its dependant
  (repeated passes until nothing changes), and drops services that failed **transitively**: a dependant of
  a failed service is removed too, so a lookup cannot return a service whose `initialize()` returned false.
- `shutdown_all()` walks reverse creation order and is safe to call twice.

Five gates in `tests/unit/core/test_subsystem.cpp` pin refusal, ordering, transitive drop, reverse teardown
and late-registration refusal. Two defects were caught by them while writing the collection: the retry pass
dereferenced a dropped entry (null deref, segfault) and a dependant of a failed service stayed registered
(`find()` returned a service that never initialised).

Next in the migration: `renderer::SceneData` (flat primitive/light/instance arrays plus the frame number,
filled by a snapshot step) and then moving the sample's per-frame update code into `scene::System`s.

## Step 2 landed: `renderer::SceneData` (`renderer`)

`engine/renderer/include/whale/renderer/SceneData.h` + `src/SceneData.cpp` are the renderer's new input: flat
`ScenePrimitive` / `SceneLight` arrays plus a frame stamp, device-free. Nothing in `samples/pbr` reads from
it yet — that is step 3 — but the contract is now enforced instead of implied:

- `begin_frame(n)` is the only writer entry point and **refuses a repeated or older stamp**, keeping the
  previous snapshot. A silent reuse of a frame number would make consumers of "this frame's" cull results
  read last frame's, which is exactly the flicker class of bug.
- An element's index is its identity for the frame (indirect arguments carry it as `firstInstance`), so
  appending never renumbers; lights do not consume primitive indices.
- `bounds()` returns the project's **empty sentinel** when nothing was added, not a zero-sized box at the
  origin, so a cull can skip a pass on "nothing to draw" without confusing it with "everything at the
  origin".
- Flag counting (`count_primitive_flag`) is the cheap "is there work" question a pass asks; the flags
  themselves are exported constants (`kScenePrimitiveCastsShadow`, `…DoubleSided`, `…Skinned`,
  `…AlphaMask`) so a pass cannot invent its own booleans for the same facts.

Five gates in `tests/unit/renderer/test_scene_data.cpp`; one of them caught the empty-bounds decision above
(the first implementation returned `AABB{}` but the test asserted zeros from habit — the test now pins the
sentinel and the header states why).

Step 3a landed: `samples/pbr` now **fills** a `SceneData` snapshot once the draw list is complete
(handles = table indices, flags mapped from the item, `id` = item index) and logs the counts
(`--scene neutral`: 10 primitives, 10 casting; `--lux --rivet --rivet-ghost`: 56, 55 casting). Nothing reads
it yet, which is the point: every render pass can move over one at a time with the frame byte-identical
(`ebee4f01`, `ca198550`, `700481bf` all unchanged, 0 issues).

Step 3b landed as well: **both opaque geometry passes are now snapshot-driven**. The forward `pbr.opaque`
loop and the deferred `gbuffer` loop iterate `scene_snapshot.primitives()` and recover their draw item
through `primitive.id` (with an out-of-range guard), so the sample's vector is no longer the source of truth
for what gets drawn — it is the table the snapshot points into. The mapping is the identity today, which is
why the frame stayed byte-identical: `ebee4f01` (`--scene neutral`, with and without `--scene-cull`),
`ca198550` (courtyard), `700481bf` (`--lux --rivet --rivet-ghost`, with and without `--scene-cull`),
`50f1def2` (`--lux --strata`), 0 issues in every run.

Step 3c landed too: **`renderer::SceneRenderer` now owns the frame graph's lifetime**
(`engine/renderer/include/whale/renderer/SceneRenderer.h` + `src/SceneRenderer.cpp`). The sample holds a borrowed
`FrameGraph*`, calls `begin_frame(render_scale)`, adds passes exactly as before, and ends the build with
`commit_frame()`; `execute()` runs the adopted graph. The two rules that used to be inline in the frame loop
are now enforced in one place:

- **A graph per frame is built, not mutated.** The pass list changes with the frame (which cascades
  re-render, which tiles are stale, which features are on), so `begin_frame()` always starts a fresh graph and
  the adopted one is that frame's decisions.
- **Retiring waits.** `commit_frame()` calls `device.wait_idle()` before dropping the previous graph, because
  its textures are still referenced by the submission in flight. A future pass cannot skip that wait by
  retiring a graph itself — it has no way to reach the owned pointer.

Hashes unchanged: `ebee4f01` (neutral, with/without `--scene-cull`, with `--cache-cascades`), `ca198550`
(courtyard), `700481bf` (`--lux --rivet --rivet-ghost`, with/without `--scene-cull`), `50f1def2`
(`--lux --strata`), 0 issues; suite 2483 executed / 1 known PDB failure / 12 skipped.

Remaining in step 3 is purely per-pass: each pass group takes its inputs from `SceneData` instead of the
sample's parallel vectors. Done so far: forward opaque, deferred GBuffer, the paged shadow pass (`umbra.render`)
and the local/paged-receiver pass (`lux.shadow_render`) — the last two now filter on
`kScenePrimitiveCastsShadow` from the snapshot instead of `DrawItem::cast_shadow`, with the draw item recovered
through `primitive.id`. The **sun cascade caster loop** migrated too: it keeps its own `cull_frustum` test but
takes existence, bounds and the cast flag from the snapshot (`cascade.cull_frustum.intersects(primitive.bounds)`
instead of the item's copy). Still on the sample's vector: the flat per-item shadow draws and the
lighting/present inputs.

Verified after this group: `ebee4f01` (neutral), `700481bf` (`--lux --rivet --rivet-ghost`), `6e5b30c9`
(`--lux --umbra`), `2ef47c08` (`--lux --lux-shadows`, new row), 0 issues.

Step 4 started: **`whale::asset::Asset`** (`engine/asset/include/whale/asset/Asset.h` + `src/Asset.cpp`) is the
root of cooked content. It carries exactly three facts — identity (`AssetId`, a value that survives a reload),
kind (`type_name()`, diagnostics only, nothing dispatches on it) and state
(`Unloaded → Loading → Loaded | Failed`, plus the failure reason and byte size). Payload ownership stays with
the subclasses, and **an asset never refers to a device object**: uploading is the renderer's step, so an
asset can be cooked and tested without a GPU.

Two behaviours the 5 gates pin down:
- **A new attempt is the only thing that clears a failure** (`mark_loading()` resets reason and size), so a
  stale reason can never be printed next to a fresh load.
- **Unloading keeps the last error** (`mark_unloaded()` drops the size, not the reason) — "why did this go
  away" is the question a consumer asks.

`--filter asset_`: 41 executed, 0 failures.

Step 4b landed: **`MeshAsset` and `MaterialAsset`** (`whale/asset/MeshAsset.h` + `src/MeshAsset.cpp`) are
descriptions, not GPU objects.

- `MeshAsset` carries counts, submesh ranges (`first_index`/`index_count`/`material_index`), local bounds and a
  skinned flag. `validate()` rejects empty geometry, a submesh whose far edge runs past the index buffer
  (compared as 64-bit, so `first + count` cannot overflow), a non-triangle index count and empty bounds — each
  with its own reason string, because a cook failure that just says "invalid" costs a debugging session.
  `measured_bytes()` is what `mark_loaded()` should record after upload.
- `MaterialAsset` is flat (base colour, emissive, `params` = roughness/metallic/normal strength/AO, UV
  scale-offset, four texture slots, surface flag bits) so a shader permutation can read it with no virtual
  call and a cook can diff two materials field by field.

7 gates in `tests/unit/asset/test_mesh_asset.cpp`; `--filter mesh_asset` 5/0, `--filter material_asset` 1/0,
full suite **2494 executed, 1 known failure, 12 skipped**. Frame unchanged (`ebee4f01`, `700481bf`, 0 issues).

Step 4c landed: **`asset::AssetTable<T>`** (`whale/asset/AssetTable.h`) is the one place the registry's
*bytes* become a renderer's *objects*. It hands out a pointer for an `AssetId`, keeps a **revision** per entry,
and owns nothing — the collection that made the assets keeps owning them.

The revision is the whole point: a hot reload rebuilds the payload under the same identity, so an upload keyed
on the pointer would keep a stale GPU copy whenever the allocator returned the same address. Keyed on
`(id, revision)` it cannot. A null `set()` removes the entry, so `find()` returning null and "the pointer is
gone" are the same answer; `usable_ids()` is sorted by id so a cook or a log is reproducible, and
`measured_bytes()` sums only usable entries (`Asset::byte_size()`).

4 gates in `tests/unit/asset/test_asset_table.cpp`; `--filter asset_table` 4/0, full suite **2498 executed, 1
known failure, 12 skipped**. Frame unchanged (`ebee4f01`, `700481bf`, 0 issues).

Step 4d landed: **a `ScenePrimitive` now names its content**. `mesh_asset` / `material_asset` are two
`asset::AssetId` keys on the snapshot's primitive (zero = unnamed, i.e. a procedural mesh with no cooked
source), so a debug view or a later diagnostic can ask the asset layer "what is this?" without the draw list
naming a renderer type. The renderer still never resolves them — the primitive carries identity, not payload.

The sample fills them from the draw index (`{0x0001, index+1}` / `{0x0002, index+1}`): stable across frames and
across a reload, which is what `AssetTable`'s revision is keyed on, and a cooked scene would use the package id
instead. Frame unchanged: `ebee4f01` (neutral), `ca198550` (courtyard), `700481bf` (lux+rivet), 0 issues. New
gate `scene_data_primitive_carries_content_identity` (unnamed stays zero, named keeps both halves);
`--filter scene_data` 6/0, full suite **2499 executed, 1 known failure, 12 skipped**.

Step 4e landed: **`renderer::AssetUploadTracker`** (`whale/renderer/AssetUploadTracker.h` + `src/AssetUploadTracker.cpp`)
separates *what to upload* from *uploading it*. `AssetUploader` executes an upload; the tracker decides and is
therefore testable without a device: given this frame's identities and the revisions the asset layer reports it
answers `Missing` / `Resident` / `Stale` / `Unusable`, and `end_frame()` returns the ids nothing referenced,
sorted by id so a log compares between runs.

Residency is keyed on **`(id, revision)`**, never on a pointer — a reload that rebuilds in place keeps the same
address, so a pointer key would silently keep the stale GPU copy. A `Missing`/`Stale` intent stays pending until
`note_uploaded()` confirms it, so a *failed* upload is retried instead of being remembered as resident, and a
replacement credits the old size before charging the new one so `resident_bytes()` is exact.

5 gates in `tests/unit/renderer/test_asset_upload_tracker.cpp`; `--filter asset_upload` 5/0, full suite **2504
executed, 1 known failure, 12 skipped**. Frame unchanged (`ebee4f01`, `700481bf`, 0 issues).

Note on the shared name: `AssetUploader` already existed for the cooked-geometry path, so the policy lives in
its own header instead of growing that class — the uploader calls the tracker, not the other way round.

The chain is now wired end to end in the sample (no GPU work yet): each snapshot primitive's identities are
registered in `AssetTable<MeshAsset>` / `AssetTable<MaterialAsset>` (storage owned by explicit `unique_ptr`
vectors, so "who frees this" is answerable at the call site), then handed to `AssetUploadTracker` exactly as a
per-frame uploader would. `--scene neutral` logs *asset chain: 10 mesh(es), 10 material(s), 10 upload(s)
pending (missing)*; the Lux scene 56. Every decision is `missing` because nothing uploads yet — which is the
point of landing the chain before any GPU code depends on it. Frame unchanged (`ebee4f01`, `700481bf`,
0 issues).

Step 4f: the tracker gained a **per-frame pin** (`retain()`). An asset referenced on a slower cadence than the
frame — a shadow-only caster, an atlas page kept warm — must survive frames that do not mention it, or a
one-frame gap evicts and re-uploads it every other frame. Only a resident can be pinned, so a pin cannot hide a
missing upload from the policy; a caller that stops pinning gives the id straight back to the normal rule.
7 gates now (`--filter asset_upload` 7/0).

Step 4g: `UploadFrameStats` — four counters (missing/resident/stale/unusable, plus the eviction count
`end_frame()` fills) reset by `begin_frame()`. Always available, so a build logs it without a flag and a gate
asserts on it without reaching into the maps. The sample's line is now

    asset chain: 56 mesh(es), 56 material(s); decisions missing=56 resident=0 stale=0 unusable=0 pending=56

(`--lux --rivet --rivet-ghost`; `--scene neutral` reports 10).

Step 4h: the cycle now runs **once per frame in the real frame order**, not only when the graph is rebuilt.
`begin_frame → decide(per snapshot primitive) → retain(casters) → end_frame` exercises eviction, pinning and
staleness at the cadence they will actually happen (a cascade that renders every other frame must not evict its
geometry in between). It logs on the first frame and whenever something would have happened, never once per
frame; nothing uploads yet, so `missing` stays at the full count. First-frame line, `--scene neutral`:

    asset residency frame 0: decided=10 missing=10 resident=0 stale=0 unusable=0 evicted=0 resident_bytes=0

Frame unchanged (`ebee4f01`, `700481bf`, `ca198550`, `6e5b30c9`), 0 issues. `--filter asset_upload` 8/0.

Step 5 — **`renderer::AssetStreamer`** (`whale/renderer/AssetStreamer.h`) turns the policy into the actual loop and
keeps the device out of it by taking two callbacks instead of owning an uploader: `upload(id, revision) -> bool`
and `retire(id, drop_frame)`. The renderer supplies the real ones, a gate supplies fakes, and eviction order,
retry-after-failure and stale replacement become testable without a GPU.

Three rules the driver enforces so no caller has to remember them:

- **A failed upload is not residency.** The tracker is only told about an upload that returned `true`, so the
  next frame asks again instead of drawing an empty slot (gate: first attempt fails, second succeeds, the id is
  `Missing` again in between).
- **Retirement carries a drop frame.** An evicted asset's GPU objects may still be referenced by submissions in
  flight, so the callback receives `frame + retire_delay` (the uploader's own convention, computed here).
- **A pin survives a silent frame.** `retain()` reaches the tracker, which is what keeps a caster whose cascade
  renders every other frame from being evicted and re-uploaded in between.

Wired into the sample's per-frame cycle: the manual tracker loop is gone, `AssetStreamer` owns it, and the
upload callback currently **reports failure on purpose** — procedural meshes have no cooked payload, so
residency stays empty and the log says so instead of pretending:

    asset stream frame 0: requested=10 uploaded=0 failed=10 evicted=0 retired=0 resident_bytes=0

A cooked scene replaces that one lambda with `cooked_uploader.upload_mesh(...)`; nothing else changes. 5 gates in
`tests/unit/renderer/test_asset_upload_tracker.cpp` (`--filter asset_streamer` 5/0), full suite **2512 executed,
1 known failure, 12 skipped**. Frame unchanged (`ebee4f01`, `700481bf`, `ca198550`, 0 issues).

There is no `--asset-cache` flag because there is nothing to gate yet: the driver's GPU effect is nil until a
cooked payload exists, so a flag would only choose between two identical frames.

**Step 6a — the cooked seam.** `cooked_mesh_candidate(id, revision, mesh)` (in `AssetStreamer.h`/`.cpp`) builds
the policy's view of a cooked payload: usable only when the mesh validates, bytes counted as
`vertices*mv + indices*4 + submeshes*record`. Keeping it beside the driver means the cooked path cannot forget
to charge a payload — the bug that makes a budget line quietly meaningless. Two gates: the byte count is exact
and an invalid payload charges zero; a revision bump is a second upload and the resident budget holds **one**
copy, not two.

**Step 6b — the editor's view.** `editor::SceneInspector` (`whale/editor/SceneInspector.h` + `src/SceneInspector.cpp`)
turns a snapshot plus the mesh table plus the upload policy's verdict into a list of rows
(`primitive_id`, `kind`, `state`, `flags`, `payload_bytes`, `casts_shadow`), with the states
`Missing / Resident / Stale / Unusable / Unnamed`. A panel only draws them; nothing re-derives "is this missing"
on the repaint, because that answer is exactly what the policy already computed.

- `Unnamed` is a procedural primitive (no identity) — **not** missing: it has nothing to fetch.
- `Stale` means resident at a revision the table has moved past, i.e. the drawn copy is older than the
  described one; `Unusable` means the table cannot answer at all.
- `tracker == nullptr` falls back to "usable means resident", which is what a debug build without the policy
  should report, so the panel works before streaming exists.
- `requested_bytes()` counts named rows only, so it sits next to `resident_bytes()` as what the frame is asking
  for versus what it holds.

`whale_editor_core` gained `whale_renderer` as a link dependency; the direction is editor → renderer and never the
reverse.

**Step 6c — the panel model, and the sample drawing it.** `editor::build_inspector_panel()` produces one
panel's worth of text without a UI toolkit: `title`, `subtitle` (the budget line, e.g. *56 row(s): 0 resident,
56 missing, 0 stale, 0 unusable, 0 procedural; requested 0 B, resident 0 B*) and one line per row. Formatting
lives here so the docking layer stays dumb and the **wording is testable** — the part that goes wrong silently.
A truncated panel reports `hidden_rows` instead of looking complete, and with no policy attached the resident
figure prints `?` rather than a confident zero.

The sample builds the same model every frame and logs it once, so the editor panel and the pbr log cannot
disagree:

    Scene inspector: 56 row(s): 0 resident, 56 missing, 0 stale, 0 unusable, 0 procedural; requested 0 B, resident 0 B

`whale_pbr` gained `whale_editor_core` as a link dependency for exactly that reason. 3 gates
(`--filter scene_inspector` 3/0). Frame unchanged (`ebee4f01`, `700481bf`, 0 issues).

## Step 2b landed: `scene::System` phases — the frame becomes a list of steps

`engine/scene/include/whale/scene/Systems.h` + `src/Systems.cpp` give the frame a spine:
`System` (name + phase + `should_run()` + `run() -> bool`) and `SystemCollection` (owns them, orders them, reports
what happened). Nothing in it knows about rendering, assets or the editor, which is why it is the right layer to
hang the rest on.

Three rules, each because the alternative silently reorders work:

- **Phase order is fixed** — `PrePhysics → Tick → PostTick → Render`. A system cannot run later than its phase,
  so render work can never be scheduled before tick work (gate: registering `render` first still runs it last).
- **Within a phase, insertion order decides, and the collection never re-sorts** — a system that must run before
  another says so by being registered earlier, at the registration site where it is visible.
- **A failing system does not stop the frame** — the false return is recorded *by name* next to the report and
  the phase continues, because stopping mid-phase leaves more invariants broken than a skipped step
  (gate: `bad` fails, `after` still runs, `failures[0] == "bad"`).

`should_run()` is the opt-in hook a feature flag uses, so a disabled system costs a branch instead of a
registration change — registration order is meaningful, so it must not depend on flags. Duplicate and empty
names are refused, because a duplicate makes the failure report ambiguous and the report is how a failure is
attributed.

5 gates in `tests/unit/scene/test_systems.cpp` (`--filter systems_` 5/0). Full suite **2522 executed, 1 known
failure (PDB), 12 skipped**. Frame unchanged (`ebee4f01`, 0 issues).

This is the spine the sample's ~9 500-line `main.cpp` hangs off next: each block of the frame becomes one system
with a declared phase, and the report replaces the ad-hoc success flags the builder currently threads through
captures.
## Migration order

Doing this bottom-up keeps every step green, because a layer can only adopt the model once the layer below
already provides it:

1. `core` + `reflection`: `Object`, `TypeId`, handles, `Subsystem` base. *(done)*
2. `scene`: `Scene`/`Entity`/`Component`/`System` with phase tags; move the demo's per-frame update code into
   systems so `samples/pbr` stops owning gameplay. *(partially done: ECS, components, systems exist)*
3. `renderer`: `SceneData` snapshot + `SceneRenderer` frame-graph builder, so a sample only describes the
   scene. *(the lane E work already moved cull/draw/item tables this way)*
4. `asset`: `Asset`/`AssetId` for meshes, materials, textures, clips, with the cook step the only writer.
5. `editor`/`ui`: panels bind to systems and assets through their public APIs only.

Each step is verified by the same rule: the sample still renders byte-identical frames with the feature
flags off, and the module's unit gates pass unchanged.

## What the reference engine's depth-1 declarations actually say

Read at depth 1 before the refactor (`CoreUObject/Public/UObject/*`, `Engine/Classes/GameFramework/Actor.h`,
`Engine/Public/Subsystems/Subsystem.h`, `Renderer/Private/ScenePrivate.h`, `SceneRendering.h`). Only the
structure was taken; no names, comments or macros are reused.

1. **The root object is thin.** `UObjectBase` carries an identity (`UClass`), a residence flag and a global
   registry; every behavioural feature lives one level down. Whale's `Object` + `reflection::TypeId` has the
   same shape and needs nothing added — resist putting scene or asset state in it.
2. **A subsystem is a service with four hooks, not a singleton bag.** `ShouldCreateSubsystem(Outer)`,
   `Initialize(Collection)`, `Deinitialize()`, and a collection that owns creation order. The lesson for
   Whale: `Subsystem` gets `should_create()` (so a headless or cooked run can refuse one), `initialize()`
   returning a bool with a reason, `shutdown()`, and no static `instance()` accessor — the collection owns it.
3. **A scene is registered arrays plus a frame stamp.** `FScene` is mostly `TArray<TRefCountPtr<...>>` of
   proxies, one `uint32 LastUsedSceneFrameNumber`, per-frame uniform blocks and view bookkeeping. Nothing in it
   is gameplay state. That is exactly the `renderer::SceneData` contract: flat primitive/light/instance arrays,
   the frame number, and per-view data — filled by a snapshot step, never by gameplay code.
4. **The renderer is per view family, not per object.** `FSceneRenderer` consumes a view family and render
   inputs and produces passes; it holds no scene ownership. Whale's `SceneRenderer` therefore takes
   `SceneData` by const reference and owns only the frame graph it builds each frame.
5. **Actors are containers of components with registration events.** `AActor` registers components and the
   component list drives per-frame work; the actor itself does not draw. Whale already models this with
   `scene::Entity` + `Component<T>`; the missing piece is that the sample still builds its draw list from
   sample-owned vectors instead of from registered components, which is what step 2 of the migration fixes.

Consequence for the order: `Subsystem` and `SceneData` come before any pass refactor, because both are cheap
and both remove state that is currently owned by `samples/pbr/main.cpp`.

## Milestone 0 of the long-horizon job: the frame's pass order becomes declared, not remembered

`engine/renderer/include/whale/renderer/RenderPhases.h` + `src/RenderPhases.cpp`. Today the order of the frame's
passes is a property of a 9 500-line builder function: it is correct because nobody has moved a line yet.
`RenderPhasePlan` makes it a property of the renderer instead — every pass group **names a phase**, phases have a
fixed sequence, and a group appended out of order is refused **where it is appended** rather than showing up as a
black target three frames later.

The phases are named after what they **consume**, not after the technique that produces it, because techniques
change (a new shadow method, a different upscaler) and the dependency does not:

| Phase | Holds | Why it is that phase |
|---|---|---|
| `DepthPrep` | sun cascades, local shadow pages, HZB input | anything that occludes needs depth before colour exists |
| `Geometry` | opaque and masked colour, forward or deferred, batched or per item | the colour targets everything after reads |
| `Visibility` | cull results, occlusion resolve | must be known before effects sample depth |
| `Lighting` | cluster, lux, glint bounces, shadow resolve | applies light to the geometry written above |
| `Effects` | SSR, SSAO, volumetrics, cloud composite, TAA, Rivet, motion blur, DOF, bloom, exposure, grading, particles, current-frame HZB build | reads colour and depth, writes nothing geometry needs |
| `Composite` | tonemap, HUD, present | the only phase allowed to touch the swapchain |

Rules, each with a gate:

- **Phases never go backwards.** `add("gbuffer", Geometry)` then `add("shadow.cascades", DepthPrep)` is refused —
  the geometry pass would read a target nothing has written.
- **A phase holds several groups.** Two shadow groups in `DepthPrep` and two geometry groups are legal and normal;
  `count(phase)` reports them.
- **`order` is the accepted sequence**, so a log or an editor panel presents the real order instead of re-deriving
  it, and `clear()` resets the high-water mark instead of remembering it.
- **Empty names are refused** — an unnamed group cannot be attributed in a report.

4 gates (`tests/unit/renderer/test_render_phases.cpp`). Full suite **2526 executed, 1 known failure (PDB),
12 skipped**. Frame unchanged (`ebee4f01`, 0 issues) — this is scaffolding with no pass moved yet, which is the
point of milestone 0.

### What the milestones after this are

1. **Milestone 1** — the sample declares its groups through `RenderPhasePlan` and *asserts* the plan at build
   time; the builder keeps appending in the same order, so the frame stays byte-identical while the order becomes
   checkable.
2. **Milestone 2** — each group becomes a `scene::System` (see "Step 2b landed"), so the frame is a
   `SystemCollection` run instead of one function: the report replaces the success flags currently threaded
   through captures.
3. **Milestone 3** — `SceneRenderer` owns the plan plus the graph, and `build_graph()` shrinks to the phases the
   feature flags enable.
4. **Milestone 4** — the sample keeps only scene description and flag parsing; everything else lives in systems
   with declared phases, and the hash matrix in `docs/verification.md` is the acceptance gate for every step.

### M1 completed: the plan is derived from the passes the frame actually declared

The first attempt declared groups by hand at the registration sites, and the log proved it wrong: only 2 groups
were declared in a Lux frame and 4 in Neutral, because the declared sites sat in branches that did not run. A
hand-written list can drift from the frame it describes, so it was deleted.

`FrameGraph::pass_names()` exposes the declaration-order names of the frame just built, and
`render_phase_for_pass(name)` + `render_phase_plan_for(names)` classify them. The sample builds the plan **from
the frame** and compares sizes: `add()` refuses a group that goes backwards, so a frame whose real order breaks
the phases comes back short, and the log names the pass where the acceptance stopped:

    pass plan broke phase order at 'X': 3 of 15 pass(es) accepted ... Declared order: ...

That mechanism found three real classifications in the shipping frame that a guessed map had wrong:

- **`cluster.cull` runs after geometry**, not with the geometry culls: it prepares the light lists, so it is
  `Lighting`. Engine culls (`strata.cull`, `scene.cull`, `*.cull`) stay `Visibility`.
- **`clouds.trace`/`clouds.composite`/`fog.*`/`bloom.*`/`toon.*`/`ember.*` are `Effects`**, while
  `clouds.shadow*` and `clouds.sky_ao*` are `DepthPrep` — the cloud *composite* reads colour, the cloud *shadow*
  writes depth.
- **`strata.sw.*` is `Geometry`** even though it shares Strata's prefix with the cull and page passes.
- **`strata.hzb.build` and `strata.repair.cull` are `Effects`**, not Visibility: both read the depth this frame's
  opaque/GBuffer pass just wrote. A log sweep over the feature flags caught the misclassification — it had been
  logging `pass plan broke phase order` with `--ssr-hiz`. The same sweep added `taa.*`, `rivet.*`,
  `particles.*`, `motion_blur*`, `dof.*`, `screen.*` and `post.grade` to `Effects`; all of them run post-geometry.

Bare `umbra` (the atlas reset) is `DepthPrep` with its pages; `post.tonemap`/`debug.*` are `Composite`. An unknown
name lands in `Geometry`: conservative, because geometry never gets to run early.

Acceptance: every one of `--scene neutral`, `--scene neutral --deferred`, `--lux --rivet --rivet-ghost`,
`--lux --strata`, `--lux --umbra`, `--courtyard --scene neutral` reports **0 passes refused**, and every hash is
unchanged (`ebee4f01`, `76ddd2b7`, `700481bf`, `50f1def2`, `6e5b30c9`, `ca198550`), 0 issues. 6 gates
(`--filter render_phase` 6/0), full suite **2528 executed, 1 known failure (PDB), 12 skipped**.

Next: **M2** — each accepted group becomes a `scene::System` with the phase the plan just proved, and
`SystemRunReport` replaces the success flags currently threaded through the builder's captures.

### M2 started: the frame's CPU steps run as systems

`samples/pbr/FunctionSystem.h` is a `scene::System` whose body is a callable, so a step can move out of the
frame function without a rewrite: the name, the phase and the opt-in stay explicit, the body stays where the code
already lives. A step that grows state graduates to its own subclass and the adapter stops being used for it. The
namespace is `pbr_framesystem`, not `pbr_sample` — the sample already uses `pbr_sample` for its helpers, and two
meanings for one name made every qualified call ambiguous on the first build.

Two steps moved first, both per-frame and both previously inline in the frame loop:

| System | Phase | Body |
|---|---|---|
| `assets.stream` | `Render` | begin_frame → decide/retain per snapshot primitive → end_frame with retire callbacks |
| `editor.inspector` | `Render` | refresh the panel model from the snapshot, the mesh table and the policy |

What actually changed: the frame runs them through `SystemCollection::run_frame()` and **a failure is reported by
name** (`frame step 'X' reported failure`) instead of being an ignored `(void)` return, and a step that must not
run in a configuration says so through `should_run()` rather than an `if` buried in the frame. The drop frame for
retirement now comes from `AssetUploadTracker::frame_number()` — the tracker already counts frames, so the system
no longer has to capture the loop's counter.

Acceptance: `ebee4f01` (neutral), `700481bf` (lux+rivet), `ca198550` (courtyard), `6e5b30c9` (`--lux --umbra`)
all unchanged, 0 issues, 0 failure reports. Full suite unchanged (no new gates needed: the collection's semantics
are already gated in `tests/unit/scene/test_systems.cpp`; the sample is the wiring).

Next in M2: the pass groups themselves. Each accepted group from the phase plan becomes a system that *records*
its passes against the graph the renderer hands out, which is what finally moves `build_graph()` out of the
sample.
