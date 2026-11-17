---
title: "Editor asset depth (E1.1)"
---
# Editor asset depth (E1.1)

Status: implemented in `whale_editor_core`. No renderer, RHI, shader or GPU
thumbnail-capture code changed. The new surfaces are CPU-only and deterministic,
so they run in the headless `whale_tests` configuration.

This layer extends the existing `AssetDatabase` and `.whalemeta` sidecar instead of
adding a second asset index:

| Surface | Files |
|---|---|
| Dependency graph | `engine/editor/include/whale/editor/AssetGraph.h`, `engine/editor/src/AssetGraph.cpp` |
| Database index, reimport matrix, validation | `engine/editor/include/whale/editor/AssetDatabase.h`, `engine/editor/src/AssetDatabase.cpp` |
| Validation records and filtering | `engine/editor/include/whale/editor/AssetValidation.h`, `engine/editor/src/AssetValidation.cpp` |
| Undoable import settings | `engine/editor/include/whale/editor/ImportSettingsSession.h`, `engine/editor/src/ImportSettingsSession.cpp` |
| Thumbnail cache | `engine/editor/include/whale/editor/ThumbnailCache.h`, `engine/editor/src/ThumbnailCache.cpp` |
| Tests | `tests/unit/editor/test_asset_depth.cpp` |

## Dependency graph

`AssetDatabase::refresh()` still owns the recursive file scan. It then reads every
`*.whalemeta`, builds one `AssetRecord` per sidecar, and rebuilds an `AssetGraph`
from those records. There is no parallel file list.

```
source file ──produces──► staged product ──references──► referenced asset
     │                          │
     └── reverse edge ◄─────────┘
```

- **Source node**: `AssetMeta::source_path`.
- **Product node**: each `AssetMeta::products[]` entry. Legacy sidecars with no
  product list get one implicit product from `staged_path`.
- **Asset node**: a referenced path that is not already a product or source. Its
  id is derived from the path so reverse queries remain stable.
- **Edge direction**: `from -> to` means "from precedes to" in the import
  pipeline. `dependencies(id)` follows outgoing edges; `referencers(id)` follows
  incoming edges. Both lists are deduplicated and sorted by path, kind, and id.
- **Identity**: source and product nodes may share one stable `AssetId`. Duplicate
  ids are checked across records, not across the source/product nodes of the same
  asset.

### Query API

```cpp
const AssetGraph& graph = database.graph();

GraphCounts counts = graph.counts();
// sources, products, assets, nodes, edges, roots, leaves, missing_edges

const std::vector<AssetNodeId>& needs = graph.dependencies(id);
const std::vector<AssetNodeId>& used_by = graph.referencers(id);

GraphValidation validation = graph.validate();
// validation.ok(), validation.issues, validation.cycle, validation.cycle_count

std::vector<AssetNodeId> order = graph.topological_order();
```

`topological_order()` is Kahn's algorithm with a min-heap ordered by
`(path, kind, id)`. A refresh of the same file set therefore returns the same
order. Nodes on a cycle are omitted; `validate()` reports the cycle nodes and
the number of back edges.

Graph limits: 200,000 nodes and 16,384 edges per node. Exceeding either returns
`false`/`kInvalidAssetNode` rather than growing without bound.

## Reimport matrix

`AssetDatabase::detect_reimport()` reads the actual source and product bytes; it
does not trust modification timestamps. `ReimportState` has exactly four values:

| State | Condition | Action |
|---|---|---|
| `unchanged` | Source exists, recorded source hash/size match, importer version matches, options hash matches, every recorded product exists and hashes match | Nothing |
| `changed` | Source exists but a hash/size/product/version/options reason differs | `reimport()` or `reimport_changed()` |
| `missing` | Source is absent but at least one staged product still exists | Report only; no pipeline call |
| `orphaned` | Source is absent and no staged product remains | Report only; sidecar is dangling |

Machine-readable `ReimportReason` values:

| Reason | Meaning |
|---|---|
| `source_hash_changed` | Source FNV-1a 128 differs from the sidecar |
| `source_size_changed` | Source byte count differs |
| `importer_version_changed` | `importer_version` is not `kAssetImporterVersion` |
| `options_hash_mismatch` | Sidecar options do not canonicalize to its `options_hash` |
| `product_missing` | A recorded product file is absent |
| `product_changed` | A recorded product hash or size differs |
| `product_unreadable` | The product exists but cannot be hashed |
| `source_missing` | Source cannot be read even though a product exists |
| `no_products` | Legacy record has no product list |
| `dangling_record` | Neither source nor product remains |

`AssetDatabase::reimport(pipeline, meta_paths)` reimports **only** the listed
sidecars. `reimport_changed(pipeline)` detects first and passes only `changed`
records. Both preserve `AssetMeta::id`, increment `reimport_count` on the
affected record, and leave untouched sidecars and products alone.
`ImportPipeline::reimport_meta` also re-stages when a recorded product hash is
wrong, so a hand-edited product is repaired even when the source is unchanged.

`reimport_changed_with_dependents(pipeline)` closes the dependency gap: wave 0
is the changed set, and wave k+1 reimports the records whose references name a
product a wave-k reimport actually rebuilt. Because `reimport()` refreshes the
index and graph between waves, a dependent always stages against the products
its predecessors wrote. Only rebuilt products ripple (a skipped or failed
record leaves its dependents alone), a record is passed to the pipeline at
most once so reference cycles terminate, and the run counters and errors are
the wave sums. The flat `reimport_changed()` keeps its literal
affected-only contract.

## Thumbnail cache

The key is deterministic:

```
(AssetId, source content hash, source byte size)
```

The disk name is `<id.hi><id.lo>-<hash>-<size>.thumb` under
`.whale/thumbs/`. Two files with identical content but different sizes get
different entries because size is part of the key.

The cache has two bounded tiers:

| Tier | Default limit | Eviction |
|---|---|---|
| Memory RGBA LRU | 32 MiB, 512 entries | Least-recently-used entry first |
| Disk `.thumb` files | 128 MiB, 2048 files | Oldest `last_write_time`, then path |

`ThumbnailCacheLimits` overrides every limit; zero disables that particular
limit. `prune_memory()` and `prune_disk(keep)` are public for tests and for a
low-memory mode.

`get_or_generate()` calls `load()` first. A memory or disk hit returns the image
and increments `stats().hits`; only a real miss increments `generations` and
writes a swatch. A second query for the same key never regenerates. A new cache
instance over the same directory reads the disk file with
`generations == 0`.

Generation remains the procedural swatch: kind hue, checker pattern seeded by
the content hash, and a border. No image decode or GPU capture happens on the UI
thread. `stats()` exposes peak-free counters for hit/miss/generation and
eviction counts, plus current memory and disk usage.

## Validation panel data

`AssetDatabase::validate(options)` returns stable `AssetIssue` records. The panel
can call `filter_asset_issues()` with a code, asset id, and case-insensitive path
substring.

| `AssetIssueCode` | Stable name | Cause |
|---|---|---|
| `MissingSource` | `missing_source` | Source file absent |
| `MissingProduct` | `missing_product` | Recorded or implicit product absent |
| `BrokenDependency` | `broken_dependency` | Referenced path absent/unreadable |
| `PathTraversal` | `path_traversal` | Staged/product/reference path contains `..` or resolves outside the asset root |
| `DuplicateId` | `duplicate_id` | Two sidecars use one stable asset id |
| `UnreadableProduct` | `unreadable_product` | Product exists but is not a readable regular file |
| `BudgetOverrun` | `budget_overrun` | Source, product, total, product-count, or dependency-count budget exceeded; `bytes`/`budget` carry the numbers |
| `Cycle` | `cycle` | Graph cycle |
| `ParseError` | `parse_error` | `.whalemeta` cannot be parsed |

`AssetValidationOptions` bounds source bytes, per-product bytes, total product
bytes, products per asset, and dependencies per asset. The original source path
is not containment-checked because a dropped file may legitimately live outside
the project; every path the importer writes is checked.

## Undoable import settings

`ImportSettingsSession` drives the existing `ImportPipeline` and `UndoStack`.

```cpp
ImportSettingsSession session(pipeline, undo);
session.open(result.meta_path);
session.set_mesh_scale(2.0f);
session.set_material_class(MaterialClass::Masked);
session.set_lod_bias(0.5f);
session.undo(); // reimports the previous options, same AssetId
session.redo();
```

- Material class (`surface`, `masked`, `translucent`, `unlit`), mesh scale, and
  mesh LOD bias are written into the canonical options hash and the sidecar.
- Each successful edit records one `UndoStack` entry. Undo/redo calls the same
  reimport path with the previous/next options, so ids and graph edges stay
  stable.
- Before an edit, the session snapshots the sidecar and every known staged
  product in memory. If `reimport_meta()` returns false or throws (for example a
  cook hook failure), it restores the sidecar bytes and product bytes, reloads
  the sidecar, and records no history entry. Settings and products therefore
  roll back together.
- The session must outlive the undo entries it records, the same lifetime
  contract as inspector value-edit closures.

## Evidence

Build (subset lane for the changed editor/asset tests):

```sh
PATH="<python>/Scripts:<python>/site-packages/cmake/data/bin:$PATH"
scripts/build-with-lock.ps1 -Lane editor-asset-depth -Priority normal \
  -Parallel 2 -Target whale_tests -Configure \
  -Define "WHALE_TEST_SUBSET=unit/editor/test_asset_import.cpp;unit/editor/test_asset_depth.cpp;unit/asset/test_asset_reload.cpp"
```

The build completed with 0 warnings and 0 errors on `windows-x64` (clang,
`-Werror`).

```text
$ whale_tests --filter asset
16 test(s) executed, 0 failure(s), 0 skipped (0 GPU)

$ whale_tests --filter editor
7 test(s) executed, 0 failure(s), 0 skipped (0 GPU)

$ whale_tests --filter import
7 test(s) executed, 0 failure(s), 0 skipped (0 GPU)
```

New coverage in `tests/unit/editor/test_asset_depth.cpp`:

- `editor_asset_sidecar_products_references_and_settings_round_trip`: product and
  reference records, material class, and LOD bias survive serialization and
  reparse.
- `editor_asset_graph_edges_reverse_cycles_and_stable_order`: outgoing/incoming
  edges, counts, deterministic topological order, cycle diagnostics, node dedupe.
- `editor_asset_database_builds_graph_from_imported_sidecars`: source -> product
  edges from real imports, product -> referenced product edge for the glTF bin.
- `editor_asset_reimport_matrix_and_affected_products_only`: unchanged matrix,
  product-only change, importer-version change, affected-only reimport, stable
  id, missing vs orphaned.
- `editor_asset_reimport_changed_with_dependents_recooks_referencers`: the
  referencer edge from a hand-declared reference, clean-tree no-op, the flat
  path requesting only the changed record, the dependent-aware path requesting
  and skipping the dependent, and untouched sidecar counters.
- `editor_asset_reimport_changed_with_dependents_reports_failed_dependent`: a
  dependent whose source vanished still fails the run without losing the
  upstream reimport.
- `editor_asset_thumbnail_cache_key_hit_and_eviction`: size in the key, memory
  hit does not regenerate, memory and disk eviction, cross-instance disk hit.
- `editor_asset_validation_reasons_and_filtering`: every issue code, duplicate
  id, traversal, cycle, unreadable product, budgets, and code/path filters.
- `editor_asset_import_settings_undo_and_failed_import_rollback`: scale undo and
  redo, material class, LOD bias, forced cook failure restores sidecar and
  product bytes and records no history.

## Resources read

Reference code was read only; no code, identifiers, layouts, or comments were
copied. Our names are independent (see `docs/design/naming.md`).

| Reference | Lines | Contract used |
|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/AssetRegistry/Public/AssetRegistry/IAssetRegistry.h` | 505-538, 568-600 | Public "what this asset depends on" and "what references this asset" query split. Informs `dependencies()` / `referencers()`, not code shape. |
| `resources/UnrealEngine/Engine/Source/Runtime/AssetRegistry/Private/DependsNode.cpp` | 251-342 | Dependency and referencer results are deduplicated and returned in a stable order. Informs the sorted adjacency lists and reverse edges. |
| `resources/UnrealEngine/Engine/Source/Editor/UnrealEd/Private/ThumbnailManager.cpp` | 472-518 | Thumbnails are regenerated on demand, cached, and a dirty object only marks its thumbnail dirty. Informs lazy generation plus hit counters. |
| `resources/UnrealEngine/Engine/Source/Editor/UnrealEd/Private/ThumbnailRendering/ThumbnailRenderer.cpp` | 19-45 | The renderer contract is separate from cache ownership. Our cache owns the cache and leaves capture to a future renderer task. |
| `resources/godot/editor/file_system/editor_file_system.cpp` | 562-580 | Reimport trusts stored stamps only after comparing current source/import stamps and missing imported destinations. Informs the unchanged/changed split and missing-product check. |
| `resources/godot/editor/file_system/editor_file_system.cpp` | 582-748 | Reimport matrix: missing `.import`, importer name/version, import-settings validity, missing destination files, moved source, source hash, destination hash. Informs every `ReimportReason`. |
| `resources/godot/editor/file_system/editor_file_system.cpp` | 991-1002 | A changed resource adds its declared dependencies to the reimport batch. We keep the flat affected-only reimport and put the dependency closure behind an explicit `reimport_changed_with_dependents()` that consumes the reverse edges in waves. |
| `resources/godot/editor/file_system/editor_file_system.cpp` | 1363 | Per-file dependency lists persist with the filesystem entry. Informs storing `references[]` in the sidecar. |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp` | 1003-1038 | More than one product with the same stable sub-identity fails validation. Informs duplicate-id/product validation. |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp` | 1496-1503 | Updated products trigger only the source files that depend on them. Informs reverse-edge queries for a later dependency-triggered recook. |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp` | 1896-1902, 3855-3868 | Cyclic dependency chains are detected and broken explicitly. Informs graph cycle diagnostics and "cycles are not ordered". |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp` | 2404-2413 | A fingerprint match alone is not enough when a product is missing. Informs `product_missing` in the reimport matrix. |
| `docs/design/clean-room-policy.md` | 13-27, 67-70 | Never copy; behavior spec plus provenance table. This document is the Room A/Room B boundary for the graph and cache contracts. |
| `docs/design/naming.md` | 9-20 | Forbidden feature marks and the rule that reference paths are allowed only in citations. Applied to every new identifier and heading. |

## Risks and limitations

- **No GPU thumbnails.** The cache contract is ready for rendered previews, but
  generation is still a deterministic CPU swatch. Wiring an offscreen capture
  requires renderer/RHI work and is intentionally outside this lane.
- **References are sidecar-declared.** glTF same-stem `.bin`/image products are
  recorded automatically. Arbitrary scene/prefab/material reference extraction is
  not implemented; callers can add them to `AssetMeta::references` before save.
- **Dependent recook is opt-in.** `reimport_changed()` keeps the literal
  affected-only contract; the recursive path is
  `reimport_changed_with_dependents()`, which consumes the `referencers()`
  reverse edges in waves. Scene/prefab/material reference extraction is still
  sidecar-declared (see above), so the closure is only as deep as the recorded
  references.
- **Rollback snapshot is in memory.** The settings session snapshots known
  sidecar/product bytes for one asset. Extremely large products would need a
  disk-backed journal.
- **Platform file semantics.** Unreadable/case-insensitive path behavior is
  tested on Windows. Linux permission cases are covered only by the portable
  path logic.
- **Subset build.** The evidence above used the documented test subset to keep
  the lane build small. The full `whale_tests` target compiles the same
  translation units; no source is conditionally excluded.
