import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TASHost, sanitizeTasTicCmd, SPEEDRUN_CATEGORIES } from './tas_host.mjs';
import { parseLMP, exportLMP, BT_USE } from './tas_doom2_runner.mjs';
import { extractWaypoints } from './wad_navigator.mjs';
import { resolveWadFile } from './tas_studio_engine.mjs';
import { GeminiDecisionCoach } from './gemini_decision_coach.mjs';
import { runShaverLNS } from './shaver_lns.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function normalizeAngleDeg(deg) {
    let d = ((deg % 360) + 360) % 360;
    if (d > 180) d -= 360;
    return d;
}

/**
 * Lists all ready-to-use .lmp TAS seeds found in `./assets` with header metadata.
 */
export function listAvailableSeeds(assetsDir = path.join(__dirname, 'assets')) {
    if (!fs.existsSync(assetsDir)) return [];
    const files = fs.readdirSync(assetsDir)
        .filter(f => f.toLowerCase().endsWith('.lmp'))
        .sort();

    const seeds = [];
    for (const file of files) {
        const fullPath = path.join(assetsDir, file);
        try {
            const parsed = parseLMP(fullPath);
            const ep = parsed.header.episode || 1;
            const mp = parsed.header.map || 1;
            const mapName = `E${ep}M${mp}`;
            const category = parsed.header.nomonsters ? 'nomo' : (parsed.header.respawnparm ? 'uv_respawn' : 'uv_speed');
            seeds.push({
                file,
                path: fullPath,
                map: mapName,
                skill: (parsed.header.skill ?? 3) + 1,
                category,
                tics: parsed.tics.length,
                seconds: +(parsed.tics.length / 35).toFixed(2),
                bytes: fs.statSync(fullPath).size
            });
        } catch {
            // Skip malformed or non-v1.9 .lmp files
        }
    }
    return seeds;
}

/**
 * Auto-constructs a playable Vanilla v1.9 TAS seed from scratch for any Doom map
 * using WADNavigator portal waypoints, SR50/turn-snap physics in Chocolate Doom WASM,
 * smart rising-edge BT_USE door/exit pulses, and optional GeminiDecisionCoach
 * (`gemini-decision-1`) tactical guidance + post-build LNS shaving.
 */
export async function buildAutoTasSeed(options = {}) {
    const mapName = String(options.mapName || options.map || 'E1M1').toUpperCase();
    const categoryKey = String(options.category || 'nomo').toLowerCase();
    const tasMode = String(options.tasMode || 'vanilla').toLowerCase();
    const coachMode = String(options.coachMode || 'decision').toLowerCase();
    const wadPath = resolveWadFile(options.wad || (mapName.startsWith('MAP') ? 'doom2' : 'doom1'), mapName);
    const maxTics = Number(options.maxTics || 2100);
    const doShave = options.shave !== false;

    const waypoints = extractWaypoints(wadPath, mapName);
    if (!waypoints || waypoints.length === 0) {
        throw new Error(`No waypoints extracted for ${mapName} in ${wadPath}`);
    }

    const host = new TASHost({
        iwadPath: wadPath,
        mapName,
        category: SPEEDRUN_CATEGORIES[categoryKey] ? categoryKey : 'nomo',
        tasMode,
        maxTicksPerEpisode: maxTics + 70
    });
    host.setWaypoints(waypoints);
    await host.boot();
    host.reset(true, {
        nomonsters: categoryKey === 'nomo',
        preserveSpawnedMonsters: categoryKey !== 'nomo'
    });

    const coach = coachMode === 'decision' ? new GeminiDecisionCoach() : null;
    const dv = host.dataView;

    let wpIdx = host.currentWaypointIndex || 0;
    if (wpIdx >= waypoints.length) wpIdx = waypoints.length - 1;

    const tics = [];
    let prevX = dv.getInt32(host.playerMobjPtr + 12, true) / 65536.0;
    let prevY = dv.getInt32(host.playerMobjPtr + 16, true) / 65536.0;
    let prevButtons = 0;
    let stuckTics = 0;
    let wallBonks = 0;
    let prevSpeed = 0;
    let lastStrategy = 'sr50_rush';
    let coachCalls = 0;
    let coachLiveCalls = 0;
    let exitTic = null;
    let useCooldown = 0;

    for (let tic = 0; tic < maxTics; tic++) {
        const x = dv.getInt32(host.playerMobjPtr + 12, true) / 65536.0;
        const y = dv.getInt32(host.playerMobjPtr + 16, true) / 65536.0;
        const speed = tic === 0 ? 0 : Math.hypot(x - prevX, y - prevY);
        prevX = x;
        prevY = y;
        const angleBam = dv.getUint32(host.playerMobjPtr + 32, true);
        const curAngleDeg = (angleBam / 4294967296.0) * 360.0;

        if (prevSpeed >= 12.0 && (prevSpeed - speed) >= 4.5) wallBonks++;
        if (tic > 4 && speed < 3.2) stuckTics++;
        else stuckTics = 0;
        prevSpeed = speed;

        // Advance waypoint when reached (tighter radius for useAction/exit anchors)
        let wp = waypoints[wpIdx];
        while (wpIdx < waypoints.length - 1) {
            const d = Math.hypot(wp.x - x, wp.y - y);
            const reachR = wp.useAction ? 52 : 78;
            if (d <= reachR) {
                wpIdx++;
                wp = waypoints[wpIdx];
                stuckTics = 0;
            } else {
                break;
            }
        }

        const dx = wp.x - x;
        const dy = wp.y - y;
        const dist = Math.hypot(dx, dy);
        const targetDeg = (Math.atan2(dy, dx) * 180.0) / Math.PI;
        // In Doom SR50 with sidemove=+50 (strafe right = -45 deg relative), looking +45 deg left
        // makes the resulting SR50 velocity vector point straight at targetDeg!
        const sr50HeadingDeg = normalizeAngleDeg(targetDeg + 45.0);
        const errDegStraight = normalizeAngleDeg(targetDeg - curAngleDeg);
        const errDegSr50 = normalizeAngleDeg(sr50HeadingDeg - curAngleDeg);
        const errDeg = Math.abs(errDegSr50) <= 22 ? errDegSr50 : errDegStraight;
        const isFinalWp = wpIdx === waypoints.length - 1;
        const nearUse = Boolean(wp.useAction) && dist <= 96;

        // Consult GeminiDecisionCoach every 30 tics or when stuck/approaching door
        if (coach && (tic % 30 === 0 || stuckTics === 6 || (nearUse && useCooldown === 0))) {
            coachCalls++;
            const bucketState = {
                map: mapName,
                category: categoryKey,
                speed_bucket: speed < 2 ? 'stopped' : speed < 14.5 ? 'sub_sr40' : speed < 19.5 ? 'sr40' : speed < 22.4 ? 'near_sr50' : 'sr50_max',
                wall_alignment: 'open_space',
                door_or_gap_bucket: nearUse ? 'door_approach' : (stuckTics >= 6 ? 'glide_32u_gap' : 'open'),
                prng_combat_state: 'static',
                turn_efficiency: Math.abs(errDeg) > 18 ? 'overturn_waste' : (wallBonks > 0 ? 'wall_bonk' : 'clean'),
                sr50_opportunity: Math.abs(errDegSr50) <= 12 ? 'optimal_sr50' : 'sub_sr50_straight',
                tic_waste_profile: stuckTics >= 6 ? 'wall_bonk' : (nearUse ? 'door_wait' : 'clean')
            };
            try {
                const verdict = await coach.evaluateWindow(bucketState, { category: categoryKey });
                if (verdict.source === 'gemini-decision-1') coachLiveCalls++;
                const op = verdict.recommendedOperator;
                if (stuckTics >= 6) lastStrategy = 'wall_hug_recover';
                else if (nearUse || op === 'early_use') lastStrategy = 'door_early_use';
                else if (Math.abs(errDeg) > 18 || op === 'turn_compress') lastStrategy = 'turn_snap';
                else lastStrategy = 'sr50_rush';
            } catch {
                lastStrategy = Math.abs(errDeg) > 18 ? 'turn_snap' : 'sr50_rush';
            }
        } else {
            if (stuckTics >= 6) lastStrategy = 'wall_hug_recover';
            else if (nearUse) lastStrategy = 'door_early_use';
            else if (Math.abs(errDeg) > 18) lastStrategy = 'turn_snap';
            else lastStrategy = 'sr50_rush';
        }

        // Compute low-level Vanilla ticcmd (1 angleturn byte unit = 360/256 = 1.40625 deg)
        let forwardmove = 50;
        let sidemove = 0;
        let angleturn = 0;
        let buttons = 0;

        if (nearUse || (isFinalWp && dist <= 112)) {
            // Doom P_UseLines fires along player facing angle (`curAngleDeg`), NOT SR50 velocity vector!
            forwardmove = 50;
            sidemove = 0;
            angleturn = Math.abs(errDegStraight) > 4 ? Math.round(Math.max(-45, Math.min(45, errDegStraight / 1.40625))) : 0;
        } else if (stuckTics >= 8) {
            const phase = Math.floor(stuckTics / 8) % 2 === 0 ? 1 : -1;
            forwardmove = stuckTics > 18 ? -40 : 50;
            sidemove = phase * 40;
            angleturn = Math.round(Math.max(-32, Math.min(32, (errDegStraight * 0.5 + phase * 18) / 1.40625)));
        } else if (dist > 180 && Math.abs(errDegSr50) <= 6) {
            // Pure SR50 Rush on long open straightaways
            forwardmove = 50;
            sidemove = 50;
            angleturn = 0;
        } else {
            // Straight precision run through tight corridors/doorways
            forwardmove = 50;
            sidemove = 0;
            angleturn = Math.abs(errDegStraight) > 2 ? Math.round(Math.max(-64, Math.min(64, errDegStraight / 1.40625))) : 0;
        }

        // Clean rising-edge BT_USE pulse on doors/switches/exit
        if (useCooldown > 0) useCooldown--;
        if ((nearUse || (isFinalWp && dist <= 112)) && (prevButtons & BT_USE) === 0 && useCooldown === 0) {
            buttons |= BT_USE;
            useCooldown = 4;
        }

        const cmd = sanitizeTasTicCmd({ forwardmove, sidemove, angleturn, buttons }, tasMode);
        tics.push(cmd);
        prevButtons = cmd.buttons;

        host.injectTicCmd(cmd);
        host.runSingleTic();

        const gs = typeof host.module._get_gamestate === 'function' ? host.module._get_gamestate() : 0;
        const curMap = typeof host.module._get_gamemap === 'function' ? host.module._get_gamemap() : host.mapNum;
        if (gs !== 0 || curMap !== host.mapNum) {
            exitTic = tic + 1;
            break;
        }
    }

    let finalTics = tics;
    let shaveResult = null;
    if (exitTic && doShave) {
        shaveResult = runShaverLNS(host, finalTics, {
            tasMode,
            iterations: Number(options.shaveIters || 25),
            headerOverrides: {
                episode: host.episodeNum,
                map: host.mapNum,
                skill: 3,
                nomonsters: categoryKey === 'nomo',
                respawnparm: categoryKey === 'uv_respawn',
                preserveSpawnedMonsters: categoryKey !== 'nomo'
            }
        });
        if (shaveResult.bestTics && shaveResult.bestTics.length > 0) {
            finalTics = shaveResult.bestTics;
        }
    }

    // Double deterministic replay verification
    const headerOpts = {
        version: 109,
        skill: 3,
        episode: host.episodeNum,
        map: host.mapNum,
        nomonsters: categoryKey === 'nomo' ? 1 : 0,
        respawnparm: categoryKey === 'uv_respawn' ? 1 : 0,
        fastparm: 0,
        consoleplayer: 0
    };
    const r1 = host.replayTicSequence(finalTics, { headerOverrides: { ...headerOpts, preserveSpawnedMonsters: categoryKey !== 'nomo' } });
    const r2 = host.replayTicSequence(finalTics, { headerOverrides: { ...headerOpts, preserveSpawnedMonsters: categoryKey !== 'nomo' } });
    const parityOk = Boolean(r1.exitTic && r2.exitTic && r1.exitTic === r2.exitTic && r1.finalFixedX === r2.finalFixedX && r1.finalFixedY === r2.finalFixedY);

    let outPath = options.outPath || null;
    if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        exportLMP(finalTics, outPath, headerOpts);
    }

    return {
        ok: Boolean(exitTic),
        map: mapName,
        category: categoryKey,
        tasMode,
        waypointsCount: waypoints.length,
        waypointsReached: wpIdx + (exitTic ? 1 : 0),
        rawExitTic: exitTic,
        finalTics: finalTics.length,
        seconds: +(finalTics.length / 35).toFixed(2),
        shavedSavedTics: shaveResult ? Math.max(0, (exitTic || finalTics.length) - finalTics.length) : 0,
        parityOk,
        coachMode,
        coachCalls,
        coachLiveCalls,
        outPath
    };
}
