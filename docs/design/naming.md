---
title: "Naming policy (clean-room, trademark-safe)"
---
# Naming policy (clean-room, trademark-safe)

Unreal Engine, Nanite, Lumen, Niagara, Substrate, MetaHuman, MetaSounds,
MegaLights, World Partition, UMG, TSR, VSM, Chaos, Verse and the Epic marks are
benchmarks only. No engine feature, flag, module, asset format or document may
reuse those names. This is a trademark/clean-room rule, not a technical one:
the same capability under our own name is fine.

## Forbidden feature names

The checker rejects these as *feature names* (they may still appear inside an
explicit "Sources read" citation such as `resources/UnrealEngine/...`):

```
Nanite  Lumen  Niagara  Substrate  MetaHuman  MetaSounds  MegaLights
WorldPartition  UMG  TSR  VSM  Chaos  Verse  Nanite  Lumen
```

"Unreal", "Epic" and UE source paths are allowed only in references, never in a
feature name, CLI flag, module path, asset extension or screenshot caption.

## Name map

| Capability | Old (do not use) | New name | Flags | Module / docs |
|---|---|---|---|---|
| Virtual geometry | Nanite | **Strata** | `--strata`, `--strata-synthetic` | `engine/renderer/strata`, `docs/strata.md` |
| Probe GI + surface cache | Lumen | **Glint** | `--glint`, `--glint-surfaces`, `--glint-reflections` | `engine/renderer/src/Glint.cpp`, `engine/renderer/include/whale/renderer/Glint.h`, `docs/glint.md`, `docs/glint-surfaces.md` |
| Paged shadow atlas | VSM | **Umbra** | `--umbra`, `--umbra-pages`, `--umbra-debug` | `engine/renderer/umbra`, `docs/umbra.md` |
| Temporal upscale | TSR | **Rivet** | `--rivet`, `--rivet-scale`, `--rivet-sharpness`, `--rivet-debug` | `engine/renderer/rivet`, `docs/rivet.md` |
| Layered materials | Substrate | **Lamina** | `--lamina`, `--lamina-debug` | `engine/renderer/include/whale/renderer/LayeredMaterial.h`, `docs/lamina.md` |
| Facial rig / groom | MetaHuman | **Visage** | `--visage`, `--visage-debug`, `--visage-expression` | `engine/visage`, `docs/visage.md` |
| Audio graph VM | MetaSounds | **Cadence** | `--cadence`, `--cadence-graph` | `engine/audio/graph`, `docs/cadence.md` |
| Many clustered lights | MegaLights | **Lux** | `--lux`, `--lux-budget`, `--lux-debug` | `engine/renderer/lux`, `docs/lux.md` |
| Local ambient zones | Ambient Lighting Volume | **AmbientVolume** | `--ambient-volumes`, `--ambient-volume-demo`, `--ambient-volumes-debug` | `engine/renderer/AmbientVolume.h`, `docs/ambient-volumes.md` |
| World streaming/layers | World Partition | **Mosaic** | `--mosaic`, `--mosaic-debug` | `engine/mosaic`, `docs/mosaic.md`, `docs/mosaic-draw.md`, `docs/mosaic-editor.md` |
| Retained UI | UMG | **Facet** | `--facet-demo`, `--facet-debug` | `engine/facet`, `docs/facet.md` |
| Procedural content graph | PCG | **Sprout** | `--sprout`, `--sprout-seed`, `--sprout-debug` | `engine/sprout`, `whale_sprout`, `docs/sprout.md` |
| GPU particles | Niagara | **Ember** | `--ember`, `--ember-debug` | `engine/renderer/ember`, `docs/ember.md` |
| Virtual texturing | (generic) | **Virtual texturing** (keep) | `--vtex` | `engine/renderer/src/VirtualTexture.cpp`, `engine/renderer/include/whale/renderer/VirtualTexture.h`, `docs/virtual-texturing.md` |
| Ray tracing | (generic) | **Ray tracing** (keep) | `--rt`, `--rt-shadows`, `--rt-reflections` | `engine/rhi/RayTracing.h`, `docs/raytracing.md` |
| Motion matching | (generic) | **Motion matching** (keep) | `--mm-*` | `engine/animation`, `docs/mm-editor.md` |

## Execution status

The merged-feature rename landed in `df19e1f` (merge `aa66988`): Umbra, Rivet,
Lamina and Sprout are the live names, `scripts/check-names.ps1` is wired as the
`naming` CTest and passes. The remaining modules use the new names in the tree.

## Execution plan

1. Land the in-flight branches first; they still carry the old names in their
   worktrees. Renaming before merge would conflict with every branch.
2. One mechanical rename pass: move modules, rename flags/symbols/docs/tests,
   the screenshot script.
3. Keep a short compatibility note in the changelog; do not keep the old flags
   in the CLI, because they are the exact marks we are avoiding.
4. Add `scripts/check-names.ps1` (CTest `naming`) that greps tracked source,
   docs, flags and file names for the forbidden list, excluding
   `resources/`, `docs/design/*-notes.md` and explicit citation blocks.
5. Re-run the full suite and regenerate screenshots whose captions or flags
   changed.
