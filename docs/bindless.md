---
title: "Bindless material textures"
---
# Bindless material textures

Status: opt-in (`--bindless`, default off). The fallback is the per-material
descriptor set that existed before This feature, and it stays pixel-identical.
On the Intel UHD validation host `VK_EXT_descriptor_indexing` is available and
the bindless path is the captured one.

![Bindless material textures](screenshots/bindless.png)

## What it changes

A material used to own five sampled-image descriptors in its set 1
(base, normal, ORM, emissive, toon ramp). Every material therefore needed its
own texture-bearing descriptor set. The bindless path moves those images into
one long-lived sampled-image array and leaves the per-material set with only
the UBO and the skin palette. The material UBO carries the array indices, so a
draw still selects its own textures without a texture descriptor write.

```
Forward:
set 0  camera
set 1  material UBO + palette        (per material, no sampled images)
set 2  IBL
set 3  shadow receiver               (CSM, or the UMBRA paged receiver)
set 4  empty | virtual texture       (one of the two, never both)
set 5  bindless sampled-image array  (one set for the whole pass)

GBuffer:
set 0  camera
set 1  material UBO + palette
set 2  empty | virtual texture
set 3  bindless sampled-image array
```

The bindless permutations keep the same sampling path as their per-material
counterparts. `BINDLESS+VIRTUAL_TEXTURE` takes base colour from the virtual
product and normal/ORM/emissive from the array; `BINDLESS+UMBRA` replaces the
CSM receiver at set 3 with the paged receiver; the combined permutation keeps
both extra sets live.

The array is declared as a runtime array in the fragment stage and indexed with
`nonuniformEXT`. A material index is uniform per draw, but the qualifier keeps
the SPIR-V contract explicit and matches the enabled
`shaderSampledImageArrayNonUniformIndexing` feature.

## RHI contract

`DeviceCapabilities` now reports:

| Field | Meaning |
|---|---|
| `descriptor_indexing` | all of the bits below that the material path needs |
| `descriptor_indexing_partially_bound` | `descriptorBindingPartiallyBound` |
| `descriptor_indexing_update_after_bind` | `descriptorBindingSampledImageUpdateAfterBind` |
| `descriptor_indexing_nonuniform` | `shaderSampledImageArrayNonUniformIndexing` |
| `max_bindless_textures` | min of the per-stage and per-set update-after-bind sampled-image limits |

The full set is required: runtime descriptor arrays, partially bound bindings,
update-after-bind sampled images, non-uniform array indexing, and at least two
usable slots. `VK_EXT_descriptor_indexing` is core in Vulkan 1.2, which the
device already requires. When any bit is missing the capability stays false and
layout creation with an array fails with a log message instead of creating a
set that cannot be used.

`DescriptorBinding` gained `count`, `partially_bound` and `update_after_bind`.
A layout containing an update-after-bind binding is allocated from a separate
pool with `VK_DESCRIPTOR_POOL_CREATE_UPDATE_AFTER_BIND_BIT`. Only sampled-image
update-after-bind is enabled, so a mixed binding type is rejected rather than
creating an invalid set. `DescriptorSet::write_combined_image_sampler_array`
writes consecutive slots and rejects a range outside the declared count and
null image/sampler entries.

## Material layout

`MaterialUniforms` appends two `uvec4` fields; every earlier offset is
unchanged:

| Offset | Field |
|---:|---|
| 0-383 | existing model/normal/prev matrices, colours, params, toon and lobe fields |
| 400 | `texture_indices` = base, normal, ORM, emissive slots |
| 416 | `bindless_params.x` = live array capacity, `.y` = toon-ramp slot |
| size | 432 bytes |

`bindless_params.x == 0` means "no bindless array"; the fallback fragment reads
its individual set-1 bindings. This keeps one UBO layout for both paths.

The shader clamps an index that is greater than or equal to the capacity to the
reserved slot 0. Slot 0 is always written with a 1x1 fallback texture, so a
stale UBO, an authoring bug, or a table overflow renders a neutral texel rather
than sampling an unwritten partially-bound descriptor.

`tex/physical offsets`: the fragment blocks in `pbr.frag` and `gbuffer.frag`
now declare the inert `eye_params` and `hair_params` fields as well. They were
already part of `MaterialUniforms`; declaring them keeps the appended bindless
fields at the same std140 offsets as the C++ struct.

## Slots and capacity

`BindlessSlotTable` is a CPU-only allocator with one reference per unique
texture pointer:

* slot 0 is reserved for the fallback and is never returned by `acquire()`;
* a texture already present gets its existing slot and one more reference;
* the last `release()` returns the slot to a LIFO free list;
* a full table returns `kInvalidBindlessSlot`, and `BindlessTextureTable::acquire`
  rolls back every reference taken by that material and uses the fallback
  indices instead.

Default capacity is 64 slots including the fallback (63 material textures).
`--bindless-capacity N` requests 2-4096; the table clamps to the device limit
and the descriptor pool is sized from the resulting count. On the validation
host the device limit is 1,048,576 slots, but the opt-in flag intentionally
keeps the default small.

## Shader permutations

| Source | Module directory | Variants compiled |
|---|---|---:|
| `pbr.frag` + `pbr.vert`, per-material | `shaders/` | 32 |
| `pbr.frag` + `BINDLESS` | `shaders/bindless/` | 32 |
| `pbr.frag` + `UMBRA` | `shaders/umbra/` | 32 |
| `pbr.frag` + `BINDLESS` + `UMBRA` | `shaders/bindless_umbra/` | 32 |
| `pbr.frag` + `VIRTUAL_TEXTURE` | `shaders/` (`pbr_vtex.*`) | 32 |
| `pbr.frag` + `VIRTUAL_TEXTURE` + `UMBRA` | `shaders/` (`pbr_vtex_umbra.*`) | 32 |
| `pbr.frag` + `BINDLESS` + `VIRTUAL_TEXTURE` | `shaders/bindless_vtex/` | 32 |
| `pbr.frag` + `BINDLESS` + `VIRTUAL_TEXTURE` + `UMBRA` | `shaders/bindless_vtex_umbra/` | 32 |
| `gbuffer.frag` | `shaders/` | fallback, `VIRTUAL_TEXTURE`, `BINDLESS`, `BINDLESS+VIRTUAL_TEXTURE` |
| `deferred_light.comp` | `shaders/` | unchanged; it consumes the GBuffer, not material textures |

That is **256 forward modules** (8 families × 32 base/lobe permutations) and
**4 GBuffer modules**. Base keys 0-15 and the lobe family 16-31, including the
TOON bit, are compiled for every family. The sample loads each bindless family
through its own `ShaderLibrary`; the default module names and the fallback
library are untouched.

## Flags

| Flag | Default | Effect |
|---|---|---|
| `--bindless` | off | selects the shared texture array when the feature and cross-feature checks pass |
| `--bindless-capacity N` | 64 | requested slots, including the reserved fallback; clamped to 2-4096 and the device limit |

The request is resolved once before descriptor layouts are created. Only these
cases keep the fallback:

* no descriptor-indexing support (the log names the missing
  `VK_EXT_descriptor_indexing` feature set);
* `--gpu-skin` (the cache read path owns forward set 4 and has no bindless
  vertex module).

`--vtex`, `--umbra`, `--toon`, and their combinations run bindless. The sample
selects the matching fragment family and descriptor-set order per draw:

| Request | Forward fragment | GBuffer fragment |
|---|---|---|
| `--bindless` | `bindless/pbr.N` | `gbuffer_bindless` |
| `--bindless --umbra` | `bindless_umbra/pbr.N` | `gbuffer_bindless` (shadows are in the deferred lighting pass) |
| `--bindless --vtex` | `bindless_vtex/pbr.N` | `gbuffer_bindless_vtex` |
| `--bindless --vtex --umbra` | `bindless_vtex_umbra/pbr.N` | `gbuffer_bindless_vtex` |
| `--vtex --umbra` (reference) | `pbr_vtex_umbra.N` | `gbuffer_vtex` |
| `--bindless --gpu-skin` | per-material fallback | per-material fallback |

A bindless VTEX draw binds the virtual-texture set at 4 and the array at 5.
A bindless UMBRA draw binds the paged receiver at 3. The array set is still
bound once per geometry pass, not once per draw.

## Capture and validation

![Bindless + virtual texturing](screenshots/bindless-vtex.png)

![Bindless + Umbra](screenshots/bindless-umbra.png)

Commands (Debug build, validation enabled, 1280x720, 60 deterministic frames):

```powershell
whale_cook --manifest <temp>/manifest.json --out <temp>/cooked --vtex --repro

whale_pbr --bindless --vtex-file <temp>/cooked/vtex/brick.kvtex \
  --vtex-budget-mb 64 --deterministic --width 1280 --height 720 --frames 60 \
  --dump-frame docs/screenshots/bindless-vtex.png

whale_pbr --bindless --umbra --deterministic --width 1280 --height 720 --frames 60 \
  --dump-frame docs/screenshots/bindless-umbra.png
```

Each capture was paired with the same command minus `--bindless` and compared
with `whale_visual_diff --json`. Both pairs report 0 bad pixels / 921600, max
channel delta 0, MAE 0.000000000, SSIM 1.000000000, ghost 0.0000%. The logs
show `material path: bindless texture array`, the expected permutation
(`virtual texturing:` / `umbra: paged shadow atlas`), `56` or `57` materials,
`7/64` texture slots and `8` descriptor array writes, with zero VUID or
validation errors.

Parity matrix (`golden::compare`, channel tolerance 0). The first three rows are
the earlier baselines; the last four run in `test_bindless_variants.cpp`
at 320x180 with 6-8 deterministic frames:

| Pair | MAE | SSIM | Max delta | Bad pixels |
|---|---:|---:|---:|---:|
| forward bindless vs fallback | 0.000000000 | 1.000000000 | 0 | 0 |
| `--deferred --bindless` vs `--deferred` | 0.000000000 | 1.000000000 | 0 | 0 |
| `--toon --bindless` vs `--toon` | 0.000000000 | 1.000000000 | 0 | 0 |
| `--bindless --umbra` vs `--umbra` | 0.000000000 | 1.000000000 | 0 | 0 |
| `--bindless --vtex` vs `--vtex` | 0.000000000 | 1.000000000 | 0 | 0 |
| `--deferred --bindless --vtex` vs `--deferred --vtex` | 0.000000000 | 1.000000000 | 0 | 0 |
| `--bindless --vtex --umbra` vs `--vtex --umbra` | 0.000000000 | 1.000000000 | 0 | 0 |

Shader validation: every module below is compiled by
`glslangValidator -V --target-env vulkan1.2`; the test reads all 260 modules and
checks the SPIR-V magic and expected counts.

* **256** forward modules: 8 families × 32 permutations (base keys 0-15, lobe
  family 16-31, including TOON);
* **4** GBuffer modules: fallback, VTEX, BINDLESS, BINDLESS+VTEX.

`whale_tests.exe --filter bindless` = **14/14** (2 RHI array tests, 5 material
bindless tests, 7 variant tests). The variant tests include the four parity
pairs above, the module matrix, the selection matrix, and the GPU-skin fallback.

## Measured numbers

Host: Intel UHD Graphics (integrated), Debug build (`windows-x64`), 1280x720,
quality medium, `whale_pbr --bench --frames 60 --warmup 20`, three runs,
medians. These are smoke numbers, not release performance claims.

### Descriptor pressure (56 materials, demo scene)

| Metric | Per-material sets | Bindless | Delta |
|---|---:|---:|---:|
| Descriptor sets with sampled images | 56 | 1 | -55 |
| Sampled-image descriptors | 280 | 64 (array) | -216 (-77%) |
| Total descriptors in material sets | 392 | 112 | -280 |
| Startup descriptor writes | 392 | 120 (8 array + 112 UBO/palette) | -272 (-69%) |
| Per-draw texture set binds | 1 (set 1) | 1 (set 5 once per pass) + set 1 | +1 per pass |

The bindless set is bound once per pass, not once per draw.

### Frame cost (Debug, p50 ms)

| Metric | Fallback | Bindless | Delta |
|---|---:|---:|---:|
| `pbr.opaque` CPU | 2.04 | 1.94 | -0.10 (-4.9%) |
| `pbr.opaque` GPU | 3.28 | 3.39 | +0.11 (+3.4%) |
| Graph CPU | 11.97 | 10.85 | -1.13 (-9.4%) |
| Graph GPU | 14.98 | 15.25 | +0.27 (+1.8%) |

Honest reading: the demo has 56 materials and only seven unique textures, so
the descriptor saving is real but the GPU sampling difference is inside
run-to-run noise (the third run was slightly faster with bindless: 3.20 vs
3.22 ms for `pbr.opaque`). The CPU side does less descriptor-set setup in
Debug. The structural win is bounded descriptor pressure and one shared set,
which is what matters as material count grows; this scene does not prove a
frame-time win. The default therefore stays off.

## Resources read

Behavior and technique only; no source, identifiers, shader text, or asset
layouts were copied. `docs/design/clean-room-policy.md` and
`docs/design/naming.md` were followed; "bindless" is generic Vulkan
terminology, not an engine mark.

| Path | Used for |
|---|---|
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/BindlessDescriptorPool.cpp` | update-after-bind pool, partially-bound binding flags, one array per resource class |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/DescriptorPool.cpp` | `m_updateAfterBind` pool lifetime and descriptor set allocation |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/DescriptorSetLayout.cpp` | binding flags create-info and layout flag |
| `resources/o3de/Gems/Atom/RHI/Vulkan/Code/Source/RHI/PhysicalDevice.cpp` | descriptor-indexing feature/property query shape |
| `resources/WickedEngine/WickedEngine/wiGraphicsDevice_Vulkan.cpp` | integer slot handles, per-type bindless arrays, partially-bound update path |
| `resources/godot/servers/rendering/rendering_device_graph.cpp` | descriptor dependency/ordering context (no bindless path found in this file) |
| `resources/godot/drivers/vulkan/rendering_device_driver_vulkan.cpp` | descriptor pool and layout creation reference (no bindless path found in this file) |
| `resources/UnrealEngine/Engine/Source/Runtime/RenderCore` | bindless resource contract only; not read for implementation |

## Limits and follow-ups

* The per-material UBO and palette still require one small set per material.
  Moving the UBO/palette to a storage-buffer slot table is the next step.
* `--gpu-skin` still conflicts because the cache read path owns forward set 4
  and there is no bindless skin vertex module. It is a clean fallback with a
  precise log. The UMBRA, VTEX, deferred VTEX and combined permutations are
  implemented.
* The alpha-masked forward overlay in the deferred path also has bindless
  UMBRA/VTEX variants, so a deferred frame with masked geometry keeps the same
  descriptor path as the GBuffer pass.
* Update-after-bind is used for static startup writes; the renderer does not
  yet rewrite a live slot while a frame is in flight. A future streaming path
  must wait for the frame that referenced the old slot.
* The descriptor pool is sized for the requested capacity. A capacity near the
  device limit can fail allocation; the sample reports that and exits rather
  than silently keeping a half-created table.
* `--lamina` (layered materials) is compatible and was not re-measured; the
  bindless GBuffer still writes the same flags byte.
