---
title: "Pak paths, extraction safety and Strata header validation"
---
# Pak paths, extraction safety and Strata header validation

Scope: `engine/asset/src/Pak.cpp`, `engine/asset/include/whale/asset/Pak.h`,
`engine/asset/src/StrataFormat.cpp`, `engine/asset/src/PatchStore.cpp`,
`engine/asset/src/Manifest.cpp`, `tools/pak/src/Main.cpp`, and the asset unit
tests. No renderer, editor, mosaic or sim code is involved.

This document is an input-boundary contract: which strings are valid archive
keys, what extraction is allowed to touch, and what a `.kstrata` header may
claim. It is not a cryptographic-authenticity document; the 128-bit hashes are
still content addressing, not signatures.

## Threat model

An archive may come from a download, a mod, a shared build or a tampered patch
directory. The attacker controls every byte of the pak, including path strings,
index ordering, counts, offsets and codec headers. They cannot change
`whale_pak`/`whale_tests` and do not get elevated privileges. Protected assets are
the host filesystem outside the explicit extraction root, the process address
space, and the ability of a legitimate update to complete.

A hostile archive must fail with a clean error before any host write, and an
archive accepted on one host must not resolve to a different file set on
another host filesystem.

## Archive path policy

`normalize_pak_path()` is the single source of truth for archive keys. The
writer (`build_pak`), the reader (`PakReader::open`, which backs `list`,
`verify` and extraction), the cooked manifest, the patch manifest and the
extraction step all use it. A path is rejected when any component is:

| Input | Why it is rejected |
|---|---|
| empty, `.`, `..`, `a//b`, `a/./b`, `a/../b` | non-canonical or traversal |
| absolute (`/x`, `\x`, `C:/x`, `C:\x`, `\\server\share`) | escapes the archive root |
| drive-relative (`c:x`) or contains `:` | Windows drive or alternate data stream |
| `< > : " \| ? *` | illegal on Windows, ambiguous elsewhere |
| NUL or any byte below `0x20` | truncated host strings, control characters |
| trailing `.` or ` ` | Windows strips it, aliasing another entry (`foo.` -> `foo`) |
| `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`, `CLOCK$`, `COM1`..`COM9`, `LPT1`..`LPT9` | Windows device names, reserved even with an extension (`CON.txt`) |
| an empty final component (`a/`, `a\`) | trailing separator |

Backslashes are normalised to `/` before the check. Mixed separators are
accepted as input to `normalize_pak_path()` but the stored key is always
forward-slash.

On top of the per-path policy, `build_pak()` and `PakReader::open()` reject:

- a duplicate path;
- a path that only differs by ASCII case (`data/a.bin` / `data/A.bin`), which
  would collide on NTFS/APFS;
- a path that is also a directory prefix of another path (`data/x` and
  `data/x/y`), which cannot be extracted as both a file and a directory.

These checks run before layout work in the writer and before `by_path_` is
populated in the reader, so `pack`, `list`, `verify` and `extract` share one
contract. The result is a portable archive key set: an archive that opens on
Linux opens on NTFS and vice versa.

## Extraction algorithm

`extract_pak()` in `engine/asset/src/Pak.cpp` is the only extraction
implementation; `whale_pak extract` is a thin wrapper.

1. Resolve `root` with `weakly_canonical`. A missing root is created.
2. Re-validate every entry with `normalize_pak_path(entry.path) == entry.path`
   even though the reader already did it. Extraction is the last point before a
   host write.
3. Create the parent directory chain one component at a time. Any existing
   component that is a symbolic link, a Windows junction or another reparse
   point is rejected; a non-directory component fails the extraction. The
   freshly created parent is joined to the canonical root and checked with
   `lexically_relative` (no `..`, not absolute) as a second containment gate.
4. Claim `(relative path, 8.3 alias)` pairs. Before the first entry in a
   directory, the existing directory entries are scanned once and their short
   names (Windows `GetShortPathNameW`, when the volume generates them) are
   claimed. A later archive entry whose folded name matches a claimed long or
   short name is rejected. This is what stops `longfilename.txt` followed by
   `LONGFI~1.TXT` from overwriting the same file.
5. Refuse a destination that is a symlink/reparse point, a directory, or a
   regular file with more than one hard link. Replacing one link of a
   hard-linked file would modify a file that may live outside the root.
6. Read and hash-verify the entry, write to a unique sibling
   (`<name>.whaletmp<token>`, where `token` is 16 lowercase hex digits derived
   from a per-process random seed, the pid, start time, and an atomic counter),
   flush it, then replace the destination in one `MoveFileExW`/`fsync` +
   `rename` primitive. The name is unique across processes and hosts sharing a
   network volume, so two extractors cannot collide; a failed write removes
   only the temporary file.
7. Never write outside the root: the only path components written are those
   validated in step 2, and steps 3 and 4 reject every link and alias that could
   redirect them.

`PakExtractOptions::overwrite == false` turns an existing destination into an
error instead of a replacement. A failure mid-archive leaves the files already
published; each individual file is atomic and no file is ever written outside
the root.

## Strata header validation

`parse_strata()` now checks the whole declared structure against the real byte
count and the cluster records:

- `file_size == bytes.size()`, the size budget, magic/version/header size, and
  section alignment;
- `max_triangles`, `max_vertices`, `clusters_per_page` inside their published
  bounds;
- non-zero `cluster_count`/`page_count`, `1 <= root_count <= cluster_count`;
- `bounds_min`/`bounds_max` finite with `min <= max` on every axis (the same
  rule `.kmesh` applies);
- every section `[offset, count * element_size)` inside the file, without
  multiplying first (`range_ok` divides), so a declared `0xFFFFFFFF` count
  cannot force an allocation;
- page ranges contiguous and covering every cluster, with finite non-negative
  `bounds_radius`/`max_error` and zeroed reserved fields;
- cluster triangle/vertex counts inside the header limits, finite non-negative
  `radius`/`error`, finite ordered per-cluster bounds, valid page and parent
  links, and zeroed reserved fields;
- `root_count` equals the number of records with no parent;
- `triangle_count` equals the sum of `index_count / 3` over root clusters.
  The builder (`build_cluster_hierarchy`) computes the header field with that
  exact rule, so a mismatch means the header and the records describe different
  geometry.

A truncated file, a huge declared count, an out-of-range offset, a NaN bound
and a lying triangle total are all rejected before the caller can publish the
asset.

## Patch store and manifest

- `PatchStore::open_version()` now requires an empty `LayeredPak` and assembles
  the layer chain in a scratch archive before moving it into the caller. A
  second open of the same version used to stack two copies of the chain; a
  failure part-way through used to leave a partially merged archive.
- `parse_manifest()` compares the header `package_len` with the first payload
  string. The field was written but never read.
- Cooked-manifest paths now use `normalize_pak_path()` instead of a second,
  weaker validator, so `CON`, trailing dots/spaces and alternate data streams
  are rejected at manifest parse time as well as at pack time.

## Tests

All tests are in the standard `whale_tests` registry; none weakens an existing
assertion.

| Test | Covers |
|---|---|
| `pak_path_policy_rejects_hostile_names` | 30 rejected forms (absolute, drive, `..`, empty components, trailing dot/space, reserved devices, ADS, wildcards, control/NUL) plus accepted names and backslash normalisation; every rejected path fails `build_pak` |
| `pak_rejects_case_aliases_and_file_directory_conflicts` | case-only duplicate paths and both orderings of a file/directory prefix conflict |
| `pak_reader_rejects_tampered_path_tables` | archives with repaired path hash + table digests but case-alias, `CON`, trailing-dot and ADS paths; the reader, not the writer, is under test |
| `pak_extracts_a_tree_atomically` | multi-entry extract, byte counts, no `.whaletmp` leftovers, overwrite on/off, single `--path` extraction and missing entry |
| `pak_extract_rejects_symlink_hardlink_and_component_conflicts` | symlinked directory escape, symlinked destination, hard-linked destination, and a pre-existing file blocking a directory (each link case runs only when the host can create it) |
| `pak_extract_rejects_short_name_aliases` | existing long file + archive entry naming its 8.3 alias; skips when the volume reports no short name |
| `strata_product_rejects_bad_bounds_and_totals` | NaN/inverted/infinite bounds, triangle-total mismatch, zero root count, oversized cluster count and out-of-range cluster offset, each with the payload hash repaired |
| `patch_store_activates_atomically_and_rolls_back` (extended) | opening a version twice is refused and leaves the first archive intact |
| `manifest_rejects_traversal_and_duplicates` (extended) | `CON`, ADS, trailing dot/space product paths and a header `package_len` mismatch |

Run results (Debug, `windows-x64`, clang, 2026-11-05 UTC):

```text
whale_tests --filter pak    -> 23 test(s) executed, 0 failure(s)
whale_tests --filter patch  -> 11 test(s) executed, 0 failure(s)
whale_tests --filter strata -> 116 test(s) executed, 0 failure(s)
whale_tests (full)          -> 2024 test(s) executed, 0 failure(s), 11 skipped
```

Earlier runs under heavy build load produced two environmental failures:
`symbols::upload_symbols` (the crash-helper PDB had main-tree paths because
ccache returned a cached object; rebuilding that target with `CCACHE_DISABLE=1`
fixed it) and a motion-editor wall-clock budget (re-run alone at 5.2 ms/search).
Neither is a pak/patch defect; the motion budget is perf-gated and skipped in
the default suite.

## Hostile-archive evidence

`whale_pak pack` produced a benign 3-entry archive; a throwaway generator linked
against `whale_asset` rewrote one path string and repaired the path hash, both
table digests and the header digests, which is what a hand-crafted archive
looks like. `whale_pak list` and `whale_pak verify` were run on every image:

| Mutated path | Result | Message |
|---|---|---|
| `data/b.bin` -> `data/A.bin` | exit 1 | `pak path "data/a.bin" aliases another entry on a case-insensitive filesystem` |
| `data/xyz.bin` -> `data/CON.bin` | exit 1 | `pak entry path is not normalized` |
| `data/xyzz.bin` -> `data/../x.bin` | exit 1 | `pak entry path is not normalized` |
| `data/xyzz.bin` -> `data/xyz.bin.` | exit 1 | `pak entry path is not normalized` |
| `data/xyzz.bin` -> `/data/xyz.bin` | exit 1 | `pak entry path is not normalized` |

`whale_pak extract` refused the same images and created no `escape` directory.
A separate run extracted a benign `link/evil.bin` archive into a root where
`link` was a PowerShell junction to an outside directory:

```text
whale_pak: refusing to extract through symlinked directory ...\junc-out\link
extract exit=1
contained: no outside file
```

## Resources read

Two-room split was not needed for code: the licensed UE checkout was used only
for behavioral contracts (normalized keying and duplicate suppression), not for
implementation. All implementation was written from the public sources and the
existing whale format.

| Source | Concrete fact used |
|---|---|
| `resources/godot/core/io/file_access_pack.cpp:49-99` | Pack entries are keyed by `simplify_path().trim_prefix("res://")`; one normalized string is the archive identity. |
| `resources/godot/core/string/ustring.cpp:4164-4236` | Drive, UNC and protocol prefixes are detected before splitting; `.` and `..` are resolved component by component. We reject traversal instead of collapsing it. |
| `resources/godot/core/io/file_access_pack.cpp:640-692` | Directory walks only move to `current->parent`; `..` can never climb above the pack root. Model for the extraction containment gate. |
| `resources/UnrealEngine/Engine/Source/Runtime/PakFile/Private/IPlatformFilePak.cpp:284-330` | Duplicate-suppression visitor normalizes the filename before inserting into the visited set (contract only; no code copied). |
| `resources/UnrealEngine/Engine/Source/Runtime/PakFile/Private/PakFile.cpp:2490-2495` | Queries are converted to a mount-relative path before lookup (contract only; no code copied). |
| `resources/o3de/Gems/Atom/RPI/Code/Source/RPI.Builders/Common/AnyAssetBuilder.cpp:163-192` | A product path is derived from the source file name and registered as one output product per job, so product-path uniqueness is a builder contract. |
| `docs/design/clean-room-policy.md`, `docs/design/naming.md` | Citation and naming rules; no benchmark names are used as feature names. |

## Remaining risks / follow-ups

- The 8.3 alias check is Windows-only and only meaningful when the target
  volume still generates short names. This machine's temp volume has 8.3
  generation disabled, so `pak_extract_rejects_short_name_aliases` returns
  early there; run it on a volume with 8.3 enabled (or add a junction/mock
  fixture) to exercise the positive path.
- Symlink creation needs Developer Mode or elevation on Windows. The unit test
  covers it only where the host permits; the junction path is covered by the
  manual CLI evidence above and by the reparse-point check.
- Case folding is ASCII-only. Non-ASCII case pairs (for example a Greek or
  Cyrillic path) are not folded; archive keys are ASCII in practice, and a
  locale-dependent fold would be worse. A later lane could adopt a fixed
  Unicode simple-fold table if non-ASCII content paths become supported.
- Hard links on non-NTFS/ReFS volumes may not report a link count; extraction
  then falls back to the rename-replace path. This is a host limitation, not an
  archive-controlled escape.
- The codec-level decompression output is still bounded by `kPakMaxRawSize`
  per entry; a future whole-archive extraction budget would protect against an
  archive that is individually valid but huge in aggregate.
- FNV-1a is not a signature. A tampered archive with a recomputed index can
  still present different bytes; the path policy only bounds *where* they may
  be written.
