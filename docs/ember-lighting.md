---
title: "Ember particle lighting, shadows and SDF collision"
---
# Ember particle lighting, shadows and SDF collision

Ember's original sprite path is unlit: it writes the lifetime/tint colour with a
soft depth fade. The lit path is an opt-in permutation that evaluates the same
sun, split-sum IBL and shadow receivers as the scene, keeps a per-emitter lit
weight and additive emissive mix, and adds analytic plane/box SDF collision.
The default `--ember` path keeps the original unlit pipeline and image. The
shared set-0 layout gains one binding (8) for a small lighting block; the unlit
shader never declares it, the unlit fragment SPIR-V is hash-identical to the
base commit, and the unlit vertex instruction stream is identical (only
`OpMemberName` metadata for the two renamed authoring fields differs).

## Flags

| Flag | Effect |
|---|---|
| `--ember` | Unchanged unlit Ember path. |
| `--ember-lit` | Enables Ember and binds the lit sprite permutation (sun + IBL + shadow). |
| `--ember-shadow-debug` | Enables the lit path and writes the shadow factor as a grey ramp (debug view 3). Takes precedence over `--ember-debug` when both are passed. |
| `--ember-debug` | Enables Ember and writes the sort-order ramp (debug view 1). |
| `--umbra` | Selects the paged shadow receiver permutation for lit sprites; without it the four-cascade CSM receiver is used. |

`--ember-lit` implies `--ember`; no existing flag changes meaning.

## Shading equations

For a sprite texel with coverage `c`, particle colour `A = v_color.rgb` and
lifetime alpha `a`:

```
V = normalize(camera - world_position)
N = normalize(V + camera_right * x * 0.9 + camera_up * y * 0.9)
L = normalize(frame.sun.xyz)
shadow = mix(1, sample_shadow(world_position, N, view_depth), depth_fade)
sun = evaluate_brdf_standard(N, V, L, A, F0=0.04, metallic=0, roughness=0.72)
    * frame.sun.w * frame.sun_color.rgb * shadow
split = ibl_split_terms(brdf_lut, F0, roughness, NoV)
ambient = ibl_diffuse_term(irradiance, split, N, A, 0, 1)
        + ibl_specular_term(prefiltered, split, N, V, roughness, 1)
lit = sun + ambient * frame.lighting.x
rgb = A * (1 - lit_weight) + lit * lit_weight + A * emissive
alpha = v_color.a * coverage * soft_depth_fade
```

`F0`, roughness and the lobe functions are the shared `brdf.glsl` /
`ibl.glsl` implementations used by `pbr.frag` and `deferred_light.comp`; Ember
does not duplicate them. `evaluate_brdf_standard` already applies the `N·L`
cosine through its `NoL` factor.

The CPU mirror in `engine/ember/src/GpuParticle.cpp` is:

* `mix_particle_shading(albedo, lit_radiance, lit_weight, emissive)`
* `soft_depth_fade(particle_view_depth, scene_view_depth, soft_distance)`
* `shadow_factor(receiver_depth, occluder_depth, bias)` (hard one-tap reference)

`lit_weight = 0` and `emissive = 0` reproduce the unlit write
`vec4(v_color.rgb, alpha)` exactly. `lit_weight` and `emissive` live in
`GpuEmitterDesc` alongside the collision controls, so the 80-byte particle record
is unchanged and the emitter block is 1,104 bytes after the `friction`/padding
addition. Sun colour and the IBL/shadow enables travel in a separate 32-byte
uniform block at set 0 binding 8 so the unlit frame block stays at its original
208-byte std140 layout.

## Shadow sampling

The lit fragment shader includes `shaders/glsl/include/shadow.glsl` and calls
`sample_shadow(world_position, normal, view_depth)`. Two permutations are
compiled from the same source:

| SPIR-V | Receiver set |
|---|---|
| `particles_sprite_lit.frag.spv` | CSM set 3: uniform block + comparison array + raw depth array |
| `particles_sprite_lit_umbra.frag.spv` | Umbra set 3: level block + page table + comparison atlas + raw atlas |

The pass creates descriptor-set layouts identical to the scene receiver
layouts and binds the host's existing set 3 at draw time, so the cascade split,
PCSS settings, page table and atlas are the active scene values. The lit
pipeline layout is `[0 frame/lists, 1 empty, 2 IBL, 3 shadow]`; set 1 is an
empty layout because the scene uses set 2/3 for lighting.

The shadow factor is multiplied by the soft-particle depth fade:

```
fade = clamp((scene_depth - view_depth) / soft_distance, 0, 1)
shadow = mix(1, sample_shadow(...), fade)
```

This fades shadow influence out where the billboard approaches the receiving
surface, so contact pixels do not flicker between lit and shadowed.

## SDF collision

Three collision modes extend the existing plane/depth modes:

| Mode | Solid | Push-out |
|---|---|---|
| `sdf-plane` (5) | `y < plane_y` | clamp `y` to `plane_y`, reflect `v.y` |
| `sdf-box` (6) | box centred at the emitter translation with `shape_extents` half extents | nearest-face clamp and axis reflection |
| `sdf-mesh` (7) | bounded voxel SDF built from a triangle mesh in emitter local space | trilinear sample, move along the gradient, reflect the world-space normal |

The box field is the standard point-box SDF:

```
q = abs(p - c) - h
d = length(max(q, 0)) + min(max(q.x, max(q.y, q.z)), 0)
```

When `d < 0`, Ember picks the axis with the largest `q` component (the least
penetration), moves the particle to `c ± h` on that axis and reflects the inward
velocity with `restitution`; the two tangential components are scaled by
`1 - friction`. The shader helper is `whale_sdf_push_out()` in
`particles_update.comp`; the CPU oracle is `ember_sdf_push_out()` plus
`GpuParticleSim::integrate_slots()`. A plane/box has no texture fetch, no extra
descriptor and no per-particle allocation.

The mesh mode samples the same kind of field through `mesh_sdf.glsl` (compute
bindings 13/14). `build_mesh_sdf()` stores exact distances inside a default
three-voxel band and clamps farther values; the sign comes from the winding
number, so shared edges and vertices cannot double-count. The shader transforms
the particle into local space, samples trilinearly, uses a central-difference
gradient and transforms the push back to world space before reflecting. The CPU
mirror is `mesh_sdf_push_out()` in `MeshSdf.cpp`. Bounds and caps are documented
in `docs/particles-gpu.md`.

## Debug views

| View | Output |
|---|---|
| 0 | Normal shaded/unlit particle. |
| 1 | Sort-order ramp (`--ember-debug`). |
| 2 | Reserved (overdraw experiments). |
| 3 | Shadow factor as a grey ramp (`--ember-shadow-debug`, lit path only). |

## Capture and validation

Capture at 1280x720:

```
whale_pbr --headless --deterministic --frames 240 --width 1280 --height 720 \
        --ember --ember-lit --dump-frame docs/screenshots/ember-lit.png
```

Validation was enabled (`validation=true`). The run completed 240 frames with
no `VUID-*` errors, no validation errors and no leaked objects. The unlit
`--ember` path was also captured to a temporary file with the same binary; the
lit pipeline, IBL set and shadow set are never bound when `--ember-lit`
(or `--ember-shadow-debug`) is absent.

Default-path parity was measured against a clean worktree at The feature base
commit `b2a0e21`. Both binaries rendered 120 deterministic frames; the
base-vs-current comparison is no worse than the base-vs-base self comparison:
mean absolute channel delta 0.035 with 0.07% of pixels differing by more than
two 8-bit levels (base self: 0.041 and 0.13%). The checked-in
`docs/screenshots/ember-particles.png` predates that base commit (99% of pixels
differ by more than two levels from both captures for scene reasons outside this
lane), so it is not a usable parity reference.

The capture command also adds `TransferSrc` to the forward HDR target: the
existing transparent pass copies the lit image into its own colour target, and
the forward target previously lacked the required usage bit (the deferred
target already had it).

## Measured cost

Debug build, validation on, Intel UHD, 1280x720, 120 frames, `--profile`:

| Path | `particles.render` GPU p50 | p95 | max | Frame total |
|---|---|---|---|---|
| `--ember` | 2.473 ms | 3.603 ms | 4.613 ms | 20.79 s |
| `--ember --ember-lit` | 5.113 ms | 10.711 ms | 12.422 ms | 20.84 s |

The lit sprite permutation costs about **+2.64 ms p50 / +7.11 ms p95** at this
resolution on the debug Intel UHD. The wall-clock total is dominated by the
simulation/sort work and is within run-to-run noise. A release/discrete-GPU
measurement is still required for the 3 ms / 4K target.

## Sources read

Read-only study; paths are citations only. No code, identifiers, shader text or
formats were copied.

| Area | Source |
|---|---|
| Camera-facing spherical particle normal | `resources/UnrealEngine/Engine/Shaders/Private/ParticleVertexFactoryCommon.ush:7-28` |
| Shadow-depth opacity for particles | `resources/UnrealEngine/Engine/Shaders/Private/ParticleVertexFactoryCommon.ush:33` |
| Particle SDF length limit and collider type | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:9`, `:44` |
| SDF collision normal/depth and response | `resources/godot/servers/rendering/renderer_rd/shaders/particles.glsl:330-333`, `:496-536`, `:555-663` |
| Lit particle normal/lighting/scatter contract | `resources/WickedEngine/WickedEngine/shaders/emittedparticlePS_soft_lighting.hlsl:1-141` |
| Soft depth fade and early depth test | `resources/WickedEngine/WickedEngine/shaders/emittedparticlePS_soft.hlsl:15`, `:79-83` |
| Particle shadow pass | `resources/WickedEngine/WickedEngine/shaders/emittedparticlePS_shadow.hlsl` |
| O3DE particle/soft effects tree | `resources/o3de/Gems/Atom/Feature/Common/Assets/Shaders` contains no particle or soft-effect shader in this snapshot; no file cited. |

## Risks and limits

* Lit weight is per emitter, not a per-particle texture. A future Sprite
  attribute can carry it without changing the particle record size by using one
  of the unused `params` lanes.
* Only sprites have the lit permutation; ribbons, meshes and light billboards
  stay unlit.
* Ember does not cast shadow-map depth. Particles receive shadows but do not
  appear in the sun shadow map.
* SDF collision supports one analytic plane or one axis-aligned box per emitter,
  not arbitrary meshes or 3D textures.
* CPU/GPU parity is formula-level and enforced by shared helpers; there is no
  device-backed lit-shading pixel test in This feature. The existing GPU suites
  validate the shader modules through the sample capture.
