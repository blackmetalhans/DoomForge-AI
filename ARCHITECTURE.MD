# Architecture: DoomForge-AI // The DSDA-Killer

The core design philosophy is to bypass all IPC (Inter-Process Communication) and video-capture overhead. We execute the game engine synchronously as a WebAssembly module within the V8 JavaScript thread.

This enables Reinforcement Learning (NEAT) and TAS generation at unprecedented speeds directly on consumer-grade hardware.

---

## 1. Memory Offsets (WASM32 / ILP32)

We interact directly with the C engine's linear memory. The structural byte alignment for 32-bit WASM is as follows:

| Component | Struct / Global | Pointer Source | Offset (Bytes) | Type | Description |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +0 | `int8` | `forwardmove` (-50..50) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +1 | `int8` | `sidemove` (-50..50) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +2 | `int16` | `angleturn` (Little Endian) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +4 | `uint8` | `chatchar` (0) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | **+5** | `uint8` | `buttons` (**BT_USE=2, BT_ATTACK=1, BT_CHANGE=4**) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +6 | `uint8` | `consistancy` (0) |
| **Input** | `ticcmd_t` | `_get_ticcmd_pointer()` | +7 | `uint8` | `buttons2` (0) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +12 | `int32` | `x` (fixed_t 16.16) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +16 | `int32` | `y` (fixed_t 16.16) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +20 | `int32` | `z` (fixed_t 16.16) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +32 | `uint32` | `angle` (Binary Angular Measurement, BAM) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +72 | `int32` | `momx` (fixed_t 16.16) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +76 | `int32` | `momy` (fixed_t 16.16) |
| **Physics** | `mobj_t` | `_get_player_mobj_pointer()` | +108 | `int32` | `health` (HP) |
| **Visuals** | `screens[0]` | `_get_screen_buffer()` | +0 | `uint8[64000]`| Native Framebuffer (320x200 8-bit indexado) |
| **Visuals** | `PLAYPAL` | `_get_playpal_pointer()` | +0 | `uint8[768]` | Global Color Palette (256 RGB triples) |

---

## 2. Automatic BFS Waypoint Extractor (`wad_navigator.mjs`)

Instead of hardcoded navigation points, `WADNavigator` parses the raw binary WAD lumps:
1. `THINGS`: Scans for Player 1 start (`type == 1`) to anchor initial `(x, y)` spawn coordinates.
2. `LINEDEFS` & `SIDEDEFS`: Maps all two-sided portals between adjacent sectors (`s1 != 0xFFFF && s2 != 0xFFFF`).
3. Special Line Filtering: Identifies level exit triggers (`special` 11, 51, 52, 124, 197, 198) and manual doors (`special` 1, 26..34, 46, 117, 118).
4. Sector-Graph Breadth-First Search (BFS): Computes the shortest geometric topological route from the spawn sector to the exit switch line.
5. Emits an ordered list of waypoints with explicit `useAction` flags for automated speedrunning.

---

## 3. Speedrunning Macros Specification

```javascript
// SR50 (Strafe-Running 50): +41.4% velocity boost
macroSR50('right', turnDelta); // forward: 50, side: 50, angle: +45°

// SqueezeGlide: Sub-unit cardinal alignment through 32-unit gaps
macroSqueezeGlide(runner, 90, 2); // Target BAM: 0x40000000, microPulse: 2u

// ZeroPress: Alternating USE pulse every tic for instant contact switch triggers
macroZeroPress(ticIndex, turnDelta, 25); // buttons: (tic % 2 === 0) ? BT_USE : 0

// Wallrun: Parallel wall sliding acceleration
macroWallrun('north', 'left', turnDelta); // forward: 50, side: -50
```

---

## 4. Zero-GC Beam Search Optimization

During receding-horizon rollouts:
- Allocating memory per state snapshot causes massive Garbage Collection (GC) pauses on low-power CPUs.
- We preallocate **exactly 2 static 64MB buffers**:
  - `checkpointBuffer`: Root bifurcation point snapshot.
  - `bestBranchBuffer`: Top-scoring candidate branch snapshot.
- Branch rollouts use `module.HEAPU8.set(checkpointBuffer)` for instantaneous, zero-cost physical rewinds.

---

## 5. Vanilla Doom v1.9 LMP Specification

Official binary demo compatibility:
- **Header (13 bytes)**: `[version=109, skill, episode, map, deathmatch, respawn, fast, nomonsters, consoleplayer, playeringame[4]]`.
- **TIC Body (4 bytes per tick)**:
  - Byte 0: `forwardmove` (`int8`)
  - Byte 1: `sidemove` (`int8`)
  - Byte 2: `angleturn` (`(angleturn >> 8) & 0xFF`, Vanilla signed high-byte)
  - Byte 3: `buttons` (`uint8`, bit 0: attack, bit 1: use)
- **Footer (1 byte)**: `0x80` (`DEMOMARKER`).

Verified with:
```bash
dsda-doom.exe -iwad DOOM2.WAD -complevel 2 -timedemo map01_tas_ani.lmp -levelstat
```

---

## 6. Dual-Interface Architecture

1. **Local Web Studio (`server_tas.mjs` + `js-client/`)**:
   - HTTP/WASM server at `http://127.0.0.1:8080`.
   - Dual-screen visualization: 320x200 canvas + Top-Down Radar with Lidar lasers and learning trails.
   - 1-click execution, macro trigger buttons, and `.lmp` download.
2. **Cloud Bridge (`colab/Doom_TAS_IA_Cloud_Trainer.ipynb`)**:
   - Google Colab notebook for running long multi-episode NEAT evolution runs across full episodes (`E1M1`..`E1M8` or `MAP01`..`MAP11`).
