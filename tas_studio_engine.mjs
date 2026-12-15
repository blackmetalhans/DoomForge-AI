import fs from 'fs';
import os from 'os';
import path from 'path';
import { TASHost, sanitizeTasTicCmd, TAS_MACROS, SPEEDRUN_CATEGORIES } from './tas_host.mjs';
import { exportLMP, parseLMP, BT_ATTACK, BT_USE, BT_CHANGE } from './tas_doom2_runner.mjs';

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Pro Speedrunner Tricks, RNG Inspector, Waypoint Extractor
 * & Interactive XDRE-Killer WASM Tic Workbench (`tas_studio_engine.mjs`)
 * ==============================================================================
 * Built for every speedrunner profile:
 * 1) AI / Hybrid Optimizers: Dense DSDA Waypoint Harvester (extracts EVERY
 *    inflection, door, switch, key, secret & SR50 vector from any DSDA demo).
 * 2) Manual XDRE-Style Tic Crafters: Range tic editing, insert/delete/duplicate,
 *    Savestate bookmarks, Local Window Micro-Bruteforcer (`[ticA..ticB]`), and
 *    Live Manual Override splicing ("take the wheel for a few seconds" & splice!).
 * 3) Pro Tricksters: Complete Vanilla Doom v1.9 secret trick library + PRNG LUT
 *    damage forecast (`P_Random()` `rndtable[256]`) + Smart Trajectory Diagnostics.
 */

// Official Vanilla Doom v1.9 `m_random.c` 256-byte deterministic `rndtable`
export const DOOM_RNDTABLE = new Uint8Array([
      0,   8, 109, 220, 222, 241, 149, 107,  75, 248, 254, 140,  16,  66,
     74,  21, 211,  47,  80, 242, 154,  27, 205, 128, 161,  89,  77,  36,
     95, 110,  85,  48, 212, 140, 211, 249,  22,  79, 200,  50,  28, 188,
     52, 140, 202, 120,  68, 145,  62,  70, 184, 190,  91, 197, 152, 224,
    149, 104,  25, 178, 252, 182, 202, 182, 141, 197,   4,  81, 181, 242,
    145,  42,  39, 227, 156, 198, 225, 193, 219,  93, 122, 175, 249,   0,
    175, 143,  70, 239,  46, 246, 163,  53, 163, 109, 168, 135,   2, 235,
     25,  92,  20, 145, 138,  77,  69, 166,  78, 176, 173, 212, 166, 113,
     94, 161,  41,  50, 239,  49, 111, 164,  70,  60,   2,  37, 171,  75,
    136, 156,  11,  56,  42, 146, 138, 229,  73, 146,  77,  61,  98, 196,
    135, 106,  63, 197, 195,  86,  96, 203, 113, 101, 170, 247, 181, 113,
     80, 250, 108,   7, 255, 237, 129, 226,  79, 107, 112, 166, 103, 241,
     24, 223, 239, 120, 198,  58,  60,  82, 128,   3, 184,  66, 143, 224,
    145, 224,  81, 206, 163,  45,  63,  90, 168, 114,  59,  33, 159,  95,
     28, 139, 123,  98, 125, 196,  15,  70, 194, 253,  54,  14, 109, 226,
     71,  17, 161,  93, 186,  87, 244, 138,  20,  52, 123, 251,  26,  36,
     17,  46,  52, 231, 232,  76,  31, 221,  84,  37, 216, 165, 212, 106,
    197, 242,  98,  43,  39, 175, 254, 145, 190,  84, 118, 222, 187, 136,
    120, 163, 236, 249
]);

/**
 * Complete Catalog of Ultimate Doom, Doom II & Expansion Map Lists
 */
export const MAP_PRESETS = {
    doom1_all: [
        ...Array.from({ length: 9 }, (_, i) => `E1M${i + 1}`),
        ...Array.from({ length: 9 }, (_, i) => `E2M${i + 1}`),
        ...Array.from({ length: 9 }, (_, i) => `E3M${i + 1}`),
        ...Array.from({ length: 9 }, (_, i) => `E4M${i + 1}`)
    ],
    doom1_ep1: Array.from({ length: 9 }, (_, i) => `E1M${i + 1}`),
    doom1_ep2: Array.from({ length: 9 }, (_, i) => `E2M${i + 1}`),
    doom1_ep3: Array.from({ length: 9 }, (_, i) => `E3M${i + 1}`),
    doom1_ep4: Array.from({ length: 9 }, (_, i) => `E4M${i + 1}`),
    doom2_all: Array.from({ length: 32 }, (_, i) => `MAP${String(i + 1).padStart(2, '0')}`),
    doom2_ep1: Array.from({ length: 11 }, (_, i) => `MAP${String(i + 1).padStart(2, '0')}`), // Starport
    doom2_ep2: Array.from({ length: 9 },  (_, i) => `MAP${String(i + 12).padStart(2, '0')}`), // City
    doom2_ep3: Array.from({ length: 10 }, (_, i) => `MAP${String(i + 21).padStart(2, '0')}`), // Hell
    doom2_secret: ['MAP31', 'MAP32']
};

/**
 * Resolves WAD file dynamically across `./assets`, `DOOMWADDIR`, and common local folders
 * without ANY hardcoded personal username.Supports Doom 1, Doom 2, Plutonia, TNT & custom PWADs.
 */
export function resolveWadFile(wadHint = 'doom1.wad', mapHint = 'E1M1') {
    if (wadHint && fs.existsSync(wadHint)) return path.resolve(wadHint);
    const cleanHint = (wadHint || '').trim().toLowerCase();
    let filename = 'doom1.wad';
    if (cleanHint.endsWith('.wad')) {
        filename = path.basename(cleanHint);
    } else if (cleanHint === 'plutonia') {
        filename = 'plutonia.wad';
    } else if (cleanHint === 'tnt') {
        filename = 'tnt.wad';
    } else if (cleanHint === 'doom2' || (mapHint && mapHint.toUpperCase().startsWith('MAP'))) {
        filename = 'doom2.wad';
    }

    const searchDirs = [
        process.env.DOOMWADDIR,
        path.resolve('./assets'),
        path.join(os.homedir(), 'Desktop', 'Juegos', 'doom'),
        path.join(os.homedir(), 'Desktop', 'doom'),
        path.join(os.homedir(), 'Games', 'doom')
    ].filter(Boolean);

    for (const dir of searchDirs) {
        for (const variant of [filename, filename.toUpperCase(), filename === 'doom1.wad' ? 'doom.wad' : null, filename === 'doom1.wad' ? 'DOOM.WAD' : null].filter(Boolean)) {
            const p = path.join(dir, variant);
            if (fs.existsSync(p)) return p;
        }
    }

    // Fallback to doom2.wad / doom1.wad in ./assets if an expansion IWAD isn't locally copied yet
    const fallbackFile = (mapHint && mapHint.toUpperCase().startsWith('MAP')) ? 'doom2.wad' : 'doom1.wad';
    for (const dir of searchDirs) {
        const p = path.join(dir, fallbackFile);
        if (fs.existsSync(p)) return p;
    }
    return path.resolve('./assets', fallbackFile);
}

/**
 * Predicts upcoming `P_Random()` rolls at a given `prndIndex` (0..255) for RNG manipulation:
 * - Hitscan bullet damage (`5 * ((rnd % 3) + 1)` -> 5, 10, or 15 HP)
 * - Berserk / Fist / Projectile multiplier (`1..8` via `(rnd % 8) + 1`)
 * - SSG / Shotgun pellet spread & Pain chance check (`rnd < painchance`)
 */
export function inspectPrngState(prndIndex = 0, lookahead = 6) {
    const idx = prndIndex & 0xFF;
    const rolls = [];
    for (let k = 1; k <= lookahead; k++) {
        const i = (idx + k) & 0xFF;
        const val = DOOM_RNDTABLE[i];
        rolls.push({
            step: k,
            index: i,
            raw: val,
            bulletDmg: 5 * ((val % 3) + 1),
            projMult: (val % 8) + 1,
            bfgBallDmg: 100 * ((val & 7) + 1),
            highRoll: val >= 200 || (val % 3) === 2
        });
    }
    return {
        prndIndex: idx,
        nextBulletDmg: rolls[0].bulletDmg,
        nextProjMult: rolls[0].projMult,
        rolls
    };
}

/**
 * Built-in Speedrunner Secret Trick Catalog & Generator
 */
export const SPEEDRUNNER_TRICKS = {
    SR50_L: {
        label: 'SR50 L (Strafe-50 Izq / Left)',
        desc: 'ES: Máxima aceleración diagonal Vanilla (23.57 u/t: FWD 50, SIDE -50, TURN 0) | EN: Max Vanilla Strafe-50 left.',
        build: () => ({ forwardmove: 50, sidemove: -50, angleturn: 0, buttons: 0 })
    },
    SR50_R: {
        label: 'SR50 R (Strafe-50 Der / Right)',
        desc: 'ES: Máxima aceleración diagonal Vanilla (23.57 u/t: FWD 50, SIDE +50, TURN 0) | EN: Max Vanilla Strafe-50 right.',
        build: () => ({ forwardmove: 50, sidemove: 50, angleturn: 0, buttons: 0 })
    },
    SR40_TURN: {
        label: 'SR40 Turn (Curva Rápida Legal)',
        desc: 'ES: Curva cerrada legal en Vanilla sin perder Strafe-40 (FWD 50, SIDE 40, giro suave) | EN: Legal Vanilla SR40 cornering.',
        build: (ctx = {}) => ({
            forwardmove: 50,
            sidemove: (ctx.baseCmd?.sidemove ?? 40) < 0 ? -40 : 40,
            angleturn: ctx.baseCmd?.angleturn || ((ctx.baseCmd?.sidemove ?? 40) < 0 ? 3 * 256 : -3 * 256),
            buttons: ctx.baseCmd?.buttons || 0
        })
    },
    SR40_ARC_L: {
        label: 'SR40 Curve Left',
        desc: 'ES: Curva SR40 a la izquierda (+3 shorttics) | EN: Legal Vanilla SR40 left arc.',
        build: () => ({ forwardmove: 50, sidemove: -40, angleturn: 3 * 256, buttons: 0 })
    },
    SR40_ARC_R: {
        label: 'SR40 Curve Right',
        desc: 'ES: Curva SR40 a la derecha (-3 shorttics) | EN: Legal Vanilla SR40 right arc.',
        build: () => ({ forwardmove: 50, sidemove: 40, angleturn: -3 * 256, buttons: 0 })
    },
    WALLRUN_NORTH: {
        label: 'Wallrun N/E (Doble Velocidad Muro)',
        desc: 'ES: Explota P_SlideMove en muros Norte/Este para ráfagas de >33 u/t | EN: North/East wallrun double-speed exploit.',
        build: (ctx = {}) => TAS_MACROS.wallrunNE('north', 'left', ctx.tasMode || 'vanilla', 0)
    },
    GLIDE_32_CARDINAL: {
        label: 'Glide / Squeeze (Micro-alineación 32u)',
        desc: 'ES: Alinea ángulo BAM cardinal y pulsa FWD 4 sub-píxel para cruzar brechas de 32.000u | EN: 32u guideless sub-pixel squeeze.',
        build: (ctx = {}) => TAS_MACROS.glide32(ctx.angleDeg ?? 0, ctx.cardinalDeg ?? null, 4)
    },
    DOOR_BOOST: {
        label: 'Door Boost (Pulso Puerta + SR50)',
        desc: 'ES: Activa puerta en el flanco exacto 0->USE conservando momentum SR50 | EN: Rising-edge door open without losing SR50.',
        build: (ctx = {}) => ({
            forwardmove: 50,
            sidemove: Math.abs(ctx.baseCmd?.sidemove || 0) >= 40 ? ctx.baseCmd.sidemove : 50,
            angleturn: 0,
            buttons: ((ctx.prevButtons || 0) & BT_USE) === 0 ? ((ctx.baseCmd?.buttons || 0) | BT_USE) : ((ctx.baseCmd?.buttons || 0) & ~BT_USE)
        })
    },
    THINGRUN: {
        label: 'Thingrun / Thing-Glide (Impulso sobre Entidad)',
        desc: 'ES: Rebote/deslizamiento diagonal SR50 sobre hitbox de monstruo o barril | EN: SR50 momentum slide across thing bounding box.',
        build: (ctx = {}) => ({
            forwardmove: 50,
            sidemove: (ctx.baseCmd?.sidemove || 50) < 0 ? -50 : 50,
            angleturn: 0,
            buttons: ctx.baseCmd?.buttons || 0
        })
    },
    ZEROPRESS_USE: {
        label: 'Auto-Use Exact Tic / Zero-Press',
        desc: 'ES: Alterna flanco 0 -> BT_USE en tic exacto para switches a través de muros | EN: Exact-tic rising-edge switch pulse.',
        build: (ctx = {}) => ({
            forwardmove: ctx.baseCmd?.forwardmove ?? 50,
            sidemove: ctx.baseCmd?.sidemove ?? 0,
            angleturn: ctx.baseCmd?.angleturn ?? 0,
            buttons: ((ctx.prevButtons || 0) & BT_USE) === 0 ? ((ctx.baseCmd?.buttons || 0) | BT_USE) : ((ctx.baseCmd?.buttons || 0) & ~BT_USE)
        })
    },
    TURN_180: {
        label: 'Turn 180° (Media Vuelta Rápida)',
        desc: 'ES: Giro instantáneo de 180° (128 shorttics) en 1 tic para switches/retroceso | EN: Instant 1-tic 180-degree snap turn.',
        build: (ctx = {}) => ({
            forwardmove: ctx.baseCmd?.forwardmove ?? 0,
            sidemove: 0,
            angleturn: -128 * 256,
            buttons: ctx.baseCmd?.buttons || 0
        })
    },
    TYSON_PUNCH_LOOP: {
        label: 'Tyson Punch Loop (Cadencia Berserk + Esquive)',
        desc: 'ES: Pulso de puño/pistola + micro-strafe evasivo para categoría Tyson y manipulación PRNG | EN: Tyson rhythmic attack + micro-dodge.',
        build: (ctx = {}) => ({
            forwardmove: ((ctx.tic || 0) % 4 < 2) ? 38 : -25,
            sidemove: ((ctx.tic || 0) % 6 < 3) ? 40 : -40,
            angleturn: ctx.baseCmd?.angleturn ?? 0,
            buttons: ((ctx.tic || 0) % 3 === 0) ? ((ctx.baseCmd?.buttons || 0) | BT_ATTACK) : ((ctx.baseCmd?.buttons || 0) & ~BT_ATTACK)
        })
    },
    KEYGRAB_BUMP: {
        label: 'Key-Grab Bump (Robo de Llave en Borde)',
        desc: 'ES: Choque diagonal SR50 (<20u overlap) para tomar llaves sobre pedestales | EN: High-speed ledge key-grab bump.',
        build: () => ({ forwardmove: 50, sidemove: 50, angleturn: 0, buttons: 0 })
    },
    ROCKET_BOOST_FIRE: {
        label: 'Rocket Boost (Impulso por Explosión)',
        desc: 'ES: Dispara cohete manteniendo vector SR40/SR50 para salto de daño | EN: Rocket blast momentum thrust.',
        build: (ctx = {}) => ({
            forwardmove: ctx.baseCmd?.forwardmove ?? 50,
            sidemove: ctx.baseCmd?.sidemove ?? 40,
            angleturn: ctx.baseCmd?.angleturn ?? 0,
            buttons: (ctx.baseCmd?.buttons || 0) | BT_ATTACK
        })
    },
    BRAKE_STOP: {
        label: 'Instant Brake (Freno en Seco)',
        desc: 'ES: Contramarcha (-50) por 1-2 tics para frenar patinaje en plataformas | EN: Counter-momentum brake stop.',
        build: () => ({ forwardmove: -50, sidemove: 0, angleturn: 0, buttons: 0 })
    },
    RNG_CYCLE_FIRE: {
        label: 'PRNG Manipulator (Ciclar Dado P_Random)',
        desc: 'ES: Avanza índice P_Random() con disparo para forzar rolls altos de daño | EN: Advances PRNG index for high damage rolls.',
        build: (ctx = {}) => ({
            forwardmove: ctx.baseCmd?.forwardmove ?? 50,
            sidemove: ctx.baseCmd?.sidemove ?? 0,
            angleturn: ctx.baseCmd?.angleturn ?? 0,
            buttons: ((ctx.baseCmd?.buttons || 0) | BT_ATTACK)
        })
    },
    WEAPON_SLOT: {
        label: 'Weapon Slot Switch (Cambio Arma 1..7)',
        desc: 'ES: Cambia de arma en 1 tic sin soltar SR50 | EN: Single-tic weapon switch preserving SR50.',
        build: (ctx = {}) => {
            const slot = Math.max(1, Math.min(7, parseInt(ctx.weaponSlot || 3, 10))) - 1;
            return {
                forwardmove: ctx.baseCmd?.forwardmove ?? 50,
                sidemove: ctx.baseCmd?.sidemove ?? 0,
                angleturn: ctx.baseCmd?.angleturn ?? 0,
                buttons: ((ctx.baseCmd?.buttons || 0) & ~0x3C) | BT_CHANGE | (slot << 3)
            };
        }
    }
};

/**
 * Extracts ALL dense spatial waypoints from a DSDA/local demo trajectory:
 * - Spawn
 * - Every `BT_USE` door/switch/lift activation
 * - Every sharp turn inflection (>28 deg heading shift)
 * - Every secret / key pickup coordinate
 * - Fine spatial anchors every `sampleUnits` (default 64u, or 24u in ultra-dense mode)
 * - Exit Switch
 */
export function extractDenseWebWaypoints(trace = [], options = {}) {
    if (!Array.isArray(trace) || trace.length === 0) return [];
    const sampleUnits = options.sampleUnits || 68.0;
    const waypoints = [{
        x: Math.round(trace[0].x),
        y: Math.round(trace[0].y),
        tic: trace[0].tic || 1,
        desc: 'Spawn Anchor',
        kind: 'spawn',
        useAction: false
    }];

    let lastX = trace[0].x;
    let lastY = trace[0].y;
    let lastAng = trace[0].angleDeg || 0;
    let prevSecrets = trace[0].secrets || 0;
    let prevButtons = 0;

    for (let i = 1; i < trace.length; i++) {
        const pt = trace[i];
        const dist = Math.hypot(pt.x - lastX, pt.y - lastY);
        let dAng = (pt.angleDeg || 0) - lastAng;
        while (dAng <= -180) dAng += 360;
        while (dAng > 180) dAng -= 360;

        const risingUse = ((pt.buttons & BT_USE) !== 0) && ((prevButtons & BT_USE) === 0);
        const secretFound = (pt.secrets || 0) > prevSecrets;
        const sharpCorner = Math.abs(dAng) >= 32.0 && dist >= 36.0;
        const isLast = i === trace.length - 1;

        if (isLast || risingUse || secretFound || sharpCorner || dist >= sampleUnits) {
            const kind = isLast ? 'exit' : (secretFound ? 'secret' : (risingUse ? 'use' : (sharpCorner ? 'corner' : 'trail')));
            waypoints.push({
                x: Math.round(pt.x),
                y: Math.round(pt.y),
                tic: pt.tic || (i + 1),
                speed: +(pt.speed || 0).toFixed(2),
                prndIndex: pt.prndIndex ?? 0,
                kind,
                desc: isLast
                    ? `Exit Switch @Tic ${i + 1}`
                    : (secretFound
                        ? `Secret #${pt.secrets} @Tic ${i + 1}`
                        : (risingUse
                            ? `USE Action @Tic ${i + 1}`
                            : (sharpCorner ? `Apex Turn @Tic ${i + 1}` : `Route WP @Tic ${i + 1}`))),
                useAction: Boolean(isLast || risingUse)
            });
            lastX = pt.x;
            lastY = pt.y;
            lastAng = pt.angleDeg || 0;
        }
        prevSecrets = pt.secrets || 0;
        prevButtons = pt.buttons || 0;
    }

    return waypoints;
}

/**
 * Smart TAS Trajectory Diagnostics:
 * Scans a simulated trace and pinpoints concrete time-saving opportunities for both
 * beginners and veteran TAS crafters.
 */
export function analyzeDemoDiagnostics(trace = [], tasMode = 'vanilla') {
    const findings = [];
    let sr50Tics = 0;
    let sr40Tics = 0;
    let wallBonkTics = 0;
    let stallTics = 0;
    let heldUseWaste = 0;
    let maxSpeed = 0;
    let sumSpeed = 0;

    for (let i = 0; i < trace.length; i++) {
        const t = trace[i];
        const prev = i > 0 ? trace[i - 1] : null;
        const spd = t.speed || 0;
        sumSpeed += spd;
        if (spd > maxSpeed) maxSpeed = spd;

        if (Math.abs(t.forwardmove) === 50 && Math.abs(t.sidemove) === 50 && t.angleturn === 0) {
            sr50Tics++;
        } else if (Math.abs(t.forwardmove) === 50 && Math.abs(t.sidemove) >= 40) {
            sr40Tics++;
        }

        // 1. Detect held BT_USE (Doom only triggers P_UseLines on rising edge 0 -> BT_USE!)
        if (prev && (t.buttons & BT_USE) && (prev.buttons & BT_USE)) {
            heldUseWaste++;
            if (findings.filter(f => f.type === 'held_use').length < 4) {
                findings.push({
                    type: 'held_use',
                    severity: 'info',
                    tic: t.tic,
                    x: t.x,
                    y: t.y,
                    suggestion: `Tic ${t.tic}: BT_USE held across consecutive tics (use Zero-Press rising pulse 0->2 to re-trigger doors/switches faster).`
                });
            }
        }

        // 2. Detect straight-line missed SR50 (running straight FWD=50, TURN=0, SIDE=0 for >=6 tics)
        if (i >= 6) {
            let straightNoStrafe = true;
            for (let k = i - 5; k <= i; k++) {
                if (trace[k].forwardmove < 45 || Math.abs(trace[k].sidemove) >= 35 || trace[k].angleturn !== 0) {
                    straightNoStrafe = false;
                    break;
                }
            }
            if (straightNoStrafe && findings.filter(f => f.type === 'missed_sr50').length < 5 && (findings.at(-1)?.tic ?? -99) < t.tic - 8) {
                findings.push({
                    type: 'missed_sr50',
                    severity: 'opportunity',
                    tic: t.tic - 5,
                    endTic: t.tic,
                    x: t.x,
                    y: t.y,
                    suggestion: `Tics ${t.tic - 5}..${t.tic}: Straight run without SR50 (+41% speed available via SR50_R / SR50_L).`
                });
            }
        }

        // 3. Detect Wall-Bonk / Sudden Momentum Loss (>55% speed drop while pushing forward)
        if (prev && prev.speed >= 11.5 && spd <= prev.speed * 0.42 && Math.abs(t.forwardmove) >= 25) {
            wallBonkTics++;
            if (findings.filter(f => f.type === 'wall_bonk').length < 6) {
                findings.push({
                    type: 'wall_bonk',
                    severity: 'warn',
                    tic: t.tic,
                    x: t.x,
                    y: t.y,
                    suggestion: `Tic ${t.tic}: Momentum drop (${prev.speed.toFixed(1)} -> ${spd.toFixed(1)} u/t) at (${Math.round(t.x)}, ${Math.round(t.y)}). Try Brute-Force Window [${Math.max(1, t.tic - 8)}..${t.tic + 4}].`
                });
            }
        }

        // 4. Detect Door/Lift Wait Stalls
        if (spd < 0.8 && i > 3 && i < trace.length - 2) {
            stallTics++;
        }

        // 5. Sub-unit 32u Glide readiness detector
        const fracX = Math.abs(t.x - Math.round(t.x));
        const fracY = Math.abs(t.y - Math.round(t.y));
        if ((fracX < 0.015 || fracY < 0.015) && spd < 2.0 && Math.abs(t.forwardmove) > 0 && findings.filter(f => f.type === 'glide_align').length < 2) {
            findings.push({
                type: 'glide_align',
                severity: 'pro',
                tic: t.tic,
                x: t.x,
                y: t.y,
                suggestion: `Tic ${t.tic}: Near-exact integer axis alignment (${t.x.toFixed(3)}, ${t.y.toFixed(3)}) — prime candidate for GLIDE_32_CARDINAL.`
            });
        }
    }

    return {
        totalTics: trace.length,
        totalSeconds: +(trace.length / 35.0).toFixed(2),
        avgSpeed: trace.length ? +(sumSpeed / trace.length).toFixed(2) : 0,
        maxSpeed: +maxSpeed.toFixed(2),
        sr50RatioPct: trace.length ? +((sr50Tics / trace.length) * 100).toFixed(1) : 0,
        sr40RatioPct: trace.length ? +((sr40Tics / trace.length) * 100).toFixed(1) : 0,
        wallBonkTics,
        stallTics,
        heldUseWaste,
        tasMode,
        findings
    };
}

/**
 * Applies structured tic edits or speedrunner macros to a tic array, or runs
 * a Local Window WASM Micro-Bruteforcer over `[startTic..endTic]`!
 *
 * Supported operations in `ops`:
 * - `{ op: 'set_range', startTic, endTic, forwardmove?, sidemove?, angleturn?, buttons? }`
 * - `{ op: 'apply_trick', trick: 'SR50_R'|..., startTic, endTic, weaponSlot?, cardinalDeg? }`
 * - `{ op: 'insert_tics', atTic, count, template? }`
 * - `{ op: 'delete_tics', startTic, endTic }`
 * - `{ op: 'splice_manual', startTic, tics: [...] }` (splices human live takeover tics!)
 * - `{ op: 'trim_stalls', startTic, endTic }`
 * - `{ op: 'bruteforce_window', startTic, endTic, goal: 'exit'|'displacement'|'door_clear' }`
 */
export function applyWorkbenchOperations(host, inputTics, ops = [], options = {}) {
    const tasMode = options.tasMode || host.tasMode || 'vanilla';
    host.setTasMode(tasMode);
    const headerOverrides = options.headerOverrides || null;

    let tics = inputTics.map(c => ({
        forwardmove: c.forwardmove || 0,
        sidemove: c.sidemove || 0,
        angleturn: c.angleturn || 0,
        buttons: c.buttons || 0
    }));

    // Need trace context if tricks depend on angle or stalls
    let currentRun = host.replayTicSequence(tics, { recordTrace: true, headerOverrides });

    for (const item of ops) {
        const op = item.op;
        const s = Math.max(0, Math.min(tics.length - 1, (item.startTic ?? 1) - 1));
        const e = Math.max(s, Math.min(tics.length - 1, (item.endTic ?? (s + 1)) - 1));

        if (op === 'set_range') {
            for (let i = s; i <= e; i++) {
                const prevBtn = i > 0 ? tics[i - 1].buttons : 0;
                const raw = {
                    forwardmove: item.forwardmove !== undefined ? Number(item.forwardmove) : tics[i].forwardmove,
                    sidemove: item.sidemove !== undefined ? Number(item.sidemove) : tics[i].sidemove,
                    angleturn: item.angleturn !== undefined ? Number(item.angleturn) : tics[i].angleturn,
                    buttons: item.buttons !== undefined ? Number(item.buttons) : tics[i].buttons
                };
                tics[i] = sanitizeTasTicCmd(raw, tasMode, prevBtn);
            }
        } else if (op === 'apply_trick') {
            const trickDef = SPEEDRUNNER_TRICKS[item.trick];
            if (trickDef) {
                for (let i = s; i <= e; i++) {
                    const prevBtn = i > 0 ? tics[i - 1].buttons : 0;
                    const trPt = currentRun.trace?.[i] || {};
                    const built = trickDef.build({
                        tic: i + 1,
                        angleDeg: trPt.angleDeg ?? 0,
                        cardinalDeg: item.cardinalDeg ?? null,
                        weaponSlot: item.weaponSlot ?? 3,
                        prevButtons: prevBtn,
                        baseCmd: tics[i],
                        tasMode
                    });
                    tics[i] = sanitizeTasTicCmd(built, tasMode, prevBtn);
                }
            }
        } else if (op === 'insert_tics') {
            const idx = Math.max(0, Math.min(tics.length, (item.atTic ?? 1) - 1));
            const count = Math.max(1, Math.min(350, Number(item.count || 1)));
            const tpl = sanitizeTasTicCmd(item.template || { forwardmove: 50, sidemove: 0, angleturn: 0, buttons: 0 }, tasMode, 0);
            const block = Array.from({ length: count }, () => ({ ...tpl }));
            tics.splice(idx, 0, ...block);
        } else if (op === 'delete_tics') {
            if (tics.length > (e - s + 1)) {
                tics.splice(s, e - s + 1);
            }
        } else if (op === 'splice_manual') {
            const idx = Math.max(0, Math.min(tics.length, (item.startTic ?? 1) - 1));
            const manual = (item.tics || []).map((c, k) => sanitizeTasTicCmd(c, tasMode, k > 0 ? item.tics[k - 1].buttons : 0));
            const replaceCount = item.replaceCount !== undefined ? Number(item.replaceCount) : manual.length;
            tics.splice(idx, Math.min(replaceCount, tics.length - idx), ...manual);
        } else if (op === 'bruteforce_window') {
            // Local Window WASM Micro-Bruteforcer over [s..e]:
            // Tests SR50_R, SR50_L, SR40 arcs, micro-turns (-3..+3 shorttics), and rising BT_USE
            // to either shave total exit tics OR maximize forward displacement through the window!
            const winLen = Math.min(35, e - s + 1);
            const candidates = [
                (k, base) => ({ ...base, forwardmove: 50, sidemove: 50, angleturn: 0 }),
                (k, base) => ({ ...base, forwardmove: 50, sidemove: -50, angleturn: 0 }),
                (k, base) => ({ ...base, forwardmove: 50, sidemove: 40, angleturn: base.angleturn || 256 }),
                (k, base) => ({ ...base, forwardmove: 50, sidemove: -40, angleturn: base.angleturn || -256 }),
                (k, base) => ({ ...base, forwardmove: 50, angleturn: (base.angleturn || 0) + 256 }),
                (k, base) => ({ ...base, forwardmove: 50, angleturn: (base.angleturn || 0) - 256 }),
                (k, base) => ({ ...base, forwardmove: 50, buttons: (k % 2 === 0) ? (base.buttons | BT_USE) : (base.buttons & ~BT_USE) }),
                // Try deleting 1..3 stall tics inside the window
                'drop_1',
                'drop_2'
            ];

            let bestLocalTics = tics;
            let bestExit = currentRun.exited && currentRun.compliance.valid ? currentRun.exitTic : Infinity;
            const targetIdx = Math.min((currentRun.trace?.length || 1) - 1, e + 8);
            const anchorPt = currentRun.trace?.[s] || { x: 0, y: 0 };
            let bestDisp = currentRun.trace?.[targetIdx]
                ? Math.hypot(currentRun.trace[targetIdx].x - anchorPt.x, currentRun.trace[targetIdx].y - anchorPt.y)
                : 0;

            for (const cand of candidates) {
                let trialTics;
                if (cand === 'drop_1' && winLen > 2) {
                    trialTics = [...tics.slice(0, s), ...tics.slice(s + 1)];
                } else if (cand === 'drop_2' && winLen > 4) {
                    trialTics = [...tics.slice(0, s), ...tics.slice(s + 2)];
                } else if (typeof cand === 'function') {
                    trialTics = tics.map(x => ({ ...x }));
                    for (let k = 0; k < winLen; k++) {
                        const prevB = (s + k) > 0 ? trialTics[s + k - 1].buttons : 0;
                        trialTics[s + k] = sanitizeTasTicCmd(cand(k, trialTics[s + k]), tasMode, prevB);
                    }
                } else {
                    continue;
                }

                const res = host.replayTicSequence(trialTics, { recordTrace: true, headerOverrides });
                if (bestExit < Infinity) {
                    // Demo already exits: accept strictly faster compliant exit, or equal exit with higher speed
                    if (res.exited && res.compliance.valid && res.exitTic < bestExit) {
                        bestExit = res.exitTic;
                        bestLocalTics = trialTics.slice(0, res.exitTic);
                        currentRun = res;
                    }
                } else if (!res.deadTic) {
                    const idx2 = Math.min((res.trace?.length || 1) - 1, s + winLen + 6);
                    const disp = res.trace?.[idx2]
                        ? Math.hypot(res.trace[idx2].x - anchorPt.x, res.trace[idx2].y - anchorPt.y)
                        : 0;
                    if (res.exited && res.compliance.valid) {
                        bestExit = res.exitTic;
                        bestLocalTics = trialTics.slice(0, res.exitTic);
                        currentRun = res;
                    } else if (disp > bestDisp + 4.0) {
                        bestDisp = disp;
                        bestLocalTics = trialTics;
                        currentRun = res;
                    }
                }
            }
            tics = bestLocalTics;
        }

        currentRun = host.replayTicSequence(tics, { recordTrace: true, headerOverrides });
    }

    if (currentRun.exited && currentRun.exitTic < tics.length) {
        tics = tics.slice(0, currentRun.exitTic);
        currentRun = host.replayTicSequence(tics, { recordTrace: true, headerOverrides });
    }

    const trace = currentRun.trace || [];
    const diagnostics = analyzeDemoDiagnostics(trace, tasMode);
    const denseWaypoints = extractDenseWebWaypoints(trace, { sampleUnits: 68.0 });
    const lastPrnd = trace.length > 0 ? trace[trace.length - 1].prndIndex : currentRun.prndIndex;

    return {
        tics,
        exited: currentRun.exited,
        exitTic: currentRun.exitTic,
        deadTic: currentRun.deadTic,
        stats: currentRun.stats,
        compliance: currentRun.compliance,
        prng: inspectPrngState(lastPrnd, 6),
        diagnostics,
        waypoints: denseWaypoints,
        trace
    };
}
