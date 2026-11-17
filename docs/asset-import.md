---
title: "Asset import (E1)"
---
# Asset import (E1)

`whale_editor` imports source files through one pipeline shared by the import
modal, OS drops, and unit tests. An import stages a copy under the project's
`assets/` tree, writes a versioned `.whalemeta` sidecar, and fires the cook hook.
The source file is never modified.

![Import settings modal](screenshots/editor-import.png)

## Pipeline

```
OS drop / File > Import / Ctrl+I
        │
        ▼
IFileDialogService (Windows IFileOpenDialog, multi-select)
        │  paths (or the modal path field on other platforms)
        ▼
ImportPipeline::preview_source      dimensions / triangles, no staging
        │
        ▼
validate_destination + validate_asset_name
        │  rejects '..', absolute escapes, bad names
        ▼
resolve_staged_path                 Replace / KeepBoth / Fail
        │
        ▼
stage_file  ──►  assets/<destination>/<name><ext>
        │          (+ same-stem .bin/.png glTF dependencies)
        ▼
hash_source_file                    content hash + source size
        │
        ▼
AssetMeta -> <staged>.whalemeta       version 1, options hash
        │
        ▼
cook hook                           .whale/cook/queue.txt by default
```

`ImportPipeline` (`engine/editor/src/ImportPipeline.cpp`) is UI-free. The modal
only collects `ImportRequest` fields and presents `SourcePreview` /
`ImportResult`. The same calls run in `tests/unit/editor/test_asset_import.cpp`.

## Sidecar schema

The sidecar is deterministic text, not JSON, so it stays diff-friendly without
adding a JSON dependency to the editor. Strings are percent-encoded and paths
are project-relative with forward slashes.

```text
whalemeta 1
name=cube
id=0123456789abcdef:0123456789abcdef
source=assets/imported/cube.gltf
staged=imported/cube.gltf
content_hash=<32 hex chars>
source_size=1234
importer=mesh
importer_version=1
options_hash=<32 hex chars>
option.texture.srgb=1
option.texture.format=auto
option.texture.mips=0
option.texture.normal_map=0
option.texture.alpha_cutoff=0.500000
option.mesh.scale=1.000000
option.mesh.up_axis=y
option.mesh.normals=1
option.mesh.tangents=1
option.mesh.lod_bias=0.000000
option.material.base_color=0.820000,0.840000,0.880000,1.000000
option.material.metallic=0.000000
option.material.roughness=0.450000
option.material.emissive=0.000000
option.material.class=surface
product=imported/cube.gltf|<32 hex chars>|1234
product=imported/cube.bin|<32 hex chars>|5678
reference=imported/cube.bin
cook_state=not_cooked
reimport_count=0
```

- The major version is the compatibility gate. `whalemeta 2` is rejected with
  `unsupported .whalemeta version 2`; minor/unknown keys are ignored so a future
  writer stays readable.
- `id` is the stable 128-bit `asset::AssetId`. Replace keeps the existing ID;
  KeepBoth derives a new ID from the suffixed name (`dup-1`).
- `content_hash` is FNV-1a 128 over the source bytes. `options_hash` is the hash
  of the canonical option block. Reimport compares both plus
  `importer_version`.
- `product=` records every staged output with its own hash and size. `reference=`
  records a project-relative asset the main product consumes. Legacy sidecars
  without these keys use `staged_path` as one implicit product.
- `cook_state` is `not_cooked`, `current`, `stale`, or `error`. A fresh import is
  `not_cooked`; a reimport marks `stale` until the cooker reports back.

## Options

| Group | Field | Meaning |
|---|---|---|
| Texture | `srgb` | sRGB colour vs linear data |
| Texture | `format` | `auto`, `rgba8`, `bc7`, `bc5`, `astc4x4` |
| Texture | `mips` | max mip count, `0` = full chain |
| Texture | `normal_map` | forces the normal-map interpretation |
| Texture | `alpha_cutoff` | mask threshold, 0..1 |
| Mesh | `scale` | source-to-engine unit scale |
| Mesh | `up_axis` | `y` or `z` |
| Mesh | `normals` / `tangents` | import generated attributes |
| Mesh | `lod_bias` | cooked LOD distance multiplier |
| Material | `base_color`, `metallic`, `roughness`, `emissive` | defaults for spawn |
| Material | `class` | `surface`, `masked`, `translucent`, or `unlit` |

## Reimport

`ImportPipeline::needs_reimport(meta, source, options)` is true when:

1. the source content hash or size changed,
2. the options hash changed,
3. the importer version changed, or
4. a recorded product is missing or its hash/size changed.

`reimport_meta(path, options, result)` re-stages the source in place, keeps the
asset ID, increments `reimport_count`, marks the sidecar `stale`, and fires the
cook hook. `AssetDatabase::detect_reimport()` adds the
unchanged/changed/missing/orphaned classification and `reimport_changed()`
updates only `changed` records. The content browser's context menu and
**File > Reimport Changed** call these paths. The full matrix is in
[editor-asset-depth](/whale-website/editor-asset-depth/).

## Conflict policy

| Policy | Behaviour |
|---|---|
| `replace` | overwrite the staged file, preserve the sidecar ID |
| `keep_both` | choose `<name>-1`, `<name>-2`, ... and a new ID |
| `fail` | reject before staging anything |

`keep_both` is the modal default; the design rule is that an import never
silently overwrites unrelated work.

## Path policy

- `validate_destination` rejects any `..` component and any absolute path that
  canonicalizes outside the asset root.
- `validate_asset_name` rejects `.`/`..`, leading spaces, trailing spaces/dots,
  control characters, and `< > : " / \ | ? *`.
- `sanitize_asset_name` repairs a derived stem (for example `a:b*c` -> `a_b_c`)
  but never accepts traversal.
- Symlinks and existing `..` segments are resolved with `weakly_canonical`
  before the containment check.

## Thumbnails

`ThumbnailCache` keys every thumbnail by `(AssetId, content hash, source size)`
and stores it under `.whale/thumbs/<id>-<hash>-<size>.thumb`. The payload is an
8-byte magic, version, width, height, then RGBA; a cache hit is a memcpy, not an
image decode. A bounded memory LRU and oldest-first disk eviction keep the cache
inside 32 MiB / 512 entries and 128 MiB / 2048 files by default; see
[editor-asset-depth](/whale-website/editor-asset-depth/).

Until offscreen mesh/material previews land, generation is a deterministic
swatch: the asset-kind hue, a checker pattern seeded by the content hash, and a
border. The content browser draws the average colour of that swatch, so opening
a folder never blocks on PNG/JPEG decoding. A changed source hash produces a
different file name automatically; `invalidate(key)` removes a stale entry.

## Missing asset recovery

`EditorAssetRefComponent` is an editor-side component serialized through the
existing external-component codec (the same mechanism as the editor material).
`EditorScene::spawn_gltf` attaches one with the source path relative to the
asset root.

On scene load the editor scans every reference whose file is absent and opens
**Missing Assets**:

- **Locate...** opens the native picker and records the chosen file.
- **Replace** uses the typed path.
- **Ignore** records a decision and suppresses future prompts for that entity.

The status (`Unresolved`, `Resolved`, `Ignored`) and `resolved_path` live in the
scene document, so the resolution survives save/load. The entity itself is never
deleted. The recovery record is covered by
`missing_asset_recovery_is_recorded_in_the_scene`.

## OS drag and drop

`EditorApp::Impl` is the `platform::EventSink`. It forwards every event to ImGui
first, then turns `DropFile` into a queued import. One file opens the modal with
that source; additional drops append to the queue, so a bulk drop asks once for
shared defaults. Internal `WHALE_ASSET` drags still spawn glTF in the viewport.

## Limitations

- The Windows picker (`IFileOpenDialog`) is the only native implementation. On
  other platforms the same modal's path field is the fallback; the seam is
  `IFileDialogService` and tests drive `ScriptedFileDialogService`.
- Thumbnails use the procedural swatch path. Rendering real offscreen mesh and
  material previews and uploading them as GPU textures is future work; the
  cache key and invalidation contract already match that design.
- GlTF sidecar staging copies same-stem `.bin`/image siblings. Arbitrary URI
  graphs and external texture directories are not recursively copied yet.
- The cook hook writes a deterministic request line. Wiring it to a running
  `whale_cook --watch` process and reading back `cook_state` is E2+.
- Import options are stored per asset, but there is no project-wide preset
  library yet.
