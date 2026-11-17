---
title: "Partition behavior notes (Room A: reference reading only)"
---
# Partition behavior notes (Room A: reference reading only)

Status: behavior spec. Owner: engine. Scope: clean-room `whale_partition` — whale's spatial
hash over a persistent level: distance-based cell streaming, broad-phase queries, placement.

**Two-room split:** Room A only: read the licensed checkout under `resources/UnrealEngine` (read-only, never
committed) and recorded behavior contracts; Room B implements from this spec and permissive public
references, never from the reference source. Naming: module **partition** (`whale_partition`), grid units
**cells**, accelerator **spatial hash**; no reference mark in any identifier, flag, or file name.

## Problem + boundary

whale has no level streaming and no spatial partitioning: everything is one flat scene. In the reference
the world hands out one per-world partition service through a getter; that service owns the runtime hash,
the streaming policy and the source list, and drives a level-streaming layer it does not own. This lane
ports the index and the schedule, not the storage.

| Owns | Must NOT own |
|---|---|
| spatial hash: origin, base cell size, level derivation, coord/bounds math, cell creation, registration and lookup | scene ownership: scene keeps hierarchy/transform/component storage; the lane emits (cell id, load/activate) requests and the scene decides what a loaded cell contains |
| cell state (unloaded/loaded/activated), the per-update in/out decision from streaming sources, deterministic cell identity | ECS storage: no archetype/chunk storage, no component mutation; registration is (entity id, bounds) pairs only |
| streaming sources (position, shape, priority, target state), the broad-phase query API, stable iteration order | rendering/HLOD: proxy selection, fading and draw emission stay in scene/renderer (`docs/design/hlod-handoff.md`); level/package I/O stays in the asset/cooker lanes; no editor tooling |

## Contract rules for the whale implementation

Each invariant is assertable headlessly in C++, with no I/O and no renderer dependency.

1. **Unique coordinate.** For every level L and position p, `coord_of(L, p)` returns exactly one (x, y) by floor
   division against the level origin and cell size, and a coordinate resolves to at most one stored cell per level.
2. **Closed tiling, no overlap per cell size.** `bounds_of(L, c)` is the closed box `[Min, Min + size(L)]` with
   `size(L) > 0`, a pure function of (origin, cell size, coord): cells at one cell size can never interior-overlap.
3. **Round trip.** For every valid coord c at level L, `bounds_of(L, coord_of(L, p))` contains p, and
   `coord_of(L, center_of(bounds_of(L, c)))` equals c.
4. **Derived level geometry.** `size(L+1) == 2 * size(L)`, and the level count comes only from (world extent,
   base cell size), never from content, insertion order or run state.
5. **Distance by cell bounds, not centers.** A cell is in range iff the source shape intersects the cell's closed
   bounds (closest-point-on-box); a corner touch still includes the cell, so the broad phase is a conservative superset.
6. **Total cell state.** Every cell is in exactly one of {unloaded, loaded, activated}; no half-loaded cell is
   observable, because the state read collapses the underlying streaming unit into exactly one of the three.
7. **Deterministic identity.** A cell id is a pure content hash of (grid name, cell size, coord); identical
   parameters give identical ids, and no pointer, timestamp or run counter participates.
8. **Source-set purity.** `cells_in_range(sources)` is a pure function of the source set and the hash contents:
   adding or removing a source changes it by exactly the cells intersecting that shape; duplicates are idempotent.
9. **Query completeness.** A query returns every registered entity whose bounds intersect the query shape and none
   wholly outside: the coordinate visit is a conservative superset, the returned set is exact.
10. **Registration hygiene.** Registering an entity twice at one position leaves it present exactly once;
    unregistering removes it from every cell it occupied, so a lookup never returns a freed entity.
11. **One always-loaded cell; containment under aligned levels.** Exactly one top-level cell is always-loaded and
    never requested to unload; with aligned levels (default) each lower-level cell lies in one ancestor per step.

## Budgets / guards

- Cell size and loading range are grid parameters, not per-entity; reference editor defaults are cell size
  12800, loading range 25600 (2x the cell size).
- Level count is the only derived quantity: grid size is the power of two covering the world extent, level
  count = floor(log2(grid size)) + 1; cap it (e.g. 32) so the `(y * grid_size + x)` cell key stays exact.
- Distance is compared in the horizontal plane by default; vertical extent is filter metadata, never a term
  in the in-range decision.
- Source priority is an ordered enum (lower value = higher priority); cells sort by (priority, weighted 2D
  distance, cell id), a pure function of data. Guards: size positive/finite, level < level count, shapes and
  bounds finite, at most 64 sources per update with a visited-cell budget.

## Minimum viable lane

Invariants 1, 5 and 6 are the minimum viable lane: unique coordinate (its geometry assertions 2-4 ride along,
since they test the same coord/bounds machinery), bounds-based in-range, and total cell state. Together they
answer "which cells exist and which are loaded" with no I/O, no ECS and no renderer dependency. Follow-ups: 7
(deterministic identity) before any save/replay or networked use; 8 (source-set purity) before sources change
at runtime; 9 (exact query filtering) before gameplay queries ship; 10 and 11 with the first streaming hookup.

## Documented contract vs inferred from names

Documented (cited below): the coord/bounds math, level derivation and per-level cell size doubling, the
three-valued cell state and its total mapping, bounds-based shape intersection, the source priority enum
and sort order, content-hashed cell identity, the world getter, and the ownership boundary. Inferred from
names/signatures or chosen by whale: that no half-loaded state is *observable* (the reference derives state
from an external streaming unit, so the lane must impose totality itself); the scope of our id hash (the
reference mixes a data-layer id in; our grid has none); the conservative-then-exact query split; every budget.

## Resources read (read-only, never committed)

All paths under `resources/UnrealEngine`, reference branch; every range re-read 2026-11-08, excerpts verbatim.

| File | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `Engine/Source/Runtime/Engine/Classes/Engine/World.h` | 2917-2922 | `* Returns the UWorldPartition associated with this world.`<br>`* @return UWorldPartition object associated with this world`<br>`UE_API UWorldPartition* GetWorldPartition() const;` | Boundary: the world hands the partition service out through a nullable getter; the service is per-world, not a base-class duty. |
| `Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartition.h` | 576-577, 718-719 | `UPROPERTY()`<br>`TObjectPtr<UWorldPartitionRuntimeHash> RuntimeHash;`<br>`UPROPERTY(Transient)`<br>`mutable TObjectPtr<UWorldPartitionStreamingPolicy> StreamingPolicy;` | The partition object owns the runtime hash (persisted) and the streaming policy (transient, runtime-created): index + schedule, not content. |
| `Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeSpatialHash.h` | 150-156, 229-232 | `FVector Origin;`<br>`int32 CellSize;`<br>`float LoadingRange;`<br>`FSpatialHashRuntimeGrid()`<br>`: CellSize(12800)`<br>`, LoadingRange(25600)` | A grid is exactly (origin, cell size, loading range); reference budgets set the loading range at 2x the cell size. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/RuntimeSpatialHash/RuntimeSpatialHashGridHelper.cpp` | 44-45, 61, 87-90 | `int64 GridSize = 1;`<br>`int32 GridLevelCount = 1;`<br>`GridLevelCount = FMath::FloorLog2_64(GridSize) + 1;`<br>`Levels.Emplace(FVector2D(InOrigin), CurrentCellSize, LevelGridSize, Level);`<br>`CurrentCellSize <<= 1;`<br>`CurrentGridSize >>= 1;` | Level count is derived from extent/base cell size alone, and cell size doubles per level by construction. |
| `Engine/Source/Runtime/Engine/Public/WorldPartition/RuntimeSpatialHash/RuntimeSpatialHashGridHelper.h` | 97-105, 83-85 | `inline bool GetCellCoords(const FVector2D& InPos, FGridCellCoord2& OutCoords) const`<br>`OutCoords = FGridCellCoord2(`<br>`FMath::FloorToInt(((InPos.X - Origin.X) / CellSize) + GridSize * 0.5),`<br>`const FVector2D Min = (FVector2D(Origin) - FVector2D(GridSize * CellSize * 0.5)) + FVector2D(InCoords.X * CellSize, InCoords.Y * CellSize);`<br>`const FVector2D Max = Min + FVector2D(CellSize, CellSize);` | Position maps to exactly one coordinate (floor division), and a coordinate maps to one closed box: single-valued both ways, with no overlap. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionStreamingSource.cpp` | 240-243 | `const FVector2D ClosestPoint = FVector2D::Max(InBox.Min, FVector2D::Min(FVector2D(Center), InBox.Max));`<br>`if ((ClosestPoint - FVector2D(Center)).SizeSquared() > FMath::Square(Radius))`<br>`{`<br>`return false;` | Closest-point-on-box test, applied by the grid helper against each cell's bounds: a shape touching a corner still includes the cell (conservative superset). |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 713-717 | `const int64 CoordKey = Coords.Y * GetGridHelper().Levels[Coords.Z].GridSize + Coords.X;`<br>`if (const int32* LayerCellIndexPtr = GridLevels[Coords.Z].LayerCellsMapping.Find(CoordKey))`<br>`{`<br>`Func(&GridLevels[Coords.Z].LayerCells[*LayerCellIndexPtr]);` | A coordinate resolves through one map lookup to at most one stored cell per level: single-valued by construction. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 406-429 | `for (const FWorldPartitionStreamingSource& Source : Sources)`<br>`Source.ForEachShape(GridLoadingRange, GridName, /*bProjectIn2D*/ true, [&](const FSphericalSector& Shape)`<br>`Helper.ForEachIntersectingCells(*EffectiveShape, [&](const FGridCellCoord& Coords)`<br>`ForEachRuntimeCell(Coords, [&](const UWorldPartitionRuntimeCell* Cell)` | Sources accumulate into a set over intersecting coordinates, and each visited coordinate yields every cell registered there: order-independent in-range set, complete queries. |
| `Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionRuntimeCell.h` | 220-224, 248 | `enum class EWorldPartitionRuntimeCellState : uint8`<br>`Unloaded,`<br>`Loaded,`<br>`Activated`<br>`static_assert(...Unloaded < ...Loaded && ...Loaded < ...Activated, "Streaming Query code is dependent on this being true");` | Exactly three cell states, with a compile-time assert that the ordering (and therefore the lattice) is contractual. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeLevelStreamingCell.cpp` | 36-43 | `if (CurrentStreamingState == ELevelStreamingState::LoadedVisible)`<br>`return EWorldPartitionRuntimeCellState::Activated;`<br>`else if (CurrentStreamingState >= ELevelStreamingState::LoadedNotVisible)`<br>`return EWorldPartitionRuntimeCellState::Loaded;` | State is a total collapse of the streaming unit's states into one of three; nothing half-loaded is ever reported. |
| `Engine/Source/Runtime/Engine/Public/WorldPartition/WorldPartitionStreamingSource.h` | 328-334 | `enum class EStreamingSourcePriority : uint8`<br>`Highest = 0,`<br>`High = 64,`<br>`Normal = 128,`<br>`Low = 192,`<br>`Lowest = 255,` | Source priority is an ordered enum with named rungs; lower value sorts first. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeCellDataSpatialHash.cpp` | 92-93, 157, 175 | `const double SquareDistance2D = FVector::DistSquared2D(SourceShape.GetCenter(), Position);`<br>`int32 Result = (int32)CachedMinSourcePriority - (int32)Other->CachedMinSourcePriority;`<br>`const double Diff = CachedSourceSortingDistance - Other->CachedSourceSortingDistance;` | Distance is a 2D squared measure to the cell, and sorting is priority first, distance second: a pure, total order. |
| `Engine/Source/Runtime/Engine/Private/WorldPartition/WorldPartitionRuntimeSpatialHash.cpp` | 1583-1585 | `FArchiveMD5 ArMD5;`<br>`ArMD5 << GridName << CellGlobalCoord << DataLayerID << ContentBundleID;`<br>`CellGuid = ArMD5.GetGuidFromHash();` | Cell identity is a content hash of grid name + coordinate (+ layer), so it is stable across runs and rebuilds. |
