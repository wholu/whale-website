---
title: "Reflection (M17.1)"
---
# Reflection (M17.1)

`engine/reflection` is the C++ metadata layer that M17 bindgen, the editor, and
serializers will share. It is graphics-independent and links `whale_core` only.

This milestone ships the registry, type/field metadata, macros, generic field
access, visitor hooks, validation, and tests. It deliberately does **not**
generate code, flatten inheritance, or reflect functions/events yet (see
[Later work](#later-work)).

## Layout

| Header | Purpose |
|---|---|
| `whale/reflection/Reflection.h` | Stable ids, `TypeInfo`, `FieldInfo`, flags, registry |
| `whale/reflection/Reflect.h` | `TypeBuilder`, type traits, registration helpers, macros |
| `whale/reflection/FieldAccess.h` | Typed get/set helpers and serializer-agnostic visitors |

`engine/reflection/CMakeLists.txt` builds `whale_reflection`. `engine/CMakeLists.txt`
adds it immediately after `whale_core`; it has no dependency on `scene`, RHI,
platform, audio, physics, or scripting.

## Stable type ids

`TypeId` is the 64-bit FNV-1a hash of the fully qualified type name:

```cpp
const TypeId id = whale::reflection::hash_type_name("game::Player");
const whale::reflection::TypeInfo* type = whale::reflection::registry().find_type(id);
```

The id is deterministic across runs, processes, and platforms. It is **not**
`ComponentTypeId`: that id is process-local and assigned lazily, so it must
never be serialized. Reflection ids are for bindgen manifests, schema lookups,
and cross-process diagnostics.

`kInvalidTypeId` (`0`) is reserved. A name hash that lands on zero is remapped
to one. Collision handling is explicit: if two different names claim one id,
`register_type()` returns `RegistrationError::TypeIdCollision` and names both
types. It never aliases them silently. A 64-bit collision is not expected in
practice, and failing closed keeps manifests trustworthy.

## Registering a type

`WHALE_REFLECT` declares a metadata builder inside the type; `WHALE_REGISTER_TYPE`
creates a namespace-scope registrar. No code generator is involved.

```cpp
struct Player {
    bool alive = true;
    i32 health = 100;
    f32 speed = 5.0f;
    Vec3 position{};
    Quat rotation = Quat::identity();
    std::string name;
    u32 target = 0;          // Entity
    u64 weapon = 0;          // AssetHandle placeholder
    DamageType damage = DamageType::Physical;

    WHALE_REFLECT(Player,
        WHALE_TYPE_FLAGS(whale::reflection::TypeFlags::Component |
                       whale::reflection::TypeFlags::Serializable),
        WHALE_FIELD(Player, alive),
        WHALE_FIELD(Player, health,
                  whale::reflection::FieldFlags::Serialize |
                      whale::reflection::FieldFlags::Editor |
                      whale::reflection::FieldFlags::Range,
                  0.0, 100.0),
        WHALE_FIELD(Player, speed),
        WHALE_FIELD(Player, position),
        WHALE_FIELD(Player, rotation),
        WHALE_FIELD(Player, name),
        WHALE_FIELD_AS(Player, target, whale::reflection::FieldKind::Entity),
        WHALE_FIELD_AS(Player, weapon, whale::reflection::FieldKind::Asset),
        WHALE_FIELD_TYPE(Player, damage, DamageType))
};

WHALE_REGISTER_TYPE(Player);

// Later, on the startup path or from a test:
const whale::reflection::TypeInfo* player =
    whale::reflection::registry().find_type("Player");
```

`WHALE_REFLECT` and `WHALE_REGISTER_TYPE` must be in a public section of the type.
`WHALE_REGISTER_TYPE` is idempotent, so headers containing it may be included in
several translation units. The registration macros use a source line for their
internal static-object name; invoke each once per type (or once per enum).

Do not pass a qualified name to `WHALE_REFLECT`; the macro stringifies the token
and uses it as the canonical type name. Namespace-qualified registration is a
future bindgen concern.

### Field options

`WHALE_FIELD(Type, member, ...)` accepts three optional forms:

```cpp
WHALE_FIELD(Type, plain)                                            // Serialize
WHALE_FIELD(Type, editor_only, FieldFlags::Editor | FieldFlags::ReadOnly)
WHALE_FIELD(Type, ranged, FieldFlags::Editor | FieldFlags::Range, 0.0, 1.0)
WHALE_FIELD(Type, custom, FieldOptions{/* complete options object */})
```

The range form also adds `FieldFlags::Range`. Ranges are metadata only; the
reflection layer does not clamp values.

C++ arrays are reflected automatically:

```cpp
i32 samples[4];
WHALE_FIELD(Type, samples)  // size = sizeof(i32), element_count = 4
```

Array length is an extent, not a dynamic container length. `std::vector` and
similar containers are out of scope; a future lane can add array/map kinds with
serializer hooks.

For non-default-constructible owners, use an explicit byte offset:

```cpp
WHALE_FIELD_OFFSET(Type, member, 12, FieldFlags::Serialize)
```

`WHALE_FIELD_OFFSET` is limited to non-array members because it derives the size
from `decltype(Type::member)`.

### Shared bases

```cpp
struct Enemy : Player {
    i32 aggro = 0;

    WHALE_REFLECT(Enemy,
        WHALE_BASE(Player),
        WHALE_FIELD(Enemy, aggro))
};
```

`TypeInfo::base_id` and `base_name` record the relationship. Fields are **not**
flattened: `Enemy::fields` contains only `aggro`. Consumers that need the full
layout walk `base_name`/`base_id` themselves. Flattened layout and base
resolution are planned for M17.2/bindgen.

### Enums

```cpp
enum class DamageType : u8 {
    Physical = 1,
    Fire = 2,
    Ice = 7,
};

WHALE_ENUM(DamageType,
    WHALE_ENUM_VALUE(DamageType, Physical),
    WHALE_ENUM_VALUE(DamageType, Fire),
    WHALE_ENUM_VALUE(DamageType, Ice));
```

Enums are registered as `TypeInfo` with `TypeFlags::Enum`, one-byte/word/dword
sizes, and `EnumEntry{name, value}` records. Values are stored as `i64`; the
underlying type is available through `TypeInfo::size`. Enum field kinds are
deduced automatically from `std::is_enum_v<T>`; `WHALE_FIELD_TYPE` records the
source enum name for manifests.

## Metadata model

### `TypeInfo`

| Field | Meaning |
|---|---|
| `id` | Stable name hash |
| `name` | Canonical type name |
| `size`, `alignment` | `sizeof` / `alignof` |
| `flags` | `Struct`, `Class`, `Enum`, `Component`, `Serializable`, ... |
| `base_id`, `base_name` | Optional shared base |
| `fields` | Declaration order, stable |
| `enumerators` | Macro order, stable; empty for structs |
| `schema_hash` | Deterministic layout/name hash for bindgen |

### `FieldInfo`

| Field | Meaning |
|---|---|
| `name` | Field name |
| `type_name` | Optional custom/enum/entity/asset source name |
| `offset` | Byte offset from the owner start |
| `size` | Size of one element |
| `alignment` | Element alignment |
| `element_count` | 1 for scalars, extent for arrays |
| `kind` | Storage kind (table below) |
| `flags` | Serialize, editor, read-only, range, transient |
| `range_min`, `range_max` | Metadata range when `Range` is set |

### Field kinds

`Bool`, `Int8/16/32/64`, `UInt8/16/32/64`, `Float`, `Double`, `Vec2/3/4`,
`Quat`, `Mat4`, `String`, `Entity`, `Asset`, `Enum`, `Custom`.

`FieldKind::Auto` exists only in `FieldOptions`; a registered field never keeps
it. The primary `FieldTypeTraits<T>` classifies unknown user types as `Custom`.
Entity and asset handles are not visible to this core-only module, so they use
`WHALE_FIELD_AS` (or a module-local trait specialization).

## Type flags and field flags

`TypeFlags` values can be combined with `|`:

- `Struct`, `Class`, `Enum` are mutually exclusive categories. `TypeBuilder`
  starts with `Struct`; passing a category through `WHALE_TYPE_FLAGS` replaces it.
- `Component` marks an ECS component (already a `Struct`).
- `Serializable` marks a type that serializers may persist.
- `EditorOnly` and `Abstract` are reserved for later editor/bindgen use.

`FieldFlags` values:

- `Serialize`: binary/JSON writers should include the field.
- `Editor`: property panels should show the field.
- `ReadOnly`: editor must not write the field.
- `Range`: `range_min`/`range_max` are meaningful.
- `Transient`: excluded from persistence and diffing.

## Generic field access

Pointer access is offset-based:

```cpp
const whale::reflection::FieldInfo* health = player->find_field("health");
void* address = health->address(&player_value);        // nullptr for a null owner
const void* const_address = health->address(&const_value);
```

Typed helpers in `FieldAccess.h` validate the kind and element size before
touching memory and return `false` on a mismatch:

```cpp
bool alive = false;
i64 health_value = 0;
f64 speed_value = 0.0;
Vec3 position;
Quat rotation;
std::string name;

whale::reflection::get_bool(&player_value, *alive_field, alive);
whale::reflection::get_int(&player_value, *health_field, health_value);
whale::reflection::set_int(&player_value, *health_field, 75);
whale::reflection::get_float(&player_value, *speed_field, speed_value);
whale::reflection::set_vec3(&player_value, *position_field, Vec3{1, 2, 3});
whale::reflection::set_quat(&player_value, *rotation_field, Quat::identity());
whale::reflection::set_string(&player_value, *name_field, "Aria");
```

`get_int`/`set_int` cover signed and unsigned integers and enum storage.
`get_uint64`/`set_uint64` additionally accept `Entity` (32-bit) and `Asset`
(64-bit) fields. `get_string`/`set_string` copy because `std::string` owns
memory; they are the only helpers that can allocate/throw.

A wrong-kind call returns `false`; no type punning happens. A null owner also
returns `false`. Callers cannot discover that a field moved to a different
offset after a hot reload through this API; re-fetch `FieldInfo` from the
registry after reload.

## Serializer-agnostic iteration

Binary writers, JSON writers, and editor snapshots should not depend on each
other or on reflection internals. Both hook forms iterate fields in declaration
order and filter on `FieldFlags`:

```cpp
struct Counts {
    usize serialized = 0;
    usize editor = 0;
};

bool count(void* context, const TypeInfo&, const FieldInfo& field, void* data) {
    auto& counts = *static_cast<Counts*>(context);
    if (field.has_flag(FieldFlags::Serialize)) ++counts.serialized;
    if (field.has_flag(FieldFlags::Editor)) ++counts.editor;
    (void)data;
    return true;  // false stops iteration
}

Counts counts;
const usize visited = whale::reflection::visit_fields(
    *player_type, &player_value, &counts, count, FieldFlags::Serialize);
```

`visit_fields` is the C-compatible hook (function pointer and user context).
`for_each_field` is the allocation-free template form for in-process code:

```cpp
whale::reflection::for_each_field(*player_type, &player_value,
    [](const FieldInfo& field, void* data) {
        // writer.write(field.name, field.kind, data, field.byte_size());
    });
```

The reflection layer does not choose an encoding, endianness, text format, or
versioning policy. Those belong to `engine/scene` serialization and bindgen.

## Validation and error reporting

`Registry::register_type()` validates before taking the write lock and returns a
`RegistrationResult`:

```cpp
whale::reflection::RegistrationResult result =
    whale::reflection::registry().register_type(std::move(metadata));
if (!result) {
    // result.error, result.message, registration_error_name(result.error)
}
```

Rejected conditions include:

- empty type or field names, zero sizes, zero element counts;
- non-power-of-two alignment, or size not a multiple of alignment;
- missing/conflicting struct/class/enum category flags;
- a type naming itself as its base;
- duplicate field names, duplicate enum entry names;
- fields that fall outside the type's byte extent, or whose size disagrees with
  a fixed-width kind (`Vec3` must be 12 bytes, `Mat4` 64, an entity handle 4,
  and so on);
- inverted ranges;
- enum sizes other than 1/2/4/8;
- a second name with the same id (collision);
- a second layout for an existing name (duplicate type).

Registering an identical name and schema again is idempotent: it returns the
existing pointer. This is what makes one `WHALE_REGISTER_TYPE` per translation
unit safe. The registration helper (`register_type_or_log`) reports failures
through `WHALE_LOG_ERROR("reflection", ...)`; direct registry callers get the
structured result.

Metadata is owned by `Registry` through `std::unique_ptr` and is never removed,
so returned pointers stay valid for the process lifetime. There is no manual
`new`/`delete` in the public API; class destructors release vectors and strings.
The test suite checks that repeated registration does not grow the registry.

## Determinism and schema hashes

- `TypeInfo::fields` and `TypeInfo::enumerators` preserve declaration order.
- `Registry::types()` sorts by name, then id, on every call.
- `compute_schema_hash()` hashes the type name, size, alignment, flags, base,
  then each field's name/type/offset/size/alignment/count/kind/flags/range, then
  each enum entry's name/value. It is endian-explicit and stable across runs.
- `TypeInfo::schema_hash` is filled on registration and is the value bindgen
  should compare. Changing a field's type, name, offset, or flags changes it.

## Threading

- Registration takes an exclusive `std::shared_mutex`.
- Lookup, `type_count()`, and enumeration take a shared lock.
- `registry()` uses a function-local static, so it is safe during static
  initialization from any translation unit.
- `register_reflected<T>()` caches its result in a function-local static, so a
  type is built once per process even if several TUs contain the registrar.
- Metadata pointers remain valid after the lock is released; metadata is
  immutable once registered.
- Field reads/writes are not synchronized. The caller owns the object and must
  not mutate it concurrently, exactly like any other engine data.

`WHALE_REGISTER_TYPE` is intended for startup. Runtime registration is safe, but
consumers should snapshot `types()` rather than assume a fixed count.

## Later work

### M17.2: functions, events, attributes

- `FunctionInfo` / `EventInfo` with parameter metadata, return descriptors, and
  stable event ids (FNV-1a of `(name, field types)`).
- Attributes/metadata key-value lists (`Tooltip`, `Category`, `Min`, ...).
- Resolution of base types and flattened field iteration.
- A deterministic reflection dump consumed by `tools/bindgen`.
- Schema validation against a manifest before hot reload.

### Scene integration plan (not changed in This feature)

This feature intentionally does not edit `engine/scene`. The follow-up should:

1. Make `engine/scene` depend on `whale_reflection`.
2. Extend `ComponentInfo` with `fields`, `alignment`, and `schema_hash` sourced
   from `TypeInfo` instead of hand-written descriptions.
3. Register `TransformComponent`, `NameComponent`, `RenderableComponent`,
   `RigidBodyComponent`, `CharacterComponent`, `JointComponent`, audio and
   animation components with `WHALE_REFLECT` + module-local traits for `Entity`,
   `BodyHandle`, `AudioHandle`, etc.
4. Keep `ComponentTypeId` process-local. Serialization and bindgen key on the
   stable reflection name/id and `schema_hash`.
5. Route `TransformComponent.local` writes through `TransformSystem::set_local`
   in generated/bridged setters; reflection must not expose a raw writable
   pointer as a gameplay API.
6. Add `whale_reflect_dump` and `tools/bindgen` once function/event metadata
   exists. Bindgen emits C ABI thunks, C# mirrors, and `manifest.json`, and CI
   fails on a dirty generated diff.

### Known limitations

- No code generator, parser, or bindgen yet; macros are the only source.
- Member offsets use a live default-constructed object rather than `offsetof`,
  so reflected owners must be default constructible unless `WHALE_FIELD_OFFSET`
  is used. Non-standard-layout types are supported by this approach.
- Base fields are recorded but not flattened or validated against the base's
  layout.
- No functions, events, attributes, interfaces, or polymorphic dispatch.
- No dynamic containers (`std::vector`, maps, optional); custom types are
  opaque byte ranges until a later lane adds nested visitors.
- `std::string` fields are not POD; bindgen must use the two-pass UTF-8 bridge
  described in the M17 spec, not `memcpy` at the ABI boundary.
- The registry is immutable except for adding types; there is no unregister,
  rename, or hot-reload mutation of `TypeInfo`.
- Type names must be unique. Aliases and schema migrations are future work.
- `WHALE_REGISTER_TYPE` lives in the including translation unit. If a type is only
  referenced from a static-library `.cpp` that the linker prunes, call
  `register_reflected<T>()` explicitly from a startup function or keep the
  registrar in a header used by a live TU.

## Tests

`tests/unit/reflection/test_reflection.cpp` covers:

- registration of every field kind plus arrays and a shared base;
- offsets, sizes, alignments, element counts, flags, and ranges;
- lookup by name and id, enum registration and values;
- duplicate type/id rejection and invalid metadata;
- idempotent duplicate registration (no registry growth);
- deterministic sorted enumeration;
- concurrent lookup and concurrent registration;
- typed get/set for scalars, math types, strings, entities, assets, enums;
- direct custom-field access and array element access;
- mutable, const, filtered, and template field iteration.
