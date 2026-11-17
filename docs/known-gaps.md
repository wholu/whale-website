---
title: "Known gaps and limits"
---
# Known gaps and limits

Status: living technical note. Owner: engine. Last updated: 2026-11-27.

This document records the honest limits of the current tree and the concrete work
needed to close each one. It is not a roadmap and carries no dates. Every entry is
something a reader could hit while using the feature as shipped; if an entry is
closed, delete it rather than leaving a stale note.

**This documentation set has moved.** The whole of `docs/` used to live in the engine
repository; it now lives in the `whale-website` repository, which publishes it as a
site. The engine repository still holds the tools that read it (the MCP bridge's
`docs_search`, the resource-citation gate) and those tools fall back to the
website repository when it is checked out beside the engine, so they keep answering
rather than reporting a missing directory.

## Parity status (measured)

Ports are indexed with provenance in the internal port log; each entry is
an opt-in, default-off, re-derived subset of a concrete the reference tree behavior with
its own tests. Whole-project equivalence is **not** claimed. The major
still-open gaps, measured in this tree, are:

- **Off-mesh link directions** are now the full three (`BothWays`,
  `LeftToRight`, `RightToLeft`; upstream). A `RightToLeft` link
  is emitted as a forward connection with its endpoints swapped, because Whale's
  vendored Detour is pinned upstream and carries no reversed flag. Still open:
  UE's half of that commit is about **segment** links (rectangle to rectangle) and
  Whale has none, and the "export a link without the link processor" test path has
  no Whale analogue because Whale has no link processor and no editor.
- **Physics shape queries** now take the scale of the query transform (opt-in
  `scale` argument on `sweep`/`overlap`, default `Vec3::one()`; upstream
  `b22e1c26833a`, read-only and re-derived as `scaled_query_shape` in
  `engine/physics/src/Queries.cpp`). Still open: UE's same commit also scales by the
  queried volume's **local** transform scale and reorders how each body's transform
  is computed during the query; Whale takes one scale from the query transform, and
  Jolt owns the broadphase, so neither of those has a Whale host. Whale's bodies
  also cannot be resized at all (Jolt has no in-place body scale), so UE's original
  bug - "the owner was resized since the shape was built" - cannot arise on them.
- **Scattered instances** now thin and restore with camera motion instead of
  popping (opt-in `SproutStreamConfig::dynamic_density`; upstream
  `cf77588b95e2`, read-only and re-derived as `DynamicDensityScale` in
  `engine/sprout/include/whale/sprout/DynamicDensity.h`: exponential smoothing of
  the speed rather than the density, a deceleration-anticipated recovery ramp, an
  instantaneous-speed floor, and cut/teleport/bad-frame resets). Still open: UE's
  thinning is a per-instance GPU draw-submission decision, while Whale applies it
  once when a cell is written plus a bounded refresh pass, so a cell is re-evaluated
  on refresh rather than every frame; the refresh re-creates entities, so entity
  handles churn while the density changes; UE's rejection of the authoring values
  that caused the popping has no Whale host (no editor, no serialization).
- **The point-to-instance boundary** now refuses a point whose rotation is not a
  rotation (upstream, read-only and re-derived as the single
  shared `project_instance` boundary in
  `engine/sprout/include/whale/sprout/PointCloud.h`, used by both the graph's
  spawner nodes and the streaming cell writer so the two cannot drift, with a
  `KINDA_SMALL_NUMBER`-derived magnitude band). It is defensive rather than
  reachable: no `Point` Whale's current node set can produce has an unusable
  rotation, so the skipped path is unreachable through a graph today. Still open:
  the refusal is silent (UE logs once per call through its validation channel;
  Whale has no such channel on this path); UE's combine-points policy of resetting
  the rotation to identity is not ported because Whale has no host that combines
  point transforms; and four of the six UE mesh selectors carrying the same fix
  have no Whale counterpart.
- **Matrix inversion now reports whether it was invertible** (opt-in threshold
  argument on `Mat4::inverse(bool&, f32)`, default 0 = no extra restriction, so
  every existing caller is byte-identical; upstream, read-only
  and re-derived: the pivot product of Whale's 4x4 Gauss-Jordan elimination is the
  determinant the caller's threshold is compared against, and a non-finite matrix
  is refused rather than propagated). Still open: the report is a determinant
  band, not a condition number, so two matrices with the same |det| can differ
  enormously in conditioning; the pivot product carries the elimination's
  rounding, so a determinant recovered from the report is approximate near the
  threshold; and UE's failure return is identity while Whale's documented one is
  zero, so a caller that wants UE's fallback composes it from the report.
  Its first production caller is `Scene::set_parent_preserve_world`, which now
  refuses a re-parent onto a parent whose world matrix is not invertible (a zero
  scale on any axis) instead of silently writing a zero local transform, and logs
  the refusal on the `scene.reparent` channel. Still open: the refusal leaves the
  scene unchanged rather than repairing the parent, and the other ~30 `inverse()`
  call sites (picking, viewport unprojection, normal matrices, SDF
  world-to-local, decals, planar reflections) still take the no-argument overload
  and behave exactly as before.
  A second production caller is `renderer::normal_matrix`, which now falls back to
  identity (and logs on the `renderer.normal` channel) for a model matrix with a
  zero scale on any axis, instead of handing the shader a **zero** normal matrix
  that annihilates every vertex normal. Still open: the identity fallback is
  plausible-but-wrong lighting rather than a refusal to draw, which belongs to the
  caller; the diagnostic logs once per call rather than once per frame; and the
  remaining call sites listed above still take the no-argument overload.
  A third production caller is `renderer::unprojection_matrix`, which nine shaders
  read to rebuild a world position from an NDC coordinate and a depth (deferred
  lighting, sky, decals, lux lighting and resolve, atmosphere skyview, pbr,
  virtual-texture feedback). It now falls back to identity (and logs on the
  `renderer.camera` channel) for a view-projection that is not invertible, instead
  of handing them a **zero** matrix that collapses every reconstructed position to
  the origin. Still open: identity is a plausible-but-wrong unprojection rather
  than a refusal to draw the frame; the diagnostic carries no camera identity; and
  the remaining call sites still take the no-argument overload.
- **A navmesh tile coordinate is computed before it is narrowed**: the tile a point
  owns used to be derived with a `static_cast<int>(floor(...))` and only then
  range-checked, so a finite off-mesh link endpoint far outside the grid was
  narrowed before anything knew it was out of range (upstream
  `7d326a004711`, read-only and re-derived as the public `point_on_tile_grid`
  helper). Still open: the observable behaviour on this compiler is unchanged for
  the finite case (Clang's out-of-range narrowing happens to yield `INT_MIN`, which
  the old check already refused) - the port specifies an answer that was previously
  luck; UE's inclusive-tile-loop overflow and its two `HasCompleteData*` queries
  have no Whale host because Whale's tile loop is bounded by the grid it derives
  from the source bounds.
- **Node cache keys** are no longer blind to which of two paired components holds
  which value: the cell-bounds hash and the `Vec4` case of the public `param_hash`
  XORed two component hashes into one `combine_seed` slot, which is order-blind —
  and which cancels a *pair of equal* components to zero, so `Vec4{0.5, 0.5, 0.25,
  1}` and `Vec4{0, 0, 0.25, 1}` collided (upstream
  `7029052ccd25ed34d4677f799409b08a1eb67c19`, read-only and re-derived: "use
  HashCombine instead of XOR" for a pipeline-state signature). Still open: the
  change moves the affected key values (nothing serialized depends on them, but a
  host caching results across a version boundary sees one change); no production
  caller reuses one `GraphExecutor` across two `ExecutionContext`s today, so the
  end-to-end case exercises the documented `set_context` + `execute` reuse path
  rather than an existing caller; and the bounds half is fixed but not yet
  observable, because the samplers intersect `cell_bounds` on XZ only.
- **Rounding a count up to a power of two refuses what does not fit, and the walk
  over it is bounded**: `GpuParticleSim::next_power_of_two` now returns 0 for a value
  above 2^31 by counting the exponent rather than by letting `+ 1u` wrap (upstream
  the reference tree `6ffbb0f01258`, read-only and re-derived), and `bitonic_stage_count`
  no longer walks forever — its `size <<= 1u` overflowed at 2^31, wrapped to 0, and
  `0 <= padded` stayed true, so a host that ever dispatched a 2^31-capacity sort
  would hang. Still open: neither the refusal nor the hang fix is reachable in-tree,
  because the particle budget is capped far below 2^31; and `TextureAtlas.cpp` keeps
  its own `next_power_of_two`, which caps at 2^30 instead of refusing — left alone
  deliberately because that caller's retry loop turns a 0 into a hang, so the two
  had to be fixed together and only one had a caller that could be made safe.
- **Measured-HRIR data** is not authored; the HRTF path remains a procedural/
  approximation path rather than a measured impulse-response set.
- **GPU Strata OIT** has both permutations now: the CPU/software compositor resolves
  back-to-front source-over exactly, and the GPU visibility path resolves the
  opaque nearest fragment per pixel plus the opt-in weighted-blended OIT
  accumulation (`StrataSwPass::weighted_blended_oit`,
  `shaders/glsl/strata_sw_oit_{accum,resolve}.comp`) and the opt-in exact-ordering
  permutation (`StrataSwPassDesc::oit_exact_order`,
  `shaders/glsl/strata_sw_oit_exact_{accum,resolve}.comp` - per-pixel fragment
  lists sorted and composited back-to-front, byte-identical to the CPU oracle).
  The per-material half of the opaque/transparent split now exists (upstream the reference tree
  `127e9a8c8661` per-material opt-out, read-only and re-derived as
  `strata_sw_material_is_oit_layer`): only a `StrataSwBlendMode::Translucent`
  material contributes a blended layer on both the device permutations and the CPU
  oracles, an opaque or masked submission is the background, and an out-of-range
  material id resolves to the host's default on both sides. The background itself is
  now GATHERED per pixel (same read-only commit, re-derived): the nearest
  opaque/masked fragment decides it by one `atomicMin` on a key that packs 15 bits of
  quantised depth and the 16-bit triangle index, and the resolve reads the winning
  triangle's material colour back from the table it already has bound - because a
  colour word written by the winning workgroup is a race (measured: a plain-store
  colour picked the far fragment 23 times out of 24 on a three-quad scene) and a
  per-pixel spin lock around it deadlocks the device. Consequences recorded rather
  than hidden: depth ties below 1/32768 break by triangle index, a frame above
  65535 submitted triangles clamps the index, the background colour is the
  material's own base colour (no lighting, and its alpha not a texture's), and the
  exact-ordering permutation's layer colour stays 8-bit quantised while its CPU
  oracle composites the float, so that comparison uses a tolerance instead of byte
  equality. Still open on that GPU path: no froxel volume, no exact-front-layer
  selection, and no shading of the gathered background (there is no lighting pass to
  read).
- **Cached CSM reuse** now also re-renders when the camera's field of view moves the
  cascade's needed footprint radius (upstream the reference tree `b5e553ef`, read-only, re-derived as
  `CascadeInvalidation::FootprintChanged` with a 5% default tolerance), because the
  radius follows the FOV and a pure zoom passed every previous reuse test. Not ported
  from the same commit: the far-cascade bounds rule (a minimum bounds radius that
  admits static primitives to the far cascades) - Whale's lane E3 cache has no far
  cascades and no caster-set selection to apply it to, and no production caller of
  `CascadeCache` exists yet, so the footprint field defaults to zero and the rule only
  starts once a caller reports one.
- **EQS gains a Composite generator** that flattens its children's items in
  declaration order, and one rule that decides when: every child, at every depth,
  must produce the same item kind (`Plane` = a point on the generator's XZ plane,
  possibly off the navmesh; `Nav` = a point sampled from or projected onto it, so
  every such item is reachable). A mismatching composite produces nothing and counts
  itself in `EqsResult::composite_mismatches`, which is what separates a malformed
  query from an empty world. Provenance: upstream and
  `e6b0314c53ed`, read-only, re-derived. Not ported from those commits, because Whale
  has no such path: UE's staged step executor that times each generator (whose own
  flattening decision is the defect the commits fix) and its authored-asset/editor
  verification on property edit; Whale evaluates the rule on every query instead, with
  the inspection API and the query reading the same function.
- **Actor identity collisions** no longer refuse the second same-named actor: the
  occupier keeps its canonical `world\0name\0x\0z` identity (its one-file-per-actor
  file name and manifest identity) and only the colliding record takes a
  deterministic disambiguator, the rule UE applies to HLOD layers that share a name
  (the reference tree `0894e68791f1`). Open limits recorded rather than shipped: the
  disambiguator is sequential unless a host installs a provider (so it is
  insertion-order dependent and would not survive a cook that reorders actors -
  the natural provider is the cooked package path hash), `find_actor_by_name`
  answers only for the canonical owner of a name because `by_name_` is one-to-one,
  and the same commit's other half (no HLOD rebuild when nothing changed, plus two
  mesh-approximation bugs) has no Whale host.
- **Heightfield batch edits** now nest (`PagedHeightfield::begin_batch_edit` /
  `end_batch_edit` / `batch_depth`, upstream): the depth counter
  replaces the boolean flag, only the outermost end rebuilds the hierarchy, and an
  unbalanced end is refused. Still open: UE's re-entrancy copy around its broadcast has
  no host (Whale's rebuild path calls no caller code), the depth has no overflow guard
  so a caller that begins and never ends still leaks a permanently-deferred batch, and
  only the heightfield's batch is ported - `MorphMaterialFallback::begin_update` and
  `RotatingLog`'s batching are single-level by construction.
- **Texture atlas packing** now carries an opt-in border clearance
  (`build_texture_atlas`'s `border_clearance`, upstream): all
  four atlas borders get the gutter instead of just the far sides, so a wrapping
  sample near the `[0,0]` corner no longer bleeds neighbouring content. Still open:
  UE's 1/16-texel fixed-point rounding guard has no Whale analogue (Whale's rects are
  float and its reads clamp), UE's resolution-clamp rescale has no host because
  Whale's atlas doubles until the pack fits, and no production caller passes the flag
  - Whale's atlas consumers do not sample with wrap addressing yet.
- **Image dimensions** can now be read from the header alone
  (`asset::probe_image_size`, upstream), sharing the decoder's
  validation so a probe that answers is followed by a load that accepts. Still open:
  the file form reads the encoded bytes before probing (the saving is the decode and
  the pixel allocation, not the read, because Whale's decoder is stb_image over an
  in-memory buffer rather than Skia's lazy header read), and there is no caller yet -
  the natural first host is a layout or budget decision before a load.
- **Morph re-orthonormalization** now has an opt-in touched-points path
  (`apply_morphs`/`apply_morphs_selected`'s `renormalize_touched_only`, upstream
  the reference tree `4151d332ce96`): the pass visits the vertices the applied targets wrote
  instead of the whole span, with UE's whole-span fallback for a non-finite position,
  and `MorphApplyStats::vertices_renormalized` reports the count. Still open: Whale
  has no triangle adjacency, so UE's "the faces to update and the faces they overlap"
  widening is not ported - an adjacent vertex keeps a stale normal - and the GPU morph
  path has no re-orthonormalization stage at all, so this is CPU-only.
- **Registry removals** now have a resetting form on keystone
  (`KeystoneRegistry::unregister_object_and_reset`, upstream): the
  caller's `ObjectId` variable goes to `kInvalidObjectId` with the entry, so the value
  cannot be mistaken for a live handle, and a refused removal leaves it alone. Still
  open: only the object handle resets (claim and slot handles are refused everywhere by
  `find_runtime` but are not reset), and the same shape exists uncovered in
  `BackendRegistry`, `PhaseCoordinator`, the audio source registry and keystone's own
  processor table. Whale's object ids never repeat, so the reset is currently
  diagnostic rather than load-bearing.
- **Film grain** is now rectangular or triangular, opt-in
  (`PostStackSettings::grain_triangular`, `TonemapFlagFilmGrainTriangular`), re-derived
  from upstream (UE-414804), and the NaN that commit removed is
  excluded by construction: the deviate's sign is an explicit comparison, so the noise
  sample that lands exactly on the middle of the range maps to 0 rather than to
  `0 * INF`. Still open: no production caller sets the bit (the PBR sample is the only
  `TonemapFlagFilmGrain` producer and this port does not touch it), UE's grain is
  per-channel and texture-driven while Whale's is one scalar hash, and the port carries
  Whale's own amplitude contract rather than UE's absolute grain strength.
- **Volumetric fog filtering** now carries UE's three-rung ladder (`FogFrameParams::
  filtering_quality`: 0 trilinear - the original composite, 1 bicubic, 2 tricubic),
  re-derived from upstream, and the wrong-depth-plane composition
  that commit removed is kept out of the shipped code by construction (every axis
  derives its own tap pair; only the bicubic rung reads the raw depth coordinate).
  Still open: no production caller sets a non-zero quality (the PBR sample is the only
  `FogFrameParams` producer and this port does not touch it), the rungs are selected by
  a uniform and per-fragment branching rather than UE's shader permutation, the cubic
  rungs are exact on a linear ramp only in the volume's interior (within one texel of
  the boundary their taps clamp, as they do in UE), and nothing has rendered the cubic
  path on a device here - the suite has no GPU case for the fog composite.
- **Spatial-partition handles** are now refused and reported rather than aliased: an
  unknown `CellId` is counted by `Partition::rejected_cell_operations()` and answered
  by the checked `Partition::cell_coord`, and a bucket whose last entity left is
  dropped instead of lingering as an entry every later query would visit (upstream
  the reference tree `e1e4a5ed453d`). Still open: Whale has no value-type handle to reset the
  way UE resets `FSpatialHandle` on a rejected Update (there was no half-apply to
  fix, only the silent answer), and the port covers Whale's two storage shapes
  rather than UE's four (dynamic/static AABB trees and the default collection).
- **No GPU narrow-band SDF builder** for particles; voxelisation stays CPU-side
  at `set_emitters()` time, with a flat sparse narrow band on the CPU only. v4
  closes the VOXEL PAYLOAD half: `shaders/glsl/mesh_sdf_narrow_build.comp`
  (shipped module, compiled once per output directory)
  derives the band's voxel set and its full stored payload on the GPU — signed
  distance, per-voxel conservative error bound and outward normal — with a
  readback parity test (`ember_mesh_sdf_narrow_gpu_build_matches_cpu`) that
  matches `build_mesh_sdf_narrow_band` bit-for-bit over 1536 voxels on the
  software-RHI device (worst distance delta 0.000000, worst error delta 0.000000,
  zero sign mismatches). v5 adds the compact append shape
  (`ember_mesh_sdf_narrow_gpu_compact_matches_cpu`): the pass emits only the band
  through an atomic counter, which reads 1536 — exactly the CPU band's stored
  count — and the sorted entries match bit-for-bit, so the readback is the band
  rather than the dense grid. v6 moves the per-triangle AABB broad phase onto the
  GPU: a per-triangle dispatch marks a one-bit-per-voxel bitmap with each
  triangle's box expanded by (band + cell radius), and the narrow phase
  early-outs on a clear bit (`ember_mesh_sdf_narrow_gpu_broad_phase_matches_cpu`:
  2560 of 4096 voxels marked, 0 mismatches against the CPU builder's expanded-AABB
  union; the mark is a 1.6x superset of the 1536 the band stores, as a broad phase
  should be). Still CPU-side: the host sort that puts the compacted list into
  packed order, and any emitter path - `EmberPass` still uploads the CPU-built
  band, so the shipped sample is unchanged. The GPU windings are f32 (the software
  device has no float64).
  **v7 closes the production-caller half**: the shipping module moved to
  `shaders/glsl/mesh_sdf_narrow_build.comp`, and `EmberPass::set_emitters` builds
  the band on the device when `EmberSettings::sdf_narrow_band_gpu_build` is on
  and the emitter supplies `sdf_source_mesh` with no authored band. The volume is
  derived by the exported `ember::derive_mesh_sdf_narrow_grid` (the same function
  the CPU builder calls), the compact-append dispatch runs over that grid, the
  readback is sorted by the band's packed key and its hash refreshed, and the
  upload is byte-identical to the authored one (1536 voxels, 86016 bytes, 0
  differing words, `ember_gpu_narrow_band_built_by_the_pass_matches_an_authored_band`).
  `samples/landscape` has the first application-side caller behind
  `--ember-sdf-gpu-build`, off by default. Still CPU-side: the dense 64^3 volume,
  and any per-frame recook - a source or transform change must re-run
  `set_emitters()`.
- **Ray-traced shadows/reflections cannot be verified here**: the development
  device reports `build=false ray_query=false`, so RT tests skip (non-gating).
- **No literal portability of UE editor subsystems**: Whale has no comment
  nodes, key-handle/listener graph, UProperty/ClampMin reflection, UBT link
  script, CBOR/JSON multi-format serializer, or Live Link. Each port records its
  deviation explicitly instead of faking the missing primitive.

Verification baseline for the current tree (`whale pre1.0`, single commit):
`cmake --build build/windows-x64-release --target whale_tests --parallel 2`,
full release suite **3703 tests / 0 failures / 17 skipped (0 GPU)**, headless
filter **16/0** (includes the `headless_cli` gate cases), and
`cargo test --workspace` **67 tests / 0 failures** (7
`test result: ok` groups). `ctest --test-dir build/windows-x64-release
--output-on-failure --parallel 2` is **22/22 passed**, including the `naming`
policy gate (no forbidden feature names outside citation lines), fuzz smoke,
MCP selftest, content generation, and all packaging/pak tests. The MCP selftest
is also runnable directly as `python tools/mcp/selftest.py` (7/7). The separate, deliberately smaller Whale Community engine has its own
47/0 suite and is not a upstream port.
Known load-sensitive case (not a logic defect): `crash_helper_writes_report_and_dump`
spawns a child process and counts crash artifacts, so on a heavily loaded host its
dump-count assertions can flake; it passes in isolation and in every unloaded full
run. No test asserts on wall-clock budgets (`perf gate: off`), and no port relies
on `BodyWriteStats::bytes` totals, which are timing-shaped by design.

Repository hygiene note: an independent writer committed to this repository while
the OIT work was in flight (an ECS/observer and reflection-setter fix, authored
`Whale <whale@local>`). Its content is preserved, folded into the single
`whale pre1.0` commit this file describes, and its tests pass; a full-suite run
while that writer was still rebuilding the tree can transiently show its cases
failing (a stale binary), which is what happened once here - two consecutive
unloaded runs of the same tree are 3703/0. If two writers work this repo again,
verify the suite once more after the tree stops changing.

Port mining status: all 431 commits in the earlier the reference tree range
`4cd7f3da7cdb..c771deb` have been examined; every closable, integrated behavior
with a real Whale host has been ported and indexed in
the internal port log. The reference was refreshed to
`8d09d67e84fa` with 56 newer commits; that range was mined and yielded no
closable integrated behavior under the stated bar (it is dominated by module
moves, excluded families, build-only changes and single-line fixes). The
earlier 300 commits before `b7573b50d9` were also mined: one closable behavior
was found and ported (bounded non-blocking response-body writes, UE
`07580daaf01a`); the other candidates have no shipped Whale host (far shadow
cascades, subsystem late-add catch-up) or no analogous ledger. The next 300
commits back were mined as well: shader-map result admission (UE `54f239632255`)
was ported as a defensive analogue at the editor compile boundary; the runner-up
(next-boot cvar coalescing) has no cvar system to host it. The `~6600..~6300`
slice was surveyed and yielded no closable behavior under the stated bar. Its
nearest candidates are propositions Whale already satisfies or has no host for,
recorded here with the code that settles them:

- UE `e47746035093` (sort ambient lighting volume instances highest priority
  first, fixing the blend order of world culled volumes) is already what
  `engine/renderer/src/LocalFogVolumeView.cpp` does: `make_sort_key`
  (`LocalFogVolumeInternal.h:11`) puts `sort_priority` in the high 16 bits and
  `build_view` stable-sorts descending by that key (`:112-113`), so
  `out.records[i]` is written highest-priority first.
- UE `b4640c8f9340` (skip purely dynamic primitives with no extinction-pass
  batches in the OIT occupancy gather) has no host: Whale's OIT path is a
  compute accum/resolve pair (`StrataSwPass.cpp:125-126`), not a warp-occupancy
  gather with a per-primitive relevance filter to prune.
- UE `bb52c1b5750e` (keep deadline-exceeding packets queued by default instead
  of dropping them) has no host: Whale's only deadlines are the automation
  server's request queue (`AutomationServer.cpp:502`, `:697`) and the material
  compile debounce (`MaterialCompile.cpp:1075`), neither of which drops a
  queued packet on expiry in the way the net layer would.
- UE `10c5d4c3f89e` (Get Mesh Transform / Get Host Transform returning identity
  or stale values) and `856cb1a76ee5` (restrict the world culling global AABB by
  max count) describe UAF animation-attribute and ALV world-culling machinery
  Whale does not have in those shapes.

The `~6900..~6600`
slice was surveyed and yielded no port under the stated bar. Its nearest
candidates are propositions Whale already satisfies or has no host for, recorded
here with the code that settles them:

- UE `8855000cf0d5` (carry per-bone translation retargeting modes into a merged
  skeleton, and give the skeleton a bone-tree entry per bone so per-bone settings
  can be stored) has no host: Whale has no skeleton merge and no per-bone
  retargeting mode store - `engine/animation/include/whale/animation/Retarget.h`
  holds only per-asset options and `Skeleton.h` holds bone parents and bind
  poses.
- UE `71c4af1cf4ab` (gate sends on the handshake, announce a disconnect before
  the transport is destroyed and exactly once) has no host: Whale's net layer has
  no transport teardown and no connect/disconnect broadcast -
  `engine/net/src/connection/NetHandshake.cpp` is a state machine over
  `BitReader`/`BitWriter` with no sockets, and `AutomationServer.cpp`'s only
  deadline (`:502`, `:697`) closes the connection itself.
- UE `90b5aaac61b4` (fix `TransferBoneWeights` out-of-bounds writes and count the
  matches over the whole mesh when inpainting to a vertex subset) has no host:
  Whale has no bone-weight transfer/inpaint operation; the skin influences it
  stores are read and range-checked only
  (`engine/asset/src/StrataFormat.cpp:654-657`, `:868-870`).
- UE `eb0e0622ef81` (animation attribute storage typed per entry, heap-allocating
  attribute types) has no host: Whale has no animation attribute container, and
  `particles::ScalarCurve` is a module LUT rather than a pose channel.

The `~7200..~6900`
slice was also surveyed under the stated bar. It is the slice that produced the
root-motion port below (`63e459cebfd7`); the remaining candidates were rejected
with reasons recorded here:

- UE `6e969f204f89` (a blend layer with a missing base blends over the reference
  pose, and a missing layer leaves the base to pass through) is rejected:
  `AnimationGraph::add_layered` refuses an out-of-range base or layer at
  construction (`engine/animation/src/Graph.cpp:104-106`), so a layered node
  cannot exist with a missing input, and the evaluate-time guard
  (`Graph.cpp:522-536`) already falls back to the bind pose.
- UE `8855000cf0d5`, `eb0e0622ef81` and `71c4af1cf4ab` repeat the candidates
  already settled above; they were not re-derived.
- The 1102 commits between the last mined base and the fetched the reference tree tip
  (`b7573b50`..`b8af9f40`) were surveyed as well. They are build, editor,
  scripting and legacy-emitter-conversion work; the runtime ones that do name a
  Whale host were checked and are already satisfied - for example the enhanced
  input rule of `c383ed0ceb62` (look a listener's action instance up again after
  a delegate can rebuild the mappings) has no host because Whale's
  `engine/input` has no action instances or input-component delegates, and the
  cost of the RVT fix `c6a800fdb330` (take the absolute scale and clamp the
  power-of-two round-up to at least 1) is already paid wherever Whale rounds up
  (`engine/ember/src/GpuParticle.cpp:815` returns 1 for any value below 2, and
  every call site either early-returns at `count <= 1` or passes
  `std::max(1u, count)`).

Ports landed while mining those slices:

- UE `63e459cebfd7` -> `Player::accumulate_root_motion` now extracts the motion
  the clip clock actually travelled: the raw advanced time is handed to the
  extraction, each extracted range stays inside the track, the whole loops a
  frame crosses are folded in as repeats of one loop instead of being dropped,
  and a clock running backwards is a backward extraction rather than a forward
  wrap (`engine/animation/src/Player.cpp`, test in
  `tests/unit/animation/test_animation.cpp`).
- UE `6f0002dc9fdf` -> `whale::anim::rotation_of` orthonormalizes a skewed
  rotation basis before `quat_from_matrix` reads it, because normalizing the
  resulting quaternion hides the scale instead of undoing the skew
  (`engine/animation/src/Ik.cpp`, test in `test_animation.cpp`).

The `~7800..~7500`
slice (Oct 20-21, 2026, 300 commits) was surveyed and yielded no port under the
stated bar. Its nearest candidates are propositions Whale already satisfies or has
no host for, recorded here with the code that settles them:

- UE `ff864bafb78c` (exclude every reflection-capture shape, not only the sphere
  variant, from scene-capture actor annotations) is editor-toolset work: Whale has
  no reflection-capture actor classes or annotation list, and
  `engine/scene` has no equivalent exclusion table.
- UE `4b3e52f6b647` (push an entity's world transform into the rig module each
  tick so world-space rig nodes work on entities with no scene component) has no
  Whale instance: `engine/animation`'s ControlRig works on model-space poses and
  the scene's `AnimationSystem` drives root motion through `Player`, with no
  entity-hosted rig module to feed a world transform into.
- UE `92176301307a` (mixer layer, section and decoration outliner rows each keep
  their own identifier) is Sequencer editor MVVM state: Whale's
  `engine/editor/src/Sequencer.cpp` is a runtime clock with no outliner rows and no
  saved expansion or selection keyed by row path.
- UE `3a26b67b165f` (a landscape layer contribution visualiser clamping anything
  above 0.65) and `94d5c56f83a6` (multi-line material editor tooltips) are editor
  widgets Whale does not have in those shapes.
- The rest of the slice is build-tooling, cloud-storage, packaging and the
  scripting-language runtime with no Whale subsystem behind it.

The `~8100..~7800`
slice (Oct 20, 2026, 300 commits) was surveyed and yielded no port under the stated
bar. Its nearest candidate, UE `6f9dcb298345` (clamp the `ACos` argument so an
out-of-range cosine from float rounding cannot produce NaN), is already satisfied
everywhere in Whale: every `std::acos(dot(...))` site clamps its argument or a
near-+/-1 eager-out covers it - `engine/animation/src/Ik.cpp:213`, `:380`, `:680`,
`engine/animation/src/FootPlacement.cpp:294`,
`engine/sprout/src/Nodes.cpp:196`,
`engine/renderer/src/GpuSprout.cpp:68`,
`engine/ragdoll/src/RagdollProfile.cpp:99` (see the clamped cosine at `:98`),
`engine/renderer/src/ScreenSpaceSsr.cpp:228`,
`engine/renderer/cull/CascadeCache.cpp:18`,
`engine/renderer/src/LightFunction.cpp:81`. The rest of the slice is Dataflow
scripting, StateTree, Character edit-tool locking and build/packaging work with no
Whale subsystem behind it.

The `~8400..~8100`
slice (Oct 18, 2026, 300 commits) was surveyed and yielded no port under the stated
bar. Its nearest candidates are propositions Whale already satisfies or has no host
for, recorded here with the code that settles them:

- UE `91ade72719f1` (only bind a data interface's source-actor `OnEndPlay` when the
  source actor is in a game world) has no Whale instance: `engine/particles` and
  `engine/ember` hold no soft actor references, so there is no serialized delegate
  binding that could leak into a cooked package.
- UE `3ae5ecb36357` (Python access to rebuilding existing brush volumes) is
  editor-scripting work with no Whale analogue in `engine/editor`.
- The rest of the slice is UI-toolkit header moves, media and particle-editor tooling,
  build/packaging work and the scripting-language runtime, with no Whale subsystem
  behind it.

The `~8700..~8400`
slice (Oct 16, 2026, 300 commits) was surveyed and yielded no port under the stated
bar. Its nearest candidate, UE `6ec60f8035c0` (a built query with non-finite values
from NaN or infinite pose-history / trajectory inputs is flagged and invalidated
instead of being ranked), WAS closed: `build_motion_query` now refuses to return
such a query (`MotionQuery::valid = false` and a reason through the existing error
string), so neither `MotionMatcher::update` nor the motion editor can search with it.
The rest of the slice is standard-library/atomic specialisations, localization
automation, build/packaging work and editor tooling with no Whale subsystem behind
it; its audio/StateTree/Mover candidates are single-line hygiene fixes or subsystems
Whale does not have.

The `~9000..~8700`
slice (Oct 14, 2026, 300 commits) was surveyed and yielded one port under the stated
bar. The port: UE `0ffde30cf5f8` (an audio output watchdog monitoring the mixer
render callback for stalls, silent output and device loss, reported as one event with
a failure reason), landed as `report_audio_device_health` /
`report_audio_device_loss` / `poll_audio_device_health` in
`engine/audio/src/AudioDevice.cpp`, with five cases in
`tests/unit/audio/test_audio_device_loss.cpp`. The rest of the slice's candidates are
propositions Whale already satisfies or has no host for:

- UE `9f3aa55a8165` (limit ambient lighting volumes per pixel by visiting highest
  priority first and stopping at the limit) is already what
  `engine/renderer/src/AmbientVolume.cpp` does: the candidate list is sorted
  priority-descending (`:246-257`) and the per-voxel list stops at
  `out.max_per_voxel` (`:312`), so a lower-priority volume is skipped at the cap.
- The rest is GPU voxel/ray-tracing work, Subsonic/MetaSound authoring, Mover tick phases,
  platform/preview-platform shader stats and packaging work with no Whale subsystem
  behind it.

The `~11700..~11400`
slice (Sep 28, 2026, 300 commits) was surveyed and yielded one port under the stated
bar, recorded in the internal port log: `eaf27ee52d33`'s "no cost when nothing
splats" rule, applied to the mesh-SDF dirty-volume recoke - a recoke whose source has
not moved since the last build recomputes 0 voxels and uploads 0 bytes (measured). The
slice's other candidates are propositions Whale already satisfies or has no host for,
recorded here with the code that settles them:

- The PoseSearchDatabase PCA determinism commit (`9e1f22e2a88f`, a summation order
  independent of CPU cache size) has no Whale host: `engine/animation`'s motion
  database stores resolved poses, not PCA features, so there is no covariance
  accumulation whose order could drift.
- The `658e0574b97f` froxel-grid rename (clip-space position, not NDC) and the froxel
  OIT commits have no Whale host: Whale has no froxel volume, as recorded in the
  renderer gap above.
- The UAF create-time CallFunction fix (`b11754d8d0d8`), the AnimMixer
  reference-pose start (`9452ffa4e277` in the adjacent slice) and the
  scene-graph mesh snapshot consumer-count fix (`db8cd5319916`) have no Whale host:
  `engine/animation` has no create-time node call site or keyframe mixer, and
  `engine/ecs` has no blueprint reinstancing to rebalance.
- The build/cook/determinism commits (`d7469df4c298` deferred construction scripts,
  `3591c15010a4` actor naming, `6afe8a882ac2` overlap-query ordering) have no Whale
  host: Whale's cooker has no construction-script replay to order.
- The UBA/Horde/switchboard/python-toolset commits and the editor UI fixes have no
  runtime host here.

The `~11400..~11100`
slice (Sep 29, 2026, 300 commits) was surveyed and yielded one port under the stated
bar, recorded in the internal port log: `7bf300ad886c` ("[Audio Render
Scheduler] ... Add a new fuzz test to check the contract precisely in randomly
generated graphs"), which now exists as
`audio_graph_voice_churn_fuzz_matches_the_documented_contract` - a seeded random
walk over `GraphRuntime`'s voice contract plus a clause-by-clause hot-reload check
(measured: a surviving voice's 2048 output words are unchanged by a reload to a
30 dB louder program, while a voice played afterwards sees it). Everything else in
the slice was recorded as negative with the code that settles it:

- The MetaSound/CAT audio commits (`169b50a6f314` pooled buffer tables with a
  generational id, `c6cf5fae9144` bus sends through weak references) have no Whale
  host: `engine/audio`'s buses are a fixed-size `AudioBusGraph` and its convolution
  engine owns two fixed response slots, so neither a buffer-table pool nor weak bus
  references exist to model.
- The `TmvMedia`/`ImgMedia` frame-cancellation fix (`05b10c7b11a9`) has no Whale
  instance: Whale's streaming IR path already discards a failed decode through its
  generation guard (`audio_ir_stream_generation_guard_failed_decode_is_discarded`).
- The FastGeo/HWRT/MassEngine render-state fixes (`9cd6cc0a8908`, `6059903f8e09`,
  `b3c93f43b2d4`) have no Whale host: Whale has no scene proxy/render-state
  registration lifecycle to invaliATE.
- The material-translator, painter, sequencer, TakeRecorder, control-rig, UAF trait
  and state-tree commits have no runtime host here (`engine/material` compiles a
  graph but has no node-preview or transaction machinery).
- The Iris/net, cook/DLC, build tool and UEFN tooling commits have no Whale host.

The `~11100..~10800`
slice (Oct 1, 2026, 300 commits) was surveyed and yielded one port under the stated
bar, recorded in the internal port log: `7bc8c788cfdc` ("Composure: Add
Invert Alpha to the Translucency pass"), which now exists as
`StrataSwOitConfig::invert_alpha` on both OIT permutations (measured: alpha 153 ->
102 with RGB byte-identical, and the CPU oracle agreeing on the inverted result).
The slice also surfaced two host bugs that are now fixed: the OIT resolve
configuration setter was unreachable for the exact-ordering permutation, and the
effect-shader compile rules omitted the `.glsl` includes their sources read, so an
include edit left a stale SPIR-V on disk with no rebuild trigger (the most likely
mechanism behind the intermittent GPU divergence recorded above). Everything else
in the slice was recorded as negative with the code that settles it:

- The particle-ribbon UV remap (`e72b57da2db4`), the volumetric-translucency
  energy clamp (`87065ebf895b`), the UAF/AnimMixer reference-pose start
  (`9452ffa4e277`), the UAF retargeting/bindable fixes, and the mesh-description
  tangent fallback (`5f9d1e582480`) have no Whale host or are already satisfied:
  `engine/ember`'s ribbons carry no per-particle V range override, `engine/asset`'s
  `generate_missing_tangents()` already falls back to per-vertex averaged tangents
  with an orthogonal fallback for a degenerate UV determinant, and
  `engine/animation` has no reference-pose keyframe mixer.
- The EntityFramework scene-graph light bounds fixes (`7f4af3a5d347`) have no Whale
  instance: `engine/game`'s bounds are per-mesh-instance AABBs with no light
  component bounds, and `math/AABB.h` provides the transform helper they would use.
- The build/cook/determinism commits (`82ba2e5a6972`, `8b76f425bd8d`,
  `ec2d7192ce76`, `5f9d1e582480`'s neighbour CLs) have no Whale host: Whale's cooker
  has no construction-script-derived instance data to invalidate.
- The tool/UBA/Horde/Gauntlet/Python-bridge commits have no runtime host here.

The `~10800..~10500`
slice (Oct 2, 2026, 300 commits) was surveyed and yielded no new port under the stated
bar; the behavioural work this round closed the OIT split recorded above instead.
The slice's nearest candidates are propositions Whale already satisfies or has no host
for, recorded here with the code that settles them:

- The Cloth/Mover/Vehicle rigid-body-solver contact commits (`cda2ab79ff28` resim
  raycast cache, `20f3192e4b6e`, `dc5169d4b3c8`, `7c340dd7a40f`, `5303d5e46490`
  fixed-dt) have no Whale host: `engine/physics` is a pinned-Jolt wrapper - its
  vehicle springs, contact manifolds and mesh contact generation live in Jolt, not
  Whale, so an upstream solver-side fix has nothing to mirror.
- The audio-modulation, movie-scene, sequencer, dataflow, procedural-content,
  state-tree, script-toolset and Python-toolset commits have no Whale host:
  `engine/audio`'s modulation is the fixed-voice `Cadence` envelope, not MetaSound
  control buses, and `engine/ui` has no sequencer/track or node-graph machinery.
- The cook/cooker/incremental-cook commits (`cb812c2e8ff0`, `467bb4730d58`,
  `2e1c5832f9a2`, `5c78526567c3`) have no Whale host: Whale's cooker produces
  deterministic assets with no incremental manifest to repair.
- The Vulkan/Metal/D3D12 RHI commits (`c0922921ecc5` pooled frees, `b8b5c52aadfc`
  RHI validation, `7cc9b3792b08` PSO precache) have no Whale instance: its backend is
  a software-RHI abstraction with one Vulkan path and no resource pool lock.
- The async/threading commits (`edeb8af7a67e` DDC OnComplete lifetime, `8b4374d86533`
  volatile-to-atomic queue fix, `5e9fa6717423` volatile in render asset updates) have
  no Whale instance: Whale's asset streaming, virtual-texture atlas and queues run on
  one thread per pass.

The `~10500..~10200`
slice (Oct 5, 2026, 300 commits) was surveyed and yielded one port under the stated
bar, recorded in the internal port log: `eaf27ee52d33`
("a mesh translucency commit: front layer, editor selection and picking, and no
AVBOIT cost when nothing splats"), whose *gate* half now exists in
`StrataSwPass::record()` and `readback()` as a counted splat-side test mirrored on
both the accumulation and the resolve side (measured: 0 dispatches for an empty
scene, output byte-identical to the CPU oracle; 2 dispatches and 64 fragments for one
quad). Its froxel-half and the front-layer replay have no Whale host. Everything
else in the slice was recorded as negative with the code that settles it:

- The particles/SubUV, motion-warping, ControlRig, StateTree, movie-scene,
  script-compiler, MetaSound graph, widget/focus and toolset commits have no Whale
  host: Whale's GPU emitters carry no sub-image flipbook (`engine/ember`'s sprite
  stage is a single quad per particle), `engine/animation` has no warping notification
  tracks or rig constraints, the audio engine is a mixer/convolution rather than a node
  graph, and `engine/ui` has no focus-restoration or nested-reveal machinery.
- The Mac/iOS, Metal and D3D12 commits (LTO, autorelease pools, residency trackers,
  typed buffer views, profile-check changes) have no Whale instance: Whale's backend
  is its own software-RHI abstraction over one Vulkan path.
- The cook/cooker/incremental-cook determinism commits (soft object paths, GUIDs,
  CustomObjectVersions, metadata directory lookup) have no Whale host: `engine/asset`
  cooks deterministic assets but has no incremental-cook manifest to repair.
- The async/threading commits (TSAN races in the virtual-texture system, UBA/Horde
  build agents, Zen loader shutdown) have no Whale instance: its virtual-texture
  atlas and asset streaming run on one thread per pass.

The `~10200..~9900`
slice (Oct 7, 2026, 300 commits) was surveyed and yielded one port under the stated
bar, recorded in the internal port log: `9c3440bcbf48`
("[Nav] add vertical height tolerance in path string pulling"), which now exists as
`NavPathQuerySettings::height_tolerance` plus a host-side vertical funnel over
Detour's all-crossings output. Everything else in the slice was recorded as negative
with the code that settles it:

- The six SequencerScripting hardening commits (`4b231acae3be`,
  `d8143f680e20`, `25593ad2292c`, `471435a982eb`, `8cec45e3fe8b`,
  `ca6466aa2a22` - stale handles, null dereferences, binding validation) have no
  Whale host: `engine/scene`'s serialization has no sequence/track binding model.
- UE `631aa671c920` (routing a new script-language sight sense through AI
  perception) has no Whale instance: `engine/ai` has no vision/perception
  component; its EQS queries take a `NavMesh*` and nothing else.
- UE `5e259b86954d` / `c9eab5091900` (mesh-description bulk data outliving its
  owning mesh) have no Whale instance: `engine/asset`'s cooked meshes are
  value-owned by the asset record, not shared bulk data.
- UE `8bb6bd4115f4` / `74b60d08c2aa` / `37964ad3bb19` (ControlRig constrained
  controls, angle limits, anim layers) have no Whale host: `engine/animation` has no
  rig/constraint stack - its constraints live in `engine/cloth`'s XPBD distance and
  bend solver, which is a different algorithm family.
- UE `1399d8cd05a0` (significance-ranked coverage releasing tiles) and
  `1c290c55cbb8` / `4d122d890208` / `d375248e79af` (headless-editor and null-RHI
  shutdown) have no Whale instance: the software RHI here is a Vulkan device, and
  Whale's tile pool is the navmesh's own `set_tile_loaded` path.
- The rest is Mac/iOS tooling, build-agent orchestration, the movie render
  pipeline, procedural-content and dataflow editors, colour management, a
  third-party video codec and script-compiler work, none of which have a runtime
  host here.

The `~9600..~9300`
slice (Oct 9, 2026, 300 commits) was surveyed and yielded no port under the stated
bar. Its nearest candidates are propositions Whale already satisfies or has no host
for, recorded here with the code that settles them:

- UE `abbc06bf8f1f` (a flow-grid moved at integer cell offsets avoids the
  interpolation border when injecting river flow velocity) has no Whale instance:
  `engine/renderer`'s fluid path has no flow-force grid to inject into.
- UE `7a7bbc45630f` (keep a manifold point's accumulated friction impulse when its
  net normal impulse is zero) has no Whale instance: `engine/physics`'s solver does
  not accumulate per-manifold-point friction impulses in that shape.
- UE `31cfe5b53643` (a specialization-constant assert when the device does not
  support them), `4a65fd73126c` (write the crash report on Mac build machines) and
  the static-analysis / shader-permutation hygiene fixes are either hostless in
  Whale or already satisfied by the software-RHI device's existing guards.
- The rest is Dataflow tooling, script toolset init order and Redis analyzer
  warnings, none of which have a runtime host here.

The `~7500..~7200`
slice was surveyed and yielded no port under the stated bar. Its nearest
candidates are propositions Whale already satisfies or has no host for,
recorded here with the code that settles them:

- UE `41ab2e5e7a06`-style singular-transform guards are already what the
  mesh-SDF upload does (`engine/renderer/ember/Ember.cpp` refuses an emitter
  whose inverse matrix is singular or non-finite before the volume is packed).
- UE `0fb64ec43909` (avoid a heap copy of memory-mapped compressed audio data)
  is a transport-shape optimisation with no Whale analogue: `engine/audio` reads
  whole WAV/OGG buffers that are already owned by the decoded mix.
- The UI, settings, scripting-material and Capture-Manager candidates in this
  slice describe subsystems Whale does not have in those shapes.

The `~6300..~6000`
slice was surveyed and yielded no closable behavior under the stated bar. Its
nearest candidates are propositions Whale already satisfies or has no host for,
recorded here with the code that settles them:

- UE `75b7e5aca99a` (no NaN from the loudness/level getters on silence) is
  already enforced in `engine/audio/src/LoudnessMonitor.cpp`: every getter
  returns -120.0f on a zero count (`:305`, `:316`),
  `loudness_power_to_lufs` maps a non-positive power to -120.0f instead of
  `log10(0)`, and `mean_power` guards `count == 0`.
- UE `91894d1b1e17` (an opt-in flag so an Alpha of zero passes curves through
  untouched instead of merging them in at 0.0) has no host: Whale's pose carries
  bone TRS and has no per-curve channel, so there is no curve union to change the
  starting value of. `particles::ScalarCurve` is a module LUT, not a pose
  channel.
- UE `95dbd1ab87e8` (a per-frame flag stored where a later renderer in a batched
  update cannot see it) has no Whale instance: Whale has no renderer batching
  that reads a previous view's flags, and `ember::MeshSdf` volumes are uploaded
  once per emitter rather than per view.
- UE `9be3d85016fb` (a retarget operation using a stale pose) and
  `a119a6507667` / `35e81a9eaae6` (per-tick queue ordering for state stream
  consumers) describe subsystems Whale does not have in those shapes.

The `~5400..~5100`
slice was surveyed and yielded no closable behavior under the stated bar. Its
nearest candidates are propositions Whale already satisfies or has no host for,
recorded here with the code that settles them:

- UE `74864ba826fd` (a world-transform read must re-evaluate the current time
  instead of reading the last sampled frame) is already what `SequencePlayer`
  does: `camera_pose()` (`engine/editor/src/Sequence.cpp:628`) reads the entity
  the current `camera_cut_` names, `camera_cut_` is rebuilt by `evaluate_camera()`
  from `tick_` itself (`Sequence.cpp:766`), and there is no shortcut that reads
  the scene without evaluating.
- UE `4a2a40fce6d3` (do not warn about mismatching additive types when either
  animation is null) has no Whale instance:
  `engine/editor/src/AnimGraphDocumentValidate.cpp` only reports a missing
  Base/Additive input edge (`:243-248`) and an additive alpha outside [0, 1], and
  never compares additive *types*.
- UE `96dc373aaa5b` (export geometry against the indirect draw count so
  GPU-culled instances are excluded) has no host: `EmberPass` fills its indirect
  arguments on the device and consumes them with `draw_indirect`
  (`engine/renderer/ember/Ember.cpp:1400`); nothing exports a fixed-capacity
  geometry list.
- UE `5fa4801558eb` (re-evaluate a create gate on render-state invalidation) and
  `ae4788cf1c0d` (a toolset GetEntityBounds accessor) describe subsystems Whale
  does not have (Mass primitive passes, an editor toolset subsystem).

The `~4200..~3900`
slice was surveyed and yielded no closable behavior under the stated bar. Its
nearest candidates are propositions Whale already satisfies, recorded here with
the code that satisfies them so the next survey does not re-derive them:

- UE `4a7d3464beb3` (a WAV whose header has no channels or a zero sample rate
  must fail the import rather than crash) is already enforced in
  `engine/asset/src/Wav.cpp`: the reader rejects `channels == 0`, `channels > 8`,
  `sample_rate == 0` and `sample_rate > 384000` through the same
  `WavLoadError` path the other unusable-header cases use, and
  `total_frames == 0` is rejected before the decode allocates.
- UE `26f8093906c2` (never use a data value as a flag when that value can
  legitimately be zero) has no Whale instance in the two places it would bite:
  `AnimGraphDocument` ids start at `next_id_ = 1` and
  `AnimGraphDocumentJson.cpp` raises the counter to `maximum_id + 1` on load, so
  `input_source()` returning 0 for "unlinked" can never collide with a real node;
  and `whale::Entity` packs index plus generation, so index 0 is a live handle and
  `kInvalidEntity = 0` is never produced by `Registry::create()`.
- UE `8e749930895c` (a capsule's half-height convention must include the radius,
  or a short capsule queries the wrong volume) is already the documented one:
  `CapsuleTransform::half_height` is the cylinder half height,
  `center() = feet + axis * (half_height + radius)`, and the validator requires
  `radius > 0` and `half_height >= 0`.
- UE `98246feefaf9` (bounds-check arithmetic must not wrap before the multiply)
  is already wide in both cooked-asset readers: `range_ok(u64, u64, u64, u64)` in
  `MotionDatabase.cpp` and `CookedMesh.cpp`, with the `> size` guard taken before
  any subtraction. The only u32 sums left (`meshlet.vertex_offset + vertex_count`
  in the validation loops) are bounded by those u64 checks first.
- UE `9c9af44cd68a` (bounds in a requested space must include the component's own
  location) is already what `world_pick_bounds()` does: it transforms the local
  box by the full world matrix, rebuilding all eight corners, so the world
  translation and rotation are in the result.
- UE `6eacf86582d2` (an invalid debug-draw segment number) and `cc526a0277ab`
  (drive delta time from swapchain flip feedback) have no host: Whale has no
  DrawDebugLibrary equivalent and no frame pacer that reads flip deadlines.

The `~3300..~3000` slice was surveyed and yielded no closable behavior under the
stated bar. Its nearest candidates are propositions Whale already satisfies,
which is worth recording so the next survey does not re-derive them:

- UE `a4e6561da1cc`'s neighbours in the audio family split the sound-update
  delta from the velocity delta and clamp the rendered-clock delta differently
  (UE `58c66218b4c6`). Whale's mixer advances every voice cursor and every
  smoothed value per *rendered* frame inside `render_block`, and
  `AudioSpatialSource::update` already treats a zero delta as "no step" while
  still resetting an empty occluder list, so the collapse the UE fix addresses
  has no Whale path to travel. The wanted play rate itself was the gap, and
  that is the port indexed for `a4e6561da1cc`.
- UE `4f65d3c04d66` (DetourCrowd) fixes an index bound of `>` where `>=` is
  meant, a stale off-mesh animation left in a reused slot, and a
  `findNearestPoly` output the caller must pre-fill. Whale's
  `engine/navigation` already bounds a slot index before use in
  `Crowd::Impl::resolve`, pre-fills `nearest` with the queried position in
  `Crowd::Impl::project`, clears `target`/`has_target`/`detour_index` and bumps
  the generation in `release_slot`, and clamps the capacity to 65535 so a
  Detour sentinel index cannot be handed out.
- UE `29b6b333710c` (NavigationSystem) iterates a per-poly side array by the
  total polygon count instead of the ground count, and adds a child to a
  parent's handle map without replacing the entry the handle already owns.
  Whale's navmesh iterates `rcPolyMesh::npolys` over arrays of that same size,
  and `Hierarchy::attach` unlinks a re-parented child from its previous parent
  before appending it, so neither condition exists here.
- UE `f4aae1f3d306` (automation execution info) and `6aa2449367df` (device
  enumeration always calling back) describe an entry accumulator and a device
  query Whale's automation server and `IAudioDevice` do not expose; Whale's
  device-loss notification is deliberately a one-flag poll whose callback
  never reopens anything, recorded as a deviation rather than ported.

The `~900..~600`
slice yielded PlayCheck loss attribution (UE `61126d6d54bc`), ported as opt-in
loss diagnostics on the shipped `whale_video` CLI. The `~1200..~900` slice had
no closable behavior (best near-miss adds an editing-scope root Whale does not
have); the same slice was then mined directly and yielded per-channel WAV
speakers from the channel mask (UE `58cd1d26f7f3`). The `~1800..~1500` slice was
mined and had no closable behavior: the nearest candidates either already exist
in Whale in some form (the CPU morph-buffer first-update guard landed with
`0e9d9e4a7a8c`; the escaped-quote parsing fix is already correct in
`MaterialGraph::tokenize_line`) or need subsystems Whale does not have
(data-driven cvars, MIR material translation, VerseVM frame allocation, ISM
pools, AsyncFallingMode step refunds). The `~2100..~1800` slice was mined and had
no closable behavior either: its nearest candidates were either single-line
test-only fixes with no Whale host (Sound Wave thumbnail compile-finish,
GeometryCore per-triangle tangent fallback, Persona undo/redo ensure),
editor-server/delegate additions Whale has no analogue for (`OnPreLoadWorldPackage`,
asset reference filters), or families already excluded (solver cvars, Mover
transition refunds, deformer-graph buffer pools, Mass/NavLink, the scripting
language runtime). The remaining
gaps listed above need authored measured-HRIR data, a fragment-list/exact-ordering
GPU OIT permutation, a dirty-volume recook path, and RT-capable hardware
respectively; none can be closed by a scoped CPU port.

## Cinematic and video export

- `tools/video` (`whale_video`) authors a `.seq` from a small JSON spec, inspects
  it frame by frame at exact Sequencer ticks (24000 ticks/s), and exports a
  numbered PNG sequence plus `manifest.json`, optionally muxing to MP4 with
  external `ffmpeg`. The frame loop is deterministic and graphics-free; real
  scene pixels come from `--render-cmd` (a caller-supplied renderer command with
  `{index}`, `{tick}`, `{time}`, `{out}` substitutions), while the built-in
  gradient/bar frames are explicitly a test placeholder, not a GPU render.
  `ffmpeg` is an external dependency and is not bundled; when absent, `mux()`
  reports an error and the PNG sequence + manifest remain complete. Whale has no
  boolean `Visible` component, so `set_visibility` uses `VisibleTag`/`HiddenTag`
  and a payload that cannot resolve an entity is counted but does not mutate the
  scene. Camera cuts are authored through a camera binding's transform track;
  there are no FOV/DOF keyframes yet. See `video/README.md`.

## Rendering

- **Strata visibility shading covers opaque and alpha-masked meshes, including two-bone skinned
  and world-position-offset items.** `--strata-sw-gbuffer` samples the material table's
  albedo/normal/ORM/alpha maps and writes mesh-path velocity from the previous view-projection
  composed with the previous vertex position, the previous skin palette and the previous WPO
  offset. The GBuffer resolve derives the triangle's deformation gradient from its three deformed
  corners (skin palette + per-corner WPO) and deforms bind-space normals/tangents through it: the
  normal uses the cofactor (inverse-transpose direction), the tangent follows the gradient (equal
  to `pbr.vert`'s `A * t` for a uniform basis), and the imported handedness is kept. A linear WPO
  field therefore bends the normal and tangent exactly over the triangle; a higher-frequency field
  is reduced to its three corner samples. Degenerate and non-finite triangles fall back to the
  per-corner basis, then the normalized bind direction. Static triangles keep their recorded bytes
  byte-for-byte, and a constant WPO is a translation with no gradient. `B = cross(N, T) * w` is the
  same orthonormal tangent reconstruction `pbr.frag` uses, so a strongly sheared basis is an
  orthonormalized frame rather than the exact transformed bitangent; the normal channel is the
  correct inverse-transpose direction. The palette table is capped at 64 × 128 bones. The page
  format now has an optional joint stream, but the software visibility bridge still emits static
  page triangles and does not consume it; its skinned records come from the bind-pose vertex
  stream as before. v2 consumes the page skin stream in the software visibility bridge: skinned
   pages emit bind-space triangles with per-corner influences and
   `kStrataSwTriangleSkinned`, reported as `skinned_triangles`. Provenance: no
   `resources/` file was read — the page format already documented the stream.
   `strata_sw_geometry_pages_consume_skin_stream` verifies weights and bind-space
   positions; existing Strata suites stay green (53/5/8). Transparent and
   bindless-only materials still keep the flat path. v2 extends the selection
  contract with `bindless_page_pipeline_ready` (default false): bindless items
  can take the page path once a bindless permutation is compiled, verified by
  `strata_forward_page_draw_capability_matrix`. v2 also adds the deferred page +
  bindless-fragment pipeline creation (set 3 array, set 7 pool) in the sample;
  that stage is not exercised by the tested sample configuration yet, so the
  path is compiled but not runtime-verified. Enabling the flag combination
  (`--bindless --strata-geometry-pages --deferred`) did reach the stage and
  rendered 2 frames, but crashed during teardown (access violation) — the guard
  root cause found: the new pipeline array was not reset in the sample's explicit
  pre-`device.destroy()` cleanup, so `vkDestroyPipeline` ran on an invalid device.
  Added the reset; `--bindless --strata-geometry-pages --deferred` now runs 2
  frames, routes **56/56 page items through the bindless permutation** (log
  counter) and exits 0. Provenance: no `resources/` file was read; the fix is a
  lifetime/cleanup correction in the sample. Closing:
  v3 closes the visibility-bridge part: the page skin stream is consumed, per-(item,
   corner-set) skin records are opt-in, and a CPU/software transparent compositor
   resolves bindless material indices with blend modes (opaque/masked/translucent)
   and back-to-front source-over. GPU visibility shaders still resolve one nearest
   fragment per pixel — real GPU transparency needs a fragment list/ordering or
   weighted-blended OIT permutation and remains open;
  see `docs/strata-visibility-shading.md` §2.1 and §8 and `docs/strata-geometry-pages.md` §7.
- Strata software-raster remaining limit: the 432-byte skin table is uploaded once per
  positional (skinned/WPO) triangle instead of once per triangle, indexed by a u32 side table
  (one entry per submitted triangle, `0xFFFFFFFF` = static). v2 adds an opt-in
  `per_item_skin_records` mode grouping positional triangles by (cluster, identical
  skin-input payload) into one record; a fully static scene then allocates zero skin/side
  bytes and no dummy. A literal one-record-per-item is UNSAFE (the 432-byte record holds
  per-corner bind positions and the raster writes per-corner clip positions back), so
  different-corner triangles of one item keep separate records — documented deviation.
  `visibility_bytes()` reports the triangle, compact skin and side tables as well as the targets.
  See `docs/strata-visibility-shading.md` §8.
- **Strata geometry pages drive the forward path and the ordinary deferred
  GBuffer.** A skinned item can now take either page path when its product
  carries the page skin stream, the SKINNING page module compiled and the set-1
  binding-5 palette is bound. GPU skin-cache items still keep the flat path
  because the page stage cannot fetch the cache buffers. A virtual-textured
  item pages through the existing VTEX fragment modules: the forward page
  pipeline binds the runtime's set 4, and the deferred page pipeline binds its
  set 2, the same descriptor sets the flat VTEX draws use. VTEX selection also
  requires the page VTEX permutation for the item's static/skinned class and a
  valid runtime descriptor; a missing entry falls back to the flat VTEX draw.
  The deferred path also accepts alpha-masked items once the page alpha
  permutation exists and the alpha material is representable; the static class
  pairs the static page vertex module with the cutout module and the skinned
  class pairs the SKINNING page vertex module with the same cutout module, so
  a skinned cutout needs its own pipeline. A combined ALPHA_MASK+VIRTUAL_TEXTURE
  item keeps the flat path because no combined page module exists.
  Bindless, GPU-skin-cache and toon/lobe/transmission items stay on the flat
   path. v2 adds a transparent-material selection gate (`transparent` +
   `transparent_page_pipeline_ready`, default flat) with a capability-matrix test.
   It also compiles and selects that blended permutation: RHI pipelines carry a
   `blend_attachments` mask (default all four) so a translucent page draw can
   blend only the color target while keeping the GBuffer velocity a straight
   write. The sample opt-in `--strata-transparent-page` builds that pipeline
   (depth test, no depth write, alpha blend on attachment 0), feeds a real
   translucent A/B fixture and draws transparent items after opaque ones,
   back-to-front; it logs 1 transparent page item over two frames and exits 0.
    v2 adds the missing combined-permutation gate: a transparent VTEX item keeps
    the flat VTEX draw unless transparent_vtex_page_pipeline_ready is set
    (mirroring the ALPHA_MASK VTEX gate), forwarded through both selectors.
    The default bindless path routes 0 transparent items. A VTEX item under
   `--umbra` keeps the flat VTEX draw because the
  page VTEX library is compiled against the ordinary shadow receiver. Page
  skinning follows `pbr_skinned.vert`'s single live palette (previous world from
  `prev_model` applied to the current skinned position). v2 compiles an opt-in
  `strata_geometry_prev_palette.vert.spv` permutation (previous-frame palette at
  set 1 binding 7) that mirrors the CPU `prev_skin_palette` velocity path. v2
  v2 wires the full descriptor/sample path: PBR material layouts declare set 1
  binding 7, `Material::update_prev_palette()` fills it, the sample's opt-in
  `--strata-prev-palette` compiles a deferred page pipeline from that vertex
  module and feeds the previous frame's character palette. Verified on a real
  Vulkan device by `gpu_material_prev_palette_descriptor_is_wired` (1/1); the
  sample logs **1 skinned item routed through the prev-palette pipeline** over
  two frames and exits 0, while the default bindless path stays 56/56 with 0
  prev-palette items. The new pipeline array is reset before `device.destroy()`
  (an earlier run crashed at teardown until that was added). Provenance: no
  `resources/` file was copied; the shader permutation is Whale's own.
   Numeric velocity parity is now measured by
   `strata_gpu_prev_palette_page_gbuffer_matches_flat_draw`: a real 64x64 Vulkan
   GBuffer readback over 289 covered pixels gives max velocity error 2.742e-06
   (depth 7.987e-06, normal dot 0.9999999, albedo/material 0). That test uses
   the degenerate case where the previous palette equals the live one, so it
   gates the binding-7 read and velocity formula.
   `strata_gpu_prev_palette_velocity_matches_deformation_oracle` also checks a
   differential case (live palette identity, previous palette translating every
   bone by (0.15, 0.05, 0)) against an analytic oracle: 256 pixels, max velocity
   error 1.863e-04 (about 0.4% relative).
   The raster parity test covers the deferred GBuffer path only: the
  forward page draw uses quantized page vertices, so its pixels differ from the
  flat draw by page quantization. v2 adds a shared bindless page material path
  (runtime-verified: 56/56 items through the permutation) and opt-in
  `StrataBuildOptions::animation_bounds_margin` to expand bind-pose bounds for
  animated meshes. A previous-palette page path and a forward page raster parity
  test remain. See `docs/strata-geometry-pages.md` §5.1, §5.3 and §7.
- **The Strata software visibility page bridge** now decodes page
  positions/normals/UVs **and** the page joint/weight section (v2), emitting
  bind-space skinned triangles with influences; the compact skin table path is
  still caller-supplied. HZB repair also emits page-pool indirect arguments and
  the deferred repair draw uses the page path, verified by
  `strata_geometry_gpu_repair_emits_page_args` (1/1) on a software-RHI device;
  the sample with geometry pages exits 0.
- **Rivet is a temporal upscaler, not a hardware-accelerated reconstruction
  stage.** History rejection is variance/neighbourhood based; there is no
  stochastic accumulation over many frames beyond the documented clamp.
- Rivet clamp mode 0 deliberately keeps the frozen motion-driven `1 -> 2` gamma
  ramp: it ignores `clamp_gamma` and does not intersect the observed min/max.
  Mode 1 does intersect and honours the setting. This preserves the v1 image.
- The closest-occluder path is a gather approximation of a packed/scattered
  reference; the dilated and missing-candidate cases are modelled in the CPU
  oracle and tested, but only on synthetic 3x3 neighbourhoods.
- **Ray-traced shadows/reflections cannot be verified here.** The development
  device advertises `build=false ray_query=false`, so RT tests skip (non-gating).
  Closing: run the RT filter on RT-capable hardware or a software RT ICD.
- The sample Strata A/B fixture re-bakes the visibility projection when the window or render scale changes, but not per frame; a moving camera in that path keeps the triangle records baked at the last upload.
- **SSR temporal accumulation is half-resolution and screen-space only.** It reprojects with the
  GBuffer velocity, clamps to the current 3x3 trace box and blends with a roughness-aware alpha.
  A miss resolves at confidence 0 but keeps the previous persistent history, so the composite never
  blends the fallback over the already-lit scene and a later hit does not restart accumulation; the
  resolve is confidence-weighted so a miss does not tint a neighbouring hit. There is no ray query
  and no spatial denoiser beyond the box clamp. The history ring has three textures indexed by
  `frame_index % 3`, independent of `frames_in_flight`; read/write layout transitions are explicit
  barriers, so a slot is reused at least two submissions later rather than relying on queue order.
  The shader parity test dispatches the accumulator standalone.
  `screen_space_ssr_multiframe_ring_readback` now drives one cached
  `SsrPass` through six real submissions and reads the persistent ring slots
  and the resolve input: the observed 0→1→2→0 mapping, a confidence ramp
  0.501→0.731→0.836→0.884, a miss that resolves at 0 while the persistent slot
  keeps 0.884, and a post-miss hit that resumes at 0.907 are asserted.
  `screen_space_ssr_odd_extent_temporal_camera_readback` adds a 127x97 full /
  64x49 half scene with a yawed per-frame view and an exact reprojection
  velocity field: witness (29,1) moves by (-0.0265, -0.0005) UV, accumulates
  0.5010→0.7305→0.8359, misses to 0 while the persistent slot keeps 0.8359, and
  recovers to 0.8843. Those two scenes remain synthetic. The courtyard's real
  deferred GBuffer is now covered by
  `screen_space_ssr_courtyard_trace_resolve_readback`,
  `screen_space_ssr_courtyard_temporal_readback` and
  `screen_space_ssr_courtyard_hiz_trace_resolve_readback`: the sample records one
  frame's GBuffer inputs, SSR targets and (with `--ssr-hiz`) the exact HZB
  slot it consumed through `--ssr-readback`, and the tests replay
  `trace_ssr_ray()` (416 hits, 0 mismatches, 2.04e-4 max confidence),
  `trace_ssr_ray_hiz()` (368/369 hits, 1 thickness-boundary flip, 1.98e-4
  agreed confidence), `ssr_resolve_gather()` (4.88e-4 colour / 2.44e-4
  confidence) and `ssr_temporal_accumulate()` (about 430 accepted samples, 0
  output/persistent mismatches at a 2e-3 gate) on them. The temporary
  `--ssr-readback-force-linear` diagnostic reports `frame_ready=false` after a
  successful build and reproduces the linear trace exactly on the same GBuffer.
  The 720p capture is byte-identical across five fresh processes in every mode
  of the current tree (see the tooling note below). The multi-frame Hi-Z
  temporal sequence is measured
  on the production courtyard GBuffer (five consecutive frames, see
  `docs/screen-space.md` §9.5), not on a synthetic scene.
- **SSR Hi-Z reuses the Strata depth pyramid and remains a traversal by default; the opt-in
  cone path is a bounded footprint, not a denoised ray-traced reflection.** The optional
  `--ssr-hiz` path walks the shared min/max pyramid (half-resolution mip 0, `(1, 0)` = incomplete
  cell), descends to mip 0 for candidates and sub-samples each level-0 cell before the binary
  refinement. The opt-in `--ssr-cone` path adds an 8x8 depth/normal/velocity tile classifier
  (sky/planar/complex) and a fixed 16-tap cone footprint whose radius grows with distance and
  roughness; planar tiles use a reduced linear budget and complex tiles use the Hi-Z walk when a
  pyramid is bound. There is no random tap, no per-pixel rotation beyond the temporal
  accumulator's R2 jitter, no spatial denoiser and no ray-query path. The classifier is computed
  inline per half pixel rather than through a tile-list dispatch, so it is not the reference
  renderer's indirect-dispatch optimisation. A tap is not individually binary-refined, and a
  nearby surface can win inside the widened thickness band: eight of 32,400 courtyard half texels
  flip on a thickness boundary against the CPU oracle. The build is the
  existing `strata.hzb.build` pass: 2.3 MB per frame slot at 720p (5.5 MB at 1080p), created for
  SSR even when Strata is off, and rebuilt every frame. The traversal is capped at
  `kSsrHzbMaxCells = 128 (v2; default budget 64)`; exhausting the cap is a miss (IBL fallback), not a fallback to the
  linear march. Incomplete cells at silhouettes/sky are refined rather than skipped, so they cost
  more cells than solid interiors. `--ssr-cone` adds a half-resolution RGBA8 classification target
  (0.92 MB at 720p, 2.07 MB at 1080p). The temporal accumulator's contract is unchanged.
  A cached graph binds descriptors once, so `SsrHzbInput::frame_buffer` resolves the ring slot at
  record time and `record_trace()` rebinds binding 7 for the current frame. `SsrHzbInput::frame_ready`
  forces the linear path for a frame whose build failed or whose resolver returned null.
  `screen_space_ssr_hzb_gate_multiframe_readback` reads back the real
  `ssr_reflection` target for a valid-build frame, a `frame_ready=false` frame
  and a null-resolver frame, and the two forced-linear frames are byte-identical
  to a pass with no pyramid bound. `screen_space_ssr_odd_extent_hiz_frame_slot_readback`
  extends this to the odd 127x97 extent over a 64x49 half-resolution pyramid:
  slot A differs from the linear reference in 2,620 texels, resolving slot B
  instead of A changes 16,080 texels, and `frame_ready=false` matches the no-HZB
  pass exactly. `screen_space_ssr_courtyard_hiz_trace_resolve_readback` now
  repeats the check on the courtyard's production 480x270 GBuffer: the dumped
  240x135/8-level pyramid is identical to `strata_hzb_build_cpu()`, the Hi-Z
  trace differs from a forced-linear run on the same GBuffer in 403 half texels
  (51 hit-mask), and the forced `frame_ready=false` run matches
  `trace_ssr_ray()` exactly. `screen_space_ssr_courtyard_hiz_multiframe_readback`
  extends this to five consecutive courtyard frames recorded by
  `--ssr-readback-frames 5` with the sample's deterministic frame-indexed camera
  pan. It observes the Strata HZB ring rotate (slots 1,0,1,0,1 of 2) and the
  temporal ring advance, proves each dumped pyramid is the one the trace
  consumed (the dump equals the same-frame CPU build; swapping in the farthest
  frame's HZB changes the oracle at 6/1/4/6/72 texels), and replays
  `trace_ssr_ray_hiz()` + `ssr_temporal_accumulate()` per frame with zero
  resolve-input/persistent-history mismatches and zero CPU/GPU history-handoff
  mismatches over 32,400 texels. A real miss/recovery witness (110,77) goes
  0.2827 -> resolve 0 / persistent 0.4727 -> 0.6001. The opt-in cone path is covered on the
  courtyard GBuffer by `screen_space_ssr_courtyard_cone_trace_readback` (0 class mismatches,
  408/408 hits, 8 thickness-boundary flips, 2.04e-4 agreed confidence) and at 64x64/32x32 by
  `screen_space_ssr_cone_gpu_cpu_parity` (0 classification and 0 hit mismatches). Remaining limits:
  the cone classifier is per-pixel redundant rather than an indirect tile-list dispatch, the
  footprint taps are not refined and the radius is a distance/roughness heuristic rather than a
  BRDF lobe, the traversal is still a bounded single-ray walk for the centre, the default
  linear/Hi-Z path is unchanged, and the odd 127x97 extent is still synthetic-only.
- The COP guide-velocity guard is folded into packed.consistent; DisocclusionInputs::cop_velocity_rejected is an oracle/test input that TaaCpu cannot produce independently of cop_rejected.
- The CPU raster and CPU resolve compute screen coordinates with algebraically identical but differently rounded expressions; a pixel centre exactly on an edge can be classified differently. The GPU parity tests stay off exact edges.
- Alpha-mask coverage is evaluated in the visibility raster at mip 0 with the shared sampler; minified cutouts can differ from the mesh path's mip selection. The textured raster permutation requires descriptor indexing; without it every material stays opaque.
- RHI capture readback is frame-gated: `Device::capture_texture(..., ReadbackTicket*)` returns a
  token that `wait_readback()` resolves against the producing frame slot's existing graphics
  fence with a bounded timeout, and `Device::read_buffer()` validates the device/buffer ticket
  before mapping. `wait_idle()` is no longer required for captures; see
  `docs/rhi-hardening.md` §6. Remaining limit: `Buffer::read()` itself still performs no
  synchronization, so a raw read after a non-capture GPU write (or before the ticket is `Ok`)
  remains a host/device race that validation cannot see. The editor PIE capture now uses the
  ticket. The game screenshot path still calls `wait_idle()` once at shutdown; the
  AutoExposure debug ring reads a slot that is already retired by construction.
- **Local fog volumes are a bounded v1.** `--local-fog` places five demo ground-mist volumes and
  injects them into the froxel march (record pack, priority/distance sort with head discard,
  CPU five-plane tile culling, per-step start ramp, `pow(fade, 0.82)` radial fade, transmittance
  combination, density clamp, HG phase and emissive). Limits, all documented in
  `docs/local-fog-volumes.md` §5: 16 volumes and 8 per tile by default — v2 adds an opt-in
  `set_high_capacity(true)` raising the CPU caps to the reference's 32 per tile / 256 total —
  v2 also widens the GPU storage buffers in `LocalFogSplatPass` / `VolumetricFogPass`
  (records 16→256, tile words 4608→16896) when the opt-in is set before `create()`;
  the default path keeps the v1 16-record / 4608-word sizes byte-for-byte — with overflow counters;
  a 512-tile CPU culling budget that collapses to one tile on overflow, records
  are plain fp32 instead of the reference's packed float4 slots, culling is CPU-side per frame
  with no HZB, sky lighting is a scalar ambient by default — v2 adds an opt-in SH diffuse lobe
  (`fog_sky_sh_diffuse`, authored coefficients, not a measured sky capture) — rather than spherical harmonics, and the
  isolated full-resolution splat path, half-resolution mobile path, translucent application and
  debug visualisation are not implemented. v2 adds a CPU oracle for the splat path
  (`splat_pixel`, driven by the view's tile list plus a record→source map) with a parity test
  against tile-scoped `evaluate_ray`. A GPU compute shader (`tests/shaders/lfv_splat.comp`) and
  a Vulkan readback parity test now match the CPU analytic integral. The shader reads the tile
  list and composites every volume in a pixel's tile far-to-near, including HG phase, and the
  readback test matches `splat_pixel()` for coverage and in-scattering. v2 adds
  `renderer::LocalFogSplatPass`, a named `lfv.splat` frame-graph compute pass producing an RGBA16F
  target; `gpu_local_fog_frame_graph_splat_pass_matches_cpu` builds and executes that graph and
  verifies the target by readback. The sample now adds the pass when `--local-fog` is on and
  binds its target into `post.tonemap` as an additive local-fog source (with a 1x1 black fallback
  keeping the no-fog path unchanged); `whale_pbr --local-fog` runs with all 31 passes in phase
  order and exits cleanly. When the splat pass is active the sample suppresses the froxel
  injection for the same view, so the two paths cannot double-count. The splat blend is not
  visually calibrated at runtime. v2 adds `calibrate_splat_to_froxel()`: a strided
   CPU comparison of the analytic splat against a froxel-grid approximation (one
   dominant medium sampled per slice) that fits an RGB scale/bias. Provenance: no
   `resources/` file was read — least-squares/MAE fitting and slice quantization
   are generic. Verified by 3 tests: with a 0.8 renderer blend gain the tool
   recovers exactly 1.25 and cuts mean absolute error 0.00307 → 0.00245 (20%,
   down to the slice-quantization floor); at gain 1 the identity candidate
   guarantees no regression. v2 also wires the result into the real shader:
   `LocalFogSplatPass::add_pass(..., calibrated_gain)` packs it into `misc.w` and
   `lfv_splat.comp` multiplies RGB by it while leaving coverage untouched. A
   zero value means "legacy caller" and reproduces the original output, so the
   existing parity and RHI compute tests remain green. GPU readback test with
   gain 0.5 checks RGB halves while alpha is unchanged. The sample still uses
   the default gain 1.0; `--local-fog-calibrate` fits it once at startup. A real
   `whale_pbr --local-fog-calibrate --frames 2` run on the five demo volumes fitted
   gain **3.619** and cut MAE **0.00242 → 0.00065** (−73%), exit 0.
  Because the froxel injection combines the radial and height extinctions through their
  transmittances, a single-mode volume contributes no extinction there (the reference voxel path
  has the same property); the CPU analytic path already handles single-mode volumes.

## Materials

- The closure path shades direct lights per closure but uses aggregate values for
  image-based lighting. Transmission is a thin-sheet tint; `thickness` is carried
  but no volumetric transport exists.
- Slab and closure clearcoat direct-light lobes now derive F0 from an authored IOR, but IBL still
  uses only the aggregate base split-sum terms; neither form prefilters a separate coat reflection.
  The slab coat IOR lives in the packed `LayeredSlabGpu::reserved.x` record and has no
  `.whalescene`/`.whalematerial` authoring path yet (the closure form serializes its per-closure IOR).
- The forward/toon path evaluates the first closure's surface values, not the
  closure table. Closing: a forward closure permutation or an explicit forward
  subset documented per style profile.
- Visage face LOD caps active morph targets at level 0 (48); a set with more
  active shapes reports `budget_limited` and drops the lowest-ranked targets.
  The demo log prints `dropped=` and the panel prints `DROP`; the cap is a hard
  limit, not a streaming scheme.
- The GPU parity probe covers the composed `face_*_lighting` entry points,
  the low-quality eye/hair branches, and a degenerate tangent/light/view case
   that must stay finite. The GPU probe now also covers `face.frag`'s final
   guard: a non-finite colour becomes magenta while a finite colour passes
   through unchanged (`visage_face_gpu_matches_cpu_reference`, two new output
   slots, 1/1).
- Low-quality hair still evaluates the primary strand lobe and the backlit
  term. `secondary = 0` removes only the wider shifted lobe, so it is a lobe
  reduction, not a cheaper BRDF.
- Correctives now run with the selected LOD in the same frame. A frame that
  changes level may run the corrective pass up to `kFaceLodMaxLevels` times to
  reach the fixed point; `FaceMorphFrameStats::lod_settled` records the
  unobserved case where the iteration cap is hit, after which the correctives
  are still re-evaluated at the selected level.

## Terrain

- Async commits are in request-sequence order by default, so a slow provider read at the
  head of the queue delays later commits for that frame. v2 adds opt-in
  `PageStreamConfig::out_of_order_commit`: the ready batch is ordered by decode-completion
  stamp, cancelled/failed placeholders still release their keys, and install validates the
  page hash. A wall-clock harness did not show a reliable gain (decode dominates the short
  window); the deterministic barrier test proves a ready page now installs before the slow
  head finishes.
   Dirty-page write-back is main-thread and caller-budgeted by default. v2 adds
   `AsyncPageSaver`: a bounded queue of encoded page snapshots written by a
   worker thread, with completion records drained on the main thread (the
   caller clears dirty flags there). The provider must accept concurrent writes.
   `terrain_async_page_saver_writes_off_thread_and_reports_completions` (1/1)
   verifies writes, stats and completion draining.
- The filesystem provider layout is one uncompressed file per page key. A continent-scale
  pack needs a container/compression layer behind the same `PageProvider` interface.
- Provider pages live only in the resident set (bounded 128 MiB by default). An LRU-evicted
  page is re-read by default; v2 adds opt-in `PageStreamConfig::encoded_cache_enabled`
  with a bounded L2 of encoded bytes, so an evicted page is served from cache
  (`terrain_async_encoded_cache_avoids_provider_reread`, 1/1, provider read count
  unchanged after eviction).
- A missing page or missing root is silent by design: the sampler uses the nearest resident
   ancestor and an empty provider synthesises a zero-height root. v2 adds
   `PageStreamStats::source_unavailable`, incremented when the provider
  itself has no page (distinct from a decode failure); callers can now report
  the missing source instead of a generic failure. `terrain_async_reports_source_unavailable_separately`
  verifies the distinction.
   LandscapeEditSession snapshots serialize the in-memory page store. A field attached to a
   provider has an empty or synthetic store, so an undo snapshot cannot be restored by
   deserialize() until the editor wires provider-backed editing.
  `copy_resident_page()` so callers can take an owned copy that survives eviction
  (`terrain_copy_resident_page_survives_eviction`, 1/1); concurrent sampling while
  the main thread commits remains unsupported.
- `from_paged_heightfield` clamps negative heights to zero. The editor paint layer
  names now match the renderer splat order, and level-taking page APIs reject
  levels the hierarchy cannot represent.
- `PagedHeightfield::create` and `deserialize` share a 65,536-base-page cap. A
  descriptor whose width/height would exceed it is rejected before the page store
  is materialised; very large worlds need a coarser page resolution rather than a
  continent-sized base level.
- The minimum LOD granularity is one 64-quad page; very large view distances should raise
  page resolution rather than shrink page size.
   LandscapeEditSession snapshots serialize the in-memory page store. A field attached to a
   provider has an empty or synthetic store, so an undo snapshot cannot be restored by
   deserialize() until the editor wires provider-backed editing.

## World streaming

- Cell IO is bounded and budgeted. v2 adds `PreparedScene`: the worker parses a
  cell's scene JSON into an owned DOM and the commit path applies it without
  re-parsing. Component validation and hierarchy setup still run on the main
  thread. v2 adds
  `StreamingConfig::max_commit_entities_per_update`, which caps how many entities streaming may
  create in one update (each one eventually uploads GPU resources). The worker's
  `PreparedScene` reports the exact entity count, so the gate is exact with no cell overshoot,
  and the JSON DOM is parsed only on the worker — commit applies the prepared form without
  re-parsing. The actual GPU upload scheduling is still owned by the asset layer, not by `Mosaic`.
  v2 also reports
  `last_commit_upload_bytes` / `total_upload_bytes`, an off-thread hint (payload +
  entity_count × per-entity estimate) so the asset layer can budget GPU uploads per cell.
   v2 adds `UploadScheduler` (in `whale_core`): a backend-agnostic policy that emits a
   bounded per-frame plan under byte/item budgets with priority, FIFO fairness and
   generation-aware dedup. `StreamingConfig::upload_scheduling` (default off) submits
   each committed cell's hint to it; the caller drains `Mosaic::upload_scheduler().plan()`,
   and `StreamingConfig::upload_sink` drains it each update (returning false retries
    next frame). The owner performs the real GPU uploads and calls `complete(key)`. The scheduler does **not**
   perform GPU calls, and no renderer backend consumes its plan yet — actual upload
   execution is still owned by the asset/render layer for Mosaic cells, but a real
   GPU upload path now consumes the same policy: `VtexResidencyConfig::upload_byte_budget`
   (opt-in) routes virtual-texture page uploads through `UploadScheduler`, bounding
   a frame's real page uploads by bytes as well as count. A first implementation
   re-sorted every pending item each frame (8.8 ms at 10k pending); the shipped
   version keeps a priority heap with lazy deletion and incremental byte totals,
   measured at **4.4 µs/frame** for the same 10k-pending / 8-uploads workload
   (2000x), with 6 scheduler unit tests locking in ordering, fairness and dedup.
- Interest now has a computed coarse PVS: `scene::PvsSolver` answers segment-vs-box
  occluder queries and measured 151.4 ns/query at 64 occluders; a scene owner can
  feed `solver.segment_visible(viewer, entity)` into the per-client predicate.
  `scene::PortalPvs` adds the graph side: deterministic breadth-first walk through
  portals up to a depth budget, producing a per-cell visible set (tested for
  depth 0/1/3 and invalid portals). This is a portal walk with box occluders,
  not a full BSP flood-fill with backface culling. v2 adds `scene::BspPvs`, an
  axis-aligned BSP that partitions cell centres into leaves and floods sibling
  leaves by depth (`bsp_pvs_flood_fill_is_bounded_by_depth`), plus directional
  portal traversal with backface rejection, and those normals can be derived from
  cell geometry via `finalize_from_geometry()` (test overrides wrong authored normals).
  `build_oriented()` now takes arbitrary oriented planes
  (`dot(normal, centre) <= offset`), verified on a diagonal split.
   BSP planes from rendered geometry are still absent, but v2 adds
   `BspPvs::visible_set_directional()`: the split-plane normal stored per
   adjacency edge is re-oriented from the source leaf and a viewer on the far
   side cannot cross it (zero normals stay bidirectional), verified by
   `bsp_pvs_directional_flood_culls_split_back_faces` (1/1).
   v2 adds `ReplicationServer::set_client_pvs()` so a scene-layer visibility
  system can supply a per-client potentially-visible predicate; a null set keeps v1.
  v2 adds a per-client interest
  radius scale (`ReplicationServer::set_client_interest_scale`, clamped to 0.1..4,
  default 1) applied to both the grid query and the single-entity gate, so a
  client can get a different distance LOD without touching the shared settings.
  Two additional tests verify PVS + scale independence between clients and the
  clamp/non-finite rejection of the scale setter (16/16 net-replication tests).
- HLOD is a coarse per-cell proxy or a deterministic merged Group-tier product; it is not a
  material/instancing bake.
- Deterministic commit order is still the default: one slow cell read delays
  later commits for that frame. v2 adds opt-in `StreamingConfig::out_of_order_commit`,
  which applies a ready cell as soon as its read finishes; generation checks in
  `commit()` still reject stale payloads. Measured 1.33x more commits in a 15 ms
  per-frame polling window (16 cells, one slow read, budget 1 commit/update).
- `Mosaic::stats()`/`census()` and the layer toggles use a borrowed `Scene*`;
  `detach_scene()` must be called before destroying the scene.
- Explicit `request_load()` now honors `max_loaded_cells`, and `assign_entity()`
  adds to the resident estimate. The estimate still uses a fixed per-entity cost.
- Committed-cell apply is O(cell) via the additive loader; dirty-cell saves are
  capped per update by `max_saves_per_update`/`max_save_bytes_per_update` but still
  run on the main thread, and a deferred write keeps the cell resident.
- Group-tier proxies use one deterministic merged world-space product per block with a single
  material. v2 adds opt-in `MeshMergeOptions::weld_vertices` (default off, so v1
  products keep their byte-identical arrays and content hashes): vertices collapse
  only when every attribute matches after transformation, so shading/seams are
  unchanged; welded products use a separate hash domain. Measured on 64 grid boxes:
  1536 → 738 vertices (−52%), identical index count, cook time 0.55 → 0.92 ms
  (1.66x, offline only). There is still a v2 RGBA8 atlas merge foundation (build_texture_atlas), and v2 adds an opt-in material/UV consumer: `atlas_group_material` cooks one
   atlas product, remaps merged UVs and binds it to the HLOD bucket. Block-compressed
   sources are supported with block-aligned copies (four-level chain cap); v2 opt-in `authored_group_hlod` adds authored per-group proxies, no GPU
  merge, and a block without retained sources (or one deferred by the per-frame budget) falls back
  to the shared proxy for that frame. Products are cooked into `<content_root>/hlod/groups` at
  runtime; a read-only root cannot build them. Files this builder wrote are removed on eviction or
  pruning; foreign files with the same content address are left alone.
- `NavMesh` deserialization bounds `tile_count` by the bytes remaining in the asset (`>=37` bytes
  per tile) before reserving, so a tiny file cannot claim millions of tiles even when
  `max_tiles`/`max_polys_per_tile` pass the Detour reference-bit check. Single-tile meshes now
  record their Detour tile reference and can be unloaded/reloaded through the same path as tiled
  meshes.

## Networking

- The baseline ring is 32 snapshots (about one second at 30 Hz). A later ack
  forces a full baseline.
- Interest is distance/team/view-cone based. Raycast (line-of-sight) screening
  and per-client send-rate LOD exist as opt-in knobs on `ReplicationServer`
  (`set_interest_occlusion` / `set_send_rate`); both default to off so an
  existing session is byte-identical until it opts in. The trace is entry-only
  (a known entity survives the wall); v2 adds `line_of_sight_samples` so a
  session can sample several heights and treat the entity as visible when any
  ray is clear. The default of one sample keeps the v1 single-height behaviour,
  and each sample is charged to `max_line_of_sight_traces`.
- Quantizers bound position/scale to about ±2,000,000 m and velocity to
  ±127.996 m/s. Health is normalized `u16`.
   Lag compensation covers capsules and, from v2, projectiles represented as
   spheres: `SphereHistory` stores each projectile as a zero-length capsule so
   it reuses the same fixed-size rings, rewind policy and interpolation
   (`test_lagcomp_sphere_history_rewinds_projectiles`, 1/1). Ragdolls and world
   geometry are still not covered. The `CapsuleHistory` constructor takes the
   tick length used for the newest-sample slack (`NetSoak` passes
   `config.tick_seconds`); a caller that records at a different rate must pass
   it explicitly or a request within one tick is reported stale.
- Snapshot chunks are best-effort on the unreliable lane; a lost chunk repairs on
  the next complete snapshot, not on a retransmit.
- `mark_dirty()` is advisory: selection diffs every relevant entity against the
  acked baseline, so the per-client dirty set is not a fast path.
- `SoakConfig::history_ticks` and `command_resend_window` are minimum tick counts;
  the soak raises them to cover the rewind and profile-RTT windows at the
  configured tick rate. The RTT estimate assumes `2 * latency + 30 ms` (the
  channel's maximum reorder delay), not a measured worst case, and a packet cap
  can still bound the resend window.

## Save, replay and determinism

- A `SaveGame` is a progress document (transform, tick, seed, checkpoint,
  content id, settings, and from v4 a `world_state_hash` label). It is not a
  simulator snapshot: restoring one teleports the player and sets the clock, so
  physics bodies, navigation state and animation phases restart from the scene.
  v2 adds the physics piece of a mid-flight snapshot: `PhysicsSnapshot`
  captures every live body (keyed by stable user_data, ordered deterministically)
  and restores transform, velocities, motion type and activation into a world
  (`physics_snapshot_captures_and_restores_body_state`, 1/1). The animation
  clock piece is `AnimationSnapshot` (clip, time, speed, time scale, paused and
  the state-machine runtime), restored via `play_at` with zero fade
  (`animation_snapshot_captures_and_restores_clocks`, 1/1). Navigation state is
  `NavAgent::snapshot()`/`restore()` (path, velocity, waypoint, status);
  `navigation_agent_snapshot_restores_mid_flight` verifies an identical
  remaining trajectory after rewind (1/1). `PhysicsSnapshot` also captures joint
  runtime state (user_data, type, enabled, value, impulses) and restores the
  settable enabled flag (`physics_snapshot_captures_and_restores_joint_state`,
  1/1). Solver-internal caches and constraint impulses (no public setter) remain
  audit-only.
  These pieces are now composed by `game::SimulatorSnapshot`
  (`engine/game/include/whale/game/SimulatorSnapshot.h`): one `capture()`/`restore()`
  call rewinds physics (bodies + joints), animation clocks, navigation state and
  the deterministic RNG stream together, each subsystem opt-in by a nullable
  pointer so absent pieces are left untouched. Three tests verify a complete
  4-subsystem round-trip, absence handling and the empty case (3/3); `simulator_snapshot`
  filter = 3 tests, 0 failures. v5 now embeds the aggregate as an optional
  hex-encoded binary blob in the save JSON (`SaveGame::attach_simulator_snapshot`
  / `extract_simulator_snapshot`), with a versioned `SNAP` codec (magic, FNV-1a
  checksum, bounded counts, non-finite rejection) and a v4→v5 migration that
  keeps progress-only saves snapshot-free. Codec + embedding tests = 7/7;
  `save` filter = 45 tests, 0 failures. `GameApp::save_game` now calls
  `GameWorld::capture_simulator_snapshot()` (physics + joints, player animation,
  navigation; no RNG owned by the world) and attaches it to the v5 document, so
  the sample save carries a resumable state. v2 test
  `game_world_capture_integrates_with_save_game` verifies the world→save→codec
  path. On load, `GameApp` extracts the v5 blob and calls
  `GameWorld::restore_simulator_snapshot()` to resume physics/animation/nav;
  progress-only documents still take the transform-only teleport path.
   `ReplayTape` v2 carries an optional RNG resume word (magic + u64 after
   checkpoints) plus optional per-tick state hashes (`FRH1` section). With
   frame hashes, `verify_replay` compares the state hash at EVERY tick, so a
   divergence is reported at its exact tick rather than the next checkpoint;
   tapes without them keep checkpoint-only verification. Provenance: RNG word
   from upstream-style checkpointing; frame hashes re-derived from the replay
   contract in docs/replay.md. Three core RNG tests plus four replay tape tests
   verify reproducibility, wire round-trips and tick-exact divergence (all 1/1);
   `replay` suite = 29 tests, 0 failures.
- The headless runner records the intent the tick consumed after gameplay
  scripts had their turn. A script that changes between record and playback
  therefore produces a divergence even though the recorder was faithful.
- Nothing captures the *device* input path (mouse deltas are already scaled by
  the action map when they reach a `PlayerIntent`), so a tape cannot reproduce an
  input-settings change that happened in between.

- v2 records an optional input-map revision fingerprint in the replay tape
  (`INP1` trailing section, `ReplayTape::set_input_map_revision`). A verifier can
  compare it against the live `ActionMap::revision()` before replaying, so a
  binding/sensitivity change is rejected instead of producing a false
  divergence; v1 tapes without the section are unaffected. Test
  `replay_tape_input_map_revision_survives_and_detects_change` (1/1). The raw
  device input path (mouse deltas before action-map scaling) is still not
  captured.

## Particles

- Simulation buffers are private to the particle pass; parity is structural
  (shared integer RNG/layouts) plus validation-backed captures, not a full GPU
  readback comparison. The mesh-SDF sampler and push-out do have a device probe
  that includes the shipping `mesh_sdf.glsl`. v2 adds
  `EmberPass::debug_readback_particles()` (dedicated staging buffer,
  immediate submit + read); `gpu_ember_particle_state_readback` verifies a whole
  1000-slot emitter's positions are finite after readback on a software-RHI
  device. Provenance: no `resources/` file was read — buffer copy/readback is
  generic RHI usage.
- Mesh SDF collision is a bounded voxel volume: 64^3 samples per axis at most,
  eight volumes, 8 MiB total. Thin features below the distance band and open
  meshes have no thin-shell guarantee, so a particle can still cross a one-voxel
  wall. v2 adds an opt-in conservative error-bound path (`build_mesh_sdf_checked` /
  `sample_conservative` / `mesh_sdf_push_out` overload): a uniform half-cell-diagonal bound
  guarantees the surface lies within [d−err, d+err], push-out uses d−err so a fast particle
  cannot tunnel through a one-voxel wall, out-of-band voxels return a sentinel, and open meshes
  use unsigned magnitude (no exact inside/outside claim). v3 adds an opt-in flat
  sparse narrow band (`build_mesh_sdf_narrow_band`, allocations O(surface × band),
  never the dense grid) with genuinely per-voxel error bounds (>= the 1-Lipschitz
  half-cell-diagonal, plus density-driven conservative slack) and a push-out
  overload using d−err. Unstored cells return a finite sentinel. This is a flat
  sparse band with nearest-cell sampling, NOT an octree; no GPU build yet.
- Mesh voxelisation has device producers for both shapes behind opt-in flags
  (`EmberSettings::sdf_dense_volume_gpu_build`,
  `EmberSettings::sdf_narrow_band_gpu_build`, shipping modules
  `shaders/glsl/mesh_sdf_{dense,narrow}_build.comp`), plus a dirty-volume recoke so a
  moving or deforming source marks its emitter (`mark_sdf_dirty`) and calls
  `recook_dirty_sdf_volumes()` instead of re-running `set_emitters()` - the particle
  buffers and the emitter block are untouched, and a convex-hull fallback
  (`ember_sdf_convex_from_emitter`) resolves a mesh collider whose volume could not be
  built to its own AABB, and the recoke re-uploads only the ranges that moved
  (measured: 7728 bytes for a 18744-byte resident state). A GPU dirty-volume update
  now exists as well: `EmberPass::update_dense_volume_gpu()` recomputes a
  [dirty_min, dirty_max] sub-box of an existing volume in place, on the device,
  from the sub-box mode of the same shipping module, and the recoke uses it for an
  emitter whose grid is unchanged (a mesh deforming inside a grid sized for its
  whole range of motion; the mesh's own bounds mapped into the grid, plus one
  voxel), falling back to the full rebuild whenever the grid resizes. Measured:
  the recoke rewrote 12 of 4096 words for a plate sliding 1.1 m inside its box,
  with 0 words moved outside the box and 0 words inside it differing from the CPU
  oracle; a direct producer call measured 720 of 4096 voxels with 4 of the 720
  differing by at most 2.98e-08 (the same one-ULP GPU/CPU effect the dense build
  carries) and 0 sign flips. An *empty* recoke now costs nothing (upstream the reference tree
  `eaf27ee52d33`'s "no cost when nothing splats" rule, re-derived): the pass
  snapshots the positions the last build/update used, and a recoke whose source has
  not moved recomputes 0 voxels and uploads 0 bytes while still reporting the emitter
  rebuilt (measured: 0 of 4096 voxels and 0 bytes, resident volume still matching a
  CPU build). Still open on that path: narrowing the dirty box to the triangles that
  moved. The only cheap correct margin is the volume's sentinel distance, and
  `MeshSdf.cpp` sets that to `|voxel_size| * 48 + 1` metres - which for any
  allocatable grid (<= 64 per axis) is larger than the grid itself, so the margin
  exceeds every grid Whale can allocate and the narrowing cannot fire (a tighter
  bound needs per-voxel work, which is the recomputation being avoided). A moved
  recoke therefore still re-voxelises the whole mesh AABB; what is closed is the
  empty case, which needs no margin. Also still open on that path: no convex-hull
  *shape* fallback - the hull is the emitter's AABB.
- GPU narrow-band build (software-RHI, real readbacks) once showed an intermittent
  `gpu.error` mismatch against the CPU oracle (worst 0.029775, distances exact,
  192 failures across the four band tests in one build state). It was bisected and
  is NOT a shader change: the SPIR-V on disk was byte-identical
  (md5 C077DF2C...) across both outcomes, the SPIR-V sources were untouched, the
  appended tests alone did not reproduce it (a no-op test, a link-reference test
  and each new test individually all left the band tests at 0.000000), and it did
  not reproduce in four repeats or a full suite on the rebuilt binary
  (3720/0). Left honest: an unresolved intermittent GPU-test divergence with a
  working hypothesis of uninitialized device-local memory in the test's own
  readback buffers, which the whole-suite run keeps watch on.
- Near-plane handling kills a particle at or behind the camera plane; a particle in front of the
  camera but inside the near plane is pushed out to the near plane and loses its inward normal
  velocity. v2 adds sub-frame CCD on the CPU reference: a particle that was in front of the
  camera at the step start is swept to the near plane (instead of being killed)
  when its integrated position crosses it, counted as `near_clamped`.
  `gpu_particle_near_plane_ccd_prevents_tunneling` verifies the clamp; the
  existing kill-at/behind and inside-plane tests still pass (25/0 GPU-particle).
  v2 mirrors the same sweep in `particles_update.comp` (shader rebuilds clean),
  so the GPU path no longer kills a particle that crossed the near plane in one
  step. `debug_seed_particles()` + `debug_step()` + `debug_readback_particles()`
  give a device-side fixture; `gpu_ember_near_plane_ccd_matches_cpu_reference`
  seeds a crossing particle and verifies the GPU clamps it to the near plane like
  the CPU reference (2/2 GPU-ember tests). Provenance: debug hooks are generic
  RHI buffer copies; no `resources/` file was read.
   `friction` remains the renderer instance override for the effective bounce,
   but v1.1 emitter assets can now author it: the binary format gained a
   minor-version field, older payloads decode with 0, and out-of-range or
   non-finite values are rejected by validation. Round-trip test:
   `format_round_trip_emitter_friction_survives_and_is_bounded` (1/1).
   v2 adds an opt-in opaque sprite permutation: `EmberSettings::opaque_sprites`
   compiles a non-blended sprite pipeline (default stays byte-identical) which
   `record_render` binds for the sprite indirect draw; verified by
   `gpu_ember_opaque_sprite_permutation_is_opt_in` (1/1). Depth write is still
   off because the particle render pass has no depth attachment.
  currently vacuous.
- The 3 ms / 4K target is unmet on the development integrated GPU in a debug
  build; the sort is reported as dispatch count, not per-stage GPU time.
- v2 repurposes the two unused padding words in `GpuCounters` as `killed`/`dropped`;
  `particles_update.comp` increments `killed` at all seven kill sites and
  `particles_spawn.comp` increments `dropped` for invalid emitters. EmberPass
  exposes `debug_read_counters()` and `EmberFrameStats::dropped`; the GPU-ember
  fixture verifies a killed particle registers (2/2 tests). v2 also wires
  per-emitter `sort_mode` and `flags` from `EmberInstance` into the baked
  GPU emitter block (`light_budget` was already wired); `debug_read_emitter_desc()`
  lets the GPU-ember fixture verify the baked values (2/2 tests).
- `ParticleSystem::advance` retains its fixed-step remainder so 0.2 s in one call matches two 0.1 s calls. A backlog larger than `kMaxParticleSubsteps` (32 steps, about 0.53 s) is clamped to that cap; a longer hitch drops the surplus rather than spiralling.

## Destruction and physics

- v2 adds opt-in deterministic slot reuse (`DestructionSystem::set_lowest_free_slot_first`,
  default off keeps the v1 last-freed-first LIFO): destructibles removed and
  recreated in the same order keep their original slot indices instead of
  swapping. Provenance: UE the reference tree commit `585ccbf840` (StateStream lowest
  free id reuse); `destruction_lowest_free_slot_reuse_keeps_handles_stable` (1/1),
  full `destruction` suite 41/0.
- `DestructionSystem::snapshots()` still returns a fresh array by value, but v2 adds
  `snapshots(Array<DebrisSnapshot>&)` so a per-frame consumer can reuse one buffer (the
  by-value overload now delegates to it). `DestructionSyncSystem` still walks every entity.
  The break/fade/fracture queues are now hard-capped at 4096; the oldest event
  is dropped and counted in `dropped_events()`, so a missed drain cannot grow
  memory unbounded.
- Contact ingestion uses `EstimateCollisionResponse`, not the solver impulse:
  the value is exact enough for two bodies and conservative when more than two
  bodies meet. Contacts that persist without a new begin event are invisible to
  this path.
- Two destructibles in one contact pair each receive the full event impulse
  instead of a mass-weighted share, and ingestion is damage-only (the solver
  already applied the physical response). Contact routing now reaches every live
  intact destructible whose user data matches, including duplicate tags.
- `ContactQueue` tracks body/sub-shape pairs and only emits the body-pair exit
  after the last sub-shape contact is gone. `drain()` resets the per-batch event
  index but keeps the active set, so an exit in a later frame still reports the
  cached user data. A consumer must not assume a matching Added event arrived in
  the same drained batch.
- Generated hierarchies are budget-limited: `hierarchy_levels` is reduced until
  the complete family fits the chunk budget, so very deep trees need a larger
  budget or an authored asset.
- Authored hull points build a true `ConvexHullShape`. v2 adds an opt-in
   geometry cache (`DestructionSystem::set_hull_cache_enabled`): identical
   point sets share one registered hull, refcounted until the last owner goes
   away (`destruction_hull_geometry_cache_reuses_identical_point_sets`: 1
   register, 1 hit, released at type zero, 1/1). Default off keeps v1 behavior.
  Point sets over `kMaxFractureHullPoints` (256), non-finite sets, and degenerate/coplanar sets
  use the authored box fallback; there is no decimation or repair. See
  `docs/destruction.md`.

## Animation

- Normalized retargeting needs retained bone names. Hash-only skeletons fall back
  to hierarchy/root mapping; the build report exposes `hierarchy_fallback` and
  `unmapped` for tooling.
- Foot placement can trace the ground through `FootGroundQuery`: the caller owns
  the trace and the layer filter, the animation module applies the slope limit,
  the plant/lock state machine and an optional bounded pelvis tilt. The
  built-in `FootGroundField` knows spheres, boxes, planes and (v2) vertical
  finite cylinders (`add_cylinder`: side wall + caps, closest hit wins; the
  field tests cover cap/side hits and degenerate radius/height rejection); the
  lock is
  a model-space point lock without a plant phase curve, and the pelvis tilt
  does not rebalance the upper body. See
  `docs/animation-ik-retarget.md`.
- The IK retargeter is one owned character per player; ECS/scene binding is
  integration work.
- FABRIK and CCD reject a non-finite target, alpha or tolerance. Motion KD trees
  are validated as an acyclic single-parent tree (all nodes reachable, depth at
  most 128 by default); the query walk also enforces that cap, so a corrupt
  database cannot recurse without bound even if a caller skips `valid()`.

## AI and procedural scattering

- Keystone is a reservation registry, not an interaction system: it has no
  behavior execution, no entrance/approach points, no selection preconditions,
  no persistence, no replication, and no editor surface. Registrations live in
  the process that made them, tags are plain string sets (no tag assets or
  hierarchical matching), and the module is single-threaded by contract (no
  internal locking), matching the reference model's default stance.
- Trellis has no property-binding batches, parameter bags, or external-data
  linking, no linked subtrees or linked assets, no parallel-tree task, no
  editor or serializer, and one transition evaluation per tick (a completion
  transition is not re-consulted in the same tick, so a state that keeps
  completing fires its suppressed transition on the next evaluation).
- Relay is single-threaded by contract (one producer and one consumer per
  lane, no internal locking), ships no interpolation math (targets only),
  has no query systems, tag data, or cross-world routing, never interprets
  component payloads (plain value types with a caller-minted type id), and a
  handle that is dropped without releasing leaks its entity until teardown.
- Blackboard observer dispatch stops after a configurable depth (default
  `kMaxObserverDepth` = 16): `Blackboard::set_max_observer_depth()` clamps to
  [1, 64] and is preserved by copy/move; a mutually recursive pair applies the
  value at the boundary, and the write beyond the cap produces no further
  notification (`ai_blackboard_observer_depth_limit_is_configurable`, 1/1).
- The sprout graph JSON parser rejects nesting deeper than 32 containers. A
  disabled or missing node publishes a deterministic empty value/key, so its
  parent never reads a stale cached cloud; re-enabling it invalidates the
  downstream cache through the content hash.

## Audio

- Occlusion in `AudioSpatialSource` is thickness- and material-aware: the
  traversal length through a primitive becomes an optical depth, a material
  preset adds high-frequency loss per meter and a broadband level loss, and two
  independent one-pole filters smooth the factor and the level loss so a wall
  appearing or leaving the path never steps the gain. The transmission response
  is still one low-pass plus one gain. v2 adds opt-in
  `AudioMixerConfig::occlusion_per_band`: a 3-band spectrum (500 Hz / 4 kHz)
  with depth-dependent mid/high gains, where highs drop further than the single
  LPF path while lows are preserved. Still no diffraction and no multipath. The
  material values remain an un-calibrated preset table by default, but v2 adds
  `AudioSpatialSource::set_occluder_material_info()` so callers with measured
  data can calibrate a preset (non-finite/negative values rejected;
  `reset_occluder_material_overrides()` restores defaults), verified by
  `audio_spatial_occlusion_material_calibration` (1/1).
   Spheres, axis-aligned boxes and (v2) oriented boxes are supported: a box
   `Quat rotation` rotates the listener->source segment into box-local space
   before the slab test (`audio_spatial_occlusion_oriented_box_thickness`, 1/1);
   identity rotation keeps the v1 path byte-identical. The mixer's own
  `AudioPlayParams::occlusion` path stays a plain `[0, 1]` scalar.
- Convolution reverb keeps its impulse response resident. `AudioConvolutionBlend`
  now crossfades between two resident responses under a running signal (equal
  power, latency-aligned, optional energy normalization). v2 adds
  `AudioConvolution::set_impulse_response_file()`, which decodes a WAV through
  `AudioClip` and installs it (with linear resampling and the existing frame cap),
  so an IR no longer has to be authored in memory. v2 also adds `AudioIrStream`,
  which decodes the WAV on a worker thread and publishes it through
  `AudioConvolutionBlend`'s equal-power crossfade — true disk streaming with a
  progressive change is now available. v2 adds `AudioConvolutionStereo`, a 2x2
  IR matrix (LL/LR/RL/RR) built from four ordinary `AudioConvolution` engines, so
  each output can contain both inputs; the audio thread deinterleaves once and
  never allocates. Binaural rendering is *not* absent: `AudioHrtfLite` already
  models ITD, ILD, head-shadow low-pass and pinna cues, is wired into the mixer
  (`AudioPlayParams::hrtf`, `hrtf_voices`) and is covered by
  `audio_hrtf_center_side_and_elevation` / `audio_mixer_hrtf_is_binaural_and_centered`
  plus a 64-voice CPU budget test. **Measured HRIR convolution is still absent**:
  localization remains modeled, not individualised. v2 adds
   `AudioHrtfIr`: a 256-tap synthesized HRIR (Woodworth ITD, ILD, elevation reflection)
   installed into the 2x2 convolution matrix, plus `process_mono()` for a mono source.
   Provenance: no `resources/` file was read — the coefficients come from the generic model
   already used by `AudioHrtfLite`, not measured data. Four tests verify centered equality,
   right-source ITD/ILD, elevation coloration and zero allocations after setup. v2 adds
   `AudioConvolutionStereo::set_response_file()` so a *measured* HRIR dataset can be
   loaded as four WAV channels (LL/LR/RL/RR) with the engine's existing resampling
   and validation; `audio_convolution_stereo_loads_measured_hrir_files` verifies each
   slot's delay/gain and that a failed load clears only that slot. v2 adds
   `AudioHrirDataset`: ingest multiple measured directions (wrapped azimuth +
   elevation) and install the nearest into the 2x2 convolver;
   `audio_hrir_dataset_selects_nearest_direction` verifies centre/right selection.
   v2 closes the ingestion/baking capability with AudioHrirBake
   (model → four mono WAVs per direction → AudioHrirDataset → convolver),
   verified by test_audio_hrir_bake.cpp (3/3). A baked **MODELED** dataset now
   ships at `assets/hrir/model_v1/` (72 directions, 48 kHz, 256-tap 2x2 IRs) and
   loads through `whale::load_hrir_manifest` in `AudioHrirManifest`. The manifest
   declares `"provenance": "modeled"`; the loader rejects `"measured"`,
   `..`/absolute WAV paths and non-finite angles. These coefficients are still
   synthesized from the same directional model rather than measured or
   individualised, and **no third-party HRTF data (SADIE / ResonanceAudio / upstream)
   is redistributed** — upstream's baked-asset commit pattern was consulted read-only.
   The default mixer is unchanged (`AudioHrtfLite`); the dataset is opt-in. IRs are
  capped at one second (48000 frames at 48 kHz), and the two engines double that
  footprint while a fade is in flight. The implementation is CPU-only; the
  Freeverb-style network remains the procedural-room fallback.
- The convolution lane's two-room split was retroactive: the implementation was
  written before `docs/design/audio-convolution-spec.md` existed. The references
  were behavior-only and no code/layout was copied; the deviation is recorded so
  future changes informed by the same sources follow the spec-first order.
   `AudioConvolution::clear_impulse_response()` keeps the partition vectors'
   capacity (about 1.7 MiB for a 1 s IR); v2 adds
   `release_impulse_response_memory()` which clears the IR and shrink-to-fits
   the partition/delay-line buffers back to the post-prepare baseline, while
   keeping the small shared FFT tables (no audio-thread allocation)
   (`audio_convolution_release_memory_reclaims_ir_capacity`, 1/1).
   The cap is 48000 frames, so its duration
  is rate-dependent (0.5 s at 96 kHz) rather than one second at any rate.
- The synth is one oscillator per voice with a global pitch bend. v2 adds
  optional resonance to the per-voice low-pass (`AudioSynthParams::filter_resonance`,
  0 keeps the v1 one-pole path, above 0 uses a damped 2-pole state-variable
  filter) and opt-in `AudioSynthParams::portamento_seconds`: a new note glides
  linearly in semitone space from the previously triggered note, re-targets on
  a bend change, and snaps when disabled; 0 keeps the v1 immediate pitch and the
  PCM hash byte-identical (`audio_synth_portamento_glides_between_notes`, 1/1;
  all 10 synth tests green).
   A 4-pole ladder is now available via opt-in `AudioSynthParams::filter_ladder`
   (cascaded one-pole sections with bounded resonance feedback, 24 dB/oct);
   `audio_synth_ladder_filter_is_opt_in_and_steeper` verifies it attenuates
   more than the one-pole path, still passes low notes and stays finite at
   Per-voice bend wheels are now available via `AudioSynth::set_voice_bend()`
   (clamped to ±24 semitones, stacked on the global bend, independent per
   active voice); `audio_synth_per_voice_bend_is_independent` verifies two
   voices on the same note diverge and rejects invalid indices/NaN (1/1).
- The master send is a linear 0..4 multiplier. v2 adds opt-in
  `AudioMixerConfig::master_send_ramp_seconds`: a one-pole per-frame smoothing
  applied to the send scale (all voices share the same ramp), with 0 keeping the
  v1 immediate path and the PCM hash unchanged. Non-finite/negative values clamp
  to 0 by the codebase's `clamp_finite` rule. Verified by
  `audio_master_send_ramp_is_opt_in_and_stepped` (1/1) and the existing master
   send parity test. v2 also ramps the bus-graph send scale with the same
   smoothed value (`audio_master_send_ramp_smooths_bus_graph_send_scale`, 1/1),
   so a bus send is no longer an immediate step.
- `AudioSpatialSource` is not internally synchronized; callers must publish its
  state through their own handoff before an audio callback reads it.

## Lighting and GI

- Glint runs one probe density. The far field is a documented coarse sun lobe
  plus sky, not traced distant radiance.
- `GlintSurfaceRadianceField` is a CPU reference/test seam. v2 adds a
  constructor (`glint_surface_radiance_field_from_state`) that derives the
  per-probe `stale` span from the same resident cell tags the deferred sampler
  reads: `glint_cell_tag_cpu()` mirrors the shader's 24-bit cell hash, and a
  tile whose tag differs from the current cell is skipped so `sample()` falls
  back to ambient. Three tests verify the hash constants, the settled/entering
  tile residency matrix and the end-to-end fallback (3/3). The shipping sample
  still renders Glint on the GPU; this constructor feeds the CPU fallback used
  by the reference path. Provenance: read-only reference to
  `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/Lumen/LumenRadianceCache.cpp`
  and `Engine/Shaders/Private/Lumen/LumenRadianceCacheInterpolation.ush` for the (see resources/PORT_LOG.md)
  invalid-probe→fallback concept (`INVALID_PROBE_INDEX` / `bValid`); no code,
  constants or layout were copied, and the tag hash is Whale's own shader
  formula.
- The P1 denoiser's auto-radius now has an opt-in upstream Lumen disocclusion boost (see resources/PORT_LOG.md)
  (`GlintRadiosityDenoiseParams::spatial_filter_max_disocclusion_frames`): while
  the accumulated history is young, the spatial kernel widens to 5x5 using
  `1 - saturate(NumFrames / MaxDisocclusionFrames)` + a `> 0.01` gate; the
  default 0 keeps the v1 `confidence < 0.5` rule. Frame-count pack/unpack
  (`X/32`) and the sample-count lerp are exposed as tested helpers. Provenance:
  `LumenReflectionDenoiserSpatial.usf` (read from the reference tree HEAD `bb3454461a`).
  Two tests (helper formulas + wired kernel) pass; `glint` suite = 93 tests, 0 failures.
- The resident cell tag is 24-bit and can collide, delaying one tile reset for a
  scheduling cycle.
- The deferred sampler now skips a probe whose resident tag differs from the current cell, so an
  entering slot falls back toward IBL until it is traced instead of showing the evicted cell's
  irradiance. The remaining bound is the 24-bit tag collision above and the volume-edge fade.
- The Lux CPU cluster plan is a deterministic oracle/budget reference; the live
  frame path still uses the GPU cull. With the default per-cluster cap the two
  lists diverge on over-cap clusters by design.

## Editor, assets and MCP

- The automation endpoint now shares the live editor `SceneDocument`/`UndoStack`/
  `Selection`/`PlaySession`, but external-edit detection is undo-generation
  based: any editor path that mutates the scene without recording undo would not
  bump the revision.
- PIE previews the play clone's transforms into the edit scene every tick. Play,
  step, and stop bump the automation revision; authored writes (create/update/
  delete/component/material/light/selection/undo/redo/save/open) are rejected with
  `pie_active` until the caller sends `pie.stop`.
- Revision and entity ids must be integral JSON numbers; fractional values are
  rejected instead of truncated.
- Live viewport capture is asynchronous (`pie_capture` queues, the next rendered
  frame completes it); clients must poll `pie_state.capture.ready` or retry the
  `whale://pie/capture` resource.
- Thumbnails are deterministic CPU swatches, not GPU renders. Disk cache writes
  publish atomically without a durability flush (regenerable content). The disk
  payload is streamed through an atomic temporary via the writing overload of
  `write_file_atomic`, so generation no longer allocates a second image-sized
  vector; the remaining image-sized copy is the intentional memory-tier entry.
- Atomic saves use the Win32 `\\?\` extended-length form (a >260-character path
  test covers directory creation, temp open and replace). SMB/NAS shares that
  reject `FlushFileBuffers`/`MOVEFILE_WRITE_THROUGH` with
  `ERROR_INVALID_FUNCTION`/`ERROR_NOT_SUPPORTED` fall back to a plain atomic
  replace, so the save succeeds without the durability flush rather than failing.
- Scene save accepts only `.whalescene`; overwriting an existing file now runs a
  full parse (`is_scene_json`) instead of a byte-prefix sniff, and the automation
  endpoint inherits the guard through `SceneDocument::save_as`.
- Scene save scrubs non-finite floats for the built-in components. External
  codecs can opt into validation with `SceneComponentCodec::validate` (v2): the
  fresh payload is checked before emission and a rejected one is omitted, so a
  codec cannot publish bytes its own loader would refuse. The field is optional,
  so an unmodified codec keeps the v1 save behaviour.
- A replacing `load_scene_json` moves the live contents into a backup, loads in
  place, and swaps the backup back on failure. While the load runs the caller's
  scene is empty or partially built, so a concurrent observer can see the
  intermediate state even though the return contract is transactional.
- A successful load destroys the previous contents by dropping the backup, not
  through `Scene::clear()`, so `DestroyHook` observers do not run for entities of
  the replaced scene. Callers that own external per-entity state must reset it
  before loading.
- Extension `load` state written before a later extension failure is now
  rolled back: an optional `SceneTextExtension::rollback` hook is called in
  reverse order on any later extension failure, before the scene swap
  restores the document (`scene_json_extension_failure_unwinds_earlier_side_effects`, 1/1).

- v2 ports W3C traceparent (`whale/net/Traceparent.h`): 55-char
  `00-<32hex>-<16hex>-<2hex>`, lowercase-only, only the Sampled flag retained.
  Provenance: read-only from upstream `OnlineTracingInterface` (commit `10600dad23`,
  pulled from the reference tree); `net_traceparent` tests verify round-trip and
  rejection of malformed/uppercase contexts (3/3).

- v2 ports upstream's per-entry "first plan of frame" (`whale/renderer/FirstPlanTracker.h`):
  a global packet flag is wrong when two plans touch one entry in a frame; each
  entry derives `first = last_frame != frame`. Provenance: read-only from upstream
  skinning cache (commit `e62c1ea164`, pulled the reference tree); `first_plan_tracker`
  tests verify per-entry independence and forget/clear (2/2).

- v2 ports upstream's physics-transform override delegate (`whale/net/OverrideWriteChain.h`):
  an ordered handler chain may consume a transform write before the default
  physics command is enqueued (network prediction takeover). Provenance:
  read-only from upstream EntityFramework (commit `bb91755eea`, pulled the reference tree);
  `override_write_chain` tests verify order/short-circuit and payload (2/2).

## Tooling and verification

- GPU CI runs on a software ICD without ray tracing; RT skips are explicit and
  non-gating. Device skips fail a run when `WHALE_REQUIRE_GPU=1`.
- The full-suite wall-clock varies with host load; timing budgets are behind
  `--perf` / `WHALE_PERF_TESTS` and are not part of the default gate.
- The cross-engine comparison covers one second engine; the other reference
  engine is source-only and has no runnable capture harness on this machine.
- `scripts/check-names.ps1` is the naming gate; new feature docs must cite
  reference paths only inside a sources table.
- The 1280x720 SSR capture matched across five fresh processes in the
  earlier tree for all measured modes: no SSR (`45ad199a…`, 20 passes),
  `--ssr` (`733c4734…`, 24), `--ssr-hiz` (`a4c3d20c…`, 25),
  `--ssr --ssr-no-temporal` (`18bc5af9…`, 23) and
  `--ssr-hiz --ssr-no-temporal` (`5bbeb7bc…`, 24), with zero VUIDs. The opt-in
  cone modes are `--ssr-cone` (`066068b4…`, 24 passes, 1,033,113 B;
  9/10 with temporal, one historical history variant), `--ssr-cone --ssr-hiz`
  (`b2726d5e…`, 25, 1,033,277 B, 10/10), and the no-temporal pair
  `--ssr-cone --ssr-no-temporal` (`e9e9a74b…`, 23, 1,032,474 B, 5/5) and
  `--ssr-cone --ssr-hiz --ssr-no-temporal` (`7a0fc6ac…`, 24, 1,033,146 B,
  5/5); all runs reported zero VUIDs/validation/leaks. A/B against the
  default: linear 5,297/921,600 pixels differ (0.57%, max 4/255, SSIM
  1.000000), Hi-Z 9,484/921,600 (1.03%, max 11/255, SSIM 1.000000); documented
  gate SSIM >= 0.9999 and >= 0.1% differing at channel tolerance 0. In this
  run the default `--ssr` hash reproduced in 9/10 processes; one process took
  the historical `c4c567c8…` temporal-history variant. The temporal-on linear
  cone mode likewise split 9/10, while temporal-on cone Hi-Z was 10/10 and both
  no-temporal cone modes were 5/5. Earlier
  builds split five `--ssr` processes (`3e1a75c7…` 4, `c8686ffe…` 1) and five
  `--ssr-hiz` processes (`90bf421f…` 4, `516ccf24…` 1); that variance required
  the cross-frame history read and was never root-caused. The current tree no
  longer reproduces it, but the removing change was not bisected, so the hashes
  remain evidence for this machine rather than a cross-driver golden. The
  no-temporal modes are gated byte-for-byte by
  `screen_space_ssr_no_temporal_capture_is_byte_identical`; the shader-level
  CPU/GPU parity tests remain the byte-level gate for the resolve math.
- `ssr_resolve.frag` confidence weighting is now verified on the GPU by
  `screen_space_ssr_resolve_gpu_oracle_parity`: the real `ssr.resolve` pass is
  read back at 13x9 full over 7x5 half and every texel is compared with
  `ssr_resolve_gather()` replayed on the captured half-resolution trace and the
  uploaded depth (max colour error 4.88e-4, max confidence error 1.19e-4). The
  captured trace contains two real hit taps and 33 misses; the test scans out a
  mixed neighbourhood (one red hit among eight green fallbacks resolves to red
  at confidence 0.0955), an all-miss neighbourhood (black/0) and a confident
  far tap whose depth weight is 5.53e-4. This focused case is a synthetic 13x9
  plane; `screen_space_ssr_courtyard_trace_resolve_readback` now replays the
  same gather on the courtyard's production GBuffer at 480x270 (9.77e-4 max
  colour, 2.44e-4 max confidence).
- An interrupted atomic write leaves a `.whaletmp*` sibling. The asset database,
  content browser and pak builder skip it, and `AssetDatabase::refresh()` now
  removes temps older than one hour (newer ones are kept as possibly in-flight).
  A temp outside the asset root still needs manual cleanup.
- The convolution `process()` allocation-free claim is proven on every host by a
  portable counting allocator on its retained buffers, and on Windows Debug by a
  `_CrtSetAllocHook` zero-allocation assertion around 64 partitioned blocks (which
  also catches hidden default-allocator temporaries).
- The Hi-Z per-frame fail-closed gate is now covered end to end by
  `screen_space_ssr_hzb_gate_multiframe_readback`: a real `SsrPass` runs a valid
  pyramid frame, a `frame_ready=false` frame and a null-resolver frame, and the
  full-resolution readback of the forced-linear frames is byte-identical to a
  pass with no HZB bound. The same test observes the kRing descriptor/barrier
  path on six consecutive submissions, and
  `screen_space_ssr_odd_extent_hiz_frame_slot_readback` repeats the gate at
  127x97. `screen_space_ssr_courtyard_hiz_trace_resolve_readback` repeats it on
  the production courtyard GBuffer with the sample's
  `--ssr-readback-force-linear` diagnostic: build succeeds, the reported gate is
  false, and the trace matches `trace_ssr_ray()` exactly while the Hi-Z run
  differs in 403 half texels. The 127x97 odd-extent gate remains synthetic, and
  the forced gate is a reported-failure simulation, not a real `record()`
  failure; the 720p capture still uses a successful build and does not itself
  exercise the build-failure branch.
- The 720p Strata GBuffer capture still shows a pre-existing 2-pixel raster-edge
  classification delta (GPU 409122 covered / 21670 cut vs CPU 409120 / 21672).
  The spurious-centroid class is fixed; exact-edge rounding remains.
- The GPU readback-counter validation port (readback counters
  validated instead of clamped) is **not exercised by this machine's runs**: the
  five readers it changed (`SceneCuller::readback`, `StrataCuller::readback`,
  `readback_slots`, `readback_repair`, `GpuSproutScatter::readback`) are only
  covered by GPU test files that skip with `0 GPU` here, so their acceptance is
  the shared CPU-level gate on `whale::renderer::readback::bound_readback_count`
  (3 cases) plus a green build, not a run of the readers. The overflow branch has
  also not been provoked by a real device, because the shaders' CAS reservations
  keep the counters inside their capacities - which is the invariant the port now
  checks instead of assuming.
- The weekly audit's "Leaked Secret" finding was investigated and **closed with a
  negative result**, recorded in the internal port log: every tracked file
  was scanned against 12 credential-shaped patterns (PEM blocks, `ghp_`/
  `github_pat_`/`gho_`, `AKIA`, `xox*`, JWT shape, `password|secret|api_key|
  access_token|bearer` assignments, user:password@ connection strings,
  `_authToken=`, `Authorization:` headers), as were credential-shaped filenames and
  the ignored runtime directories `saves/`, `logs/` and `fuzz-artifacts/`. Zero
  findings. The single-commit history (`rev-list --count HEAD` == 1) means nothing
  can be hidden in an earlier commit, and the only secret-shaped string in the tree
  is the `${{ secrets.APP_PRIVATE_KEY }}` *reference* in the bot-automerge
  workflow, not a literal. The scan's limit is stated with it: a credential in an
  unusual shape (bare hex, a header-less base64 blob, a binary) would not match
  these patterns.

## Source layout

- **Sixty-three translation units exceed the module budget** in
  `docs/design/module-layout.md` (a `.cpp` should stay under 1000 lines); the
  table lists the 26 at or above the 1500-line backlog threshold, and 16
  headers exceed the 400-line budget. Two are open split lanes:
  `samples/pbr/main.cpp` (9,428 lines) and
  `engine/rhi/src/VulkanDevice.cpp` (6,610). Eleven test files are over budget,
  including the two successors of closed split lanes
  (`tests/unit/renderer/test_strata_sw_gpu.cpp` 4,431 and
  `tests/unit/renderer/test_screen_space_courtyard.cpp` 3,894) — a split that
  leaves one bigger successor file is not a split. The split policy, budgets,
  safe-split pattern and the byte-identical verification order live in the same
  doc; a lane that grows a file past the budget must either split it or add a
  line there.
- The line budget is a review rule, not a CTest gate, so the table above is the
  only authoritative list; it is re-measured when a lane lands. The 2026-11-07
  re-measurement retired three closed splits (`engine/editor/src/Panels.cpp`
  64, `tests/unit/renderer/test_strata_sw.cpp` 911 and
  `tests/unit/renderer/test_screen_space.cpp` 1,298 lines) and corrected every
  remaining count: the earlier table measured with
  `Get-Content <file> | Measure-Object -Line`, which drops blank lines and
  under-counted each backlog file by 106-207 lines.
- A resource citation gate exists at `scripts/check-resource-citations.ps1`
  (path exists + cited line range inside the file). An earlier pass of it used a
  broken line count (`Get-Content | Measure-Object -Line` drops empty lines) and
  falsely reported many citations as out-of-range; direct verification of those
  (`TwoBoneIK.cpp` 187 lines vs cited 168, `LimbSolver.cpp` 772 vs cited 712,
  `shadingHF.hlsli` 653 vs cited 586, `scene_forward_clustered.glsl` 3226 vs cited
  3122) showed them all to be legal. The gate was fixed to count with
  `(Get-Content).Count`. The re-derivation on 2026-11-07 (gate exit 1, 296
  unresolvable paths, 2 out-of-range) split its findings in two: the two
  out-of-range citations are genuine doc bugs and were fixed in the same pass
  (`docs/facet.md` cited lines 204-244 of the 48-line
  `Engine/Source/Runtime/SlateCore/Private/Rendering/SlateRenderBatch.cpp`, and
  `docs/networking-n2.md` cited an ellipsis shorthand path for
  `Engine/Source/Runtime/Engine/Classes/Engine/Channel.h` that resolved to
  other 22-35-line `Channel.h` files; both now cite exact paths and verified
  ranges). The unresolvable paths are environment, not content:
  this checkout holds only the `godot`, `o3de` and `UnrealEngine` reference
  trees, so citations to `kohi`, `WickedEngine`, `imgui`, `VulkanEngine_Izana`,
  `LuminaEngine`, `B3DFramework` and the never-committed
  `resources/.analysis/specs/` notes cannot resolve here. The gate is a review
  script and is deliberately not a CTest for the same reason.
