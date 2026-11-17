---
title: "GPU Sprout scatter"
---
# GPU Sprout scatter

Status: implemented (three-pass compute placement + CPU fallback + budgeted
commit + parity tests). `engine/sprout` stays graphics-free and authoritative
for the graph. `engine/renderer/GpuSprout` mirrors the sampler's placement
contract on a compute device and leaves the point stream, the stable slot
indices and a 64-byte draw record for the PBR/game renderer.

Scope of This feature is the sampler/density/placement stage and the commit budget.
The PBR draw path is deliberately unchanged; the integration command is a
follow-up (see below).

## Modules

| Path | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/GpuSprout.h` | Public params, field sampler, reference RNG, CPU reference, `GpuSproutScatter` facade. |
| `engine/renderer/src/GpuSprout.cpp` | Buffer upload, three dispatches, readback, CPU fallback, budgeted commit, draw packing. |
| `shaders/glsl/sprout_scatter.comp` | Count, prefix and place passes in one shader. |
| `tests/unit/renderer/test_gpu_sprout.cpp` | RNG mirror, graph parity, density/bounds rejection, budget, GPU parity, 1 km benchmark. |
| `docs/sprout.md` | Existing CPU graph, node set, streaming and budgets. |

`engine/renderer/CMakeLists.txt` adds `src/GpuSprout.cpp`; the shader is compiled
by the sample and test shader rules into `sprout_scatter.comp.spv`.

## Contract

The pass reproduces the Sprout surface/grid placement stage:

1. The candidate lattice is anchored at `params.bounds.min`, with one padded
   ring past each edge (`grid_range(domain, limit, spacing)` in the CPU
   sampler). `params.bounds` is normally one streaming cell or one whole demo
   domain.
2. Every candidate `(ix, iz)` seeds
   `stream_seed(seed, node_id, 1, ix, iz, 0x53555246)` and draws the X jitter,
   Z jitter, the density gate (only when the effective density is below 1) and
   the point seed in that order.
3. A candidate is rejected when the jittered XZ leaves the domain or the height
   field, or when the density gate rejects it. `points` keeps accepted slots in
   slot order and caps the list at `params.max_instances`.
4. Accepted records carry the stable slot index (`meta.x`) and the point seed
   (`meta.y`). Nothing depends on dispatch order, so the list is identical on
   every run for one seed.

The existing spawner's even-stride trim is not reproduced; the GPU contract is a
prefix cap in slot order. The graph parity test keeps the cap above the accepted
count, and the runtime knob is the commit budget. Filters that follow the
sampler (slope select, density filter, Poisson, transform jitter) remain CPU
graph nodes in This feature.

## Buffer layout

`GpuSproutPoint` (std430, 64 bytes) is the compute output and the point buffer:

| Offset | Type | Meaning |
|---:|---|---|
| 0 | `vec4` | world position, `w` = point density |
| 16 | `vec4` | unit quaternion `xyzw` |
| 32 | `vec4` | scale `xyz`, `w` reserved |
| 48 | `uvec4` | stable grid slot, point seed, flags, reserved |

Inputs are two `float` storage arrays (`width * height`): bilinear height and an
optional density map. Both use the same corner-aligned texel mapping and the
same central-difference normal (step 0.5) as the CPU mirror, so a host can build
a Sprout `Surface` from `gpu_sprout_field_height()` /
`gpu_sprout_field_normal()` and compare the two paths directly.

`GpuSproutDraw` (64 bytes) is the committed, renderer-facing record documented
in `docs/sprout.md`:

```
vec4 position_scale;   // xyz position, w uniform scale
vec4 rotation_params;  // x yaw, y wind phase, z mesh/type, w seed
vec4 tint;
vec4 params;           // fade start, max distance, wind, flags
```

`GpuSproutInstance` is the host-side view (position, quaternion, scale, density,
seed, stable slot, mesh/material, tint, fade/wind params).

## Dispatch

One shader, three modes selected by the push block (`GpuSproutPush`, 128 bytes;
the Vulkan guaranteed minimum):

| Mode | Invocations | Work |
|---:|---|---|
| 0 count | `ceil(slots / 64)` groups | place each slot, write a 0/1 slot flag, reduce per-group accepted counts in shared memory (no atomics) |
| 1 prefix | one group, thread 0 | exclusive prefix sum over group counts; writes `accepted`, `written = min(accepted, cap)`, group count |
| 2 place | `ceil(slots / 64)` groups | recompute accepted slots, compute the in-group rank from slot flags, write the point at `group_offset + rank` when below the cap |

Each dispatch is followed by a compute-to-compute memory barrier; the final
point copy uses `ShaderWrite -> TransferRead`. The point buffer is
`min(slots, max_instances) * 64` bytes; the staging buffer is the same size.
The 1 km configuration below is 25,921 slots and 406 groups.

The shader has no 64-bit integer type because the RHI does not enable
`shaderInt64`. It carries the 64-bit reference state as `uvec2` and implements
`mul_high`, shifts, `mul64`, `mix64`, `combine_seed` and the xorshift/multiply
step with 32-bit words. `SproutScatterRng` is the host mirror; the
`sprout_scatter_hash_matches_reference_rng` test pins it to
`whale::sprout::Rng`/`stream_seed` bit for bit, so the shader and the CPU fallback
start from the same stream tuple.

## CPU fallback

`create(nullptr, desc)` builds only the host path. The same happens when the
device has no compute queue, the SPIR-V is missing, or pipeline creation fails;
`uses_cpu_fallback()` and `error()` report it and `create()` still returns true
for valid inputs. `dispatch()` then calls `evaluate_sprout_scatter_cpu()`, which
is the same placement helper the shader mirrors and produces the same 64-byte
records. A GPU submit or readback failure falls back for that dispatch.

The CPU path is a correctness path, not a throughput path: the 1 km benchmark
below is ~37.6 ms in Debug.

## Commit budget

`dispatch()` prepares the accepted points and resets the commit cursor.
`commit_frame(max_instances, budget_ms)` moves at most `max_instances` records
into `committed()` and `draw_buffer()`, and stops once the wall clock budget has
elapsed. It always commits at least one record when work is pending and the cap
is non-zero, so a tiny budget cannot stall progress. The cap is a hard limit;
the test drives `commit_frame(97, 0.0)` and `commit_frame(128, 0.0)` to the end
and checks every call and the total. `commit_frame()` with no arguments uses
`desc.commit_max_per_frame` (4096) and `desc.commit_budget_ms` (1.5).

The commit is host-side in this v1. A renderer that draws from the GPU point
buffer can instead use `point_buffer()` directly and skip the host copy; the
draw buffer exists for the current instanced-PBR path.

## Measured numbers

Reference reference machine: Intel UHD Graphics, Windows, Debug build
(`whale_tests.exe --filter sprout`, validation enabled). The benchmark case is
`sprout_scatter_forest_benchmark`: 1024 m terrain, 6.5 m spacing, 0.9 jitter,
seed 1337, 24,000-instance cap, 257x257 sampled height field. "GPU" includes the
three dispatches, the staging copy and the synchronous readback.

| Path | ms | Notes |
|---|---:|---|
| CPU graph (surface sampler + foliage spawner) | 40.4 - 94.3 | Debug, 3 runs under shared-lane load; includes graph plumbing and instance packing |
| CPU scatter reference (fallback) | 37.6 - 58.0 | Debug, 5 samples per run |
| GPU scatter (`dispatch()` + readback) | 19.6 - 30.4 | 1.84x - 2.04x the CPU reference; 406 + 1 + 406 groups |
| Commit, 24,000 instances | < 1 caller-budget slice | capped at 4096 and 1.5 ms per default call |

Run-to-run variance is large because The feature machine also served other build
and test lanes; the ratio (1.8x-2.0x) was stable across the three runs. Parity
measurement from `sprout_scatter_gpu_matches_cpu` (65x65 field, 11 m spacing,
density map, 1047 accepted instances):

- accepted/written counts: 1047 / 1047, identical to the CPU reference;
- worst position delta: 5.0e-6 m;
- worst quaternion component delta: 3.1e-5.

The GPU is only ~1.9x faster in Debug because the readback is synchronous and
the pass re-evaluates each slot twice (count and place). A shipping path that
keeps the point buffer resident removes the readback; that is the next step, not
part of This feature. No capture is included because the PBR draw path was out of
scope.

## Integration command (follow-up)

The buffers are exposed and ready:

- `point_buffer()`: device-local `GpuSproutPoint[]`, written by the compute pass;
- `count_buffer()`: 4 x `u32` (accepted, written, group count, reserved);
- `draw_buffer()`: host-visible `GpuSproutDraw[]` for committed instances;
- `committed()`: the same records on the host;
- `instance_count()`, `pending_commit()`, `committed_count()`.

The planned command is:

```
whale_pbr --sprout-gpu assets/sprout/forest.sprout.json --sprout-seed 1337
```

It should create a `GpuSproutScatter` per cell, call `dispatch()` on the
generator worker or once per finished cell, call `commit_frame()` under the
frame budget, and bind `draw_buffer()` with the existing instanced foliage
vertex/fragment pair while Umbra renders the shadow pass. That wiring is a
separate renderer lane; This feature does not change `samples/pbr/main.cpp`.

## Tests

`--filter sprout` runs 16 cases; the six new ones are:

| Case | Coverage |
|---|---|
| `sprout_scatter_hash_matches_reference_rng` | headless pin of the 32-bit-word 64-bit RNG against `whale::sprout::Rng` |
| `sprout_scatter_cpu_matches_graph` | CPU reference vs a real SurfaceSampler+FoliageSpawner graph: count, position, rotation, seed, tint, fade |
| `sprout_scatter_density_map_and_bounds` | zero-density band, jittered out-of-domain rejection, density map vs uniform |
| `sprout_scatter_cpu_fallback_and_commit_budget` | no-device path, accepted count, hard commit cap, zero-budget progress |
| `sprout_scatter_gpu_matches_cpu` | GPU/CPU parity, determinism, different-seed divergence, GPU commit cap |
| `sprout_scatter_forest_benchmark` | 1 km CPU vs GPU timing and instance-count equality |

GPU cases skip cleanly with `SKIP ...: no Vulkan device` / `compute
unavailable`, so headless lanes stay green.

Shader validation:

```
glslangValidator -V --target-env vulkan1.2 shaders/glsl/sprout_scatter.comp
spirv-val sprout_scatter.comp.spv
```

Both exit 0.

## Limitations

- Placement only: slope select, density filter, Poisson spacing, transform
  jitter and HLOD splitting are still CPU graph nodes.
- The GPU cap is a prefix cap, not the spawner's even-stride trim.
- Readback is synchronous in v1; the point buffer stays device-local but the
  facade waits for the queue to copy it to staging.
- The height field is bilinear; the graph's `surface_height` callback and
  triangle ray test are not sampled on the device.
- Cross-cell Poisson spacing is still a per-cell rule (same as the CPU graph).
- No PBR draw integration or screenshot in This feature.

## Resources read

Behavior, contracts and technique only; no source, identifiers, shader text,
asset formats or data layouts were copied. Paths are under
`C:\Users\Niaow\whale\resources` (read-only).

| Path | Contract/technique used |
|---|---|
| `UnrealEngine/Engine/Plugins/PCG/Source/PCG/Private/Elements/PCGSurfaceSampler.cpp` | Per-cell random stream from `(seed, cell x, cell y)`, a ratio gate drawn before jitter, independent X/Y jitter, per-point seed from the stream, and density applied after placement. This drove the stream tuple order, the density gate position and the per-point seed. |
| `UnrealEngine/Engine/Plugins/PCG/Source/PCG/Public/Data/PCGPointData.h` | Point data exposes transform, density, bounds and seed as parallel value ranges. This supports the dense `GpuSproutPoint` record with a stable slot and seed. |
| `UnrealEngine/Engine/Plugins/PCG/Source/PCG/Private/Elements/PCGDensityFilter.cpp` | Inclusive lower/upper density bounds with invert and normalize switches; used to shape the density test bands. |
| `godot/servers/rendering/renderer_rd/storage_rd/mesh_storage.cpp` | Multimesh instance data is one packed float stride per instance (transform, optional color, optional custom data) in a storage buffer. This drove the 64-byte draw record and the stable per-instance stride. |
| `WickedEngine/WickedEngine/wiScene.h`, `WickedEngine/WickedEngine/shaders/ShaderInterop_Renderer.h` | Scene instance arrays are uploaded per frame and the shader interop block carries an `instanceBuffer` index plus `instanceCount`. This supports the device-local point buffer + small count buffer split. |
| `o3de/Gems/Atom/Feature/Common/Code/Source/Mesh/MeshInstanceManager.cpp` | Instance groups are keyed by a mesh/group key and managed separately from draw items. This confirmed keeping the placement output independent of mesh/material selection. |
| `docs/sprout.md` | Existing sampler, density gate, streaming-cell and budget contracts. |
| `docs/design/clean-room-policy.md` | No copying of code, names, formats or comments; Resources-read table required. |

No two-room split was produced for This feature because the reference reading was
limited to behavior contracts already summarized in `docs/sprout.md`; the
implementation, buffer layout and shader are new and documented above.
