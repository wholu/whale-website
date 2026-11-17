---
title: "Clean-room and Naming Policy"
---
# Clean-room and Naming Policy

This is an engineering policy, not legal advice. Get counsel before shipping anything that
was informed by a licensed engine's source.

## Why

`resources/UnrealEngine` is a licensed source checkout (the reference tree). Reading it is useful for
understanding behavior, but Epic's EULA can restrict using that source to build a competing
engine, even when no code is copied. Copyright clean-room reduces one risk; contract terms are
a separate risk.

## Rules

1. **Never copy** code, headers, shaders, asset formats, serialized layouts, or comments.
2. **Prefer public sources for implementation**: papers, GDC talks, public docs, and
   permissively licensed engines (Godot, B3DFramework, WickedEngine, O3DE, kohi).
3. **Two-room split** for anything informed by UE source:
   - Room A (reader) reads the source and writes a behavior spec: inputs, outputs, invariants,
     budgets, edge cases, and `path:line` citations. No code.
   - Room B (implementer) sees only the spec and the public references, never the UE file.
4. **Provenance log** per change: what was read, what was learned, what was implemented, and
   which public source backs each algorithm. Every `Resources read` table in `docs/` must cite
   each reference with a **verbatim quoted excerpt** (1-6 real lines from the file, `...` to
   elide) next to the path and line range, plus the lesson justified by that excerpt. Quotes
   are review evidence for the reader; they live only in `docs/` and never in engine source,
   shaders, tests or commit messages. Re-read the file before committing so no excerpt is
   invented or paraphrased.
5. **No UE names** in code, docs, UI, file formats, or marketing.
6. **No UE asset/API compatibility** claims. Capability parity only.
7. **License audit** before release: every third-party dependency in
   `THIRD_PARTY_NOTICES.txt`, every generated file, every shipped binary.

## Naming

Use descriptive, non-trademarked names. `docs/design/naming.md` is the authoritative map.
The main capabilities are:

| Capability | Our name | CLI / module |
|---|---|---|
| Virtual geometry | **Strata** | `--strata`, `engine/renderer/strata` |
| Probe GI + surface cache | **Glint** | `--glint*`, `engine/renderer/glint` |
| Paged shadow atlas | **Umbra** | `--umbra*`, `engine/renderer/umbra` |
| Temporal upscale | **Rivet** | `--rivet*`, `engine/renderer/rivet` |
| Layered materials | **Lamina** | `--lamina*`, `engine/renderer/LayeredMaterial` |
| Facial rig / groom | **Visage** | `--visage*`, `engine/visage` |
| Audio graph VM | **Cadence** | `--cadence*`, `engine/audio/graph` |
| Many clustered lights | **Lux** | `--lux*`, `engine/renderer/lux` |
| Local ambient zones | **AmbientVolume** | `--ambient-volumes*`, `engine/renderer/AmbientVolume` |
| World streaming / layers | **Mosaic** | `--mosaic*`, `engine/mosaic` |
| Retained UI | **Facet** | `--facet-*`, `engine/facet` |
| Procedural content graph | **Sprout** | `--sprout*`, `whale_sprout`, `engine/sprout` |
| GPU particles | **Ember** | `--ember*`, `engine/renderer/ember` |
| Virtual texturing | **Virtual texturing** | `--vtex` |
| Ray tracing | **Ray tracing** | `--rt*` |

These names are final for the current codebase (see `naming.md`); do not add the
old benchmark names as aliases. The forbidden list lives in `naming.md` and
`scripts/check-names.ps1` enforces it in CTest.

## Competition

Do not compete head-on with UE on breadth. The defensible niche is:

- anime/gacha stylized rendering and hair/skin/face,
- fast iteration and hot reload,
- open license and moddable runtime,
- small-team pipeline and transparent costs.

Coexist with UE; win on a specific look and workflow, not on feature count.

## Review gate

Every change report must include a "Sources read" table and state whether a two-room split was
used. If UE source informed the design, the spec must exist before the implementation commit.

## Citation gate: what it verifies, and what it cannot

`scripts/check-resource-citations.ps1` scans every `resources/...` citation in
`docs/` and classifies each one. Since 2026-11-08 it exits 1 only when a
citation is provably wrong **inside a tree this checkout holds**: an
unresolvable path under `resources/godot`, `resources/o3de` or
`resources/UnrealEngine`, or a cited line range past the end of a file.
Two classes are reported but deliberately not failures:

* **not fetched** - the citation names a reference engine this workspace does
  not clone (`resources/.analysis` and the other engines). Those citations
  still record what was read when the tree was held; they cannot be re-verified
  here, and failing the gate on them would only push reviewers to delete the
  provenance.
* **family citations / weak citations** - a citation that names a prefix
  (`.../Shaders/Private/Sky`) or carries no line range. Reported as weak, as
  before.

Measured on the current tree: 1,225 citations, 501 with path + range resolved,
431 weak, 285 not fetched, 8 unreadable (ACL), **0 unresolvable and 0
out-of-range** - which is the first state this gate has ever passed in.
