---
title: "Navigation (M19)"
---
# Navigation (M19)

`whale_navigation` builds a Recast navmesh, stores it as a versioned Detour
asset, and answers path/ray/point queries. `whale_scene` owns the ECS bridge and
runs it before physics. The dependency direction is:

```
core <- navigation <- scene
```

Recast and Detour headers never reach ECS or gameplay headers. Navigation has
no RHI, platform, renderer, or graphics dependency and builds with
`WHALE_BUILD_GRAPHICS=OFF`.

## Modules

| Target | Files | Depends on |
|---|---|---|
| `whale_navigation` | `engine/navigation/src/*` | `whale_core`, Recast, Detour |
| `whale_scene` | adds `systems/NavigationSystem.cpp`, `NavigationComponents.h` | `whale_core`, `whale_navigation`, `whale_physics` |

Recast Navigation 1.6.0 (zlib) is fetched by
`cmake/NavigationDependencies.cmake`. The upstream demo, examples, and tests
are disabled; only the `Recast` and `Detour` libraries are built. The module is
graphics-independent, so no fallback grid/A* implementation is needed. If the
dependency ever has to be removed, the public API (`NavMesh`, `NavAgent`,
`NavMeshTypes.h`) is the seam for an A* backend.

## Building a navmesh

`NavMesh::build` consumes an indexed triangle soup and `NavMeshBuildSettings`:

```cpp
NavMeshBuildSettings settings;
settings.cell_size = 0.3f;
settings.cell_height = 0.2f;
settings.agent_radius = 0.4f;
settings.agent_height = 1.8f;
settings.agent_max_climb = 0.4f;
settings.agent_max_slope_deg = 45.0f;

std::string error;
navigation::NavMesh mesh =
    navigation::NavMesh::build(positions, indices, settings, &error);
```

Triangles must be wound counter-clockwise when viewed from the walkable side;
Recast classifies walkable triangles by slope and winding. The builder runs the
standard pipeline: heightfield, walkable-area erosion, distance field, regions,
contours, polygon mesh, and detail mesh.

Setting `settings.tile_size` to a positive value builds a tiled Detour navmesh.
The size is rounded to whole cells and becomes both the tile width and height.
Every tile is rasterized from the source triangles that overlap its expanded
bounds; the expansion is `agent radius + 3` cells so eroded polygons still meet
at the seam. Region partitioning also uses that border. Detour stitches
neighbour portals and off-mesh links whenever both tiles are loaded.

```cpp
settings.tile_size = 8.0f; // 0 keeps the M19 single-tile mode
settings.max_tiles = 1024;
settings.max_polys_per_tile = 4096;
```

The build is deterministic: identical soup, winding, settings, and off-mesh
links produce byte-identical navmesh data. `content_hash()` is FNV-1a over the
build settings, bounds, tile metadata, and tile bytes. Tests build the same
tiled courtyard twice and compare both the hash and the serialized bytes.

## Off-mesh links, areas, and filters

`NavOffMeshLink` adds a jump or teleport connection between two world-space
points. `direction` decides which ways it may be walked (`NavLinkDirection`:
`BothWays`, `LeftToRight` = start to end only, `RightToLeft` = end to start
only); `bidirectional` is the legacy spelling of `BothWays` and is overridden by
any other `direction`, so the two cannot disagree. `radius` is the endpoint
search radius used to attach the connection to the nearest ground polygons. Links
default to `kNavJumpFlag`; teleports use `kNavTeleportFlag` when `flags` is zero.

A `RightToLeft` link is emitted as a plain forward connection with its two
endpoints exchanged. Whale's vendored Recast/Detour is pinned upstream and only
carries `DT_OFFMESH_CON_BIDIR`, so there is no reversed flag to set; the reversed
traversal is the forward one with the endpoints swapped, which is the same trade
UE's own generator makes when it swaps the endpoints and leaves the direction
`LeftToRight`. The link's owning tile follows its symmetric midpoint, so the swap
does not move it between tiles (upstream the reference tree `53af0825c0e7`, read-only and
re-derived). Whale has point-to-point links only, so UE's segment-link half of
that change has no host here.

```cpp
NavOffMeshLink jump;
jump.start = {0.0f, 0.0f, -3.0f};
jump.end = {0.0f, 3.0f, 3.0f};
jump.radius = 0.8f;
jump.bidirectional = true;                       // legacy spelling of BothWays
jump.direction = navigation::NavLinkDirection::RightToLeft;  // overrides it
jump.area = 1;

navmesh = navigation::NavMesh::build(
    positions, indices, std::span(&jump, 1), settings, &error);
```

`NavMeshBuildSettings::walkable_flags` and `ground_area` tag every ground
polygon. `NavQueryFilter` selects which flag bits can be traversed
(`include_flags`, `exclude_flags`) and assigns per-area traversal costs via
`set_area_cost(area, cost)`. The filter lives in `NavPathQuerySettings` for
`find_path` and is an optional argument on the other queries. A path that has
to cross an excluded link becomes partial (or fails if no corridor exists).

## Streaming queries

A tiled navmesh starts with every built tile loaded. `tile_count()`,
`tile_info()`, and `loaded_tile_count()` inspect the tile grid; `bounds` in
`NavTileInfo` is the nominal, non-overlapping rectangle used for position
queries.

- `set_tile_loaded(x, y, loaded)` loads or unloads a specific tile.
- `load_tile_at(position)` / `unload_tile_at(position)` map a world position to
  its tile coordinate and load or unload that tile.
- `load_tiles_near(position, radius)` loads unloaded tiles whose rectangle
  overlaps the position box.
- `unload_tiles_far(position, radius)` unloads loaded tiles that do not overlap
  it.

Unloading removes the tile's runtime polygons and frees its Detour data
allocation; the pristine byte copy stays in the `NavMesh` for a later reload.
Reloading re-adds the tile and reconnects links with loaded neighbours. Queries
only see loaded tiles, so removing a middle tile turns a cross-map path into a
`NavPathStatus::Partial` result until it is loaded again.

## Asset format

`NavMesh::serialize()` returns a little-endian, versioned byte array:

| Field | Type |
|---|---|
| magic | 4 bytes, `WHALEN` |
| version | `u32`, currently 2 |
| build settings | 12 × `f32`, then `max_verts_per_poly` as `u32` |
| bounds | 6 × `f32` (`min.xyz`, `max.xyz`) |
| tiling settings | `tile_size` f32, `max_tiles`/`max_polys_per_tile`/`walkable_flags`/`ground_area` u32 |
| tile origin | 3 × `f32` |
| tile width | `f32` (zero for a legacy single tile) |
| tile_count | `u32` |
| per tile | `x`/`y` i32, bounds 6 × `f32`, `data_size` u32, Detour tile bytes |
| content hash | `u64` |

`deserialize()` validates magic, version, settings, sizes, and the content
hash. Version 1 assets (a single tile without tiling settings) are still read
and hashed with the legacy layout. Navmesh data is copied into the `NavMesh`,
so the caller's buffer may be released immediately.

## Queries

All queries use an internal `dtNavMeshQuery`. A `NavMesh` is move-only and
queries are **not thread-safe**; one mesh is queried from its owning thread.

- `closest_point(point, search_extents, filter)` - nearest navmesh point.
- `find_path(start, end, settings)` - world-space waypoints, including off-mesh
  jump/teleport connections. Detour's partial result flag becomes
  `NavPathStatus::Partial`; the path ends at the closest reachable point.
  `max_nodes` bounds the polygon corridor, `max_straight_points` bounds the
  output, `max_path_length` truncates the path and marks it partial, and
  `filter` controls flags and area costs.
- `raycast(start, end, search_extents, filter)` - `fraction < 1` means the ray
  hit a navmesh boundary or height change.
- `random_point(seed, filter)` - deterministic xorshift sampling.
- `poly_height(point, ..., filter)` - height of the nearest polygon.
- `collect_edges(out)` - polygon outlines for loaded tiles.

## ECS integration

`NavMeshComponent` marks the entity that owns a cooked navmesh asset id. The
actual mesh lives on `NavigationSystem`; M19 has no asset registry.

`NavAgentComponent` carries the authored radius/height/speed/acceleration,
target, path limits, target tolerance, and query include/exclude flags. Runtime
path state is reset on load. Adding the component is enough to create an agent;
there is no separate create call.

`NavigationSystem`:

```cpp
NavigationSystem navigation;
navigation.set_navmesh(std::move(mesh)); // moves ownership
navigation.set_physics_world(&physics_world); // optional

SimulationLoop loop(physics_world, physics_sync);
loop.set_navigation_system(&navigation);
```

Each fixed step, `NavigationSystem::update`:

1. Rebuilds an agent's path when its target changes or a new navmesh is set.
2. Advances `NavAgent` and writes `NavAgentComponent::desired_velocity/status`.
3. Writes `CharacterComponent::desired_velocity` when present. Jolt then owns
   the transform.
4. For a dynamic `RigidBodyComponent`, writes horizontal linear velocity when a
   `PhysicsWorld` is bound.
5. Otherwise integrates the local transform by the desired velocity and marks
   it dirty. Kinematic bodies take this path; static bodies are not moved.

`SimulationLoop` calls navigation first, then animation, then physics sync, so
character input reaches `PhysicsSyncSystem::sync_in` in the same substep.

`NavigationSystem::debug_draw` fills `physics::DebugLineList` with path
segments, target markers, and optionally navmesh polygon outlines. It produces
plain lines only, so a renderer can upload them without navigation knowing
about RHI.

## Tests

`tests/unit/navigation/test_navigation.cpp` covers:

- deterministic build hash and byte-identical serialization
- serialization round-trip, legacy version read, and truncated-asset rejection
- closest point, polygon height, random point
- blocked and clear raycasts
- path around a wall obstacle (with segment sampling)
- partial path from a length limit
- tiled path across a seam, plus deterministic tiled serialization
- middle-tile unload/reload producing a partial path, and radius streaming
- bidirectional and unidirectional off-mesh jump paths
- query flag filters and area costs
- ECS agent reaching a target around the wall, plus debug lines
- `NavAgentComponent`/`NavMeshComponent` scene serialization

## Limits

- Tiles are built up front; rebuilding individual tiles at runtime is not
  implemented. Unload/reload skips the Recast stage and uses the stored bytes.
- Detour links only exist between loaded neighbours. Loading a tile reconnects
  it, but existing agent paths hold poly references and must be rebuilt after a
  streaming change (`NavigationSystem` generation covers navmesh replacement,
  not per-tile load calls).
- Ground polygons share one authored area id/flag mask. Per-region areas would
  need a source-triangle area map.
- `NavAgent` is a steering follower, not DetourCrowd. It does not avoid other
  agents.
- Recast/Detour are not simulation-thread safe; do not query the same mesh from
  multiple threads.
