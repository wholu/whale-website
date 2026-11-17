---
title: "Strata HZB extent resize"
---
# Strata HZB extent resize

Status: implemented.

The Strata HZB pyramid was allocated once for the startup device extent. A
window that grew past that extent made `StrataHzbPass::record()` reject every
frame (`width > max_width_`); the current-frame repair pass also stayed off, so
HZB occlusion silently remained disabled until restart. The cullers cached
`buffer_for_slot()` pointers in their descriptor sets, so a resize could not
simply reallocate the pass buffers.

## 1. What changed

| Piece | Path | Change |
|---|---|---|
| HZB pass | `engine/renderer/strata/StrataHzbPass.h/.cpp` | Atomic generation reallocation, history reset, retired-generation list drained through `Device::frame_completed()` |
| Culler | `engine/renderer/strata/StrataCuller.h/.cpp` | `set_hzb_buffers()` builds a new descriptor ring; old rings retire until their last submission completes |
| Sample | `samples/pbr/main.cpp` | Rebuilds the HZB ring at `FrameGraph::scene_width()/height` and rebinds every culler; headless output target follows the device extent; `--resize-stress` also drives a headless capture; repair-ready flag moved out of the graph-builder stack frame |
| Tests | `tests/unit/renderer/test_strata_hzb.cpp` | Grow/shrink/aspect resize at 2 and 3 frames in flight; first-frame-off/second-frame-on; repair resumes |
| HZB doc | `docs/strata-hzb.md` | Resize lifecycle, fallback table, tests and follow-up |

## 2. Lifecycle

### 2.1 Allocation and resize

`StrataHzbPass::create()` and `resize()` share `allocate_slots()`
(`StrataHzbPass.cpp:120`). It computes the mip chain for the full scene extent,
allocates every slot buffer and descriptor set into temporaries, and only then
commits them. A failed allocation leaves the previous generation live, so a
transient out-of-memory does not leave a half-sized ring behind.

`resize()` is a no-op for the same extent. It is called from the sample's graph
build (`samples/pbr/main.cpp:6078` region), immediately after the new
`scene_width`/`scene_height` are known and before any pass records. The graph
build already waits for the previous graph before replacing it, so the
descriptor-ring swap happens at a frame boundary.

### 2.2 History reset and re-enable

Every successful allocation resets all history slots. For `R` frames in flight,
frame `N` culls against the slot built by frame `N - 1`:

| Frame after resize | Main cull | Build | Repair |
|---|---|---|---|
| first (`N`) | `ready_for_cull()` sees an empty history slot -> unfiltered cut | writes slot `N % R` at the new extent | follows the build, still against the new extent |
| second (`N + 1`) | reads the pyramid frame `N` built -> occlusion on | writes slot `(N+1) % R` | normal |

The exact extent is part of the gate (`StrataHzbPass::ready_for_cull`), so a
pyramid built at 1280x720 is never sampled by a 1600x900 frame even if the frame
index happens to line up.

### 2.3 Retiring old generations

A resize must not destroy buffers a queued frame is still reading. The old
generation moves to `retired_` with `after_frame = device.frame_index() +
device.frames_in_flight()` (`StrataHzbPass.cpp:170` region). `record()` calls
`collect_retired()` every frame, which frees generations whose
`Device::frame_completed(after_frame)` is true. No queue wait is added in steady
state; a resize is the only allocation and it is bounded by the number of
outstanding generations.

If the pass is never recorded after a resize, `collect_retired()` is public so a
caller can still drain it; the destructor frees everything before the device is
destroyed.

### 2.4 Culler rebinding

`StrataCuller` keeps one descriptor set per frame slot and per mode (main/repair).
`set_hzb_buffers()` (`StrataCuller.cpp:176`) validates the span, creates a fresh
descriptor ring, and only then commits it. The old ring goes to
`retired_descriptors_` and is freed with the same completion rule, so an
in-flight main or repair dispatch never observes a rewritten binding. If the
descriptor pool cannot satisfy the fresh ring, the method logs and rebinds the
existing sets in place so the culler can never point at buffers the pass has
retired.

The sample passes the new ring in slot order after `StrataHzbPass::resize()`
succeeds and logs the generation (`samples/pbr/main.cpp:6122` region). The
`HZB occlusion active` log now keys on extent rather than a one-shot boolean, so
the re-enable after a resize is visible in the log.

### 2.5 Graph callback lifetime

`strata_repair_ready` used to be a local of the graph builder. The build and
repair callbacks are stored in the graph and run after the builder returns, so
they were reading a dead stack slot. It happened to hold `true` before this
change; the extra resize locals changed the stack layout and made the repair
callback early-out, which left the repair indirect count uninitialised. The
flag now lives in the frame scope (`samples/pbr/main.cpp:6044` region) and is
written by the build callback before the repair callback runs. This is part of
the resize fix because every graph rebuild re-registers both callbacks.

### 2.6 Headless capture

Headless frames write into a persistent offscreen target created at startup.
`build_graph()` now recreates that target when the device extent changes, under
the same wait that protects graph replacement. `--resize-stress` drives
`Device::resize()` directly in headless mode, so the resize path is testable and
capturable without a visible window.

## 3. Tests

`tests/unit/renderer/test_strata_hzb.cpp`:

| Test | Assertion |
|---|---|
| `strata_hzb_resize_reallocates_ring_and_rebinds_cullers` | For 2 and 3 frames in flight: grow 32x24 -> 64x48 -> 48x32, generation increments, every slot pointer is replaced, history is reset, an over-extent record is rejected, `set_hzb_buffers()` changes every culler slot pointer to the new ring, and retired generations drain |
| `strata_hzb_resize_resets_history_and_repair_resumes` | A 64x64 record against a 32x32 startup ring returns false (R2 reproduction). After resize, `ready_for_cull()` is false on the first frame; after the build the next frame is ready; main cull rejects A/C, repair restores only A at the new extent |

The existing CPU tests still pin the pyramid math, view gate and repair
set-exactness; the existing GPU tests still pin build/cull/repair parity.

## 4. Validation smoke

Commands are run from the worktree with the shared build lock. The sample
runs use `--validation`; each log is searched for `VUID-`, `[vulkan]` and
`[error]`.

| Case | Summary | Exit | VUID | `[vulkan]` | `[error]` |
|---|---|---|---:|---:|---:|
| headless, 2 frames in flight | `--courtyard --strata --strata-hzb --deferred --headless --deterministic --width 1280 --height 720 --frames 33 --resize-stress --validation` | 0 | 0 | 0 | 0 |
| headless, 3 frames in flight | same, `--width 640 --height 360 --frames-in-flight 3` | 0 | 0 | 0 | 0 |
| windowed | same as the first case without `--headless`/`--deterministic` | 0 | 0 | 0 | 0 |

The headless 2-frame log shows the full lifecycle:

```text
HZB occlusion active: 10 levels over 1280x720, mip 0 640x360 (half-res mip 0)
resize stress at frame 30: 960x540
headless output resized to 960x540
HZB pyramid resized 1280x720 -> 960x540 (mip 0 480x270, 9 levels);
    history reset, 4 culler(s) rebound (generation 2)
HZB occlusion active: 9 levels over 960x540, mip 0 480x270 (half-res mip 0)
rendered 33 frames
```

The first frame after the resize is unfiltered (the `active` line for 960x540
appears on the second frame after the reallocation), the culler rebind reports
all four cullers, and the repair pass logs `repair cull recorded 4 culler(s)`
on the normal frames. The 3-frame run repeats the same transitions with the
third history slot present.

Tests:

```text
build\windows-x64\bin\whale_tests.exe --filter strata
    -> 30 test(s) executed, 0 failure(s)
build\windows-x64\bin\whale_tests.exe --filter frames_in_flight
    -> 6 test(s) executed, 0 failure(s)
```

Both suites create real Vulkan devices with validation enabled and run the new
resize tests at 2 and 3 frames in flight.

## 5. Capture

`docs/screenshots/strata-hzb-resize.png`, 960x540, captured on the second frame
after the resize:

```text
whale_pbr --courtyard --strata --strata-hzb --deferred --headless --deterministic
        --width 1280 --height 720 --frames 33 --resize-stress --validation
        --dump-frame docs/screenshots/strata-hzb-resize.png
```

Frame 30 triggers the stress resize, frame 31 reallocates the HZB ring
(1280x720 -> 960x540), and frame 32 is the second frame after the change, so
occlusion is active again at the new extent. The courtyard camera is static.

Parity: the same frame was rendered without a resize at the final extent:

```text
whale_pbr --courtyard --strata --strata-hzb --deferred --headless --deterministic
        --width 960 --height 540 --frames 33 --validation
        --dump-frame <temp>/hzb_parity_960x540.png
```

Both images are 651,674 bytes and SHA-256
`E54ECC62112B2D0CBE815AA744FDB494E94536376744772BCA47E75BCDAE6754`,
i.e. pixel-identical. The resize path does not perturb the final frame.

![Strata HZB after resize](screenshots/strata-hzb-resize.png)

## 6. Resources read (read-only, main checkout)

No reference code, shader text, identifiers, or layouts were copied. The
following public/contract references informed the lifecycle design:

| Path | What was used |
|---|---|
| `resources/UnrealEngine/Engine/Shaders/Private/Nanite/NaniteHZBCull.ush` | Mip-level selection and the hard-coded half-resolution mip 0 contract (`:97-99`); no resize or ownership code exists there |
| `resources/UnrealEngine/Engine/Shaders/Private/HZB.ush` | HZB texture/viewport sizing and `bIsHZBValid` validity flag as the "history exists for this extent" idea (`:13-36`) |
| `resources/UnrealEngine/Engine/Shaders/Private/HZBTracing.ush` | Half-resolution mip 0 traversal contract (`:7`); no ownership/lifetime code |
| `resources/WickedEngine/WickedEngine/shaders` | Path search only; no cluster HZB occlusion shader found |
| `resources/godot/servers/rendering/renderer_rd` | Path search only; `canvas_occlusion.glsl` is 2D canvas occlusion, not a cluster depth pyramid |
| `docs/design/clean-room-policy.md` | Two-room rule, no copied names/code, provenance requirement |
| `docs/design/naming.md` | Strata/HZB naming; no new public feature name was introduced |
| `docs/frames-in-flight.md` | Per-slot ownership and fence-retirement contract; retired generations use `Device::frame_completed()` rather than a queue wait |

The lifecycle itself follows the existing engine pattern in
`engine/renderer/src/AssetUpload.cpp:227-235` (drop-frame retirement) and the
TAA/Rivet graph replacement rule (`Device::wait_idle()` before replacing a
graph-owned resource). It does not depend on reference engine implementation.

## 7. Risks and follow-ups

1. **Descriptor pool churn.** Each resize allocates `2 * R` fresh culler
   descriptor sets and `R` pass sets. Resizes are rare; `--resize-stress`
   alternates every 30 frames and stays within the pool. A pathological
   per-frame resize would grow the retire list until frames complete.
2. **Fallback rebind.** If the descriptor pool is exhausted, the culler falls
   back to an in-place rebind. That path is only safe when the caller is at a
   frame boundary; the sample satisfies this because `build_graph()` waits for
   the previous graph. It is logged as an error so it does not pass silently.
3. **Retired-generation pooling.** A resize keeps the previous ring until its
   submission retires (at most `frames_in_flight` generations). A size-bucketed
   pool would remove the alloc/free on an alternating extent; recorded in
   `docs/strata-hzb.md` follow-ups.
4. **Headless resize target.** The offscreen target is recreated at graph-build
   time. A future renderer that owns its own output target should follow the
   same extent check instead of relying on the sample.
