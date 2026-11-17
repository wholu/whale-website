---
title: "Mesh LOD + HLOD cooking (R6)"
---
# Mesh LOD + HLOD cooking (R6)

Status: implemented in the cooker and `.kmesh` v2. Runtime HLOD handoff
(distance switch, fade, collision stub) remains G3.

## `.kmesh` version 2

The container keeps the 160-byte header but bumps the major version to 2 and
replaces the old `reserved[4]` with explicit fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `lod_offset` | `u64` | absolute offset of the LOD table |
| `lod_count` | `u32` | number of levels, `1..8` |
| `reserved` | `u32` | zero |

Section order is now: submeshes, LOD records, vertices, indices, meshlet data.
Every image carries at least one 48-byte `CookedMeshLod`:

| Field | Meaning |
| --- | --- |
| `first_vertex`, `vertex_count` | compact vertex range owned by the level |
| `first_index`, `index_count` | index range owned by the level |
| `first_submesh`, `submesh_count` | submesh range owned by the level |
| `screen_size` | projected-diameter threshold in `(0, 1]`; LOD0 is `1.0` |
| `geometric_error` | accumulated relative simplification error |

Validation rules enforced by `parse_cooked_mesh`:

- LOD0 starts at index/vertex/submesh zero, has `screen_size == 1.0`, and zero
  error.
- Levels tile the arrays contiguously with strictly decreasing `screen_size`,
  non-increasing vertex/index counts, and non-decreasing error.
- Every index of a level points inside that level's own vertex range, and every
  submesh of a level stays inside its index range.
- The coarsest level ends exactly at the end of all three arrays, so there is
  no unreferenced tail.

Because LOD0 is a prefix, a v1-style single-level mesh is a v2 mesh with
`lod_count == 1`. `encode_cooked_mesh` synthesizes that record when a caller
builds a `CookedMesh` without a chain.

## Screen-size selection

`whale/asset/Lod.h` mirrors UE's `ComputeBoundsScreenSize` /
`ComputeBoundsDrawDistance` (`Engine/Private/SceneManagement.cpp`):

```
screen_multiple = max(0.5 * P[0][0], 0.5 * P[1][1])
coverage        = 2 * screen_multiple * radius / max(1, distance)
```

Selection walks the chain coarse-to-fine and returns the highest level whose
`screen_size` is still strictly greater than the coverage (UE's
`ScreenSize > coverage` test). Coverage at or above 1.0, an empty chain, or a
non-finite coverage selects LOD0.

## Cooker LOD generation

`tools/cooker/src/LodCook.cpp` uses meshoptimizer v0.25:

1. Each submesh of the previous level is simplified independently with
   `meshopt_SimplifyLockBorder`, so material draw ranges survive and open
   borders keep their exact vertex positions. Adjacent submeshes therefore
   cannot crack at a transition.
2. Target triangle count is `max(min_triangles, triangles / reduction)`; a
   submesh that cannot shrink is copied verbatim and does not break the chain.
3. Survivors are compacted with `meshopt_optimizeVertexFetch`, index order is
   improved per draw range with `meshopt_optimizeVertexCache`, and the level is
   appended to the shared arrays.
4. Levels stop when `levels` is reached, the screen-size clamp repeats, or a
   level fails to reduce the index count.

Defaults: 3 levels, reduction 2, `min_triangles = 8`, `target_error = 0.01`,
`min_screen_size = 0.05`. All values are deterministic integers/floats, and
tests assert byte-identical cooked output across runs and directories.

Manifest overrides on a `mesh` asset: `lods`, `lod_reduction`,
`lod_min_triangles`, `lod_target_error`, `lod_min_screen_size`,
`lod_lock_border`. CLI: `--lods`, `--no-lods`, `--lod-reduction`,
`--lod-error`.

## HLOD proxy merge

`merge_hlod_proxy` merges selected levels of several cooked meshes into one
proxy:

- Source order is the manifest order; output is deterministic.
- Every source triangle is copied (no welding or decimation at merge time), so
  triangle count equals the sum of the selected source levels and the bounds
  are the union of the transformed vertices.
- Optional `Mat4` per source transforms position/normal/tangent into proxy
  space; the default identity suits geometry already baked at cook time.
- Submesh ranges are rebased and material indices are shifted into disjoint
  blocks by default (`auto_material_base`), preserving draw separation.
- The proxy is flagged `kCookedMeshFlagsHlodProxy` and then runs the same LOD
  chain builder. Meshlets are not built for proxies (they would describe the
  merged surface, not a cluster of the original).

Manifest form:

```json
{ "name": "courtyard_hlod", "type": "hlod",
  "sources": ["courtyard", "column", "statue"], "lod": 0 }
```

Sources become normal manifest dependencies, so cooks are ordered and the
incremental cache invalidates when any source changes. The manifest records
`importer = "hlod"` and `kManifestAssetFlagHlod`. The proxy transition screen
size is deliberately not stored in the mesh: distance switching and fade belong
to G3.

## Integration notes / gaps

- `renderer::AssetUploader::upload_mesh` uploads LOD0 only until G3 adds a
  per-LOD draw path; the cooked file already contains all levels.
- HLOD proxies assume a project-wide material table after the automatic
  material-block shift. There is no cooked material product yet (R8).
- No village-scale clustering: the cooker merges an explicit source list, as
  G3 will do for world-partition cells.
- Meshlets are built for LOD0 only.
