---
title: "ADR 0002 — Animation palette and authoring boundary"
---
# ADR 0002 — Animation palette and authoring boundary

Status: accepted (M10)

## Context

The RHI guarantees four bound descriptor sets, no dynamic UBO offsets, and no
push constants. Set 0 is per-frame camera/lighting, set 1 is material, set 2 is
IBL, and set 3 is shadow receivers. A skinned draw needs up to 128 model-space
matrices per skeleton per frame, and the shader must also receive the material
uniforms and textures. The renderer also needs a shadow variant so the depth
pass does not stay in bind pose.

## Decision

- Put a **128 × `mat4` (8 KiB) palette UBO at set 1 binding 5**. Vulkan's
  guaranteed uniform range is 16 KiB, so one palette plus the 272-byte material
  block fits comfortably. A palette texture would require `Rgba32Float`, which
  the RHI format list does not expose.
- Every material owns a palette buffer. Static materials write an identity
  palette once, so one set layout serves both static and skinned draws.
- Use **4 influences and 128 bones** as hard limits. Importer weights are
  sorted, culled, and renormalized; shader joint indices are clamped.
- Expose skinning as **vertex permutation bit 3**. The fragment key masks the
  bit and stays at 8 permutations; the vertex module has a second SPIR-V file.
  The shadow cache adds a third boolean, `skinned`.
- Author state machines and 1D blend spaces in code/JSON. Do **not** ship an
  animation graph editor or expression parser in M10. The state table is
  immutable per runtime; transitions are deterministic and at most one fires per
  fixed step.

## Consequences

- Set 1 grows from 208 bytes + textures to 208 + 8192 bytes; memory is cheap at
  this scale, but 64+ materials each carry an 8 KiB UBO.
- Larger skeletons require partitioning or a palette texture in a later
  milestone. A separate `SkinnedMesh` vertex layout can recover the 32-byte tax
  on static geometry.
- The 80-byte vertex and the second vertex module are deliberate M10 costs; the
  PSO cache key includes the vertex variant.
- No dynamic offsets means one palette per material. Sharing one palette across
  many materials needs either a per-skeleton descriptor set or dynamic offsets,
  both deferred.
