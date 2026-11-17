---
title: "Demo Content Spec: Courtyard Vertical Slice"
---
# Demo Content Spec: Courtyard Vertical Slice

Status: content plan for M14b / D3. Last updated: 2026-10-31. Content only;
engine behaviour belongs to The feature that implements it.

## 1. Slice goal and player fantasy

One walled courtyard, one anime-styled academy student, 60 seconds of
third-person play: walk from the south gate to a bronze statue, run the
colonnade, turn through a crate cluster, jump a 0.8 m crate, inspect the
plaque while an NPC novice patrols.
The interaction is **inspect plaque** at (0, 1.35, −3.9): 2.2 m range,
facing dot > 0.5.

Route: 0–6 s idle; 6–20 s walk 2.0 m/s to the statue;
20–30 s run 5.5 m/s through two 90° turns; 30–38 s turn drills around the
crates; 38–46 s jump the crate at (8.5, 0.4, 3.5); 46–54 s press **E** at the
plaque (HUD line, lamp pulses); 54–60 s 20° orbit as the NPC crosses.

## 2. Scene map

Existing world: `assets/demo/scene.json`, 40 × 40 m, bounds [−20.5, 0, −20.5]
to [20.5, 5.0, 20.5]; 4 m walls, inner faces at ±19.8 m, four 3.2 m gates.

```text
        x=-20.5                 x=0                  x=+20.5
 z=-20.5 +--------------------[gate]--------------------+
         |  C1   C2   C3   C4   C5   C6   columns z=-16.5
         |            A +--------------+ B              |  patrol
         |              |    STATUE    |                |  z=-3.5/-9.5
         |            D +--------------+ C              |  x=±5.5
         |                 (0,0,-6)                     |
         |      o  o   o        o   o   o   spheres     |
         |   [crates]                    [crates]       |
         |                 * SPAWN (0,0.05,12)          |
         |                    yaw 180°                  |
 z=+20.5 +--------------------[gate]--------------------+
```

Columns at z = −16.5, x = −12.5…12.5; the statue plinth is
2.2 × 3.3 × 2.2 m; crates sit at y = 0.4/1.2, spheres at y = 0.25–0.6.

New points: patrol A(−5.5, 0, −3.5) → B(5.5, 0, −3.5) → C(5.5, 0, −9.5) →
D(−5.5, 0, −9.5) → A, 1.6 m/s. Plaque at (0, 1.35, −3.9), 0.6 × 0.4 × 0.04 m.
Lamps at (∓8, 3.6, −17), 6 m range. Framing: (0, 9, 15.5) → (0, 1.2, −2),
50°; (8, 1.8, 4) → (−2, 2.1, −16), 45°; (6, 2.2, 7) → (0.5, 0.9, 1.5), 40°.

## 3. Asset list and budgets

Existing (hashes pinned in `assets/demo/manifest.json`):

| Mesh | Tris | Mat slots | Instances | Instanced tris |
|---|---:|---:|---:|---:|
| `courtyard.gltf` | 1,308 | 3 | 1 | 1,308 |
| `column.gltf` | 1,176 | 2 | 6 | 7,056 |
| `crate.gltf` | 240 | 2 | 8 | 1,920 |
| `sphere_metal` / `sphere_stone` | 4,096 each | 1 | 3 each | 12,288 each |
| `statue.gltf` | 3,076 | 3 | 1 | 3,076 |
| **Existing total** | **13,992** | | **24** | **37,936** |

New: `player_body` 10,000 tris / 4 slots, `npc_body` shares the mesh,
`interact_plaque` 24 tris / 1 slot. New total 20,024 tris; **slice total
57,960**, inside the 20k–80k target.

Opaque draw calls: 3 + 12 + 3 + 16 + 6 + 4 + 4 + 1 + 1 = **50**. Four 2048²
cascades with 48 casters add ≤192; post/UI ~35. Worst case **277 (69% of
400)**.

VRAM: scene textures 3.3 MiB (1.7 BC7), characters 4.3 MiB shared, meshes
1.8 MiB, shadows 64 MiB, HDR chain 25 MiB, IBL 2 MiB — **≈100 MiB** of
1.5 GB. Existing textures are 512²/256²; new player maps are 1024² ×2 and
512² ×2.

## 4. Character (required deliverable)

No anime character exists. `assets/character.gltf` is a 360-vertex,
180-triangle box-man with 15 rigid bones and one material
(`docs/screenshots/animation.png`): the procedural placeholder. The target is
a **new** authored/commissioned asset.

| Property | Value |
|---|---|
| Height | 1.70 m; capsule 1.8 m, radius 0.35 |
| Proportions | 7.2 heads; head 0.236 m; shoulders 0.42 m |
| Budget | 9,000–12,000 tris (target 10,000), ≤8,000 verts |
| Slots | 4: `skin`, `hair`, `cloth`, `accent` |
| Textures | skin/face 1024², cloth 1024², hair 512², accent 512² |
| Blend shapes | none; face via texture and jaw/eye bones |
| Bones | 48 of 128; 4 influences; scale baked to 1 |

Palette: skin `#F2D3BE`, shade `#D9A98F`, hair `#232838`, highlight `#4A5578`,
cloth `#2B5D8C`, cloth shadow `#1B3A57`, accent `#E8A93C`, eyes `#2E6FA8`,
outline `#14151C`. NPC: cloth `#6B4A8A`, accent `#D9C36A`, hair `#3A2A22`.

Rig: `root` → `pelvis` → `spine_01/02/03` → `neck` → `head` → `jaw`,
`eye_l/r`; `clavicle_l/r` → `upperarm_l/r` → `lowerarm_l/r` → `hand_l/r` →
thumb/index/middle `_01/02`; `thigh_l/r` → `calf_l/r` → `foot_l/r` →
`toe_l/r`; plus `hair_01..03`, `skirt_f/b/l`. Authored facing +Z, so spawn yaw
180° turns it into the courtyard.

## 5. Animation set

Nine in-place clips (`root_motion = false`, `root_pinned = true`); horizontal
motion comes from `CharacterVirtual`. Jump is physics (4.0 m/s impulse, apex
≈0.82 m).

| Clip | Length | Loop | Events (s) | Blend in/out |
|---|---:|---|---|---|
| `idle_loop` | 2.000 | yes | breath 1.0 | 0.20 / 0.20 |
| `walk_loop` | 1.000 | yes | `footstep_l` 0.25, `footstep_r` 0.75 | 0.20 / 0.15 |
| `run_loop` | 0.667 | yes | `footstep_l` 0.167, `footstep_r` 0.500 | 0.15 / 0.15 |
| `turn_left` | 0.450 | no | — | 0.10 / 0.12 |
| `turn_right` | 0.450 | no | — | 0.10 / 0.12 |
| `jump_start` | 0.300 | no | `jump_takeoff` 0.12 | 0.08 / — |
| `jump_air` | 0.500 | yes | — | 0.10 / — |
| `jump_land` | 0.400 | no | `jump_land` 0.08 | — / 0.12 |
| `interact` | 1.200 | no | `interact_reach` 0.45 | 0.12 / 0.20 |

Walk contacts at 0.0/0.5 s, run at 0.0/0.333 s. Names containing `loop`
auto-loop; `turn_*`, `jump_*`, `interact` stay one-shot. Events are
`AnimEvent{time, name_hash}` (FNV-1a-32). Idle↔walk 0.20 s; walk↔run 0.15 s;
jump-in 0.08 s, land 0.12 s; interaction is upper-body if M21 lands, else a
full-body 1.2 s lock.

## 6. Lighting and mood

16:40, sun elevation 38.3°.

| Light | Direction/position | Colour | Intensity |
|---|---|---|---|
| Key (sun) | normalize(0.35, 0.62, 0.70) | `#FFF5E6` | 3.0 |
| Fill | (−0.4, 0.3, −0.6) | `#9DB6D8` | 0.35 |
| Rim | (−0.35, 0.25, −0.9) | `#FFD9A0` | 1.2 |
| Lamp west/east | (∓8, 3.6, −17) | `#FF8C47` | 6.0, 6 m |

Sky/IBL zenith `#2E578F`, horizon `#B8C2CC`, sun disk `#FFDBB3`. Four 2048²
cascades, 25 m shadow distance, 3×3 PCF, slope bias 1.5. Auto exposure key
0.18, +0.3 EV, ACES. Height fog density 0.0025 from 30 m, `#C8D4E0`.

Silhouette: cobalt against limestone, amber rim on hair/shoulders, NPC violet
distinct from both. Nobody idles in front of a bright gate.

## 7. HUD and camera

At 1280×720: 1.5 px centre dot (hidden during interaction); 240 × 18 health
bar, 100/100, bottom-left; 14 px hints bottom-centre `WASD Move  Shift Run
Space Jump  E Interact  Esc Pause`; prompt `E  Inspect plaque` within 2.2 m;
subtitle "Bronze Founder — restored in 1407".

Camera: pivot player + (0, 1.45, 0), shoulder +0.40 m right,
boom 3.2 m (clamp 1.0–4.5), collision probe 0.20 m. Pitch −15° (clamp
−60°…+25°), FOV 55°, near 0.1, far 200. Position damping 12/s, rotation 18/s,
height offset +0.15 m. Interaction blend to (1.6, 1.65, −1.4) looking at
(0, 1.3, −3.9), 45°.

## 8. Naming, folders, and cooking

Existing files stay flat; new content uses:

```text
assets/demo/characters/player/player_body.gltf | .bin
assets/demo/characters/player/tex_player_skin.png | _cloth.png | _hair.png | _accent.png
assets/demo/characters/npc/npc_body.gltf
assets/demo/props/interact_plaque.gltf
assets/demo/scene.json
assets/demo/cook.json
```

Lowercase `snake_case`; `<name>.gltf` + `<name>.bin`; `tex_<material>_<channel>.png`;
clips `<state>_<variant>`; forward slashes. `cook.json` (M16a accepts
`type: "mesh"` only; texture entries are the M16b shape):

```json
{
  "package": "courtyard_demo",
  "platform": "windows",
  "profile": "demo",
  "assets": [
    { "name": "player_body", "type": "mesh",
      "source": "characters/player/player_body.gltf",
      "meshlets": true, "max_vertices": 65535 },
    { "name": "interact_plaque", "type": "mesh",
      "source": "props/interact_plaque.gltf",
      "meshlets": false, "max_vertices": 1024 },
    { "name": "player_skin", "type": "texture",
      "source": "characters/player/tex_player_skin.png" }
  ]
}
```

Products: `meshes/player_body.kmesh`, `meshes/interact_plaque.kmesh`,
`textures/*.whalet` (reserved), `manifest.whalebin`. **Gap:** `.kmesh` has no
skeleton/clip section, so `player_body` stays on the raw glTF path until one
lands; cook the environment now.

## 9. Acceptance shots

1280×720 under `docs/screenshots/`.

| File | Camera → target | FOV | Proves |
|---|---|---|---|
| `game.png` | (0.40, 1.75, 15.20) → (0, 1.20, 12.00) | 55° | cooked courtyard + skinned player, HUD off |
| `game-hud.png` | (0.40, 1.75, 1.00) → (0, 1.20, −2.20) | 55° | plaque prompt, health, hints, NPC |
| `game-pie.png` | (0, 9.0, 15.5) → (0, 1.2, −2.0) | 50° | PIE simulating; hierarchy + inspector (914×567 viewport) |
| `editor-scene.png` | (6.0, 2.2, 7.0) → (0.5, 0.9, 1.5) | 40° | edit mode, player selected, asset browser |

Capture with `--screenshot out.ppm` (editor/PIE) and `--dump-frame` (game),
then convert to PNG.

## 10. Production plan

| Work | Now / procedural | Needs an artist |
|---|---|---|
| Courtyard + props | exists, CC0 | — |
| Toon look | M24; fallback PBR + rim | look-dev sign-off |
| Player mesh | box-man from `generate_character_gltf.py` | 10k-tri anime body |
| Rig | 15-bone placeholder | 48-bone rig and weights |
| Clips | procedural idle/walk | 9 polished clips |
| Face | texture + jaw bone | expression sheet |
| NPC | palette swap | optional silhouette prop |
| Plaque | procedural box | relief texture |

Risks:

1. **No anime art** (highest): box-man with toon shading and inverted-hull
   outline; do not block M14b.
2. **No rigged clips:** procedural sinusoid legs and root bob; label it
   programmer animation.
3. **Cooked character gap:** cook environment, load `player_body.gltf` raw.
4. **Licence:** original or CC0/CC-BY only, attributed in `manifest.json`;
   never import `resources/`.
5. **Toon slip:** PBR + ramp + outline; shots stand.

## 11. Sources read

| Source | Concrete fact used |
|---|---|
| `assets/demo/manifest.json` | 37,936 instanced triangles; CC0-1.0 |
| `assets/demo/scene.json` | spawn (0, 0.05, 12), yaw 180° |
| `docs/cooker.md` | M16a assets are `type: "mesh"` |
| `docs/cooked-format.md` | 80 B vertex, no skeleton/clip block |
| `docs/demo-assets.md` | four materials, 3.2 × 3.8 m gate |
| `README.md` | `character.gltf` has 15 bones, 2 clips |
| `docs/screenshots/animation.png` | renders a 180-triangle block figure |
| `docs/screenshots/editor.png` | 914 × 567 viewport at 1600 × 900 |
| `docs/screenshots/pbr.png` | IBL + ACES reference |
| `docs/screenshots/shadow.png` | four-cascade sun shadows |
| `docs/screenshots/post.png` | bloom, exposure, TAA |
| `engine/asset/include/whale/asset/Gltf.h` | 80 B `MeshVertex` with vec4 weights |
| `engine/asset/include/whale/asset/CookedMesh.h` | meshlets stored but unconsumed |
| `engine/asset/include/whale/asset/Manifest.h` | product kinds mesh…font |
| `engine/animation/include/whale/animation/Clip.h` | `AnimEvent` = time + name_hash |
| `engine/scene/include/whale/scene/AnimationComponents.h` | `root_motion` / `root_pinned` flags |
| `engine/scene/include/whale/scene/NavigationComponents.h` | agent speed 3.0, radius 0.4 |
| commit `53fcc3b` | 21 files, 5,257 insertions |
| `resources/godot/editor/import/resource_importer_texture.cpp` | `detect_3d` auto-selects VRAM compression |
| `resources/o3de/Code/Tools/AssetProcessor/CMakeLists.txt` | `AssetProcessor.Static` target |
| `resources/kohi/kohi.runtime/src/systems/asset_system.c` | `max_asset_count` is required |
| `resources/WickedEngine/WickedEngine/wiScene.cpp` | instance buffer = objects + hairs + emitters + 2 |
