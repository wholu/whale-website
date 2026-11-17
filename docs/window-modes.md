---
title: "Window modes, DPI and HDR"
---
# Window modes, DPI and HDR

Shipping Windows builds need three things the engine originally lacked: a
borderless fullscreen path, a real exclusive fullscreen switch, and DPI-aware
rendering. All three now live in `whale::platform::Window` so the game, the
editor and the samples share one implementation.

## API

```cpp
platform::WindowDesc desc;
desc.mode = platform::WindowMode::Borderless;
desc.high_pixel_density = true;
window.create(desc);

window.set_mode(platform::WindowMode::ExclusiveFullscreen); // settings menu
window.set_resolution(1920, 1080, platform::WindowMode::ExclusiveFullscreen, 144.0f);
```

| Member | Meaning |
|---|---|
| `WindowMode` | `Windowed`, `Borderless`, `ExclusiveFullscreen` |
| `WindowDesc::mode` | Presentation mode at creation. Borderless is a creation flag on Windows because adding/removing the border after creation flickers and races the first present. |
| `WindowDesc::high_pixel_density` | Sets `SDL_WINDOW_HIGH_PIXEL_DENSITY` so the swapchain matches physical pixels. |
| `WindowDesc::refresh_rate` | Preferred rate for exclusive fullscreen; `0` = any rate the display offers. |
| `set_mode()` | Switches mode and signals exactly one pending resize, so the RHI rebuilds the swapchain. Exclusive failure degrades to borderless instead of leaving a stale windowed state. |
| `set_resolution()` | Re-picks the display mode even when the mode enum is unchanged. |
| `mode()`, `width()`, `height()` | Current presentation state. |
| `pixel_density()`, `display_scale()` | Physical pixels per logical point (1.0 = 100%, 1.5 = 150%). |
| `refresh_rate()`, `display_name()` | Live values; refreshed on `SDL_EVENT_WINDOW_DISPLAY_CHANGED`. |
| `hdr_active()`, `hdr_headroom()`, `sdr_white_level()` | HDR capability of the surface, refreshed on `SDL_EVENT_WINDOW_HDR_STATE_CHANGED`. |

## What the mode switch touches

- **Windowed**: decorated window at the remembered windowed size.
- **Borderless**: no decorations, positioned at the display origin, sized to the
  desktop mode. This is the default for shipping builds because it alt-tabs
  cleanly and never changes the display mode behind the user's back.
- **Exclusive fullscreen**: `SDL_GetClosestFullscreenDisplayMode` picks the
  nearest match to the requested size and rate, then the display mode is
  switched. A refusal (headless driver, unsupported mode) logs a warning and
  falls back to borderless.

Every switch ends with a resize read from `SDL_GetWindowSizeInPixels`, so
`consume_resize()` reports the true pixel size once and the renderer rebuilds
the swapchain against it.

## DPI

`high_pixel_density` makes the back buffer match physical pixels. Layout code
still uses logical points and multiplies by `display_scale()`, which is what the
editor viewport and the Facet UI already do. A window dragged to a 150% monitor
reports the new density through `pixel_density()` without recreating the window.

## HDR

SDL 3.4 reports HDR headroom; it does not create an HDR swapchain for you. The
window API exposes the state so the renderer can pick a PQ/`scRGB` swapchain
format and a ST2084 transfer function, and so a settings menu can grey out an
HDR toggle on an SDR display. Until the Vulkan swapchain requests
`VK_COLOR_SPACE_HDR10_ST2084_EXT` (see `docs/known-gaps.md`), `hdr_active()`
is a read-only capability probe: the engine tonemaps to SDR even when the
display has headroom.

## Verification

`tests/unit/platform/test_window_modes.cpp` runs on the SDL dummy driver in CI
and covers: mode name stability (settings files persist them), capability
queries on a non-created window, mode switching with exactly one resize signal
per change, the exclusive-to-borderless fallback, resolution changes, and
borderless-at-creation.
