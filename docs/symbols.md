---
title: "Symbol archive and crash resolution (P3)"
---
# Symbol archive and crash resolution (P3)

`whale_symbols` turns a release build's debug files into a build-id keyed archive
and resolves the text crash report to a function and source line. It is an
offline tool: the archive is a directory, and no network I/O is performed.

The engine key is `WHALE_BUILD_ID` (`<version>+<commit>`) from
`engine/diagnostics/CMakeLists.txt`, the same value written to every crash
report. The native signal (ELF `NT_GNU_BUILD_ID`, Mach-O `LC_UUID`, or PDB
GUID+age) is recorded as `symbol_id` for de-duplication. A content hash is the
fallback when no native id exists.

## Workflow

```sh
# Windows CI, after a RelWithDebInfo build:
bin/whale_symbols upload --archive out/symbols \
    --build-id 0.1.0+abc123def456 --commit abc123def456 \
    --module whale_game.exe --pdb build/windows-x64/bin/whale_game.pdb \
    --source-root . --keep-raw

# Linux/macOS CI: archive the split debug file or dSYM and a portable table.
bin/whale_symbols upload --archive out/symbols \
    --build-id 0.1.0+abc123def456 --module whale_game \
    --raw build/linux-x64/bin/whale_game.debug

# Resolve a user's report (text report only; dumps stay local):
bin/whale_symbols resolve --archive out/symbols --report out/crashes/whale-4242-*.txt

# Share a report without user paths or machine names:
bin/whale_symbols scrub --report out/crashes/whale-4242-*.txt \
    --redact-paths --output out/crashes/whale-4242-share.txt

# Inventory and integrity:
bin/whale_symbols list --archive out/symbols
bin/whale_symbols verify --archive out/symbols
```

`resolve` exits `0` when a function or line was found, `2` when the archive
exists but does not cover the address, and `1` for usage or archive errors.
`--json` is available on `upload`, `resolve`, and `list`.

## Archive layout

```
symbols/
  index.tsv                       build id -> directory
  0.1.0_abc123def456/
    manifest.tsv                  build id, commit, created time, module list
    tables/whale_game.exe.whalesym    portable functions + file/line ranges
    raw/whale_game.pdb              opt-in raw symbols
```

- Each table is deterministic text (`WHALESYM 1`). Writes are atomic
  (`.tmp` then rename), and re-uploading the same module replaces its entry.
- Paths in tables are scrubbed at upload time: files under `--source-root`
  become relative, other absolute paths keep only their last two components,
  and user/home directory names become `<user>`. Raw PDB/dSYM files are copied
  only with `--keep-raw`/`--raw` because they retain source paths.
- `manifest.tsv` records `symbol_id`, counts, and relative table/raw paths.
  `verify` checks that table headers, ids, and counts still agree.

## PDB extraction

PDB upload uses `llvm-pdbutil` (found on `PATH`, or `--pdbutil <path>`):

1. `dump -section-headers` supplies section RVAs.
2. `dump -l` supplies line/file ranges (filtered to `--source-root`).
3. `dump -symbols` supplies `S_GPROC32`/`S_LPROC32` names and code extents.
4. `dump -summary` supplies the GUID and age.

The result is a portable table, so `resolve` never needs LLVM, DIA, or a PDB.
MSVC names are undecorated with `UnDecorateSymbolName` on Windows. Note that
`llvm-pdbutil` prints line offsets in hex but symbol offsets in decimal; the
extractor uses separate parsers for the two (`PdbExtract.cpp`). The raw PDB may
be archived with `--keep-raw` for manual `minidump-stackwalk` use.

## What the report must contain

`engine/diagnostics` writes module load bases and image sizes:

```
faulting_module_base: 0x00007FF600000000
faulting_module_size: 0x0000000000012000
--- modules (2) ---
  0x00007FF600000000 0x0000000000012000 1.2.3.0 C:/build/game.exe
  0x00007FFFF0000000 0x0000000000100000 - C:/Windows/System32/ntdll.dll
```

`resolve` subtracts the containing module base from `rip` (x64) or `pc`
(ARM64), falls back to `fault_address`, and looks up the RVA. Legacy reports
without module bases still resolve through `faulting_module_base`; reports from
before P3 need a rebuild.

## Privacy

- Crash artifacts are never uploaded automatically. The command is explicit and
  local.
- `scrub` removes user/home names, shortens absolute paths when
  `--redact-paths` is set, replaces `--redact <token>` values and environment
  values (`USERNAME`, `USER`, `USERPROFILE`, `HOME`, `COMPUTERNAME`,
  `HOSTNAME`), and reduces local dump paths to their file name.
- Symbol tables carry no timestamps, host names, command lines, or absolute
  source roots. Human-readable functions and relative file/line ranges are the
  only source metadata retained.
- Raw debug files are opt-in because a PDB/dSYM contains absolute build paths.

## Limitations

- PDB extraction needs `llvm-pdbutil` at upload time. Resolution is portable.
- ELF/Mach-O upload currently archives the raw debug file; use `addr2line`,
  `llvm-symbolizer`, or `atos` with the archived file. A future extractor can
  emit WHALESYM from DWARF without changing the archive or resolver.
- The resolver uses the instruction pointer or fault address, not a full stack
  walk. The crash report has no stack list; add one in diagnostics if
  multi-frame resolution is needed.
- The archive has no retention policy or compression. Keep at least 12 months
  per `docs/crash-telemetry.md`.
- Access control and bucket lifecycle are deployment concerns. The archive is a
  plain directory; publish it only to an access-controlled bucket and never
  inside the shipped/staged tree (`docs/design/platform-build-spec.md`).
- No HTTP server or cloud upload is implemented by design. A future server can
  serve this directory as-is.
