---
title: "G3: HLOD handoff"
---
# G3: HLOD handoff

Status: runtime selection/fade implemented behind the R6 interface; cooked proxy
meshes are still supplied by R6 when it merges.

## Boundary

`engine/scene/include/whale/scene/Hlod.h` is renderer-neutral. It consumes stable
source ids, mesh/material ids, world bounds, and cooked proxy records. It emits
`HlodFrame` draws (`HlodDraw`) with complementary opacity weights. The scene
module never links RHI, Vulkan, renderer, or Jolt types.

```
cook (R6)        runtime (G3)                 renderer
HlodProxy  --->  HlodHandoff::set_scene  ---> HlodFrame::draws
mesh id          distance switch + 0.1 s fade      source or proxy draw
bounds           collision AABB stub               opacity weight
```

Until R6 is merged, `HlodProxyBuilder` produces deterministic metadata-only
proxies: static sources are binned into 64 m (near) and 256 m (far) XZ cells,
each proxy gets the union bounds, a source-id list, and a collision AABB.
`HlodProxy::resident` is false by default, so an unbaked/test scene always keeps
the source meshes visible. R6 supplies `IHlodProxyProvider` (or fills the same
records) and marks a proxy resident when its merged mesh is uploaded.

## Distance switch and fade

- The near proxy takes over when the camera-to-cluster-centre distance reaches
  `HlodProxy::transition_distance` (64 m by default). Using the centre instead
  of the bounds surface prevents a camera standing inside a cell from switching
  away from detailed geometry.
- The far proxy takes over at 256 m by default.
- Release happens at 90% of the enter distance (`HlodSwitchSettings::
  release_fraction`), which provides hysteresis at the boundary.
- A tier change blends over 0.1 s (`fade_duration`, matching the Renderer2
  spec's LOD cross-fade). The blend advances by `dt / fade_duration` per update
  and is clamped, so a teleport cannot snap a tier in one frame.
- The weights are complementary. For a source in a near cell under a far cell:
  `source = (1-near)(1-far)`, `near = near(1-far)`, `far = far`; they sum to one.
  A source with no near cell blends directly `source = 1-far`, `far = far`.
- Hysteresis and fade state live per proxy. Moving the camera back and forth
  across a threshold cannot produce an empty frame or a one-frame pop.

## Collision stub

`HlodProxy::collision` carries the cluster AABB and layer. `HlodFrame::
collisions` exposes a proxy once its opacity is at least 0.5; the caller can
mirror that AABB into Jolt, suppress the source colliders listed in
`HlodCollisionDraw::sources`, and restore them when the proxy releases. No
physics body is created by this module.

## Integration

- G2/world streaming: pass the cell's static instances to `HlodProxyBuilder` or
  a cooked provider; the selection is independent of cell streaming.
- R6: implement `IHlodProxyProvider::proxies()` from the cooked `.kmesh` v2 LOD
  records and return true from `proxy_resident()` once the merged mesh exists.
  Fill `HlodProxy::mesh`, `material`, `bounds`, `transition_distance`, `parent`,
  `sources`, and `collision`. Rebase only this provider; the handoff does not
  depend on the R6 branch.
- Renderer: consume `HlodFrame::draws`; `opacity` is a per-draw blend weight. The
  current forward path has no per-instance opacity, so the R6 integration should
  either add one or use dithered alpha while cross-fading.

## Validation

`tests/unit/scene/test_hlod.cpp` covers deterministic cluster ids/bounds,
negative cells, dynamic-source exclusion, source/proxy complement over a 600 m
camera sweep (forward and reverse), hysteresis, unresident fallback, collision
stub handoff, provider injection, invalid input rejection, and a 100-source to
one-proxy draw reduction.
