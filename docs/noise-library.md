---
title: "Surface noise library"
---
# Surface noise library

Status: technical note. Owner: engine. Last updated: 2026-11-13.

Scope: `shaders/glsl/include/noise.glsl` — the shared ALU noise library for surface
textures (material variation, cap/foam breakup, wind gusts, painterly masks) and its
CPU mirror in `tests/unit/renderer/test_noise_library.cpp`. This is the general-purpose
surface-texture noise set; the cloud flipbook sampler stays in `cloud_noise.glsl` and
the glint probes keep their own integer-hash utilities.

## Model

All noise is ALU-only (no texture fetch), deterministic per lattice point, and
continuous except where stated. Every function is side-effect free and branch-free so
it is legal inside divergent material evaluation.

### Integer hash

`noise_hash3(uvec3)` is the one hash every noise below builds on. A 32-bit linear
congruential step multiplies the state, then two Feistel rounds cross-multiply the
three words, and the well-shuffled top 16 bits are returned per component. The
O'Neill permuted-congruential family (JCGT 0009/03/02) is the public basis. Signed
coordinates are reinterpreted as unsigned first so negative lattice positions behave.

`noise_hash01` converts one lane to `float * 2^-16`, i.e. `[0, 1)`.

### Quintic ramp

The interpolation weight is `t*t*t*(t*(t*6-15)+10)` — zero first and second derivative
at both ends. `noise_ramp` (scalar) and `noise_ramp_derivative` are exposed because the
gradient-noise analytic path needs both.

### Value noise

`noise_value2` / `noise_value3`: hash the surrounding 2/8 lattice corners, blend with
the quintic ramp. Range `[0, 1)`, continuous, cheap; used where banding is acceptable
and every ALU counts (dither masks, per-triangle variation).

### Gradient noise

`noise_gradient3(vec3, seed)` is the one gradient-noise entry: a 2D call passes
`vec3(v, 0)` and a 1D call passes `vec3(v, 0, 0)`, which is also how the reference
shapes its single implementation. Corner seeds come from `dot(iv, primes)` with
primes `(19, 47, 101)` so offsets can be added algebraically; a corner's gradient
direction is the masked-bit vector `((hash & (0x8000,0x4000,0x2000)) * (2^-14, 2^-13,
2^-12)) - 1` and its contribution is `dot(direction, offset)`. Range is roughly
`[-1, 1]` and the value is exactly `0` at integer lattice points — the property the
CPU mirror pins.

`noise_gradient2(v, seed)` is the 2D wrapper. Tiling variants take an integer
`repeat_size` and wrap the lattice coordinate before seeding, for seamless surface
textures.

### Simplex noise

`noise_simplex3(v, seed)`: skew to tetrahedral space with `1/3`, find the base corner
by unskewing with `1/6`, order the remaining corners with `step(f.yzx, f.xyz)` and
`1 - g.zxy` so the traversal is permutation-free, weight each corner with
`saturate(2 * dot(f, f))` under the quartic `(1 - 2d)^3`-shaped polynomial scaled by
`1024/375`, and use the same masked-bit gradients. Corner seeds are stable integers:
the corners sit on a `1/6` lattice (the skew axis is `x=y=z`), so `floor(6·corner +
0.5)` is the corner's exact lattice index and a truncation of that never steps the
field between cells. Range `[-1, 1]`. This is the
McEwan et al. JGT 2011 construction; the `1024/375` scale is the normaliser that
construction publishes. (Unlike gradient noise, simplex is zero at *simplex* corner
vertices, not at integer lattice points — the CPU mirror pins the range and
continuity, not a lattice-zero property.) One honest limit carries over from the
construction: an exact lattice *vertex* is shared by six tetrahedra whose corner
sets disagree, so the tie-break value at the vertex itself is a measure-zero spike;
samplers never rely on exact vertex hits, and the mirror's continuity scan starts
off the lattice.

### Composers

* `noise_fbm(p, octaves, gain, lacunarity)` — sum of gradient octaves, amplitude
  `gain^i`, frequency `lacunarity^i`, normalised by the total amplitude so the range
  stays `[-1, 1]` for any octave count.
* `noise_ridged(p, octaves, gain, lacunarity)` — `(1 - |octave|)^2` accumulation
  normalised to `[0, 1]`; sharp ridge lines for rock/snow crests.
* `noise_billow(p, octaves, gain, lacunarity)` — `|octave|` accumulation, rounded
  lumps for moss/scaling.
* `noise_warp(p, amount, octaves)` — evaluate three offset fbm fields and offset `p`
  by `amount * result` before the caller's own noise; turns straight features into
  flow lines.
* `noise_wind_gust(world_xz, time, wind_dir, speed, scale, seed)` — a 2D fbm field
  scrolled along the wind direction and folded once, returning `[0, 1]`. Consumer:
  `foliage.vert` multiplies the two-frequency trunk/flutter sway by
  `(0.55 + 0.45 * gust)`, so the wind front swells and lulls plant amplitude as it
  passes over the instance's world position instead of every plant swaying in
  lockstep.

## Consumer contract

* No texture or sampler arguments: everything is ALU, so it is legal in any stage
  including the cull dispatch.
* No global state: a seed argument (any `uint`) isolates fields so two materials can
  share coordinates without visible correlation.
* The library never includes another project header; a shader that wants noise adds
  exactly one `#include "include/noise.glsl"`.

## Validation

`tests/unit/renderer/test_noise_library.cpp` mirrors the library statement for
statement in double precision and pins:

* hash determinism and the `[0, 65535]`/`[0, 1)` output ranges,
* quintic ramp endpoints and zero end derivatives,
* gradient noise is exactly zero at lattice points and bounded in `[-1.1, 1.1]`,
* value noise continuity (lattice-point values reproduce the corner hash),
* fbm normalisation bounds, ridged/billow sign and range,
* warp continuity (small input move -> small output move) and
  wind-gust `[0, 1]` range,
* tiling wrap: `noise_gradient2` over `repeat_size` produces identical values one
  period apart.

Run: `.\build\windows-x64\bin\whale_tests.exe --filter noise_library`. A second gate runs
the same library on a Vulkan device — `tests/unit/renderer/test_noise_water_gpu.cpp`
compiles `tests/shaders/noise_water_probe.comp` (which includes the shipping
`noise.glsl`) and compares every entry point against the shared mirror within
`2e-4`; it skips only when no device exists.

## Defaults

| Parameter | Default | Rationale |
|---|---|---|
| gain | 0.5 | halves amplitude per octave; fbm total stays bounded for any octave count |
| lacunarity | 2.0 | frequency doubles per octave, the standard octave spacing |
| octaves (fbm/warp) | 4 | three visible detail bands before ALU cost outweighs texture detail |
| octaves (ridged/billow) | 3 | the sharpening fold adds apparent detail faster than fbm |
| wind scale | 0.35 | gust features ~3 m across at the foliage cell spacing |

## Consumers

* `foliage.vert` — `noise_wind_gust` modulates the trunk/flutter sway amplitude.
* `water.glsl` — `noise_fbm2` breaks the crest foam mask into filaments.

## Deferred work

* A tiling value-noise variant if a seamless dither mask is ever needed.

## Resources read

Behaviour and technique only; no source, identifiers, comment text or shader text were
copied. `docs/design/clean-room-policy.md` and `docs/design/naming.md` were followed.
Every excerpt below is verbatim from the file at the cited lines (re-read before
committing; quotes are review evidence and live only in docs).

| Path | Lines | Excerpt | What informed this change |
|---|---|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/RandomPCG.ush` | 33-41 | `uint3 Rand3DPCG16(int3 p)` `{` `// taking a signed int then reinterpreting as unsigned gives good behavior for negatives` `uint3 v = uint3(p);` `// Linear congruential step. These LCG constants are from Numerical Recipies` `v = v * 1664525u + 1013904223u;` | the hash shape: reinterpret signed lattice coordinates as unsigned, one LCG step with the Numerical-Recipes constants, then a permutation shuffle; the 16-bit output slice keeps the ALU cost at ~12 ops |
| `resources/UnrealEngine/Engine/Shaders/Private/RandomPCG.ush` | 56-64 | `v.x += v.y*v.z;` `v.y += v.z*v.x;` `v.z += v.x*v.y;` `v.x += v.y*v.z;` `v.y += v.z*v.x;` `v.z += v.x*v.y;` `// only top 16 bits are well shuffled` `return v >> 16u;` | two Feistel MAD rounds replace xorshift (cheap xorshift versions have visible artifacts per the reference comment) and only the top 16 bits are consumed; our hash mirrors the round count and the shift |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 130-141 | `float4 PerlinRamp(float4 t)` `{` `return t * t * t * (t * (t * 6 - 15) + 10); ` `}` `float4 PerlinRampDerivative(float4 t)` `{` `return t * t * (t * (t * 30 - 60) + 30);` `}` | the quintic ramp and its analytic derivative; the derivative is exported alongside the ramp so a future analytic-gradient consumer stays consistent |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 143-153 | `#define MGradientMask int3(0x8000, 0x4000, 0x2000)` `#define MGradientScale float3(1. / 0x4000, 1. / 0x2000, 1. / 0x1000)` `float4 MGradient(int seed, float3 offset)` `{` `uint rand = Rand3DPCG16(int3(seed,0,0)).x;` `float3 direction = float3(rand.xxx & MGradientMask) * MGradientScale - 1;` `return float4(direction, dot(direction, offset));` `}` | gradient-noise corner contribution as `dot(masked-bit direction, offset)` with the mask/scale pair mapping hash bits to `[-1, 1]` per axis; this is the one gradient primitive serving 1D/2D/3D |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 162-195 | `const float3 primes = float3(19, 47, 101);` `if (bTiling)` `{ // can't algebraically combine with primes` `seed000 = dot(primes, NoiseTileWrap(iv, true, RepeatSize));` `...` `else` `{ // get to combine offsets with multiplication by primes in this case` `seed000 = dot(iv, primes);` `seed100 = seed000 + primes.x;` | corner seeding: tiling wraps the lattice before the prime dot, the non-tiling path adds prime multiples algebraically; the same primes and the two-path split are kept |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 228-253 | `float4x3 SimplexCorners(float3 v)` `{` `// find base corner by skewing to tetrahedral space and back` `float3 tet = floor(v + v.x/3 + v.y/3 + v.z/3);` `float3 base = tet - tet.x/6 - tet.y/6 - tet.z/6;` `...` `float4 d = float4(dot(f[0], f[0]), dot(f[1], f[1]), dot(f[2], f[2]), dot(f[3], f[3]));` `float4 s = saturate(2 * d);` `return (1 * scale + s*(-3 * scale + s*(3 * scale - s*scale)));` `}` | simplex construction: `1/3` skew, `1/6` unskew, `step(f.yzx, f.xyz)` corner ordering, per-corner weight from `saturate(2*dot(f,f))` under the quartic with the `1024/375` normaliser (the McEwan construction) |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 75-85 | `// References for noise:` `//   http://mrl.nyu.edu/~perlin/noise/` `//   http://http.developer.nvidia.com/GPUGems/gpugems_ch05.html` `//   http://www.csee.umbc.edu/~olano/papers/mNoise.pdf` `//   http://mrl.nyu.edu/~perlin/doc/oscar.html` `//   http://prettyprocs.wordpress.com/2012/10/20/fast-perlin-noise` | the public sources backing the algorithms (improved Perlin, mNoise, McEwan/simplex via JGT 2011, fast gradient noise); these are the citations the implementation is written from |
| `resources/UnrealEngine/Engine/Shaders/Private/Random.ush` | 13-16 | `// @param xy should be a integer position (e.g. pixel position on the screen), repeats each 128x128 pixels` `// similar to a texture lookup but is only ALU` `// ~13 ALU operations (3 frac, 6 *, 4 mad)` | the ALU-budget framing: noise meant for per-pixel surface variation must stay in the ~10-15 ALU range per lattice evaluation; the library's per-call costs are documented against that bar |

Public sources backing the implementation: O'Neill, *A Family of Simple Fast
Space-Efficient Statistically Good Algorithms for Random Number Generation* (JCGT
0009/03/02, the permuted-congruential family); Perlin, *Improving Noise* (SIGGRAPH 2002) and
`http://mrl.nyu.edu/~perlin/noise/`; Olano, *Modified Noise for Evaluation on Graphics
Hardware* (mNoise); McEwan et al., *Efficient computation of noise in GLSL* (JGT 2011);
Gustavson, *Simplex noise demystified*; GPU Gems 1 chapter 5. The fbm/ridged/billow/
warp composers and `noise_wind_gust` are original additions over the standard
octave-sum recipe.

The reference tree was read for contracts and behavior only. No code, comments,
layouts, or identifiers were copied into the engine; the excerpts above are citations,
not implementation.
