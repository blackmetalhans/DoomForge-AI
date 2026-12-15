import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { TASHost, SPEEDRUN_CATEGORIES, sanitizeTasTicCmd, TAS_MACROS } from './tas_host.mjs';
import { Population, NeuralNetwork } from './neat_engine.mjs';
import { exportLMP, BT_USE, BT_ATTACK } from './tas_doom2_runner.mjs';
import { GeminiDecisionCoach } from './gemini_decision_coach.mjs';

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Neuro-Evolution + RLfD + PRNG-Aware Human-Seed TAS Shaver
 * ==============================================================================
 * Root cause fixed (why naive shaver returned `-0 tics` on combat demos like MAP02 UV-Max):
 * - In Vanilla Doom v1.9, mutating an early tic shifts `prndindex` (256-byte `rndtable` LUT)
 *   and monster line-of-sight timings, desynchronizing downstream combat & doors.
 * - `evolveDemoTrajectory` v4.0 implements a 3-Stage PRNG-Aware Human-Seed Shaver:
 *   1) Stage 1 — Tail-First / Exit Switch Shaver: checkpoints WASM heap ~55..15 tics before
 *      exit (zero downstream combat left to desync!), testing SR50/SR40 sprint, micro-angles
 *      (`±256..±768` shorttics) and rising-edge `BT_USE` (`0 -> 2`) to trigger exit earlier.
 *   2) Stage 2 — Backward Windowed Momentum & Door-Wait Splice: scans backward from exit to
 *      spawn for momentum drops (door waits, hesitation tics, sub-SR50 straightaways, wide turns),
 *      rewinding WASM state in <1ms via static 64MB buffer (0 GC) and accepting any splice
 *      that reaches exit faster while passing strict `validateCategoryCompliance()`.
 *   3) Stage 3 — Fine-Grained Backward Micro-Angle & Glide/Wallrun Polish: tests localized
 *      Vanilla/Unrestricted TAS physics (`--tas-mode=vanilla` vs `unrestricted`) from tail to head.
 */

function getArg(args, names, fallback) {
    const list = Array.isArray(names) ? names : [names];
    for (const name of list) {
        if (args.includes(`--no-${name}`)) return 'false';
        const found = args.find(a => a.startsWith(`--${name}=`));
        if (found) return found.split('=').slice(1).join('=');
    }
    return fallback;
}

export function resolveDefaultIwad(mapHint) {
    const wantDoom2 = mapHint && mapHint.toUpperCase().startsWith('MAP');
    const file = wantDoom2 ? 'doom2.wad' : 'doom1.wad';
    const candidates = [
        process.env.DOOMWADDIR ? path.join(process.env.DOOMWADDIR, file) : null,
        path.resolve('./assets', file),
        path.resolve('./assets', file.toUpperCase()),
        path.join(os.homedir(), 'Desktop', 'Juegos', 'doom', file),
        path.join(os.homedir(), 'Desktop', 'doom', file)
    ].filter(Boolean);

    for (const c of candidates) {
        if (fs.existsSync(c)) return c;
    }
    return path.resolve('./assets', file);
}

export function fetchWebDemoViaHarvester(mapName, categoryKey, preferHuman = true) {
    try {
        const pyArgs = ['dsda_harvester.py', `--map=${mapName}`, `--category=${categoryKey}`];
        if (preferHuman) pyArgs.push('--human');
        const out = execFileSync('python', pyArgs, { encoding: 'utf8', timeout: 25000 });
        return JSON.parse(out);
    } catch (e) {
        console.warn(`[DOOMFORGE-HARVESTER] Offline fallback to local WADNavigator (${e.message})`);
        return null;
    }
}

export function applyDecisionToHost(decision, host, population, stuckPoint) {
    if (!decision) return 'no-op';
    const notes = [];

    if (decision.regime === 'fine_sr50_exploit') {
        population.mutationBoost = 0.78;
        host.rewardConfig.speedBonus = host.category.speedWeight * 1.25;
        notes.push('exploit-SR50');
    } else if (decision.regime === 'high_novelty_escape') {
        population.mutationBoost = 1.40;
        host.rewardConfig.noveltyBonus = 22.0;
        notes.push('escape-novelty');
    } else {
        population.mutationBoost = 1.0;
        notes.push('balanced');
    }

    if (decision.interveneProb > 0.65 && stuckPoint && decision.tactic !== 'keep_current_route') {
        const wpIdx = Math.min(host.waypoints.length - 1, Math.max(1, stuckPoint.wp || 1));
        const target = host.waypoints[wpIdx];
        if (target && !target.agentRescue && host.waypoints.length < 28) {
            const dx = target.x - stuckPoint.x;
            const dy = target.y - stuckPoint.y;
            const norm = Math.hypot(dx, dy) || 1.0;
            const nx = -dy / norm;
            const ny = dx / norm;

            let rescue = null;
            if (decision.tactic === 'flank_left_96u') {
                rescue = { x: Math.round(stuckPoint.x + nx * 76), y: Math.round(stuckPoint.y + ny * 76), desc: 'AI Rescue Left', useAction: false, agentRescue: true };
            } else if (decision.tactic === 'flank_right_96u') {
                rescue = { x: Math.round(stuckPoint.x - nx * 76), y: Math.round(stuckPoint.y - ny * 76), desc: 'AI Rescue Right', useAction: false, agentRescue: true };
            } else if (decision.tactic === 'widen_corner_arc') {
                rescue = { x: Math.round((stuckPoint.x + target.x) * 0.5 + nx * 48), y: Math.round((stuckPoint.y + target.y) * 0.5 + ny * 48), desc: 'AI Clean Arc', useAction: false, agentRescue: true };
            }
            if (rescue) {
                const updated = [...host.waypoints];
                updated.splice(wpIdx, 0, rescue);
                host.setWaypoints(updated);
                notes.push(`WP(${rescue.x},${rescue.y})`);
            }
        }
    }
    return notes.join(' | ');
}

/**
 * Multi-Stage PRNG-Aware Human-Seed TAS Shaver (Vanilla & Unrestricted Doom v1.9)
 */
export function evolveDemoTrajectory(host, baseTics, options = {}) {
    const tasMode = options.tasMode || host.tasMode || 'vanilla';
    host.setTasMode(tasMode);
    const maxBudgetIters = options.iterations || 60;
    const headerOverrides = options.headerOverrides || (host.demoHeader ? {
        skill: host.demoHeader.skill,
        episode: host.episode,
        map: host.mapNum,
        respawn: host.demoHeader.respawn,
        nomonsters: host.demoHeader.nomonsters,
        preserveSpawnedMonsters: !host.demoHeader.nomonsters
    } : null);

    let bestTics = baseTics.map(t => ({
        forwardmove: t.forwardmove || 0,
        sidemove: t.sidemove || 0,
        angleturn: t.angleturn || 0,
        buttons: t.buttons || 0
    }));

    // Reuse a single pre-allocated 64MB snapshot buffer (0 GC pressure on 8GB RAM hardware)
    const heapByteLength = host.module.HEAPU8.length;
    const checkpointBuf = new Uint8Array(heapByteLength);

    // Baseline replay with full trace (gives exact prndIndex, speed, kills, secrets at every tic)
    const baseRun = host.replayTicSequence(bestTics, {
        recordTrace: true,
        headerOverrides,
        enforceTasMode: 'unrestricted'
    });

    const baselineKills = baseRun.stats.kills;
    const baselineSecrets = baseRun.stats.secrets;
    const startExit = baseRun.exitTic;

    if (baseRun.exited && baseRun.exitTic < bestTics.length) {
        bestTics = bestTics.slice(0, baseRun.exitTic);
    }
    let currentTrace = baseRun.trace ? baseRun.trace.slice(0, bestTics.length) : [];
    const stageLog = { tailSaved: 0, spliceSaved: 0, polishSaved: 0 };

    /**
     * Fast prefix checkpointing: advances WASM to `prefixLen` tics and snapshots 64MB heap once.
     */
    function prepareCheckpointAt(tics, prefixLen) {
        host.reset(true, headerOverrides);
        for (let i = 0; i < prefixLen; i++) {
            if ((tics[i].buttons & BT_ATTACK) !== 0) host.episodeViolations.firedAttack = true;
            host.injectTicCmd(tics[i]);
            host.runSingleTic();
        }
        checkpointBuf.set(host.module.HEAPU8);
        return {
            firedAttackBefore: host.episodeViolations.firedAttack,
            illegalWeaponBefore: host.episodeViolations.illegalTysonWeapon,
            prevButtons: prefixLen > 0 ? tics[prefixLen - 1].buttons : 0
        };
    }

    /**
     * Evaluates a suffix `suffixTics` starting from `checkpointBuf` in microseconds!
     * Immediately aborts if total tics >= current `bestLen` (strictly seeks `< bestLen` tics!).
     */
    function evaluateSuffixFromCheckpoint(prefixTics, suffixTics, cpMeta, maxAllowedTotalTics) {
        host.module.HEAPU8.set(checkpointBuf);
        host.episodeViolations.firedAttack = cpMeta.firedAttackBefore;
        host.episodeViolations.illegalTysonWeapon = cpMeta.illegalWeaponBefore;
        const dv = host.dataView;
        const prefixLen = prefixTics.length;
        const limit = Math.min(suffixTics.length, maxAllowedTotalTics - prefixLen);

        for (let j = 0; j < limit; j++) {
            const cmd = suffixTics[j];
            if ((cmd.buttons & BT_ATTACK) !== 0) host.episodeViolations.firedAttack = true;
            host.injectTicCmd(cmd);
            host.runSingleTic();

            const hp = dv.getInt32(host.playerMobjPtr + 108, true);
            if (hp <= 0) return null;

            const gs = host.module._get_gamestate();
            const curMap = host.module._get_gamemap();
            if (gs === 1 || gs === 2 || curMap !== host.mapNum) {
                const totalTics = prefixLen + j + 1;
                const finalStats = host.getPlayerStats();
                // Strict category compliance + preserve UV-Max/NM100S/Pacifist integrity
                const fullCandidate = prefixTics.concat(suffixTics.slice(0, j + 1));
                const check = host.validateCategoryCompliance({
                    exited: true,
                    stats: finalStats,
                    tics: fullCandidate,
                    tasMode: 'unrestricted', // Only mutated tics are sanitized to `tasMode`; original human prefix untouched
                    baselineKills
                });
                if (!check.valid) return null;
                // Extra guard for UV-Max / NM100S / Tyson: never lose kills or secrets achieved by baseline demo!
                if (host.category.requireAllKills && finalStats.kills < Math.min(finalStats.totalKills, baselineKills)) {
                    return null;
                }
                if (host.category.requireAllSecrets && finalStats.secrets < Math.min(finalStats.totalSecrets, baselineSecrets)) {
                    return null;
                }
                return {
                    exitTic: totalTics,
                    tics: fullCandidate,
                    stats: finalStats
                };
            }
        }
        return null;
    }

    // =========================================================================
    // STAGE 1: TAIL-FIRST / EXIT SWITCH SHAVER (PRNG-SAFE: NO FUTURE COMBAT)
    // =========================================================================
    if (bestTics.length >= 12 && startExit !== null) {
        const tailWindows = [18, 28, 42, 58, 76].filter(w => w < bestTics.length - 2);
        for (const win of tailWindows) {
            const prefixLen = Math.max(1, bestTics.length - win);
            const prefix = bestTics.slice(0, prefixLen);
            const origSuffix = bestTics.slice(prefixLen);
            const cpMeta = prepareCheckpointAt(bestTics, prefixLen);

            // Build deterministic TAS tail candidates (clean rising-edge BT_USE + SR50/SR40 sprint + angle offsets + cut frames)
            const tailCandidates = [];

            // Variant A: Cut 1..5 hesitation/braking frames inside the tail while keeping clean rising-edge BT_USE near exit
            for (let cutPos = 0; cutPos < Math.min(origSuffix.length - 3, 24); cutPos += 2) {
                for (const cutLen of [1, 2, 3, 4]) {
                    if (cutPos + cutLen >= origSuffix.length - 1) continue;
                    const s = origSuffix.map(t => ({ ...t }));
                    s.splice(cutPos, cutLen);
                    let prevBtn = cpMeta.prevButtons;
                    for (let k = Math.max(0, cutPos - 1); k < s.length; k++) {
                        const nearEnd = k >= s.length - 12;
                        let side = s[k].sidemove;
                        let fwd = s[k].forwardmove >= 15 ? 50 : s[k].forwardmove;
                        if (Math.abs(side) >= 24) side = side > 0 ? 50 : -50;
                        let btn = s[k].buttons;
                        if (nearEnd && (host.category.allowAttack || (btn & BT_ATTACK) === 0)) {
                            btn = ((prevBtn & BT_USE) === 0) ? (btn | BT_USE) : (btn & ~BT_USE);
                        }
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: s[k].angleturn, buttons: btn }, tasMode, prevBtn);
                        prevBtn = s[k].buttons;
                    }
                    tailCandidates.push(s);
                }
            }

            // Variant B: Full-throttle SR50 / SR40 sprint + micro-angle corrections (-3..+3 shorttic steps) + rising-edge USE
            for (const angleStep of [0, -1, 1, -2, 2, -3, 3, -5, 5]) {
                for (const strafeSide of [0, 50, -50]) {
                    const s = origSuffix.map(t => ({ ...t }));
                    let prevBtn = cpMeta.prevButtons;
                    for (let k = 0; k < s.length; k++) {
                        let fwd = s[k].forwardmove >= 0 ? 50 : s[k].forwardmove;
                        let turn = s[k].angleturn + (k < 4 ? angleStep * 256 : 0);
                        let side = strafeSide !== 0 && k >= 2 ? strafeSide : (Math.abs(s[k].sidemove) >= 24 ? (s[k].sidemove > 0 ? 50 : -50) : s[k].sidemove);
                        let btn = s[k].buttons;
                        if (k >= Math.max(0, s.length - 16)) {
                            btn = ((prevBtn & BT_USE) === 0) ? (btn | BT_USE) : (btn & ~BT_USE);
                        }
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                        prevBtn = s[k].buttons;
                    }
                    tailCandidates.push(s);
                }
            }

            let improvedInWindow = false;
            for (const candSuffix of tailCandidates) {
                const res = evaluateSuffixFromCheckpoint(prefix, candSuffix, cpMeta, bestTics.length - 1);
                if (res && res.exitTic < bestTics.length) {
                    const delta = bestTics.length - res.exitTic;
                    stageLog.tailSaved += delta;
                    bestTics = res.tics;
                    improvedInWindow = true;
                }
            }
            if (improvedInWindow) {
                const refreshed = host.replayTicSequence(bestTics, { recordTrace: true, headerOverrides });
                if (refreshed.exited) currentTrace = refreshed.trace;
            }
        }
    }

    // =========================================================================
    // STAGE 2: BACKWARD WINDOWED SPLICE + STATE RE-SYNC (MOMENTUM & DOOR DROPS)
    // =========================================================================
    if (bestTics.length >= 20 && startExit !== null) {
        // Detect candidate anchor tics from tail to head where momentum drops, player waits at door,
        // or player runs straight/diagonally without full SR50 while no PRNG combat fire occurs in window.
        const candidateAnchors = [];
        for (let idx = bestTics.length - 16; idx >= 2; idx -= 4) {
            const tr = currentTrace[idx];
            const cmd = bestTics[idx];
            if (!tr || !cmd) continue;
            const prevPrnd = idx > 0 && currentTrace[idx - 1] ? currentTrace[idx - 1].prndIndex : tr.prndIndex;
            const prndQuiet = tr.prndIndex === prevPrnd;
            const subOptimalMove = (tr.speed < 14.5) || (Math.abs(cmd.sidemove) < 50 && cmd.forwardmove >= 25) || ((cmd.buttons & BT_USE) !== 0);
            if (subOptimalMove) {
                candidateAnchors.push({
                    idx,
                    priority: (prndQuiet ? 100 : 30) + (20 - Math.min(20, tr.speed))
                });
            }
        }

        // Sort anchors favoring PRNG-quiet / low-momentum windows from tail toward head
        candidateAnchors.sort((a, b) => (b.priority - a.priority) || (b.idx - a.idx));
        const maxWindowsToProbe = Math.min(candidateAnchors.length, Math.max(12, Math.floor(maxBudgetIters * 0.45)));

        for (let w = 0; w < maxWindowsToProbe; w++) {
            const anchor = candidateAnchors[w].idx;
            if (anchor >= bestTics.length - 8) continue;

            const prefix = bestTics.slice(0, anchor);
            const origSuffix = bestTics.slice(anchor);
            const cpMeta = prepareCheckpointAt(bestTics, anchor);
            const windowMutations = [];

            // 2A. Localized Cut-Splice (1..3 frames removed) + immediate angle compensation so downstream trajectory re-converges!
            for (const cutCount of [1, 2, 3]) {
                if (origSuffix.length <= cutCount + 6) continue;
                let removedTurnSum = 0;
                let removedUseBits = 0;
                for (let c = 0; c < cutCount; c++) {
                    removedTurnSum += (origSuffix[c].angleturn || 0);
                    removedUseBits |= ((origSuffix[c].buttons || 0) & BT_USE);
                }

                // Compensate lost rotation across the next 1..2 frames so the marine faces the exact downstream corridor!
                for (const boostMode of ['preserve_turn', 'sr50_burst', 'use_edge']) {
                    const s = origSuffix.slice(cutCount).map(t => ({ ...t }));
                    s[0].angleturn = Math.max(-32768, Math.min(32767, (s[0].angleturn || 0) + removedTurnSum));
                    if (removedUseBits) {
                        s[0].buttons = ((cpMeta.prevButtons & BT_USE) === 0) ? (s[0].buttons | BT_USE) : (s[0].buttons & ~BT_USE);
                        if (s.length > 1 && (s[0].buttons & BT_USE) === 0) s[1].buttons |= BT_USE;
                    }

                    let prevBtn = cpMeta.prevButtons;
                    const patchSpan = Math.min(s.length, 10);
                    for (let k = 0; k < patchSpan; k++) {
                        let fwd = s[k].forwardmove;
                        let side = s[k].sidemove;
                        let turn = s[k].angleturn;
                        let btn = s[k].buttons;

                        if (boostMode === 'sr50_burst' && k >= 1) {
                            if (fwd >= 20) fwd = 50;
                            if (Math.abs(side) >= 18) side = side > 0 ? 50 : -50;
                        } else if (boostMode === 'use_edge' && k < 4) {
                            if (fwd >= 15) fwd = 50;
                            btn = ((prevBtn & BT_USE) === 0) ? (btn | BT_USE) : (btn & ~BT_USE);
                        }
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                        prevBtn = s[k].buttons;
                    }
                    windowMutations.push(s);
                }
            }

            // 2B. Localized SR50 Straightaway / Wallrun N-E / Glide32 Injection without shifting frame indices
            //     (arrives at final switch earlier so exit triggers before the original end!)
            for (const tactic of ['sr50_clean', 'wallrun_left', 'wallrun_right']) {
                const s = origSuffix.map(t => ({ ...t }));
                let prevBtn = cpMeta.prevButtons;
                const span = Math.min(s.length, 14);
                for (let k = 0; k < span; k++) {
                    let fwd = s[k].forwardmove >= 20 ? 50 : s[k].forwardmove;
                    let turn = s[k].angleturn;
                    let side = s[k].sidemove;
                    if (tactic === 'sr50_clean') {
                        if (turn === 0 && Math.abs(side) >= 15) side = side > 0 ? 50 : -50;
                        else if (Math.abs(side) >= 20) side = side > 0 ? 50 : -50;
                    } else if (tactic === 'wallrun_left' && turn === 0 && fwd === 50) {
                        side = -50;
                    } else if (tactic === 'wallrun_right' && turn === 0 && fwd === 50) {
                        side = 50;
                    }
                    let btn = s[k].buttons;
                    if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                    s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                    prevBtn = s[k].buttons;
                }
                // Ensure rising-edge BT_USE pulses in the last 14 tics so early arrival hits the exit switch immediately!
                let tailPrev = s.length > 15 ? s[s.length - 16].buttons : prevBtn;
                for (let k = Math.max(span, s.length - 15); k < s.length; k++) {
                    let btn = ((tailPrev & BT_USE) === 0) ? (s[k].buttons | BT_USE) : (s[k].buttons & ~BT_USE);
                    if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                    s[k] = sanitizeTasTicCmd({ ...s[k], buttons: btn }, tasMode, tailPrev);
                    tailPrev = s[k].buttons;
                }
                windowMutations.push(s);
            }

            let improvedHere = false;
            for (const mutSuffix of windowMutations) {
                const res = evaluateSuffixFromCheckpoint(prefix, mutSuffix, cpMeta, bestTics.length - 1);
                if (res && res.exitTic < bestTics.length) {
                    stageLog.spliceSaved += (bestTics.length - res.exitTic);
                    bestTics = res.tics;
                    improvedHere = true;
                }
            }

            if (improvedHere) {
                const refreshed = host.replayTicSequence(bestTics, { recordTrace: true, headerOverrides });
                if (refreshed.exited) currentTrace = refreshed.trace;
            }
        }
    }

    // =========================================================================
    // STAGE 3: FINE BACKWARD POLISH (1-TIC GREEDY PRUNING NEAR DOORS & EXIT)
    // =========================================================================
    if (bestTics.length >= 16 && startExit !== null) {
        const scanFloor = Math.max(2, bestTics.length - Math.min(bestTics.length - 2, 110));
        for (let pos = bestTics.length - 3; pos >= scanFloor; pos -= 3) {
            if (pos >= bestTics.length - 1) continue;
            const prefix = bestTics.slice(0, pos);
            const origSuffix = bestTics.slice(pos);
            if (origSuffix.length < 3) continue;

            const cpMeta = prepareCheckpointAt(bestTics, pos);
            const dropped = origSuffix[0];
            const s = origSuffix.slice(1).map(t => ({ ...t }));
            s[0] = sanitizeTasTicCmd({
                forwardmove: Math.max(s[0].forwardmove, dropped.forwardmove),
                sidemove: Math.abs(s[0].sidemove) >= Math.abs(dropped.sidemove) ? s[0].sidemove : dropped.sidemove,
                angleturn: Math.max(-32768, Math.min(32767, (s[0].angleturn || 0) + (dropped.angleturn || 0))),
                buttons: s[0].buttons | (dropped.buttons & BT_USE)
            }, tasMode, cpMeta.prevButtons);

            if ((cpMeta.prevButtons & BT_USE) !== 0 && (s[0].buttons & BT_USE) !== 0 && s.length > 1) {
                s[0].buttons &= ~BT_USE;
                s[1].buttons |= BT_USE;
            }

            const res = evaluateSuffixFromCheckpoint(prefix, s, cpMeta, bestTics.length - 1);
            if (res && res.exitTic < bestTics.length) {
                stageLog.polishSaved += (bestTics.length - res.exitTic);
                bestTics = res.tics;
            }
        }
    }

    // Final deterministic verification pass + rich telemetry extraction
    const finalReplay = host.replayTicSequence(bestTics, {
        recordTrace: true,
        headerOverrides
    });

    const finalExitTics = finalReplay.exited ? finalReplay.exitTic : startExit;
    if (!finalReplay.exited && startExit !== null) {
        // Safety net: never regress below valid baseline
        bestTics = baseTics.slice(0, startExit);
    }

    const telemetry = (finalReplay.trace || []).map(tr => ({
        tic: tr.tic,
        x: +tr.x.toFixed(2),
        y: +tr.y.toFixed(2),
        angleDeg: tr.angleDeg,
        speed: tr.speed,
        prndIndex: tr.prndIndex,
        forwardmove: tr.forwardmove,
        sidemove: tr.sidemove,
        angleturn: tr.angleturn,
        buttons: tr.buttons,
        wp: host.waypoints.length - 1,
        kills: tr.kills,
        secrets: tr.secrets
    }));

    return {
        tasMode,
        startExitTics: startExit,
        finalExitTics,
        savedTics: (startExit && finalExitTics) ? (startExit - finalExitTics) : 0,
        stageBreakdown: stageLog,
        compliance: finalReplay.compliance,
        stats: finalReplay.stats,
        tics: bestTics,
        telemetry
    };
}

export async function runTraining(customOpts = {}) {
    const args = process.argv.slice(2);
    const mapArg = (customOpts.map || getArg(args, 'map', 'MAP01')).toUpperCase();
    const categoryKey = (customOpts.category || getArg(args, 'category', 'uv_speed')).toLowerCase();
    const tasMode = (customOpts.tasMode || getArg(args, 'tas-mode', 'vanilla')).toLowerCase() === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const mode = (customOpts.mode || getArg(args, 'mode', 'hybrid')).toLowerCase();
    const webDemoPref = customOpts.webDemo || getArg(args, 'web-demo', 'auto');
    const demoFileArg = customOpts.demoFile || getArg(args, 'demo-file', '');
    const iwadArg = customOpts.iwad || getArg(args, ['iwad', 'wad'], resolveDefaultIwad(mapArg));
    const POPULATION_SIZE = parseInt(customOpts.population || getArg(args, ['population', 'pop'], '24'), 10);
    const GENERATIONS = parseInt(customOpts.generations || getArg(args, ['generations', 'gens'], '18'), 10);
    const SHAVE_ITERS = parseInt(customOpts.iters || getArg(args, ['iters', 'shave-iters'], '60'), 10);
    const MAX_TICKS = parseInt(customOpts.maxTicks || getArg(args, ['max-ticks', 'tics'], String(35 * 35)), 10);
    const noGeminiFlag = args.includes('--no-gemini') || args.includes('--no-decision-api');
    const useDecisionApi = (customOpts.useDecisionApi ?? (!noGeminiFlag && getArg(args, ['decision-api', 'gemini'], 'true') !== 'false'));
    const outDir = customOpts.outDir || getArg(args, 'out-dir', './colab_out');
    const feedbackFile = path.resolve(outDir, 'human_feedback.json');

    const INPUT_COUNT = 15;
    const OUTPUT_COUNT = 5;

    fs.mkdirSync(outDir, { recursive: true });

    console.log("========================================================================");
    console.log(` 🔥 DoomForge AI v4.0 :: Neuro-Evolution + PRNG-Aware TAS Shaver`);
    console.log(` 🎯 Map: ${mapArg} | Category: ${SPEEDRUN_CATEGORIES[categoryKey]?.label || categoryKey}`);
    console.log(` ⚙️ Mode: ${mode.toUpperCase()} | TAS Physics: ${tasMode.toUpperCase()} | Pop: ${POPULATION_SIZE} | Gens: ${GENERATIONS}`);
    console.log("========================================================================\n");

    const host = new TASHost({
        iwadPath: path.resolve(iwadArg),
        mapName: mapArg,
        category: categoryKey,
        tasMode,
        maxTicksPerEpisode: MAX_TICKS
    });
    await host.boot();

    let demoBaseline = null;
    let demoMeta = null;
    let loadedDemoPath = demoFileArg && fs.existsSync(demoFileArg) ? demoFileArg : null;

    if (!loadedDemoPath && webDemoPref !== 'none') {
        const preferHuman = webDemoPref !== 'best';
        demoMeta = fetchWebDemoViaHarvester(mapArg, categoryKey, preferHuman);
        if (demoMeta && demoMeta.lmpPath && fs.existsSync(demoMeta.lmpPath)) {
            loadedDemoPath = demoMeta.lmpPath;
        }
    }

    if (loadedDemoPath) {
        try {
            demoBaseline = host.learnFromDemo(loadedDemoPath);
            console.log(`[+] RLfD Seed Demo Loaded: ${path.basename(loadedDemoPath)} ${demoMeta ? `(${demoMeta.players?.join(',')} - ${demoMeta.time}, TAS=${demoMeta.tas})` : ''}`);
            console.log(`    -> Auto-distilled waypoints: ${host.waypoints.length} | Base Exit: ${demoBaseline.exitTic || demoBaseline.totalDemoTics} tics | Kills: ${demoBaseline.finalStats.kills}/${demoBaseline.finalStats.totalKills} | Secrets: ${demoBaseline.finalStats.secrets}/${demoBaseline.finalStats.totalSecrets}\n`);
        } catch (e) {
            console.warn(`[WARN] Could not distill demo (${e.message}), falling back to WADNavigator.`);
        }
    }

    const coach = new GeminiDecisionCoach({
        enabled: useDecisionApi,
        maxCallsPerSession: 6
    });

    const history = [];
    const coachDecisions = [];
    let globalBestFitness = -Infinity;
    let globalBestTicCmds = null;
    let globalBestTelemetry = [];
    let fastestExitTicks = Infinity;
    let savedTicsFromSeed = 0;
    let bestStats = { kills: 0, items: 0, secrets: 0, totalKills: 0, totalSecrets: 0 };
    let humanNote = customOpts.humanNote || '';

    // Phase A: NEAT Neuroevolution
    if (mode === 'neat' || mode === 'hybrid') {
        const population = new Population(POPULATION_SIZE, INPUT_COUNT, OUTPUT_COUNT, { smartSeed: true });

        for (let gen = 1; gen <= GENERATIONS; gen++) {
            if (fs.existsSync(feedbackFile)) {
                try {
                    const fb = JSON.parse(fs.readFileSync(feedbackFile, 'utf8'));
                    if (fb.note) humanNote = fb.note;
                    host.setHumanFeedback(fb);
                } catch {
                    // ignore partial writes
                }
            }

            const tGenStart = Date.now();
            let genFitnessSum = 0;
            let genBestFitness = -Infinity;
            let genBestInfo = null;
            let genStuckPoint = null;
            let genExitsCount = 0;
            let genSpinsKilled = 0;

            for (let i = 0; i < population.genomes.length; i++) {
                const genome = population.genomes[i];
                const net = new NeuralNetwork(genome);

                let obs = host.reset();
                let totalReward = 0;
                let stuckCounter = 0;
                let anchorX = host.prevPos.x;
                let anchorY = host.prevPos.y;
                let lastInfo = null;
                let speedSum = 0;
                let ticksRun = 0;

                for (let t = 0; t < MAX_TICKS; t++) {
                    const actions = net.activate(obs);
                    const stepResult = host.step(actions, false);
                    obs = stepResult.observation;
                    totalReward += stepResult.reward;
                    lastInfo = stepResult.info;
                    speedSum += lastInfo.speed;
                    ticksRun++;

                    const moved = Math.hypot(lastInfo.x - anchorX, lastInfo.y - anchorY);
                    if (moved < 20.0) {
                        stuckCounter++;
                    } else {
                        stuckCounter = 0;
                        anchorX = lastInfo.x;
                        anchorY = lastInfo.y;
                    }

                    if (stuckCounter > 75) {
                        totalReward -= 40.0;
                        lastInfo.reason = 'stuck_wall';
                        break;
                    }
                    if (stepResult.done) {
                        if (lastInfo.reason === 'spin_loop') genSpinsKilled++;
                        break;
                    }
                }

                if (lastInfo && lastInfo.reason === 'exit_reached') {
                    genExitsCount++;
                    if (lastInfo.tick < fastestExitTicks) fastestExitTicks = lastInfo.tick;
                }

                const finalFitness = Math.max(0.01, totalReward + 400.0);
                genome.fitness = finalFitness;
                genFitnessSum += finalFitness;

                if (finalFitness > genBestFitness) {
                    genBestFitness = finalFitness;
                    genBestInfo = { ...lastInfo, avgSpeed: ticksRun > 0 ? speedSum / ticksRun : 0 };
                    if (lastInfo && (lastInfo.reason === 'stuck_wall' || lastInfo.reason === 'spin_loop')) {
                        genStuckPoint = { x: Math.round(lastInfo.x), y: Math.round(lastInfo.y), wp: lastInfo.waypointIndex };
                    }
                }

                if (finalFitness > globalBestFitness) {
                    globalBestFitness = finalFitness;
                    const savedActions = host.getReplay().slice();
                    globalBestTicCmds = host.getTicCmds().slice();
                    bestStats = {
                        kills: lastInfo.kills,
                        totalKills: lastInfo.totalKills,
                        items: lastInfo.items,
                        secrets: lastInfo.secrets,
                        totalSecrets: lastInfo.totalSecrets
                    };

                    host.reset();
                    for (let k = 0; k < savedActions.length; k++) {
                        const r = host.step(savedActions[k], true);
                        if (r.done) break;
                    }
                    globalBestTelemetry = host.getTelemetry();

                    console.log(`  ⭐ [NEAT G${gen}#${i + 1}] Fit=${finalFitness.toFixed(1)} | ${lastInfo.reason} | WP=${lastInfo.waypointIndex}/${host.waypoints.length} | K=${lastInfo.kills}/${lastInfo.totalKills} S=${lastInfo.secrets}/${lastInfo.totalSecrets} | ${globalBestTicCmds.length}t (${(globalBestTicCmds.length / 35).toFixed(2)}s)`);
                }
            }

            const avgFitness = +(genFitnessSum / population.genomes.length).toFixed(1);
            const elapsedMs = Date.now() - tGenStart;

            const hitWallOrSpin = genBestInfo && (genBestInfo.reason === 'stuck_wall' || genBestInfo.reason === 'spin_loop');
            const shouldAskCoach = coach.enabled && (gen === 1 || (hitWallOrSpin && gen % 2 === 0) || gen % 5 === 0);
            let coachTag = '';
            if (shouldAskCoach && genBestInfo) {
                const decision = await coach.evaluateGenerationState({
                    map: mapArg,
                    gen,
                    reason: genBestInfo.reason,
                    waypointIndex: genBestInfo.waypointIndex,
                    totalWaypoints: genBestInfo.totalWaypoints,
                    bestDistance: genBestInfo.bestDistance,
                    avgSpeed: genBestInfo.avgSpeed,
                    minFrontDist: genBestInfo.minFrontDist,
                    stuckPoint: genStuckPoint,
                    targetWaypoint: host.waypoints[genBestInfo.waypointIndex]
                }, `[Category: ${categoryKey}] ${humanNote}`);

                applyDecisionToHost(decision, host, population, genStuckPoint);
                coachDecisions.push({ gen, ...decision });
                coachTag = ` | 🤖 Decision-1: ${decision.tactic} (Q=${decision.qualityScore.toFixed(2)})`;
            }

            history.push({
                gen,
                avgFitness,
                bestFitness: +genBestFitness.toFixed(1),
                wp: genBestInfo ? `${genBestInfo.waypointIndex}/${host.waypoints.length}` : '0/0',
                exits: genExitsCount,
                spinsBlocked: genSpinsKilled,
                elapsedMs
            });

            console.log(`[Gen ${String(gen).padStart(2, '0')}/${GENERATIONS}] Avg=${avgFitness} | Best=${genBestFitness.toFixed(1)} | WP=${genBestInfo?.waypointIndex}/${host.waypoints.length} | Exits=${genExitsCount} | AntiSpin=${genSpinsKilled} | ${elapsedMs}ms${coachTag}`);

            fs.writeFileSync(path.join(outDir, 'live_state.json'), JSON.stringify({
                trainer: 'DoomForge AI v4.0',
                map: mapArg,
                category: categoryKey,
                tasMode,
                mode,
                iwad: iwadArg,
                generation: gen,
                totalGenerations: GENERATIONS,
                bestFitness: +globalBestFitness.toFixed(2),
                fastestExitTicks: fastestExitTicks < Infinity ? fastestExitTicks : null,
                fastestExitSec: fastestExitTicks < Infinity ? +(fastestExitTicks / 35.0).toFixed(2) : null,
                savedTics: savedTicsFromSeed,
                stats: bestStats,
                demoRef: demoMeta,
                baseTrajectory: demoBaseline?.trajectory || [],
                coachCalls: coach.totalCalls,
                coachInputTokens: coach.totalInputTokens,
                coachOutputTokens: 0,
                waypoints: host.waypoints,
                doors: host.doors,
                linedefs: (host.geometry?.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]),
                history,
                coachDecisions,
                tics: globalBestTelemetry
            }));

            population.epoch();
        }
    }

    // Phase B: Multi-Stage PRNG-Aware Human-Seed Shaver
    const canShaveDemo = (mode === 'evolve_demo' || (mode === 'hybrid' && (!demoBaseline || demoBaseline.exitTic <= fastestExitTicks))) && demoBaseline && demoBaseline.tics.length > 0;
    const canShaveNeat = !canShaveDemo && globalBestTicCmds && fastestExitTicks < Infinity;

    if (canShaveDemo || canShaveNeat) {
        const seedTics = canShaveDemo ? demoBaseline.tics : globalBestTicCmds;
        const seedLabel = canShaveDemo
            ? `Human Demo (${demoMeta?.players?.join(',') || path.basename(loadedDemoPath)})`
            : 'NEAT Champion';
        console.log(`\n⚡ [DOOMFORGE PRNG-SHAVER] Optimizing ${seedLabel} (${seedTics.length} base tics, mode=${tasMode})...`);
        const shaved = evolveDemoTrajectory(host, seedTics, {
            iterations: SHAVE_ITERS,
            tasMode
        });
        if (shaved.finalExitTics && shaved.finalExitTics <= (fastestExitTicks < Infinity ? fastestExitTicks : Infinity)) {
            fastestExitTicks = shaved.finalExitTics;
            savedTicsFromSeed = shaved.savedTics;
            globalBestTicCmds = shaved.tics;
            globalBestTelemetry = shaved.telemetry;
            bestStats = shaved.stats;
            console.log(`🏆 [DOOMFORGE SHAVER] ${shaved.startExitTics} -> ${shaved.finalExitTics} tics (-${shaved.savedTics} tics / -${(shaved.savedTics / 35).toFixed(2)}s) [tail=-${shaved.stageBreakdown.tailSaved}, splice=-${shaved.stageBreakdown.spliceSaved}, polish=-${shaved.stageBreakdown.polishSaved}] | Kills=${bestStats.kills}/${bestStats.totalKills} Secrets=${bestStats.secrets}/${bestStats.totalSecrets}`);
        }
    }

    let exportedLmpPath = null;
    if (globalBestTicCmds && globalBestTicCmds.length > 0) {
        const hdr = demoBaseline?.header || {};
        const lmpBuf = exportLMP(globalBestTicCmds, null, {
            skill: hdr.skill ?? host.skill,
            episode: host.episode,
            map: host.mapNum,
            respawn: hdr.respawn ?? (host.category.respawn ? 1 : 0),
            fast: hdr.fast ?? (host.category.fast ? 1 : 0),
            nomonsters: hdr.nomonsters ?? (host.category.nomonsters ? 1 : 0)
        });
        const mapSlug = mapArg.toLowerCase();
        exportedLmpPath = path.join(outDir, `doomforge_${mapSlug}_${categoryKey}.lmp`);
        fs.writeFileSync(exportedLmpPath, lmpBuf);
        fs.writeFileSync('./best_neat_run.lmp', lmpBuf);
    }

    fs.writeFileSync(path.join(outDir, 'live_state.json'), JSON.stringify({
        trainer: 'DoomForge AI v4.0',
        map: mapArg,
        category: categoryKey,
        tasMode,
        mode,
        iwad: iwadArg,
        generation: GENERATIONS,
        totalGenerations: GENERATIONS,
        bestFitness: +globalBestFitness.toFixed(2),
        fastestExitTicks: fastestExitTicks < Infinity ? fastestExitTicks : null,
        fastestExitSec: fastestExitTicks < Infinity ? +(fastestExitTicks / 35.0).toFixed(2) : null,
        savedTics: savedTicsFromSeed,
        stats: bestStats,
        demoRef: demoMeta,
        baseTrajectory: demoBaseline?.trajectory || [],
        coachCalls: coach.totalCalls,
        coachInputTokens: coach.totalInputTokens,
        coachOutputTokens: 0,
        waypoints: host.waypoints,
        doors: host.doors,
        linedefs: (host.geometry?.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]),
        history,
        coachDecisions,
        tics: globalBestTelemetry
    }));

    console.log("\n========================================================================");
    console.log(` 🏁 DoomForge AI Completed :: ${mapArg} [${categoryKey.toUpperCase()} | ${tasMode.toUpperCase()}]`);
    if (fastestExitTicks < Infinity) {
        console.log(` 🏆 VERIFIED FINAL TIME: ${fastestExitTicks} tics (${(fastestExitTicks / 35.0).toFixed(2)}s) [Shaved: -${savedTicsFromSeed} tics] | Kills=${bestStats.kills}/${bestStats.totalKills} | Secrets=${bestStats.secrets}/${bestStats.totalSecrets}`);
    }
    console.log(` 💰 Gemini Coach: ${coach.totalCalls} reqs | ${coach.totalInputTokens} in / 0 out ($0.00 CLP)`);
    console.log("========================================================================");

    return {
        map: mapArg,
        category: categoryKey,
        tasMode,
        fastestExitTicks: fastestExitTicks < Infinity ? fastestExitTicks : null,
        savedTics: savedTicsFromSeed,
        stats: bestStats,
        exportedLmpPath,
        tics: globalBestTicCmds
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('./train_neat.mjs')) {
    runTraining().catch(err => {
        console.error("[!] Fatal error in DoomForge AI:", err);
        process.exit(1);
    });
}
