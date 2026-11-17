---
title: "Motion-matching editor"
---
# Motion-matching editor

The E6 lane adds the authoring half of motion matching: a deterministic database
bake, an editor panel, a live cost/candidate overlay, an orbit preview with a
controllable character and camera, runtime tuning, presets, live reload, and a
headless CLI. The runtime selector from M32 (`MotionDatabase`, `MotionQuery`,
`MotionMatcher`) is unchanged; this layer wraps it and never moves fade or root
ownership out of `Player`.

Code lives in `engine/animation` (bake/query math) and `engine/editor`
(`MotionEditorSession` in editor core, `MotionPanel.cpp` in the graphics half).
The only public names are "motion matching" and the `--mm-*` flags; provider
plugin names never appear in the API or UI.

## Bake pipeline

`bake_motion_database_from_sources` is the authoring entry point:

1. Sort source clips by `(name, path, mirror flag, input index)`.
2. Expand each source with an optional generated mirror clip.
3. Deduplicate playback names (`walk`, `walk.mirror`, `walk#2`, ...).
4. Call the M32 sampler (`bake_motion_database`) at 30 Hz with the schema built
   from the current weights and feature toggles.
5. Copy per-clip tags and `block_transition` onto every baked asset; generated
   mirrors add `kMotionTagMirror`.
6. Emit `motion.kmm` plus `motion.kmm.manifest.json`.

The manifest is deterministic JSON: fixed key order, six decimal places, LF
newlines, JSON-escaped but unresolved paths. It records format/sample rate,
skeleton/schema/baker/database hashes, counts, per-group dimensions and weights,
and one row per asset with tags, mirror flag, duration, speed, first pose, and
pose count. Timings are returned in `bake_ms` and never enter the image or
manifest. Reordering the source list produces the same manifest and the same
`.kmm` bytes.

### Mirrors

`build_motion_mirror_map` probes conventional rig names (only 32-bit hashes are
stored) for `_l/_r`, `.l/.r`, `_left/_right`, and `left_/right_` pairs across
common base names. `mirror_motion_clip` composes global transforms, reflects
positions across the YZ plane, swaps paired bones, and converts back to locals.
Rotations map `(x, y, z, w) -> (x, -y, -z, w)`; scales are preserved. The result
is resampled at 30 Hz so the bake sees exactly the mirrored keys, and a looping
clip gets a closing key equal to its first key.

### Cost and weights

The M32 cost is still `sum((q'_i - c'_i)^2) / sum(w_i)`. Editor weight sliders
set the schema's user weights before the bake, then variance normalization bakes
them in. Feature toggles set a group's user weight to zero. A weight edit marks
the session dirty and the next bake rebuilds the KD-tree.

## Editor panel

`Motion Matching` is docked with the viewport as a center tab and hidden by
default. `--mm-debug` opens it and bakes the demo library; `--mm-db` loads an
image. The panel is split into controls and a preview canvas.

- **Clips** lists the source library with tag colour, mirror flag, and duration.
- **Bake / Rebake / Save bake** bake in memory and write `<dir>/motion.kmm` plus
  the manifest. **Load demo / Load glTF** reload the source library.
- **Cost weights and features** has the four group sliders and on/off toggles.
- **Search and tuning** selects brute force or KD-tree, top-N (1-64), search
  interval, continuing bias, jump threshold, reselect history, and max speed
  error.
- **Preview and playback** has play/pause, fixed step, reset, camera reset, a
  scrub slider, intent sliders, and trajectory-scale control. WASD steers the
  character relative to the camera, Q/E turns, LMB orbits, wheel zooms, MMB pans.
- **Presets** applies the built-in presets and saves/loads a text preset.
- **Database and live reload** loads a `.kmm`, reloads on demand, and enables
  timestamp polling.

The preview is a headless-testable projection: `MotionEditorSession` owns the
orbit camera, `project_preview` maps world points into `[0,1]²`, and the panel
draws a ground grid, the pre-IK skeleton with the controller root/yaw applied,
predicted trajectory samples, and a marker for the chosen frame.

## Debug overlay

The overlay reads one `MotionDebugView`:

- total pose cost and the last search time;
- scored candidates, poses considered by the backend, and filtered poses;
- chosen clip name, sample index, and play rate;
- top-N rows ordered by the same total cost as the runtime search, including the
  continuing bias and cost addend;
- predicted future trajectory samples (position + facing);
- the current orbit camera values.

The ranked search uses the same tie-break as the single-result search, so
`top[0]` is byte-for-byte the pose the runtime would pick for the same inputs
and backend. `search_ms` is set only when a search actually ran.

## Runtime tuning

- `set_paused`, `step`, `advance`, `scrub` separate wall-clock playback from a
  fixed 1/60 s tick. Paused `advance` is a no-op; `step` runs exactly one tick.
- `set_top_candidates` changes overlay/search fan-out without re-baking.
- Presets round-trip every tuning field, including backend, tags, and interval.
- `set_live_reload` + `poll_live_reload` compare the `.kmm` timestamp. A reload
  keeps the preset, top-N, trajectory scale, paused flag, session clock, preview
  root/yaw, selection, and the player clock/pose when the clip still exists.
  A broken/older image leaves the previous database in place and reports an
  error.
- The database path is stored on save/load, so rebake → save → live reload is
  the hot-reload loop.

## CLI

```text
whale_editor --mm-bake <dir> [--mm-library <gltf>]
    Headless: loads the demo library, bakes, writes <dir>/motion.kmm and the
    manifest, runs 180 deterministic playback steps, prints counts, bake ms,
    and average/max search ms. No window or device is created.

whale_editor --mm-debug [--width 1280 --height 720 --frames 60 --screenshot out.png]
    Opens the panel, bakes the demo in memory, runs one second of locomotion,
    and pauses with a populated overlay.

whale_editor --mm-db <path> [--mm-library <gltf>]
    Loads a saved image into the panel. Search and the overlay work even when
    the source library cannot supply the expanded mirror clips; in that case the
    animated preview stays disabled and the panel reports it.
```

`--mm-library` overrides the default `<assets>/character.gltf`.

## Tests

`tests/unit/animation/test_motion_build.cpp` covers mirror map pairing, mirror
equivalence, tag propagation, manifest determinism, ranked search, and tag
filters. `tests/unit/animation/test_motion_editor.cpp` adds:

- preset encode/parse and save/load round trip, forward-compatible keys, and
  malformed-value rejection;
- bake → tune → top-N → pause/step → scrub → camera/projection;
- save → reload → live-reload state retention;
- cost monotonicity when a group weight rises;
- KD-tree search budget over 10,000 poses.

Feature extraction, known-offset costs, brute-force/KD agreement, `.kmm`
round-trip, and the runtime matcher stay in `test_motion_matching.cpp`.

## Measured on This feature

This feature was committed unbuilt after a server disconnect, so no timings or
screenshot were captured. Fill these rows from the integrator build; the CLI and
test already print each value.

| Item | Result |
|---|---|
| Demo bake (6 source clips, 5 mirrored variants) | pending integrator build |
| Database | pending integrator build (expected 46 dims) |
| Headless playback search (KD-tree, 180 steps) | pending integrator build |
| 10k-pose KD-tree search (test, 46 dims) | pending integrator build |
| Editor screenshot | pending integrator capture, 1280x720 |

Budgets: search under 0.3 ms for 10k poses, bake of ten minutes of clips under
2 s, and no frame allocation in the query path (M32). Measure with the Debug
build used by the test suite, not as a release claim. The 10k search test nudges
a query away from a database frame, which is the continuing-pose path a live
character takes; a uniform random query in 46-D is a worst case and is not what
the budget describes.

## Deviations and limits

- The reading list's `docs/animation*.md` files do not actually list motion
  matching papers in this tree. The design follows the public technique
  literature (Simon Clavet, *Motion Matching and the Road to Next-Gen Animation*,
  GDC 2016; Daniel Holden et al., *Learned Motion Matching*, SIGGRAPH 2020) for
  the schema/cost/search model, and the runtime already documented in
  `docs/motion-matching.md`. No provider code, names, or formats were copied.
- The provider's separate trajectory plugin is not present under
  `resources/UnrealEngine/Engine/Plugins/Animation`; the trajectory contract was
  read from the database plugin's trajectory feature channel and the public
  papers.
- The preview is a wireframe skeleton, not a skinned mesh render. It owns no
  scene/world state, so the panel can run without a graphics device in tests.
- A database saved by one session can be reloaded by another only when the
  target has an equivalent clip library. The `.kmm` intentionally does not embed
  clips; the manifest records their provenance instead.
- Editor playback uses controller intent, not root motion from the clip. Root
  motion, warping, and inertialization stay out of scope.
- Live reload is timestamp based; a tool that rewrites the file within the
  filesystem's timestamp granularity may need an explicit **Reload now**.

## Sources read

Provider paths are cited here only; nothing in the implementation copies their
names, code, or formats.

| Topic | Citation |
|---|---|
| Schema channels, 30 Hz sampling, normalized preprocessing | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Public/PoseSearch/PoseSearchSchema.h:73` |
| Bake samples at `SampleRate`, builds a per-pose vector | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchAssetIndexer.cpp:177` |
| Per-dimension weight square roots and weighted vectors | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchIndex.cpp:696` |
| Squared feature distance | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchIndex.cpp:8` |
| Trajectory sample offsets and position/facing flags | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchFeatureChannel_Trajectory.cpp:24` |
| Trajectory-derived play rate | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchLibrary.cpp:438` |
| Cost addends (continuing pose, notify) | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Public/PoseSearch/PoseSearchCost.h:20` |
| Search result pose/cost contract | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Public/PoseSearch/PoseSearchResult.h:41` |
| KD-tree nearest-neighbour search | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/KDTree.cpp:414` |
| Mirror data cache and mirrored bake poses | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchMirrorDataCache.cpp:24` |
| Mirrored indexer path | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchAssetIndexer.cpp:384` |
| Editor debugger cost/timeline views | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Editor/Private/PoseSearchDebugger.cpp:61` |
| Preview scene contract | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Editor/Private/PoseSearchDatabasePreviewScene.cpp:18` |
| Query debug draw + selected match | `resources/UnrealEngine/Engine/Plugins/Animation/PoseSearch/Source/Runtime/Private/PoseSearchLibrary.cpp:961` |
| Thread-safe/parallel animation update split | `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Animation/AnimInstance.cpp:1052` |
| Thread-safe update hook | `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/Animation/AnimInstance.cpp:1176` |
| Second viewpoint: tree-local process state and blend recursion | `resources/godot/scene/animation/animation_tree.cpp:40` |
| Second viewpoint: blend/input recursion | `resources/godot/scene/animation/animation_tree.cpp:142` |
