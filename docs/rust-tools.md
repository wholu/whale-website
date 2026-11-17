---
title: "Rust workspace and host tools"
---
# Rust workspace and host tools

The Rust workspace is rooted at the repository-level `Cargo.toml` so the
standalone tool and optional engine FFI crate share one lockfile and toolchain:

```text
Cargo.toml                 # workspace members + shared release profile
Cargo.lock                 # committed workspace lockfile
rust-toolchain.toml        # pinned toolchain for Cargo/CMake invocations
tools/rs/asset-audit/
  Cargo.toml
  src/                    # parsers + CLI, #![forbid(unsafe_code)]
  tests/                  # generated valid/corrupt fixtures, 2000 mutations/format
engine/safety/
  Cargo.toml              # optional staticlib + testable rlib
  cbindgen.toml
  include/whale_safety_abi.h # committed cbindgen output
  src/lib.rs              # narrow C ABI adapter
```

The auditor remains a standalone host tool. `WHALE_BUILD_RUST_TOOLS` adds only
`whale_asset_audit` beside `whale_cook` and `whale_pak`. Separately,
`WHALE_BUILD_RUST_SAFETY=ON` uses Corrosion to build and link `engine/safety` as
an opt-in staticlib. It defaults to `OFF`, so a normal C++ build does not need
Rust or Corrosion.

## Scope

`whale_asset_audit <path...> [--json <out.json>] [--strict] [--layer <base.whalepak>...]`
parses and validates:

| Container | Accepted versions | What is checked |
|---|---|---|
| `.kmesh` | v1 (legacy) and v2 (LOD table) | magic, version, 160-byte header, 80-byte vertex layout, aligned/ordered/non-overlapping sections, counts and overflow, payload hash, finite vertices/bounds, AABB agreement, index/submesh ranges, LOD tiling, meshlet ranges and micro-indices |
| `.ktex` | v1 | magic/version, 128-byte header, format block layout, dimensions, mip chain, 64-byte mip alignment, row pitch, byte counts, overlap/order, payload hash, zero padding |
| `manifest.whalebin` | v1 | magic/version, exact payload length and hash, toolchain strings, bounded record counts, canonical relative paths (no absolute/`.`/`..`/drive/backslash/control), duplicate IDs/products/paths/dependencies, dependency order warnings |
| `.whalepak` | major 1, minor 0/1 | magic/version, 112-byte header, section arithmetic, index/string hashes, build id, sorted unique identities, duplicate paths, path policy and path hash, aligned non-overlapping data ranges, content hashes, zstd caps, WHALED delta headers |
| `WHLPATCH` | v1 | magic/version, header/payload hash, sequence, bounded change/removal records, normalized unique paths, identities, delta flags |

Product kinds use one shared ceiling in `src/common.rs`:
`PRODUCT_KIND_MAX = 9` (`GlintCards`), matching `kProductKindMax` in
`engine/asset/include/whale/asset/CookedFormat.h`. Pak entries, patch changes and
removals, manifest products, and manifest asset dependencies all accept 0-9 and
reject 10, so a default cook that emits Strata (7), virtual textures (8), or
Glint cards (9) audits cleanly. CI cooks `tests/data/m16/manifest.json`, packs
it with `whale_pak --manifest`, and runs the auditor over the manifest, mesh, and
pak output. Glint cards still lack a dedicated parser; inside the pak they are
verified as opaque entries.

The patch manifest is an extension beyond the four v1 cooked containers: it is
the companion metadata for a delta/patch pak, and auditing a patch pak without
it leaves an integrity gap. Chain links are reported as informational context
because a single manifest cannot be validated without its layer set.

`.whalepak` codec 1 is decompressed with a streaming zstd decoder. The auditor
never allocates `raw_size` bytes: it hashes incrementally, stops as soon as the
output exceeds the declared size, and enforces an 8 GiB total decompression
budget. Codec 2 (WHALED) entries are header-validated. Without `--layer` their
reconstructed hash cannot be checked and is reported as a warning (an error
under `--strict`); with `--layer` (v2) the base product is taken from a mounted
lower pak and the reconstructed bytes are hashed incrementally against the
declared hash, so the entry is counted as verified.

### Output and exit codes

```text
whale_asset_audit build/cooked/meshes/cube.kmesh
whale_asset_audit build/cooked.whalepak --json audit.json
whale_asset_audit build/cooked/manifest.whalebin --strict
```

* `0` — every input is valid (warnings are allowed unless `--strict`).
* `2` — at least one input is invalid; `--strict` also turns warnings into
  failures. Usage errors use this code.
* `3` — at least one input or the JSON report could not be read/written. IO
  takes precedence over invalidity so a truncated audit is never reported as a
  clean content failure.

The text and JSON reports are deterministic: no timestamps, host names, locale
formatting, hash-map iteration, or unordered file discovery. Paths appear in
the order supplied on the command line. JSON uses fixed field order and a
FNV-1a 64 "fingerprint" for quick identification; the fingerprint is not an
integrity claim (the per-container FNV-1a 128 hashes are).

## Build

### Cargo

```sh
cargo build --release --locked -p whale-asset-audit
cargo test --locked --workspace
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo run --release --locked -p whale-asset-audit -- <paths...>
```

### CMake

```sh
cmake -S . -B build/windows-x64 -DWHALE_BUILD_RUST_TOOLS=ON
cmake --build build/windows-x64 --target whale_asset_audit
# build/windows-x64/bin/whale_asset_audit(.exe)
```

`WHALE_BUILD_RUST_TOOLS` defaults to `ON`. The subdirectory runs
`find_program(cargo)`; when cargo is missing it prints a status message and
builds nothing. Cross-compiling targets (for example Windows ARM64) skip the
host tool instead of publishing a host-architecture binary in the target
directory. `-DWHALE_BUILD_RUST_TOOLS=OFF` removes the target entirely. The normal
`ctest`/`whale_tests` set does not depend on Rust.

The Rust bridge is opt-in and uses Corrosion v0.5.2:

```sh
cmake -S . -B build/rust-ffi -DWHALE_BUILD_RUST_SAFETY=ON
cmake --build build/rust-ffi --target whale_safety_rust_smoke
ctest --test-dir build/rust-ffi -R whale_safety_rust_ffi --output-on-failure
```

The generated C header is committed so C++-only builds do not need cbindgen.
Regenerate and verify it after changing the Rust ABI:

```sh
cbindgen --config engine/safety/cbindgen.toml --crate whale-safety \
  --output engine/safety/include/whale_safety_abi.h
cbindgen --verify --config engine/safety/cbindgen.toml --crate whale-safety \
  --output engine/safety/include/whale_safety_abi.h
```

CI pins cbindgen 0.29.4 for header verification.

### Toolchain and dependencies

* Root `rust-toolchain.toml` pins **Rust 1.99.1** with `rustfmt` and `clippy`.
* `Cargo.toml` declares `edition = "2024"` and `rust-version = "1.85"` (the
  edition's minimum). CI uses the pin, not the MSRV.
* Root `Cargo.lock` is committed; CMake, Cargo, and CI use `--locked`.
* The only dependency is `zstd 0.14` (BSD-3-Clause, `zstd-sys` bundles the
  pinned 1.5.7 C library for decoding). The engine still uses its own CMake
  zstd 1.5.7 for cooking; this crate never writes zstd frames outside tests.
* `src/lib.rs` and `src/main.rs` contain `#![forbid(unsafe_code)]`. Dependency
  code is not covered by that attribute, which is why the dependency list is
  intentionally one audited decompressor.

## Security rationale

The threat model is [`asset-security.md`](/whale-website/asset-security/): arbitrary bytes
from a downloaded pack, a mod, a shared project, or a tampered `--out`
directory; no elevated privileges; protected assets are process memory, the
host filesystem outside explicit outputs, and availability.

The auditor follows the same rules as the C++ readers and adds tool-specific
budgets:

* Every length/count/offset is checked with `checked_add`/`checked_mul` before
  slicing. There is no `unsafe`, no raw pointer arithmetic, and no unchecked
  cast from a file count to a container size.
* Fixed headers are read with bounds-checked helpers. Payload cursors cannot
  pass the end of their slice; a failed read sets a `ParseError`, never a
  partial result.
* Counts are bounded by both the remaining payload and an absolute ceiling
  before any iteration: 1M manifest assets, 64K products/asset, 1M dependencies
  /asset, 4M pak entries, 512 MiB cooked files, 2 GiB per product/pak entry,
  8 GiB total decompression.
* Mesh/texture section ranges are aligned, ordered, non-overlapping, and within
  the declared file size. Mip dimensions, row pitch, and byte counts must match
  the format's block grid exactly.
* Bounds and every vertex component must be finite; AABB values must agree with
  the vertices. Meshlet centers/radii must be finite and non-negative.
* Manifest and pak paths are canonical relative forward-slash paths. Empty
  components, `.`, `..`, absolute roots, drive prefixes (manifest), backslashes,
  controls, NUL, and pak-reserved characters are rejected rather than rewritten.
* Duplicate product identities, duplicate paths, duplicate asset IDs, unsorted
  pak indices, overlapping data ranges, and duplicate dependencies are rejected.
* Zstd decoding is streaming with an output cap; a frame that expands past its
  declared `raw_size` fails immediately. The archive cannot turn a small file
  into an unbounded audit.
* The tool extracts nothing and writes only the explicitly requested JSON path.
  It does not follow paths from the container.
* The FNV-1a 128 hashes are content addressing, **not signatures**. A matching
  hash proves consistency with the recorded hash, not authenticity. Pak
  encryption/signing remains out of scope, exactly as in the runtime.

### Parser API and fuzzing

Each container exposes a pure function over `&[u8]`:

```rust
mesh::parse(bytes) -> Parsed<MeshSummary>
texture::parse(bytes) -> Parsed<TextureSummary>
manifest::parse(bytes) -> Parsed<ManifestSummary>
pak::parse(bytes) -> Parsed<PakSummary>
patch::parse(bytes) -> Parsed<PatchSummary>
```

`Parsed` contains an optional summary plus ordered diagnostics. The tests feed
every parser 2,000 deterministic bit-flip mutations plus every truncation of a
valid fixture and an empty input; a panic fails the test. This is a fast
in-process complement to `cargo-fuzz`, not a replacement for it. The functions
also have no globals, no I/O, and no allocator growth proportional to declared
counts, which is what a future fuzz target or C ABI wrapper needs.

### Deliberate differences from the runtime readers

* The auditor accepts legacy `.kmesh` major 1 so documentation-era artifacts
  remain auditable; it emits `mesh.legacy-v1` as informational. The current
  engine writer is major 2 (`CookedFormat.h`) with a 1..8 level LOD table. The
  tool follows the engine writer for v2 and includes the v1 shape as a
  compatibility path.
* Structural strictness is slightly higher than the C++ loader in places the
  format documents but the loader does not currently enforce: submesh triangle
  alignment, zero reserved words, zero padding, contiguous pak path strings,
  monotonic string offsets, and dependency order. These are warnings by default
  and failures under `--strict`, so a valid engine artifact is still accepted
  in a normal audit.
* Codec 2 entries cannot be content-verified without a base layer. The tool
  reports that explicitly instead of pretending the hash passed. v2 adds
  `--layer` (below); the no-layer path keeps the v1 behaviour unchanged.

## v2: layered delta verification

`--layer <base.whalepak>` may be repeated to mount lower paks in chain order.
Each layer must itself audit cleanly. When a patched pak contains a WHALED entry,
the auditor looks up the base product by its content hash in the mounted layers,
reconstructs the entry with the base bytes as a raw zstd prefix, and hashes the
output incrementally (no `raw_size` allocation). A match counts the entry as
`verified`; a mismatch is an error. If no layer can supply the base, v1's
`pak.delta-unverified` warning is emitted.

A codec-2 entry inside a layer is resolved recursively against the other
mounted layers (depth capped at 8), so multi-layer delta chains are verified;
only the final audited pak streams into the hash without materialising bytes.
Base entries stored with codec 1 are decoded under the same 8 GiB budget and
checked against their declared hash before use. WHLPATCH chain links remain
informational.

## Current gaps

* FNV-1a is not a signature; there is no authenticity check.
* No pak encryption, sparse/bundle paks, or mip-tail streaming; v1 reads the
  whole image (8 GiB audit cap).
* No `.kmesh` v3 / future minor fields; newer minors are rejected.
* No glTF, image, scene, or cooker-cache auditing in this tool.

## Landed: the safety leaf (`engine/safety`, `WHALE_BUILD_RUST_SAFETY`)

The plan above is no longer aspirational. Two paths into Rust now exist, behind
one option set, and they are compared against each other:

```
Path A - bridge   WHALE_BUILD_RUST_SAFETY=ON -> cargo builds engine/safety as a
                  staticlib, linked into whale_safety, called through
                  engine/safety/include/whale_safety_abi.h (versioned, plain-C)
Path B - process  tools/rs/asset-audit's binary answers from its exit code;
                  no linking, no in-process Rust, what tools and CI use
```

`whale::safety::differential_audit()` runs both and reports where they disagree,
which is the gate any gradual port has to pass before a C++ reader is retired.

Rules the leaf keeps: raw-pointer operations are isolated at the FFI adapter,
all exports catch panics, the caller owns buffers and the report, and the C++
smoke test checks ABI version, size, and alignment. Release keeps unwind
semantics so `catch_unwind` can translate a panic to a status code.

**Two real bugs the differential caught on its first run** - which is the point
of having two paths:

1. `std::system()` handed the auditor a path with forward slashes; cmd.exe
   resolved `"bin/tool.exe"` as a command named `bin` and every artifact came
   back "invalid" through the process path. Fixed by converting both paths with
   `make_preferred()`.
2. `cmd /C` strips one outer quote pair, so the fully-quoted command became a
   single broken path. Fixed by wrapping the whole command in an extra pair
   while keeping the per-argument quoting.

Gate status on this lane: workspace `cargo fmt`, `cargo clippy`, and `cargo test`
cover both Rust crates; the
C++ side runs 5 cases in `tests/unit/safety/test_safety.cpp` (ABI version and
size agreement, an invalid input reported as a status code, the honest
degradation when a path is missing, the differential on a spoofed container,
failures, C++26.

The `whale_safety_rust_ffi` CTest independently checks the Rust-to-C++ link and
the fixed ABI layout. CI builds the bridge on Windows x64, Linux x64, and
macOS arm64/x86_64. The macOS Rust bridge uses one architecture per CMake
configuration; the existing universal C++ preset remains unchanged and keeps
the bridge disabled unless configured for one architecture.

## Tests and verification

```sh
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo fmt --all --check
```

The format suite covers each container with valid fixtures and corrupt variants
for magic, version, hash, truncation, alignment/order, overlap, path traversal,
duplicates, non-finite bounds, meshlet ranges, zstd oversize, delta minor/header,
and mutational no-panic.

The CLI suite covers exit 0/2/3, magic detection without a cooked extension,
`--strict` warning promotion, deterministic text, and byte-identical JSON across
runs.

Real-artifact cross-checks (not part of `cargo test`, because they need a
built engine):

```powershell
$root = "build/windows-x64"
cargo run -p whale-asset-audit --release --locked -- `
  "$root/cook-test/meshes/cube.kmesh" `
  "$root/cook-texture-test/textures/checker_rgba.ktex" `
  "$root/cook-test/manifest.whalebin" `
  "$root/pak-test/m16.whalepak"
& "$root/bin/whale_pak.exe" verify "$root/pak-test/m16.whalepak"
```

`whale_pak verify` and `whale_asset_audit` must agree on every non-delta pak: the
auditor independently recomputes the index/string tables, path hashes, and each
entry's uncompressed content hash. Delta paks additionally require the layer
chain, which is the documented difference.

## Sources read

The implementation is a clean-room reading of the local reference trees:
behaviour and layout facts only, no code copied.

| Source | Concrete fact used |
|---|---|
| `docs/cooked-format.md` | Container field tables, section order/alignment, path policy, pak/WHALED/WHLPATCH layouts, and the documented validation lists. |
| `docs/asset-security.md` | Threat model, manifest/file/entry budgets, rejection rules, FNV-is-not-a-signature gap. |
| `docs/design/language-boundaries.md` | Rust is a safety-critical leaf behind a process or C ABI; no engine rewrite or hot-path ownership; the opt-in staticlib uses Corrosion. |
| `engine/asset/include/whale/asset/CookedFormat.h` | Current mesh major is 2 (line 34), max 8 LODs (line 44), flags (39-40), and the 48-byte LOD record (117-129). |
| `engine/asset/src/CookedMesh.cpp` | Payload hash zeroes the 16 hash bytes (56-65); sections must be 16-aligned, ordered, and in range (217-261); LOD tiling and per-level index checks (318-375); meshlet range/micro-index checks (394-442). |
| `engine/asset/src/CookedTexture.cpp` | Payload hash construction (31-40); format block table and row-pitch/mip-size math (55-118); mip table order/alignment/overlap checks (321-373). |
| `engine/asset/src/Manifest.cpp` | Canonical relative path policy (57-81); codec range 0..2 (95-98); count plausibility (350-354, 389-395); duplicate product/path checks (417-425); duplicate asset ID check (473-487). |
| `engine/asset/src/Pak.cpp` | Header/section/hash validation (404-479); sorted identity, data range, codec, path and path-hash checks (484-607); per-entry content hash and zstd read (638-715); path normalization/traversal policy (140-172). |
| `engine/asset/src/Hash.cpp` | FNV-1a 128 offset/prime and the `(hi,lo)` multiply (8-67); `hash_combine` is FNV over both pairs (110-115). |
| `engine/asset/src/Delta.cpp` | WHALED 64-byte header fields and exact payload-size rule (40-85); base size/hash checks and decoded-size check (157-208). |
| `engine/asset/src/PatchManifest.cpp` | WHLPATCH header/payload fields, normalized path/identity checks, duplicate paths, and chain hash (132-362). |
| `resources/godot/core/io/file_access_pack.cpp` | PCK directory records carry path, offset, size, 16-byte MD5, and per-file removal/delta/encrypted flags (352-370); header magic/version/flags and file-base/dir-offset arithmetic (218-350); pack reads clamp to `pf.size` (430-494). |
| `resources/kohi/kohi.core/src/serializers/kasset_image_serializer.c` | Image deserialization checks magic, asset type, and `data_block_size + sizeof(header) == size` (58-102) but does not validate dimensions; the auditor therefore checks every count/size before use. |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/ProductAsset.cpp` | A product is valid only when it exists on disk (21-37); its hash is recomputed from the file (99-102). |
| `resources/o3de/Code/Tools/AssetProcessor/native/AssetManager/assetProcessorManager.cpp` | Duplicate product SubIDs fail the job (1017-1038); missing/invalid output products fail validation (1099-1113). |
| `resources/o3de/Code/Tools/AssetProcessor/AssetBuilderSDK/AssetBuilderSDK/AssetBuilderSDK.cpp` | `JobProduct` carries product file name, asset type, and stable SubID (677-713). |
| `resources/o3de/Code/Tools/AssetProcessor/native/FileProcessor/FileProcessor.cpp` | Source paths are made relative to the scan folder before database insertion (74-110). |

Additional O3DE files inspected for product-validation shape:
`native/AssetManager/ProductAsset.h`, `native/AssetManager/AssetCatalog.cpp`,
`native/AssetManager/assetProcessorManager.h`,
`AssetBuilderSDK/AssetBuilderSDK/AssetBuilderSDK.h`, and
`native/FileProcessor/FileProcessor.h`. The concrete checks used are in the
table above.
