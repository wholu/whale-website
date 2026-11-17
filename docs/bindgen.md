---
title: "Bindgen (M17.2)"
---
# Bindgen (M17.2)

M17.2 generates the native/scripting boundary from the M17.1 C++ reflection
registry. The reflection manifest is the single contract: the C ABI, the C#
mirrors, and the schema hash are all produced from the same deterministic
metadata, so a stale or mismatched binding fails before managed code runs.

This milestone ships the manifest dump, the C ABI generator, the C# mirror
generator, golden tests, and a compiled struct round-trip. The real gameplay
surface is wired in by M17.3 (`docs/gameplay-scripting.md`), which runs the same
dump/generator over `Transform`, `Name`, and `SpinnerComponent` as part of the
build.

## Pipeline

```
engine/reflection registry
        |
        v
whale_reflect_dump  --output manifest.json
        |
        v
whale_bindgen --manifest manifest.json
        |-- Bindings.g.h        C ABI types, accessor prototypes, descriptor table
        |-- Bindings.g.cpp      accessor bodies, static_asserts, descriptor table
        |-- Math.g.cs           Vec2/3/4, Quat, Mat4 mirrors
        |-- Components.g.cs     Entity/Asset/String handles, enums, struct mirrors
        `-- manifest.json       names, native sizes/offsets, schema hashes
```

The dump executable is deliberately graphics- and scene-independent in this
build. It registers the representative types in
`tools/bindgen/fixtures/BindingFixture.h`; the production dump will register the
real scene/asset components once the M17 scene integration lands. The tool and
fixture build with `WHALE_BUILD_GRAPHICS=OFF`.

## Commands

```powershell
# Emit the reflection manifest from the compiled fixture/registry.
build/windows-x64/bin/whale_reflect_dump.exe --output manifest.json

# Generate all artifacts.
build/windows-x64/bin/whale_bindgen.exe `
  --manifest manifest.json `
  --header Bindings.g.h `
  --source Bindings.g.cpp `
  --csharp Generated `
  --include BindingFixture.h

# CI clean-tree check: fail if any generated file is stale.
build/windows-x64/bin/whale_bindgen.exe --manifest manifest.json ... --check
```

`--include` names the aggregate header that declares the native C++ types used
by the generated accessor bodies. `--namespace` defaults to
`Whale.Scripting.Generated`. `--descriptor-prefix` renames the three descriptor
globals (`<prefix>bind_types`, `<prefix>bind_type_count`,
`<prefix>bind_manifest_hash`); the default is `whale_`, and M17.3 uses
`whale_gameplay_` so the gameplay manifest and the fixture goldens can be linked
into one test binary. The generated `.cpp` includes the *file name* of the
`--header` output, so different manifests can use distinct header names
(`GameplayBindings.g.h` vs. `Bindings.g.h`).

### Regenerating the committed goldens

The files under `tools/bindgen/tests/expected/` are the reference output of the
commands above over the fixture, and they encode host-ABI numbers (see
[Known limitations](#known-limitations)). Regenerate them in the configuration
you want the goldens to describe — the default Windows x64 debug lane today:

```powershell
\$tmp = "$env:TEMP/whale-bindgen-golden"
build/windows-x64/bin/whale_reflect_dump.exe --output "\$tmp/manifest.json"
build/windows-x64/bin/whale_bindgen.exe --manifest "\$tmp/manifest.json" `
  --header "\$tmp/Bindings.g.h" --source "\$tmp/Bindings.g.cpp" `
  --csharp "\$tmp" --include BindingFixture.h
copy "\$tmp/Bindings.g.h", "\$tmp/Bindings.g.cpp", "\$tmp/manifest.json" tools/bindgen/tests/expected/
copy "\$tmp/Math.g.cs", "\$tmp/Components.g.cs" tools/bindgen/tests/expected/
```

The two generated C# files are named after their content (`Math.g.cs`,
`Components.g.cs`); both land in the `--csharp` directory. `tests/CMakeLists.txt`
probes whether the committed `Bindings.g.cpp` compiles on the configuring host
and skips the bindgen cases with a configure-time message when it does not — a
stale golden no longer breaks the build of `whale_tests`, but it does drop that
coverage until the files are regenerated on the lane being validated.

## Manifest and schema identity

The JSON manifest records, for every type:

- canonical reflection name and stable `type_id` (FNV-1a of the name);
- `schema_hash` from `reflection::compute_schema_hash`;
- category (`struct`/`enum`), native size/alignment, and `TypeFlags`;
- fields in declaration order with native offset, element size, alignment,
  element count, kind, and `FieldFlags`;
- enum entries in macro order.

`manifest_hash` is FNV-1a over the sorted `(name, id, schema_hash, size,
alignment, flags, base)` records. It is emitted as
`WHALE_BINDINGS_MANIFEST_HASH` in C/C++ and `Bindings.ManifestHash` in C#. The
bootstrap compares this value (and per-type schema hashes) before accepting a
script generation.

## Boundary rules

| Reflection kind | C ABI mirror | C# mirror | Notes |
|---|---|---|---|
| `bool` | `uint8_t` | `byte` | never a C# `bool` in the mirror |
| fixed-width ints | `int8_t` ... `uint64_t` | `sbyte` ... `ulong` | explicit widths |
| `float` / `double` | `float` / `double` | `float` / `double` | |
| `vec2/3/4`, `quat`, `mat4` | `WhaleVec*`, `WhaleQuat`, `WhaleMat4` | `Vec*`, `Quat`, `Mat4` | passed by value; `Mat4` is 64 bytes, column-major |
| `entity` | `WhaleEntity { uint32_t value; }` | `Entity` | 20+12 packed; documented 32-bit exception |
| `asset` | `WhaleAssetHandle { uint64_t value; }` | `AssetHandle` | zero is invalid |
| `enum` | fixed-width typedef + constants | enum with matching underlying type | never a C `enum` (ABI is `int`) |
| `string` | `WhaleStringHandle { uint64_t value; }` | `StringHandle` | opaque handle; no raw pointer crosses |
| `custom` / `auto` | rejected | rejected | use a future nested visitor |
| arrays | fixed inline array | `fixed T[N]` | primitive element types only in M17.2 |

The ABI layout is **computed**, not copied from native offsets. A string occupies
8 bytes in the mirror instead of `sizeof(std::string)`, so fields after a string
move. The generator emits explicit padding fields in both the C header and the
C# struct, and `Bindings.g.cpp` asserts every mirror offset with `offsetof`.
Pure blittable structs additionally assert native size equals ABI size and use a
single `memcpy`; string-bearing structs copy field by field and zero/ignore the
opaque string handle. A string is read or written only through the two-pass
UTF-8 bridge (`byte* data`, `int32_t length`), never by copying `std::string`
storage.

## Generated accessors

For every struct type the C++ source emits:

```cpp
int32_t whale_bind_<Type>_to_abi(const void* source, WhaleBind_<Type>* out);
int32_t whale_bind_<Type>_from_abi(const WhaleBind_<Type>* source, void* out);
```

Both reject null pointers with `WHALE_BIND_INVALID_ARGUMENT`. Every string field
also gets a two-pass bridge:

```cpp
int32_t whale_bind_<Type>_<field>_get(const void* source, char* buffer, int32_t capacity);
int32_t whale_bind_<Type>_<field>_set(void* target, const char* data, int32_t length);
```

`get` with `(nullptr, 0)` returns the required UTF-8 byte count; a second call
copies up to `capacity` bytes (no NUL terminator). `set` assigns exactly
`length` bytes and clears the value when `length == 0`.

The C# mirror adds `Size`, `SchemaHash`, per-field `Offset_*` constants, and:

```csharp
public static T Read(ReadOnlySpan<byte> source);
public readonly void Write(Span<byte> destination);
```

There is no `ref T` into component pools and no cached pointer. A component
bridge will call the accessors (or the eventual read/write ABI) with a copied
payload.

The descriptor table exposes the same data at runtime:

```c
const WhaleBindTypeDesc whale_bind_types[];
const uint32_t whale_bind_type_count;
const uint64_t whale_bind_manifest_hash;
```

Each `WhaleBindTypeDesc` has native size/alignment, ABI size, field count, and a
`WhaleBindFieldDesc[]` carrying both native and ABI offsets.

## Tests

- `tools/bindgen/tests/test_bindgen.cpp` checks deterministic dumps, JSON
  round-trip, rejection of non-blittable/malformed kinds, golden C/C#/JSON
  artifacts, manifest hash agreement, and round-trips `DemoTransform`,
  `DemoMatrixHolder`, and the string-bearing `DemoCharacter`.
- The committed `Bindings.g.cpp` is compiled into `whale_tests`, so every
  `static_assert` (sizes, offsets, trivially-copyable) must hold on the build
  platform.
- `whale_bindgen --check` is the CI clean-tree guard.
- The generated C# files were also compiled with the .NET 10 SDK during
  development (`AllowUnsafeBlocks=true`); the repository test suite does not
  yet run a C# compile step.

## Prior art reviewed

Read for concepts only; no code was copied.

- Lumina: `DotNetHost.{h,cpp}`, `ManagedTypeRegistry.{h,cpp}`,
  `ScriptSchemaCodec.{h,cpp}`, `LayoutRegistry.h`, `CSharpLayoutChecks.cpp`, and
  `LuminaSharp.Generators/{NativeCallGenerator,ManagedExportGenerator}.cs`.
  Key ideas: versioned schema wire with magic/version and per-record parsing;
  per-generation managed-type stages whose teardown runs in reverse; static
  size/offset asserts plus a registered native-size table checked by the managed
  layout validator; string arguments as `(byte*, int)` UTF-8 with a two-pass
  return buffer; `bool` as byte and `FEntity` as `uint`.
- B3D: `bsfScript/B3DManagedTypeUtility.{h,cpp}`,
  `B3DScriptReflectableWrapper.cpp`, `B3DScriptObjectWrapper.{h,cpp}`, and
  `bsfMono/B3DMonoManager.cpp`. Key ideas: per-native-RTTI wrapper metadata with
  explicit create/get callbacks, generated typed wrappers instead of runtime
  reflection, and the domain-unload limitation that argues against Mono.
- Godot: `modules/mono/editor/bindings_generator.{h,cpp}` and the C# source
  generators under `Godot.NET.Sdk/Godot.SourceGenerators`. Key ideas: generate
  C# from the class database into deterministic `Generated/GodotObjects` files,
  one type per file, with native method plumbing generated rather than
  hand-written; source generators are reserved for user-script glue.

## Out of scope / next

- Hot reload, generation validation, and property rebinding are implemented by
  M17.3 in `engine/scripting/gameplay`; this document owns the manifest and
  generator contract they consume.
- Functions, events, attributes, nested custom structs, and non-primitive
  arrays: later bindgen revisions.
- NativeAOT/static export mode.

## Known limitations

- The committed goldens are generated for the desktop ABI used by this feature,
  and that ABI is a *configuration* choice as well as a platform one: MSVC's
  standard library grows `std::string` from 32 bytes to 40 when the debug CRT is
  selected (`_ITERATOR_DEBUG_LEVEL=2` adds the container proxy), so a golden
  generated by a debug build does not compile in a release build of the same
  compiler. M17.1's `schema_hash` includes `sizeof(std::string)` and the native
  offsets of fields after a string, so a string-bearing fixture (and its
  goldens) can differ between MSVC/Clang-cl and libstdc++ ABIs as well. Pure
  blittable types are stable on supported 64-bit little-endian targets. M17.3
  should normalize string storage out of the schema identity or generate per-ABI
  goldens; until then `tests/CMakeLists.txt` probes the committed golden and
  skips the cases on a host whose ABI differs.
- The dump currently binds the fixture types in `tools/bindgen/fixtures`. The
  real gameplay surface is registered by
  `engine/scripting/gameplay/src/GameplayTypes.cpp` and dumped by
  `whale_gameplay_dump`; scene/asset/audio/animation components beyond that are
  still future work.
- `--check` is implemented but not yet a required CI step. Add it to CI together
  with a managed `dotnet build` of the generated C# files.
- Hot reload, schema-diff migration, functions, events, and nested custom types
  are not implemented in this milestone.
