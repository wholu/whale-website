---
title: "RHI ray-tracing pipeline notes (Room A: reference reading only)"
---
# RHI ray-tracing pipeline notes (Room A: reference reading only)

Status: interface spec. Owner: engine/rhi. Scope: the GPU trace surface (RT pipeline,
SBT, trace command) behind the seam in `docs/design/rhi-multibackend-notes.md`.
**Two-room split:** Room A. Produced by reading the licensed checkout under
`resources/UnrealEngine` (read-only, never committed) and recording seam contracts
only; Room B (`engine/rhi`) is written from this spec and permissive public
references, never from the reference source. No reference mark appears in any
identifier, flag or file name proposed here. Excerpts are verbatim from checkout
`cf138d3c7195` (reference branch, 2026-11-07); ranges re-read 2026-11-09.

## 1. Scope

whale already owns acceleration structures (BLAS/TLAS creation and build) and the
renderer owns a CPU BVH. This lane adds the three objects that make the GPU *trace*
surface expressible; shader compilation is not among them.

| Owned by this lane | Explicitly not owned |
|---|---|
| `RayTracingPipeline` + descriptor (group tables by kind), `ShaderBindingTable` + descriptor (regions, strides, record layout), `CommandList::trace_rays`, the per-device capability record | shader compilation, entry-point naming, anything written into the SBT, path tracing, denoising, any ray-count or quality heuristic |

## 2. Contract (numbered invariants)

1. **Interface purity.** Pipeline, SBT and trace entry points use only whale
   types; assert the interface target links with zero backend objects.
2. **Zero shader groups is refused loudly.** All four tables empty returns
   nullptr and logs; the headless Null and Software backends refuse the same way.
3. **Ray-gen is the only required kind.** Assert: one ray-gen alone succeeds; zero
   ray-gen plus all others refuses; empty miss, hit-group and callable is legal.
4. **No group entry may be null.** A null entry is a descriptor error, not a
   skipped slot, so SBT slot counts cannot drift from the pipeline's group counts.
5. **Budgets are checked at creation, not dispatch.** Each group's payload bytes
   ≤ `max_payload_bytes`, its mask ⊆ the ray-gen masks, and `max_attribute_bytes`
   is required.
6. **Four group kinds, closed enum** `RayGen`/`Miss`/`HitGroup`/`Callable`; a hit
   group is one closest-hit plus optional any-hit and intersection. No
   shader-frequency enum reaches the interface.
7. **The pipeline publishes handle size and alignment.** An SBT built against a
   different handle size is refused; assert by forcing a wrong size.
8. **Stride 0 means one record, not indexable.** Record size = `round_up(
   handle_size, group_alignment) + local_binding_bytes`, published, not
   recomputed; writing slot > 0 into a zero-stride region is a loud failure.
9. **`trace_rays` requires positive dimensions.** Width, height and depth are
   each ≥ 1; any zero is refused before recording, testable headlessly.
10. **`trace_rays` requires a complete pipeline and its own SBT.** Partial
    pipelines and foreign SBTs are refused; the indirect form is a separate entry
    point.
11. **A backend without ray tracing refuses loudly, never silently no-ops.** Every
    RT entry point checks `capabilities().ray_tracing` once at entry.
12. **The trace command declares its queue requirement once.** `trace_rays` is
    compute-class — graphics list or async ring — reading one immutable
    capability record.

## 3. Budgets: required vs defaulted

- **Required, no default:** ≥ 1 ray-gen group; `max_payload_bytes`;
  `max_attribute_bytes`; handle size and group alignment from the device.
- **Defaulted:** miss, hit-group and callable tables empty (zero slots for that
  region); record stride 0; `local_binding_bytes` 0; SBT lifetime per-frame.
- **Caps so a descriptor cannot allocate unbounded:** 8 ray-gen groups, 256 miss,
  65536 hit, 4096 callable, 32 KiB local data, device-capped payload bytes.
- **Ray-gen dispatch:** several ray-gen groups may be declared, but one trace
  names exactly one, by index, so only that group's handle is used.

## 4. Documented contract vs inferred from names

Documented: four group kinds with ray-gen required and the rest defaulted;
per-shader payload and attribute validation against the pipeline maximums; four
SBT regions with the zero-stride "one record, not indexable" rule; one handle
size per pipeline fetched region by region in creation order; partial pipelines
refused at bind; capability as a per-family record filled once at init.

Inferred from names and structure only: that whale caps ray-gen groups and names
one per trace (the reference command takes a single ray-gen shader, so extra
entries would be dead weight); that whale refuses partial pipelines outright (the
reference allows them for background compilation, outside this lane); that record
layout is handle bytes then local bytes (the reference leaves it to the backend);
and that `trace_rays` is legal on an async-compute ring (the reference gates it on
a separate bit).

## 5. Resources read

| File (range in path) | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:1150-1161` | 1150-1161 | `class FRHIRayTracingPipelineState : public FRHIResource` `#if ENABLE_RHI_VALIDATION` `, public RHIValidation::FRayTracingPipelineState` `#endif` `{` `FRHIRayTracingPipelineState(const FRayTracingPipelineStateInitializer& InInitializer) : FRHIResource(RRT_RayTracingPipelineState)` | The pipeline is a thin interface resource built from one initializer; no backend type is a member. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:5423-5447` | 5423-5447 | `class FRayTracingPipelineStateInitializer : public FRayTracingPipelineStateSignature` `{` `public:` `// Ray tracing pipeline may be created by deriving from the existing base.` `const FRHIShaderBindingLayout* ShaderBindingLayout = nullptr;` | One descriptor carries every group table plus the binding layout; a partial-pipeline escape hatch is a separate flag, and payload/attribute ceilings are constants in the same signature. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:5454-5459` | 5454-5459 | `// Shaders used as entry point to ray tracing work. At least one RayGen shader must be provided.` `void SetRayGenShaderTable(const TArrayView<FRHIRayTracingShader*>& InRayGenShaders, uint64 Hash = 0)` `{` `RayGenTable = InRayGenShaders;` `RayGenHash = Hash ? Hash : ComputeShaderTableHash(InRayGenShaders);` `}` | Ray-gen is the one required group kind, stated as an explicit contract on the setter. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:3944-3976` | 3944-3976 | `struct FRayTracingShaderBindingTableInitializer` `{` `ERayTracingShaderBindingTableLifetime Lifetime = ERayTracingShaderBindingTableLifetime::Transient;` `uint32 LocalBindingDataSize = 0;` `uint32 NumMissShaderSlots = 1;` `uint32 NumCallableShaderSlots = 0;` | The SBT is sized by explicit slot counts per region, with a lifetime flag and a local binding data size; nothing is derived from geometry. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:4222-4247` | 4222-4247 | `class FRHIShaderBindingTable` `: public FRHIResource` `#if ENABLE_RHI_VALIDATION` `, public RHIValidation::FShaderBindingTable` `#endif` `const FRayTracingShaderBindingTableInitializer& GetInitializer() const` | The SBT is a plain interface resource that remembers its initializer, so any consumer can re-derive its layout without backend help. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIGlobals.h:429-447` | 429-447 | `struct FRayTracing` `{` `bool Supported = false;` `bool SupportsShaders = false;` `bool SupportsPSOAdditions = false;` `bool SupportsDispatchIndirect = false;` | Capability is one per-family record of booleans, each naming a distinct question (pipeline vs ray query vs indirect). |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIGlobals.h:512-516` | 512-516 | `/** Required alignment for ray tracing shader binding table buffer. */` `uint32 ShaderTableAlignment = 0;` `/** Size of an individual element in the ray tracing instance buffer. This defines the required stride and alignment of structured buffers of instances. */` `uint32 InstanceDescriptorSize = 0;` | Alignments and handle strides are reported by the device, never assumed by the interface layer. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIContext.h:270-282` | 270-282 | `virtual void RHIRayTraceDispatch(FRHIRayTracingPipelineState* RayTracingPipelineState, FRHIRayTracingShader* RayGenShader,` `FRHIShaderBindingTable* SBT, const FRayTracingShaderBindings& GlobalResourceBindings,` `uint32 Width, uint32 Height)` `{` `checkNoEntry();` `}` | The trace command takes one pipeline, one ray-gen group, one SBT and two dimensions; its default body refuses loudly. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/DynamicRHI.h:981-990` | 981-990 | `virtual FRayTracingPipelineStateRHIRef RHICreateRayTracingPipelineState(const FRayTracingPipelineStateInitializer& Initializer)` `{` `checkNoEntry();` `return nullptr;` `}` `virtual FShaderBindingTableRHIRef RHICreateShaderBindingTable(FRHICommandListBase& RHICmdList, const FRayTracingShaderBindingTableInitializer& Initializer)` | Pipeline and SBT creation are two entry points with loud-failure defaults, so an RT-incapable backend cannot silently succeed. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Private/PipelineStateCache.cpp:4649-4664` | 4649-4664 | `static bool ValidateRayTracingPipelinePayloadMask(const FRayTracingPipelineStateInitializer& InInitializer)` `{` `if (InInitializer.GetRayGenTable().IsEmpty())` `// if we don't have any raygen shaders, the RTPSO is not complete and we can't really do any validation` `return true;` `checkf(Shader->RayTracingPayloadSize <= InInitializer.MaxPayloadSizeInBytes,` | Payload size is validated against the pipeline ceiling at create time, and an empty ray-gen table is a distinct incomplete state. |
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRayTracing.cpp:1594-1604` | 1594-1604 | `VkRayTracingShaderGroupCreateInfoKHR ShaderGroup;` `ZeroVulkanStruct(ShaderGroup, VK_STRUCTURE_TYPE_RAY_TRACING_SHADER_GROUP_CREATE_INFO_KHR);` `if (Shader->GetFrequency() != SF_RayHitGroup)` `{` `ShaderGroup.type = VK_RAY_TRACING_SHADER_GROUP_TYPE_GENERAL_KHR;` `ShaderGroup.generalShader = ShaderCount++;` | Shader groups collapse to exactly two shapes — a general group (ray gen, miss, callable) and a hit group — which justifies a closed 4-kind enum at the interface. |
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRayTracing.cpp:1871-1898` | 1871-1898 | `const VkPhysicalDeviceRayTracingPipelinePropertiesKHR& RayTracingPipelineProps = InDevice.GetOptionalExtensionProperties().RayTracingPipelineProps;` `const uint32 HandleSize = RayTracingPipelineProps.shaderGroupHandleSize;` `uint32 HandleOffset = 0;` `auto FetchShaderHandles = [&HandleOffset, HandleSize, &InDevice](VkPipeline RTPipeline, uint32 HandleCount)` `{` `const uint32 ShaderHandleStorageSize = HandleCount * HandleSize;` | One handle size for the whole pipeline, read once from device properties, with handles fetched per region in a fixed order — the SBT stride rule follows from this. |
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRayTracing.cpp:1941-1956` | 1941-1956 | `checkf(!Pipeline->IsPartialPipeline(), TEXT("Attempting to bind partial pipeline, these can't be used for rendering."));` `checkSlow(InRayGenShader->GetFrequency() == SF_RayGen);` `const VkStridedDeviceAddressRegionKHR RayGenRegion = ShaderTable->CommitRayGenShader(*this, Pipeline->GetShaderIndex(RayGenShader), Pipeline->GetShaderHandles(SF_RayGen));` `SetRayGenResources(Device, *this, InGlobalResourceBindings);` `VulkanRHI::vkCmdTraceRaysKHR(` | A partial pipeline is refused at bind time, one ray-gen group is selected per trace, and the four regions go to one native trace call. |
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRayTracing.cpp:1040-1046` | 1040-1046 | `void FVulkanRayTracingShaderTable::SetSlot(EShaderFrequency Frequency, uint32 DstSlot, uint32 SrcHandleIndex, TConstArrayView<uint8> SrcHandleData)` `{` `FVulkanShaderTableAllocation& Alloc = GetAlloc(Frequency);` `checkf((DstSlot == 0) \|\| (Alloc.Region.stride != 0), TEXT("Attempting to index a record in a region without stride"));` `FMemory::Memcpy(&Alloc.HostBuffer[DstSlot * Alloc.Region.stride], &SrcHandleData[SrcHandleIndex * HandleSize], HandleSize);` | The zero-stride rule is a hard check: slot 0 is always writable, any other slot requires a stride. |
| `resources/UnrealEngine/Engine/Source/Runtime/D3D12RHI/Private/D3D12RayTracing.cpp:2062-2088` | 2062-2088 | `Desc.RayGenerationShaderRecord.StartAddress = RayGenStartShaderIdentifierAddress;` `Desc.RayGenerationShaderRecord.SizeInBytes = RayGenRecordStride;` `Desc.MissShaderTable.StartAddress = ShaderTableAddress + MissShaderTableOffset;` `Desc.MissShaderTable.StrideInBytes = LocalRecordStride;` `Desc.MissShaderTable.SizeInBytes = LocalRecordStride * NumMissRecords;` `Desc.HitGroupTable.StrideInBytes = 0; // Zero stride effectively disables SBT indexing` | A second backend reaches the same four regions through an address-plus-stride-plus-size triple, and zero stride is the documented way to disable indexing. |
