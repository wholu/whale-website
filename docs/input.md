---
title: "Input and action mapping"
---
# Input and action mapping

`engine/input` turns raw keyboard, mouse, and gamepad state into named actions.
It is deliberately renderer-free: the library links only `whale_core`, so
headless tools and unit tests can evaluate bindings without SDL, Vulkan, or a
window.

```
core <- input <- platform
```

`whale_platform` is the only place that knows about SDL. `platform::Window` keeps
its existing key/capture API and, when given an `input::InputSystem`, translates
SDL events and gamepad state into it.

## Quick start

```cpp
#include "whale/input/ActionMap.h"
#include "whale/input/InputSystem.h"
#include "whale/platform/Window.h"

input::ActionMap map;
map.install_defaults();

input::InputSystem input(&map);

// once per frame
if (!window.poll_events(&input)) {   // calls input.begin_frame() internally
    break;
}
input.update(frame_dt);

Vec2 move = input.action_axis("Move");
if (input.action_pressed("Jump")) {
    // start a jump
}
if (input.consume_press("Jump")) {
    // a UI layer claimed this press first
}
```

Without a window (tests, tools, replay):

```cpp
input.begin_frame();
input.set_key(input::Key::W, true);
input.set_mouse_button(input::MouseButton::Left, true);
input.add_mouse_delta(12.0f, -4.0f);
input.set_gamepad_connected(0, true);
input.set_gamepad_button(0, input::GamepadButton::South, true);
input.set_gamepad_axis(0, input::GamepadAxis::LeftX, 0.5f);
input.update(dt);
```

## Frame protocol and ordering

1. `begin_frame()` clears relative mouse motion, wheel deltas, action events,
   and the one-frame `pressed` / `released` / `repeated` / `consumed` flags.
   Held device state and action `down` survive.
2. The backend pushes state (or the caller calls the setters directly). Events
   may arrive in any order before `update`.
3. `update(dt)` evaluates every action, applies edge detection, updates repeat
   timers, and appends `ActionEvent`s.
4. Gameplay and UI query or consume actions for the rest of the frame.

`platform::Window::poll_events(&input)` performs step 1, drains SDL events,
polls every open gamepad, and feeds the input system. Call `input.update(dt)`
after polling. Calling `begin_frame()` yourself before `poll_events` is
harmless; the second call only clears already-cleared frame data.

`update` also calls `begin_frame` if the caller forgot it. That makes the first
update safe, but deltas pushed before an explicit `begin_frame` are discarded;
always call `begin_frame` before feeding a frame.

## Actions

An `ActionDef` has a name, a kind, and an ordered list of bindings.

| Kind | Result |
|---|---|
| `Button` | `value` is the strongest binding in `[0,1]`; `down` when `value >= press_threshold` (default 0.5). |
| `Axis1D` | Sum of signed contributions, clamped to `[-1,1]`, deadzoned, smoothed. |
| `Axis2D` | Sum of per-component contributions, optional unit-length normalization, deadzone, smoothing. The `value` is the resulting magnitude. |

An action can have several bindings; they are ORed. This is how `Jump` accepts
Space and a gamepad face button at the same time.

### Sources

`InputSource` identifies one physical input:

```
Key, MouseButton, MouseX, MouseY, MouseWheel, GamepadButton, GamepadAxis
```

Each has a `scale`, which supports inversion and sensitivity:

```cpp
InputSource back = InputSource::key(Key::S, -1.0f);
```

Mouse X/Y sources report relative motion accumulated since `begin_frame()`.
They are not normalized, so a scale such as `0.08` is typical for look input.
`MouseWheel` reports the frame's scroll amount.

Gamepad sticks are `[-1,1]` with up/right positive; triggers are `[0,1]`. The
SDL backend inverts stick Y so a positive `LeftY` means "up/forward", matching
the WASD composite.

### Composite axes (WASD)

A 2D action is built from simple per-component bindings:

```cpp
ActionDef& move = *map.add_action("Move", ActionKind::Axis2D);
move.deadzone = AxisDeadzone{0.15f, 0.95f, false};
move.normalize = true;

InputSource forward = InputSource::key(Key::W);  forward.axis = 1;
InputSource back    = InputSource::key(Key::S, -1.0f); back.axis = 1;
InputSource right   = InputSource::key(Key::D);  right.axis = 0;
InputSource left    = InputSource::key(Key::A, -1.0f); left.axis = 0;

move.bind(forward).bind(back).bind(right).bind(left);
move.bind_axis(GamepadAxis::LeftX, 0);
move.bind_axis(GamepadAxis::LeftY, 1);
```

`axis = 0` targets X, `axis = 1` targets Y. Diagonal keyboard input is
normalized to unit length when `normalize` is enabled, so W+D does not move
faster than W. Set `normalize = false` for relative mouse look, and set
`deadzone_enabled = false` when the values are already scaled deltas rather
than a normalized stick.

### Chords

A chord requires every part to be active. The resulting strength is the weakest
part times the chord scale.

```cpp
map.add_action("QuickSave")->bind_chord(
    {InputSource::key(Key::S)},
    modifier_mask(ModifierCtrl));
```

This is separate from an action modifier mask because modifiers are keyboard
state that can be changed without rebinding the physical key.

### Modifiers

`Modifier` bits cover both sides of Shift, Ctrl, Alt, and Super. Combined masks
accept either side:

```cpp
binding.modifiers = modifier_mask(ModifierCtrl) | modifier_mask(ModifierShift);
```

`ModifierLeftShift` alone requires the left key; `ModifierShift` accepts either
left or right. Modifier matching happens at evaluation time, so pressing Ctrl
while S is already held can create a `pressed` edge for a Ctrl+S binding.

## Deadzones and smoothing

`AxisDeadzone` uses an inner/outer remap:

- magnitude `<= inner` becomes zero;
- `[inner, outer]` is remapped to `[0,1]` with its sign/direction preserved;
- magnitude `>= outer` becomes full scale.

For 2D actions the default curve is radial: direction is preserved and the
vector length is remapped. `per_axis = true` applies the 1D curve to X and Y
independently, which is useful for square-gate sticks. Set
`deadzone_enabled = false` to bypass the curve for pre-scaled mouse deltas.

Smoothing uses a frame-rate independent exponential filter:

```
alpha = 1 - exp(-dt / tau)
value += (target - value) * alpha
```

`tau <= 0` disables smoothing. The first evaluated frame snaps to the target so
a fresh action does not ramp in from zero. Edge detection always uses the raw
deadzoned value, not the smoothed output; this keeps button presses immediate.

## Edges, repeat, and consumption

`ActionState` exposes:

- `down`, `pressed`, `released`;
- `held_time`;
- `value`, `axis`, and the raw (pre-smoothing) `raw_value` / `raw_axis`;
- `repeated` and cumulative `repeat_count` for the current hold;
- `consumed`.

`RepeatPolicy` fires repeats while a button-like action stays down:

```cpp
action.repeat = RepeatPolicy{true, /*initial_delay*/ 0.35f, /*interval*/ 0.08f};
```

The initial press arrives as `pressed`; repeats only set `repeated` and advance
`repeat_count`. Releasing clears both. An interval of zero disables repeats even
when `enabled` is true.

Consumption is frame-local and lets an overlay take priority over gameplay:

```cpp
if (input.consume_press("Pause")) {
    open_menu();
}
```

`consume_press`, `consume_release`, `consume_action`, and `consume_event` mark
the corresponding state/event. All flags reset on the next `begin_frame()`.

`InputSystem::events()` returns `ActionEvent { action index, type, value, axis,
consumed }`. Events use action indices; `action_name(index)` maps back to the
stable action name.

## Default bindings

`ActionMap::install_defaults()` installs:

| Action | Kind | Bindings |
|---|---|---|
| `Move` | Axis2D | WASD, arrows, left stick, D-pad |
| `Look` | Axis2D | mouse X/Y, right stick |
| `Jump` | Button | Space, gamepad South |
| `Sprint` | Button | Left/Right Shift, gamepad left shoulder |
| `Fire` | Button | mouse left, right trigger |
| `AltFire` | Button | mouse right, left trigger |
| `Interact` | Button | E, gamepad West |
| `Pause` | Button | Escape, gamepad Start |
| `Submit` | Button | Enter, gamepad South |
| `Cancel` | Button | Escape, gamepad East |
| `Screenshot` | Button | Ctrl+Shift+S chord |

Projects can add or replace actions; nothing in the engine assumes these names.

## Runtime rebinding

`ActionMap` supports mutation while an `InputSystem` references it:

```cpp
map.set_binding("Jump", 0, InputSource::key(Key::Z));
map.add_binding("Jump", InputSource::mouse_button(MouseButton::Right));
map.swap_bindings("Jump", 0, 1);
map.remove_binding("Jump", 1);
map.clear_bindings("Jump");
```

Values are re-read every update, so rebinding takes effect on the next frame. If
the action count changes, per-action state is rebuilt; a removed/re-added action
starts with a clean edge state.

## Serialization

`ActionMap::serialize` writes a versioned little-endian binary blob to
`std::vector<u8>`. `save_to_file` / `load_from_file` wrap file I/O. The blob is:

```
u32 magic "EPNI" (0x494E5045)
u16 version (1)
u16 action count
per action:
  u16 name length, name bytes
  u8  kind (Button=0, Axis1D=1, Axis2D=2)
  f32 press threshold
  f32 deadzone inner
  f32 deadzone outer
  u8  flags: bit0 per-axis, bit1 normalize, bit2 repeat, bit3 deadzone enabled
  f32 smoothing tau
  f32 repeat initial delay
  f32 repeat interval
  u16 binding count
    per binding: u8 kind, u16 code, f32 scale, u8 axis, u8 modifiers
  u16 chord count
    per chord: u8 modifiers, u8 axis, f32 scale, u16 part count
      per part: u8 kind, u16 code, f32 scale, u8 axis, u8 reserved
```

Deserialization validates magic, version, every length, enum range, and float
finiteness before touching the map. On failure the map is unchanged and an
optional error string is written. Trailing bytes are rejected. The format is
stable within a version; bump `ActionMap::kVersion` for layout changes.

Action order is insertion order and is preserved, so re-serializing an
unchanged map produces byte-identical output.

## Backend details

### Keyboard and mouse

`platform::Key` is now an alias of `input::Key`, which covers letters, digits,
F1-F12, arrows, modifiers, punctuation, numpad keys, and the common navigation
keys. Existing sample code using `platform::Key::W` still compiles.

`Window::poll_events(&input)` maps SDL keycodes and mouse buttons, feeds relative
motion and wheel deltas, and releases all held state on focus loss. The legacy
`key_down`, `mouse_delta`, and capture API are unchanged.

### Gamepad

`Window` initializes SDL's gamepad subsystem, reconciles `SDL_GetGamepads`
against its eight slot table every poll, opens/closes devices on hot-plug, and
polls standard SDL3 gamepad buttons and axes. Each poll updates slot
`connected` state in the input system. Sticks and triggers are normalized;
stick Y is inverted for up-positive movement. Slot assignment is stable while a
pad stays connected, and a removed pad immediately zeroes its state.

`InputSystem::set_gamepad_index(slot)` selects which slot actions read. The
default is slot 0; use `first_connected_gamepad()` or assign players explicitly.
The backend can be driven by any source, so tests use the `set_gamepad_*`
methods directly.

**Hardware status:** the SDL3 gamepad path compiles and links, and its slot,
hot-plug, button, axis, trigger, and deadzone behavior is covered by mock tests.
No physical gamepad was available during M11 validation, so real-device
connectivity, mapping labels, and rumble remain unverified. Keyboard and mouse
paths were exercised by the unit tests and the `whale_input` sample.

## ECS integration

M11 does not add an ECS component. Keeping input as a core-level service avoids a
scene dependency and lets gameplay decide how to represent intent. A typical
system reads `InputSystem` and writes its own `PlayerInputComponent`, which
keeps the ECS renderer-free. The sample and tests show the intended flow:
poll/update input, query actions, then apply gameplay logic.

## Sample and tests

```sh
./build/windows-x64/bin/whale_input --scripted --frames 130
./build/windows-x64/bin/whale_input --frames 300 --save bindings.bin
./build/windows-x64/bin/whale_input --load bindings.bin
```

`--scripted` runs without a window and exercises movement composites, buttons,
mouse look, a gamepad connect/axis/button/remove sequence, and a modifier chord.
Window mode prints press/release/repeat events and the active axes.

Tests cover:

- key/device name round-trips and modifier matching;
- button edges and multi-binding OR;
- WASD composite axes and diagonal normalization;
- radial/per-axis deadzone math and smoothing;
- chords, modifiers, repeat policy, and consumption;
- runtime rebinding;
- mock gamepad hot-plug and slot switching;
- binary round-trip, corrupt data rejection, and file I/O;
- default action installation.

Run them with:

```sh
cmake --preset windows-x64
cmake --build --preset windows-x64
ctest --preset windows-x64
```
