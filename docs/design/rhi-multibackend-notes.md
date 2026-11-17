---
title: "RHI multibackend notes (Room A: reference reading only)"
---
# RHI multibackend notes (Room A: reference reading only)

Status: interface spec. Owner: engine/rhi. Scope: the seam that lets a **second**
RHI backend exist without the renderer knowing which device-API answered.
**Two-room split:** Room A, produced by reading the licensed checkout under
`resources/UnrealEngine` (read-only, never committed) and recording seam contracts
only; Room B (`engine/rhi`) is written from this spec and permissive public
references, never from the reference source. No reference mark in any identifier.
All excerpts below are verbatim from the reference tree (reference branch,
2026-11-07); every range was re-read 2026-11-08.

## 1. Problem and boundary

whale has one `whale_rhi` library that both *declares* the interface and
*implements* the Vulkan path (`engine/rhi/src/Vulkan*.cpp`), plus a mobile and a
VR stereo stub behind it. Nothing yet stops it from growing a backend token.

| Owned by this lane | Explicitly not owned |
|---|---|
| the interface seam (the abstract command surface every renderer call lands on), the capability query (one exhaustive answer to what the device can do), the platform seam (the OS services the RHI may ask for, and no others) | any concrete backend; any renderer, material, culling or scheduling logic; any API-specific type, enum or header in a public signature |

## 2. Contract (numbered invariants, all assertable headlessly)

1. **Interface purity** — public headers name only whale-owned types. Assert: an
   interface target links with zero backend objects; a gate fails on a backend token.
2. **One dispatch point** — one interface-typed live object, one accessor, one
   identity enum; the renderer never downcasts it (see §5).
3. **Registration is a factory pair**, `register_backend(key, support, create)`;
   adding backend B edits one file: B's own.
4. **Support is asked once, at startup**, via `is_supported(feature_level)`; a
   yes must honour every entry point or fail loudly.
5. **Loud failure, never a silent stub** — an entry point is pure, or it hits the
   loud-failure path and returns an invalid handle.
6. **One exhaustive capability struct, filled once at init** — plain limits plus
   tri-state support; the renderer asks it, never the backend or an API version
   string (`resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHI.h:33-48`).
7. **Feature level and identity are independent queries** — the renderer branches on
   the capability struct, never on which backend answered.
8. **One virtual call per GPU command** — a recorded command owns copies of its
   arguments and nothing on the caller's stack; no frame- or pass-level entry.
9. **Threading is part of the signature** — each entry point declares its queue
   requirement, and that is the only sync hint the renderer needs.
10. **Lifetime belongs to the interface** — ref-counted opaque handles plus a deletion
    queue; no backend-specific destroy is ever named
    (`resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:680-692`).
11. **Decorator-able** — no entry point is final and a wrapper can unwrap, so a
    validation backend targets the interface alone.
12. **The platform seam is closed and named** — four services only (opaque surface
    handle, display enumeration, clock, swappable file service) and no backend type.

## 3. Budgets and guards

- **Stability by additive growth.** The frozen core is the entry points with no default
  body: `Init`/`Shutdown`/`GetName`, plus state, buffer, texture, view, lock, copy, present.
  A new capability is a new entry point defaulting to the loud-failure path; no signature moves.
- **No renderer logic above the command.** Draws and dispatches take buffers and counters,
  never a scene or a graph; backend-neutral helpers derive state from interface flags only
  (`resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIUtilities.h:115-119`).
- **Build structure enforces independence, not discipline:** the interface names its
  backends as strings and links none, so an unregistered backend just fails.

## 4. Minimum viable lane for whale today

Smallest change that lets a second backend *start*: split `engine/rhi` into an
interface-only library (headers + capability struct + backend registry) and move the
Vulkan sources into a backend library registered through the factory pair, with one
accessor as the dispatch point — invariants 1, 2, 3, 5 and 6, nothing else. Follow-ups:
7, 4, 10, 8, 9, 11, 12 (closing the platform seam also makes the mobile and VR stubs real).

## 5. Documented contract vs inferred from names

Documented and adopted: the factory/registration pair, the flat capability struct, the
loud-failure default, the feature level as a capability contract, and the printable
per-entry-point queue annotation. Inferred from names only: that the renderer must
*never* downcast the dispatch object (the reference exposes and uses such a helper — a
leak this lane closes), and that four platform services is the right budget, not the
reference's much larger family
(`resources/UnrealEngine/Engine/Source/Runtime/Core/Public/GenericPlatform/GenericPlatform.h:1-60`).

## 6. Resources read
| File (range in path) | Lines | Verbatim excerpt | What it proves |
|---|---|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/DynamicRHI.h:198-219` | 198-219 | `/** The interface which is implemented by the dynamically bound RHI. */` `class FDynamicRHI` `virtual ERHIInterfaceType GetInterfaceType() const { return ERHIInterfaceType::Hidden; }` `virtual FDynamicRHI* GetNonValidationRHI() { return this; }` | One implementable interface, one identity query, one unwrap hook — the whole shape a backend must satisfy. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/DynamicRHI.h:1472-1490` | 1472-1490 | `/** Defines the interface of a module implementing a dynamic RHI. */` `class IDynamicRHIModule : public IModuleInterface` `virtual bool IsSupported() = 0;` `virtual FDynamicRHI* CreateRHI(ERHIFeatureLevel::Type RequestedFeatureLevel = ERHIFeatureLevel::Num) = 0;` `FDynamicRHI* PlatformCreateDynamicRHI();` | A backend's whole contract is two methods: say whether you can run, then hand back the interface. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Private/DynamicRHI.cpp:61-73` | 61-73 | `void InitNullRHI()` `IDynamicRHIModule* DynamicRHIModule = &FModuleManager::LoadModuleChecked<IDynamicRHIModule>(TEXT("NullDrv"));` `if ((DynamicRHIModule == 0) \|\| !DynamicRHIModule->IsSupported())` `GDynamicRHI = DynamicRHIModule->CreateRHI();` `GDynamicRHI->Init();` | An inert backend is a first-class backend on the same interface; "no device" is not a special path in the renderer. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Private/Windows/WindowsDynamicRHI.cpp:1389-1408` | 1389-1408 | `IDynamicRHIModule* DynamicRHIModule = FModuleManager::LoadModulePtr<IDynamicRHIModule>(ModuleName);` `if (DynamicRHIModule \&\& DynamicRHIModule->IsSupported(DesiredFeatureLevel))` `LoadedRHIModuleName = ModuleName;` `return DynamicRHIModule;` | Selection is load-by-name then ask support; a rejected backend is never instantiated. |
| `resources/UnrealEngine/Engine/Source/Runtime/VulkanRHI/Private/VulkanRHI.cpp:437-455` | 437-455 | `FDynamicRHI* FVulkanDynamicRHIModule::CreateRHI(ERHIFeatureLevel::Type InRequestedFeatureLevel)` `GVulkanRHI = new FVulkanDynamicRHI();` `FDynamicRHI* FinalRHI = GVulkanRHI;` `FinalRHI = new FValidationRHI(FinalRHI);` `return FinalRHI;` | A backend builds its own object, may wrap it in a decorator, returns it typed as the interface only, and registers with one module line. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIGlobals.h:87-114` | 87-114 | `struct FRHIGlobals` `bool IsRHIInitialized = false;` `bool SupportsDrawIndirect = true;` `bool SupportsMultiDrawIndirect = false;` `bool SupportsMultithreading = false;` | The capability answer is one flat struct of plain values (families such as ray tracing nest inside it), filled at init and read by everyone else. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIDefinitions.h:143-155` | 143-155 | `enum class ERHIInterfaceType` `NotSet,` `Hidden,` `Null,` `D3D11,` `Vulkan,` `Metal,` `OpenGL,` | Backend identity is a closed enum in the interface, so nothing may branch on a backend type. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/DynamicRHI.h:239-251` | 239-251 | `// FlushType: Thread safe` `virtual FSamplerStateRHIRef RHICreateSamplerState(const FSamplerStateInitializerRHI& Initializer) = 0;` `// FlushType: Wait RHI Thread` `virtual FVertexDeclarationRHIRef RHICreateVertexDeclaration(const FVertexDeclarationElementList& Elements) = 0;` | The queue requirement is declared per entry point, in the interface itself. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/DynamicRHI.h:981-985` | 981-985 | `virtual FRayTracingPipelineStateRHIRef RHICreateRayTracingPipelineState(const FRayTracingPipelineStateInitializer& Initializer)` `{` `checkNoEntry();` `return nullptr;` `}` | An optional entry point is a loud failure and an invalid return — never a silent no-op. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIContext.h:744-761` | 744-761 | `class IRHICommandContext : public IRHIComputeContext` `virtual void RHIDispatchComputeShader(uint32 ThreadGroupCountX, uint32 ThreadGroupCountY, uint32 ThreadGroupCountZ) override = 0;` `virtual void RHIDrawIndexedPrimitiveIndirect(FRHIBuffer* IndexBuffer, FRHIBuffer* ArgumentBuffer, uint32 ArgumentOffset) = 0;` | Command granularity is one virtual call per GPU command; a draw takes buffers and counters, never a scene or a graph. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHICommandList.h:552-559` | 552-559 | `inline void* AllocCommand(int32 AllocSize, int32 Alignment)` `{` `checkfSlow(!Bypass(), TEXT("Invalid attempt to record commands in bypass mode."));` `FRHICommandBase* Result = (FRHICommandBase*) MemManager.Alloc(AllocSize, Alignment);` | Commands are value records in the list's own storage, so a command may not outlive caller memory. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIValidation.h:46-49` | 46-49 | `class FValidationRHI : public FDynamicRHI` `public:` `RHI_API FValidationRHI(FDynamicRHI* InRHI);` | A whole extra backend is written as a decorator over the interface alone. |
| `resources/UnrealEngine/Engine/Source/Runtime/Core/Public/GenericPlatform/GenericPlatformFile.h:230-236` | 230-236 | `virtual IPlatformFile* GetLowerLevel() = 0;` `virtual void SetLowerLevel(IPlatformFile* NewLowerLevel) = 0;` `virtual const TCHAR* GetName() const = 0;` | The platform seam is a chain whose layers swap at runtime, and the owning manager swaps them by name (`resources/UnrealEngine/Engine/Source/Runtime/Core/Public/HAL/PlatformFileManager.h:33-47`). |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIFeatureLevel.h:12-16` | 12-16 | `* The RHI's feature level indicates what level of support can be relied upon.` `* Note: these are named after graphics API's like ES3 but a feature level can be used with a different API (eg ERHIFeatureLevel::ES3.1 on D3D11)` `* As long as the graphics API supports all the features of the feature level (eg no ERHIFeatureLevel::SM5 on OpenGL ES3.1)` | The seam is a capability contract, not a mirror of any one API. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/RHI.Build.cs:39-59` | 39-59 | `DynamicallyLoadedModuleNames.Add("NullDrv");` `DynamicallyLoadedModuleNames.Add("D3D11RHI");` `DynamicallyLoadedModuleNames.Add("D3D12RHI");` `DynamicallyLoadedModuleNames.Add("VulkanRHI");` `DynamicallyLoadedModuleNames.Add("OpenGLDrv");` | The interface module names its backends as strings and links none of them, so adding one changes no interface file. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIResources.h:680-692` | 680-692 | `class FRHIVertexDeclaration : public FRHIResource` `class FRHIBoundShaderState : public FRHIResource` | The abstraction-level resource shape is a thin ref-counted handle base plus empty per-kind markers; no backend type appears in any of them. |
| `resources/UnrealEngine/Engine/Source/Runtime/RHI/Public/RHIPipeline.h:12-20` | 12-20 | `enum class ERHIPipeline : uint8` `Graphics = 1 << 0,` `AsyncCompute = 1 << 1,` `None = 0,` `All = Graphics \| AsyncCompute,` | The abstraction-level pipeline identity is a capability-derived bitmask (which rings exist), not a device-API pipeline object. |
