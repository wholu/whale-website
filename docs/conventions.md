---
title: "Conventions"
---
# Conventions

These rules are binding for every module. If a reference engine disagrees, this document wins.

## Coordinate system

- **Right-handed.**
- **Y up.**
- **-Z forward** (the camera looks down negative Z in view space).
- **X right.**
- Units: **meters**, **seconds**, **radians**.

## Matrices

- **Column-major storage.** `Mat4::m[col * 4 + row]`.
- `Mat4 * Vec4` applies the matrix to a column vector: `v' = M * v`.
- Composition is left-to-right for transforms: `world = parent * local`.
- A local transform is composed as `T * R * S` (scale first, then rotate, then translate).
- `look_at` returns a view matrix that maps world space into the right-handed view space above.
- Projection maps the view frustum to **depth [0, 1]** (`near -> 0`, `far -> 1`).
- The engine emits **Y-up NDC**. The Vulkan backend flips clip-space Y at the projection stage (or uses a negative viewport height); other backends must not receive a second flip.

## Depth and descriptors

- The depth attachment is **`D32_SFLOAT`**, cleared to `1.0`, with `LESS_OR_EQUAL` comparison and
  depth write enabled for opaque geometry. Reverse-Z is not used; if it is adopted, it must be a
  documented global change.
- **Negative viewport height** is the preferred Y flip on Vulkan. Because it reverses framebuffer
  winding, pipelines used with it request clockwise front faces; glTF triangle winding stays
  counter-clockwise.
- Descriptor set **0** is per-frame data (camera and lighting).
- Descriptor set **1** is per-material data (material UBO and combined image sampler).
- Uniform buffers are host-visible and coherent in M4. Vertex and index buffers are
  device-local and uploaded through staging.
- Textures have one mip level in M4 and are sampled linearly. Mip generation arrives with the
  PBR material work.
- Matrices are `float` (32-bit) by default. Double-precision math is not used in runtime paths.

## Handles and identifiers

- Handles are opaque, 64-bit, and passed by value.
- An invalid handle is all-zero.
- Generation counters are part of the handle, never a separate side table lookup.

## Memory

- 64-bit only: `static_assert(sizeof(void*) == 8)`.
- Little-endian only: `static_assert(std::endian::native == std::endian::little)`.
- Serialized data is explicitly little-endian, independent of host endianness.
- No unaligned pointer casts. Use `memcpy` or `std::bit_cast`.
- Do not use plain `char` for signed values; `char` is unsigned on ARM by default. Use `int8_t`/`uint8_t`.
- Structs shared with the GPU use fixed-width types, explicit padding, and `static_assert(offsetof(...))`.
- `alignas(16)` is the baseline for SIMD-friendly data.

## Threading

- Main thread: simulation, input, scene mutation.
- Render thread: consumes snapshots, records command lists.
- Shared flags use `std::atomic` with explicit `memory_order` (`acquire`/`release`). Never rely on x86 TSO; ARM is weakly ordered.
- A frame allocator is owned by exactly one thread. Do not allocate from another thread's frame allocator.
- Prefer message passing over shared mutable state.

## Code style

- C++23, no compiler-specific extensions in portable code.
- `namespace whale`.
- `PascalCase` for types, `camelCase` for functions and variables, `kPascalCase` for constants.
- No exceptions in engine hot paths; use `std::expected` for recoverable errors and assertions for programmer errors.
- Raw `new`/`delete` are forbidden in engine code; use containers, `std::unique_ptr`, or the engine allocators.
- Comments explain *why*, not *what*.
