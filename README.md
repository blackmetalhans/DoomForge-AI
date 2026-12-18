# 🔥 DoomForge AI v4.5

![DoomForge AI Banner](./docs/img/hero.jpg)

[![CI](https://github.com/blackmetalhans/DoomForge-AI/actions/workflows/ci.yml/badge.svg)](https://github.com/blackmetalhans/DoomForge-AI/actions/workflows/ci.yml)
![Tests](https://img.shields.io/badge/tests-46%2F46-brightgreen)
![Node](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/license-GPL--2.0-blue)
![Doom](https://img.shields.io/badge/Doom-Vanilla%20v1.9-red)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/punkito)

> **Motor determinista de Speedrunning Real & TAS sobre memoria lineal WASM (`byte[0] == 109`) — compatible con TODOS los WADs clásicos de Chocolate Doom v1.9 (`Doom`, `Doom II`, `Final Doom`, `SIGIL`, `Scythe`, `Alien Vendetta`, `HR`, `BTSX` y cualquier megawad Vanilla). Cero visión artificial, cero humo, `$0.00` de costo.**

**[🇪🇸 Leer documentación en Español](./README-es.md)**

> **3D Viewer with real WAD textures, flats, and colormap** (wad_textures.mjs):
>
> ![E1M1 textured 3D view](./docs/img/viewer_3d.png)

![DoomForge AI v4.0 Live 3D WAD Studio + Vector Radar + XDRE Workbench](./docs/doomforge_demo.gif)

---

## 🎯 Why DoomForge AI Kills Legacy Doom TAS Relics

Traditional Doom TAS tools (like legacy XDRE builds or blind hex `.lmp` editors) force speedrunners to choose between tedious tic-by-tic table editing without route awareness or fragile black-box bots that spin in circles and desync Vanilla `P_Random()` combat.

**DoomForge AI v4.5** unifies **real Chocolate Doom v1.9 compiled to WebAssembly (`complevel 2 / 3 / 4`, `byte[0] == 109`)** with **four workflows in one deterministic workstation**:

1. **⚡ PRNG-Aware Multi-Stage Human-Seed TAS Shaver (`doomforge.mjs shave`):**
   - Checkpoints 64 MB WASM linear memory (`0 GC` pre-allocated buffer) and shaves real human DSDA records backward from the exit switch (`Tail-First -> Momentum/Door Splice -> Micro-Angle Polish`), preserving downstream `prndindex` (`0..255` `rndtable` LUT) and monster combat!
   - **Verified benchmarks:** `E1M2 UV-Speed` DSDA human seed (`e1m2-021.lmp` by `depr4vity`) shaved **`769 -> 758 tics` (`-11 tics / -0.31s`, `21.97s -> 21.66s`, `run1 === run2`, `compliance.valid: true`)**; `E1M1 UV-Speed` **`317 -> 315 tics` (`8.99s`)**; `MAP02 UV-Max` **`1946 -> 1943 tics`** (`90/90 Kills` & `1/1 Secret`).
2. **🎛️ XDRE-Style Manual Tic Crafter + Local Window WASM Brute-Forcer:**
   - Full tic-by-tic inspector (`Tic | FWD | SIDE | TURN | BTN | Speed | X,Y | PRND Next Hit Damage`) with range editing, tic insert/delete, `Undo/Redo`, instant WASM Savestate Bookmarks, and **`🔬 Brute-Force Window [A..B]`** to solve tight door clearances or corner arcs in `<30ms`.
3. **🕹️ Live Manual Takeover ("Take the Wheel for N Seconds"):**
   - Pause any demo at any tic in either the **3D Web Studio** or **Native Desktop Studio**, click **`🔴 Take Manual Control`**, play live for `1–10s` (`WASD + Arrows + Space=USE + F=Fire`), and automatically splice & re-verify your human inputs inside the `.lmp`!
4. **🗺️ Full Episodes, All Dense Web Waypoints & DSDA Expansion Manager:**
   - Select individual maps or **complete episodes/campaigns** across **The Ultimate Doom (`E1M1..E4M9`, Episodes 1–4)** and **Doom II (`MAP01..MAP32`, Starport / City / Hell / Secret)** out-of-the-box.
   - Built-in support & one-click **`+WAD DSDA`** adder for **Final Doom (`plutonia`, `tnt`)**, **SIGIL**, and popular Vanilla megawads (**`scythe`, `av`, `hr`, `mm`, `mm2`, `requiem`, `pl2`, `btsxe1`**, or any shortname on `dsdarchive.com/api/demos`).
   - Extracts **every spatial waypoint** from DSDA web demos (spawn, doors, switches, sharp apex turns, secrets, and route anchors) and lets you click the radar to add/remove custom waypoints or spatial trick zones.

---

## 🖥️ Progressive Disclosure UI: Simple Mode vs Pro Mode (4 Tabs) + SSE-Synced 3D Studio

Both the **Native Desktop Applet (`doomforge_applet.py`, `1180x660`)** and the **3D Web Studio (`js-client/`, `http://127.0.0.1:8080`)** fit cleanly inside `1280x700` / `1366x768` screens with zero clipped controls, unified through a Single Source of Truth (`server_tas.mjs`) over live **Server-Sent Events (`/api/events`)**:

- **✨ Simple Mode (Default on Launch):**
  - Clean 1-row top bar (`WAD`, `Map/Episode`, `8 DSDA Categories`, `⚡ Auto-Optimize (Shave)`, `▶ Open 3D Studio`), central viewport (`wad_renderer_3d.mjs` true WAD `PLAYPAL` + sector/portal raycaster + tactical radar), **5-metric live HUD** (`Current Tic | Time (s) | Speed | Kills & Secrets | Status`), and a single `⚙ Pro Mode` toggle button (Pro panel collapsed by default).
- **⚙️ Pro Mode (4 Clean Tabs on Demand):**
  1. **`1. XDRE`** — 9-row tic-by-tic table, `~15ms` WASM splice, live keyboard takeover (`WASD + Arrows + Space + F`), 10 speedrun macros with bilingual `ES / EN` tooltips, and local window micro brute-forcer.
  2. **`2. AI / Coach`** — Tactical stagnation diagnostics & macro guidance powered by `gemini-decision-1` (or 100% offline deterministic fallback).
  3. **`3. WAD / DSDA`** — Episode/campaign runner, custom `.wad` loader, and live `dsdarchive.com` demo harvester.
  4. **`4. Export`** — Vanilla v1.9 `.lmp` (`byte[0] == 109`) verification & export.

---

## 🎩 Built-In Secret Speedrunner Tricks & Macros (Doom v1.9)

| Trick / Macro ID | Physics & Mechanism | Speedrunner Use Case |
| :--- | :--- | :--- |
| `SR50_R` / `SR50_L` | `FWD=50, SIDE=±50, TURN=0` (`23.57 u/tic`) | Maximum legal Vanilla diagonal sprint (+41% over straight run) |
| `SR40_ARC_L` / `SR40_ARC_R` | `FWD=50, SIDE=±40, TURN=±768` | High-speed cornering without breaking Vanilla `G_BuildTiccmd` legality |
| `GLIDE_32_CARDINAL` | Exact cardinal BAM snap + `FWD=4` micro-push | Slip Doomguy's `32.000u` bounding box through `32u` bar/pillar gaps |
| `WALLRUN_NORTH` | `P_SlideMove` North/East momentum doubling | ~`33+ u/tic` burst along North/East-aligned linedefs |
| `ZEROPRESS_USE` | Clean `0 -> BT_USE` rising-edge pulse | Zero-press switch triggers through walls & earliest door/lift frame |
| `KEYGRAB_BUMP` | Diagonal `SR50` corner bounding-box overlap | Grab raised keys/items (`<20u` radius reach) without climbing ledges |
| `ROCKET_BOOST_FIRE` | Timed `BT_ATTACK` + max forward/strafe vector | Rocket / damage thrust across gaps and high exits |
| `BRAKE_STOP` | `1–2 tic` `FWD=-50` counter-thrust | Kill Doom's ice-skating momentum instantly on narrow lifts/switches |
| `RNG_CYCLE_FIRE` | Controlled `P_Random()` index advance + LUT preview | Manipulate `prndindex` for `15 HP` hitscan / `8x` projectile rolls |
| `WEAPON_SLOT` | `BT_CHANGE \| ((slot-1) << 3)` on 1 tic | Instant weapon switch during full `SR50` without losing momentum |

> **Physics Compliance Switch (`--tas-mode=vanilla` vs `unrestricted`):**
> In **`vanilla`** mode (default), `sanitizeTasTicCmd()` enforces true Vanilla `G_BuildTiccmd` rules (`|sidemove| == 50` forces `angleturn == 0`; turning clamps strafe to `±40` and quantizes `angleturn` to 1-byte `shorttics`). Switch to **`unrestricted`** only for experimental turn-on-SR50 TAS research.

---

## 🚀 Quickstart (Zero External Dependencies)

### Requirements
- **Node.js `>= 18`** (built-in ES modules & WebAssembly). Run `npm install` once: the only dependency is `@google/genai`, used solely by the optional AI coach; everything else works offline.
- **Python `>= 3.9`** (uses standard library `tkinter`, `urllib`, `zipfile`; **0 pip packages required**).
- **Your own legal IWADs:** Copy `doom1.wad` (The Ultimate Doom) and/or `doom2.wad` (Doom II) — plus optional `plutonia.wad` / `tnt.wad` — into `./assets/` (or set `DOOMWADDIR`). *Proprietary `.wad` files are strictly git-ignored.*

### 1. Launch Native Desktop TAS Studio (Simple Mode Default, 0 Browser RAM Overhead)
```bash
python doomforge_applet.py
# Or double-click Launch_DoomForge_AI.bat on Windows (or run: node doomforge.mjs applet)
```

### 2. Launch SSE-Synced Interactive 3D Web Studio (`http://127.0.0.1:8080`)
```bash
node server_tas.mjs
# Or: node doomforge.mjs web
```

### 3. CLI Power Commands (`doomforge.mjs`)
```bash
# Shave a human DSDA record on E1M1 (Vanilla physics, deterministic v1.9 .lmp output)
node doomforge.mjs shave --map=E1M1 --category=uv_speed --tas-mode=vanilla --iters=60

# Shave a combat-heavy UV-Max demo preserving 100% Kills & 100% Secrets
node doomforge.mjs shave --map=MAP02 --category=uv_max --tas-mode=vanilla --iters=60

# Optimize an entire Ultimate Doom Episode (E1M1..E1M9) or Doom II Episode (MAP01..MAP11)
node doomforge.mjs campaign --episode=1 --category=uv_speed --tas-mode=vanilla --iters=50
node doomforge.mjs campaign --maps=MAP01..MAP11 --category=uv_speed --iters=50

# Harvest demos from Final Doom (Plutonia / TNT) or register any popular DSDA megawad
node doomforge.mjs harvest --wad=plutonia --map=MAP01 --category=uv_speed --human
node doomforge.mjs harvest --add-wad=scythe --title="Scythe Megawad"

# Apply XDRE-style trick injection or micro-bruteforce from CLI
node doomforge.mjs edit-tics --map=E1M1 --trick=SR50_R --start=25 --end=70

# Verify exact run1 == run2 determinism, PRNG forecast & category compliance of any .lmp
node doomforge.mjs verify --map=E1M1 --category=uv_speed --demo-file=./colab_out/doomforge_shaved_e1m1_uv_speed_vanilla.lmp

# Run the complete deterministic test suite
node doomforge.mjs test
```

---

## 🏆 Supported Official DSDA Categories (Strict WASM Memory Gate)

Every candidate mutation is validated directly against Chocolate Doom WASM linear memory (`totalkills`, `totalsecret`, `players[0].killcount`, `secretcount`, `readyweapon`, `respawnmonsters`, `prndindex`):

- **`uv_speed`** — Skill 4 (UV), reach exit as fast as possible.
- **`uv_max`** — Skill 4 (UV), `100% Kills` (`kills == totalkills`) & `100% Secrets` (`secrets == totalsecret`).
- **`nm_speed`** — Skill 5 (`Nightmare!`), fast + respawning monsters.
- **`nm100s`** — Skill 5 (`Nightmare!`), `100% Secrets` required.
- **`pacifist`** — Skill 4 (UV), zero `BT_ATTACK` inputs and zero direct player kill increases.
- **`tyson`** — Skill 4 (UV), `100% Kills` using strictly Fist, Chainsaw, or Pistol (`wp_fist / wp_chainsaw / wp_pistol`).
- **`uv_fast`** — Skill 4 (UV) + `-fast` monsters, `100% Kills` & `100% Secrets`.
- **`nomo`** — No monsters, pure geometric movement TAS.

---

## 🧠 Optional `gemini-decision-1` AI Coach (`$0.00` Offline-First)

DoomForge AI runs **100% offline at `$0.00` cost** out-of-the-box via its deterministic local heuristic (`Offline Determinista $0`). If you optionally set `GEMINI_API_KEY`, `gemini_decision_coach.mjs` queries **`gemini-decision-1`** via `@google/genai` (`httpOptions: { apiVersion: "v1beta" }`, `ai.decisions.create`) using 5 typed zero-output-token decisions per telemetry window (`has_shave_opportunity`, `lock_prng_combat`, `target_xdre_technique`, `shave_priority`, `search_radius`) gated at `confidence >= 0.70`. It supports a pool of keys (`GEMINI_API_KEY_1..N`) with round-robin failover, and falls back seamlessly to offline mode whenever no key or network is present. Copy `.env.example` to `.env` to configure it.

## ☕ Support

If DoomForge AI saves you tics, you can [buy me a coffee](https://buymeacoffee.com/punkito).

## 📜 License

Released under **GPL-2.0** (matching upstream Chocolate Doom / id Software Doom source license). Bring your own commercial IWADs.
