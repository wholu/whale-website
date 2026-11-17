---
title: "E6: Landscape and foliage tools"
---
# E6: Landscape and foliage tools

Status: implemented in the `e6-landscape-tools` worktree on top of `f682db7`.

Scope: terrain sculpt/paint brushes, four-layer splat weights, foliage paint/scatter,
brush preview, and stroke undo. The editor-side data model and all brush math are
graphics-independent (`engine/editor/src/Landscape.cpp`), so the behaviour runs in the
headless test configuration. The terrain mesh, splat material, and foliage instancing
themselves belong to R7 and are not part of This feature.

## Data model

`LandscapeComponent` (plain ECS component in `whale::`):

| Field | Meaning |
|---|---|
| `resolution` | vertices per side; default 512 for a 1 km terrain (1.96 m spacing) |
| `size_meters` | world extent, centered on the origin; default 1000 |
| `height_scale` | meters represented by normalized height 1; default 250 |
| `heights` | normalized `[0,1]`, row-major `z * resolution + x` |
| `splat[4]` | per-layer weights normalized to sum 1 at every texel |
| `foliage_types` | density per 1000 m^2, minimum spacing, scale range, mesh path |
| `foliage_instances` | per type: position (terrain height), yaw, uniform scale |

The component is serialized into `.whalescene` through a `SceneComponentCodec`
(`make_landscape_codec`). Heights are quantized to `u16` and splat weights to `u8`,
matching UE's 16-bit heightmap and per-layer weightmaps; weights are renormalized on
load. Foliage instance payloads are `f32 x 5` per instance.

A 512 x 512 terrain payload is about 1.6 MB before the scene's hex encoding, plus 20
bytes per foliage instance.

## Brushes

`LandscapeBrushSettings` carries the tool, radius (meters), falloff, strength, layer,
invert, foliage type, paint density and seed.

- **Falloff.** `landscape_brush_weight` gives weight 1 inside `radius * (1 - falloff)`
  and a smoothstep feather to 0 at `radius`, matching UE's falloff concept; local
  captures the brush weight per scanline and multiplies it by strength.
- **Sculpt raise/lower.** Height moves by `weight * strength * 0.01` normalized per dab
  and clamps at `[0,1]`.
- **Sculpt smooth.** A pre-dab copy of the brush rectangle and its one-texel border is
  averaged over 3x3 and lerped by `weight * strength`; the copy prevents cascading.
- **Sculpt flatten.** Lerps toward the stroke's target height (captured from the brush
  center at `begin_stroke`) by `weight * strength`.
- **Paint layer.** Moves the target layer toward 0 or 1 by `weight * strength` and
  redistributes the remainder across the other layers proportionally, preserving
  `sum(weights) == 1`. `invert` erases the layer.
- **Foliage paint/erase.** Scatter uses UE's density formula
  `area * density * paintDensity / 1e6` and UE's uniform-disc random point
  (`Ru`, `Rv` chord, `Rw` hemisphere component) projected onto the heightfield.
  Instances closer than the type's minimum spacing are rejected. Erase removes
  instances with probability `falloff weight * strength`.

Brush preview (`LandscapeBrushPreview`) is produced by marching a camera ray against
the heightfield and bisecting the first surface crossing. It carries the world center,
surface normal, radius, inner radius, affected inclusive texel bounds, and two world
rings. The viewport projects the rings with `project_to_screen` and draws them on the
foreground draw list.

## Undo

A stroke is one undo transaction:

1. `begin_stroke` copies the terrain (heights + splat) and starts a dirty rectangle.
2. Every dab unions its brush bounds into the rectangle.
3. `end_stroke` stores only the dirty-rect before/after values in an `UndoPatch`.
   Foliage strokes store the per-type instance lists.
4. Undo/redo look the landscape component up by entity id, so structural undo (which
   restores entity handles from a snapshot) keeps working.

`cancel_stroke` restores the pre-stroke copy without recording an entry.

## Validation

`tests/unit/editor/test_landscape.cpp` covers grid mapping/sampling, falloff, raycast,
preview bounds/rings, all sculpt modes with clamping, splat normalization, save/load
round-trip (including foliage and 1/255 quantized splat), truncated payload rejection,
deterministic scatter, 10k fill with minimum spacing, foliage paint/erase undo, and the
gate: a 512 x 512 (1 km) terrain painted with 24 dabs, 10k foliage filled, undone,
redone, saved, and reloaded.

The editor screenshot is produced with:

```
whale_editor --frames 60 --width 1600 --height 900 --demo-landscape \
  --screenshot editor-e5-landscape.ppm
```

The editor writes P6 PPM; the committed documentation image at
`docs/screenshots/editor-e5-landscape.png` is that PPM converted losslessly.

## Sources read

| Path | Concrete fact used |
|---|---|
| `docs/design/editor-tools-spec.md` | E5 acceptance: 4-layer 512x512 terrain, 10k foliage, screenshot `editor-e5-landscape.png`; landscape/foliage was listed as the missing editor capability. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.h` | `map_width`, `map_depth`, `map_data`, `min_height`, `max_height`; `update_map_data_from_image(image, height_min, height_max)`. |
| `resources/godot/scene/resources/3d/height_map_shape_3d.cpp` | Height data is a row-major `map_width * map_depth` vector; resize preserves prior samples and zero-fills the tail; debug mesh indexes `r[d * map_width + w]`, confirming the `z * width + x` layout. |
| `resources/UnrealEngine/Engine/Source/Editor/LandscapeEditor/Private/LandscapeEdModePaintTools.cpp` | Paint strokes snapshot source data at stroke start, then per scanline apply `BrushValue * PaintStrength`, lerp toward the target value or clamp `source +/- round(amount)`; inverted layer actions clamp downwards. |
| `resources/UnrealEngine/Engine/Source/Editor/LandscapeEditor/Private/LandscapeEdMode.cpp` | Brush size/falloff are per-tool UI settings edited with incremental steps (`ChangeBrushSize`, `ChangeBrushFalloff`); `CurrentBrush->ApplyBrush` returns the brush mask. |
| `resources/UnrealEngine/Engine/Source/Editor/LandscapeEditor/Private/LandscapeEdModeTools.h` | Brush application iterates the intersection of `BrushInfo.GetBounds()` and the target rect and reads `BrushScanline[X]`; only positive brush values affect texels. |
| `resources/UnrealEngine/Engine/Source/Editor/LandscapeEditor/Private/LandscapeEdModeBrushes.cpp` | `FLandscapeBrushCircle` derives the hard-core radius as `(1 - BrushFalloff) * TotalRadius` and the feather width as `BrushFalloff * TotalRadius`, with texel bounds `floor(center - TotalRadius)` / `ceil(center + TotalRadius)`; our falloff and preview footprint mirror that split. |
| `resources/UnrealEngine/Engine/Source/Editor/FoliageEdit/Private/FoliageEdMode.cpp` | Desired instance count `BrushArea * Settings->Density * PaintDensity / (1000*1000)`; one instance with random chance when below 1; overlap rejection uses `Settings->GetRadius`; random in-brush point uses `Ru = 2r-1`, `Rv = (2r-1)sqrt(1-Ru^2)`, `Rw = sqrt(max(1-(Ru^2+Rv^2), 0.001)) * BrushNormal`; erase removes to match a desired count with pressure. |
| `resources/WickedEngine/WickedEngine/wiTerrain.h` | Terrain is chunked (`chunk_width = 64 + 3` including LOD apron) with four materials (`BASE`, `SLOPE`, `LOW_ALTITUDE`, `HIGH_ALTITUDE`); confirms chunk meshing/splat material are the R7 renderer concern. |
| `resources/WickedEngine/WickedEngine/wiTerrain.cpp` | Chunk index reconstruction uses `lowerLeft = x + z * chunk_width` and LOD step sampling, matching our row-major heightfield indexing and preview ring sampling approach. |
| `resources/godot/editor/plugins/terrain*` | Brief says "find real"; the Godot tree has no terrain editor plugin (only `TerrainConnect`/`TerrainPath` icons under `editor/icons`). The real heightfield implementation is `scene/resources/3d/height_map_shape_3d.*`, cited above. |

## Gaps

- No terrain mesh, splat shader, or instanced foliage draw yet: R7 owns those. The
  editor viewport shows the brush rings and panel, not shaded terrain.
- One circular brush shape, no alpha-texture brushes, no brush masks/layers.
- Foliage scatter has no slope/height/layer filters and erase is probabilistic instead
  of UE's exact desired-count matching; sculpting after painting does not resnap
  existing instances to the new surface (a Reapply tool is future work).
- Foliage mesh paths are free-form strings; no asset-existence validation.
- Terrain world mapping assumes the landscape entity sits at the origin with identity
  rotation/scale; the entity transform is not applied to brush rays or instanced foliage.
- Splat erase distributes freed weight equally when the other layers are empty.
- Adding a foliage type or creating/resetting the landscape marks the document dirty but
  does not create an undo entry; brush strokes, fills and foliage edits do.
- Undo stores full instance lists for foliage strokes; very large strokes can be
  expensive (the height/splat path is dirty-rect bounded).
