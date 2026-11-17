---
title: "Facet: retained UI"
---
# Facet: retained UI

Facet is whale's retained-mode UI model. It owns a widget tree, a two-pass
measure/arrange layout, a backend-neutral paint list, pointer/keyboard/gamepad
routing, a timeline sampler, observable data binding, and a versioned authoring
asset (`.whaleui`). It has no renderer dependency; the ImGui adapter in
`engine/ui` is the only host that turns paint commands into GPU work.

The name is The feature's clean-room name for "retained UI". The reference engine's
UI sources are reading references only; no module path, identifier, asset
format, flag, or comment is copied. See the name map in `docs/design/naming.md`.

## Using it

```cpp
UiRoot ui;
ui.set_viewport(device.width(), device.height());
ui.set_dpi_scale(window.display_scale());
ui.set_text_measurer(&painter.text_measurer());

UiDocument document;
document.load_from_file("assets/ui/facet_pause.whaleui", ui.data());
ui.set_root(document.take_root());

while (running) {
    imgui.begin_frame();          // ImGui context must be current
    ui.update(dt);                // bindings, animation, layout, paint if dirty
    painter.paint(ui.draw_list(), ui.dpi_scale());
    imgui.end_frame();
    ui_renderer.render(commands, imgui.draw_data(), device.width(), device.height());
}
```

`UiRoot::update` only rebuilds what was invalidated. A HUD whose observables
did not change performs no measure, arrange, or paint call at all.

Demo:

```sh
./build/windows-x64/bin/whale_facet_demo --facet-demo --frames 30 \
    --width 1280 --height 720 --screenshot facet-pause.png
./build/windows-x64/bin/whale_facet_demo --facet-demo --facet-debug --frames 30 \
    --screenshot facet-debug.png
```

`--facet-demo` opens on the pause menu; `--facet-debug` adds corner labels,
edge rulers, and a live layout/paint/draw-command counter. Without `--frames`
the window is interactive: Esc toggles pause, arrows/tab move focus, Enter or
Space selects, the mouse hovers/clicks/drags, and F1 toggles the debug layer.

## Architecture

```
engine/facet (graphics-independent)     engine/ui (host adapter)
  Types / Layout / Style                  FacetPainter: DrawList -> ImGui
  Widget / Panels / Controls              UiRenderer: ImGui -> UNORM target -> swapchain
  DrawList / Text
  Animation / Observable / DataContext
  UiRoot: font clock, focus, routing
  Document / Json: .whaleui v1
```

The core links only `whale_core` and `whale_input`. `engine/ui` links `whale_facet`.
Tests build without SDL or Vulkan.

## Geometry and units

Layout is in logical UI units with a top-left origin and **Y growing down**.
The host calls `set_viewport(physical_w, physical_h)`; Facet divides by
`dpi_scale` before layout, so a 100x40 control is the same visual size at 100%
and 150%. Paint commands stay in logical units and carry `DrawList::scale`;
the painter multiplies by the host DPI exactly once.

`Rect`, `Thickness`, `Vec2`, `Color`, `Anchors`, and `Offsets` are plain value
types. `Rect::contains` is half-open (`x <= p < right`) and clipping is an
intersection of ancestor clip rectangles.

### Canvas slots

For a child of `CanvasPanel` (the anchor + offset + alignment model):

```
anchorMin = area.origin + anchors.minimum * area.size
anchorMax = area.origin + anchors.maximum * area.size
size      = auto_size ? child.desired_size : (offsets.right, offsets.bottom)

stretched axis:  position = anchorMin + offsets.left
                 extent   = anchorMax - position - offsets.right
fixed axis:      position = anchorMin + offsets.left - size * alignment
                 extent   = size
```

`alignment` is the pivot in 0..1: `(0,0)` grows right/down, `(1,1)` grows
left/up, `(0.5,0.5)` centers. This matches the reference constraint-canvas
contract (`SConstraintCanvas.cpp:240-281`) and the reference canvas anchor data
(`AnchorData.h:16-49`, `CanvasPanelSlot.h:24-108`).

## Panels

| Widget | Contract |
|---|---|
| `CanvasPanel` | Anchors/offsets/alignment/auto-size; paints and hit-tests children by slot `z_order`, stable for ties. |
| `BoxPanel` | Horizontal/vertical; `flex > 0` children share leftover space by weight, fixed children keep desired size; per-slot padding and cross-axis alignment. |
| `StackPanel` | Same axes/spacing but never distributes leftover space (`flex` is ignored). |
| `Overlay` | Every child fills or aligns in the same content rectangle; paint is insertion order, so use canvas `z_order` for overlap. |
| `GridPanel` | Fixed/auto/star tracks, row/column spans, spacing. Auto tracks are the max desired size of children in that track; star tracks share the remaining extent by weight. |
| `ScrollBox` | One-axis clip; content laid out at `-scroll_offset`; clamps to `[0, content-viewport]`; wheel bubbles from the hit child. |
| `WrapBox` | **Not implemented** (deviation from the reference set). |

The slot type is shared (`Slot`), so serialization and round-tripping do not
need per-panel conversion code. `BoxPanel` reports the sum of children plus
spacing/padding; `GridPanel` reports auto/fixed tracks (star extent is only
known at arrange time).

## Measure / arrange / invalidation

`Widget::measure` caches `desired_size`; `Widget::arrange` caches `geometry`.
Both skip work when clean. `invalidate()` accepts:

* `Paint` — draw list only.
* `Layout` — desired size and arrangement.
* `ChildOrder` — a child was added/removed.
* `Visibility` — paint, hit testing, and (for Collapsed) layout.

Layout/child/visibility invalidation dirties the widget, every ancestor, and
the root. The root also dirties its own measure/arrange on viewport, DPI, or
text-measurer changes, so a cached desired size never survives a logical-size
change. `UiRoot::layout_generation` and `paint_generation` are monotonic and
let tests and the debug overlay prove that a frame did no work.

Animated opacity/translation/scale/rotation/tint only invalidate paint; they
never change layout. Focus, hover, and press changes only invalidate paint.

## Paint list

`DrawList` is backend-neutral. Each `DrawCommand` has:

* `kind`: `SolidRect`, `TexturedRect`, `NineSlice`, `Text`
* a logical-unit `rect`, optional intersected `clip`, `opacity`, `rotation`
* a `Brush` (solid/texture/nine-slice, tint, UV, slice sizes, radius)
* text fields (font name, size, alignment, color)
* a monotonic `sequence`

Commands are appended in paint order with the current clip and transform. A
nine-slice brush with no host texture falls back to a solid rectangle so a
missing texture never punches a hole. Text is measured by an injected
`TextMeasurer`; the core ships `MonospaceTextMeasurer` for deterministic tests
and the ImGui painter supplies the baked faces for the demo.

The demo's `whale::ui::FacetPainter` maps commands to `ImDrawList` operations
inside the same UNORM UI target and composite as the editor. That shared path
is why the orientation contract is identical: top-left, Y-down, no row flip
on the final capture, and no double sRGB encode.

### Clipping and z-order

A widget with `clips_children` intersects the inherited clip with its own
geometry and pushes one clip for its subtree; every descendant command records
the resulting intersection. Hit testing uses the same intersection, so an
offscreen child is painted (into the clipped region) but cannot receive
events. This follows the reference clipping-state intersection
(`Clipping.cpp:126-143`, `Clipping.cpp:263-283`) and render-batch layer
ordering.

`CanvasPanel` sorts its direct children by `Slot::z_order` with a stable sort;
hit testing walks the same order in reverse. `Overlay` uses insertion order.
`Widget::z_order` is a convenience that also dirties the parent.

## Input, focus, and navigation

`UiRoot` exposes physical-pixel entry points and converts once to logical
units:

* `pointer_move`, `pointer_down`, `pointer_up`, `pointer_wheel`
* `key_down`, `key_up`, `navigate(NavDirection)`, `accept()`
* `set_focus`, `focus_next(backward)`, `focus_direction`, `focus_order`
* `pointer_capture_lost`

Pointer routing hits the deepest interactive child in reverse paint order,
respecting inherited clipping and visibility. A successful `on_pointer_down`
captures the widget until release; release outside cancels the click but is
still consumed. Wheel events bubble from the hit widget to its ancestors, so a
button inside a `ScrollBox` forwards the wheel.

Focus order is pre-order tree order filtered by effective visibility (a
focusable child inside a collapsed ancestor is excluded), `focusable`,
`enabled`, and paint visibility. Directional navigation scores candidates by
axis projection plus 0.75 × lateral distance, preferring the nearest candidate
in the requested half-plane; it refuses to jump left when nothing is to the
left. This is a simplified orthogonal method in the spirit of the reference
geometric navigation (`NavigationMethodOrthogonal.cpp:42-189`); wrapping and
custom navigation metadata are not implemented.

Keyboard mapping in `UiRoot::key_down`: arrows navigate, Enter/Space accept,
Tab/Shift+Tab cycle, Escape maps to `Back` (the host usually handles pause).
A focused `Slider` consumes arrows/Home/End before navigation. A focused
`Button` accepts Enter/Space.

Gamepad routing is the same `NavDirection`/Accept/Back surface: map the d-pad
or stick to directions and the face button to Accept. The demo drives this
surface from keyboard events; no SDL gamepad code lives in `engine/facet`.

### Visibility

| Value | Paints | Own hits | Child hits | Reserves layout |
|---|---|---|---|---|
| `Visible` | yes | yes | yes | yes |
| `HitTestInvisible` | yes | no | yes | yes |
| `SelfHitTestInvisible` | yes | no | yes | yes |
| `Hidden` | no | no | no | yes |
| `Collapsed` | no | no | no | no (zero desired size) |

## Animation

`Timeline` is content: duration, loop flag, and tracks for opacity,
translation X/Y, scale, rotation, tint R/G/B/A. A track holds time-sorted
keyframes; the segment arriving at a key carries its easing (`Linear`,
quadratic/cubic in/out/in-out, `OutBack`). Sampling clamps outside the first
and last key.

`AnimationState` owns playback: play from a time, pause/resume, seek, speed,
loop (wrap with `fmod`), finish, and stop-with-restore. `Widget::play_animation`
takes a shared `const Timeline`, applies sampled values to paint-only
properties, and exposes `animation_playing`, `animation_state`, and
`stop_animation`. This mirrors the reference sequence contract: a timeline is
sampled per tick and writes a transform/opacity state (see the animation rows
in Sources read).

## Observables and binding

`Observable<T>` stores a value plus a monotonic version. `Observable::set`
bumps only when the value actually changes; `touch` forces a bump.

`DataContext` is a name → observable map with typed accessors (`string`,
`number`, `boolean`, `color`). Binding targets are `Text`, `Visibility`,
`Enabled`, `TextColor`, and `Value`. Each binding caches the last version it
applied, so unchanged data costs one version compare per frame. `Value` can be
two-way: the property pushes into the control, and on the next tick the
control's current value writes back if it differs.

A binding resolves once when its widget is attached to a live tree (or when a
binding is added to an attached widget). `UiDocument::load_*` resolves against
the `DataContext` passed to it, so pass `ui.data()` when the document will be
attached to that root. Names that are missing at resolve time are ignored
rather than creating accidental defaults. Detaching a subtree clears its
resolved flag so it can bind to a different root's context.

## Asset format

`.whaleui` is whale's own JSON-derived format. Version 1 requires:

```json
{
  "format": "whaleui",
  "version": 1,
  "name": "pause_menu",
  "textures": { "icon": 42 },
  "styles": { "panel": { "padding": [8,6,8,6], "normal": { "background": {"kind":"solid","color":"#112233EE","radius":6} } } },
  "animations": { "in": { "duration": 0.22, "loop": false, "tracks": [ {"property":"opacity","keys":[{"time":0,"value":0},{"time":0.22,"value":1,"easing":"out_cubic"}]} ] } },
  "root": { "type": "CanvasPanel", "name": "root", "children": [ ... ] }
}
```

The parser accepts `//` and `/* */` comments and trailing commas. Colors are
`#RRGGBB` or `#RRGGBBAA`. Widget types are closed: `CanvasPanel`,
`HorizontalBox`, `VerticalBox`, `HorizontalStack`, `VerticalStack`, `Overlay`,
`GridPanel`, `ScrollBox`, `TextBlock`, `Button`, `Image`, `Slider`, and plain
`Widget`. An unknown `type`, `style`, binding target, format, or version is a
load error with a message; it never guesses.

Slots serialize anchors `[minX,minY,maxX,maxY]`, offsets
`[left,top,right,bottom]`, `alignment`, `padding`, `flex`, `h_align`,
`v_align`, `row`, `column`, `row_span`, `column_span`, `z`, and `auto_size`.
Styles can be inline or a named map entry. `textures` maps names to host
handles; `Image` brushes reference either a name or a number. `save_to_string`
is stable across load/save/load: object key order is insertion order, maps are
ordered, and timestamps are not written.

Unknown fields are dropped on save (the format is versioned rather than
extensible in place). Version 2 is rejected by this build.

## Demo and evidence

`whale_facet_demo` builds a HUD from code (score, health, ammo, objective card,
crosshair) and loads the pause menu from `assets/ui/facet_pause.whaleui`. The
pause overlay shows a dim layer, a centered card, three buttons, two two-way
slider bindings, and a text binding for the hint. The objective card plays an
authored slide/fade timeline; opening the pause menu plays the asset's
`pause_in` scale/fade/slide timeline.

Captures:

| Image | Flags |
|---|---|
| `docs/screenshots/facet-pause.png` | `--facet-demo --frames 30 --width 1280 --height 720 --screenshot ...` |
| `docs/screenshots/facet-debug.png` | same + `--facet-debug` |

## Budget and measurements

Reference: Windows x64, Intel UHD (Vulkan 1.3), 1280x720.

| Slice | Budget | Measured |
|---|---|---|
| UI frame (200 widgets, one changing text) | 0.5 ms | 1.710 ms/frame in the debug build (`facet_two_hundred_widgets_stay_within_frame_budget`) |
| Pause menu + HUD draw commands | — | 86 commands, 73 widgets at 1280x720, DPI 1.00 (`--facet-debug`) |
| Memory | no unexplained growth | widget/command storage is tree-owned and cleared per paint |

The unit test asserts a generous debug-build ceiling (< 16.6 ms/frame for 200
widgets) and prints the measured value; the release budget target is 0.5 ms.
The command list is rebuilt only when paint is dirty, so a static HUD costs no
per-frame CPU beyond observable version compares.

## Limitations and deviations

* No text shaping, kerning, bidi, or RTL. `FlowDirection.h` is a reference for
  the missing RTL mode; this build is left-to-right only.
* No wrap panel, uniform grid, virtualized list, rich text, editable text,
  combo boxes, check boxes, or menus. Panels/controls are the listed set.
* Rotated widgets paint their background/border rotated and animate the
  transform, but text and control internals remain axis-aligned; hit testing
  always uses the unrotated rectangle. Render transforms are visual only, as
  in the reference layout model.
* Animation tracks assume sorted keys (the asset loader sorts them). There is
  no curve interpolation beyond key lerp and no event track.
* Bindings resolve once at attach; dynamic rebinding is explicit
  (`add_binding` on an attached widget, then `resolve_bindings`).
* Textures are opaque host handles. There is no texture cooker or atlas
  builder in This feature; the painter falls back to solid fills for missing
  handles.
* Pointer capture is single-widget and single-button. Multi-touch is not
  modeled beyond `PointerButton::Touch`.
* No `SafeZone`, `ScaleBox`, `DPIScaler`, or `WidgetSwitcher`; DPI is a root
  property and image fit is a control property.
* The demo's HUD is code-built on purpose: it shows that gameplay code and
  assets share one widget tree, bindings, and paint list.

## Sources read

These are capability references. Facts were extracted; no code, identifier
names, byte layouts, asset formats, or comments were copied. `resources/` is
never modified or committed.

| Source (`path:line`) | Fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SConstraintCanvas.cpp:240-281` | Anchor pixels are anchor fractions × parent local size; stretched axes use opposing margins, fixed axes use offsets minus `size * alignment`. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Public/Widgets/Layout/SConstraintCanvas.h:41-52,97-115` | Anchors, alignment, auto-size, and z-order are per-slot data; changing them invalidates layout. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Public/Widgets/Layout/SBox.h:34-64` | Padding, fill alignment, and width/height overrides. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SBox.cpp:124-145` | Desired size is child desired + padding, replaced by explicit overrides. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SGridPanel.cpp:191-307` | Grid track fill coefficients, spans, and desired size from cell contents. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Public/Widgets/Layout/SGridPanel.h:32-140` | Row/column/slot layer and span limits. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Widgets/SOverlay.h:49-75,107-127` | Larger z-order draws above; equal z-order uses insertion order. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SScrollBox.cpp:177-249,503-613` | Scroll panel arranges at an offset, clips, and clamps desired offset to content/view size. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SWrapBox.cpp:258-374` | Wrap layout tracks per-line max size and inner padding (documented as not implemented). |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Layout/SUniformGridPanel.cpp:53-132` | Uniform cells use equal extents and minimum desired slot sizes (not implemented). |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/Visibility.h:13-68` | Visible/Collapsed/Hidden/HitTestInvisible/SelfHitTestInvisible own-hit vs child-hit semantics. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/Children.h:18-76` | Arranged-child lists filter by a visibility mask before layout/paint. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/LayoutGeometry.h:10-56` | Layout geometry is local-to-parent transform plus local size; parent-space size is a transform. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/Geometry.h:69-130` | Accumulated layout/render transforms and a derived scale. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/FlowDirection.h:16-42` | LTR/RTL flow directions (RTL is a documented limitation). |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Private/Widgets/SWidget.cpp:1196,2034,1541` | Desired-size caching, arrange entry point, and invalidation reason dispatch. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Layout/Clipping.h:206-380` + `Private/Layout/Clipping.cpp:126-143,263-283` | Clip zones intersect; clipping state stores a scissor rect and inherited intersection. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Private/Rendering/SlateRenderBatch.cpp:9-48` + `Public/Rendering/SlateRenderBatch.h:145-205` | Batch construction carries the layer id and clipping state; grouping compares clipping state, and `LayerId` is the draw sort key. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Styling/SlateBrush.h:27-37,253-274` | Box/Border 3×3 brush modes, image size, and slice margin. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Input/SButton.cpp:293-378,403` | Enter/Space click, press capture, and release-outside cancellation. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Private/Widgets/Input/SSlider.cpp:204-305` | Step keys, commit-on-change, and position-to-value mapping. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Private/Input/NavigationMethodOrthogonal.cpp:42-189` | Orthogonal focus search compares sides/distance and supports wrap/boundary rules. |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Private/Input/NavigationRouting.cpp:12-72` | Navigation routing policy resolves focus per boundary/edge metadata (simplified here). |
| `resources/UnrealEngine/Engine/Source/Runtime/SlateCore/Public/Widgets/SWidget.h:322-363,951-958` | Focus events, key events, and `SupportsKeyboardFocus` contract. |
| `resources/UnrealEngine/Engine/Source/Runtime/Slate/Public/Widgets/Layout/SDPIScaler.h:26-70` | A DPI scale attribute participates in desired size and child arrangement. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/AnchorData.h:16-49` + `CanvasPanelSlot.h:24-108` | Anchor data (offsets, alignment, auto-size, z) is the canvas slot model. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/StackBox.h:10-48` | Stack box lays children along one axis (size-rule detail kept out of the public copy). |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/ScrollBox.h:69-107` | Orientation, scrollbar visibility, overscroll, and wheel-consumption knobs. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/GridSlot.h:25-57` | Padding, row/column, and span slot data. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/TextWidgetTypes.h:79-164` | Auto-wrap, wrap width, justification, and line-height percentage. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/TextBlock.h:28-54` | Text/font/color are widget state. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/Button.h:37-144` | Style, click method, pressed state, and click delegate. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/Slider.h:31-59` | Min/max/value/orientation state. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/Image.h:36-95` | Brush, tint, and desired-size override. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Components/Widget.h:439-453,506-547` | Visibility, render opacity/transform, and enabled state. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Blueprint/UserWidget.h:29-107` | A retained widget tree with animation transitions driven per tick. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Private/Animation/UMGSequencePlayer.cpp:33-106` | Sequence tick, play modes, loop count, and current-time seek. |
| `resources/UnrealEngine/Engine/Source/Runtime/UMG/Public/Animation/WidgetAnimation.h:25-68` | Animation exposes start/end time over a movie scene. |
| `resources/UnrealEngine/Engine/Shaders/Private/SlateVertexShader.usf:10-41` | Vertex contract: position, color, secondary color, and material UVs. |
| `resources/UnrealEngine/Engine/Shaders/Private/SlateElementPixelShader.usf:578-665` | Element color selection (default/rounded/border/font/line), texture sample, and gamma handling. |
| `resources/godot/scene/gui/control.h:151-154,279-280` + `container.cpp:94-142` | Layout modes (position/anchors/container) and fill size flags; fits minimum-size child rects. |
| `resources/imgui/imgui.h:3442-3493` + `imgui_draw.cpp:669` | Immediate-mode contrast: clip-rect stack, filled rect, text, and image draw calls. |

The demo is deliberately host-thin: `FacetPainter` only translates the command
list. All layout, binding, animation, and routing behavior lives in the tested
core, so the same tree renders identically in a test recorder and in ImGui.

## Easter egg: the first-launch store

`whale_facet_demo` ships a joke paywall as its first-run surface, because every
engine deserves a fake free tier:

- **FREE - .00 / forever**: a list of `[LOCKED]` premium features (Strata,
  Glint, Umbra, Lux, Rivet, Lamina, Ember, Trellis / Keystone) and a note that
  the rest runs on a 'lite' pipeline. Nothing is locked.
- **ULTRA (LIFETIME)**: a `SALE - 100% OFF` badge, a list price of \.00001,
  a final price of \.00, and a button that charges nothing.

Run it on demand with `--paywall` (the modal also appears by itself on the
first launch, and it is not dismissible: you must pick a plan). The choice is
remembered in `.whale/facet_store.json` (a two-line marker), and later
launches show a one-line toast instead of the modal. The demo logs which plan
was chosen; `charged_usd` stays 0 either way. Evidence:
`docs/screenshots/facet-paywall.png` (modal) and the relaunch toast (free and
ultra variants).
