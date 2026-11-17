---
title: "Module Layout and Size Policy"
---
# Module Layout and Size Policy

Status: policy. Owner: engine. Scope: every `.cpp`/`.h` under `engine/`, `samples/`,
`tools/`, `tests/`.

## Why

A 9,428-line `samples/pbr/main.cpp` is not a style problem, it is a throughput
problem: a reader cannot hold the file, a rename has to scan 9k lines, and a
feature lane has to touch the same file as every other feature lane. This
document is the rule that stops that from happening again.

## Budget

| Unit | Budget | Action |
|---|---|---|
| Translation unit (`.cpp`) | <= 1000 lines | extract a module (see below) |
| Header | <= 400 lines, <= 40 declared members | split the declaration into a focused header; keep ONE installed public header per public type |
| Function | <= 100 lines / <= 25 branches | extract a helper with a name that says what it returns |
| `add_executable` / `add_library` source list | any size | each source is its own concern |

A file above the budget is not automatically wrong, but it must either be split
in the lane that grows it, or get a line in `docs/known-gaps.md` saying why it
cannot be split.

## How to split (the safe pattern)

1. **One concern per file.** Name files after the concern (`PbrOptions`,
   `VulkanDevice_Swapchain`, `SsrTraceTest`), never after the split step
   (`Part1.cpp`).
2. **Class implementations split freely.** One class may be implemented across
   several `.cpp` files — that is normal and has no ODR cost. The public header
   usually stays whole; splitting a header is a separate, riskier change.
3. **Shared private helpers move to one internal header** placed next to the
   sources (for example `engine/<lib>/src/VulkanInternals.h`) and never
   installed. A helper lives in exactly one translation unit.
4. **Guidance only, nothing inline.** Public header ships API + contract
   comments; implementation detail comments live in the `.cpp`.
5. **Never reorder or retune while moving.** No changed constant, log string,
   pass name, push-constant value or default "while you are in there". That is
   what breaks capture hashes.
6. **New files are registered in the CMake target that owns them**; no new
   executable or library target is created just to host a split.

## Verification for a pure refactor

A refactor must prove it changed nothing, in this order:

1. Record the baseline before the first commit: full `whale_tests` count, the
   filters that exercise the touched code, and — for anything that feeds a
   capture — the PNG byte size and SHA-256 of each relevant flag combination
   (read the tests for the exact flags; never guess).
2. Move code. Rebuild. Re-run every filter. Every count must match exactly.
3. Re-run the captures. Every hash must match byte for byte.
4. A mismatch is a regression to fix, never a hash to edit in `docs/`.

## Current oversized files

Measured with `(Get-Content <file>).Count` (physical lines, blank lines
included) on the reference machine (Debug, `windows-x64`, clang 23.1.4),
excluding `build/`, `_deps/` and `resources/`. The first two are split lanes;
the rest are the backlog. Current scope of the problem, measured on the same
tree: **26 translation units are at or above the 1500-line backlog threshold**
listed below, **63 exceed the 1000-line budget**, and **16 headers exceed the
400-line budget** (table at the end of this section).

| Lines | Path | Split target |
|---|---|---|
| 8502 | `samples/pbr/main.cpp` | `split-pbr-monolith` lane (fourteen extractions landed: decal atlas, Ember, decal pass, post stack, screen-space, sky/fog, shadow-debug pipeline, camera placement, runtime state, Glint volume decode, descriptor layouts, samplers, the shadow depth array, the shared scene types and helpers, and the benchmark metadata). What is left is one ~8,400-line `main()` whose sections read 50-200 of its own locals, so the next lane needs a context struct rather than another move |
| 1751 | `engine/material/src/MaterialCompiler.cpp` | backlog |
| 1738 | `samples/visage/VisageScene.cpp` | backlog |
| 1710 | `engine/mosaic/src/Mosaic.cpp` | backlog |
| 1672 | `tools/cooker/src/Cooker.cpp` | backlog |
| 1661 | `engine/navigation/src/NavMesh.cpp` | backlog |
| 1545 | `engine/audio/graph/src/GraphBuiltins.cpp` | backlog |
| 1541 | `engine/net/src/NetSoak.cpp` | backlog |
| 1505 | `engine/editor/src/MaterialGraph.cpp` | backlog |
| 1486 | `engine/editor/src/SequenceIO.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1485 | `engine/physics/src/PhysicsWorld.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1476 | `tests/unit/renderer/test_glint_surfaces.cpp` | backlog |
| 1463 | `engine/physics/src/DestructionSystem.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1460 | `engine/core/src/PagedHeightfield.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1434 | `engine/game/src/GameApp.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1386 | `engine/editor/src/Landscape.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1323 | `engine/asset/src/Gltf.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1317 | `engine/net/src/replication/NetReplication.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1289 | `engine/audio/src/AudioMixer.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1264 | `tests/unit/renderer/test_strata_hzb.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1260 | `tests/unit/game/test_game.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1259 | `tests/unit/renderer/test_screen_space_gpu.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1243 | `engine/editor/src/MotionEditor.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1241 | `engine/renderer/rivet/Rivet.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1238 | `samples/pbr/PbrOptions.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1235 | `engine/animation/src/MotionDatabase.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1231 | `tests/unit/renderer/test_screen_space.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1229 | `tests/unit/renderer/test_screen_space_courtyard_shared.h` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1222 | `engine/mosaic/src/WorldAsset.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1191 | `engine/renderer/ember/Ember.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1183 | `samples/sprout/main.cpp` | `split-pbr-monolith` lane (fourteen extractions landed: decal atlas, Ember, decal pass, post stack, screen-space, sky/fog, shadow-debug pipeline, camera placement, runtime state, Glint volume decode, descriptor layouts, samplers, the shadow depth array, the shared scene types and helpers, and the benchmark metadata). What is left is one ~8,400-line `main()` whose sections read 50-200 of its own locals, so the next lane needs a context struct rather than another move |
| 1178 | `engine/sprout/src/Nodes.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1176 | `engine/asset/src/Pak.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1167 | `engine/renderer/strata/StrataSwRaster.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1142 | `engine/game/src/MosaicDraw.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1139 | `engine/renderer/src/RayTracing.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1136 | `tests/unit/audio/test_audio_spatial.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1133 | `engine/renderer/src/GlintSurfaces.cpp` | `split-rhi-device` lane: the CPU helper namespaces, the residency tracker and the GPU cache pass moved verbatim (1,055 lines proven byte-identical) into `GlintSurfacesSupport.h` plus `GlintSurface{Residency,Cache}.cpp`; the residency/feedback plan and the runtime CPU reference stay as the next extraction |
| 1127 | `engine/facet/src/Document.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1122 | `engine/scene/src/SceneSerialization.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1094 | `engine/ember/src/GpuParticle.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1089 | `engine/renderer/src/GpuCloth.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1071 | `engine/game/src/GameWorld.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1067 | `engine/cloth/src/Cloth.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1062 | `tests/unit/physics/test_destruction.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1051 | `tests/unit/renderer/test_deferred.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1041 | `engine/editor/src/MaterialInstance.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1023 | `engine/renderer/strata/StrataSwPass.cpp` | backlog (row was missing from the table; found by build/find_unlisted.py) |
| 1001 | `samples/facet/main.cpp` | `split-pbr-monolith` lane (fourteen extractions landed: decal atlas, Ember, decal pass, post stack, screen-space, sky/fog, shadow-debug pipeline, camera placement, runtime state, Glint volume decode, descriptor layouts, samplers, the shadow depth array, the shared scene types and helpers, and the benchmark metadata). What is left is one ~8,400-line `main()` whose sections read 50-200 of its own locals, so the next lane needs a context struct rather than another move |
| 781 | `engine/rhi/src/VulkanDevice.cpp` | done: the resource member definitions and the texture-creation path moved into their own concern units; what is left is the frame path, the submission/compute path, the readback path and the accessors |
| 379 | `engine/partition/src/Partition.cpp` | new module (capability lane): the grid math, the cell table and the probe table; siblings `StreamingSources.cpp` (167) and `EntityRegistry.cpp` (128) |
| 333 | `tests/unit/renderer/test_landscape.cpp` | done: 46 cases moved verbatim into four concern units (the core stays, plus foliage, terrain paging and terrain async) and the two helper blocks into `test_landscape_shared.h` |
| 237 | `tests/unit/renderer/test_rivet.cpp` | done: 35 cases moved verbatim into five concern units (the core + resolve, cop, quality, gpu) and the helper block into `test_rivet_shared.h` |
| 190 | `engine/game/src/GameRenderer.cpp` | `split-rhi-device` lane: the Impl struct and its helpers moved verbatim (1,937 lines proven byte-identical) into `GameRendererImpl.h` plus `GameRenderer{Resources,Mosaic,Cooked,Graph,Draw}.cpp`, none over 519 lines |
| 157 | `engine/editor/src/Prefab.cpp` | now a stub: the two helper namespaces and the members moved verbatim (2,046 lines proven byte-identical) into `PrefabSupport.h` plus `Prefab{Asset,Scene,Overrides,Serialization}.cpp`, none over 760 lines |
| 121 | `engine/editor/src/EditorApp.cpp` | now a stub: the 803-line `EditorApp::Impl` struct, its small members and the run/UI/dialog code moved verbatim (2,283 lines proven byte-identical) into `EditorAppImpl.h` plus `EditorApp{Ui,Run,Dialogs}.cpp`, none over 986 lines |
| 96 | `tests/unit/renderer/test_glint.cpp` | done: 34 cases moved verbatim into five concern units (volume, field, gpu, hzb, world), the shared helpers into `test_glint_shared.h`, and the debug-view-id case stays |
| 50 | `tests/unit/renderer/test_screen_space_courtyard.cpp` | successor of the screen-space split: still over budget |
| 47 | `engine/editor/src/AnimGraphPanel.cpp` | now a stub: the 24 member bodies and the helper namespace moved verbatim (1,392 lines proven byte-identical) into `AnimGraphPanelImpl.h` (the class) plus `AnimGraphPanelSupport.h` and `AnimGraphPanel{Core,Document,Canvas,Details}.cpp`, none over 740 lines |
| 43 | `tests/unit/renderer/test_strata_sw_gpu.cpp` | successor of the strata-sw split: still over budget |
| 39 | `tests/unit/renderer/test_strata_pages_gpu.cpp` | now a stub: its 947-line helper namespace and 14 cases moved verbatim (1,886 lines proven byte-identical) into `test_strata_pages_gpu_shared.h` plus `test_strata_pages_gpu{_table,_deferred,_parity}.cpp` and `test_strata_pages_geometry.cpp`, none over 986 lines |
| 38 | `engine/automation/src/AutomationSession.cpp` | now a stub: the helper namespace and the 39 member definitions moved verbatim (3,040 lines proven byte-identical) into five concern units plus `AutomationSessionSupport.h`, none over 840 lines |
| 38 | `engine/editor/src/AnimGraphDocument.cpp` | now a stub: the helper namespace, the name tables and the document/validation/JSON/compile/preview members moved verbatim (1,950 lines proven byte-identical) into `AnimGraphDocumentSupport.h` plus `AnimGraphDocument{Structure,Validate,Json}.cpp`, `AnimGraphCompile.cpp` and `AnimGraphPreview.cpp`, none over 803 lines |
| 32 | `engine/renderer/src/ScreenSpace.cpp` | now a stub: the passes, their record_* members and every free trace/resolve/cone function moved verbatim (843 lines proven byte-identical) into `ScreenSpaceSupport.h` plus `ScreenSpace{Noise,Resolve,Trace,Cones,Ssao,Ssr,Composite}.cpp`, none over 921 lines |
| 23 | `engine/renderer/src/Glint.cpp` | now a stub: the helper namespaces and the volume, CPU-reference, clamp and pass members moved verbatim (1,829 lines proven byte-identical) into `GlintSupport.h` plus `Glint{Volume,CpuReference,Clamps,PassImpl}.cpp`, none over 639 lines |

### Headers over the 400-line budget (16)

| Lines | Path |
|---|---|
| 839 | `engine/renderer/include/whale/renderer/ScreenSpace.h` |
| 832 | `engine/renderer/include/whale/renderer/GlintSurfaces.h` |
| 646 | `engine/rhi/include/whale/rhi/Resources.h` |
| 637 | `engine/renderer/include/whale/renderer/Glint.h` |
| 612 | `engine/physics/include/whale/physics/PhysicsTypes.h` |
| 597 | `engine/mosaic/include/whale/mosaic/Mosaic.h` |
| 554 | `engine/renderer/rivet/Rivet.h` |
| 553 | `engine/renderer/include/whale/renderer/PbrMath.h` |
| 526 | `engine/renderer/strata/StrataSwRaster.h` |
| 496 | `engine/renderer/include/whale/renderer/FaceShading.h` |
| 457 | `engine/rhi/include/whale/rhi/Device.h` |
| 453 | `engine/physics/include/whale/physics/DestructionSystem.h` |
| 444 | `engine/asset/include/whale/asset/VirtualTexture.h` |
| 440 | `engine/ember/include/whale/ember/GpuParticle.h` |
| 423 | `engine/visage/include/whale/visage/Face.h` |
| 406 | `samples/pbr/PbrOptions.h` |

The header table is review information, not a backlog: splitting a header is
the riskier change (see "How to split" step 2) and its own ComputationalMemberCount
contract is not measured here. The member cap (<= 40 declared members) is
reviewed by hand, not by a script.

Files under 1500 lines are not listed: the list tracks what is actually above
the budget, and it is re-measured when a lane lands — a split that moves the
problem into one bigger successor file is not a split. The 2026-11-07
re-measurement retired three closed splits (`engine/editor/src/Panels.cpp`
64 lines, `tests/unit/renderer/test_strata_sw.cpp` 911 lines,
`tests/unit/renderer/test_screen_space.cpp` 1298 lines) and corrected every
remaining count: the earlier table was measured with
`Get-Content <file> | Measure-Object -Line`, which drops blank lines and
under-counted each backlog file by 106-207 lines.

## Landed lanes

- **2026-11-07, `split-pbr-monolith` step 1:** the R4 decal atlas block (old
  lines 4522-4621: the procedural 2x2 cell generation, the pack calls and the
  two texture uploads) moved verbatim into `samples/pbr/PbrDecalAtlas.{h,cpp}`
  (31 + 132 lines). `samples/pbr/main.cpp` went 9,432 -> 9,337 lines and the
  downstream code is byte-unchanged: the block was replaced by
  `build_decal_atlas_assets(device)` plus reference aliases, so nothing after
  the seam was edited.
- **2026-11-07, `split-pbr-monolith` step 2:** the GPU-particle setup block
  (old lines 3643-3848: the optional mesh SDF bake, the four authored emitter
  assets and the four instances) moved verbatim into
  `samples/pbr/PbrEmber.{h,cpp}` (39 + 231 lines). The block has no early
  return (every failure path warns and disables), so the moved function takes
  the three out parameters by reference and `main.cpp` keeps the declarations;
  the file goes 9,337 -> 9,143 lines and nothing after the seam was edited.
- **2026-11-07, `split-pbr-monolith` step 3:** the R4 decal pass block (old
  lines 4335-4379: the `make_decal` helper, the four demo decals and the pass
  creation) moved verbatim into `samples/pbr/PbrDecals.{h,cpp}` (35 + 87
  lines). The block has two early `return 1` paths, so the moved function
  returns bool and `main.cpp` keeps the same early return; the file goes
  9,143 -> 9,108 lines and nothing after the seam was edited. The two atlas
  aliases the shutdown path uses stayed; the two that only the block used were
  removed with the seam.
- **2026-11-07, `split-pbr-monolith` step 4:** the R9 post stack block (old
  lines 4458-4521: motion blur / DoF / grading option decode, the Rivet
  downgrade rule, the three pass creations and their settings) moved verbatim
  into `samples/pbr/PbrPost.{h,cpp}` (46 + 89 lines) behind a `PostStackState`
  struct plus reference aliases, so the frame loop keeps the flat names. The
  block has no early return (every failure disables one effect with a
  warning), so the moved function is void and the seam is one call; the file
  goes 9,108 -> 9,058 lines and nothing after the seam was edited.
- **2026-11-07, `split-pbr-monolith` step 5:** the R3 screen-space block (old
  lines 4422-4457: the SSAO/SSR/composite settings seeds and the three pass
  creations) moved verbatim into `samples/pbr/PbrScreenSpace.{h,cpp}` (35 + 61
  lines) behind a `ScreenSpaceSetup` struct plus reference aliases. The block
  has no early return (each failure warns and continues), so the seam is one
  call; the file goes 9,058 -> 9,033 lines and nothing after the seam was
  edited.
- **2026-11-07, `split-pbr-monolith` step 6:** the R10 sky/fog block (old
  lines 3618-3645: the shared fullscreen vertex shader read, the sky pass with
  its one-shot transmittance bake, and the froxel fog pass) moved verbatim
  into `samples/pbr/PbrAtmosphere.{h,cpp}` (42 + 60 lines). The block has
  three early `return 1` paths, so the moved function returns bool and
  `main.cpp` keeps the same early return behind reference aliases; the shared
  shader reader moved with it into the internal header
  `samples/pbr/PbrSampleUtils.h` (policy step 3: 24 call sites now share one
  definition). The file goes 9,033 -> 9,003 lines and nothing after the seam
  was edited.
- **2026-11-07, `split-pbr-monolith` step 7:** the shadow-map debug pipeline
  block (old lines 4417-4440: the shader read and the fullscreen pipeline
  creation) moved verbatim into `samples/pbr/PbrShadowDebug.{h,cpp}` (29 + 51
  lines); the moved function returns the pipeline (null on failure) and
  `main.cpp` keeps the same early return. The file goes 9,003 -> 8,989 lines
  and nothing after the seam was edited.

- **2026-11-07, `split-pbr-monolith` step 8:** the initial camera placement
  block (old lines 4871-4918: the per-scene home positions, the cloth and
  anim/IK overrides, the perspective and the home anchors) moved verbatim into
  `samples/pbr/PbrCamera.{h,cpp}` (48 + 91 lines). The block is pure logic (no
  GPU state), so the moved function takes the resolved placement struct and
  returns the home anchors by reference; `main.cpp` goes 8,989 -> 8,957 lines
  and nothing after the seam was edited.
- **2026-11-07, `split-pbr-monolith` step 8 verification note:** the A/B
  harness links the real `whale_renderer` (no stubbed camera math) and compares
  all 13 scene/option combinations; the visual gates were taken from a
  stash-proven pre-change binary rebuilt from deleted objects (the earlier
  "CMake Generate step failed" path did not actually rebuild, which is why this
  run removes the object directory first).
- **2026-11-07, `split-pbr-monolith` step 9:** the runtime-state decode block
  (old lines 5517-5549: the debug-view cascade, the toggle and key-edge
  latches, the tonemap operator and the initial tonemap parameters) moved
  verbatim into `samples/pbr/PbrRuntimeState.{h,cpp}` (46 + 55 lines) behind a
  `RuntimeState` struct plus reference aliases, so the frame loop keeps its flat
  names; `main.cpp` goes 8,957 -> 8,944 lines and nothing after the seam was
  edited.
- **2026-11-07, `split-pbr-monolith` step 10:** the R12 Glint volume decode
  (old lines 4365-4411 in the split baseline: the DDGI grid fields, the world
  far-field, the `kGlintQuality*` bit flags and the degenerate-bounds check)
  moved verbatim into `samples/pbr/PbrGlint.{h,cpp}` (23 + 65 lines) behind a
  function that takes the volume and the enable flag by reference. The box-proxy
  build, the sun and the pass creation stay in `main.cpp`, because they read the
  draw items that still live in the anonymous namespace. `main.cpp` goes
  8,944 -> 8,902 lines and nothing after the seam was edited.
- **2026-11-08, split-pbr-monolith step 11:** the descriptor layout family (old lines 696-765: the five fixed binding tables, the bindless variants, the shared virtual-texture layout and the single 
eturn 1 failure check) moved verbatim into samples/pbr/PbrDescriptorLayouts.{h,cpp} (48 + 106 lines) behind a DescriptorLayouts struct; main.cpp now aliases the struct members so every later call site - including the .reset() shutdown path - is unchanged. The file goes 8,902 -> 8,850 lines.
- **2026-11-08, split-pbr-monolith step 12:** the five samplers and the shadow-cascade depth array (old lines 751-800: the material/IBL/LUT/shadow/raw-shadow samplers, their one failure check, and the shadow depth array with its own 
eturn 1) moved verbatim into samples/pbr/PbrSamplers.{h,cpp} (37 + 74 lines) behind a SamplerSet struct; the file goes 8,850 -> 8,814 lines.
- **2026-11-08, `split-pbr-monolith` step 13 (test side):** `tests/unit/renderer/test_strata_sw_gpu.cpp` (4,431 lines, 43 cases) split by concern into eight units beside it (visibility, gbuffer, skinning, pages, parity_a/b/c, capture - each under 1,000 lines), every case byte-identical and in order, with the original include block carried over so `test_strata_sw_shared.h` stays the single home of the helpers. The monolith keeps a pointer comment; the suite count is unchanged at 2104 / 0 / 11.
- **2026-11-07, `split-rhi-device` step 1:** the five pure layout/scope
  mapping functions (`to_vulkan_layout`, `layout_stage_and_access`,
  `buffer_access_stage_and_access`, `memory_scope_stage_and_access`,
  `layout_write_access`, old lines 1004-1148 and 1196-1215) moved verbatim out
  of `engine/rhi/src/VulkanDevice.cpp` into
  `engine/rhi/src/VulkanLayoutMap.{h,cpp}` (39 + 170 lines) behind the
  `whale::rhi::vulkan_detail` namespace already used by `VulkanFormats.h`, with
  `using vulkan_detail::...;` keeping the call sites' short names. The file
  goes 6,573 -> 6,413 lines. `Device::Impl` is defined inside this translation
  unit, so its members (including the 258- and 319-line device creation
  functions) must stay put; the next RHI islands are the `DescriptorSet`
  writers and the `CommandList` barrier/transition block, which need no `Impl`
  state.

**The lane-9 capture artifact, and how it was controlled (read before trusting
any single before/after pair in this tree).** Lane 9 first showed what looked
like a real regression: courtyard before/after = 663 bad pixels / ghost 0.5368%
against a same-binary self-noise of 8-10 px. Three controls established that it
was an artifact of the capture, not of the change:

1. Two builds of the *post-change* source (independent stash/rebuild cycles)
   captured bit-identically (0 bad pixels, max delta 0), so the renderer is
   build-reproducible and run-reproducible.
2. The *first* capture of a freshly rebuilt binary is not equal to the second
   capture of the same binary: pre-change 339 px / ghost 0.2812% in courtyard,
   574 px in decals, 1,807 px in style between run 1 and run 2 of one build
   (post-change: 12 / 68 / 1,559 px). The "regression" of 663 px sits inside
   that warm-up band.
3. The decisive control: two captures of the **pre-change** source alone
   (`build/base9/courtyard.png`, taken in the lane's first stash run, vs
   `build/base9/cy_b1.png`, taken in a later independent stash run) reproduce
   the identical anomaly - 663 bad pixels, ghost 0.5368%, same bbox
   x[543..696] y[358..621]. A difference that appears identically on the
   unchanged side of the lane cannot be caused by the lane.

With that control in place, lane 9's warm-vs-warm visual gates all PASS strict:
pbr 155/26, toon 800/72, courtyard 153/44 (ghost 0.1348%), style 1611/162,
ssr 335/28, ssao 89/13, decals 725/69, postall 118/7, gi_probes 91/21, casc
0/1. Every mode's delta is below that mode's own same-build warm-up floor
measured in the same run.
A note on this lane's verification: the stash rebuild for the before/after
capture failed to regenerate twice, so the two `--debug-shadow-map` modes were
controlled with a same-binary second run instead. That mode is deterministic
(0 bad pixels, max delta 1 between two runs of one binary), the before/after
pair also showed 0 bad pixels, and the decisive proof is the stub A/B harness
on the produced PipelineDesc.

**How a pure move is proven in this tree (measured, not assumed).** A
SHA-256 of `whale_pbr --dump-frame` PNGs is *not* a usable byte gate: the capture
is not run-stable even for one binary (1280x720 `pbr`: 386 bad pixels, max
delta 45 between two runs of the same binary; `style`: 2,393 / 158). The
sanctioned measures are:

1. `whale_visual_diff` strict gate over the sampled flag modes (pbr, --toon,
   --courtyard, --style anime, and --ember for the particle lane): all PASS,
   and every baseline-vs-after delta is at or below the same-binary self-noise
   floor (pbr 159 px / max 37, toon 478 / 52, courtyard 9 / 4, style 2213 /
   158 vs the same-binary 2393 / 158, and ember 1355 / 129 vs the same-binary
   1627 / 131). The `--ember` capture fails the strict ghost gate even between
   two runs of one binary (2.04% vs the 0.5% limit), so that mode is gated by
   its noise floor plus the A/B result, not by the ghost metric.
2. The full `whale_tests` executed/failure/skip count matches exactly
   (2078 / 0 / 11 before and after both lanes).
3. For the moved math itself, a stub-driven A/B harness runs the verbatim old
   block from `git show HEAD~n:<file>` and the new function against the same
   stubbed Device/packer and compares the exact bytes each path produces:
   decal atlas BYTE-IDENTICAL (2 x 262,144 bytes uploaded); Ember IDENTICAL
   (2,816-byte emitter fingerprint, settings fingerprint, SDF content hash).

Future lanes should reuse that order: capture baseline + test count -> move ->
rebuild -> re-compare.

**Descriptor fingerprints use fields, not raw bytes.** 
hi::SamplerDesc and 
hi::TextureDesc mix bools with a u32, so their padding bytes are uninitialized: the sampler lane's first harness compared raw struct bytes and reported a MISMATCH of the same length. The harness now fingerprints the named fields, which is also what a reviewer wants to see. Same lesson as the captures: compare the meaning, not the bytes that happen to sit next to it.

**Capture protocol refinement (measured in lane 9).** Because the *first*
`--dump-frame` run of a freshly built binary differs from the second run of the
same binary by hundreds to ~1,800 pixels in the noisy modes (see the lane 9
control above), every visual gate in this document is a **warm** capture: each
binary runs the mode twice and the compared image is the second run. A single
post-rebuild capture on either side is not evidence of a regression - two
captures of the unchanged side have to reproduce it first.

## Enforcement

`scripts/check-names.ps1` already runs in CTest. A line-count gate is
deliberately **not** wired into CTest: the budget is a review rule, not a build
break, because the honest split of a 2950-line file is several lanes of work and
failing a build over it would only push the table into `known-gaps.md` with a
stale number. Reviewers use this table; lanes use the verification order above.

- **2026-11-08, `split-rhi-device` step 1e (renderer side, stage two):** the leftover 899 lines of `engine/renderer/src/ScreenSpace.cpp` finished the job: the SSAO sample kernel and blue-noise texture (`ScreenSpaceNoise.cpp`), the depth/tap/weight/edge-fade functions (`ScreenSpaceResolve.cpp`), the Hi-Z ray tracer and its activity gate (`ScreenSpaceTrace.cpp`), tile statistics and classification plus the cone entry (`ScreenSpaceCones.cpp`), and the three `record_*` members appended to the pass units they belong to. 843 lines proven verbatim against HEAD; the file is now a 32-line stub.
  Verification: build exit 0; warm `whale_visual_diff` strict gates over eight modes all PASS (courtyard 375 px / ghost 0.3551%, postall 7 px / 0.0740%, toon 498 / 0.1700%, pbr 708 / 0.1946%, style 713 / 0.1899%, decals 462 / 0.1543%, ssao 538 / 0.3312%, ssr 774 / 0.4213%); suite count unchanged at 2116 / 0 / 11.
  Two mistakes this stage caught: the first run of the split script never restored the pass units from HEAD (its shell command had a parse error, so the `git checkout` never executed) and appended the `record_*` members twice - caught as duplicate-symbol link errors, then fixed; and two small helpers (`ssr_edge_fade`, `ssr_hzb_trace_active`) fell between the chosen ranges and surfaced as undefined symbols, also caught by the link rather than by guessing.- **2026-11-08, `split-pbr-monolith` step 15 (engine side):** `engine/editor/src/EditorApp.cpp` (2,390 lines: the 803-line `EditorApp::Impl` struct, its members and the ImGui/dialog code) split by concern into `EditorAppImpl.h` (the struct plus its small members) plus `EditorApp{Ui,Run,Dialogs}.cpp`, with 2,283 lines proven verbatim against HEAD. Build exit 0; suite 2116 / 0 / 11 with the 85 editor/prefab/import cases still running; naming and citation gates 0. Visual gates 6/6 PASS strict with courtyard bit-identical (0 bad pixels, max delta 0).
- **2026-11-08, `split-pbr-monolith` step 14 (engine side):** `engine/editor/src/Prefab.cpp` (2,651 lines: two anonymous helper namespaces plus the Prefab, PrefabLibrary and PrefabScene members) split by concern into `PrefabSupport.h` (the helpers, `inline`) plus `Prefab{Asset,Scene,Overrides,Serialization}.cpp`, with 2,046 lines proven verbatim against HEAD. Build exit 0; suite 2116 / 0 / 11.
  Two mistakes the lane caught and fixed: the units' preamble included the `namespace whale::editor {` opener and then opened it again (the definitions landed in a doubled namespace, so `Prefab` was not found), and the stub included the helper header *inside* the namespace instead of before it.
  **And one real loss in a previous lane, found here by the link:** the RHI stage-two split dropped the whole readback block (`Device::readback_status`, `wait_readback`, `read_buffer` and their three free helpers, 41 lines) because its KEEP list stopped short of them - the samples still built, so only the full `whale_tests` link caught it. The block is restored verbatim into `VulkanReadback.cpp`, the unit it was always meant to be, and re-registered. Lesson written here because it cost a rebuild: a KEEP list must be checked against the symbols the link resolves, not against the ranges the script happened to name.
- **2026-11-08, `split-rhi-device` stage two: measured and deliberately NOT landed.**
  The remaining `Device`/`CommandList` members of `engine/rhi/src/VulkanDevice.cpp`
  (5,346 lines) were mapped (89 top-level definitions) and eight concern units were
  generated with a byte-exact move proof (1,502-1,927 lines proven verbatim against
  HEAD), but **every one of them failed to compile**: all 8 regions reach `impl_`,
  because `Device` is a pimpl whose `struct Device::Impl` (214 lines) is *defined*
  inside this translation unit, so the type is incomplete anywhere else. The
  experiment was reverted rather than shipped; `VulkanDevice.cpp` is untouched.
  **The enabling step for stage two was that impl move, and it is what landed next**
  (`split-rhi-device` step 1f, same day): `struct Device::Impl`, plus
  `DeviceLifetimeToken`, `FrameClock`, `BindlessPoolState`, the bindless-pool
  constants, `struct Sampler::Impl`, `struct DescriptorSetLayout::Impl` and
  `struct AccelerationStructure::Impl`, moved into the internal header
  `engine/rhi/src/VulkanCommandList.h` (the file stage one created), and the eight
  concern units were re-run. `VulkanDevice.cpp` 5,346 -> 3,147 lines; 2,076 lines
  proven verbatim against HEAD.
  Two more things the lane caught, both fixed before the commit: the two pimpls
  stage one had left behind (`Sampler::Impl`, `DescriptorSetLayout::Impl` - they
  were outside stage one's ranges), and the constructor/destructor pairs that a
  blind range move dragged into the header, which produced duplicate symbols at
  link time. Only struct definitions belong in the header.
  Verification: build exit 0; warm `whale_visual_diff` strict gates over ten modes -
  nine pass directly and the tenth (courtyard) passes once the binary has warmed
  up: the naive first-run compare shows 970 px / ghost 0.5827%, but the same
  binary's run-to-run noise converges 961 -> 175 -> 8 px over four runs, and
  warm-pre vs warm-post measures 92 px / 0.1168% and 84 px / 0.1112%. Suite
  count unchanged at 2116 / 0 / 11.
- **2026-11-08, `split-rhi-device` step 1d (renderer side):** `engine/renderer/src/ScreenSpace.cpp` (2,664 lines: five anonymous helper namespaces, three pass implementations and the free trace/resolve functions) split by concern into `ScreenSpaceSupport.h` (the helper namespaces, `inline`) plus `ScreenSpace{Ssao,Ssr,Composite}.cpp` (the passes, with the SSR temporal helpers moving alongside the SSR pass), 1,768 lines proven verbatim against HEAD. The remaining 899 lines are the depth-linearization / tile-classification / cone-tracer free functions - the next extraction, and the reason this lane stops here rather than claiming a smaller number.
  Verification: build exit 0; warm `whale_visual_diff` strict gates over eight modes all PASS (ssr 830 px / ghost 0.4282%, ssao 715 / 0.3692%, toon 1232 / 0.3189%, decals 672 / 0.1890%, postall 10 px / 0.1727%, courtyard 525 / 0.3340%, pbr 258 / 0.1060%, style 972 / 0.2129%); suite count unchanged at 2116 / 0 / 11 with the 47 screen-space cases still running.- **2026-11-08, `split-rhi-device` step 1c (engine side):** `engine/automation/src/AutomationSession.cpp` (3,073 lines: one anonymous helper namespace plus 39 member definitions) split by concern into `AutomationSession{Support.h,Io,Json,Entities,Pie,Dispatch}.cpp`, with 3,040 lines proven verbatim against HEAD. Two mistakes this split caught and fixed: the `inline` keyword belongs AFTER a leading `[[nodiscard]]` (the other order is rejected by the compiler), and the helper block must stay inside `namespace whale::automation` because that is where unqualified lookup of the engine's types came from. Suite count unchanged at 2116 / 0 / 11.
- **2026-11-09, split-rhi-device step 1g (renderer side):** ngine/renderer/src/GlintSurfaces.cpp (2,174 lines: the CPU helper namespaces, the residency tracker and the GPU cache pass) split by concern into GlintSurfacesSupport.h (the helpers, inline) plus GlintSurface{Residency,Cache}.cpp, with 1,055 lines proven verbatim against HEAD. Build exit 0; suite 2116 / 0 / 11 with the 127 glint cases still running; naming and citation gates 0. Visual gates 7/7 PASS strict, with --deferred --glint and --deferred --gi-probes both bit-identical (0 bad pixels, max delta 0).
- **2026-11-10, layout lane: `tests/unit/renderer/test_strata_hzb.cpp` 1,264 -> 261.** 14 cases moved verbatim into four concern units: the successor keeps the mip/visibility/footprint/filter/camera-cut/half-rect core (232 case lines), `test_strata_hzb_gpu_build.cpp` (264 - the GPU cull subset, the GPU build against the CPU oracle and the half build), `test_strata_hzb_gpu_repair.cpp` (166 - the exact newly-visible recovery and the dynamic occluder repair) and `test_strata_hzb_resize.cpp` (316 - the ring reallocation with rebinding and the history reset that lets repair resume). The 115-line helper block moved into `test_strata_hzb_shared.h` as `inline` definitions. Proof: `build/verify_hzb_split.py` asserts 978 case lines byte-identical and in order and 115/115 helper lines present modulo the `inline` the header adds. Suite 2165 / 0 / 11, golden 12/12, both gates exit 0.\\n- **2026-11-10, capability lane attempted and stopped with a finding: the native ray-tracing pipeline.** Room B started the slice the previous lane named as next (a backend-side `create_ray_tracing_pipeline` behind the seam's two factory hooks) and stopped against a design gap that is now recorded rather than coded around: the hooks carry only `(const RayTracingPipelineDesc&, void**)` and `(const RayTracingPipeline&, const ShaderBindingTableDesc&, void**)`, while a Vulkan backend needs a `Device&` to reach the `VkDevice` and the extension entry points (`vkCreateRayTracingPipelinesKHR`, `vkGetRayTracingShaderGroupHandlesKHR`, `vkCmdTraceRaysKHR`). The interface's `acquire_*` helpers also have nowhere to capture the backend's native-destroy hook, because `BackendEntry` has no such field yet. The half-written backend unit was reverted rather than committed; the tree is back at `746a4a8c` and green (2175 / 0 / 11, build exit 0). **The next slice is now precisely specified and small:** (1) extend both hooks to `(Device&, ...)` and add the two `destroy_native_*` fields to `BackendEntry`; (2) implement `VulkanRayTracingPipeline.cpp` against `VulkanRayTracing.cpp`'s existing device-extension enabling (the RT pipeline extension must be enabled at device creation, which means `Device::Impl::create_device()` also needs the RT feature request); (3) record `vkCmdTraceRaysKHR` from `CommandList::trace_rays`, which needs the four `VkStridedDeviceAddressRegionKHR` regions the interface already computes; (4) one GPU-gated test that builds a BLAS + TLAS (both already exist), creates the pipeline and the table from three GLSL stages, traces one ray and compares the closest-hit distance against `renderer::CpuRayTracingScene::bvh_closest_hit`.\\n- **2026-11-10, capability lane: the GPU trace surface (Room A/B, clean-room).** Spec: `docs/design/rhi-raytracing-pipeline-notes.md` (Room A, 99 lines, 15 citations re-read at the reference tree, reference branch). Room B landed the interface half behind the existing seam: `engine/rhi/include/whale/rhi/RayTracingPipeline.h` declares the closed four-kind group enum (`RayGen`/`Miss`/`HitGroup`/`Callable`, no shader-frequency type reaches the interface), the two descriptors (`RayTracingPipelineDesc`, `ShaderBindingTableDesc`), the validation of both, the two objects that publish the layout answers (`RayTracingPipeline::record_size`, `ShaderBindingTable::slot_offset`) and the trace guard (`validate_trace`). `engine/rhi/src/RayTracingPipeline.cpp` implements all of it without a device. The seam gained two factory hooks on `BackendEntry` (`create_ray_tracing_pipeline`, `create_shader_binding_table`) and the capability question `backend_offers_ray_tracing(id)`; a backend that cannot trace answers false, so the interface refuses loudly instead of silently no-opping. Tests: `tests/unit/rhi/test_rhi_raytracing_pipeline.cpp`, 10 cases, one per headless invariant (zero groups refused, ray-gen the only required kind, no null group entry, budgets at creation, published handle size and alignment, the zero-stride one-record rule, slots must fit the pipeline's groups, positive dimensions and its own table, the refusal path, the closed enum). Suite 2166 -> **2175 / 0 / 11**. **A-B render: 4/4 modes byte-identical**, so the lane adds a contract without moving a pixel. This lands the *expressible* trace surface - a backend now has somewhere to plug a native pipeline in - not the native pipeline itself; that is the next slice.\\n- **2026-11-10, layout lane: `tests/unit/physics/test_destruction_depth.cpp` 1,502 -> 252.** The file's 19 cases moved verbatim into five concern units: the successor keeps the fracture generation core (223 case lines - the deterministic slab, the bounded convex voronoi cells and the mass-conserving chunk hierarchy), `test_destruction_field.cpp` (326 case lines - the damage threshold's NaN guards, the radial field falloff and target cap, the debris budget eviction, the global budget and long-run bound, the sleep grace and the replay), `test_destruction_evidence.cpp` (209 - the CPU and contact-depth state tables and the hierarchy JSON contract), `test_destruction_lifecycle.cpp` (80 - the oversized-extent rejection, the owned temporary fracture asset and the smallest-first global pick) and `test_destruction_contact.cpp` (485 - the ingestion threshold order and overflow, the recursive fracture, the same-tick field kick and the hard-capped event queues). The anonymous-namespace helper block (126 lines) moved into `test_destruction_shared.h` as `inline` definitions, because its six helpers are used by every group. Proof: `build/verify_destruction_split.py` reads git HEAD and asserts every case is byte-identical and in order in its unit (1,323 case lines checked) and that every non-blank helper line is present in the header byte-identical modulo the `inline` the header adds (126/126). Suite 2166 / 0 / 11 with all 36 destruction cases running, golden suite 12/12, both gates exit 0. This lane touches only test sources and the test build, so the renderer is unchanged by construction.\\n  **The debt table was wrong, and that is the lane's bigger finding.** `build/find_unlisted.py` measured every TU under engine/samples/tools/tests and found **45 files over 1,000 lines that the table did not name at all** - `SequenceIO.cpp` 1,486, `PhysicsWorld.cpp` 1,485, `DestructionSystem.cpp` 1,463, `PagedHeightfield.cpp` 1,460, `GameApp.cpp` 1,434, `Landscape.cpp` 1,386, `Gltf.cpp` 1,323, `NetReplication.cpp` 1,317, `AudioMixer.cpp` 1,289, `test_strata_hzb.cpp` 1,264, `test_game.cpp` 1,260, `test_screen_space_gpu.cpp` 1,259, `MotionEditor.cpp` 1,243, `Rivet.cpp` 1,241, `MotionDatabase.cpp` 1,235, `test_screen_space.cpp` 1,231, `test_screen_space_courtyard_shared.h` 1,229, `WorldAsset.cpp` 1,222, `Ember.cpp` 1,191, `Nodes.cpp` 1,178, `Pak.cpp` 1,176, `StrataSwRaster.cpp` 1,167, `MosaicDraw.cpp` 1,142, `RayTracing.cpp` 1,139, `test_audio_spatial.cpp` 1,136, `Document.cpp` 1,127, `SceneSerialization.cpp` 1,122, `GpuParticle.cpp` 1,094, `GpuCloth.cpp` 1,089, `GameWorld.cpp` 1,071, `Cloth.cpp` 1,067, `test_destruction.cpp` 1,062, `test_deferred.cpp` 1,051, `MaterialInstance.cpp` 1,041 and `StrataSwPass.cpp` 1,023. `build/rebuild_debt_table.py` regenerated the table from that measurement (vendored dependency trees such as `target/` excluded), so it now lists **49 TUs over 1,000 lines** instead of the 14 the hand-kept table claimed, and keeps the 16 completed rows for history. The parity numbers in `parity-roadmap.md` are unaffected - this is layout debt, not feature parity - but the size of the layout debt was understated by more than a factor of three.\\n- **2026-11-10, layout lane: `tests/unit/renderer/test_rivet.cpp` 1,663 -> 237.** The file's 35 cases moved verbatim into five concern units: the successor keeps the core reprojection math plus the UI-extent case (197 case lines - jitter, the three reprojection cases, depth tolerance, the depth-epsilon floors, luminance rejection, the neighbourhood box, the legacy RGB box, and `rivet_render_extent_keeps_the_ui_at_output_resolution`), `test_rivet_resolve.cpp` (301 case lines - rectification, the static and dynamic resolve convergence, determinism, the velocity/spatial fallback, the history reset, the Lanczos-lite weights and support, the effective upscale, the reconstruction depth ramp and the sharpen kernel), `test_rivet_cop.cpp` (137 - the history resets, the cop rejection, the missing-cop disocclusion, the dilated candidate and the non-finite packing), `test_rivet_quality.cpp` (214 - the quality ladder, the Catmull-Rom weights and thin-line reconstruction, the history weight bound, the disocclusion rejection and the moving-object budget) and `test_rivet_gpu.cpp` (629 - the two GPU parity cases against the CPU oracle). The anonymous-namespace helper block (113 lines) moved into `test_rivet_shared.h` as `inline` definitions, because its helpers are used by every group. Proof: `build/verify_rivet_split.py` reads git HEAD and asserts every case is byte-identical and in order in its unit (1,478 case lines checked) and that every non-blank helper line is present in the header byte-identical modulo the `inline` the header adds (113/113). Suite 2166 / 0 / 11 with all 35 rivet cases running, golden suite 12/12, both gates exit 0. This lane touches only test sources and the test build, so the renderer is unchanged by construction.\\n  Two tool defects the lane caught and fixed in its own scripts: `inline` placed before `[[nodiscard]]` makes clang apply the attribute to the type-specifier (the attribute stays at the front), and a `#if` inside a definition body was being prefixed with `inline`, which broke the preprocessor block in `read_effect_spirv`.\\n- **2026-11-10, layout lane: `tests/unit/renderer/test_landscape.cpp` 1,761 -> 333.** The file's 46 cases moved verbatim into four concern units: the successor keeps the landscape core (297 case lines - descriptor, heightfield, fbm, splat, chunk bounds, LOD mesh, shared edge heights, LOD selection, edit-session undo, material contract, geometry budget), `test_landscape_foliage.cpp` (195 case lines - instance layouts, the 50k scatter, the instance/density caps, frustum and distance culling, the combined budget), `test_terrain_paging.cpp` (466 case lines - page codec, residency, the quadtree budget, coarse bounds, LOD stitching, sampling, collision/navigation parity, the non-finite and overflow rejections, the info cache), and `test_terrain_async.cpp` (555 case lines - the provider round trip, transactional attach, the write-all failure paths, commit order, dedup, cancel, the request/commit caps, the async fallbacks, the crash-safe rename and the prefetch driver). The two anonymous-namespace helper blocks (187 lines) moved into `test_landscape_shared.h` as `inline` definitions - block A is used by every group, block B only by the async group, and one shared header keeps a single definition of each. Proof: `build/verify_landscape_split.py` reads git HEAD and asserts every case is byte-identical and in order in its unit (1,513 case lines checked) and that every non-blank helper line is present in the header byte-identical modulo the `inline` the header adds (187/187). Suite 2166 / 0 / 11 with all 46 cases running, golden suite 12/12, both gates exit 0. This lane touches only test sources and the test build, so the renderer is unchanged by construction.\\n- **2026-11-10, layout lane: `tests/unit/renderer/test_glint.cpp` 1,784 -> 96, plus a debt-table correction.** The file's 34 cases moved verbatim into five concern units - `test_glint_volume.cpp` (244 case lines), `test_glint_field.cpp` (336), `test_glint_gpu.cpp` (339), `test_glint_hzb.cpp` (152), `test_glint_world.cpp` (490) - and the successor keeps the debug-view-id case (41). The anonymous-namespace helper block (156 lines) could not stay in one unit (every unit uses part of it) and could not be duplicated (each copy warns as an unused function where it is not called), so it moved into `test_glint_shared.h` as `inline` definitions - the pattern the strata test lane already uses. Proof: `build/verify_glint_split.py` reads git HEAD and asserts every case is byte-identical and in order in its unit (1,602 case lines checked) and that every non-blank helper line is present in the header byte-identical modulo the `inline` the header adds (151/151, the only unmatched lines being the namespace braces the header does not need). Suite 2166 / 0 / 11 with all 65 glint cases running (34 moved + 31 that already lived in `test_glint_surfaces.cpp`), golden suite 12/12, both gates exit 0. This lane touches only test sources and the test build, so the renderer is unchanged by construction - the suite is the behavioural evidence, not an A-B render. **Debt-table correction:** `test_glint_surfaces.cpp` (1,475 lines, from an earlier lane) was missing from the table entirely; it is now listed.\\n- **2026-11-10, layout lane: `engine/rhi/src/VulkanDevice.cpp` 1,489 -> 781 - under the 1,000 budget.** The resource member definitions and the texture-creation path moved out of the device unit into the concern units that already own that resource's Device-side functions: `VulkanBuffers.cpp` +40 (ctor/dtor/size/write/read), `VulkanTextures.cpp` +253 (the Texture members plus `create_texture_internal`, `create_texture` and `texture_format_supported`), `VulkanDescriptors.cpp` +227 (the DescriptorSetLayout and DescriptorSet members, including the five write_* overloads and `write_acceleration_structure`), `VulkanQueries.cpp` +45 (the QueryPool members and `destroy_query_pool`), `VulkanRayTracing.cpp` +42 (the AccelerationStructure members), `VulkanPipelines.cpp` +12 (the Pipeline members). Proof: `build/list_rhi_members.py` scans HEAD's copy for top-level definitions (brace-aware, string/comment-safe) and emits the spans; `build/verify_rhi_members.py` asserts all 42 spans are byte-identical inside their unit and gone from the device unit, and that the remainder is under budget. **The A-B proof is the lane's real evidence:** the sample was built from HEAD's RHI sources and from the split tree, and both rendered the same four modes under `--golden` semantics - byte-identical, 4/4 modes. Suite 2166 / 0 / 11, golden suite 12/12, both gates exit 0. What stays in the device unit is now the frame path, the submission/compute path, the readback path and the accessors - the device's own behaviour, not a resource's.\\n- **2026-11-10, layout lane: `engine/rhi/src/VulkanDevice.cpp` 3,156 -> 1,489.** Six concern units moved out, each a whole set of function definitions taken verbatim from HEAD's copy (`build/verify_rhi_device_split.py` proves every moved line is byte-identical to a HEAD line, in order, with the only unconsumed lines being the glue the split re-states and the two struct definitions the new shared header holds): `VulkanDeviceQueries.{h,cpp}` (the instance/physical-device probes, the queue-family and swapchain support answers, the surface format/extent choice and the object identity counter - 125 + 188 lines), `VulkanDeviceInit.cpp` (instance, surface, physical-device choice: 379 verbatim lines), `VulkanDeviceCreate.cpp` (the logical device: 421), `VulkanDeviceSwapchain.cpp` (swapchain, compute ring, swapchain teardown: 258), `VulkanBackendFactory.cpp` (the factory pair the seam registers: 101) and `VulkanDeviceBindless.cpp` (the descriptor-pool lifecycle: 184). **The A-B proof is the lane's real evidence:** the sample was built from HEAD's RHI sources and from the split tree, and both binaries rendered the same four modes under `--golden` semantics (24 frames, 1280x720) - byte-identical, 4/4 modes, identical sha256. Suite 2166 / 0 / 11, golden suite 12/12, both gates exit 0.\\n  **Three things the lane had to decide, all documented in the split script:** the conversion using block is glue, so every unit re-emits it and the call sites stay unqualified; the two small query structs had to move into the shared header, because a caller must be able to hold one; and the identity counter keeps one definition with an `extern` declaration, because the factory and the frame path both allocate from it. `create_commands_and_sync` stayed in the main unit: it is the one definition in the middle of the swapchain block that the swapchain unit does not own.\\n  **What is left of this file, honestly:** 1,489 lines, still over the 1,000 budget. What remains is the resource member definitions that were already here (Buffer, Texture, QueryPool), the frame path, the readback path and the small accessors - every one of them belongs to a resource concern that is already a unit of its own (VulkanBuffers/VulkanTextures/VulkanQueries), so the next lane should finish moving those member definitions into their own concern units rather than inventing new ones.\\n- **2026-11-10, evidence lane: the golden-image suite re-baselined and made whole.** The two pre-R10 `pbr_headless` references were stale on this device - the default-scene gate reported 99.99% bad pixels, MAE 0.1014 linear, SSIM 0.773 - and that was invisible, because the golden CTest entries are gated behind `-DWHALE_GOLDEN_TESTS=ON`, which this build had off. With the option on: both references regenerated through the documented path, the four R3 references (`--deferred`, `--ssao`, `--ssr`, `--deferred --ssao --ssr`) and the three sky references captured for the first time, so all nine now exist and the suite is 12/12 green (9 GPU + 3 CPU off/on pairs) with the full CTree at 34/34. Post-baseline gate: 0 bad pixels, MAE 0.000000, SSIM 1.000000, and a re-render is byte-identical to the committed image (sha256 match), so the baselines are deterministic rather than captured once. Suite unchanged at 2166 / 0 / 11.\\n- **2026-11-10, layout lane: `samples/pbr/main.cpp` 8,813 -> 8,501, plus a real bug in its own suite.** Two extractions, both proved against HEAD: (1) the file's helper block - the std140 uniform layouts, the constants, `resolve_paths`, `capture_to_image`, `is_bgra_format`, `measure_ghost`, `halton`, `foot_phase_name` and `read_environment` - moved into `PbrSceneTypes.h` + `PbrSceneTypes.cpp` (101 + 131 verbatim lines, in order; the definitions and the declarations are the only lines that are not verbatim); (2) the benchmark-metadata block moved into `PbrBenchmark.cpp` (51 lines, byte-identical modulo the four-space de-indent the lift needs). **The A-B proof is the lane's real evidence:** the sample was built from HEAD's main.cpp and from the split tree, and both binaries rendered the same four modes (`--courtyard`, `--toon`, default, `--courtyard --umbra`, `--golden` for a deterministic dump, 24 frames at 1280x720) with `--golden` semantics - the outputs are byte-identical, 4/4 modes, same sha256. **A real bug the lane caught:** the ECS query-invalidation suite's worker-count case let every worker `insert` into one unsynchronised `std::set`, a data race that failed once in four runs (`visited == reference` at test_ecs_query_invalidation.cpp:318). The collection now runs under a mutex and is a multiset, so a duplicate visit fails the case instead of being silently collapsed; 6/6 clean runs after the fix. Suite 2166 / 0 / 11.\\n  **What is left of this file, honestly:** main() is still one function of ~8,400 lines. Its sections are not self-contained - the largest ones read and write 50-200 of main's locals (measured with build/range_deps.py), so lifting them would need a context struct and would edit every moved line, which no longer qualifies as a pure move. The next lane should either introduce that context struct deliberately, or attack the other >1,000-line TUs (VulkanDevice.cpp 3,147, test_glint.cpp 1,784, Mosaic.cpp 1,709).\\n- **2026-11-10, capability lane: the third RHI backend, which renders (Room B).** `engine/rhi/software` is a CPU rasterizer behind the same factory pair: it owns a colour target and a depth buffer, rasterizes triangles with barycentric coverage and a depth test, and reads pixels back. The interface declares the surface (`whale/rhi/SoftwareFramebuffer.h`: `software::FrameDesc/Vertex/Api` + `acquire_software_framebuffer`), the interface library implements the acquire path and validates the table a backend hands back, and the software library fills the table in. Tests: 8 cases, one per invariant; suite 2158 -> 2166 with 0 failures.\n  **Two real bugs this lane caught, both fixed before landing:**\n  1. `struct alignas(16) Rgba8` made every texel sixteen bytes instead of four, so the readback round-trip returned garbage and the clear case failed 1,283 assertions - the readback is what caught it, exactly as the contract says it should.\n  2. `backend_offers_software_surface` was defined inside `namespace whale::rhi::software` while the header declares it in `whale::rhi`: a silent new function, visible only as an undefined symbol at link time.\n  Plus one test bug of my own: the coverage case captured the pixel buffer once and then asserted on it after later draws, so it was testing a stale snapshot.\n- **2026-11-09, capability lane: the second RHI backend (Room B, from the seam spec).** `engine/rhi/null` is a real backend that answers support for the lower feature levels and refuses to build a device, registered from its own library through the same factory pair as Vulkan. It has no Vulkan or SDL dependency, so it links everywhere and nowhere near a device. Tests: 5 cases, one per invariant; suite 2153 -> 2158 with 0 failures.\n  Two design facts the lane forced out: `BackendId` grew a `Stub` rung reserved for tests that need to register a backend without colliding with a real one, and the seam's own stub moved onto it. The determinism assertion now reads as "naming a backend selects it, and the unpreferred answer never quietly shadows a real backend" - which is the contract's own rule, not a workaround.\n- **2026-11-09, capability lane: the multi-backend RHI seam (Room A/B).** `engine/rhi` split into `whale_rhi` (interface: public headers, the backend registry and Device's lifecycle - no backend object) and `whale_rhi_vulkan` (every Vulkan source, which registers itself through the factory pair), with `whale_rhi_backend` as the convenience target consumers link. Spec: `docs/design/rhi-multibackend-notes.md` (Room A, 99 lines, 22 citations re-read today at `cf138d3c7195`). Tests: 5 cases, one per invariant; suite 2148 -> 2153 with 0 failures.\n  **Two real bugs this lane caught, both fixed before landing:**\n  1. the backend's static-initializer registration never ran: a static archive only contributes the objects that resolve a symbol, and a registration has no caller, so the sample logged "no registered backend" with the library on the link line. Fixed with `$<LINK_LIBRARY:WHOLE_ARCHIVE,...>` on the convenience target (and it must live in the interface's link libraries - an INTERFACE target cannot carry link options).\n  2. `reset_backends_for_tests()` emptied the registry, which silently disabled every GPU test after the first headless one (53 skipped instead of 11) because the Vulkan registration cannot be re-run. It now restores the startup snapshot, and tests clean up their own stub through the new `unregister_backend()`.\n  What the seam buys: adding a second backend is a new library plus one registration line in that backend's own file - no interface file changes, which is what the parity doc's weak point 1 (single platform / single RHI) needs.\n- **2026-11-09, capability lane: ECS query invalidation (Room A/B).** The last gap in `docs/ecs.md`. `EntityManager` gained `archetype_table_version()` (bumped only where an archetype is created) and `Query` gained an enumeration cache with a recorded token: unchanged is one compare, grown scans only the archetypes newer than the recorded count, a requirement mutation is an explicit full rebuild, and `PhaseScheduler::build_jobs` builds from that same enumeration. Spec: `docs/design/ecs-query-invalidation-notes.md` (Room A, 62 lines, 16 citations re-read today at `cf138d3c7`). Tests: 9 cases, one per invariant; suite 2139 -> 2148 with 0 failures.\n- **2026-11-09, `split-pbr-monolith` step 17 (engine side):** `engine/editor/src/AnimGraphPanel.cpp` (1,535 lines, one class with 24 member bodies plus a helper namespace) split by concern into `AnimGraphPanelImpl.h` (the class's declarations and data members) plus `AnimGraphPanelSupport.h` (the helpers, `inline`) and four member-body units (core, document, canvas, details), with 1,392 lines proven verbatim against HEAD. Build exit 0; suite 2139 / 0 / 11 with the 48 animation cases still running; naming and citation gates 0.\n  The lane's first pass failed its own proof (2 of 24 bodies), and for a real reason: the constructor, `name()` and `draw()` are inside the class but outside every concern range the script knew about, so the script was silently dropping them into a bucket it never wrote. The proof caught what the build would have caught one step later; the fix was a fourth unit for the panel core.\n- **2026-11-09, capability lane: partition (Room A/B).** A new engine module `engine/partition` (`whale_partition`, 4 TUs, the largest 379 lines) implementing the spatial hash over a persistent level: derived levels (level count from extent + base cell size alone), single-valued coordinate math, closed non-overlapping bounds, bounds-based in-range tests, three-valued total cell state, content-hashed cell identity, a pure streaming schedule, and an exact broad-phase query. Spec: `docs/design/world-partition-notes.md` (Room A, 98 lines, 13 citations verified against the reference today).\n  Tests: 12 cases, one per invariant; the suite went 2126 -> 2138 with 0 failures.\n  **Three real bugs the lane's own tests caught** (fixed before landing): the probe table stored `key + 1` and never the value index, so every bucket/cell/entity lookup indexed the wrong slot; `unregister_entity` erased from the middle of a vector whose indices the probe table handed out, leaving every later entry pointing at the wrong entity; and two test expectations of mine were simply wrong about an origin-centred grid (they pinned the coordinate convention, which the implementation then had to honour in code).\n  Sequencing note: this is the first lane that moves weak point 3 of the parity roadmap (large-world streaming) rather than weak point 4 (multi-thread), and the module deliberately owns no content, no ECS and no rendering - see the ownership table in the spec.\n- **2026-11-09, `split-rhi-device` step 1j (renderer side):** `engine/renderer/src/Glint.cpp` (1,849 lines: three anonymous helper namespaces plus the volume accessors, the CPU reference, the parameter clamps and the GPU pass) split by concern into `GlintSupport.h` (the helpers, `inline`) and four member units, with 1,829 lines proven verbatim against HEAD. Build exit 0; suite 2126 / 0 / 11; naming and citation gates 0 after a clean-room naming correction in the parity doc.
- **2026-11-09, `split-rhi-device` step 1i (test side):** `tests/unit/renderer/test_strata_pages_gpu.cpp` (1,918 lines, one 947-line helper namespace plus 14 cases) split by concern into `test_strata_pages_gpu_shared.h` (the helpers, `inline`) and four case units, with 1,886 lines proven verbatim against HEAD. Build exit 0; suite 2126 / 0 / 11 with every case registered exactly once (counted, because the suite total fell to 2112 the first time through: the CMake registration pattern did not match the `list(APPEND ...)` line format and wrote the file back unchanged while reporting success, which the count caught).\n- **2026-11-09, `split-pbr-monolith` step 16 (engine side):** `engine/editor/src/AnimGraphDocument.cpp` (1,995 lines) split by concern into `AnimGraphDocumentSupport.h` (the anonymous helper namespace plus the namespace-scope name tables, `inline`) and five member units, with 1,950 lines proven verbatim against HEAD. Build exit 0; suite 2126 / 0 / 11 with the 17 animation-graph cases still running; naming and citation gates 0.\n  The lane's one real trap: the anonymous namespace ends at line 697, not at the file's second half, so the name-table functions (`anim_node_kind_name`, `anim_node_pins`, `anim_default_title`) are `whale::editor`-scope definitions the public header already declares. Moving them as anonymous-namespace members would have changed their linkage and their headers' declarations would no longer match; they moved as namespace-scope `inline` definitions instead.\n- **2026-11-09, `split-rhi-device` step 1h (game side):** `engine/game/src/GameRenderer.cpp` (2,111 lines: the 142-line `GameRenderer::Impl` struct, its anonymous-namespace helpers and the resource/mosaic/cooked/graph/draw members) split by concern into `GameRendererImpl.h` (the struct plus helpers, `inline`) plus `GameRenderer{Resources,Mosaic,Cooked,Graph,Draw}.cpp`, with 1,937 lines proven verbatim against HEAD. Build exit 0; suite 2116 / 0 / 11 with the 66 game-renderer/mosaic cases still running; naming and citation gates 0.
  Three things the lane caught and fixed: the anon helpers and the `static_assert`s must not receive `inline` when they move into a header (one is valid, the other is not), a member definition (`item_model`) sat between two mapped ranges and would have been lost, and the units repeated the `namespace` opener because the preamble included it.
