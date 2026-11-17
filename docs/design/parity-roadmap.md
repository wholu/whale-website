---
title: "Parity: where this tree actually stands"
---
# Parity: where this tree actually stands

Owner assessment recorded 2026-11-07, revised 2026-11-09 (this session) to
reflect the lanes that have landed since. This is the north star every lane is
measured against; the numbers are honest, not aspirational.

**Verdict: ~45-50% by feature depth, ~70% if only counting that a
feature exists.** The revision is not a mood change, it is three capability
lanes landing with proofs (the ECS multi-thread phase scheduler, the archetype
move and the concurrent handle table), four capability modules, and eleven
layout monoliths reduced to stubs - each with a byte-exact move proof, a test
count that grew or held, and a screenshot. What has not moved: platform,
editor depth, content pipeline, AAA content.

| Area | Estimate | Landed (with evidence) | Still missing |
|---|---|---|---|
| Rendering | ~35-40% | Deferred 4-target GBuffer, IBL bake, shadow atlas (Umbra/Lux), SSR/SSAO, decals, post stack, tone-map (vignette/sharpen/grain), Glint probe GI, Glint surface cache + residency, virtual texturing, strata visibility + geometry pages, CPU+GPU particles, a multi-backend RHI seam (interface library + Vulkan backend + registry), a null backend and a software backend (a CPU rasterizer with a depth test) registered through it, and the GPU trace surface's interface half (the ray-tracing pipeline descriptor, the shader-binding-table descriptor, the layout rules and the trace guard, with the seam's two factory hooks) | a native ray-tracing pipeline on a backend (the surface is now expressible), hardware micropoly geometry, temporal upscaling, path tracing, movie/sequencer pipeline |
| Gameplay framework | ~50-55% | ECS archetype storage with concurrent handle table, generation handles, command buffer + observers + phases, multi-thread phase scheduler, archetype moves, empty-chunk reclamation, queries, Keystone/Trellis/Relay, animation + IK + control rig, AI BT/EQS-lite, physics destruction, cloth XPBD, ragdoll, audio, net | editor-time validation, gameplay ability layer, advanced replication, large-scale world simulation (no spatial-hash level streaming: the next capability lane) |
| Editor/tooling | ~25-30% | editor core (reflection, selection, undo, asset scan), blueprint VM, CoreCLR scripting, automation JSON-RPC, material graph IR + codegen, prefabs with overrides | full material/level editor UX, live coding, debugging workflow, plugin/marketplace ecosystem |
| Platform/content pipeline | ~20% | asset cooker, PNG/golden compare, cross-engine glTF export, Rust auditor + C-ABI safety leaf | USD pipeline, console/mobile ports, certification, real sample content, docs ecosystem |

**Strongest assets.** Renderer and CPU-sim depth is real: 2,126 headless unit
tests plus visual gates that prove byte parity across refactors (UE does not do
this on its sample path). Naming is clean: `scripts/check-names.ps1` only bans
13 reference marks and passes; every capability module has a clean-room name.
Citations are verifiable: `scripts/check-resource-citations.ps1` exits 0 - every
citation pointing at a tree this checkout holds resolves, and its ranges are in
file.

**Weakest points, in order.**

1. Single device, single platform. No console, no mobile, no second RHI. This
   is the largest single gap.
2. No editor-grade layer. Tooling is an automation endpoint, not a real editor.
3. No AAA-scale content. Evidence is samples and unit tests, not a shipped game
   pipeline.
4. Multi-thread work is now real on the ECS side (storage contract, phase
   scheduler, concurrent reserve/release) but GPU-driven work and a
   render-wide job graph are not.

**How lanes are chosen against this table.** Every split lane buys
maintainability (a module that can grow instead of a 9k-line sample). Every
capability lane must move one of the four rows above, and must land with: the
headless test count unchanged or grown, a strict visual gate from a stash-proven
baseline, an A/B or unit proof of the contract itself, a screenshot from the
running sample, and a guide document.

Weak point 4 is closed on the simulation side; the next capability lane is
**spatial-hash level streaming** (spec: `docs/design/world-partition-notes.md`),
which is the first lane that moves weak point 3 - large-world streaming - and it
is the runtime architecture contemporary engines build on.

**Milestone: pre1.0.** The squash has happened: the whole history is one commit
labeled `pre1.0`. Every lane's evidence is recorded in the docs (the durable
record), not only in the squashed message.
