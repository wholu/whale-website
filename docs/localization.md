---
title: "Localization"
---
# Localization

Three pieces, each of which is a real blocker for a store release:

1. A string catalog per language with a fallback chain (`game::Localization`).
2. A font atlas that can actually draw the language (`ui::FontSpec`).
3. A CI gate that fails when the UI asks for a string nothing provides.

## Catalogs

`<assets>/locale/<id>.json`, or any directory passed with `--locale-dir`:

```json
{
  "meta": { "language": "vi", "name": "Tiếng Việt" },
  "strings": {
    "hud.title": "sân trong cá voi",
    "hud.achievements": "thành tựu {unlocked}/{total}",
    "item.count/one": "{count} quả",
    "item.count/other": "{count} quả"
  }
}
```

`meta.name` is what the language picker shows, in the language itself - an
English speaker looking for Japanese finds 日本語, not "Japanese". Unknown keys
are ignored so a newer translation pipeline can add fields.

```cpp
game::Localization l10n = game::make_default_localization();  // built-in English
l10n.load_directory("assets/locale");
l10n.set_language("vi");
l10n.tr("hud.player", {{"speed", "4.2"}, {"state", l10n.tr("hud.grounded")}});
```

### Fallback order

`pt-BR` → `pt` → `en` → the key itself. A half-finished translation therefore
shows English in the gaps, which a translator can see and fix, instead of empty
labels. Every key that no loaded catalog has is recorded in `missing_keys()` and
returned as the key text, so it is visible on screen and machine-readable at the
same time.

### Placeholders are named

`{fps}`, `{state}`, `{count}` - never positional. A language that puts the unit
first ("{ms} ms   {fps} FPS") reorders the sentence without reordering the
arguments. An unknown placeholder is left verbatim rather than blanked, so a
typo stays visible.

### Plurals: two forms, and no pretending

`tr_count(key, n)` picks `key/one` when `n == 1` and `key/other` otherwise, then
substitutes `{count}`. That is correct for English, German, Spanish, Italian,
Portuguese and Vietnamese, and it degrades to a single form for Japanese, Korean
and Chinese (which have no plural inflection - `other` alone is right).

It is **not** correct for languages with more than two forms: Russian, Polish,
Czech, Arabic, Irish, Welsh and others need plural categories selected by CLDR
rules on the number. Those are deliberately unsupported rather than silently
mistranslated. Supporting them means adding a per-language rule function keyed on
the locale id; the catalog format already accepts `key/few`, `key/many` and
`key/zero`, so only the selector needs to learn the rules.

## Fonts

The engine's UI font is ImGui's built-in bitmap atlas: 13 px, ASCII only. Any
localized build must supply real fonts, or Vietnamese diacritics, Cyrillic and
CJK render as boxes. `ui::FontSpec` (set before `ImGuiLayer::initialize`) takes:

| Field | Meaning |
|---|---|
| `primary_path` | The UI typeface. Empty keeps the built-in bitmap font. |
| `fallback_path` | A second font merged into the same atlas, used only for codepoints the primary lacks. |
| `cjk_ranges` | Adds common simplified Chinese + Japanese + Korean ranges to the fallback. |
| `vietnamese_ranges` | Adds Vietnamese precomposed characters to the primary; Latin-1 alone drops `ế`. |
| `size_px` | Logical size; ImGui scales it by the monitor DPI (`io.ConfigDpiScaleFonts`). |

The atlas is built once, with the backend, during `initialize()`. That is on
purpose: adding a font after the first frame would mean rebuilding the font
texture mid-session, and a language switch would then need a GPU texture swap in
the middle of a menu. Loading the CJK fallback up front costs a few megabytes of
atlas and makes a runtime language switch a pure string change.

`whale_game` accepts `--ui-font <file>` and `--fallback-font <file>`; when the
chosen language needs CJK and no fallback was given, it logs one warning at
startup instead of shipping tofu boxes silently. The HUD shows `font:` so a
support log answers "why do my glyphs look wrong" without a rebuild.

What is still missing for a full localization pipeline: no glyph atlas fallback
chain at the OS level (the project must ship or point at its own font), no
right-to-left layout (`ar`, `he` need mirroring in the widget layer, not the
catalog), and no length-aware layout - a German string can still be 40 % wider
than its English original, so UI panels are sized for the longest language you
ship.

## Switching at runtime

The pause menu lists every loaded language by its native name and switches
immediately; the choice is written to `settings.json`. Strings are looked up per
frame, so nothing is cached and nothing needs a restart.

## CI gate

`--strict-locale` makes the process exit with code 2 when the UI requested a key
no catalog provides, after logging each one. Combined with a full playthrough or
a UI smoke run, that turns "we shipped a raw key" into a red build.

```sh
whale_game --locale-dir assets/locale --language de --strict-locale --frames 600
```

## Verification

`tests/unit/game/test_localization.cpp` covers: the built-in English table
having no duplicates and covering every key the UI asks for, the exact → base →
English fallback chain, unknown-language refusal, named placeholders and
reordered translations, unbalanced braces, two-form plurals with and without
suffixed keys, missing-key tracking (recorded once, sorted), document validation
(missing meta, missing `strings`, non-string value, absurd key length), directory
loading with one deliberately broken file, and CJK detection.

Runtime verification on Windows: `--language vi` with `--ui-font arial.ttf` draws
the HUD and pause menu in Vietnamese with correct diacritics; `--language zh`
with `--fallback-font msyh.ttc` renders real Han glyphs, and keys missing from the
Chinese catalog show the English text through the fallback chain.
