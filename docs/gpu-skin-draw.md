---
title: "GPU skin cache in the PBR and shadow draw paths"
---
# GPU skin cache in the PBR and shadow draw paths

Status: wired behind `--gpu-skin` (default off). Correctness and validation are
proven; the measured win on the current one-character scene is neutral, so the
palette path stays the default until a larger workload pays for the dispatch.

The facade and its buffer contract are documented in `docs/gpu-skin.md`. This
document covers the consumer side: how the animated character reaches the cache,
which descriptor sets and barriers connect the compute pass to the forward,
deferred and shadow pipelines, and the measured numbers.

## Data flow

```
character.gltf bind-pose vertices
        |
        v
GpuSkinVertex[360]  (one 80-byte record per vertex, joints as u32)
        |
        v
GpuSkinCache (instance slot = frame index % 2)
   palette mat4[256] <- 15 animated bind-relative matrices per frame
        |
        v  skin.cache compute dispatch, 6 workgroups of 64
positions[] normals[] tangents[]  (vec4 per vertex, host-visible)
        |
        +--> pbr_skincache.vert.spv  (set 4)  ------> pbr.frag / gbuffer.frag
        |
        +--> shadow_depth_skincache.vert.spv (set 2, +UMBRA variant)
                 |
                 v
            4 CSM cascades (or the paged Umbra atlas) read the same buffers
```

One dispatch per frame replaces one palette evaluation per skinned draw. The
character is one submesh, so the palette path evaluated the 15-bone blend five
times per frame (one opaque draw plus four cascade casters); with the cache it is
evaluated once and fetched five times.

## Frame slots

The cache owns `instance_capacity = Device::frames_in_flight()` instance slots
(2 by default, 3 with `--frames-in-flight 3`), each with its own palette,
position/normal/tangent arrays, and descriptor set. The slot is
`device.frame_index() % device.frames_in_flight()`:

* the palette upload happens after `Device::begin_frame()` has waited on that
  slot's fence (safe rotation; no host write races the previous submission),
* `skin.cache` records `GpuSkinCache::record(commands, slot)` in the frame graph,
* every draw binds `descriptor_set(slot)`, so the shadow and opaque passes in
  one frame always read the same pose.

The vertex stream/pipeline are shared across slots; only the mutable arrays and
palette rotate. `GpuSkinCache::update_palette()` writes only
`max(new_bone_count, previous_bone_count)` matrices, so a 15-bone character
uploads 960 bytes per frame instead of the full 16 KiB array, while a shrinking
palette still clears its tail to identity.

## Descriptor sets

The cache exposes its compute descriptor layout to the graphics stages:

| Binding | Contents | Stages |
|---:|---|---|
| 0 | bind-pose `GpuSkinVertex[]` | compute |
| 1 | palette `mat4[256]` | compute |
| 2 | positions `vec4[]` | compute, vertex |
| 3 | normals `vec4[]` | compute, vertex |
| 4 | tangents `vec4[]` | compute, vertex |

Only three storage buffers are visible to the vertex stage, which stays inside
the four guaranteed per-stage storage-buffer slots. The set index differs per
pipeline layout because the existing layouts differ:

| Pipeline | Set 0 | Set 1 | Set 2 | Set 3 | Set 4 |
|---|---|---|---|---|---|
| `pbr_skincache.vert` (forward) | camera | material | IBL | shadow | cache |
| `pbr_skincache_gbuffer.vert` (deferred) | camera | material | cache | - | - |
| `shadow_depth_skincache.vert` | cascade block | material | cache | - | - |
| `shadow_depth_umbra_skincache.vert` | page push constant | material | cache | - | - |

The forward PBR layout therefore uses five sets, the same count as the existing
virtual-texture path (set 4 is not used by both at once: the character is never
virtual-textured).

## Shader modules

`shaders/glsl/include/skin_cache.glsl` declares the three read-only arrays and
`whale_skin_cache_{position,normal,tangent}()`; each fetches at `gl_VertexIndex`.
`WHALE_SKIN_CACHE_SET` selects the set number at compile time. `pbr.vert` and
`shadow_depth.vert` choose the cache path under `SKIN_CACHE`, the existing
palette path under `SKINNING`, and the static path otherwise. The palette path is
byte-for-byte unchanged.

Compiled permutations (`glslangValidator -V --target-env vulkan1.2`):

| Shader | Defines | Purpose |
|---|---|---|
| `pbr.vert.spv` | - | static |
| `pbr_skinned.vert.spv` | `SKINNING=1` | palette fallback |
| `pbr_skincache.vert.spv` | `SKIN_CACHE=1 WHALE_SKIN_CACHE_SET=4` | forward cache read |
| `pbr_skincache_gbuffer.vert.spv` | `SKIN_CACHE=1 WHALE_SKIN_CACHE_SET=2` | deferred cache read |
| `shadow_depth.vert.spv` | - | static CSM |
| `shadow_depth_skinned.vert.spv` | `SKINNING=1` | palette CSM |
| `shadow_depth_skincache.vert.spv` | `SKIN_CACHE=1 WHALE_SKIN_CACHE_SET=2` | cache CSM |
| `shadow_depth_umbra.vert.spv` | `UMBRA=1` | static paged |
| `shadow_depth_umbra_skinned.vert.spv` | `UMBRA=1 SKINNING=1` | palette paged |
| `shadow_depth_umbra_skincache.vert.spv` | `UMBRA=1 SKIN_CACHE=1 WHALE_SKIN_CACHE_SET=2` | cache paged |

All ten compile cleanly; the PBR and shadow fragment permutations are unchanged.

## Barriers and ordering

`GpuSkinCache::record()` uploads the palette (host write) and moves it to
shader-read, moves the three cache arrays from shader-read to shader-write, then
dispatches and issues the compute-to-graphics barrier. The frame graph declares
`skin.cache` with no textures; explicit dependencies keep it alive and order it:

```
shadow.cascades (or umbra.render)     -> depends on skin.cache
pbr.opaque (or gbuffer)               -> depends on skin.cache
```

The CPU fallback uses the same path: `record()` evaluates `evaluate_skin_cpu()`,
writes the same host-visible arrays, and leaves host-write-to-shader-read
barriers, so no pipeline change is needed when compute is unavailable.

## Flags and captures

| Flag | Default | Effect |
|---|---|---|
| `--gpu-skin` | off | creates the cache, uploads the rig palette per frame, dispatches once, and routes the character's PBR/GBuffer/shadow draws through the cache vertex modules |
| `--deferred` | off | selects the GBuffer cache permutation (`pbr_skincache_gbuffer`) |
| `--umbra` | off | selects the paged shadow cache permutation |
| `--toon` | off | toon fragment permutations over the same cache vertex module |

When `--gpu-skin` is absent, none of the cache shaders are loaded, no cache
objects are created, and the palette path is bit-identical to before. When the
cache cannot be created, the sample logs a warning and keeps the palette path.

Capture:

```
whale_pbr --gpu-skin --headless --deterministic --width 1280 --height 720 \
        --frames 30 --dump-frame docs/screenshots/gpu-skin-draw.png
```

All changed permutations were run with validation enabled (Debug default):
forward, `--deferred`, `--umbra`, and `--toon` produced no Vulkan validation
messages and no leaked objects.

## Measured numbers

Host: Intel UHD Graphics (integrated), Debug build, 1280x720, `whale_pbr --bench
--frames 60 --warmup 20`, medians of three runs. "Palette" is the default path;
"cache" is `--gpu-skin`. Per-pass values are GPU p50 from the profiler.

| Metric | Palette path | Cache path | Delta |
|---|---:|---:|---:|
| CPU palette upload | 0.0136 ms/frame (0.0133-0.0163) | 0.0171 ms/frame (0.0137-0.0185) | +0.0035 ms median, ranges overlap |
| `pbr.opaque` GPU p50 | 3.542 ms | 3.334 ms | -0.208 ms |
| `shadow.cascade0` GPU p50 | 0.358 ms | 0.338 ms | -0.020 ms |
| `skin.cache` GPU p50 | - | 0.137 ms | +0.137 ms |
| Total graph GPU p50 | 16.04 ms | 16.26 ms | +0.22 ms (+1.4%) |

Honest reading: on this scene the cache path is **neutral to slightly negative**.
The character is 360 vertices in one submesh, so removing four vertex-shader
palette evaluations saves less than the cost of one dispatch, and the bucket
timings move by less than run-to-run noise (~0.3 ms). The CPU upload does not get
cheaper either: one material uploads 8 KiB, while the cache uploads a 960-byte
palette plus its per-frame bookkeeping. The path should pay off with more
instances, submeshes or vertex work per pose (many casters, dense meshes, or
several characters sharing the stream); that is not measured here. The default
therefore stays off.

CPU fallback (`record()` on devices without compute, or when the compute SPIR-V
is absent): the Debug CPU reference costs 0.67-1.03 ms for a 2048-vertex mesh
(0.33-0.50 us/vertex) in `gpu_skin_cpu_skinning_cost`. The sample reports the
active path and its per-frame cost at exit (`[skin] ...`).

## Correctness

* `gpu_skin_vertex_fetch_matches_cpu` builds the real cache, binds its descriptor
  layout to a graphics pipeline using `tests/shaders/skin_cache_fetch.vert`
  (which includes the shipping `skin_cache.glsl`), draws one triangle per three
  cache records, and compares every fetched record against
  `evaluate_skin_cpu()`.
* `gpu_skin_palette_shrink_clears_tail` guards the incremental palette upload.
* `gpu_skin_fallback_selection` verifies the fallback is refused when disabled
  and selected when allowed.
* `gpu_skin_draw_path_smoke` runs the real `whale_pbr --gpu-skin` and requires a
  clean exit, the cache-path log line, a written frame, and no `[vulkan]` or
  leak message.
* Visual parity: the palette and cache captures at 1280x720 differ by MAE
  0.000118 linear, SSIM 0.998446, and 0.1965% of pixels above 2 LSB. All of the
  above-threshold pixels are on the character silhouette/shadow: the cache path
  normalises the blended normal/tangent and applies the palette determinant to
  tangent handedness, which the palette vertex shader leaves to the fragment
  stage. The difference is sub-pixel edge shading, not a pose difference.

## Resources read

Behavior and technique only; no source, identifiers, shader text, or asset
layouts were copied.

| Path | Used for |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometry.ush` | cache read set: positions, previous positions, tangents |
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometryCommon.ush` | cache-vs-direct source switch and per-vertex cache load by vertex index |
| `resources/UnrealEngine/Engine/Shaders/Private/Skinning/SkinnedGeometryRead.usf` | vertex-index readback shape |
| `resources/o3de/Gems/Atom/Feature/Common/Code/Source/Mesh` (`MeshFeatureProcessor.cpp` dispatch list) | per-draw compute dispatch placement next to the draw list |
| `resources/WickedEngine/WickedEngine/wiRenderPath3D.cpp` | render-path ordering reference (no skin pass symbol in this file) |
| `resources/WickedEngine/WickedEngine/shaders/skinningCS.hlsl` | 64-thread vertex dispatch, influence loop, normalize-after-blend |

## Limits

* One cache stream per mesh; several characters need one instance slot per
  character per frame (the facade supports it, the sample wires one character).
* No previous-position/velocity cache, so a skinned draw still reconstructs
  motion vectors from the current pose exactly like the palette path.
* Outputs and palettes are host-visible because the CPU fallback shares them; a
  shipping compute-only path can move them to device-local storage.
* The path is limited to materials that are not virtual-textured; the sample
  character never is.
* Cloth stays on the palette path: its vertices are CPU-deformed already.
