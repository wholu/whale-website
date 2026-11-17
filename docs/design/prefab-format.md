---
title: "Prefabs and Level Instances (E2)"
---
# Prefabs and Level Instances (E2)

Status: implemented. This document is the E2 contract for `.whaleprefab` assets,
scene-level instance tables, override diffs, nested prefabs, migration, and the
headless test gate. The editor UI is a thin caller; all semantics live in
`engine/editor/{include/whale/editor/Prefab.h,src/Prefab.cpp}` and are tested without
a graphics device.

## 1. Asset format

`.whaleprefab` is a deterministic, line-oriented text document. Lines are UTF-8; a
parser must accept `\r\n` and ignore unknown header/node keys so a newer editor can
add fields without breaking an older one.

```
whaleprefab 2
name=MyPrefab
id=0123456789abcdef:fedcba9876543210
revision=3
root=1
next_local_id=4
next_ref=4
node 1 1 0
name=Root
transform=1,2,3;0,0,0,1;1,1,1
component TransformComponent 1 <hex>
component NameComponent 1 <hex>
endnode
node 2 2 1
name=Child
nested=0123456789abcdef:fedcba9876543210
endnode
```

- `name` is percent-encoded; `id` is the stable 128-bit `asset::AssetId` from the
  asset sidecar (`hi:lo`). Nested references use the same identity, never a path.
- `node <local_id> <ref> <parent_local_id>` is preorder; `parent_local_id == 0`
  marks the single root. `local_id` is a stable `u64`. `ref` is a dense `u32` token
  used by the scene component codecs when a payload contains an entity reference
  (the codec contract is `u32`, so a `u64` cannot be written directly). Refs are
  never reused when a node is removed, so old payload references stay resolvable.
- `component <name> <version> <hex>` is the exact scene `ComponentRegistry`
  payload. The editor does not interpret fields; unknown or version-mismatched
  components are dropped one by one on instantiate (matching the scene loader).
- `nested=<asset id>` makes the node the root of a nested prefab. Its children come
  from that asset, not from the outer file. A missing nested asset fails the
  instantiate (after rollback) and is reported; it is never flattened silently.
- `revision` moves whenever authored data changes. Instances remember the revision
  they last applied so a parent edit can be flagged as stale.

Saving is atomic (`.tmp` + rename) and byte-stable for an unchanged asset: nodes
keep their capture order, component records sort by registry name, and every value
uses a locale-independent formatter.

## 2. Capturing a subtree

`Prefab::capture(scene, root, components, name, nested_scene?, id?)` walks the
subtree in preorder (root first, siblings in hierarchy order) and:

1. assigns a fresh `local_id` and `ref` to each captured node;
2. writes every registered component through its normal save function;
3. remaps entity references through the ref table, clearing references that leave
   the captured subtree (a prefab may not alias a scene entity);
4. records the local transform and name as readable fields as well as in the
   component payloads;
5. when a nested-instance scene is supplied, turns any captured instance root into
   a `nested=` node and skips its descendants instead of flattening them.

Flattened copies are not reversible, so the tool exposes capture-from-subtree and
reports what nested placements were preserved instead of guessing.

## 3. Scene instance table

The scene document is JSON v2. v1 entities load as ordinary entities; v2 adds an
optional top-level `extensions` object. E2 registers one extension, `prefabs`:

```json
"extensions": {
  "prefabs": {"version": 2, "data": "whaleprefabstate 2\n..."}
}
```

The extension payload is line-oriented and stores only stable, serial-id-based
information:

```
whaleprefabstate 2
instance <root_serial> <asset_id> <parent_serial|-> <parent_local_id> <revision>
node <root_serial> <local_id> <entity_serial>
override <root_serial> <local_id> <component> <field|-> <value_hex> <base_hex|!>
added_component <root_serial> <local_id> <component>
removed_component <root_serial> <local_id> <component>
removed_node <root_serial> <local_id>
```

- `instance` is the placed prefab root. Nested instances point at the hosting
  instance root and the outer local ID that hosts them.
- `node` is the local-ID-to-entity map. Overrides resolve through this map, never
  through names.
- Root/entity references are scene serial ids; `SceneDocument::snapshot()` therefore
  captures the tables together with the entities. Structural undo restores both
  exactly (including entity handles).
- Ordering is deterministic: instances by root serial, nodes by local ID,
  overrides by `(instance, local_id, component, field)`.

A v1 scene has no `prefabs` extension. Saving any scene writes v2; a v2 document
without prefab placements emits no `extensions` object.

## 4. Overrides

An override key is `(instance, local_id, component, field)`, the E2 brief's sparse
diff. `field` is empty for a whole-component payload.

- `TransformComponent` exposes `position.x/y/z`, `rotation.x/y/z/w`, and
  `scale.x/y/z` as independent fields. Each value is one little-endian `f32`.
- `NameComponent` exposes `name`.
- Every other component is a whole-component override. Reflection does not expose
  arbitrary fields to this layer, so pretending otherwise would be lossy. The
  payload stays in the prefab's ref encoding, so an override can be re-applied
  after a reload.
- The placed root transform is not a divergence: it is the instance's placement.
  `capture_overrides` skips the root transform but preserves any explicit root
  transform key. Root placement wins on refresh unless such a key exists.

`capture_overrides(instance)` rebuilds the ledger from the live scene:

- changed transform fields/name/components become overrides;
- a component the prefab does not ship becomes an `added_component` record;
- a missing prefab component becomes a `removed_component` record;
- unchanged leaves clear their old key.

`revert_override(key)` restores only that key from its stored baseline. It never
resets the component or the instance. `revert_overrides(instance)` does that for
every key of one instance.

Each override also stores the prefab baseline it replaced. On refresh, if the
current prefab baseline differs from that stored base, the refresh reports a
`PrefabConflict` and keeps the override. This is the "lists conflicts and never
overwrites an override" rule.

## 5. Instantiate, unpack, refresh

**Instantiate** creates the full subtree in one call:

1. pre-create every entity so component reference remapping is complete;
2. load components through the registry codecs (unknown component: drop only that
   component and log);
3. apply transforms, names, and hierarchy (parents before children);
4. for each nested node, recursively instantiate its asset, reusing the outer node
   entity as the inner root;
5. set the placement transform on the outer root and parent it if requested.

Any failure (cycle, missing nested asset, entity exhaustion) destroys every entity
and instance record created by that call. Cycles are rejected both by
`Prefab::validate_nesting` and by the runtime asset stack.

**Unpack** removes the instance record and every nested record while keeping all
entities, components, and override-applied values. Undo restores the records
through the scene snapshot extension.

**Refresh** re-applies prefab data to one instance:

- root placement is preserved;
- non-overridden component payloads are replaced, name/transform fields are
  updated, and components deleted from the prefab are pruned;
- `added_component`/`removed_component`/`removed_node` records are respected;
- nodes added to the prefab are created; nodes removed from the prefab are pruned
  unless they carry overrides (then a conflict is reported);
- nested instances refresh recursively;
- `applied_revision` is updated.

`refresh_all()` visits every outermost instance. There is no automatic push from an
instance to its asset: `plan_apply(instance)` reports every instance of the same
asset and the number of overrides the editor would be touching before a write.

## 6. Migration and failure behavior

- `.whaleprefab` v1: no `ref`, `revision`, `next_*`, or `nested` fields. The upgrader
  assigns refs by document order, derives the counters, sets revision 1, and writes
  v2 on the next save.
- Scene v1: loads as ordinary entities; the prefab extension is absent. Saving
  writes v2.
- Unknown `.elprefab` node/header keys are ignored for forward compatibility.
- Unknown component records are preserved in the asset file and dropped only for
  the entity that cannot load them.
- A malformed scene extension fails the whole scene load before any table is
  committed; the scene loader's own two-pass validation keeps the previous scene
  untouched on failure.

## 7. Tests and gate

`tests/unit/editor/test_prefab.cpp` covers the E2 gate without a GPU:

| Test | Gate |
|---|---|
| `prefab_round_trip_preserves_stable_ids_and_payloads` | `.whaleprefab` round-trip, stable IDs/refs, byte-stable save |
| `prefab_instantiates_one_hundred_instances` | 100 placements, hierarchy and per-instance transforms |
| `prefab_override_diff_and_selected_revert` | override diff, selected-key revert |
| `prefab_nested_override_survives_refresh_and_reports_conflict` | nested override survives refresh, conflict on moved baseline |
| `prefab_instantiate_and_unpack_undo_are_exact` | instantiate/unpack undo restores entities, handles, and tables |
| `prefab_v1_document_migrates_to_current_format` | v1 prefab upgrader |
| `prefab_nested_cycle_is_rejected_at_instantiate` | cycle rejection and full rollback |
| `prefab_instance_table_round_trips` | instance/override table persistence |

`tests/unit/editor/test_scene_serialization.cpp` additionally checks that a scene
v1 document loads as ordinary entities and saves as v2.

## 8. Editor integration

`EditorApp` owns a `PrefabLibrary` and a `PrefabScene`, registers the scene text
extension on the document, and exposes:

- **Prefab > Create From Selection** (`Prefab::capture` -> `assets/<name>.whaleprefab`);
- **Prefab > Unpack Selected Instance** (`PrefabScene::unpack` inside one snapshot
  history transaction);
- **Prefab > Refresh All Instances** (lists conflicts in the status line);
- asset-browser double-click / context **Instantiate Prefab** for `.whaleprefab`;
- hierarchy context **Unpack Prefab** when the selected entity is an instance root.

Every mutation goes through `SceneSnapshotHistory`, so undo is one exact snapshot
even when the operation touched entities, nested records, and override keys.

## Sources read

| Path | Concrete fact used |
|---|---|
| `resources/godot/scene/resources/packed_scene.cpp` | `_instantiate` at `:226` builds nodes from state; `:304` gives nested scenes `GEN_EDIT_STATE_INSTANCE`; editable instances and per-node property state drive inheritance |
| `resources/godot/scene/resources/packed_scene.h` | `SceneState::NodeData {parent, owner, type, name, instance, index, properties}`; `GenEditState` has DISABLED/INSTANCE/MAIN/MAIN_INHERITED |
| `resources/LuminaEngine/Engine/Source/Runtime/Source/Assets/AssetTypes/Prefabs/Prefab.h` | `Instantiate` returns the new root; `RefreshInstance` diff-applies by `StableID`; root world transform is preserved; `ResolvePrefabComponentPtr` is the per-leaf baseline |
| `.../Prefabs/PrefabComponents.h` | `SPrefabInstanceComponent {SourcePrefab, StableID, bIsRoot, AppliedRevision}`; ledger has property overrides, added/removed components, removed entities |
| `.../Prefabs/PrefabOverride.h` | `CollectOverriddenLeaves` emits delimiter-joined leaf paths; `ApplyInheritedLeaves` copies every non-overridden leaf and preserves overrides |
| `.../Prefabs/Prefab.cpp` | `CopyRegistry` clears references escaping the copied set (`:566-570`); `Instantiate` writes one instance component per copied entity (`:630-649`); `RefreshInstance` indexes both sides by StableID (`:748-770`) |
| `resources/UnrealEngine/Engine/Source/Editor/LevelInstanceEditor/Private/LevelInstanceEditorModule.cpp` | `:96-110` edit action enters the level asset and its description says changes apply to the asset and every other instance; `CanEnterEdit` gates the action |
| `resources/UnrealEngine/Engine/Source/Editor/LevelInstanceEditor/Private/LevelInstanceActorDetails.cpp` (file inventory) | Level Instance details are a separate editor module surface, matching the E2 split between asset data and placement data |
| `docs/design/editor-tools-spec.md` | Section 5 defines `.prefab`, stable local IDs, `(instance, local_id, component_type, field)`, revert-only-selected, cycle rejection, refresh conflicts, snapshot undo, and v1/v2 migration; section 10 maps E3 acceptance |
| `engine/scene/src/SceneSerialization.cpp` | Hand-rolled deterministic JSON writer/parser, serial ids, component payload validation before mutation, external codec hooks |
| `engine/editor/src/SceneEdit.cpp` | `SceneSnapshotHistory` is the exact structural undo mechanism restored by full document snapshot |
| `engine/editor/src/SceneDocument.cpp` | `snapshot()`/`restore()` already provide the byte-identical document round-trip used by undo |
