---
title: "Planar reflections"
---
# Planar reflections

An opt-in planar-reflection lane for the PBR sample. A caller supplies the reflected-scene
capture; this module owns the reflection-plane contract, the mirrored camera and oblique clip
projection, the capture-space prefilter, and the receiver fades. The receiver lookup is done by
the composite stage, which the sample wires where it already has world position, normal and
roughness.

The implementation is split across the units below; no unit holds the whole feature:

| Unit | Responsibility |
|---|---|
| `engine/renderer/include/whale/renderer/PlanarReflection.h` | Public contract: plane, camera/view, fades, prefilter and composite settings |
| `engine/renderer/src/PlanarReflection.cpp` | CPU math: mirror matrix, mirrored camera, oblique projection, UV projection, fades |
| `engine/renderer/src/PlanarReflectionPass.cpp` | RHI prefilter pass: layout, per-frame block, target, graph node |
| `shaders/glsl/planar_reflection_prefilter.frag` | Depth-masked vertical Gaussian prefilter and coverage alpha |
| `engine/renderer/src/PlanarReflectionComposite.cpp` | Fullscreen composite pipeline and graph node |
| `shaders/glsl/planar_reflection_composite.frag` | World-position reconstruction, screen-aligned lookup with normal distortion, fades, blend with lit color |
| `tests/unit/renderer/test_planar_reflection.cpp` | CPU regression tests for the matrix, clip plane, UVs and fades |

## Contract

### Plane

A plane is `dot(normal, point) = distance` with a unit normal. The normal points to the
**reflecting side** (the side that holds the real camera and the real scene). A point with a
positive signed distance is above the plane; a point with a negative distance is behind it.

### Mirrored camera

The reflection view is the source world-to-view matrix post-multiplied by the mirror matrix in this
engine's column-vector convention (`view * mirror`), so the mirror is applied to the world point
before the view transform. The reference expresses the same operation as
`MirrorMatrix * WorldToView` because its matrices use row vectors. A point on the plane projects to
exactly the same screen position in both views because the mirror fixes it and the `x/y/w`
projection rows are untouched. The mirrored camera origin is the reflected source origin and
therefore has a negative signed distance.

The capture keeps the source field of view, aspect and far plane. Instead of the engine-wide
clip plane UE installs on the scene view, this implementation folds the plane into the
projection matrix as an oblique near plane (Lengyel, *Oblique Near-Plane Clipping*, 2005). The
third row is replaced and the `x/y/w` rows are untouched, so capture UVs remain identical to the
main projection; no shader-side clip plane and no second scene-view path is needed. The
trade-off is that the near plane of the reflection projection is the mirror plane, so geometry
closer to the mirrored camera than the mirror plane is discarded during rasterization.

### Capture and prefilter

The caller renders the reflected scene into a color target and a depth target using the mirrored
view and the oblique projection. The prefilter then:

1. Reconstructs the world position of each capture texel from its depth.
2. Computes the signed plane distance and the distance from the camera to the ray/plane hit.
3. Blurs vertically with a Gaussian whose width grows with the reflected distance
   (`roughness_distance` controls how fast it grows), rejecting taps that are more than twice the
   centre reflection distance (the background-reveal guard).
4. Writes prefiltered RGB and coverage alpha. Background/empty texels get alpha 0; the receiver
   uses alpha to fall back to SSR/IBL.

A zero `prefilter_roughness` skips the blur and only stamps coverage, matching the reference path
when prefiltering is disabled.

### Receiver

`evaluate_planar_reflection_fade` returns the product of four terms:

- **Distance**: `1 - saturate(abs(plane_distance) * scale + offset)` with
  `scale = 1 / max(end - start, eps)` and `offset = -start * scale`.
- **Extent**: the same scale applied to `(extent - abs(axis distance))` on the two in-plane axes.
- **Angle**: the surface normal must face the plane; `saturate(dot(plane_normal, normal) * range
  + offset)` with the cosine ramp derived from the start/end angles.
- **Roughness**: `1 - saturate((roughness - start) * rate)`.

The composite reconstructs the visible world position from the main depth buffer and samples the
prefiltered capture at the receiver's main-screen projection. The capture is screen-aligned: the
mirrored view is post-multiplied and the `x/y/w` projection rows are preserved, so an on-plane
receiver samples its own pixel and the lookup is exact. Off-plane receivers keep the same
screen-aligned lookup by default; a non-zero `normal_distortion_strength` reflects the camera
vector and the surface normal into mirrored space, reflects off the mirrored normal, and offsets
the lookup position before the main projection (the reference's virtual-sphere approximation).
The resulting UV is rejected when it leaves `[0, 1]`, so normal distortion cannot read outside the
capture. The result is `lerp(lit, reflection.rgb, reflection.a * fade * strength)`, which keeps
SSR/IBL underneath when the planar lane is invalid.

## Constants and budgets

| Item | Value | Rationale |
|---|---|---|
| Plane normal | unit length | Callers normalize through `ReflectionPlane::from_point_normal`; an invalid normal disables the lane |
| Minimum camera height | `1e-3` m | Prevents a degenerate mirrored view when the camera lies on the plane |
| Default distance fade | 0 m .. 100 m | Same shape as the reference component defaults, scaled to this project's courtyard |
| Default angle fade | 10° .. 80° from the plane | The reference component clamps its angles to `[0.1°, 89.9°]` |
| Roughness fade | starts at 0.2, fully out at 0.3 | `1 - saturate((roughness - 0.2) * 10)` |
| Prefilter roughness | clamped to `[0, 0.04]` | Same upper bound as the reference component |
| Prefilter kernel | `clamp(roughness, 0, 0.04) * 0.5 * width` texels | The reference scales by half the capture width |
| Normal distortion | `0` by default, clamped to `[0, 1000]` | The reference exposes the same range; zero keeps the screen-aligned lookup exact for on-plane receivers |
| Coverage | `rgba16f` alpha in `[0, 1]` | RGB is pre-exposed scene color; alpha is the validity mask |
| Capture resolution | caller-selected, normally 50 % of the main view | The reference exposes a 25..100 % screen percentage |

## Edge cases

- Camera on the plane or behind it: `build_planar_reflection_view` returns `valid = false`; the
  composite must not sample the lane.
- Plane normal zero or non-finite: `ReflectionPlane::valid()` is false.
- Mirror plane behind the capture near plane: the oblique third row still maps the plane to
  `z = 0`; geometry on the kept side with `z < 0` is clipped by the rasterizer.
- Receiver normal pointing away from the plane: the angle fade reaches 0 before the lookup is
  used, so the lane fades instead of showing a mirrored backside.
- Receiver behind the mirrored camera or offset outside the capture: `clip.w` is not positive or
  the UV leaves `[0, 1]`, so the lookup weight is 0.
- Capture texel with depth `1.0` (background): coverage 0, so the receiver keeps SSR/IBL.
- Capture UV outside `[0, 1]`: the composite uses zero reflection weight for that pixel, so no
  mirrored border bleeds into the scene.
- Zero `roughness_distance`: clamped to `1e-3` in the shader, so the blur width stays finite.
- Missing capture targets or a disabled pass: `add_to_graph` returns `kInvalid`, and the sample
  keeps the previous frame path.

## Divergences from the reference

| Topic | Reference | This project | Why |
|---|---|---|---|
| Near-plane clipping | Global scene-view clip plane | Oblique projection (Lengyel) | The engine has no global clip plane in the PBR shaders; the oblique row is local to the reflection capture |
| Coverage alpha | Cleared to 1, base pass writes 0 | Coverage derived from depth in the prefilter | The engine's scene shaders do not reserve alpha for capture coverage |
| Receiver lookup | Virtual-sphere offset sampled through an extra-FOV capture with a screen scale/bias | Same mirrored-normal offset sampled through the main projection | The capture's x/y/w projection rows already match the main view, so no extra FOV or screen remap is needed; large normal distortion that leaves the capture fades out |
| Stereo | Two projection matrices | One matrix; stereo is a later lane | The current sample is mono; the contract stays per-eye-ready |
| Temporal jitter | Disabled for capture | Caller must pass an unjittered view | The prefilter's depth math assumes no sub-pixel jitter |

## Resources read

Verbatim excerpts are review evidence. They are quoted only in this document and never in
engine source, shaders, tests or commit messages.

| Path:lines | Verbatim excerpt | Lesson |
|---|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShared.ush:7-12` | `half4 ComputePlanarReflections(float3 TranslatedWorldPosition, half3 WorldNormal, half Roughness)`<br>`{`<br>`\thalf4 OutPlanarReflection = 0;`<br>`...`<br>`\tfloat PlaneDistance = dot(PlanarReflectionStruct.ReflectionPlane, float4(TranslatedWorldPosition, -1));`<br>`\thalf DistanceFade = 1 - saturate(abs(PlaneDistance) * PlanarReflectionStruct.PlanarReflectionParameters.x + PlanarReflectionStruct.PlanarReflectionParameters.y);` | Plane distance is `dot(plane.xyz, position) - plane.w`; the distance fade is a linear ramp between the configured start and end distances. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShared.ush:14-23` | `\tfloat XAxisDistance = dot(PlaneOriginToWorldPosition, PlanarReflectionStruct.PlanarReflectionXAxis.xyz);`<br>`\thalf XAxisFade = saturate((PlanarReflectionStruct.PlanarReflectionXAxis.w - abs(XAxisDistance)) * PlanarReflectionStruct.PlanarReflectionParameters.x);`<br>`...`<br>`\thalf AngleFade = saturate(dot(PlanarReflectionStruct.ReflectionPlane.xyz, WorldNormal) * PlanarReflectionStruct.PlanarReflectionParameters2.x + PlanarReflectionStruct.PlanarReflectionParameters2.y);`<br>`\thalf RoughnessFade = 1 - saturate((Roughness - .2f) * 10.0f);`<br>`\thalf FinalFade = DistanceFade * AngleFade * RoughnessFade;` | The receiver weight is the product of distance, both in-plane extents, facing angle and roughness; the extent ramp reuses the distance scale, and roughness starts fading at 0.2 with a rate of 10. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShared.ush:29-52` | `\t\tfloat3 CameraToPixel = GetCameraVectorFromTranslatedWorldPosition(ResolvedView, TranslatedWorldPosition);`<br>`\t\tfloat3 MirroredCameraVector = reflect(CameraToPixel, -PlanarReflectionStruct.ReflectionPlane.xyz);`<br>`\t\tfloat3 MirroredReflectionVectorOffNormal = reflect(MirroredCameraVector, MirroredNormal);`<br>`...`<br>`\t\thalf2 NDC = clamp(ClipVirtualReflectionSpherePosition.xy / ClipVirtualReflectionSpherePosition.w, -PlanarReflectionStruct.PlanarReflectionScreenBound, PlanarReflectionStruct.PlanarReflectionScreenBound);`<br>`\t\thalf2 ViewportUV = NDC * PlanarReflectionStruct.PlanarReflectionScreenScaleBias[EyeIndex].xy + PlanarReflectionStruct.PlanarReflectionScreenScaleBias[EyeIndex].zw;` | The receiver reflects the camera vector in mirrored space, reflects again about the mirrored GBuffer normal, offsets a virtual-sphere position, projects it with the main view and the capture projection, clamps to the screen bound, then maps NDC through the screen scale/bias. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShared.ush:36-43` | `\t\t// At this point we have a new reflection vector off of the GBuffer normal, and we need to approximate its intersection with the scene`<br>`\t\t// An accurate intersection would ray trace the planar reflection depth buffer`<br>`\t\t// As an approximation we are just intersecting with a user defined sphere`<br>`\t\tfloat3 VirtualReflectionSpherePosition = TranslatedWorldPosition + MirroredReflectionVectorOffNormal * PlanarReflectionStruct.PlanarReflectionParameters.z;`<br>`\t\t// Transform the intersection position into view space`<br>`\t\tfloat3 ViewVirtualReflectionSpherePosition = mul(float4(VirtualReflectionSpherePosition, 1), ResolvedView.TranslatedWorldToView).xyz;` | The off-plane lookup is an explicit approximation: a user-defined sphere distance replaces a depth-buffer ray trace. The offset is built in mirrored space and then projected with the main view. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShared.ush:64-67` | `\t\t// Fade out in regions of the planar reflection that weren't written to, so we can composite with other reflection methods`<br>`\t\tFinalFade *= PlanarReflectionTextureValue.a;`<br>`\t\tOutPlanarReflection.rgb = PlanarReflectionTextureValue.rgb * RoughnessFade; // Add roughness fade to color to provide smooth color transition.`<br>`\t\tOutPlanarReflection.a = FinalFade;` | Texture alpha is a validity mask; the composite uses it to fall back to other reflection methods, and the color fades with roughness. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShaders.usf:29-43` | `void VerticalSample(float2 InUV, float y, float KernelRadiusY, float CenterDistanceToPlane, float CenterReflectionDistance, bool bSearchUp, inout float4 AccumulatedColor, inout float AccumulatedWeight)`<br>`{`<br>`\tfloat2 SampleUV = float2(InUV.x, InUV.y + y * View.BufferSizeAndInvSize.w);`<br>`\tfloat SampleDepth = CalcSceneDepth(SampleUV);`<br>`\tfloat SampleReflectionDistance = max(SampleDepth - CenterDistanceToPlane, 0);`<br>`\tfloat ScatterKernelSize = max(KernelRadiusY * saturate(SampleReflectionDistance * InvPrefilterRoughnessDistance), 1);`<br>`\tfloat SampleWeight = GaussianWeight1d(y, ScatterKernelSize);`<br>`...`<br>`\t\tfloat DepthMask = SampleReflectionDistance < CenterReflectionDistance * 2;`<br>`\t\tSampleWeight *= DepthMask;` | The prefilter is a vertical Gaussian whose width grows with distance behind the reflection plane; taps farther than twice the centre distance are rejected to keep revealed background out. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShaders.usf:80-85` | `\t\t// Compute distance from camera origin to the camera vector intersection with the reflection plane`<br>`\t\tfloat CenterDistanceToPlane = -(dot(PrimaryView.TranslatedWorldCameraOrigin, PlanarReflectionStruct.ReflectionPlane.xyz) - PlanarReflectionStruct.ReflectionPlane.w) / dot(normalize(ScreenVector), PlanarReflectionStruct.ReflectionPlane.xyz);`<br>`\t\t// Note: reading from depth after the temporal AA pass`<br>`\t\t// This works without jittering because we disable temporal AA jittering for planar reflections`<br>`\t\tfloat CenterSceneDepth = CalcSceneDepth(BufferUV);`<br>`\t\tfloat CenterReflectionDistance = max(CenterSceneDepth - CenterDistanceToPlane, 0);` | The depth comparison is in ray-parameter space: subtract the camera-to-plane hit distance from the scene depth, and keep capture views unjittered. |
| `resources/UnrealEngine/Engine/Shaders/Private/PlanarReflectionShaders.usf:109-111` | `\t\t// We cleared the planar reflection alpha to 1, and base pass writes 0`<br>`\t\tfloat ValidContentMask = 1 - AccumulatedColor.a;`<br>`\t\tOutColor = float4(AccumulatedColor.rgb, ValidContentMask);` | The prefilter's output alpha is a coverage mask, not opacity; the receiver must multiply by it. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PlanarReflectionRendering.cpp:215-216` | `\t\tPassParameters->KernelRadiusY = FMath::Clamp(ReflectionSceneProxy->PrefilterRoughness, 0.0f, 0.04f) * 0.5f * FilterWidth;`<br>`\t\tPassParameters->InvPrefilterRoughnessDistance = 1.0f / FMath::Max(ReflectionSceneProxy->PrefilterRoughnessDistance, DELTA);` | Kernel width is clamped to 0.04 and scaled by half the filter width; the inverse distance is guarded against zero. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PlanarReflectionRendering.cpp:299-312` | `\t\t\tif (Inputs.MirrorPlane.PlaneDot(View.ViewMatrices.GetViewOrigin()) > 0)`<br>`\t\t\t{`<br>`\t\t\t\tif (View.ViewFrustum.IntersectBox(PlanarReflectionBounds.GetCenter(), PlanarReflectionBounds.GetExtent()))`<br>`\t\t\t\t{`<br>`\t\t\t\t\tbIsInAnyFrustum = true;`<br>`\t\t\t\t\tbreak;`<br>`\t\t\t\t}`<br>`\t\t\t}`<br>`...`<br>`\t\tif (!bIsInAnyFrustum)`<br>`\t\t{`<br>`\t\t\treturn false;`<br>`\t\t}` | Capture is skipped unless the main camera is on the plane's positive side and the reflection bounds intersect the view frustum. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PlanarReflectionRendering.cpp:508-511` | `\t\t// Create a mirror matrix and premultiply the view transform by it`<br>`\t\tconst FMirrorMatrix MirrorMatrix(MirrorPlane);`<br>`\t\tconst FMatrix ViewMatrix(MirrorMatrix * View.ViewMatrices.GetWorldToView());`<br>`\t\tconst FVector ViewOrigin = ViewMatrix.InverseTransformPosition(FVector::ZeroVector);` | The reference is row-vector: premultiplying by the mirror applies it first. In this project's column-vector form the same operation is `view * mirror`; the mirrored origin is recovered from the inverse of that view. |
| `resources/UnrealEngine/Engine/Source/Runtime/Renderer/Private/PlanarReflectionRendering.cpp:583` | `\t\tView->GlobalClippingPlane = MirrorPlane;` | The reference clips the reflected scene with a global plane. This project substitutes an oblique projection because its PBR shaders have no global clip plane. |
| `resources/UnrealEngine/Engine/Source/Runtime/Core/Public/Math/MirrorMatrix.h:37-42` | `inline TMirrorMatrix<T>::TMirrorMatrix( const TPlane<T>& Plane ) :`<br>`FMatrix(`<br>`\tTPlane<T>( -2.f*Plane.X*Plane.X + 1.f,\t\t-2.f*Plane.Y*Plane.X,\t\t-2.f*Plane.Z*Plane.X,\t\t0.f ),`<br>`\tTPlane<T>( -2.f*Plane.X*Plane.Y,\t\t\t-2.f*Plane.Y*Plane.Y + 1.f,\t-2.f*Plane.Z*Plane.Y,\t\t0.f ),`<br>`\tTPlane<T>( -2.f*Plane.X*Plane.Z,\t\t\t-2.f*Plane.Y*Plane.Z,\t\t-2.f*Plane.Z*Plane.Z + 1.f,\t0.f ),`<br>`\tTPlane<T>(  2.f*Plane.X*Plane.W,\t\t\t 2.f*Plane.Y*Plane.W,\t\t 2.f*Plane.Z*Plane.W,\t\t1.f ) )` | The mirror matrix is `I - 2nn^T` with translation `2 d n`; the W component is the plane offset, not a fourth normal component. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/SceneView.cpp:1348-1355` | `void FViewMatrices::UpdatePlanarReflectionViewMatrix(const FSceneView& SourceView, const FMirrorMatrix& MirrorMatrix)`<br>`{`<br>`\t// This is a subset of the FSceneView ctor that recomputes the transforms changed by late updating the parent camera (in UpdateViewMatrix)`<br>`\tconst FMatrix LocalViewMatrix(MirrorMatrix * SourceView.ViewMatrices.GetWorldToView());`<br>`\tFMatrix HMDViewMatrixNoRoll = LocalViewMatrix.RemoveTranslation();`<br>`\tViewOrigin = LocalViewMatrix.InverseTransformPosition(FVector::ZeroVector);`<br>`\tPreViewTranslation = -ViewOrigin;` | The mirrored view keeps the reflected rotation and recomputes the origin from the inverse, which is the contract this module exposes as `PlanarReflectionView`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Private/PlanarReflectionSceneProxy.cpp:19-32` | `\tfloat DistanceFadeScale = 1.0f / FMath::Max(ClampedFadeEnd - ClampedFadeStart, UE_DELTA);`<br>`...`<br>`\tPlanarReflectionParameters = FVector(`<br>`\t\tDistanceFadeScale,`<br>`\t\t-ClampedFadeStart * DistanceFadeScale,`<br>`\t\tComponent->NormalDistortionStrength);`<br>`...`<br>`\tconst float CosFadeStart = FMath::Cos(FMath::Clamp(Component->AngleFromPlaneFadeStart, 0.1f, 89.9f) * (float)UE_PI / 180.0f);`<br>`\tconst float CosFadeEnd = FMath::Cos(FMath::Clamp(Component->AngleFromPlaneFadeEnd, 0.1f, 89.9f) * (float)UE_PI / 180.0f);`<br>`\tconst float Range = 1.0f / FMath::Max(CosFadeStart - CosFadeEnd, UE_DELTA);`<br>`\tPlanarReflectionParameters2 = FVector2D(`<br>`\t\tRange,`<br>`\t\t-CosFadeEnd * Range);` | The fade parameters are precomputed on the CPU as scale/offset pairs; angles are clamped to `[0.1, 89.9]` degrees before the cosine ramp. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Components/PlanarReflectionComponent.h:25-27` | `/** Controls the strength of normals when distorting the planar reflection. */`<br>`UPROPERTY(EditAnywhere, Category=PlanarReflection, meta=(UIMin = "0", UIMax = "1000.0"))`<br>`float NormalDistortionStrength;` | Normal distortion is a user-visible strength with a `[0, 1000]` UI range. This module exposes it as `normal_distortion_strength` and clamps to the same range. |
| `resources/UnrealEngine/Engine/Source/Runtime/Engine/Classes/Components/PlanarReflectionComponent.h:41-47` | `/**`<br>` * Additional FOV used when rendering to the reflection texture.  `<br>` * This is useful when normal distortion is causing reads outside the reflection texture. `<br>` * Larger values increase rendering thread and GPU cost, as more objects and triangles have to be rendered into the planar reflection.`<br>` */`<br>`UPROPERTY(EditAnywhere, Category=PlanarReflection, meta=(UIMin = "0", UIMax = "10.0"), AdvancedDisplay)`<br>`float ExtraFOV;` | The reference widens the capture FOV to keep normal-distorted reads inside the texture. This project keeps the main projection, so out-of-capture reads simply fade out; `ExtraFOV` remains a documented future knob. |
