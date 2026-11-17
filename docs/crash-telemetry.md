---
title: "Crash handling, logs, and telemetry"
---
# Crash handling, logs, and telemetry

Status: M35 implementation. Scope: in-process crash capture on Windows (SEH plus
minidump) and POSIX (signals), a rotating log file, and thread-safe telemetry
counters. The module is `whale_diagnostics` under `engine/diagnostics/`; it depends
only on `whale_core` and builds in the headless configuration.

This is deliberately smaller than the P1 target in
`docs/design/platform-build-spec.md` (out-of-process crash broker, symbol upload,
reporter UI). Section 8 lists the gaps.

## 1. Installing the handler

```cpp
#include "whale/diagnostics/CrashHandler.h"

whale::diagnostics::CrashHandlerConfig config;
config.crash_directory = "";                 // platform default in section 3
config.application_name = "whale";
config.version = whale::diagnostics::kBuildVersion;
config.build_id = whale::diagnostics::kBuildId;
config.build_commit = whale::diagnostics::kBuildCommit;
config.max_log_lines = 200;                  // capped at 200
config.write_minidump = true;                // Windows only

whale::log_open_file({"logs/whale.log", 5u * 1024u * 1024u, 2});
whale::diagnostics::install_crash_handler(config);
```

`install_crash_handler` is process-wide and idempotent: the second call returns
`false` and does not replace the first filter. `uninstall_crash_handler` restores
the previous SEH filter or the previous `sigaction` handlers and returns `false`
when no handler is installed. `crash_handler_supported()` is true on Windows,
Linux, and macOS.

Call it early, before the first window or device is created. The handler copies
the configuration strings at install time, so callers may free theirs.

### Windows

`SetUnhandledExceptionFilter` receives the `EXCEPTION_POINTERS`. On a fault the
handler:

1. acquires the re-entry guard (first fault wins),
2. calls `log_flush()` (try-lock; a thread already holding the log mutex cannot
   deadlock the process),
3. captures the exception code, fault address, thread id, registers, faulting
   module, module list, and the recent log ring,
4. writes a minidump with `MiniDumpWriteDump` (`MiniDumpNormal`,
   `MiniDumpWithThreadInfo`, `MiniDumpWithUnloadedModules`,
   `MiniDumpWithIndirectlyReferencedMemory`, `MiniDumpWithDataSegs`),
5. writes the text report, then terminates the process with exit code 3.

A failed dump is deleted rather than left truncated in the artifact directory.
If a second fault occurs while artifacts are being written, the guard fails and
the process is terminated immediately (exit code 70) without a second dump.

### Linux and macOS

`sigaction` with `SA_SIGINFO | SA_ONSTACK | SA_RESETHAND` is installed for
`SIGSEGV`, `SIGABRT`, `SIGILL`, `SIGFPE`, and `SIGBUS` (where defined), on a
64 KB alternate stack. The report records the signal, `si_addr`, thread id,
register-lite values, the `dladdr` module when available, and the log tail.
POSIX does not write a minidump: use the system core pattern, `coredumpctl`, or
the platform crash reporter. The memory-safe way to add dumps later is an
out-of-process handler, as described in the platform specification.

## 2. Crash test helper

`tests/unit/diagnostics/crash_helper.cpp` builds `whale_crash_helper`, a small
process that installs the handler, writes 220 log lines, and then faults on
purpose:

```sh
# Windows: SEH access violation
bin/whale_crash_helper.exe --mode=seh --dir=out/crash-smoke --quiet

# POSIX: SIGSEGV
bin/whale_crash_helper --mode=signal --dir=out/crash-smoke --quiet

# Re-entry guard: claim the handler, then fault; no artifacts must appear.
bin/whale_crash_helper.exe --mode=double --dir=out/crash-double --quiet
```

The unit test `crash_helper_writes_report_and_dump` spawns the helper with a
timeout, asserts a non-zero exit, then checks that exactly one `.txt` (and on
Windows one `.dmp`) exists with a non-zero size. It checks the report for
`build_commit`, `build_id`, `crash_kind`, `fault_address`, `thread_id`,
`faulting_module`, and the newest log line, and asserts that the oldest line
(which fell out of the 200-line ring) is absent. The double-fault test asserts
that no artifacts are written and the process still terminates.

`whale_crash_demo` (`samples/crash/main.cpp`) is a manual sample:

```sh
bin/whale_crash_demo                          # exits 0, prints telemetry JSON
bin/whale_crash_demo --crash --dir=out/demo   # faults on purpose
bin/whale_crash_demo --crash --mode=double    # exercises the re-entry guard
```

## 3. Artifact paths

Default directory:

| Platform | Path |
|---|---|
| Windows | `%LOCALAPPDATA%\whale\crashes` |
| Linux/macOS | `$XDG_STATE_HOME/whale/crashes`, else `~/.local/state/whale/crashes` |

`config.crash_directory` overrides it. The directory is created at install time.
File names are `<app>-<pid>-<UTC yyyymmdd-hhmmss>.txt` and `.dmp`, for example
`whale-4242-20261101-123456.txt`. Both files share the stem so a dump and its
report can be paired offline.

The report is UTF-8 text and starts with `=== whale crash report ===`. Fields:

- `timestamp_utc`, `application`, `version`, `build_id`, `build_commit`
- `platform`, `crash_kind` (`windows-seh` or `posix-signal`)
- `exception` (code and readable name), `fault_address`, `thread_id`, `uptime_ms`
- `faulting_module`, its path, file version, load base, and image size
- `dump` (path or the reason it is unavailable)
- registers-lite (`rip`/`rsp`/... on x64, `pc`/`sp`/... on ARM64)
- loaded modules as `<base> <size> <version> <path>` (up to 64)
- the newest log lines under `--- log tail (N lines) ---`

The module base/size pair lets `whale_symbols resolve` map `rip`/`pc` to an RVA
without a dump. Reports written before P3 only contain `version path`; they need
the dedicated `faulting_module_base` field (also added in P3) for resolution.

## 4. Log file sink

The console sink is unchanged. `log_open_file` adds a rotating file sink that
uses the same formatted line (without ANSI colors) and includes a
`YYYY-MM-DD HH:MM:SS.mmm` timestamp.

```cpp
whale::log_open_file({"logs/whale.log", 5u * 1024u * 1024u, 2});
```

- `max_files = 2` keeps the active file and one backup: `whale.log` and
  `whale.log.1`. With more files, `whale.log.2`, `.3`, ... are kept.
- A line is written only after the size check; when the active file would exceed
  `max_bytes`, it is closed, shifted to `.1`, and a fresh file is opened. The
  active file therefore stays at or below the limit for normal line sizes.
- Every line is flushed, so a crash does not lose buffered output. `log_flush()`
  also uses a try-lock so a faulting thread that already owns the log mutex does
  not deadlock.
- Writes are serialized by the existing log mutex; the sink is safe from any
  thread.
- The parent directory must exist. `log_open_file` returns `false` and leaves
  the console sink active when the file cannot be opened (for example a missing
  `logs/` directory or a read-only install path).
- The newest 200 accepted lines are mirrored in a fixed 200 x 512-byte ring.
  `log_recent_lines()` copies them for tools; `log_copy_recent_lines()` uses
  `try_lock` for the crash path.

`log_shutdown()` closes the file. `log_close_file()` closes only the sink.

## 5. Telemetry

`whale::diagnostics::Telemetry` is a mutex-protected registry of named counters and
gauges. `whale::diagnostics::global_telemetry()` is the process-wide instance.

```cpp
auto& telemetry = whale::diagnostics::global_telemetry();
telemetry.set_frame(frame_ms, cpu_ms, gpu_ms);   // advances frame_index
telemetry.set_cpu_memory_estimate(bytes);
telemetry.set_gpu_memory_estimate(bytes);
telemetry.set_entity_count(count);
telemetry.set_draw_calls(count);
telemetry.set_gauge("render.gpu_temp_c", 61.5);
telemetry.add_counter("assets.loads", 1);

const auto snapshot = telemetry.snapshot();      // immutable copy
const std::string json = telemetry.to_json();    // deterministic export
```

- Counters accumulate `add_counter` deltas and record a sample count.
- Gauges keep the last value.
- `snapshot()` sorts custom metrics by name.
- `to_json()` emits `schema: 1` and includes session, frame index, frame/cpu/gpu
  milliseconds, CPU/GPU memory estimates, entity count, draw calls, and the
  custom metrics. It contains no wall-clock timestamp, so repeated snapshots of
  unchanged state are byte-identical.
- `Telemetry::from_json()` parses that schema; the unit test asserts a full
  round-trip.
- `publish()` takes a snapshot and calls the installed `TelemetrySink` outside
  the lock. `NullTelemetrySink` is a no-op and is useful in tests. The module
  performs no network I/O.

Example:

```json
{"schema":1,"session":"whale","frame_index":1,"frame_ms":16.6,"cpu_ms":5.1,
 "gpu_ms":11.5,"cpu_memory_bytes":268435456,"gpu_memory_bytes":536870912,
 "entity_count":42,"draw_calls":120,
 "metrics":[{"name":"assets.loads","kind":"counter","value":3,"samples":1}]}
```

(The real export is a single line without the display wrapping.)

## 6. Build identity and symbols

At configure time `engine/diagnostics/CMakeLists.txt` runs
`git rev-parse --short=12 HEAD` and defines `WHALE_BUILD_VERSION`,
`WHALE_BUILD_COMMIT`, and `WHALE_BUILD_ID` (`<version>+<commit>`). These strings are
embedded in every report. A source archive or a build without Git reports
`unknown`; the build still succeeds. Re-run CMake after checking out a different
commit so the embedded value is not stale.

`WHALE_BUILD_ID` is the key for symbol archives and release directories. It is not
a cryptographic signature and it does not include a dirty flag.

### Automated symbol archive (P3)

`whale_symbols` builds a build-id keyed archive and resolves the text report to a
function/line. It is offline and does not upload anything. See
`docs/symbols.md` for the full workflow.

```bat
bin\whale_symbols upload --archive out\symbols --build-id 0.1.0+abc123def456 ^
    --commit abc123def456 --module whale.exe ^
    --pdb build\windows-x64\bin\whale.pdb --source-root . --keep-raw
bin\whale_symbols resolve --archive out\symbols --report out\crashes\whale-4242-*.txt
bin\whale_symbols scrub --report out\crashes\whale-4242-*.txt --redact-paths --output share.txt
```

The archive stores a portable `WHALESYM` table, so resolution does not need
`llvm-pdbutil`, DIA, or the original PDB. PDB extraction does use
`llvm-pdbutil` at upload time.

### Windows PDB (manual fallback)

Build `RelWithDebInfo` (or `Release` with `/DEBUG` and `/OPT:REF,ICF`) so the
linker emits a PDB next to the binary. For a minidump walk, archive it outside
the shipped tree:

```bat
symstore add /r /f build\windows-x64\bin\*.pdb /s symbols /t whale
```

Keep the PDB, the matching `.exe`, and the map file for the same
`build_id`/commit. To symbolicate a dump:

```bat
minidump-stackwalk --symbols symbols out\crashes\whale-4242-....dmp
```

`minidump-stackwalk` resolves the dump's module list and PDB GUID/age. If it
reports a missing module, verify that the PDB was built from the same commit;
do not mix PDBs across builds even when the version string matches.

### Linux

Build with `-g` and keep the unstripped binary or split debug file:

```sh
objcopy --only-keep-debug whale whale.debug
objcopy --strip-unneeded whale
readelf -n whale            # note the NT_GNU_BUILD_ID value
```

Archive `whale.debug` keyed by build id. `coredumpctl debug` (systemd) or
`gdb -c core whale.debug` opens a core; `addr2line`/`llvm-symbolizer` resolve
frames. The report's `build_commit` is the fallback key when the system core
pattern is disabled and no ELF build id is available.

### macOS

Build with debug info and archive the dSYM:

```sh
dsymutil whale -o whale.dSYM
atos -o whale.dSYM/Contents/Resources/DWARF/whale -arch arm64 -l <load-address> <pc>
```

The report records `pc`/`sp`/`lr` on ARM64 and `rip` on x64. `atos` needs the
module load address from the report's module list or the crash reporter output.

### Retention

Keep symbols for at least 12 months and for every published build id. Symbols
never ship to users. Dumps and logs are user data; see section 7.

## 7. Privacy

Crash artifacts stay on the machine unless a person explicitly collects them.
There is no upload, no network sink, and no automatic sending in this milestone.
The report can contain:

- the install path and user name (module paths and log lines),
- asset or scene names logged by the application,
- register and stack-adjacent values in a minidump, which may include fragments
  of memory from the process.

Treat dumps as sensitive. Before sharing, scrub paths and any user identifiers,
or attach only the text report:

```sh
bin/whale_symbols scrub --report crash.txt --redact-paths --output crash-share.txt
```

The scrubber replaces user/home directory names and environment tokens,
shortens absolute paths on request, and reduces the local dump path to its file
name. Symbol tables are scrubbed at upload time: source files under
`--source-root` become relative and other paths keep only their last two
components. If a future reporter adds opt-in network upload, it must show the
crash id, the faulting module, and the destination, and it must default to off.
Telemetry JSON in this milestone is local and contains only counters the
application sets; it has no user identifiers and no scene names unless the game
chooses to add them.

## 8. Limitations

- **In-process handler.** A corrupt heap, a fault inside the handler, or a
  stack overflow can prevent artifact writing. The platform specification calls
  for an out-of-process broker with a watchdog; that is still a gap.
- **Windows only for dumps.** Linux/macOS produce a text report and rely on the
  OS core pattern for memory.
- **Symbolication is offline.** `whale_symbols` resolves the text report after
  collection (section 6); the engine never reads PDB/dSYM files and never
  uploads symbols. ELF/Mach-O archives currently keep the raw debug file, so
  those platforms need `addr2line`/`llvm-symbolizer`/`atos` for line lookup.
- **PDB extraction needs llvm-pdbutil.** Upload uses it to emit the portable
  table; resolution and all other commands are self-contained.
- **No crash reporter UI, recovery prompt, or safe-mode restart.** M14b and the
  editor/release work still need to consume these artifacts.
- **Log tail is bounded.** The newest 200 lines (512 bytes each) are kept; older
  output rotates away and is not in the report.
- **Build id is configure-time.** A binary copied to another machine keeps its
  embedded id; a rebuild without reconfiguring can be mislabeled.
- **Minidump size.** `MiniDumpWithIndirectlyReferencedMemory` and data segments
  can still produce multi-megabyte dumps for large processes. There is no size
  cap or compression.
- **POSIX signal handler is not async-signal-safe.** It formats strings and
  allocates; the alternate stack and `SA_RESETHAND` reduce (not eliminate) the
  risk. Prefer an out-of-process handler for shipping.
- **No core dump on Windows**, and no WER LocalDumps integration.

## 9. Integration notes

- **Release (M14b/release):** call `log_open_file` and
  `install_crash_handler` before device/window creation; add the crash directory
  and symbol archive to the release checklist; pass `--dir` in CI smoke tests.
- **Editor:** the crash directory can back a "previous session crashed" prompt;
  the report and log tail are already plain text. Do not ship PDBs inside the
  staged tree.
- **Renderer/game:** publish telemetry once per frame with `set_frame` and the
  RHI/ECS counters; use `publish()` only when a sink is installed, since the
  null sink is deliberately free.
- **CI:** the crash tests spawn a helper and need a writable temp directory. They
  skip cleanly when `WHALE_CRASH_HELPER_PATH` is not defined or the platform has no
  implementation. Add `whale_symbols upload` after packaging and keep
  `out/symbols` for every published build id. The PDB integration test runs
  when `llvm-pdbutil` is found; it uploads `whale_crash_helper.pdb`, resolves a
  real crash, and asserts a `crash_helper.cpp:<line>` result.

## Sources read

| Resource | Concrete fact used |
|---|---|
| `resources/UnrealEngine/Engine/Source/Runtime/Core/Private/Windows/WindowsPlatformCrashContext.cpp` | `WriteMinidump` deletes the dump file when `MiniDumpWriteDump` fails, and uses `MiniDumpWithThreadInfo \| MiniDumpWithIndirectlyReferencedMemory` for non-continuable crashes. |
| `resources/WickedEngine/WickedEngine/wiBacklog.cpp` | The backlog writer is an async thread with a default 1000 ms auto-flush interval and a separate `flushMutex` for synchronous flush requests. |
| `resources/WickedEngine/WickedEngine/wiHelper.cpp` | `FileWrite` opens an `ofstream` in binary/trunc mode, writes, and closes before returning; failure is reported as `false`. |
| `resources/godot/core/os/os.cpp` | `OS::print_error` routes through the `CompositeLogger` (`_logger`) rather than writing directly, so log consumers are pluggable. |
| `resources/godot/platform/linuxbsd/crash_handler_linuxbsd.cpp` | The signal handler resets `SIGSEGV` to `SIG_DFL` and uses `backtrace(bt_buffer, 256)` before printing the C++ backtrace. |
| `resources/kohi/kohi.core/src/logger.c` | Logging forwards through an optional `console_hook`; a `LOG_LEVEL_FATAL` message calls `kdebug_break()`. |
| `resources/kohi/kohi.core/src/memory/kbinary_writer.c` | The binary writer asserts writer/source/size, then copies into a fixed block at an advancing offset. |

No code was copied; only the patterns (bounded log tail, failed-dump cleanup,
pluggable sinks, re-entry-safe handling) were applied.
