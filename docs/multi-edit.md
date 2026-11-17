---
title: "Multi-edit and Property Matrix (E5)"
---
# Multi-edit and Property Matrix (E5)

Status: implemented behind the editor's existing reflection registry. The headless model
(`MultiEdit`, `PropertyMatrix`) builds in every configuration; the two ImGui surfaces are
part of `whale_editor_app`.

## Selection model

The hierarchy and viewport keep the ordered `Selection` set. When more than one entity is
selected:

- the Inspector shows the **intersection** of reflected components, not just the active
  entity's components;
- every property is compared byte-wise across all targets;
- a mixed property renders an em dash (`—`) as the drag format, so the widget still edits
  the value while making the disagreement visible;
- vector kinds (`Vec2`, `Vec3`, `Vec4`, `Quat`, `ColorSrgb`) carry a per-lane mask. Mixed
  lanes show `X —`, `Y 2.00`, ... and an edit writes only The features that actually changed.
  The features the targets disagree on stay mixed instead of collapsing to the active entity;
- `PropertyReadOnly` rows render disabled and are excluded from batch writes;
- kinds without a byte-safe editor (today: `String`, which owns storage) render a disabled
  row with the type name instead of disappearing;
- tag components show "Tag component present on all N entities".

The active entity remains the source value for the next gesture. Renaming is still a
single-entity operation (the name is the inspector header); the batch paths never
`memcpy` a `std::string`.

## Batch transaction and undo

`MultiEditTransaction::begin` snapshots the **whole component** for every target. The
first changed frame opens the transaction; later frames write through it; release (or a
discrete click) calls `commit`, which records one `UndoStack` entry named
`Set <Property> on <N> entities` with all targets' before/after bytes. A gesture that
changed nothing records nothing. Undo/redo skip targets that were destroyed or lost the
component in the meantime, and mark `TransformComponent` dirty so matrices and the
viewport follow the restored value.

`cancel()` restores every baseline without touching history; the panel uses it when it
closes or the operation is abandoned.

## Property Matrix

Open it with **Window > Property Matrix** or run `whale_editor --multi-edit-demo`. Rows are
the current selection, sorted by name. The component combo lists the component types
present on every selected entity; the default is the common component with the most
properties.

- Columns are pinned reflected properties. The default pins the properties the rows
  disagree on (up to 8), falling back to the first six when the rows agree.
- The **Columns** popup filters by label/category and toggles pins.
- The row filter, **All**, and **None** operate on visible rows. Shift-click ranges use
  visible positions, so hidden rows are not swept into the selection.
- Cell edits apply to every selected row, or only the clicked row when it is unselected.
  This is the `FBulkEdit` model from Lumina: targets, source, property, and per-target
  baselines are captured at the start; `finish` records one transaction.
- A type that is not present on every row makes the matrix read-only with an explanation
  (`"2 of 5 selected entities lack Editor Material."`); row selection still works.
- Read-only properties show values but never edit. Unsupported kinds show the kind name.
- Rows are drawn through `ImGuiListClipper`, and the name column/header are frozen with
  `TableSetupScrollFreeze(1, 1)`, so a 100-entity selection stays a constant-cost draw.

## Tests

`tests/unit/editor/test_editor_multi_edit.cpp` (headless, graphics disabled):

- component intersection and inspector order;
- mixed scalar/vector values, per-lane masks, read-only and unsupported kinds;
- 100-entity batch edit as exactly one undo entry, undo and redo;
- no-op commit and `cancel()` restore;
- lane-only writes preserving mixed Y/Z;
- matrix rows/columns/filters and shift-range selection that skips hidden rows;
- selected-row cell edit as one undo entry, unselected-row edit touching only itself;
- mixed-component selection read-only, and no common component.

## Screenshot and manual smoke

```sh
build/windows-x64/bin/whale_editor --frames 2 --multi-edit-demo \
  --width 1600 --height 900 --ui-scale 1 --no-validation \
  --screenshot docs/screenshots/editor-multi-edit.ppm
```

`--multi-edit-demo` selects the five renderable default-scene entities, makes the active
entity `Box`, seeds differing metallic/roughness values, opens the Property Matrix, and
leaves the file untouched. Convert the PPM to PNG for the documentation image
(`docs/screenshots/editor-multi-edit.png`).

## Limits and follow-ups

- Reflection still has no `AssetRef`, `EntityRef`, `BitFlags`, nested struct, or array
  kind. `PropertyInfo` now carries `units` and `enum_names`, but no built-in component
  exposes an enum yet. Those kinds should be added before the material/sequencer UIs
  need them; the matrix already refuses unknown kinds instead of dropping them.
- `String` is intentionally excluded from multi-edit because the generic transaction
  snapshots raw bytes. Supporting it needs a kind-aware copy/compare/apply interface
  (or a move to reflected accessors).
- The matrix pins columns per matrix rebuild; there is no per-scene saved column set yet.
- Cell edits do not recook assets; the current components are editor-only. A future
  `RequiresRecook` flag should run the recook pass after `finish_cell_edit`, as Lumina's
  `RecookAfterEdit` does.
- PIE does not yet capture matrix history; the transaction only targets live editor
  components.

## Sources read

| File | Concrete fact used |
|---|---|
| `resources/godot/editor/inspector/multi_node_edit.cpp` | `_get_property_list` keeps only properties whose signature matches on every node (`uses == nc`); `_set_impl` creates one `"Set %s on %d nodes"` action with `MERGE_ENDS` and adds do/undo per node; per-field edits use `fieldwise_assign`. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/PropertyMatrixTool.h` | `FRow` = object + cells + selected; `FBulkEdit` captures targets, source, property, command, and per-target baselines; selected-row edits spread, unselected-row edits only itself. |
| `resources/LuminaEngine/Engine/Editor/Source/UI/Tools/PropertyMatrixTool.cpp` | `FMatrixEditCommand` snapshots every target and undoes/redoes as one command; `PinDefaultColumns` pins differing properties up to 8 and falls back to 6; `SelectRow` ranges over visible positions; `DrawGrid` uses `ImGuiListClipper` and `TableSetupScrollFreeze(1, 1)`. |
| `resources/imgui/imgui_tables.cpp` | `TableSetupScrollFreeze` at 1855, `TableNextRow` at 2061, `TableSetColumnIndex` at 2289, `TableGetSortSpecs` at 3068, `TableHeadersRow` at 3293. |
| `resources/godot/editor/inspector/editor_inspector.cpp` | Multi-object editing routes through `MultiNodeEdit` (`update_tree` at 4409; `MultiNodeEdit` checks at 866 and 4996), so the inspector property list is the shared surface. |
| `engine/editor/include/whale/editor/reflect/Property.h` | Eleven `PropertyKind` values, no asset/entity/array kind; read-only and drag flags; added `units` and `enum_names` metadata here. |
| `engine/editor/include/whale/editor/Selection.h` | Ordered selection set with a separate active entity and stale-handle pruning. |
| `engine/editor/include/whale/editor/UndoStack.h` | 128-entry closure pair stack; the transaction records one pair containing every target's bytes. |
