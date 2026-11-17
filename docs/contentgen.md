---
title: "Contentgen: deterministic prop and scene generation"
---
# Contentgen: deterministic prop and scene generation

`contentgen` turns a small declarative brief into meshes, material textures, a
cooker source manifest, and a Mosaic world manifest. It is fully offline: no
network call, no model download, and no new runtime dependency. The generator
and validator are Python 3 standard library only; the cooked-product reader is
a C++ tool that links the existing `whale_asset` and `whale_mosaic` modules.

The implementation is `tools/contentgen/contentgen.py` and
`tools/contentgen/reader_check.cpp`. A committed example brief lives at
`tools/contentgen/examples/courtyard.brief.json`.

## Quick start

```powershell
# Generate a 100-asset bundle under a temporary directory.
python tools/contentgen/contentgen.py generate `
    --brief tools/contentgen/examples/courtyard.brief.json `
    --seed 20261103 --count 100 --out "$env:TEMP\whale-contentgen"

# Validate the bundle without cooking.
python tools/contentgen/contentgen.py validate `
    --out "$env:TEMP\whale-contentgen" --count 100 --json

# Validate, cook twice with whale_cook --repro, then read every product.
python tools/contentgen/contentgen.py cook `
    --out "$env:TEMP\whale-contentgen" --count 100 `
    --cook-bin build/windows-x64/bin/whale_cook.exe `
    --check-bin build/windows-x64/bin/whale_contentgen_check.exe --json
```

CTest entries:

| Test | What it runs |
|---|---|
| `contentgen_unit` | `tests/unit/tools/test_contentgen.py`: generation determinism, seed sensitivity, the validation matrix, hashing. |
| `contentgen_100_assets` | `tests/unit/tools/test_contentgen_gate.py --count 100`: generate, validate, cook, read, same-seed reproducibility, and rejection cases. |

Both tests write under the OS temporary directory and clean up on success.

## Brief format

The brief is versioned JSON. Unknown fields are tolerated; unknown values for
`format`, `version`, archetypes, material classes, or budget keys are rejected.

```json
{
  "format": "whale.contentgen.brief",
  "version": 1,
  "name": "courtyard",
  "theme": "walled-courtyard",
  "seed": 20261103,
  "dimensions": { "world_size_m": 96.0, "cell_size_m": 32.0 },
  "palette": ["#8c7a5e", "#6b4a2f", "#3e5b2a", "#8a8f94"],
  "material_classes": ["stone", "wood", "foliage", "metal"],
  "prop_counts": { "crate": 8, "barrel": 6, "pillar": 4, "roof": 3, "bush": 7 },
  "texture_size": 64,
  "budgets": {
    "max_triangles": 1024,
    "max_vertices": 2048,
    "max_texture_dimension": 256,
    "max_texture_bytes": 262144,
    "max_assets": 4096
  }
}
```

| Field | Required | Meaning |
|---|---|---|
| `format` | yes | Exactly `whale.contentgen.brief`. |
| `version` | yes | Exactly `1`. |
| `name` | yes | World name, `[A-Za-z0-9._-]{1,96}`. It is also the actor-name prefix and the cooker package suffix. |
| `theme` | yes | Free-form label recorded in the bundle. It does not change geometry. |
| `seed` | yes | Unsigned 64-bit base seed. `--seed` overrides it without editing the file. |
| `dimensions.world_size_m` | yes | Square world edge in metres. The grid is `floor(world_size_m / cell_size_m)`. |
| `dimensions.cell_size_m` | yes | Mosaic cell edge in metres; 1..4096 cells per axis. |
| `palette` | yes | Non-empty `#rgb`, `#rrggbb`, or `#rrggbbaa` colours, cycled per material class. |
| `material_classes` | yes | Non-empty unique subset of `stone`, `wood`, `foliage`, `metal`, `cloth`, `glass`. |
| `prop_counts` | yes | Positive weights for `crate`, `barrel`, `pillar`, `roof`, `bush`. The weights select archetypes; they are not exact instanced counts. |
| `texture_size` | no | Generated PNG edge, default 64, at least 8 and at most `max_texture_dimension`. |
| `placement_count` | no | Number of scene placements. Defaults to the mesh count. |
| `budgets` | no | Overrides for the validator budgets. |

`--count N` sets the total cooked asset count. Textures are generated first
(one per material class), then `N - len(material_classes)` unique prop meshes.
Without `--count`, the mesh count is `sum(prop_counts)`.

## Determinism

There is no global RNG and no wall clock in any output. Every draw uses an
explicit tuple:

```
rng = SplitMix64(fnv1a64(base_seed, "purpose\0index"))
```

* one stream for mesh `i`: `("mesh", i)`, split further into archetype,
  material, and dimensions;
* one stream for texture class: `("texture", class)`;
* one stream for placement `i`: `("placement", i)`.

`SplitMix64` uses the same state advance as the Mosaic demo generator. Mesh
positions, normals, and UVs are rounded to six decimal places before writing.
Textures use a stored-block zlib stream and explicit CRC/Adler values, so the
PNG bytes do not depend on the local zlib compressor. The bundle hash is
FNV-1a 128 over canonical (sorted, compact, ASCII) JSON of the bundle without
the `bundleHash` field. Source hashes cover the glTF JSON and its `.bin`, or
the PNG bytes.

Same brief + same seed + same count produces byte-identical source files,
`contentgen.json`, `project.json`, `materials.json`, and `scene.whaleworld`.
Changing only the seed changes the bundle hash and the generated geometry.

## Generator grammar

The generator emits one indexed triangle primitive per prop, with flat normals
and per-face UVs. All shapes have their base at `y = 0`.

| Archetype | Shape | Typical size | Triangles (max) |
|---|---|---|---|
| `crate` | box | 0.4-1.6 m wide, 0.3-1.8 m high | 12 |
| `barrel` | cylinder, 8-24 sides | 0.16-0.62 m radius, 0.6-2.4 m high | 4 x sides + 2 x sides |
| `pillar` | cylinder, 8-24 sides | same bounds as barrel | same as barrel |
| `roof` | triangular prism | 1.2-3.0 m wide, 0.4-1.2 m high | 8 |
| `bush` | three crossed foliage cards | 0.6-1.4 m wide, 0.8-2.0 m high | 6 |

Material classes map to glTF metallic-roughness defaults and to the generated
texture pattern:

| Class | Metallic | Roughness | Texture pattern |
|---|---:|---:|---|
| `stone` | 0.00 | 0.78 | offset brick rows and mortar |
| `wood` | 0.00 | 0.68 | vertical grain |
| `foliage` | 0.00 | 0.62 | two-tone leaf mottle; double-sided cards |
| `metal` | 0.92 | 0.32 | diagonal brushed bands |
| `cloth` | 0.00 | 0.88 | two-pixel weave |
| `glass` | 0.00 | 0.08 | vertical gradient with partial alpha |

A generated bundle has this layout:

```
<out>/
  contentgen.json          versioned bundle: brief, seed, assets, materials, placements
  project.json             whale_cook source manifest (mesh and texture assets)
  materials.json           material table for tools that do not read the bundle
  scene.whaleworld           Mosaic world manifest (actor records with cooked mesh refs)
  source/meshes/*.gltf     one mesh per prop, external .bin, one primitive
  source/meshes/*.bin
  source/textures/*.png    one RGBA8 material texture per class
  cooked/                  created by `cook`
```

`project.json` is exactly the format documented in `docs/cooker.md`:
`{"package", "platform", "profile", "assets": [{"name", "type", "source", ...}]}`.
`scene.whaleworld` is the line-oriented Mosaic manifest documented in
`docs/mosaic.md`; each actor line references `meshes/<id>.kmesh` and
`mat_<class>`.

## Validator rules

`validate` parses the bundle, every referenced glTF/`.bin`/PNG, the cooker
manifest, and the world manifest. It returns a non-zero exit and a diagnostic
with a stable code, the asset id, and the field:

| Code | Rejected input |
|---|---|
| `bundle.missing`, `bundle.json`, `bundle.format`, `bundle.version` | Missing or malformed `contentgen.json`. |
| `bundle.hash` | `bundleHash` does not match the canonical bundle. |
| `bundle.count` | Asset count does not match `--count` or `max_assets`. |
| `brief.*` | Wrong format/version, unsafe name, unsupported class, invalid grid, palette, archetype, or budget. |
| `id.duplicate` | Duplicate asset id, case-insensitive id collision, duplicate actor id/guid/material id. |
| `asset.name`, `asset.path` | Names outside `[A-Za-z0-9._-]`, absolute paths, `..`, backslashes, drive prefixes, or paths that resolve outside the bundle. |
| `asset.source_missing`, `asset.hash` | Missing source or a source that no longer matches `sourceHash`. |
| `asset.kind` | A kind other than `mesh` or `texture`. |
| `asset.vertices`, `asset.triangles` | Non-positive, non-integer, or glTF/bundle count mismatch. |
| `asset.budget_vertices`, `asset.budget_triangles` | Counts above the configured budgets. |
| `asset.bounds`, `asset.geometry` | Non-finite positions, malformed buffers/accessors, unsupported primitive mode, index range, or bounds that disagree with the positions. |
| `texture.missing`, `texture.png`, `texture.dimensions` | Missing/non-RGBA PNG or a size mismatch. |
| `texture.oversized` | PNG or recorded size above `max_texture_dimension`/`max_texture_bytes`. |
| `material.class`, `material.reference`, `material.color`, `material.range` | Unsupported class, missing texture, non-finite/out-of-range base colour, metallic, or roughness. |
| `material.file_missing`, `material.file_json`, `material.file_format`, `material.file_table` | `materials.json` is missing, malformed, versioned differently, or differs from the bundle table. |
| `transform.nonfinite`, `transform.scale` | NaN/infinite position, rotation, or scale; non-positive scale. |
| `bounds.invalid`, `bounds.nonfinite`, `bounds.inverted`, `bounds.zero_extent` | Missing, non-finite, inverted, or zero-extent actor/mesh bounds; zero extent is rejected because a placement must represent a volume. |
| `actor.cell`, `actor.guid`, `actor.mesh` | Cell outside the grid, malformed GUID, or missing mesh reference. |
| `cook.project_*` | `project.json` differs from the bundle in count, type, source, or name. |
| `world.missing`, `world.format`, `world.grid`, `world.count`, `world.field`, `world.guid`, `world.cell`, `world.mesh`, `world.bounds` | World manifest disagrees with the brief, bundle, or cooked mesh paths. |

The validator is intentionally stricter than `whale_cook`: a bundle that cooks
can still be rejected here when its scene bounds, source hash, or world
manifest is inconsistent.

## Cook gate

`cook` performs this sequence:

1. validate the source bundle;
2. delete `<out>/cooked` and `<out>/cooked.repro`;
3. run
   `whale_cook --manifest <out>/project.json --out <out>/cooked --repro`;
4. require `repro: deterministic`, then capture the manifest and output hashes;
5. run `whale_contentgen_check --cooked <out>/cooked --world <out>/scene.whaleworld
   --expect-assets <count> --expect-actors <placements> --json`.

`whale_contentgen_check` uses the normal `whale_asset` readers for
`manifest.whalebin`, `.kmesh`, and `.ktex`, verifies every product size and
FNV-1a 128 hash, rejects non-finite or zero-extent cooked mesh bounds and
out-of-range indices, and loads `scene.whaleworld` through `whale::WorldAsset`.
Every actor must reference a product path that exists in the cooked manifest.

`--repro` makes the cooker run twice into `<out>/cooked` and
`<out>/cooked.repro`, compare both manifest and output digests, and delete the
second tree. The gate additionally generates a second independent bundle with
the same brief and seed, cooks it once, and requires the same manifest and
output digest. That is the same-hash proof across independent source trees.

Measured on this worktree, Windows 11 x64, clang, Debug (`-O0`), 100 assets
(96 meshes + 4 textures, 96 actors):

| Metric | Value |
|---|---|
| Generate | 1.5 s |
| Cook (`--repro`, two passes) | 9.0 s |
| Cooked reader (222 products) | 0.2 s |
| Assets / meshes / textures | 100 / 96 / 4 |
| Actors | 96 |
| Product edges (mesh, texture, cards, clusters) | 222 |
| Bytes checked | 734,995 |
| Manifest hash | `3268c27b4e0816d7c0d882dfd6ca85e9` |
| Output hash | `3294caa1185fbb9cc0464ebddb4f003f` |

The complete gate (two independent source trees plus the rejection matrix) took
52.6 s. CTest measured 96.8 s for the same test including process startup and
the Python test runner. The numbers vary with host load; the hashes are the
reproducibility contract for this seed and source tree. The gate is headless
and never opens a window or a Vulkan device.

## CLI

```text
contentgen generate --brief <json> --out <dir> [--seed N] [--count N] [--json]
contentgen validate --out <dir> [--brief <json>] [--count N] [--json]
contentgen cook     --out <dir> [--brief <json>] [--seed N] [--count N]
                    [--cook-bin <whale_cook>] [--check-bin <whale_contentgen_check>] [--json]
```

Exit codes: `0` success, `1` validation/cook/reader failure, `2` usage error.
`--json` prints a machine-readable summary on stdout; human diagnostics also go
to stderr in text mode.

`cook` searches `--cook-bin`, `WHALE_COOK`, `<cwd>/build/windows-x64/bin`, the
script's repository `build/windows-x64/bin`, and `PATH` (and the same for the
reader with `WHALE_CONTENTGEN_CHECK`).

## Limits

* The generator is a small procedural grammar, not a learned model. There is no
  network AI call, no prompt interpreter, and no external model file.
* Materials are source-side records plus glTF metallic-roughness factors. The
  cooker still does not emit a material product, so `materials.json` is consumed
  by tools rather than by `whale_cook`.
* `scene.whaleworld` is a valid Mosaic manifest, but the gate does not write the
  per-actor `.whalescene` payload files that `ActorFileCellSource` reads during a
  full Mosaic traversal. Writing those payloads is future work; the manifest and
  cooked mesh references are validated through `WorldAsset::load`.
* Textures are procedural RGBA8 patterns cooked to `.ktex` with `format:
  "rgba8"`. BC7/BC5/ASTC cooking is covered by the existing cooker tests, not by
  this gate.
* The gate proves cooked-product integrity and the normal readers; it does not
  claim a GPU upload or a rendered frame.
* FNV-1a 128 is a build/content hash, not a cryptographic signature.
* A single asset budget is checked per mesh. There is no aggregate triangle or
  texture-memory budget beyond `max_assets`.
* The `.gltf` writer emits one primitive per mesh and 32-bit indices. It does
  not emit skins, morph targets, animations, or multiple material slots.

## Tests

`tests/unit/tools/test_contentgen.py` covers:

* byte-identical repeat generation and seed sensitivity;
* the valid bundle path and count mismatch;
* duplicate asset id, duplicate actor GUID, path traversal, NaN transform,
  inverted/zero-extent bounds, unsupported material class, missing/oversized
  texture, missing material manifest, triangle budget, tampered source hash,
  tampered bundle hash, and world-grid mismatch;
* brief rejection for unsupported classes, unsafe names, and too-small counts;
* the FNV-1a 128 offset basis.

`tests/unit/tools/test_contentgen_gate.py` covers:

* 100 generated assets validate and cook with `--repro`;
* the normal cooked readers accept every `.kmesh`/`.ktex` product and the
  Mosaic world manifest;
* a second independent bundle with the same seed produces the same bundle,
  manifest, and output hashes;
* duplicate, traversal, NaN, oversized-texture, and budget source mutations are
  rejected;
* truncated and NaN-bounds cooked products are rejected by the C++ reader.

## Sources read

Read-only from `C:\Users\Niaow\whale\resources`; nothing under `resources/`
was modified or committed. The reader and implementer were the same agent, so
this is a documented partial clean-room, not an independent-room claim. No
source code, names, formats, or comments were copied.

| Source | Lines | Concrete fact used |
|---|---|---|
| `resources/UnrealEngine/Engine/Plugins/PCG/Source/PCG/Private/PCGGraph.cpp` | 1541, 1589-1600 | Graph edges are validated against node/pin identity and cycles before a connection is accepted. This informed the `project`/`world`/bundle cross-reference rules and the rejection of duplicate or dangling ids. |
| `resources/UnrealEngine/Engine/Plugins/PCG/Source/PCG/Private/Elements/PCGSurfaceSampler.cpp` | 58, 75-108 | Cell size derives from point extents and per-point area, with a separate inner-cell jitter region. This informed the world/cell dimensions and placement margin. |
| `resources/godot/modules/gltf/gltf_document.cpp` | 708-817, 853-854 | Buffers must be present for buffer views, external URIs are checked for existence and byte length, and missing `byteLength`/`buffer` fields are parse errors. This shaped the glTF validator. |
| `resources/godot/editor/import/editor_import_plugin.cpp` | 151-191 | The import entry point returns an `Error` and only appends external resources while an import is active. This informed the explicit success/error result and the rule that a rejected bundle writes no cooked output. |
| `resources/o3de/Gems/Atom/RPI/Code/Source/RPI.Builders/Model/ModelAssetBuilderComponent.cpp` | 51, 85-92, 158-194 | Asset builders treat mismatched vertex layouts as configurable errors and simplify LODs with explicit vertex/index bounds. This informed the vertex/triangle budgets and the per-field diagnostics. |
| `resources/o3de/Gems/Atom/RPI/Code/Source/RPI.Builders/Material/MaterialBuilder.cpp` | 90, 115-136 | A material builder rejects a missing source and resolves/validates the material type before producing an output job. This informed the material class and texture-reference rules. |
| `docs/sprout.md` | Graph format, node set, determinism | The versioned graph tag, strict unknown-field rejection, and explicit seed tuple are the local precedents followed here. |
| `docs/mosaic.md` | World manifest, actor identity, grid | The `.whaleworld` line format, `ActorGuid` tuple, 256 m default cell, and 4096-cell cap are reused directly. |
| `docs/cooker.md`, `docs/cooked-format.md` | Source manifest, stable ids, determinism | `project.json` uses the documented cooker schema; `--repro`, FNV-1a 128, and product hashes are the gate's determinism contract. |
| `docs/asset-import.md` | Path policy, sidecar hashing | Name/path rejection (`..`, absolute escapes, control characters, separators) matches the editor import policy. |
| `docs/design/clean-room-policy.md`, `docs/design/naming.md` | Naming and provenance rules | No UE names in feature names, flags, files, or formats; capability names are local (`contentgen`, not a reference-engine mark). |
