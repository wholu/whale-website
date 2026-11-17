---
title: "Platform services (achievements, stats, analytics)"
---
# Platform services (achievements, stats, analytics)

Gameplay never talks to a store SDK directly. It calls `platform::IServices`, and
the build installs a backend: the local JSON one that ships here, or a Steam /
EOS adapter outside this repository. Same seam pattern as the console adapter.

- Interface, catalog and reference logic: `engine/platform/include/whale/platform/Achievements.h`
- Desktop backend: `engine/game/include/whale/game/LocalServices.h`
- Manifest loader and built-in catalog: `engine/game/include/whale/game/ServicesSetup.h`

## Using it from gameplay

```cpp
// Unlock. Ok means it was new; AlreadyUnlocked is not an error and is what you
// check before showing a toast.
if (services->unlock("first_jump") == platform::ServicesStatus::Ok) { /* toast */ }

// Stats are typed by the catalog: writing an int into a float stat fails loudly
// instead of corrupting the value.
services->set_stat_int("jumps", 12);
services->add_stat_int("sessions", 1);       // saturating, never wraps
services->set_stat_float("distance_metres", 412.5);

// Analytics. Buffered until flush() so a frame never does IO.
services->event("level_complete", 3.0, "courtyard");
services->flush();
```

`whale_game` wires this already: `--services <path>` chooses the progress file
(default `saves/services.json`), `--services-catalog <path>` chooses the manifest
(default: built-in catalog), F5-free automatic flush at exit, and the HUD shows
`achievements N/M` plus a toast on each new unlock.

## What the seam guarantees

| Rule | Why |
|---|---|
| Unlocking an id outside the catalog fails with `UnknownId` | A typo must surface in development, not ship as an achievement that never appears on the store page |
| Ids are `[A-Za-z0-9_.-]`, at most 64 chars | Ids end up in JSON, file names and vendor APIs; bounding them avoids quoting and buffer bugs downstream |
| Stats are typed (`int`/`float`) and writes are type-checked | A float in an int counter is a silent, unfixable-once-shipped data error |
| Non-finite floats are refused | NaN reaching a vendor SDK is undefined in some of them, and never meaningful |
| Integer adds saturate | A wrapped counter shows a negative total to the player |
| Event buffer is capped at 512 and reports `Full` | A caller that never flushes must not grow memory without bound |
| `restore_*` never revokes an unlock and ignores retired ids | Loading an older state must not take progress away, and a manifest may legitimately drop an achievement |
| `NullServices` succeeds at everything and remembers nothing | Gameplay flow must not depend on a backend existing |

## Manifest format

```json
{
  "achievements": [
    { "id": "first_jump", "name": "Up We Go", "description": "Jump once.", "hidden": false }
  ],
  "stats": [
    { "id": "jumps", "kind": "int", "default": 0 },
    { "id": "distance_metres", "kind": "float", "default": 0 }
  ]
}
```

Unknown keys are ignored, so a newer content pipeline can add fields without
breaking an older build. A manifest with an unknown `kind`, a duplicate id, or no
entries at all is rejected with a message and the game falls back to the built-in
catalog (logged as a warning) rather than launching with a half-loaded catalog.

## What the local backend does not do

This is not a Steam substitute, and saying otherwise would be dishonest:

- **Nothing is verified.** The state file is plain JSON in the player's directory;
  a player can edit it to unlock everything.
- **No cloud sync, no cross-device progress, no server-side stats.**
- **No rich presence, no leaderboards, no timed/ratio achievements.** Steam has
  all four; they belong in the adapter, not the seam.
- **The unlock is local, so the store page and the achievement count do not see
  it.** Publishing on Steam requires the adapter.

What it does give a project now: gameplay code and the catalog are final, the
manifest is authored, progress survives restarts, and the tests cover the rules
the adapter will inherit (`tests/unit/platform/test_achievements.cpp`,
`tests/unit/game/test_local_services.cpp`).

## Writing a Steam adapter

Subclass `platform::MemoryServices` the way `LocalServices` does — that is the
whole pattern:

```cpp
class SteamServices final : public platform::MemoryServices {
public:
    using MemoryServices::MemoryServices;     // takes the same catalog
    const char* backend_name() const override { return "steam"; }

    ServicesStatus unlock(std::string_view id) override {
        const ServicesStatus status = MemoryServices::unlock(id);   // local truth
        if (status == ServicesStatus::Ok) {
            SteamUserStats()->SetAchievement(std::string(id).c_str());
        }
        if (status != ServicesStatus::UnknownId) {
            SteamUserStats()->StoreStats();                          // forward
        }
        return status;
    }
    // set_stat_* / event() forward the same way; flush() calls StoreStats().
};
```

Keep the base class's validation. An adapter that bypasses it re-opens every bug
the seam already closes, and the two backends then disagree about the same save.

Steam's API also needs a callback pump (`SteamAPI_RunCallbacks`) once per frame;
that lives in the adapter's own update, not in the seam.
