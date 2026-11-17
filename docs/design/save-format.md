---
title: "Save format and slots"
---
# Save format and slots

Status: implemented.

## Slot layout

Each slot is a JSON document named `slot<N>.json` inside the platform save
directory. Sidecars share the stem:

| File | Meaning |
| --- | --- |
| `slot0.json` | current slot document |
| `slot0.json.bak` | previous known-good document, written before replacement |
| `slot0.json.tmp` | in-flight write; never loaded as a save |
| `slot0.json.corrupt` | quarantined primary that failed validation during recovery |

`WHALE_SAVE_DIR` redirects the save directory (tests and portable builds).
Otherwise:

| Platform | Save directory | Settings file |
| --- | --- | --- |
| Windows | `%APPDATA%\whale\saves` (fallback `%LOCALAPPDATA%`) | `%APPDATA%\whale\settings.json` |
| Linux | `$XDG_DATA_HOME/whale/saves`, else `$HOME/.local/share/whale/saves` | `$XDG_CONFIG_HOME/whale/settings.json`, else `$HOME/.config/whale/settings.json` |
| macOS | `~/Library/Application Support/whale/saves` | `~/Library/Application Support/whale/settings.json` |

When no environment variable resolves, both fall back to the relative
`saves` directory used by headless runs.

## Versions

| Version | Adds |
| --- | --- |
| 1 | `schema`, `tick_count`, `player.position`, `player.yaw`, `settings` |
| 2 | `play_time_seconds`, `world_seed` |
| 3 | `checkpoint`, `content_id`, and the `checksum` field |

`schema` is `whale.save/<version>` and `version` repeats the number. A
document with no `version`/`schema` (or `whale.save/1`) is treated as v1.
Unknown future versions and non-save schemas are rejected instead of being
silently coerced.

### Migration chain

Migration runs on the parsed document before fields are read:

1. v1 -> v2 derives `play_time_seconds = tick_count / 60` (the fixed step) and
   defaults `world_seed` to 0.
2. v2 -> v3 defaults `checkpoint` to `"start"` and `content_id` to empty.
3. v3 is current; saving always writes v3.

`SaveManager::load` rewrites a migrated slot at v3 immediately and keeps the
pre-migration file as `.bak`, so the migration runs once. `SaveLoadInfo`
reports `source_version`, `target_version`, and whether the checksum was
verified.

## Integrity and recovery

v3 documents carry a 32-bit FNV-1a checksum of the canonical payload (the
document without the `checksum` member, printed with no indentation). A parse
error, truncation, schema/version mismatch, or checksum mismatch makes the
primary unreadable.

Load order:

1. Parse the primary.
2. On failure, parse `slotN.json.bak`.
3. If the backup is valid, move the bad primary to `.corrupt`, promote the
   backup text into the primary, and return `Recovered`.
4. If no backup exists, return `Corrupt` and leave the primary untouched for
   diagnosis.

Writes go to `.tmp` first. When replacing an existing slot, the old document is
renamed to `.bak` before the temporary file is renamed into place. A crash can
therefore leave the old slot, the new slot, or both; it cannot leave a
partially written primary.

## Async writes

`AsyncSaveWriter` owns one worker thread and a FIFO queue. `SaveManager::
save_async` serializes the state on the caller thread and queues the text, so
the game thread never touches the disk. Writes are serialized, which also means
two saves to the same slot apply in order and the last queued state wins.
Completion callbacks run on the worker thread; call `flush()` to join before
reading or destroying state captured by a callback.

## API map

* `SavePaths.h` - platform directory resolution, slot file naming, testable
  environment injection.
* `SaveGame.h` - document struct, v1/v2/v3 parse + migration, checksum,
  atomic save, recovery-capable load.
* `SaveIo.h` - `.tmp`/`.bak`/`.corrupt` naming and atomic write.
* `SaveManager.h` - slot listing/removal, migration write-back, backup
  promotion, async saves.
* `AsyncSaveWriter.h` - single background write queue.
