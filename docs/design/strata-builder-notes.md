---
title: "Strata builder notes (Room A behavior spec)"
---
# Strata builder notes (Room A behavior spec)

Status: research note, pre-implementation. Base commit `8295cbe`.

This is a Room A artifact under `docs/design/clean-room-policy.md`: it records behavior,
limits, invariants, and budgets observed in the licensed reference builder, with `path:line`
citations. It contains no copied code and no byte-compatible format description. The
implementation lane (Room B) must work from this document plus public references only, and
must not open the reference tree.

Naming: the reference technology is called "the reference builder" below; the shipped feature
is **Strata**. Upstream path names appear only inside citations so the provenance is auditable.

Citation prefixes:

| Prefix | Root |
| --- | --- |
| `NB/` | `resources/UnrealEngine/Engine/Source/Developer/NaniteBuilder/` |
| `MBC/` | `resources/UnrealEngine/Engine/Source/Developer/MeshBuilderCommon/` |

All citations are relative to those roots and were read at `8295cbe`.

---

## 0. Inventory and coverage

39 files, ~470 KB. Every file below was read in full.

| File | Role |
| --- | --- |
| `NB/NaniteBuilder.Build.cs` | module deps: GeometryCore, RenderCore, NaniteUtilities, QuadricMeshReduction, metis, MikkTSpace, Embree |
| `NB/Public/NaniteBuilder.h` | public build interface, input/output structs, section cap, assembly input |
| `NB/Private/NaniteBuilder.cpp` | module, input validation, intermediate build, trim, fallback, encode orchestration, version key |
| `NB/Private/NaniteIntermediateResources.h` | intermediate product (DAG + sections + counts + flags) |
| `NB/Private/Cluster.h`, `Cluster.cpp` | cluster representation, vertex packing, adjacency, simplify, merge, split, voxelize, material ranges, sanitize |
| `NB/Private/ClusterDAG.h`, `ClusterDAG.cpp` | leaf clustering, grouping, DAG reduction, curve clustering, trim cut |
| `NB/Private/GraphPartitioner.h`, `GraphPartitioner.cpp` | METIS graph partitioning, locality links, deterministic recursive bisect |
| `NB/Private/BVHCluster.h`, `BVHCluster.cpp` | SAH sweep partitioner used for voxel clusters |
| `NB/Private/NaniteAssemblyBuild.h`, `NaniteAssemblyBuild.cpp` | merge per-part DAGs into an assembly DAG, instance transforms, bone influence remap |
| `NB/Private/NaniteDisplace.cpp` | adaptive tessellation + displacement map sampling |
| `NB/Private/NaniteRayTracingScene.h`, `NaniteRaytracingScene.cpp` | Embree scene wrapper used by voxelization |
| `NB/Private/Encode/NaniteEncode.h`, `NaniteEncode.cpp` | encode pipeline, page writer, disk/GPU page layout, relative encoding, curve hierarchy, assembly encoding, stats |
| `NB/Private/Encode/NaniteEncodeShared.h` | page sections/sizes, page streams, encoding info, bit writer |
| `NB/Private/Encode/NaniteEncodeConstrain.cpp`, `.h` | vertex-window constraint (FIFO), cluster splitting, verification |
| `NB/Private/Encode/NaniteEncodeGeometryData.cpp`, `.h` | per-cluster attribute/position encoding, vertex references, vertex maps |
| `NB/Private/Encode/NaniteEncodeHierarchy.cpp`, `.h` | top-down BVH build, assembly refs, bone lists, page depth, hierarchy packing |
| `NB/Private/Encode/NaniteEncodeMaterial.cpp`, `.h` | material range packing, material stats |
| `NB/Private/Encode/NaniteEncodePageAssignment.cpp`, `.h` | page budget packing, group parts, page range keys |
| `NB/Private/Encode/NaniteEncodeFixup.cpp`, `.h` | page dependencies, group fixups, leaf-flag fixup, fixup chunk |
| `NB/Private/Encode/NaniteEncodeSkinning.cpp`, `.h` | influence compaction, weight quantization, brick/palette bone selection |
| `NB/Private/Encode/NaniteEncodeVertReuseBatch.cpp`, `.h` | vertex-reuse batch sizing and packing |
| `NB/Private/Encode/NaniteEncodeRayTracing.cpp` | per-cluster compressed BVH8 (present but not wired into encode) |
| `NB/Private/Encode/NaniteEncodeTriStrip.cpp`, `.h` | combined constrain + stripify path (alternate to FIFO) |
| `MBC/Public/NaniteHelper.h`, `MBC/Private/NaniteHelper.cpp` | fallback target normalization, assembly setting inheritance |

Skipped: none.

Not present in this checkout: the public definitions header (cluster/page/UV limits) and the
runtime resources header are outside `resources/UnrealEngine` as vendored here. Numeric limits
below are therefore taken from `static_assert`s, `check`s, comments, and array sizes in the
files above; where a limit is only known by name it is marked **external**.

---

## 1. Input contract

### 1.1 Mesh payload

`NB/Public/NaniteBuilder.h:90-111` defines the input:

| Field | Meaning |
| --- | --- |
| `Vertices` | build vertex arrays (position, normal = tangent Z, tangent X/Y, color, N UV sets, N bone influences, optional curve radius) |
| `TriangleIndices` | flat `u32` index buffer |
| `TriangleCounts` | partition of the index buffer into independent meshes (assemblies / multi-mesh) |
| `MaterialIndices` | one material index **per triangle** |
| `Sections` | material sections with index ranges, used only to derive `MaterialIndices` and fallback sections |
| `VertexBounds` | caller-provided bounds, used for locality sorting and trim error |
| `NumTexCoords`, `NumBoneInfluences` | active channels |
| `CurveCounts`, `CurveIndices`, `CurveSkinningIndex` | optional hair/curve payload (mutually exclusive with triangles) |

The caller is expected to have produced one material index per triangle; the builder offers
`BuildMaterialIndices` for that (`NB/Private/NaniteBuilder.cpp:1125-1170`). It rejects a mesh
with zero sections or more than 64 sections and any section whose material index is ≥ 64
(`:1127-1149`). The same 64-material cap is enforced again inside the intermediate build for
callers that supply `MaterialIndices` directly (`:639-653`). The cap exists because the
cluster builder indexes fixed-size per-material tables (`NB/Public/NaniteBuilder.h:19`).

The vertex format is chosen from the data, not from the material (`NB/Private/NaniteBuilder.cpp:689-694`):
UV count is clamped to the platform UV maximum, bone influences come from the input, tangents
are present only when explicitly requested, curve radius only for curve inputs, and color only
when the color array matches the vertex count. This choice is global for the whole build, so
mixed inputs are widened rather than split.

### 1.2 Per-vertex layout

`NB/Private/Cluster.h:46-88` defines a packed float layout with this fixed order:

1. position (3)
2. normal (3)
3. tangent X (3) and tangent Y sign (1), only if tangents are enabled
4. curve radius (1), only for curves
5. linear color (4), only if present
6. UV pairs (2 each)
7. bone influence pairs `(index, weight)` (2 each)

Stride is computed from the flags (`:79-87`), and all attribute copying/lerping uses that
stride (`:90-155`). Consequences worth preserving in our design: the vertex record is
self-describing only through the global format flags, and bone influences are stored as
float pairs until encode.

### 1.3 Rejections and preconditions

| Condition | Behavior | Citation |
| --- | --- | --- |
| 0 triangles and 0 curves, not an assembly | hard fail with warning | `NB/Private/NaniteBuilder.cpp:630-634` |
| material index ≥ 64 | hard fail, mesh renders without Strata | `:639-653`, `:1140-1148` |
| > 64 sections | hard fail | `:1127-1134` |
| triangle and curve counts both non-empty | assert | `:662` |
| curve input with voxel level ≠ 0 or shape preservation ≠ none | assert | `:663-668` |
| material index missing per triangle | assert on count match | `:1166-1167` |

The public interface returns `false` rather than throwing; callers fall back to the classic
mesh path. That is the contract our cooker should mirror: validation is a *product decision*
(`Strata` vs plain mesh), never a crash.

### 1.4 Assembly input

An assembly is a list of nodes (part index + transform + optional bone influences) plus
prebuilt part resources and a material remap per part (`NB/Public/NaniteBuilder.h:26-48`).
Part settings are forced enabled and inherit the parent's shape-preservation, tangent, UV-lerp,
edge-length, ray, voxel, and opacity settings (`MBC/Private/NaniteHelper.cpp:33-49`). This
matters because a part is built before the assembly exists and must be built with the same
attribute policy.

### 1.5 Fallback policy

`MBC/Private/NaniteHelper.cpp:10-31` normalizes the fallback target:

- `Auto`: 100 % triangles and relative error 0 when the mesh is not an assembly and is below
  the fallback triangle threshold setting; otherwise a configured auto relative error
  (1.0 default, 2.0 for the ray-tracing proxy).
- `PercentTriangles`: relative error forced to 0.
- `RelativeError`: percent forced to 1.

The builder also decides whether a fallback is "reduced" at all
(`NB/Private/NaniteBuilder.cpp:988-1002`). If neither the Nanite mesh nor either fallback is
reduced, the input mesh is handed through unchanged. The intermediate DAG is skipped entirely
when nothing consumes it (`:1006-1012`).

---

## 2. Leaf clusters and partition limits

### 2.1 Leaf size

The leaf cluster target is **128 triangles**, with a minimum partition size of 124
(`NB/Private/Cluster.h:270`, `NB/Private/ClusterDAG.cpp:144`). Grouping uses **8..32 clusters**
(`NB/Private/ClusterDAG.cpp:738-739`). Parent clusters target `MaxClusterSize - 2` triangles
per parent and retry with a 2-triangle smaller target down to half the max if the merged
cluster cannot be split into the expected parent count (`:1478`, `:1578-1595`).

After simplification, a cluster may exceed the vertex cap. Encode splits it in half by triangle
range until it fits, appending the second half to the same group (`NB/Private/Encode/NaniteEncodeConstrain.cpp:286-298`).
So the true invariant is not "≤ 128 tris" but:

- triangle cap enforced during partition and parent split;
- vertex cap enforced after encode-time constraint and splitting;
- a split cluster shares the group's LOD metadata but is a distinct cluster record.

### 2.2 Adjacency and partitioning

Leaf adjacency is by *position* hashing of edges, not by index equality
(`NB/Private/ClusterDAG.cpp:51-112`): an edge hash maps identical positions, a disjoint set
unions triangles across shared edges, and edges shared by more than two triangles take a
slower sorted path to stay deterministic (`:87-104`). This welds split vertices that coincide
in space, which is what makes cracks across UV/smoothing seams unlikely.

Partitioning is graph-based (`NB/Private/GraphPartitioner.cpp:34-124`, `:126-295`): a weighted
graph of triangle adjacency (shared edges weight `4*65`) plus Morton-sorted locality links
(weight 1) is recursively bisected. Locality links connect the ~5 nearest spatial neighbours
in the same connected component and same material group, and skip over whole islands
(`NB/Private/GraphPartitioner.h:75-219`). The partitioner is deterministic when threaded
because ranges are sorted after the parallel bisect (`NB/Private/GraphPartitioner.cpp:339-343`).

A SAH sweep partitioner exists as an alternative for voxel bricks
(`NB/Private/BVHCluster.h:46-141`): split along the best axis only at positions that keep the
partition count minimal, using an area-like cost.

### 2.3 Cluster contents

A cluster stores (`NB/Private/Cluster.h:213-331`): local vertex array, triangle indices,
per-triangle material indices, optional curve indices/skinning, external-edge counts per
corner, bounds, sphere bounds, LOD bounds, LOD error, parent LOD error, edge length, surface
area, GUID, mip level, group/page indices, material ranges, quantized positions, and optional
brick data.

Every leaf is marked by negating its edge length (`NB/Private/ClusterDAG.cpp:217-218`,
`:588`). The sign is used as a cheap leaf flag in the reducer (`:1421`). Cluster GUIDs are the
deterministic identity used for sorting: leaves use `(begin << 32) | end` (`NB/Private/Cluster.cpp:137`, `:209`);
parents hash their own GUID with each child GUID (`:448`); split children hash the source GUID
with the triangle range (`:276`).

### 2.4 Bounds and error bookkeeping

`Bound()` recomputes the box, sphere, max edge length, and surface area from positions, and
initializes LOD bounds to the sphere (`NB/Private/Cluster.cpp:1445-1507`). Surface area is the
sum of triangle areas (or curve segment `length * radius`). Edge length is the longest edge,
used as a leaf marker and as a scale hint to the simplifier.

`SimplifyTriangles` (`NB/Private/Cluster.cpp:955-1153`) does the following, in order:

1. Compute per-UV-channel UV area and set a high material bit on mirrored triangles to force
   an attribute seam (`:962-987`).
2. Scale positions by a power of two so the average triangle size lands near 0.25; the
   scaling only changes the float exponent, so it is lossless (`:989-1005`).
3. Build attribute weights: normal 1.0, tangent 0.0625, tangent sign 0.5, color 0.0625,
   UV weight derived from average UV size unless UV lerp is disabled, bone influences 0 so the
   nearest source vertex is copied wholesale (`:1007-1063`).
4. Lock every external-edge endpoint so borders cannot move (`:1067-1084`).
5. Simplify to a triangle target and an error limit, with edge weight 2.0 and an optional max
   edge length factor (`:1086-1094`).
6. Optionally preserve area or shrink the triangle group with the most surface-area loss
   (used for foliage ray-tracing bias) (`:1099-1113`).
7. Write back compacted arrays, restore scale, recompute which locked edges survived, and
   return the error scaled back to world units (`:1115-1152`).

The returned error is what becomes the parent's error budget; it is measured in world units,
not relative units.

---

## 3. DAG construction and parent error

### 3.1 Level loop

`ReduceMesh` (`NB/Private/ClusterDAG.cpp:1078-1315`) repeats until a level contains exactly one
cluster and that cluster is a triangle cluster (or the curve/voxel equivalent):

1. Accumulate level bounds, external edges, and min/avg/max LOD error for logging (`:1105-1134`).
2. Stop on a single non-empty triangle/curve cluster (`:1137-1153`). A single *voxel* cluster
   may continue for up to `ExtraVoxelLevels` (2 for non-assembly) to reach the 64/32-brick
   root (`:1148-1151`, `:671`).
3. Split the level into triangle, curve, and voxel subsets; if any subset has exactly one
   member it is folded back into the others to avoid a degenerate single-child level
   (`:1187-1221`).
4. Group clusters by connectivity, assign groups to pages later, and compute the maximum number
   of parents from group element count (`:741-759`, `:1229-1233`).
5. Reduce each group in parallel; parent clusters are allocated from a conservative range and
   the array is trimmed to the atomic count afterwards (`:1156-1171`, `:1235-1247`).
6. Sort newly created parents by GUID for determinism (`:1253-1269`).

A level with ≤ 32 clusters becomes a single group and is reduced directly (`:1173-1185`).

### 3.2 Grouping

`GroupTriangleClusters` (`NB/Private/ClusterDAG.cpp:761-848`):

- ≤ 32 clusters: one group, no partition.
- Otherwise: find adjacency across cluster borders by hashing external edge endpoints
  (`:604-736`), union adjacent clusters, build a graph with cost
  `shared_edges * (siblings ? 12 : 16) + 4`, add Morton locality links, and partition into
  8..32-cluster groups (`:790-847`).
- Adjacency is validated as bidirectional and no instanced cluster may have adjacency
  (`:720-733`).

The "siblings" discount prefers keeping clusters that came from the same previous parent
together, which reduces error growth across levels.

Curves are grouped by k-means over cluster sphere centers into groups of at least 8
(`:850-893`). Voxel clusters are grouped by their generating group and instance, then merged
pairwise by smallest union sphere until groups are in the 8..32 range (`:895-1076`).

### 3.3 Parent merge and error

`ReduceGroup` (`NB/Private/ClusterDAG.cpp:1389-1616`):

1. Transform instanced children into local space (bounds, LOD bounds, error scale by max axis
   scale, area by squared scale) (`:1427-1447`).
2. Union child sphere bounds and LOD bounds; parent LOD error is the max of child LOD errors;
   mip level is max child mip + 1 (`:1449-1457`).
3. Merge children into one cluster and simplify to `NumParents * (MaxClusterSize - 2)`
   triangles (`:1478-1489`); voxel groups instead voxelize and split by SAH
   (`:1500-1561`).
4. If splitting fails, reduce the target by 2 and retry from a fresh merge; continuing from a
   partially simplified cluster would corrupt external edges and error
   (`:1567-1595`).
5. The group's parent error is `max(previous parent error, simplification error)` (`:1598`).
6. **All parent clusters of the group share the same LOD bounds and LOD error**, and all get
   the generating group index (`:1600-1606`). This is the key invariant: a parent group is an
   atomic LOD step, so its clusters can never be selected independently at runtime.
7. Assembly instances referenced by the group inherit the group's LOD bounds/error
   (`:1608-1615`).

Two error fields therefore travel with every cluster:

- `LODError`: how much this cluster differs from its children (its own simplification error).
- `ParentLODError`: the error of the group that owns this cluster, i.e. the error at which
  this cluster must be replaced by its parent.

Both are quantized to FP16 in the packed cluster (`NB/Private/Encode/NaniteEncode.cpp:160`,
`:229-230`). The hierarchy stores the leaf part's minimum error and the group's parent error
as an FP16 pair, with the minimum rounded *down* so it never overstates quality
(`NB/Private/Encode/NaniteEncodeHierarchy.cpp:607`, `:579-590`).

### 3.4 LOD cut selection

`FindCut` (`NB/Private/ClusterDAG.cpp:1618-1756`) is the reference for both trim and fallback:

- Start at the root group and add its clusters.
- Use a max-heap ordered by `LODError` (scaled by instance transform for assemblies).
- Pop the highest-error cluster; stop if it has no generating group or is mip 0.
- Stop when the triangle budget or error target is met, with an optional overshoot window so
  the simplifier can choose a finer cut near the target (`:1694-1702`).
- Otherwise replace the cluster with all children of its generating group (all parents are
  siblings), maintaining `min error` monotonicity (`:1715-1754`).
- Assembly part roots are force-included so a cut never leaves a dangling instance
  (`:1646-1653`, `:1744-1747`).

The checks `LODError <= MinError` and `child error <= MinError` (`:1718`, `:1750`) are the
monotonicity contract our runtime will also need.

### 3.5 Assembly merging

`AddAssemblyParts` (`NB/Private/NaniteAssemblyBuild.cpp:195-362`) flattens the node list into
per-part instances, builds a transform per node (multiplying the composed bind pose for
bone-relative nodes), then for each part:

- copies only non-trimmed groups of mesh 0 and remaps group indices and material indices
  (`:58-126`);
- adds each instance's root cluster to the base mesh level as an *instanced* cluster reference
  (`:128-144`);
- merges part counts and bounds, scaled by instance transforms (`:28-45`).

Limits: nested assemblies are rejected (`:310-316`); total transforms must fit the hierarchy
transform field (`:351-359`). Bone influences are normalized, quantized to 8-bit weights,
deduplicated, and remapped from skeleton to unified bone space *after* the bind-pose
calculation (`:147-193`, `:258-296`).

---

## 4. Trim, fallback, and displacement

### 4.1 Trim

Trim is a DAG cut applied after reduction (`NB/Private/NaniteBuilder.cpp:780-810`):

- Triangle target = `input_triangles * KeepPercentTriangles`.
- Error target = `TrimRelativeError * 0.01 * sqrt(min(2 * DAG surface area, input vertex bounds surface area))`.
- All groups are marked trimmed, then the groups touched by the cut are cleared (`:789-792`).
- Surviving clusters get `GeneratingGroupIndex = none` and a **negative edge length**
  (`:798-804`), so they behave as leaves that cannot be expanded.
- Reported input triangle/vertex counts are replaced by the trimmed totals (`:806-807`).

Trim does not delete clusters; it flags groups so page assignment and fixups skip them
(`NB/Private/Encode/NaniteEncodePageAssignment.cpp:148-149`,
`NB/Private/Encode/NaniteEncodeFixup.cpp:72-73`). Trimmed survivors contribute zero LOD error
to their part (`PageAssignment.cpp:356`).

### 4.2 Fallback and coarse representation

A reduced fallback is built from the *same DAG* as the cluster LOD mesh, not from the source mesh
(`NB/Private/NaniteBuilder.cpp:815-926`). It:

1. Merges the section list of the input and all assembly parts by material, using the part
   material remaps and de-duplicating sections (`:846-875`).
2. Calls `FindCut` with target triangles and target error, then merges the selected clusters
   into one coarse cluster and simplifies it (`:439-459`).
3. Forces at least 64 triangles and limits the simplifier to `min(target, 256)` triangles
   (`:449`, `:459`).
4. Rebuilds the section table from the coarse cluster's material ranges, preserving the
   original section order and keeping empty sections so material slots do not shift
   (`:532-569`).
5. Recomputes tangents with MikkTSpace when the build did not carry explicit tangents and
   UVs exist (`:572-577`).

The fallback is therefore guaranteed to be a subset-consistent approximation of the same
surface, not an independent decimation.

### 4.3 Displacement

`PreprocessMesh` only tessellates when displacement maps exist, the input has exactly one
triangle group, and trim error is non-zero (`NB/Private/NaniteBuilder.cpp:603-617`). The
tessellation target is `1.5 * TrimRelativeError * 0.01 * sqrt(min(2 * surface area, bounds area))`
(`NB/Private/NaniteDisplace.cpp:149-166`). It samples displacement per material by UV channel,
uses affine interval arithmetic to bound the displacement error over a triangle, and chooses
the number of samples from the UV footprint in texels (`:18-138`). The result is a denser
triangle mesh plus recomputed tangents; curve radius is asserted absent (`:264-265`).

---

## 5. Encode pass order

`Encode` (`NB/Private/Encode/NaniteEncode.cpp:1524-1666`) is strictly ordered, and several
passes depend on earlier mutations:

| # | Pass | Why the order matters | Citation |
| --- | --- | --- | --- |
| 1 | Encode assembly transforms | transforms must exist before hierarchy leaves | `:1533-1536` |
| 2 | Sanitize all vertices | later code assumes finite, clamped data | `:1540-1546` |
| 3 | Curve hierarchy data | reorders curves into persistent/faded halves and sets fading index | `:1548-1551` |
| 4 | Remove degenerate triangles | constraint pass asserts non-degenerate indices | `:1553-1556` |
| 5 | Build material ranges | ranges must exist before constraint and batches | `:1558-1561` |
| 6 | Constrain clusters (+ verify) | reorders and duplicates vertices for the access window; may split clusters | `:1563-1573` |
| 7 | Build vertex-reuse batches | depends on final triangle order per material range | `:1575-1578` |
| 8 | Quantize positions | must run *after* constraint/splitting, because splits change cluster bounds | `:1580-1583` |
| 9 | Choose precisions, quantize bone weights | precision is global; weights are snapped before influence analysis | `:1586-1608` |
| 10 | Material stats | stats are computed after possible resplits | `:1610-1613` |
| 11 | Encoding infos | per-cluster bit widths for every attribute and section | `:1620-1623` |
| 12 | Assign pages | needs per-cluster GPU sizes and page budget | `:1625-1633` |
| 13 | Mesh bounds | needs final part/page assignment | `:1635-1638` |
| 14 | Build hierarchies | needs part list, page range keys, and bone influence info | `:1640-1643` |
| 15 | Page dependencies + fixups | needs page ranges and hierarchy node refs | `:1645-1648` |
| 16 | Final page hierarchy depth | needs dependencies | `:1650-1653` |
| 17 | Write pages | emits disk bytes, fixup chunks, bulk data | `:1655-1658` |
| 18 | Optional stats | reads final page sizes | `:1660-1663` |

The outer build (`NB/Private/NaniteBuilder.cpp:973-1123`) wraps this with:

1. decide assembly / fallback reduction / whether the DAG is needed (`:986-1012`);
2. preprocess (displacement), validate, add meshes and curves, merge assembly parts, reduce
   each mesh, apply trim (`:619-813`);
3. build fallback and ray-tracing fallback from the same intermediate (`:1019-1043`);
4. copy counts and call encode (`:1055-1074`);
5. optionally serialize and compress for stats (`:1084-1095`).

---

## 6. Hierarchy encoding

### 6.1 Shape

The hierarchy is a bounding volume tree of fixed fanout (the fanout constant is external;
arrays are sized by `NANITE_MAX_BVH_NODE_FANOUT`, `NB/Private/Encode/NaniteEncodeHierarchy.cpp:33-45`).
Each child slot holds:

- LOD sphere (center + radius),
- box (center + extent),
- minimum LOD error of the subtree,
- maximum parent LOD error,
- child start reference (next node index, or 0xFFFFFFFF for a leaf part),
- cluster-group-part index (or none for an internal node),
- assembly transform index,
- optional bone index list.

`PackHierarchyNode` (`:592-660`) stores these per slot. Leaves carry the page range key of
their group; internal slots carry an invalid range key (`:610-627`). Group part size and
assembly transform index share one field (`:628-630`). Bone lists are two 16-bit indices per
dword and are stored in a side array; the offset is fixed up after all hierarchy nodes are
allocated so it is relative to the hierarchy base (`:912-927`).

### 6.2 Build strategy

The reference deliberately does **not** build one mixed-LOD BVH. Instead
(`NB/Private/Encode/NaniteEncodeHierarchy.cpp:691-836`):

1. Emit one leaf node per cluster-group part, bucketed by `group.MipLevel + 1`.
2. Emit assembly instance nodes at mip 0, each referencing a part root and carrying its
   transform.
3. Build one top-down hierarchy per mip bucket (`:810-830`).
4. If a level root is an incomplete node, discard it and promote its children, so the level
   root is always full or a leaf (`:819-828`).
5. Build a hierarchy *of the level roots*: the last three level roots hang directly off the
   top root, and the remaining roots form one top-down subtree below it
   (`:481-513`, `:832`).

The rationale is stated in the source: mixing LODs in one BVH lets coarse clusters inflate
bounds and error metrics, while separate per-LOD trees give predictable traversal
(`:794-808`).

Node sorting inside a level is a top-down complete tree with at most one partially filled
level, using N binary splits along the best axis by surface-area cost
(`:343-417`, `:419-479`).

### 6.3 Recursive emission and instancing

`BuildHierarchyRecursive` (`:175-331`) walks the intermediate tree:

- A leaf child references a cluster-group part; for an instanced root part it takes LOD bounds
  and parent error from the instance and inverse-transforms them back to part space, and marks
  the node instance-dependent (`:213-251`).
- An internal child recurses; if the child subtree is not instance-dependent its node index is
  cached and shared across instances (`:252-270`). Sharing is explicitly disabled when parent
  error differs per instance (`:262-267`).
- Internal slot bounds and LOD spheres are unions of transformed grandchild bounds; min error
  is the min, max parent error is the max, and bone lists are merged with overflow detection
  (`:272-326`).

Bone list merging (`:60-111`) keeps sorted unique indices, rejects a set if any child has an
empty list (meaning "too many bones"), and caps the list at the hierarchy bone limit.

### 6.4 Page depth

`CalculatePageHierarchyPartDepths` records, per page, the deepest leaf reachable from the root
(`:515-537`). `CalculateFinalPageHierarchyDepth` then propagates depth through page
dependencies so every page's parts are reachable from at least one dependency; if a page's
parts are deeper than all its dependencies, the dependency with the greatest depth is raised
(`:541-576`). Pages cannot be streamed in an order that hides their geometry.

---

## 7. Pages and streaming

### 7.1 Budgets

`TryAddClusterToPage` (`NB/Private/Encode/NaniteEncodePageAssignment.cpp:91-119`) accepts a
cluster only if, after adding it:

- total GPU bytes fit the page class budget (root page budget vs streaming page budget), and
- cluster count fits the page class maximum.

The GPU size of a cluster is computed before page assignment from its encoding info
(`NB/Private/Encode/NaniteEncodeGeometryData.cpp:344-497`):
cluster header + material table + vertex-reuse batch info + decode info + index bytes +
optional bone influence bytes + position bytes + attribute bytes + brick bytes. Extended data
has a reserved section and a size check but is never populated by the current builder
(`NB/Private/Encode/NaniteEncode.cpp:696-701`, `:873`).
Per-page array sections (cluster bone influences, voxel bone influences) are sized by the
page-wide *maximum* influence count, so adding a cluster can retroactively grow every cluster's
share; that is why the page is recomputed on every try (`PageAssignment.cpp:98-109`).

Page classes and their byte/cluster limits are external constants; the code proves they are
two classes (root vs streaming) with independent byte and cluster caps
(`PageAssignment.cpp:111-112`).

### 7.2 Ordering and page ranges

Groups are visited in a deterministic permutation: assembly part first, then descending mip
level, then Morton order of the LOD sphere center, with the Morton key inverted on odd mip
levels so the end of one level is near the start of the next
(`NB/Private/Encode/NaniteEncodePageAssignment.cpp:14-72`). Sorting by mip first guarantees
no cyclic page dependencies (`:14-15`).

Each group records a `PageRangeKey`: start page, page count (or range count), a multi-range
flag, and a "has streaming pages" flag (`:228-234`). Instanced clusters can live in pages
outside their group's range; those pages are sorted and consolidated into consecutive ranges,
and the group switches to a multi-range key with the range list stored in a lookup table
(`:236-343`). If the lookup index or range count exceeds the key's address space, page
assignment fails and the build reports an internal-limit error rather than asserting
(`:334-341`).

Within a group, clusters are sorted by sphere center along `(1,1,1)` with GUID as tiebreak
before assignment (`:74-89`). Each page also stores a list of group *parts* (contiguous runs of
one group's clusters on that page) with bounds and min LOD error (`:345-363`).

### 7.3 Page payload

`FPageSections` (`NB/Private/Encode/NaniteEncodeShared.h:14-86`) fixes the GPU section order:

1. page header
2. cluster headers
3. cluster bone influences (16-aligned)
4. voxel bone influences (16-aligned)
5. material table
6. vertex-reuse batch info
7. bone influence data
8. brick data
9. extended data
10. decode info
11. index data
12. position data
13. attribute data

Sections that can grow per page are padded to 16 bytes; index/position/attribute sizes are
already 4-byte aligned by construction. `WritePages` emits the disk image in a different order
(`NB/Private/Encode/NaniteEncode.cpp:767-1032`):

1. page disk header,
2. per-cluster disk headers,
3. GPU page header + cluster headers in structure-of-arrays order,
4. cluster bone influence table in SoA,
5. voxel bone influence table in SoA,
6. material table,
7. vertex-reuse batch info,
8. bone influence stream,
9. brick stream,
10. extended data,
11. decode info (UV headers, optional bone header),
12. index data (or strip data + strip bitmasks),
13. page-cluster map,
14. per-cluster vertex-reference bitmask,
15. vertex references split into high-byte and low-byte halves,
16. low/mid/high byte attribute streams.

The page disk header declares cluster count, raw-float4 count, vertex-ref count, and offsets
to the strip bitmask and vertex-ref bitmask (`:42-51`, `:1017-1026`). Raw float4 data is
whatever precedes the byte streams; its size must be 16-byte aligned (`:1014-1015`). Cluster
disk headers point at decode info, index data, page-cluster map, vertex refs, and the three
byte streams (`:53-67`, `:1028-1029`).

The GPU page header packs cluster count (16 bits) and the page's max cluster/voxel bone
influence counts (8 bits each) into one dword plus three padding dwords (`:32-40`).

### 7.4 Root vs streaming storage

Pages are split into a root prefix and a streaming suffix. Root page data goes to a resident
bulk buffer, streaming pages to a separate bulk buffer marked not-inline; each page's streaming
state records bulk offset, bulk size, and page size (`NB/Private/Encode/NaniteEncode.cpp:1036-1082`,
`:1099-1104`). The number of root pages is derived from a target residency in KB, with a
minimum of one page (`:1150-1154`, `:1627-1632`).

### 7.5 Relative encoding

A streaming page may encode vertices relative to pages it depends on. The dependency graph is
built from page streaming states; root-page dependencies are ignored for chain depth because
root pages are always resident. A recursive pass marks pages relative and caps the dependency
chain at 6; if a page would exceed the cap it is coded absolutely and the chain resets
(`NB/Private/Encode/NaniteEncode.cpp:492-518`, `:22-24`). Root pages are never relative, and
pages whose only dependencies are root pages are always relative (`:558-580`).

### 7.6 Dependencies and fixups

`CalculatePageDependenciesAndFixups` (`NB/Private/Encode/NaniteEncodeFixup.cpp:17-254`):

- Every part records which group and page it belongs to; every cluster with a generating group
  records the parent parts that will need to point at it (`:47-63`).
- The **last page** of a group owns the group's fixup record. Earlier pages add that page to
  their "reconsider" list (`:77-92`).
- Every page of the group depends on all pages of the parent parts' groups (`:94-105`).
- Each part fixup carries the part's page, start cluster index in that page, leaf counter, and
  every hierarchy location (node + child slot) where the part is installed (`:108-137`).
- For a non-root last page, each parent part gets a fixup listing the child's fixup page/index
  and the local cluster indices whose leaf flag must change; the parent part's leaf counter is
  incremented (`:140-184`).
- If a part has any leaf children, the sign bit of the hierarchy slot's min-error field is set
  to mark it non-leaf initially (`:186-199`).
- Page streaming states are then emitted with dependency ranges (`:201-214`).

The fixup chunk is a magic-tagged blob with counts followed by parallel arrays for group
fixups, part fixups, parent fixups, hierarchy locations, cluster indices, and reconsider pages
(`:324-421`).

Cluster flags (`streaming leaf`, `root leaf`, `root group`, `full leaf`) are set at pack time
(`NB/Private/Encode/NaniteEncode.cpp:164`) and corrected per page: when all of a generating
group's non-resident pages are either the current page or root pages, the streaming-leaf flag
is cleared; if the current page is not among them, root-leaf is also cleared; clusters with no
generating group get `full leaf` (`NB/Private/Encode/NaniteEncodeFixup.cpp:279-319`).

### 7.7 Validation asserted by the builder

- Every part has at most the maximum clusters per group (`PageAssignment.cpp:348`).
- A page's part list index is within the page table (`PageAssignment.cpp:349`).
- Root pages have no streaming range and no parent fixups (`Fixup.cpp:220-229`).
- A page owning a fixup for a group that spans root pages must depend on a root page
  (`Fixup.cpp:231-252`).
- Cluster count across pages never exceeds the cluster array, because trim can leave unused
  clusters (`Fixup.cpp:216`).

---

## 8. Material and attribute encoding

### 8.1 Material ranges

Triangles are sorted by material so each material forms one contiguous range
(`NB/Private/Cluster.cpp:2290-2439`). The sort is by triangle count descending, then material
index ascending, then original order (`:2309-2328`). Two invariants follow:

- range start is contiguous; the first range starts at 0;
- the first range has ≥ 2 triangles unless there is only one triangle in total, which makes a
  "length minus one" encoding unambiguous (`:2310-2312`, `:2354-2358`).

Ranges cover every triangle exactly once (`NB/Private/Encode/NaniteEncodeMaterial.cpp:114-124`).
Up to three ranges are packed inline in the cluster header using 6-bit material indices and
7-bit lengths; material 2's length is implicit (the remainder). More than three ranges use a
per-page table of 8-bit start, 8-bit length, 6-bit material index, and a 19-bit table offset
with a 6-bit range count in the cluster header (`:14-67`, `:111-180`). The table offset is
relative to the page's material table, which is why the table start is passed into the packer.

The 6-bit material field is why the whole build caps at 64 materials. The 7-bit/8-bit length
fields are why no range may exceed 128 triangles, which is guaranteed by the 128-triangle
cluster cap.

### 8.2 Vertex-reuse batches

Each material range is split into batches with at most 32 unique vertices and at most 32
triangles (`NB/Private/Encode/NaniteEncodeVertReuseBatch.cpp:88-144`). Batch triangle counts
are stored as `count - 1` in 5 bits; the number of batches per range is 4 bits. Batch counts
for up to three ranges are packed inline after the material info; beyond that they go to the
page's vertex-reuse stream (`:14-86`). The GPU can then fetch each batch's vertices once and
reuse them across its triangles.

### 8.3 Position encoding

Positions use a single global quantization scale per build:

- Precision is either user-specified or auto-derived as `7 - round(avg(log2(cluster extent)))`
  over mip-0 non-empty clusters, clamped to a minimum of 4 bits (`NB/Private/Encode/NaniteEncode.cpp:244-277`).
- The scale is halved for any cluster whose quantized bounds would not fit the per-axis bit
  budget; precision is reduced with it (`:281-314`).
- Each vertex is rounded to an integer; the cluster stores its integer minimum and the number
  of bits needed per axis (`:327-383`). Positions are rewritten to the quantized float values so
  every later pass sees exactly what the GPU will decode.
- Per-axis deltas are zigzag-encoded with the shortest wrap within the axis bit width and split
  into low/mid/high byte streams (`NB/Private/Encode/NaniteEncodeGeometryData.cpp:721-772`).
  The first predicted position is the midpoint of the cluster's quantized range.

The global scale is important: neighboring clusters must quantize to the same grid or cracks
appear at cluster borders.

### 8.4 Normal and tangent encoding

Normals use an octahedral projection quantized to `NormalPrecision` bits per axis. The encoder
searches the four neighboring code points around the naive quantization and picks the one with
the best dot product (`NB/Private/Encode/NaniteEncodeGeometryData.cpp:128-281`). Tangents are
encoded as an angle around the reconstructed normal plus one sign bit; the tangent frame is
rebuilt from the normal, and a degenerate tangent repeats the previous vertex's tangent
(`:283-342`, `:800-834`). Both are stored as zigzag deltas with per-component byte widths.

Tangent precision is 7 by default and normal precision 8 when set to auto
(`NB/Private/Encode/NaniteEncode.cpp:1590-1599`). If the mesh has no tangents, the tangent
section is omitted entirely rather than written as zeros.

### 8.5 UV encoding

UVs are encoded through a custom float representation where the `[0,1]` interval is treated as
denormal, giving uniform precision near zero and preserving float order when the encoded value
is read as an unsigned integer (`NB/Private/Encode/NaniteEncodeGeometryData.cpp:19-98`). Per
cluster and per channel, the encoder stores the minimum encoded value and the number of bits
needed for the range (`:453-480`); the cluster header stores per-channel bit offsets into the
attribute stream (`NB/Private/Encode/NaniteEncode.cpp:174-180`). Values are zigzag-delta coded
like positions (`GeometryData.cpp:882-905`).

The custom float's mantissa width is a build-time constant, so UV precision is uniform across
the mesh. The reference notes that this could become a build setting
(`GeometryData.cpp:453`).

### 8.6 Color and curve radius

Color is constant-mode when all vertices share one value; otherwise each channel stores an
8-bit minimum plus the number of bits needed for its range (`NB/Private/Encode/NaniteEncodeGeometryData.cpp:417-451`).
The cluster header carries the mode, the four minima, and the four bit widths
(`NB/Private/Encode/NaniteEncode.cpp:140-144`, `:188`).

Curve radius is quantized to a fixed bit count after scaling by the cluster's maximum radius,
and stored as a delta stream (`GeometryData.cpp:399-415`, `:836-852`). Triangles never carry a
curve radius; the simplifier asserts it is absent (`NB/Private/Cluster.cpp:1027-1028`).

### 8.7 Attribute stream order

For each cluster, after index data, the attribute stream writes: positions (skipped for voxel
clusters), normals, tangents, curve radius, color, each UV channel, then bone influences
(`NB/Private/Encode/NaniteEncodeGeometryData.cpp:744-929`). Only vertices that are not
referenced from another cluster are written; the rest are reconstructed from vertex references.

### 8.8 Vertex references

For each cluster vertex, the encoder searches:

1. each dependency page's vertex map, in dependency order;
2. the current page's already-emitted unique vertices.

A hit sets the cluster's vertex-reference bit and emits an 8-bit page-cluster-pair index plus
an 8-bit zigzag delta from the previous referenced vertex index; a miss emits the vertex into
the attribute stream (`NB/Private/Encode/NaniteEncodeGeometryData.cpp:511-606`). The page's
vertex map is keyed by the full vertex bytes, so a match is exact (`:935-963`). Voxel clusters
never use references, and the encoder notes that voxel vertices almost never match parents
(`:511`, `:947`).

This is the mechanism that makes relative page encoding cheap: a coarse page reuses the
vertices of its children instead of duplicating them.

### 8.9 Skinning

Per cluster (`NB/Private/Encode/NaniteEncodeSkinning.cpp:97-281`):

- Collect the distinct bone indices used, preserving first-use order, up to a cluster cap. On
  overflow, store no cluster bone list at all and fall back to instance bounds.
- Track the maximum number of influences per vertex and the maximum bone index; index bits are
  `ceil(log2(maxIndex+1))`.
- Weights are dropped when a vertex has one influence.
- Voxel clusters instead accumulate total weight per bone, keep the top N, quantize to an
  8-bit palette whose weights sum to 255, and pick one dominant bone per brick.

Weight quantization is largest-remainder with an exact target sum, with deterministic
tie-breaking by index (`:17-95`). Per-vertex weights are sorted descending and indices zeroed
when the weight is zero (`:307-328`).

---

## 9. Degenerate geometry and edge cases

| Case | Handling | Citation |
| --- | --- | --- |
| repeated-index triangle | removed before constraint | `NB/Private/Encode/NaniteEncode.cpp:1112-1148` |
| degenerate triangle at constraint | assert; removal must have run first | `NB/Private/Encode/NaniteEncodeConstrain.cpp:42` |
| NaN/Inf position, normal, tangent, UV, color, weight | clamped to finite ranges, normals default up, tangents default forward, color clamped to [0,1] | `NB/Private/Cluster.cpp:2441-2521` |
| zero-length normal | renormalized; if still invalid, sanitize default applies | `NB/Private/Cluster.cpp:17-51` |
| tangent not orthogonal to normal | projected and renormalized | `NB/Private/Cluster.cpp:26-36` |
| mirrored UV island | high material bits force an attribute seam during simplification, then are masked off | `NB/Private/Cluster.cpp:982-986`, `:1146-1150` |
| collapsed tangent frame | repeat previous tangent bits | `NB/Private/Encode/NaniteEncodeGeometryData.cpp:816-827` |
| vertex outside reference window | duplicate the vertex and renumber | `NB/Private/Encode/NaniteEncodeConstrain.cpp:152-217` |
| cluster over vertex cap after simplify | split by triangle range into two clusters in the same group | `NB/Private/Encode/NaniteEncodeConstrain.cpp:286-298` |
| empty voxel map after ray sampling | synthesize one voxel at the first child's first vertex | `NB/Private/Cluster.cpp:2176-2194` |
| brick with no surviving voxels | drop the brick and compact | `NB/Private/Cluster.cpp:2253-2254` |
| UV NaN in fallback | replaced with zero | `NB/Private/NaniteBuilder.cpp:508` |
| fallback section with no coarse triangles | section kept but empty, so material slots do not shift | `NB/Private/NaniteBuilder.cpp:546-568`, `:889-921` |
| trimmed group | skipped in page assignment and fixups; no error contribution | `PageAssignment.cpp:148-149`, `Fixup.cpp:72-73`, `PageAssignment.cpp:356` |
| assembly too many transforms | hard fail with error log | `NB/Private/NaniteAssemblyBuild.cpp:351-359` |
| nested assembly | hard fail with warning | `:310-316` |
| page range address space exhausted | `AssignClustersToPages` returns false; build reports internal limit | `NB/Private/Encode/NaniteEncodePageAssignment.cpp:334-341`, `NB/Private/NaniteBuilder.cpp:1068-1073` |

Two conventions are worth calling out because they are easy to miss:

- **Negative edge length means leaf.** It is set on input clusters and cleared on parents, and
  trim reuses it to pin survivors (`ClusterDAG.cpp:217-218`, `:588`, `NaniteBuilder.cpp:801`).
- **Trimmed clusters keep `GeneratingGroupIndex = none`**, which makes the LOD cut treat them
  as unexpandable leaves (`NaniteBuilder.cpp:800`, `ClusterDAG.cpp:1691-1692`).

---

## 10. Constants observed

| Constant | Value | Where enforced |
| --- | --- | --- |
| sections / materials per mesh | 64 | `NB/Public/NaniteBuilder.h:19`, `NaniteBuilder.cpp:645`, `:1140` |
| triangles per leaf cluster | 128 (min partition 124) | `NB/Private/Cluster.h:270`, `ClusterDAG.cpp:144` |
| clusters per group | 8..32 | `ClusterDAG.cpp:738-739` |
| parent triangle target | `parents * (maxSize - 2)` | `ClusterDAG.cpp:1478` |
| constrained vertex window | 32 (inferred: 32-entry score table and 32-wide window checks) | `NB/Private/Encode/NaniteEncodeConstrain.cpp:17-23`, `:159-180` |
| max cluster vertices | **external** (used as split threshold) | `Constrain.cpp:287`, `:319` |
| max cluster triangles | **external** (used to size bitmasks); 128 by construction | `Constrain.cpp:32`, `Material.cpp:117` |
| cluster vertex index bits | **external**; consistent with 8 bits (256 verts) | `GeometryData.cpp:563`, `:601` |
| material index bits | 6 (64 materials) | `Material.cpp:19`, `:23` |
| material range start/length | 8 bits each (≤128 tris) | `Material.cpp:17-22` |
| vertex-reuse batch | ≤32 unique verts, ≤32 tris; 4-bit count, 5-bit tri count − 1 | `VertReuseBatch.cpp:16-31`, `:95-96` |
| relative-encoding dependency chain | 6 | `NaniteEncode.cpp:22-24`, `:509-513` |
| rays for voxelization | clamped to 1024, rounded up to 16 | `NaniteBuilder.cpp:673`, `:683-684` |
| auto position precision floor | 4 bits | `NaniteEncode.cpp:273-274` |
| max position quantization bits | **external** (checked per axis) | `NaniteEncode.cpp:236`, `:357-359` |
| default normal precision | 8 | `NaniteEncode.cpp:1590` |
| default tangent precision | 7 | `NaniteEncode.cpp:1594` |
| default bone weight precision | 8 | `NaniteEncode.cpp:1601` |
| UV custom-float mantissa bits | **external** build setting | `GeometryData.cpp:453` |
| auto UV channels | clamped to platform max | `NaniteBuilder.cpp:690` |
| page byte / cluster budgets | **external**, two classes | `PageAssignment.cpp:111-112` |
| root page size / bits | **external** | `NaniteEncode.cpp:1153` |
| fallback auto relative error | 1.0, proxy 2.0 | `NaniteBuilder.cpp:37`, `:45` |
| fallback minimum triangles | 64 | `NaniteBuilder.cpp:449` |

Anything marked **external** lives in the runtime definitions header, which this checkout does
not vendor. Our implementation must choose its own values and record them in our format
header; it must not assume the reference values.

---

## 11. What we deliberately do not carry over

- **Format compatibility.** No `.kstrata` byte layout will mirror the reference page layout.
  We take the *roles* of the sections and the invariants, not the bitfield positions.
- **METIS-specific tuning.** The `4*65`, `12/16 + 4`, and `UFACTOR` weights are tuned for one
  level set (`ClusterDAG.cpp:824`, `:172`; `GraphPartitioner.cpp:50`, `:165`). Our partitioner
  can use a different graph library or a spatial split, as long as the invariants hold.
- **Empirical tables.** The constraint cache weights and stripification weights
  (`Constrain.cpp:17-23`, `TriStrip.cpp:51-114`) are annealing outputs. We will derive or
  benchmark our own; we will not copy the numbers.
- **Voxel/curve paths in v1.** Voxelization depends on Embree and an SGGX NDF model; curves
  depend on a separate clustering and fading scheme. Both are out of scope for the first
  Strata format and should be separate products or a later version.
- **Ray-tracing BVH.** The reference has a compressed BVH8 encoder, but its output is commented
  out and not connected to resources (`NB/Private/Encode/NaniteEncodeRayTracing.cpp:525-547`).
  We should not treat it as a supported feature.
- **Assemblies of assemblies.** Explicitly unsupported (`NaniteAssemblyBuild.cpp:310-316`).

---

## 12. Clean-room plan for our cooker

Target: a deterministic, offline Strata product built from the same `CookedMesh` LOD0 data our
cooker already produces (`tools/cooker/src/Cooker.cpp:407-458`), reusing meshoptimizer for
leaf cluster construction and simplification. The runtime consumes only the cooked product.

### 12.1 Product and container

- New `ProductKind::Strata = 7` in `engine/asset/include/whale/asset/CookedFormat.h:11-19`.
- Extension `.kstrata`; magic `WHALES`, major 1, little-endian, 16-byte section alignment.
- Keep `.kmesh` v2 unchanged. Strata is built *from* a `CookedMesh`, not embedded in it, so
  existing renderer paths and LOD tests stay valid.
- One Strata product per mesh LOD set (LOD0 input). Pages carry their own LOD cuts, so we do
  not need one product per LOD.
- Header records: cluster cap, vertex cap, page byte budget, page cluster cap, position
  precision, normal/tangent bits, attribute mask, root page count, page count, hierarchy node
  count, section offsets/sizes, and a 64-bit payload hash (same hashing discipline as
  `encode_cooked_mesh`, `engine/asset/src/CookedMesh.cpp`).
- Manifest: `strata: true|false` per mesh, default true for meshes above a triangle threshold;
  a `strata_page_kb` override writes the page budget into the header. Dependencies are the
  same source mesh, so incremental invalidation reuses the existing manifest hashing.

### 12.2 Core data structures

Proposed in `engine/asset/include/whale/asset/Strata.h`:

| Struct | Fields (conceptual) |
| --- | --- |
| `StrataCluster` | id, triangle count, vertex count, local bounds, sphere, LOD bounds, own error, parent error, group id, page id, mip, material range span, flags (leaf/trimmed/voxel-unused) |
| `StrataGroup` | id, child cluster ids, bounds, LOD bounds, parent error, mip, page range, flags (root/trimmed/assembly) |
| `StrataPart` | group id, page id, first cluster in page, cluster count, min error, hierarchy locations |
| `StrataPage` | class (root/streaming), byte size, cluster count, dependencies, group-range key, max hierarchy depth, bulk offset/size |
| `StrataNode` | 8 child slots: LOD sphere, box, min error, max parent error, child reference, part index, transform index |
| `StrataBuildOptions` | tri/vertex/page budgets, attribute mask, precision, root residency KB, simplify target error, seed |
| `StrataClusterData` | per-cluster encoded arrays: positions, normals, tangents, UVs, colors, influences, indices, material ranges |

Build-time only, not serialized: adjacency lists, group graph, METIS-style partition weights,
vertex hash maps, union-find.

### 12.3 Passes (implementation order)

1. **Load and validate.** Convert `CookedMesh` LOD0 into an internal build mesh: positions,
   normals, tangents, UV0..N, colors, joints/weights, indices, per-triangle material from
   `CookedSubmesh`. Reject: empty mesh, > 64 submeshes, any material index ≥ 64, any
   non-finite attribute, any index out of range. Mirror the reference's "fail to plain mesh,
   never crash" contract (`NaniteBuilder.cpp:630-653`).
2. **Weld for adjacency only.** Build position-hashed edge adjacency and union-find islands
   (`ClusterDAG.cpp:51-112`). Do not weld the output vertices; the original index buffer is the
   render source.
3. **Leaf clusters.** Call `meshopt_buildMeshlets` with max 256 vertices / 128 triangles and
   cone weight 0, then `meshopt_optimizeMeshlet` per cluster. This gives a bounded,
   deterministic leaf set and reuses a library we already ship. Record per-cluster bounds,
   error 0, mip 0, material ranges from the triangles' materials.
4. **Group level 0.** Build a cluster adjacency graph weighted by shared border length; add
   spatial locality links; partition into 8..32-cluster groups. Use `meshopt_partitionClusters`
   if its split quality is sufficient, otherwise a small Union-Find + greedy growth with a
   deterministic order. Validate groups are connected and sized.
5. **Parent levels.** For each group: merge its child clusters into one temporary mesh, lock
   all border vertices, simplify with `meshopt_simplifyWithAttributes` to
   `ceil(child_triangles / reduction)` triangles, using the same attribute weights for all
   levels. Record `parent_error = max(simplify_result_error, previous)`. Split the result into
   128-triangle clusters by a spatial order; if a split cluster exceeds 256 vertices, split by
   triangle range and duplicate the cluster record. Repeat until one root cluster remains or
   the triangle count stops shrinking.
6. **Constrain.** Per triangle cluster, reorder triangles and duplicate vertices so no index is
   more than 32 behind the highest index seen so far. Verify with the same predicate
   (`Constrain.cpp:316-334`). This is required for the runtime's fixed-window decode, and it is
   also what makes vertex reuse batches meaningful.
7. **Material ranges.** Sort triangles by material (count descending, material ascending,
   original order), emit contiguous ranges, assert ranges cover all triangles and none exceeds
   128 (`Material.cpp:114-124`).
8. **Reuse batches.** Split each range into batches of ≤32 unique vertices and ≤32 triangles
   (`VertReuseBatch.cpp:88-144`).
9. **Quantize.** Choose one global position precision from the geometric mean of mip-0 cluster
   extents; clamp to a range our format can prove (record the chosen cap in the header).
   Verify every cluster fits;
   otherwise lower precision globally, never per cluster, to keep borders welded. Quantize
   normals (octahedral, 8+8), tangents (7-bit angle + sign), UVs (custom float, 10-bit
   mantissa, per-channel min + width), colors (per-channel min + width or constant), weights
   (8-bit, exact sum 255).
10. **Encode clusters.** For each cluster, write index data, position deltas, normals,
    tangents, UVs, colors, influences. Build a per-page vertex map and emit vertex references
    for exact duplicates; reserve the bitmask.
11. **Page packing.** Visit groups by descending mip then Morton order. Add clusters to the
    current page while byte and cluster budgets hold; start a new page otherwise. Record a
    contiguous page range per group; consolidate instanced extra pages into ranges and fail the
    build if the range address space is exhausted (`PageAssignment.cpp:111-119`, `:232-343`).
    Root pages are the first `ceil(root_residency_kb / page_kb)` pages.
12. **Hierarchy.** One leaf node per group part, bucketed by mip. Build a top-down 8-ary BVH
    per bucket with SAH axis sorting. Build a hierarchy of level roots with the deepest three
    levels chained. Pack LOD sphere, box, min error (floor), parent error (nearest), child
    reference, part index, transform index, bone list if any.
13. **Dependencies and fixups.** Last page of a group owns the group fixup; earlier pages list
    it for reconsideration. Every page of a group depends on the pages of its parent parts.
    Emit part fixups with hierarchy locations, parent fixups with cluster indices, and leaf
    counters. Compute final per-page hierarchy depth by propagating through dependencies.
14. **Write and hash.** Emit sections in a fixed order, pad deterministically with zeros, write
    the page directory and bulk blobs, hash the whole payload with the hash field zeroed, and
    verify byte-for-byte determinism in tests.

Deliberate differences from the reference, all recorded in our header: no separate strip
encoding in v1 (plain index stream; revisit only if bandwidth demands it), no voxels or
curves, no per-page max-bone SOA tables in v1 (bone influences live in the attribute stream),
no relative page encoding until M4, and a page budget fixed at cook time rather than two
externally defined classes.

### 12.4 Serialized sections

| Order | Section | Contents | Alignment |
| --- | --- | --- | --- |
| 0 | Header | magic, version, flags, caps, precision, counts, section table, hash | 16 |
| 1 | Page directory | class, byte size, cluster count, depth, dependency start/count, group range start/count, bulk offset | 16 |
| 2 | Dependencies | flat `u16` page indices | 4 |
| 3 | Group ranges | `(start page, page count, flags)` entries for multi-range groups | 4 |
| 4 | Parts | group id, page id, first cluster, count, min error | 4 |
| 5 | Hierarchy | fixed-stride nodes, 8 slots each | 16 |
| 6 | Cluster records | fixed-stride per cluster per page: offsets/counts into the streams, material info, bit widths, bounds, errors, flags | 4 |
| 7 | Index stream | versioned: `u8`/`u16`/`u32` per-cluster index width in v1, with a page-level max | 4 |
| 8 | Position stream | zigzag deltas, 1..3 bytes per axis | 4 |
| 9 | Attribute stream | normals, tangents, UVs, colors, influences in that order | 4 |
| 10 | Material table | slow-path ranges only (clusters with > 3 ranges) | 4 |
| 11 | Reuse-batch stream | extra batch counts for > 3 ranges | 4 |
| 12 | Vertex-ref bitmask | one bit per cluster vertex | 4 |
| 13 | Vertex refs | page-cluster pair + vertex delta | 2 |
| 14 | Fixup chunks | per page: group/part/parent fixups, hierarchy locations, reconsider pages | 4 |
| 15 | Page bulk (root) | concatenated root page bytes | 16 |
| 16 | Page bulk (streaming) | concatenated streaming page bytes, separate blob | 16 |

Page bytes themselves contain, in order: page header, cluster records, optional bone tables,
material table, reuse batches, geometry streams, and fixup-free cluster data. The page header
declares cluster count and the page's maxima so a decoder can size its loops without scanning.

### 12.5 Invariants

Encode-time asserts and post-encode validation:

1. Every cluster has ≥ 1 triangle and ≤ 128 triangles.
2. Every cluster has ≤ 256 vertices after constraint and splitting.
3. Every index in a cluster is `< cluster.vert_count`.
4. For every triangle in a constrained cluster, `max_index - index < 32` for all three
   indices, scanning in triangle order.
5. Material ranges start at 0, are contiguous, cover every triangle exactly once, each length
   is 1..128, and each material index is < 64.
6. A cluster appears on exactly one page.
7. A group's clusters are contiguous per page part; all parts of a group are in the group's
   page range or in a declared extra range.
8. Sum of page cluster counts equals total referenced clusters; trimmed clusters are not
   counted.
9. Every page's encoded byte size is ≤ the header's page budget; every page's cluster count is
   ≤ the header's cluster cap.
10. `parent_error ≥ own_error` for every cluster; `parent_error` is non-decreasing up the DAG.
11. Every group's parent error is ≥ the max own error of its children.
12. Every internal hierarchy slot's min error is the min of its children and its max parent
    error is the max of its children.
13. Every leaf part reachable from a hierarchy root is installed in exactly one slot per
    instance path.
14. Page dependencies only point to lower page indices; the dependency graph is acyclic.
15. Every streaming page's parts are reachable from at least one dependency (final depth
    propagation).
16. Root pages have no parent fixups and no streaming page range.
17. Fixup leaf counters match the number of parent fixups that reference each part.
18. Header hash verifies; file size equals the declared size; all section ranges are in bounds
    and aligned.
19. Decoding a cluster's index stream reproduces the constrained triangle list exactly.

### 12.6 Tests

Unit (deterministic, no GPU):

| Test | Asserts |
| --- | --- |
| `strata_empty_and_tiny` | 0-triangle mesh rejected; 1-triangle mesh builds with one cluster |
| `strata_material_cap` | 65 materials rejected; 64 accepted; > 64 sections rejected |
| `strata_range_cover` | random material assignment produces contiguous, complete ranges |
| `strata_constrain_window` | after constraint, brute-force verifies the 32-vertex window |
| `strata_split_limits` | a 200-triangle single cluster splits into ≤128-tri clusters; a high-valence cluster splits on the vertex cap |
| `strata_position_roundtrip` | decode of quantized positions reproduces exact stored floats |
| `strata_attribute_roundtrip` | normals within dot tolerance, tangents within angle tolerance, UVs within one code point, colors exact, weights sum to 255 |
| `strata_vertex_refs` | a parent/child pair reuses identical vertices and the decoded child equals the source |
| `strata_page_budget` | no page exceeds byte or cluster budget; every cluster assigned once |
| `strata_dependency_order` | all dependencies point backwards; topological order exists |
| `strata_hierarchy_reach` | every part is reachable from the root; depths match the page table |
| `strata_error_monotonic` | own/parent errors are monotonic across every DAG path |
| `strata_trim` | trim flags remove groups from pages and fixups; survivors have zero error |
| `strata_determinism` | two builds in different directories with 1 and N threads are byte-identical |
| `strata_hash` | a single flipped byte in any section fails validation |
| `strata_truncation_fuzz` | every prefix of a valid file fails cleanly, never reads out of bounds |
| `strata_cpu_decode` | CPU reference decode of every page equals the unencoded cluster stream for a 10k-tri grid |

Integration:

- Cook a cube, a 10k-tri grid, a two-material mesh, a mirrored-UV mesh, and a mesh with a
  degenerate triangle. Assert the classic `.kmesh` output is unchanged and the `.kstrata`
  product validates.
- Render parity is a later milestone: first compare CPU-decoded triangles against the source
  within the chosen error budget; then add a GPU path.
- Performance budget: cook time ≤ 2× the existing LOD chain for the same mesh; page count and
  total bytes logged and regression-checked.

### 12.7 Milestones and open questions

1. **M1 (format + leaf clusters):** header, page directory, leaf clusters, index/position
   streams, validator, determinism test.
2. **M2 (attributes + references):** normals, tangents, UVs, colors, constraints, reuse
   batches, vertex references.
3. **M3 (DAG + hierarchy):** parent levels, errors, hierarchy, page ranges, dependency order.
4. **M4 (streaming + fixups):** root/streaming split, relative encoding, fixup chunks, CPU
   decode test.
5. **M5 (runtime):** traversal and decode behind a flag; compare against `.kmesh` LOD chain.

Open questions for Room B / renderer:

- Page budget: 64 KiB or 128 KiB? Needs a decode-bandwidth measurement, not a guess.
- Hierarchy fanout 8 vs 4: 8 reduces depth, 4 reduces per-node bytes. Measure both.
- Do we need relative encoding in v1, or is page-local reuse enough? It roughly halves
  duplicated vertices but adds a dependency chain and fixups. Start without it, add in M4.
- Skinning: our `MeshVertex` carries joints/weights; do we store per-cluster palettes or the
  full influence stream? The reference's cluster palette is a size win but adds a lookup.
- Curves/voxels: separate product kinds, not flags in v1.

---

## Appendix A: pass order at a glance

```text
outer build
  preprocess (optional displacement tessellation)
  validate (counts, materials, sections)
  add meshes/curves -> leaf clusters
  optional merge assembly parts
  reduce each mesh to a one-cluster root
  optional trim (DAG cut, flag groups)
  fallback / ray-tracing fallback from the same DAG
  encode
    assembly transforms
    sanitize
    curve hierarchy (curves only)
    remove degenerate triangles
    build material ranges
    constrain (+ verify)
    build reuse batches
    quantize positions
    choose precisions, quantize weights
    encoding infos
    assign pages
    mesh bounds
    build hierarchies
    page dependencies + fixups
    final page hierarchy depth
    write pages (root bulk + streaming bulk + fixups)
```

## Appendix B: error model summary

| Quantity | Definition | Where it lives |
| --- | --- | --- |
| own error (`LODError`) | world-space error introduced when this cluster was simplified from its children | cluster record; FP16 |
| parent error (`ParentLODError`) | error of the group that owns the cluster; the error at which it is replaced | cluster record and hierarchy slot; FP16 |
| min error | minimum own error among a part's clusters | part/hierarchy slot; FP16 rounded down |
| max parent error | maximum parent error of the subtree | hierarchy slot; FP16 |
| trim/fallback target error | `relative_error * 0.01 * sqrt(min(2 * surface_area, bounds_surface_area))`; trim uses the input vertex bounds, fallback uses the DAG total bounds | build-time only |
| assembly error scale | max axis scale of the instance transform | applied on the fly |

The runtime cut rule that follows from this model: descend while a node is visible and its
parent error is worse than the requested error; replace a cluster only with *all* siblings of
its generating group; never select a parent without its full sibling set.

---

## Sources read and two-room statement

| Source | What was learned |
| --- | --- |
| `NB/Public/NaniteBuilder.h`, `NB/Private/NaniteBuilder.cpp` | input contract, limits, pass orchestration, trim/fallback policy, version key |
| `NB/Private/Cluster.h`, `Cluster.cpp` | packed vertex layout, cluster fields, adjacency, simplify, merge/split, material ranges, sanitize |
| `NB/Private/ClusterDAG.h`, `ClusterDAG.cpp` | leaf clustering, grouping, parent error, DAG cut, curve/voxel variants |
| `NB/Private/GraphPartitioner.*`, `BVHCluster.*` | graph/SAH partitioning and determinism |
| `NB/Private/NaniteAssemblyBuild.*` | assembly merge, instances, bone remap, limits |
| `NB/Private/NaniteDisplace.cpp` | displacement tessellation and error target |
| `NB/Private/NaniteRayTracingScene.*` | Embree scene wrapper for voxel sampling |
| `NB/Private/Encode/NaniteEncode.*` | encode order, page disk/GPU layout, relative encoding, curve hierarchy, stats |
| `NB/Private/Encode/NaniteEncodeShared.h` | page sections, streams, encoding info, bit writer |
| `NB/Private/Encode/NaniteEncodeConstrain.*` | vertex-window constraint, splitting, verification |
| `NB/Private/Encode/NaniteEncodeGeometryData.*` | attribute/position encoding, vertex refs, maps |
| `NB/Private/Encode/NaniteEncodeHierarchy.*` | BVH construction, instancing, bone lists, page depth, packing |
| `NB/Private/Encode/NaniteEncodeMaterial.*` | material range packing |
| `NB/Private/Encode/NaniteEncodePageAssignment.*` | page budgets, ordering, page range keys |
| `NB/Private/Encode/NaniteEncodeFixup.*` | dependencies, fixups, leaf flags |
| `NB/Private/Encode/NaniteEncodeSkinning.*` | influence compaction and weight quantization |
| `NB/Private/Encode/NaniteEncodeVertReuseBatch.*` | reuse batch sizing |
| `NB/Private/Encode/NaniteEncodeTriStrip.*` | alternate constrain+strip path (concept only) |
| `NB/Private/Encode/NaniteEncodeRayTracing.cpp` | compressed BVH8 (not wired) |
| `NB/NaniteBuilder.Build.cs` | dependency surface |
| `MBC/Public/NaniteHelper.h`, `MBC/Private/NaniteHelper.cpp` | fallback target normalization and assembly setting inheritance |

Two-room split: **used**. This document is Room A output. No code, comments, shader source, or
byte layout was copied. Room B must implement from this spec and public references
(meshoptimizer documentation, the referenced papers noted inline in the upstream source,
and public engine-agnostic material on cluster LODs, octahedral normal encoding, SAH BVHs, and
streaming page dependencies). Numeric constants in our own format will be chosen in Room B and
recorded in `StrataFormat.h`; they must not be justified as "the reference value".
