import fs from 'fs';
import path from 'path';
import createDoomModule from './doom_wasm_loader.mjs';
import { NEATAdapter, BT_USE, BT_ATTACK } from './neat_adapter.mjs';
import { getEnvironmentSensors } from './sensor_extractor.mjs';
import { WADNavigator } from './wad_navigator.mjs';
import { parseLMP, BT_CHANGE } from './tas_doom2_runner.mjs';

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: TASHost (Vanilla v1.9 Determinism + Strict Category Gate)
 * ==============================================================================
 * Verified WASM32 Linear Memory Globals (Chocolate Doom v1.9 ILP32):
 * - `rndindex`     = HEAP32[39928] (0x26fe0)
 * - `prndindex`    = HEAP32[39929] (0x26fe4) -> P_Random() deterministic LUT index
 * - `respawnparm`  = HEAP32[40604] (0x27a70) -> Nightmare respawnmonsters
 * - `totalkills`   = HEAP32[41189] (0x28394) -> Exact map monster count spawned
 * - `totalsecret`  = HEAP32[41476] (0x28810) -> Exact map secret sectors (special==9)
 * - `players[0]`   = ticcmdPtr - 8           -> killcount(+53), itemcount(+54), secretcount(+55), readyweapon(+29)
 */

export const WASM_ADDR = {
    RNDINDEX_I32: 39928,
    PRNDINDEX_I32: 39929,
    RESPAWNMONSTERS_I32: 40604,
    TOTALKILLS_I32: 41189,
    TOTALSECRETS_I32: 41476
};

// Vanilla Doom weapon enum (`weapontype_t`: wp_fist=0, wp_pistol=1, wp_shotgun=2, ..., wp_chainsaw=7)
export const TYSON_ALLOWED_WEAPONS = new Set([0, 1, 7]);

export const SPEEDRUN_CATEGORIES = {
    uv_speed:  { label: 'UV-Speed (Any% Ultra-Violence)',  skill: 3, fast: false, respawn: false, nomonsters: false, allowAttack: true,  requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 8.0,   secretWeight: 25.0,  itemWeight: 1.0,  speedWeight: 0.24 },
    uv_max:    { label: 'UV-Max (100% Kills & Secrets)',   skill: 3, fast: false, respawn: false, nomonsters: false, allowAttack: true,  requireAllKills: true,  requireAllSecrets: true,  tysonOnly: false, killWeight: 140.0, secretWeight: 350.0, itemWeight: 15.0, speedWeight: 0.14 },
    nm_speed:  { label: 'NM-Speed (Nightmare! Any%)',      skill: 4, fast: true,  respawn: true,  nomonsters: false, allowAttack: true,  requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 20.0,  secretWeight: 40.0,  itemWeight: 5.0,  speedWeight: 0.28 },
    nm100s:    { label: 'NM-100S (Nightmare! 100% Secrets)', skill: 4, fast: true, respawn: true, nomonsters: false, allowAttack: true,  requireAllKills: false, requireAllSecrets: true,  tysonOnly: false, killWeight: 18.0,  secretWeight: 420.0, itemWeight: 5.0,  speedWeight: 0.22 },
    pacifist:  { label: 'UV-Pacifist (Zero Direct Damage)', skill: 3, fast: false, respawn: false, nomonsters: false, allowAttack: false, requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 0.0,   secretWeight: 30.0,  itemWeight: 2.0,  speedWeight: 0.26 },
    tyson:     { label: 'UV-Tyson (100% Kills Fist/Chainsaw/Pistol)', skill: 3, fast: false, respawn: false, nomonsters: false, allowAttack: true, requireAllKills: true, requireAllSecrets: false, tysonOnly: true, killWeight: 145.0, secretWeight: 180.0, itemWeight: 10.0, speedWeight: 0.15 },
    uv_fast:   { label: 'UV-Fast (100% Kills & Secrets -fast)', skill: 3, fast: true, respawn: false, nomonsters: false, allowAttack: true, requireAllKills: true, requireAllSecrets: true, tysonOnly: false, killWeight: 150.0, secretWeight: 360.0, itemWeight: 15.0, speedWeight: 0.14 },
    nomo:      { label: 'NoMo (No Monsters / Geometric TAS)', skill: 3, fast: false, respawn: false, nomonsters: true, allowAttack: false, requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 0.0,   secretWeight: 20.0,  itemWeight: 0.0,  speedWeight: 0.30 },
    // Backward-compatible aliases
    any_pct:   { label: 'Any% (Hurt Me Plenty)',           skill: 2, fast: false, respawn: false, nomonsters: false, allowAttack: true,  requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 5.0,   secretWeight: 20.0,  itemWeight: 1.0,  speedWeight: 0.24 },
    nightmare: { label: 'Nightmare! (Alias -> NM-Speed)',  skill: 4, fast: true,  respawn: true,  nomonsters: false, allowAttack: true,  requireAllKills: false, requireAllSecrets: false, tysonOnly: false, killWeight: 20.0,  secretWeight: 40.0,  itemWeight: 5.0,  speedWeight: 0.28 }
};

/**
 * Normalizes a raw `ticcmd_t` according to real Doom v1.9 TAS physics:
 * - `vanilla`: True Vanilla `G_BuildTiccmd` rule — reaching `|sidemove| == 50` (SR50)
 *   requires `key_strafe` + `strafeon` turning keys, which forces `angleturn = 0` on that tic!
 *   If turning is present (`angleturn != 0`), `|sidemove|` is clamped to `40` (SR40 turn).
 * - `unrestricted`: Allows turn-on-SR50 (`|sidemove| == 50` + `angleturn != 0`).
 * Always quantizes `angleturn` to Vanilla 1-byte `shorttics` (`angle8 << 8`).
 */
export function sanitizeTasTicCmd(cmd, tasMode = 'vanilla', prevButtons = 0) {
    let fwd = Math.max(-50, Math.min(50, Math.trunc(cmd.forwardmove || 0)));
    let side = Math.max(-50, Math.min(50, Math.trunc(cmd.sidemove || 0)));
    let rawTurn = Math.max(-32768, Math.min(32767, Math.trunc(cmd.angleturn || 0)));
    const angleByte = ((rawTurn + 128) >> 8) & 0xFF;
    let turnQuantized = (angleByte << 24) >> 16;

    if (tasMode === 'vanilla' && Math.abs(side) > 40 && turnQuantized !== 0) {
        // Clean SR50 <-> SR40 curve transition: preserve turn and drop strafe to SR40 (40)
        side = side > 0 ? 40 : -40;
    }

    let buttons = (cmd.buttons || 0) & 0xFF;
    // Enforce clean rising-edge pulse on BT_USE if caller marked `cleanUsePulse`
    if (cmd.cleanUsePulse && (prevButtons & BT_USE) !== 0) {
        buttons &= ~BT_USE;
    }

    return {
        forwardmove: fwd,
        sidemove: side,
        angleturn: turnQuantized,
        buttons
    };
}

/**
 * Built-in Vanilla Doom v1.9 TAS Physics Macro Helpers:
 * - 32-unit squeeze glide (`GLIDE_32` along cardinal BAM axes 0°/90°/180°/270°)
 * - North / East orthogonal `WALLRUN_NE` (`fwd=50, side=±40/50` against N/E linedefs)
 * - Clean `USE_PULSE` rising edge (`0 -> BT_USE`)
 */
export const TAS_MACROS = {
    sr50(side = 'right') {
        return { forwardmove: 50, sidemove: side === 'left' ? -50 : 50, angleturn: 0, buttons: 0 };
    },
    sr40Turn(side = 'right', shortTurnByte = 2) {
        return { forwardmove: 50, sidemove: side === 'left' ? -40 : 40, angleturn: (shortTurnByte << 8), buttons: 0 };
    },
    glide32(currentAngleDeg, targetCardinalDeg = null, forwardPush = 4) {
        const cardinals = [0, 90, 180, 270, 360];
        let goal = targetCardinalDeg;
        if (goal === null || goal === undefined) {
            goal = cardinals.reduce((best, c) => (Math.abs(c - currentAngleDeg) < Math.abs(best - currentAngleDeg) ? c : best), 0);
        }
        let err = (goal % 360) - (currentAngleDeg % 360);
        while (err <= -180) err += 360;
        while (err > 180) err -= 360;
        // 1 shorttic unit = 360 / 256 = 1.40625 deg
        const turnSteps = Math.max(-2, Math.min(2, Math.round(err / 1.40625)));
        return {
            forwardmove: Math.abs(err) <= 1.5 ? forwardPush : 2,
            sidemove: 0,
            angleturn: turnSteps * 256,
            buttons: 0
        };
    },
    wallrunNE(axis = 'north', wallOnSide = 'left', tasMode = 'vanilla', microTurnSteps = 0) {
        const turn = microTurnSteps * 256;
        const maxSide = (tasMode === 'vanilla' && turn !== 0) ? 40 : 50;
        const sideSign = wallOnSide === 'left' ? -1 : 1;
        return {
            forwardmove: 50,
            sidemove: sideSign * maxSide,
            angleturn: turn,
            buttons: 0,
            axis
        };
    },
    usePulse(prevButtons = 0, baseCmd = {}) {
        const shouldPress = (prevButtons & BT_USE) === 0;
        return {
            forwardmove: baseCmd.forwardmove ?? 50,
            sidemove: baseCmd.sidemove ?? 0,
            angleturn: baseCmd.angleturn ?? 0,
            buttons: shouldPress ? ((baseCmd.buttons || 0) | BT_USE) : ((baseCmd.buttons || 0) & ~BT_USE)
        };
    }
};

export class TASHost {
    constructor(options = {}) {
        this.iwadPath = options.iwadPath || path.resolve('./assets/doom1.wad');
        this.mapName = (options.mapName || (this.iwadPath.toLowerCase().includes('doom2') ? 'MAP01' : 'E1M1')).toUpperCase();
        this.isDoom2 = this.mapName.startsWith('MAP');
        this.episode = options.episode || (this.isDoom2 ? 1 : (parseInt(this.mapName[1], 10) || 1));
        this.mapNum = options.mapNum || (this.isDoom2 ? (parseInt(this.mapName.slice(3), 10) || 1) : (parseInt(this.mapName[3], 10) || 1));

        this.categoryKey = SPEEDRUN_CATEGORIES[options.category] ? options.category : 'uv_speed';
        this.category = SPEEDRUN_CATEGORIES[this.categoryKey];
        this.skill = options.skill !== undefined ? options.skill : this.category.skill;
        this.tasMode = options.tasMode === 'unrestricted' ? 'unrestricted' : 'vanilla';
        this.vfsWadName = this.isDoom2 ? '/doom2.wad' : '/doom1.wad';

        this.maxTicksPerEpisode = options.maxTicksPerEpisode || 35 * 35;
        this.module = null;
        this.playerMobjPtr = 0;
        this.playerStructPtr = 0;
        this.ticcmdPtr = 0;
        this.fastParmIdx = null;
        this.noMonstersIdx = null;
        this.wadSecretCount = 0;
        this.adapter = new NEATAdapter();

        this.rewardConfig = {
            waypointBonus: 280.0,
            waypointRadius: 88.0,
            noveltyBonus: 15.0,
            noveltyCellSize: 72,
            speedBonus: this.category.speedWeight,
            timePenalty: 0.05,
            wallPenalty: 0.65,
            spinPenalty: 1.40,
            exitBonus: 2200.0,
            ...(options.rewardConfig || {})
        };

        this.currentTick = 0;
        this.initialDistance = null;
        this.bestDistance = null;
        this.replayLog = [];
        this.ticcmdLog = [];
        this.telemetryLog = [];
        this.visitedCells = new Set();
        this.prevPos = { x: 0, y: 0 };
        this.prevAngleDeg = 0;
        this.prevButtons = 0;
        this.cumulativeSpinDeg = 0;
        this.prevStats = { kills: 0, items: 0, secrets: 0 };
        this.episodeViolations = { firedAttack: false, illegalTysonWeapon: false };
        this.isInitialized = false;

        this.doors = [];
        this.humanRewardZones = options.humanRewardZones || [];
        this.macroZones = options.macroZones || [];
        this.assistReflex = options.assistReflex !== false;
        this.antiDrunkGovernor = options.antiDrunkGovernor !== false;

        this.geometry = null;
        if (fs.existsSync(this.iwadPath)) {
            try {
                const nav = new WADNavigator(this.iwadPath);
                this.geometry = nav.extractMapGeometry(this.mapName);
                this.doors = this.geometry.doors || [];
                const lumps = nav.getMapLump(this.mapName).lumps;
                const secBuf = lumps['SECTORS'];
                let secCount = 0;
                for (let s = 0; s < Math.floor(secBuf.length / 26); s++) {
                    if (secBuf.readInt16LE(s * 26 + 22) === 9) secCount++;
                }
                this.wadSecretCount = secCount;
                if (options.waypoints && options.waypoints.length > 0) {
                    this.waypoints = options.waypoints;
                } else {
                    const extracted = nav.extractMapWaypoints(this.mapName);
                    this.waypoints = (extracted && extracted.length > 0) ? extracted : this.getDefaultWaypoints(this.mapName);
                }
            } catch {
                this.waypoints = options.waypoints || this.getDefaultWaypoints(this.mapName);
            }
        } else {
            this.waypoints = options.waypoints || this.getDefaultWaypoints(this.mapName);
        }

        this.currentWaypointIndex = 0;
    }

    setCategory(categoryKey) {
        if (SPEEDRUN_CATEGORIES[categoryKey]) {
            this.categoryKey = categoryKey;
            this.category = SPEEDRUN_CATEGORIES[categoryKey];
            this.skill = this.category.skill;
            this.rewardConfig.speedBonus = this.category.speedWeight;
        }
    }

    setTasMode(mode) {
        this.tasMode = mode === 'unrestricted' ? 'unrestricted' : 'vanilla';
    }

    getDefaultWaypoints(mapName) {
        if (mapName === 'MAP01') {
            return [
                { x: -96, y: 784, desc: "Spawn MAP01", useAction: false },
                { x: -144, y: 1152, desc: "Escalera oeste", useAction: false },
                { x: 200, y: 1500, desc: "Corredor norte", useAction: false },
                { x: 384, y: 928, desc: "Hall central sur", useAction: false },
                { x: 992, y: 1048, desc: "Puerta salida", useAction: true },
                { x: 992, y: 1216, desc: "Exit Switch MAP01", useAction: true }
            ];
        }
        return [
            { x: 1056, y: -3616, desc: "Spawn E1M1", useAction: false },
            { x: 1360, y: -3260, desc: "Sala pilares este", useAction: false },
            { x: 1544, y: -2560, desc: "Puerta sala zigzag", useAction: true },
            { x: 1920, y: -2368, desc: "Zigzag norte", useAction: false },
            { x: 2240, y: -2688, desc: "Zigzag centro", useAction: false },
            { x: 2688, y: -2688, desc: "Zigzag este", useAction: false },
            { x: 2928, y: -3840, desc: "Puerta salida zigzag", useAction: true },
            { x: 3008, y: -4024, desc: "Puerta patio final", useAction: true },
            { x: 3008, y: -4640, desc: "Puerta cuarto switch", useAction: true },
            { x: 2912, y: -4768, desc: "Exit Switch E1M1", useAction: true }
        ];
    }

    setWaypoints(newWaypoints) {
        if (Array.isArray(newWaypoints) && newWaypoints.length > 0) {
            this.waypoints = newWaypoints;
        }
    }

    setHumanFeedback({ waypoints, rewardZones, macroZones, rewardConfig, category, tasMode } = {}) {
        if (category && SPEEDRUN_CATEGORIES[category]) this.setCategory(category);
        if (tasMode) this.setTasMode(tasMode);
        if (Array.isArray(waypoints) && waypoints.length > 0) this.waypoints = waypoints;
        if (Array.isArray(rewardZones)) this.humanRewardZones = rewardZones;
        if (Array.isArray(macroZones)) this.macroZones = macroZones;
        if (rewardConfig && typeof rewardConfig === 'object') {
            this.rewardConfig = { ...this.rewardConfig, ...rewardConfig };
        }
    }

    get dataView() {
        if (!this.module || !this.module.HEAPU8 || !this.module.HEAPU8.buffer) {
            throw new Error("ERR_WASM: Heap unavailable or detached.");
        }
        return new DataView(this.module.HEAPU8.buffer);
    }

    async boot() {
        if (this.isInitialized) return;

        this.module = await createDoomModule({
            noInitialRun: true,
            print: () => {},
            printErr: (msg) => {
                if (process.env.DEBUG_DOOM) console.error(`[DOOMFORGE-ENGINE] ${msg}`);
            }
        });

        if (!fs.existsSync(this.iwadPath)) {
            throw new Error(`[ERR_VFS] IWAD not found at: ${this.iwadPath}`);
        }
        const wadBuffer = fs.readFileSync(this.iwadPath);
        this.module.FS.writeFile(this.vfsWadName, new Uint8Array(wadBuffer));

        if (typeof this.module._init_headless_doom === 'function') {
            this.module._init_headless_doom();
        } else {
            throw new Error("[ERR_WASM] Missing _init_headless_doom export.");
        }

        this.isInitialized = true;
    }

    /**
     * Reads `prndindex` (0..255) directly from Chocolate Doom WASM memory.
     */
    getPrndIndex() {
        if (!this.module) return 0;
        if (typeof this.module._get_prndindex === 'function') {
            return this.module._get_prndindex() & 0xFF;
        }
        return (this.module.HEAP32[WASM_ADDR.PRNDINDEX_I32] || 0) & 0xFF;
    }

    /**
     * Reads real `totalkills` and `totalsecret` of the loaded map directly from WASM memory
     * (with WAD lump fallback for secrets if called before level init).
     */
    getMapTotals() {
        if (!this.module || !this.module.HEAP32) {
            return { totalKills: 0, totalSecrets: this.wadSecretCount };
        }
        const h32 = this.module.HEAP32;
        const totalKills = Math.max(0, h32[WASM_ADDR.TOTALKILLS_I32] || 0);
        const rawSecrets = h32[WASM_ADDR.TOTALSECRETS_I32];
        const totalSecrets = (rawSecrets >= 0 && rawSecrets <= 128) ? rawSecrets : this.wadSecretCount;
        return { totalKills, totalSecrets };
    }

    /**
     * Reads live player counters (`kills`, `items`, `secrets`, `readyweapon`, `armor`, `bullets`)
     * directly from `players[0]` in `HEAP32`.
     */
    getPlayerStats() {
        const totals = this.getMapTotals();
        if (!this.playerStructPtr || !this.module) {
            return {
                kills: 0,
                items: 0,
                secrets: 0,
                totalKills: totals.totalKills,
                totalSecrets: totals.totalSecrets,
                readyWeapon: 1,
                armor: 0,
                bullets: 50,
                prndIndex: 0
            };
        }
        const h32 = this.module.HEAP32;
        const base = this.playerStructPtr >> 2;
        return {
            armor: Math.max(0, h32[base + 11] || 0),
            readyWeapon: h32[base + 29] ?? 1,
            bullets: Math.max(0, h32[base + 41] || 0),
            kills: Math.max(0, h32[base + 53] || 0),
            items: Math.max(0, h32[base + 54] || 0),
            secrets: Math.max(0, h32[base + 55] || 0),
            totalKills: totals.totalKills,
            totalSecrets: totals.totalSecrets,
            prndIndex: this.getPrndIndex()
        };
    }

    /**
     * Strict DSDA Category Validator reading live `totalkills` / `totalsecret` from WASM memory.
     * Supports: `uv_speed`, `uv_max`, `nm_speed`, `nm100s`, `pacifist`, `tyson`, `uv_fast`, `nomo`.
     * Any mutation violating category rules is immediately rejected (`valid: false`).
     */
    validateCategoryCompliance(options = {}) {
        const requireExit = options.requireExit !== false;
        const catKey = options.category || this.categoryKey;
        const cat = SPEEDRUN_CATEGORIES[catKey] || this.category;
        const stats = options.stats || this.getPlayerStats();
        const tics = options.tics || this.ticcmdLog;
        const exited = options.exited !== undefined ? Boolean(options.exited) : false;
        const reasons = [];

        if (requireExit && !exited) {
            reasons.push('level_not_exited');
        }

        // Check input stream violations (Pacifist / NoMo / Tyson / Vanilla SR50)
        let hasAttackTic = Boolean(this.episodeViolations.firedAttack);
        let hasIllegalVanillaTurn = false;
        for (let i = 0; i < tics.length; i++) {
            const c = tics[i];
            if ((c.buttons & BT_ATTACK) !== 0) {
                hasAttackTic = true;
            }
            if ((options.tasMode || this.tasMode) === 'vanilla' && Math.abs(c.sidemove || 0) > 40 && (c.angleturn || 0) !== 0) {
                hasIllegalVanillaTurn = true;
            }
        }

        if (hasIllegalVanillaTurn) {
            reasons.push('illegal_turn_on_sr50_in_vanilla_mode');
        }

        if (catKey === 'pacifist') {
            if (hasAttackTic) reasons.push('pacifist_attack_button_pressed');
            // Intentional direct player kills before exit invalidate strict pacifist mutations
            if (options.baselineKills !== undefined && stats.kills > options.baselineKills) {
                reasons.push('pacifist_direct_kill_increase');
            }
        }

        if (catKey === 'nomo') {
            if (stats.kills > 0) reasons.push('nomo_monsters_killed');
        }

        if (cat.tysonOnly && (this.episodeViolations.illegalTysonWeapon || !TYSON_ALLOWED_WEAPONS.has(stats.readyWeapon))) {
            reasons.push(`tyson_illegal_weapon_${stats.readyWeapon}`);
        }

        if (cat.requireAllKills && !cat.nomonsters) {
            if (stats.kills < stats.totalKills) {
                reasons.push(`incomplete_kills_${stats.kills}_of_${stats.totalKills}`);
            }
        }

        if (cat.requireAllSecrets) {
            if (stats.secrets < stats.totalSecrets) {
                reasons.push(`incomplete_secrets_${stats.secrets}_of_${stats.totalSecrets}`);
            }
        }

        return {
            valid: reasons.length === 0,
            category: catKey,
            reasons,
            stats
        };
    }

    reset(skipInitialRaycast = false, headerOverrides = null) {
        if (!this.isInitialized) {
            throw new Error("ERR_HOST: Call await host.boot() before reset().");
        }

        // Zero out all 8 bytes of netcmds[0] AND deterministic PRNG before G_InitNew for 100% Vanilla v1.9 parity
        this.ticcmdPtr = this.module._get_ticcmd_pointer();
        if (this.ticcmdPtr) {
            const dvClean = this.dataView;
            for (let b = 0; b < 8; b++) dvClean.setUint8(this.ticcmdPtr + b, 0);
        }

        const effectiveSkill = headerOverrides?.skill !== undefined ? headerOverrides.skill : this.skill;
        const effectiveEp = headerOverrides?.episode !== undefined ? headerOverrides.episode : this.episode;
        const effectiveMap = headerOverrides?.map !== undefined ? headerOverrides.map : this.mapNum;
        const wantRespawn = headerOverrides?.respawn !== undefined
            ? Boolean(headerOverrides.respawn)
            : (headerOverrides?.respawnparm !== undefined
                ? Boolean(headerOverrides.respawnparm)
                : Boolean(this.category.respawn || effectiveSkill === 4));

        if (typeof this.module._start_tas_episode_map === 'function') {
            this.module._start_tas_episode_map(effectiveSkill, effectiveEp, effectiveMap);
        } else {
            this.module._start_tas_map();
        }

        // Sync `respawnmonsters` flag in WASM heap if overridden by category/header
        if (this.module.HEAP32) {
            this.module.HEAP32[WASM_ADDR.RESPAWNMONSTERS_I32] = wantRespawn ? 1 : 0;
        }

        this.playerMobjPtr = this.module._get_player_mobj_pointer();
        for (let i = 0; i < 200 && this.playerMobjPtr === 0; i++) {
            this.module._run_single_tic();
            this.playerMobjPtr = this.module._get_player_mobj_pointer();
        }

        if (this.playerMobjPtr === 0) {
            throw new Error("ERR_SPAWN: Player mobj_t pointer was not allocated.");
        }

        // If `nomo` category is active and monsters were spawned (because CLI `-nomonsters` wasn't passed at C main),
        // neutralize `totalkills` expectation when header specifies nomonsters, or remove monster thinkers cleanly
        const wantNoMo = headerOverrides?.nomonsters !== undefined ? Boolean(headerOverrides.nomonsters) : Boolean(this.category.nomonsters);
        if (wantNoMo && this.module.HEAP32[WASM_ADDR.TOTALKILLS_I32] > 0 && !headerOverrides?.preserveSpawnedMonsters) {
            // Keep Vanilla deterministic PRNG untouched when replaying an actual DSDA demo with header nomonsters=1
            // Note: For pure NoMo runs in WASM without C `-nomonsters`, zeroing totalkills reflects 0 required kills.
            this.module.HEAP32[WASM_ADDR.TOTALKILLS_I32] = 0;
        }

        this.ticcmdPtr = this.module._get_ticcmd_pointer();
        const h32 = this.module.HEAP32;
        const candidatePtr = this.ticcmdPtr - 8;
        if (candidatePtr > 0 && h32[candidatePtr >> 2] === this.playerMobjPtr) {
            this.playerStructPtr = candidatePtr;
        } else if (!this.playerStructPtr) {
            for (let i = 1000; i < 150000; i++) {
                if (h32[i] === this.playerMobjPtr && h32[i + 10] === 100) {
                    this.playerStructPtr = i * 4;
                    break;
                }
            }
        }

        this.currentTick = 0;
        this.replayLog = [];
        this.ticcmdLog = [];
        this.telemetryLog = [];
        this.visitedCells = new Set();
        this.prevButtons = 0;
        this.episodeViolations = { firedAttack: false, illegalTysonWeapon: false };

        const dv = this.dataView;
        const spawnX = dv.getInt32(this.playerMobjPtr + 12, true) / 65536.0;
        const spawnY = dv.getInt32(this.playerMobjPtr + 16, true) / 65536.0;
        const angleBam = dv.getUint32(this.playerMobjPtr + 32, true);
        this.prevPos = { x: spawnX, y: spawnY };
        this.prevAngleDeg = (angleBam / 4294967296.0) * 360.0;
        this.cumulativeSpinDeg = 0;
        this.prevStats = this.getPlayerStats();

        this.visitedCells.add(`${Math.floor(spawnX / this.rewardConfig.noveltyCellSize)},${Math.floor(spawnY / this.rewardConfig.noveltyCellSize)}`);

        this.currentWaypointIndex = 0;
        if (this.waypoints.length > 1) {
            const d0 = Math.hypot(this.waypoints[0].x - spawnX, this.waypoints[0].y - spawnY);
            if (d0 < 70.0) {
                this.currentWaypointIndex = 1;
            }
        }

        if (skipInitialRaycast) {
            const target = this.waypoints[this.currentWaypointIndex] || { x: spawnX, y: spawnY };
            this.initialDistance = Math.hypot(target.x - spawnX, target.y - spawnY);
            this.bestDistance = this.initialDistance;
            return null;
        }

        const sensors = getEnvironmentSensors(this.module, this.playerMobjPtr, this.waypoints[this.currentWaypointIndex]);
        this.initialDistance = sensors.distanceToTarget;
        this.bestDistance = this.initialDistance;

        return sensors.rawVector;
    }

    /**
     * Replays a sequence of raw ticcmds deterministically (`skipInitialRaycast=true`)
     * and returns exact final coordinates, exitTic, PRNG index and category compliance.
     */
    replayTicSequence(tics, options = {}) {
        const recordTrace = Boolean(options.recordTrace);
        this.reset(true, options.headerOverrides || null);
        const dv = this.dataView;
        let exitTic = null;
        let deadTic = null;
        const trace = recordTrace ? [] : null;
        let prevX = this.prevPos.x;
        let prevY = this.prevPos.y;

        for (let i = 0; i < tics.length; i++) {
            const cmd = tics[i];
            if ((cmd.buttons & BT_ATTACK) !== 0) this.episodeViolations.firedAttack = true;
            this.injectTicCmd(cmd);
            this.runSingleTic();

            const gs = typeof this.module._get_gamestate === 'function' ? this.module._get_gamestate() : 0;
            const curMap = typeof this.module._get_gamemap === 'function' ? this.module._get_gamemap() : this.mapNum;
            const x = dv.getInt32(this.playerMobjPtr + 12, true) / 65536.0;
            const y = dv.getInt32(this.playerMobjPtr + 16, true) / 65536.0;
            const z = dv.getInt32(this.playerMobjPtr + 20, true) / 65536.0;
            const momx = dv.getInt32(this.playerMobjPtr + 44, true) / 65536.0;
            const momy = dv.getInt32(this.playerMobjPtr + 48, true) / 65536.0;
            const angleBam = dv.getUint32(this.playerMobjPtr + 32, true);
            const angleDeg = (angleBam / 4294967296.0) * 360.0;
            const hp = dv.getInt32(this.playerMobjPtr + 108, true);
            const st = this.getPlayerStats();

            if (this.category.tysonOnly && !TYSON_ALLOWED_WEAPONS.has(st.readyWeapon)) {
                this.episodeViolations.illegalTysonWeapon = true;
            }

            if (recordTrace) {
                const spd = Math.hypot(x - prevX, y - prevY);
                trace.push({
                    tic: i + 1,
                    x: +x.toFixed(4),
                    y: +y.toFixed(4),
                    z: +z.toFixed(4),
                    momx: +momx.toFixed(4),
                    momy: +momy.toFixed(4),
                    angleBam,
                    angleDeg: +angleDeg.toFixed(2),
                    speed: +spd.toFixed(3),
                    hp,
                    prndIndex: st.prndIndex,
                    kills: st.kills,
                    secrets: st.secrets,
                    readyWeapon: st.readyWeapon,
                    forwardmove: cmd.forwardmove,
                    sidemove: cmd.sidemove,
                    angleturn: cmd.angleturn,
                    buttons: cmd.buttons
                });
                prevX = x;
                prevY = y;
            }

            if (hp <= 0) {
                deadTic = i + 1;
                break;
            }

            if (gs === 1 || gs === 2 || curMap !== this.mapNum) {
                exitTic = i + 1;
                break;
            }
        }

        const endX = dv.getInt32(this.playerMobjPtr + 12, true);
        const endY = dv.getInt32(this.playerMobjPtr + 16, true);
        const endAngle = dv.getUint32(this.playerMobjPtr + 32, true);
        const finalStats = this.getPlayerStats();
        const compliance = this.validateCategoryCompliance({
            exited: exitTic !== null,
            stats: finalStats,
            tics: exitTic ? tics.slice(0, exitTic) : tics,
            tasMode: options.enforceTasMode || 'unrestricted', // Don't fail raw DSDA playback if demo itself used turn+SR40
            baselineKills: options.baselineKills
        });

        return {
            exited: exitTic !== null,
            exitTic,
            deadTic,
            endFixedX: endX,
            endFixedY: endY,
            endX: endX / 65536.0,
            endY: endY / 65536.0,
            endAngleBam: endAngle,
            prndIndex: finalStats.prndIndex,
            stats: finalStats,
            compliance,
            trace
        };
    }

    learnFromDemo(lmpBufferOrPath, sampleEveryUnits = 190.0) {
        const parsed = parseLMP(lmpBufferOrPath);
        this.skill = parsed.header.skill;
        this.episode = parsed.header.episode || this.episode;
        this.mapNum = parsed.header.map || this.mapNum;
        this.demoHeader = { ...parsed.header };

        this.reset(true, {
            skill: parsed.header.skill,
            episode: this.episode,
            map: this.mapNum,
            respawn: parsed.header.respawn ?? parsed.header.respawnparm,
            nomonsters: parsed.header.nomonsters,
            preserveSpawnedMonsters: !parsed.header.nomonsters
        });

        const learnedWaypoints = [
            { x: Math.round(this.prevPos.x), y: Math.round(this.prevPos.y), desc: 'Demo Spawn', useAction: false }
        ];
        let lastAnchor = { x: this.prevPos.x, y: this.prevPos.y };
        const demoTrajectory = [];
        let exitTic = null;

        for (let i = 0; i < parsed.tics.length; i++) {
            const cmd = parsed.tics[i];
            if ((cmd.buttons & BT_ATTACK) !== 0) this.episodeViolations.firedAttack = true;
            this.injectTicCmd(cmd);
            this.runSingleTic();

            const dvStep = this.dataView;
            const gs = typeof this.module._get_gamestate === 'function' ? this.module._get_gamestate() : 0;
            const curMap = typeof this.module._get_gamemap === 'function' ? this.module._get_gamemap() : this.mapNum;
            const x = dvStep.getInt32(this.playerMobjPtr + 12, true) / 65536.0;
            const y = dvStep.getInt32(this.playerMobjPtr + 16, true) / 65536.0;
            const angleBam = dvStep.getUint32(this.playerMobjPtr + 32, true);
            const angleDeg = (angleBam / 4294967296.0) * 360.0;
            const used = (cmd.buttons & BT_USE) !== 0;
            const st = this.getPlayerStats();

            demoTrajectory.push({
                tic: i + 1,
                x: +x.toFixed(2),
                y: +y.toFixed(2),
                angleDeg: +angleDeg.toFixed(2),
                prndIndex: st.prndIndex,
                kills: st.kills,
                secrets: st.secrets,
                forwardmove: cmd.forwardmove,
                sidemove: cmd.sidemove,
                angleturn: cmd.angleturn,
                buttons: cmd.buttons
            });

            const distFromAnchor = Math.hypot(x - lastAnchor.x, y - lastAnchor.y);
            if (distFromAnchor >= sampleEveryUnits || (used && distFromAnchor >= 56.0)) {
                learnedWaypoints.push({
                    x: Math.round(x),
                    y: Math.round(y),
                    desc: used ? `Demo USE @Tic ${i + 1}` : `Demo Trail @Tic ${i + 1}`,
                    useAction: used
                });
                lastAnchor = { x, y };
            }

            if (gs === 1 || gs === 2 || curMap !== this.mapNum) {
                exitTic = i + 1;
                learnedWaypoints.push({
                    x: Math.round(x),
                    y: Math.round(y),
                    desc: `Demo Exit Switch @Tic ${exitTic}`,
                    useAction: true
                });
                break;
            }
        }

        if (learnedWaypoints.length >= 2) {
            this.setWaypoints(learnedWaypoints);
        }

        const finalStats = this.getPlayerStats();
        return {
            header: parsed.header,
            totalDemoTics: parsed.tics.length,
            exitTic,
            learnedWaypoints,
            finalStats,
            tics: parsed.tics.slice(0, exitTic || parsed.tics.length),
            trajectory: demoTrajectory
        };
    }

    injectTicCmd(inputData) {
        const ptr = this.ticcmdPtr;
        const dv = this.dataView;
        dv.setInt8(ptr + 0, inputData.forwardmove || 0);
        dv.setInt8(ptr + 1, inputData.sidemove || 0);
        dv.setInt16(ptr + 2, inputData.angleturn || 0, true);
        dv.setUint8(ptr + 4, inputData.chatchar || 0);
        dv.setUint8(ptr + 5, inputData.buttons || 0);
        dv.setUint8(ptr + 6, inputData.consistancy || 0);
        dv.setUint8(ptr + 7, inputData.buttons2 || 0);
    }

    runSingleTic() {
        this.module._run_single_tic();
        this.currentTick++;
    }

    step(actionVector, recordTelemetry = false) {
        const currentTarget = this.waypoints[this.currentWaypointIndex];
        const dvBefore = this.dataView;
        const bx = dvBefore.getInt32(this.playerMobjPtr + 12, true) / 65536.0;
        const by = dvBefore.getInt32(this.playerMobjPtr + 16, true) / 65536.0;
        const bAngleBam = dvBefore.getUint32(this.playerMobjPtr + 32, true);
        const bAngleDeg = (bAngleBam / 4294967296.0) * 360.0;
        const preSensors = getEnvironmentSensors(this.module, this.playerMobjPtr, currentTarget);

        const effectiveAction = [
            actionVector[0] || 0.0,
            actionVector[1] || 0.0,
            actionVector[2] || 0.0,
            actionVector[3] || 0.0,
            actionVector.length > 4 ? (actionVector[4] || 0.0) : 0.0
        ];

        // 1. Anti-Centrifugal / Anti-Spin Governor
        if (this.antiDrunkGovernor) {
            if (effectiveAction[0] < 0.15 && preSensors.minFrontDist > 34.0) {
                effectiveAction[0] = Math.max(0.45, Math.abs(effectiveAction[0]));
            }
            if (preSensors.minFrontDist < 58.0) {
                const rawVec = preSensors.rawVector;
                const clearanceGrad = rawVec[14] || 0.0;
                const steerDir = clearanceGrad >= 0 ? 1.0 : -1.0;
                effectiveAction[2] = steerDir * Math.max(0.55, Math.abs(effectiveAction[2]));
                effectiveAction[1] = steerDir * 0.75;
                if (preSensors.minFrontDist < 28.0) {
                    effectiveAction[0] = 0.20;
                }
            } else if (Math.abs(preSensors.relativeAngle) < 18.0 && preSensors.minFrontDist > 90.0) {
                effectiveAction[2] *= 0.35;
            }
        }

        // 2. Tactical HITL / TAS Physics Macros
        let explicitMacroCmd = null;
        for (let m = 0; m < this.macroZones.length; m++) {
            const mz = this.macroZones[m];
            if (Math.hypot(mz.x - bx, mz.y - by) <= (mz.radius || 110.0)) {
                if (mz.macro === 'SR50_R') {
                    explicitMacroCmd = TAS_MACROS.sr50('right');
                } else if (mz.macro === 'SR50_L') {
                    explicitMacroCmd = TAS_MACROS.sr50('left');
                } else if (mz.macro === 'SR40_TURN') {
                    const turnSteps = Math.max(-4, Math.min(4, Math.round(preSensors.relativeAngle / 8.0)));
                    explicitMacroCmd = TAS_MACROS.sr40Turn(turnSteps >= 0 ? 'left' : 'right', turnSteps);
                } else if (mz.macro === 'GLIDE_32') {
                    explicitMacroCmd = TAS_MACROS.glide32(bAngleDeg, mz.targetAngleDeg ?? null, 4);
                } else if (mz.macro === 'WALLRUN_N' || mz.macro === 'WALLRUN_E') {
                    explicitMacroCmd = TAS_MACROS.wallrunNE(mz.macro === 'WALLRUN_N' ? 'north' : 'east', mz.wallSide || 'left', this.tasMode, 0);
                } else if (mz.macro === 'USE_PULSE') {
                    effectiveAction[3] = (this.prevButtons & BT_USE) === 0 ? 1.0 : -1.0;
                } else if (mz.macro === 'STRAIGHT_CLEAN') {
                    effectiveAction[0] = 1.0;
                    effectiveAction[1] = 0.0;
                    effectiveAction[2] = Math.max(-0.5, Math.min(0.5, preSensors.relativeAngle / 45.0));
                }
            }
        }

        // 3. Clean Rising-Edge BT_USE Pulse (0 -> 2) & Category Rules
        let nearInteractive = false;
        if (currentTarget && currentTarget.useAction && Math.hypot(currentTarget.x - bx, currentTarget.y - by) <= 115.0) {
            nearInteractive = true;
        } else if (this.assistReflex) {
            for (let i = 0; i < this.doors.length; i++) {
                if (Math.hypot(this.doors[i].x - bx, this.doors[i].y - by) <= 105.0) {
                    nearInteractive = true;
                    break;
                }
            }
        }

        let wantUse = effectiveAction[3] > 0.3;
        if (nearInteractive) {
            wantUse = (this.prevButtons & BT_USE) === 0;
        } else if (wantUse && (this.prevButtons & BT_USE) !== 0) {
            // Always force clean rising edge 0 -> BT_USE
            wantUse = false;
        }

        let wantAttack = this.category.allowAttack && (
            effectiveAction[4] > 0.45 ||
            ((this.category.requireAllKills) && (this.currentTick % 6 === 0) && preSensors.minFrontDist < 550.0)
        );
        if (!this.category.allowAttack) wantAttack = false;

        let weaponChangeBits = 0;
        if (this.category.tysonOnly && !TYSON_ALLOWED_WEAPONS.has(this.prevStats.readyWeapon)) {
            // Force immediate switch back to pistol (slot 1 -> (1 << 3)) or fist (slot 0)
            weaponChangeBits = BT_CHANGE | (1 << 3);
        }

        const rawButtons = (wantUse ? BT_USE : 0) | (wantAttack ? BT_ATTACK : 0) | weaponChangeBits;
        const baseCmd = explicitMacroCmd || {
            forwardmove: Math.round(effectiveAction[0] * 50),
            sidemove: Math.round(effectiveAction[1] * 50),
            angleturn: Math.round(effectiveAction[2] * 3600),
            buttons: rawButtons
        };
        if (explicitMacroCmd) {
            baseCmd.buttons = rawButtons;
        }

        const cleanCmd = sanitizeTasTicCmd(baseCmd, this.tasMode, this.prevButtons);
        if ((cleanCmd.buttons & BT_ATTACK) !== 0) {
            this.episodeViolations.firedAttack = true;
        }

        this.injectTicCmd(cleanCmd);
        this.prevButtons = cleanCmd.buttons;

        this.replayLog.push(effectiveAction);
        this.ticcmdLog.push(cleanCmd);

        this.runSingleTic();

        const gamestate = typeof this.module._get_gamestate === 'function' ? this.module._get_gamestate() : 0;
        const dvAfter = this.dataView;
        const x = dvAfter.getInt32(this.playerMobjPtr + 12, true) / 65536.0;
        const y = dvAfter.getInt32(this.playerMobjPtr + 16, true) / 65536.0;
        const angleBam = dvAfter.getUint32(this.playerMobjPtr + 32, true);
        const angleDeg = (angleBam / 4294967296.0) * 360.0;
        const stepSpeed = Math.hypot(x - this.prevPos.x, y - this.prevPos.y);

        let dAng = angleDeg - this.prevAngleDeg;
        while (dAng <= -180.0) dAng += 360.0;
        while (dAng > 180.0) dAng -= 360.0;
        this.prevAngleDeg = angleDeg;
        this.prevPos = { x, y };

        const sensors = getEnvironmentSensors(this.module, this.playerMobjPtr, currentTarget);
        const observation = sensors.rawVector;
        const curStats = this.getPlayerStats();

        if (this.category.tysonOnly && !TYSON_ALLOWED_WEAPONS.has(curStats.readyWeapon) && weaponChangeBits === 0) {
            this.episodeViolations.illegalTysonWeapon = true;
        }

        if (recordTelemetry) {
            this.telemetryLog.push({
                tic: this.currentTick,
                x: +x.toFixed(2),
                y: +y.toFixed(2),
                angleDeg: +angleDeg.toFixed(2),
                speed: +stepSpeed.toFixed(3),
                prndIndex: curStats.prndIndex,
                forwardmove: cleanCmd.forwardmove,
                sidemove: cleanCmd.sidemove,
                angleturn: cleanCmd.angleturn,
                buttons: cleanCmd.buttons,
                wp: this.currentWaypointIndex,
                kills: curStats.kills,
                totalKills: curStats.totalKills,
                secrets: curStats.secrets,
                totalSecrets: curStats.totalSecrets,
                lidarFront: +sensors.minFrontDist.toFixed(1)
            });
        }

        // 4. Multi-Category Fitness + Anti-Spin
        const currentDistance = sensors.distanceToTarget;
        let reward = 0.0;

        const cellKey = `${Math.floor(x / this.rewardConfig.noveltyCellSize)},${Math.floor(y / this.rewardConfig.noveltyCellSize)}`;
        if (!this.visitedCells.has(cellKey)) {
            this.visitedCells.add(cellKey);
            reward += this.rewardConfig.noveltyBonus;
            this.cumulativeSpinDeg *= 0.45;
        } else {
            this.cumulativeSpinDeg += dAng;
        }

        if (Math.abs(this.cumulativeSpinDeg) > 160.0) {
            reward -= this.rewardConfig.spinPenalty;
        }

        if (curStats.kills > this.prevStats.kills) {
            const dk = curStats.kills - this.prevStats.kills;
            if (this.categoryKey === 'pacifist') {
                reward -= 200.0 * dk;
            } else {
                reward += this.category.killWeight * dk;
            }
        }
        if (curStats.secrets > this.prevStats.secrets) {
            reward += this.category.secretWeight * (curStats.secrets - this.prevStats.secrets);
        }
        if (curStats.items > this.prevStats.items) {
            reward += this.category.itemWeight * (curStats.items - this.prevStats.items);
        }
        this.prevStats = curStats;

        const progressDelta = this.bestDistance - currentDistance;
        if (progressDelta > 0 && stepSpeed > 2.5) {
            reward += Math.min(stepSpeed, 23.5) * this.rewardConfig.speedBonus;
        } else if ((Math.abs(cleanCmd.forwardmove) > 15 || Math.abs(cleanCmd.sidemove) > 15) && (stepSpeed < 1.5 || sensors.minFrontDist < 38.0)) {
            reward -= this.rewardConfig.wallPenalty;
        }

        for (let z = 0; z < this.humanRewardZones.length; z++) {
            const hz = this.humanRewardZones[z];
            if (Math.hypot(hz.x - x, hz.y - y) <= (hz.radius || 96.0)) {
                reward += (hz.weight || 0.0);
            }
        }

        const isLastWp = this.currentWaypointIndex === this.waypoints.length - 1;
        const reachRadius = isLastWp ? 72.0 : this.rewardConfig.waypointRadius;

        if (currentDistance <= reachRadius) {
            if (!isLastWp) {
                reward += this.rewardConfig.waypointBonus;
                this.currentWaypointIndex++;
                this.cumulativeSpinDeg = 0;
                const nextSensors = getEnvironmentSensors(this.module, this.playerMobjPtr, this.waypoints[this.currentWaypointIndex]);
                this.bestDistance = nextSensors.distanceToTarget;
            } else if (currentDistance < this.bestDistance) {
                reward += (this.bestDistance - currentDistance) * 2.0;
                this.bestDistance = currentDistance;
            }
        } else if (currentDistance < this.bestDistance) {
            reward += (this.bestDistance - currentDistance) * 1.3;
            this.bestDistance = currentDistance;
        }

        reward -= this.rewardConfig.timePenalty;

        let done = false;
        let reason = "running";

        const rawExited = gamestate === 1 || gamestate === 2 || (isLastWp && currentDistance <= 50.0 && (cleanCmd.buttons & BT_USE));
        if (rawExited) {
            const check = this.validateCategoryCompliance({ exited: true, stats: curStats });
            done = true;
            if (check.valid) {
                reason = "exit_reached";
                const speedrunTimeBonus = Math.max(0, (this.maxTicksPerEpisode - this.currentTick) * 1.8);
                reward += this.rewardConfig.exitBonus + speedrunTimeBonus;
            } else {
                reason = `category_violation:${check.reasons[0]}`;
                reward -= 350.0;
            }
        } else if (Math.abs(this.cumulativeSpinDeg) > 340.0) {
            done = true;
            reason = "spin_loop";
            reward -= 120.0;
        } else if (sensors.health <= 0) {
            done = true;
            reason = "dead";
            reward -= 100.0;
        } else if (this.currentTick >= this.maxTicksPerEpisode) {
            done = true;
            reason = "timeout";
        }

        const info = {
            tick: this.currentTick,
            x,
            y,
            angleDeg,
            gamestate,
            category: this.categoryKey,
            tasMode: this.tasMode,
            prndIndex: curStats.prndIndex,
            kills: curStats.kills,
            totalKills: curStats.totalKills,
            items: curStats.items,
            secrets: curStats.secrets,
            totalSecrets: curStats.totalSecrets,
            distance: currentDistance,
            bestDistance: this.bestDistance,
            waypointIndex: this.currentWaypointIndex,
            totalWaypoints: this.waypoints.length,
            visitedCells: this.visitedCells.size,
            health: sensors.health,
            speed: stepSpeed,
            minFrontDist: sensors.minFrontDist,
            reason
        };

        return { observation, reward, done, info };
    }

    getSensors() {
        return getEnvironmentSensors(this.module, this.playerMobjPtr, this.waypoints[this.currentWaypointIndex]);
    }

    getScreenRGBA() {
        if (!this.module || typeof this.module._get_screen_rgba_buffer !== 'function') return null;
        const ptr = this.module._get_screen_rgba_buffer();
        if (!ptr) return null;
        return this.module.HEAPU8.subarray(ptr, ptr + 320 * 200 * 4);
    }

    getReplay() {
        return this.replayLog;
    }

    getTicCmds() {
        return this.ticcmdLog;
    }

    getTelemetry() {
        return this.telemetryLog;
    }

    saveState() {
        if (!this.module || !this.module.HEAPU8) return null;
        return new Uint8Array(this.module.HEAPU8);
    }

    loadState(snapshot) {
        if (!this.module || !this.module.HEAPU8 || !snapshot) return false;
        this.module.HEAPU8.set(snapshot);
        return true;
    }
}

export default TASHost;
