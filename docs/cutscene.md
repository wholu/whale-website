---
title: "Cutscenes (video playback)"
---
# Cutscenes (video playback)

Whale plays cutscenes from a `.whalecine` container: an ordered run of encoded
stills (JPEG or PNG) plus an optional 16-bit PCM WAV track. This covers the
three things a shipping game actually needs video for - a publisher splash, an
intro, and credits - without adding a video codec dependency.

- Format and validation: `engine/asset/include/whale/asset/Cutscene.h`
- Playback clock, skip and fade: `engine/game/include/whale/game/CutscenePlayer.h`
- Packing tool: `tools/cine` (`whale_cine`)
- Audio decode: `engine/asset/include/whale/asset/Wav.h`

## Why stills instead of H.264

An H.264/AV1 decoder is a multi-megabyte dependency with its own threading and
error model, and every shipped build has to carry it or re-encode every cutscene.
A still sequence:

- reuses the decoder the texture pipeline already ships (`stb_image`), so a
  cutscene cannot be the reason a platform build fails;
- starts at any frame, so a seek is free and a corrupt frame costs one frame;
- needs no threading model, no reference-frame state, and no legal review of a
  patent pool.

The cost is size: expect 2-3x an H.264 file at the same quality. For a 30-second
intro at 1080p24 that is tens of megabytes, which is acceptable for a PC release
and is a content decision, not an engine limit. If a project needs better
compression it replaces the *frame codec*; the container, the player and the
packing tool stay unchanged.

## Packing

```sh
# 24 fps sequence straight out of a compositor, with its audio track
whale_cine pack --fps 24 --audio shot.wav --frames shot/*.png -o intro.whalecine

# exact rational rates and an explicit size (defaults to the first frame's size)
whale_cine pack --fps 24000/1001 --size 1920x1080 --frames a.png b.png -o intro.whalecine

# inspect and verify
whale_cine info intro.whalecine
whale_cine verify intro.whalecine    # decodes every frame and checks its size
```

`verify` is the gate to run in CI: it decodes the whole sequence and fails on a
frame that does not match the declared dimensions.

## Playing

```cpp
game::CutscenePlayer cutscene;
std::string error;
if (cutscene.open("content/intro.whalecine", &error)) {
    cutscene.start();
}
// every frame:
if (cutscene.active()) {
    cutscene.update(delta_seconds);       // true on the frame it ends
    const asset::Image* frame = cutscene.image(&error);   // RGBA8, decoded once
    // draw `frame` with cutscene.alpha() as the fade multiplier
}
```

`--intro <path>` in `whale_game` plays a cutscene before the first gameplay tick:
it pauses the world, draws the frames fullscreen through the UI layer, starts the
authored audio on the music bus, and ends on Esc, Space or a click.

## Format

```
header (64 bytes, little-endian)
   0  magic[8]      'WHLCINE1'
   8  u16 major = 1
  10  u16 minor = 0
  12  u32 frame_count
  16  u32 fps_num
  20  u32 fps_den          never 0
  24  u32 width
  28  u32 height
  32  u32 flags            bit 0 = audio track present
  36  u32 reserved
  40  u64 index_offset
  48  u64 audio_offset     0 when there is no track
  56  u64 audio_size       0 when there is no track

frame payloads             back to back, no padding
frame index                frame_count x { u32 offset, u32 size }, absolute offsets
audio track                raw WAV file bytes
```

Reader limits, all enforced before anything is allocated: `frame_count <= 2^20`,
dimensions `<= 16384`, `fps_num <= 1000`, per-frame payload `<= 64 MiB`, whole
container `<= 4 GiB` (the index stores 32-bit offsets). A frame whose byte range
falls outside the payload region - inside the header, the index or the audio
track - is rejected, so a crafted index cannot make the decoder read its own
bookkeeping.

Audio must be 16-bit PCM. The decoder walks the chunk list rather than assuming
the canonical 44-byte layout, so a `LIST`/`INFO` chunk from a DAW is fine, and a
float or ADPCM track fails with a message naming the format instead of being
reinterpreted as samples.

## Verification

`tests/unit/asset/test_cutscene.cpp` covers the container (round trip, frame
timing and clamping, per-frame pixel decode, audio preservation, bad magic,
truncation, a header lying about its frame count, an index pointing outside the
payload region, file write/read), the WAV reader (16-bit PCM normalisation,
chunk walking, compressed/8-bit/truncated/empty rejection), and the player
(idle/playing/paused/finished states, one-shot completion, frame caching, skip,
fade in and out, `hold_last_frame`, closed-player safety).
