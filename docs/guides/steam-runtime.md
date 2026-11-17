---
title: "Steam runtime and Steam Deck notes"
---
# Steam runtime and Steam Deck notes

This covers the P5 scope: what to upload, how the Linux runtime affects
libraries/audio/display, and the macOS side. It assumes the artifact from
`docs/guides/linux-macos-packaging.md`. Steamworks partner access and `steamcmd`
credentials are outside the repository.

## 1. Linux upload

Depots receive the **contents** of `whale-<version>-linux-x86_64/`, not the
tarball:

```
whale_game          whale_editor
assets/  shaders/  cooked/
whale.sh
LICENSE  THIRD_PARTY_NOTICES.txt
```

Set the launch option to:

```
./whale.sh %command%
```

`whale.sh` resolves its own directory and `exec`s `whale_game`, so the working
directory Steam uses (which may be the depot root or the user's home) does not
affect `assets/`/`shaders/` resolution. Arguments such as `-windowed` or
`--frames` pass through unchanged. Do not use `%command%` alone unless the
executable is at the depot root and you accept Steam's working directory.

`steam_appid.txt` is a local-development aid. Do not ship it; a shipped file
makes the process think it is app 480 and breaks the overlay/ownership checks.

## 2. Steam Linux Runtime

Ship against the **Steam Linux Runtime 3.0 (sniper)** container. It is the
supported baseline for native Linux titles on SteamOS/Deck and modern desktops,
and it supplies the graphics/audio client libraries and the loader environment
the client expects. In the Steamworks launch options choose the runtime
explicitly; do not rely on the "legacy runtime" for new titles.

Consequences:

* **Do not** set `LD_LIBRARY_PATH`, `LD_PRELOAD`, or point at host Mesa/Vulkan
  libraries in `whale.sh`. The runtime container owns those paths, and
  overriding them is the usual cause of "works on my distro, fails on Deck".
* Bundle only what the runtime does not provide: the game binary and data.
  SDL3 and miniaudio are static, so there are no engine `.so` files to ship.
  The C++ runtime (`libstdc++`) comes from the container.
* The Vulkan loader and ICD come from the runtime/host. A Steam Deck uses its
  own AMD driver; a desktop uses the host driver. Keep `libvulkan1` as a
  package dependency for non-Steam tarballs, but do not ship a loader.
* The runtime sets `VK_ICD_FILENAMES`/`VK_DRIVER_FILES` and Mesa's shader
  cache. Do not redirect `MESA_SHADER_CACHE_DIR`; the client manages cache
  invalidation and Deck's shader pre-caching.
* Audio is PulseAudio inside the container (PipeWire's pulse server on modern
  desktops). `WHALE_AUDIO_BACKEND=pulseaudio` is the expected choice; ALSA and
  JACK are fallbacks for desktops. The null fallback keeps the game ticking if
  no endpoint is exposed, which is correct for a Deck in desktop mode without
  audio configured, but not a substitute for testing sound on hardware.
* Display is Wayland when the session is a Wayland compositor (Deck game mode
  uses a gamescope/Wayland path) and X11 otherwise. Do not force
  `SDL_VIDEODRIVER` in the depot. If a user reports a compositor bug, ask for
  `SDL_VIDEODRIVER=x11` as a diagnostic, not a default.

Validate on a Deck or a machine with the runtime installed:

```sh
# From a Steam launch option or a shell inside the runtime
./whale.sh --frames 120 --no-validation
```

Check the log for `display backend: x11|wayland`, a real audio backend, no
`VUID-` lines, and that the overlay opens. Add a second run with
`--headless --frames 120` to prove content loads even if the compositor is
unhappy.

### Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `error while loading shared libraries: libX11.so.6` | built against host-only libs, runtime mismatch | rebuild in the oldest supported environment; do not copy host libs into the depot |
| Black window / no surface | forced `SDL_VIDEODRIVER` or a host Mesa override in the launcher | remove overrides; let the runtime choose |
| No audio but the game runs | no Pulse socket in the container | verify the runtime is selected; keep the null fallback for diagnostics |
| Overlay missing | `steam_appid.txt` shipped or non-Steam launch | remove the file, launch through the client |
| Fonts/IME broken | bundled fontconfig cache or a mismatched `libfontconfig` | don't ship fontconfig; use the runtime's |

## 3. Windows (for contrast)

Windows depots use the portable ZIP layout, launch option `whale_game.exe
%command%`, and need the VC++ runtime (or a static CRT build). Vulkan comes
from the driver. P5 does not implement MSIX/Inno; see `release.md`.

## 4. macOS on Steam

Upload the **notarized** zip from `scripts/notarize-macos.sh`, containing
`whale.app` at the archive root. Steam extracts it into the library and
launches the bundle; Gatekeeper must accept it on a machine that never saw the
build host, so ad-hoc signatures are not shippable. Keep the ticket stapled —
re-zipping with a plain zip writer drops it.

macOS Steam does not use the Linux runtime container. MoltenVK and the Vulkan
loader must be embedded in `Contents/Frameworks` (see the packaging guide), and
Finder launch does not inherit `VK_ICD_FILENAMES`; **gap**: add `LSEnvironment`
or ship a launcher before relying on drag-and-drop distribution.

## 5. Rollback

Steam depots are immutable per build id: publish a new build, never overwrite a
live one. Keep the previous build and its cooked tree; if it is bad, set the
default branch back to the previous build and publish a hotfix. If a cooked
format major changed, roll code and content back together (see `release.md`
§7). Shader cache entries for a reverted build are harmless; Mesa discards
mismatched pipelines.

## See also

`docs/guides/linux-macos-packaging.md`, `docs/guides/release.md`,
`docs/hardware-matrix.md`, Valve's Steam Linux Runtime documentation (external),
`resources/godot/platform/linuxbsd/{display_server_wayland.cpp,display_server_x11.cpp,os_linuxbsd.cpp}`.
