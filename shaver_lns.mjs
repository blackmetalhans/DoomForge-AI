import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TASHost, sanitizeTasTicCmd } from './tas_host.mjs';
import { BT_USE, BT_ATTACK, parseLMP, exportLMP } from './tas_doom2_runner.mjs';
import { resolveWadFile } from './tas_studio_engine.mjs';
import { GeminiDecisionCoach } from './gemini_decision_coach.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * ==============================================================================
 * DoomForge AI v4.5 :: Large Neighborhood Search (LNS) Shaver (`shaver_lns.mjs`)
 * ==============================================================================
 * Multi-operator Vanilla Doom v1.9 TAS optimizer with:
 * 1) Automatic trace segmentation (straight_clean, turning_loss, door_use, combat, exit_tail)
 * 2) SR50 Straight / Diagonal Upgrade (+/- 45 deg shorttic entry & exit rotation)
 * 3) Turn Compression (collapses 3-8 tic strafe-turn loss into 1-2 sharp turns + pure SR50)
 * 4) Tic-Deletion + Deterministic PD/Steering Tail-Stitching bridge (2-4 tics)
 * 5) Early BT_USE / Exit-Switch Trigger (1-6 tics earlier + dead-tic pruning)
 * 6) PRNG-Aware Relaxation (accepts PRNG changes if category invariants pass) + PRNG-Nudge
 */

function clampTurn(t) {
    const snapped = Math.round((t || 0) / 256) * 256;
    return Math.max(-32768, Math.min(32767, snapped));
}

function normalizeDeg(deg) {
    let d = deg % 360;
    if (d > 180) d -= 360;
    if (d <= -180) d += 360;
    return d;
}

function degToShortTurn(degDelta) {
    // 360 deg == 65536 int16 units == 256 shorttic steps
    return clampTurn((normalizeDeg(degDelta) / 360) * 65536);
}

/**
 * Automatically segments a replayed demo trace into natural TAS neighborhoods.
 */
export function segmentDemoTrace(trace = [], tics = [], categoryKey = 'uv_speed') {
    const len = Math.min(trace.length, tics.length);
    if (len < 6) return [];

    const segments = [];
    const classifyTic = (i) => {
        const tr = trace[i];
        const cmd = tics[i];
        const prev = i > 0 ? trace[i - 1] : tr;
        if (!tr || !cmd) return 'other';

        const isExitTail = i >= Math.max(0, len - 40);
        const deltaKills = (tr.kills || 0) - (prev?.kills || 0);
        const prndChanged = tr.prndIndex !== prev?.prndIndex;
        const hasAtk = (cmd.buttons & BT_ATTACK) !== 0;
        const hasUse = (cmd.buttons & BT_USE) !== 0;

        if (isExitTail) return 'exit_tail';
        if (hasAtk || deltaKills > 0 || (prndChanged && categoryKey !== 'nomo')) return 'combat';
        if (hasUse || (tr.speed < 8.5 && Math.abs(cmd.forwardmove) >= 20)) return 'door_use';
        if (cmd.angleturn !== 0 && Math.abs(cmd.sidemove) >= 35) return 'turning_loss';
        if (Math.abs(cmd.forwardmove) >= 25 && cmd.angleturn === 0) {
            return Math.abs(cmd.sidemove) < 50 ? 'straight_clean' : 'sr50_clean';
        }
        if (cmd.angleturn !== 0) return 'turning_loss';
        return 'other';
    };

    let curType = classifyTic(0);
    let start = 0;

    const pushSeg = (s, e, type) => {
        if (e < s) return;
        let speedSum = 0;
        let turnSum = 0;
        let subSr50 = 0;
        let prndChanges = 0;
        let useCount = 0;
        let atkCount = 0;
        for (let k = s; k <= e; k++) {
            const tr = trace[k];
            const cmd = tics[k];
            speedSum += tr.speed || 0;
            turnSum += Math.abs(cmd.angleturn || 0);
            if (Math.abs(cmd.sidemove) < 50 && Math.abs(cmd.forwardmove) >= 25) subSr50++;
            if (k > 0 && tr.prndIndex !== trace[k - 1].prndIndex) prndChanges++;
            if ((cmd.buttons & BT_USE) !== 0) useCount++;
            if ((cmd.buttons & BT_ATTACK) !== 0) atkCount++;
        }
        const length = e - s + 1;
        const avgSpeed = speedSum / length;

        let potential = 0;
        if (type === 'straight_clean' && length >= 4) potential = 95 + Math.min(40, length) + (23.6 - Math.min(23.6, avgSpeed)) * 3;
        else if (type === 'turning_loss' && length >= 3) potential = 85 + Math.min(30, length * 2);
        else if (type === 'door_use') potential = 90 + Math.max(0, 15 - avgSpeed) * 2;
        else if (type === 'exit_tail') potential = 110;
        else if (type === 'combat') potential = 40 + (avgSpeed < 16 ? 25 : 0);
        else potential = Math.max(10, 40 - avgSpeed);

        segments.push({
            id: segments.length,
            type,
            startTic: s,
            endTic: e,
            length,
            avgSpeed: +avgSpeed.toFixed(2),
            subSr50Tics: subSr50,
            turnSum,
            prndChanges,
            useCount,
            atkCount,
            potential: +potential.toFixed(1)
        });
    };

    for (let i = 1; i < len; i++) {
        const t = classifyTic(i);
        // Merge tiny 1-2 tic glitches inside straight/turn blocks unless it's USE/ATK/exit
        if (t !== curType) {
            if (i - start >= 2 || curType === 'door_use' || curType === 'combat' || t === 'exit_tail') {
                pushSeg(start, i - 1, curType);
                start = i;
                curType = t;
            }
        }
    }
    pushSeg(start, len - 1, curType);
    return segments;
}

/**
 * Generates a 2-4 tic deterministic PD/steering bridge to re-stitch the player
 * from the checkpoint state after a modified window back onto (targetX, targetY, targetDeg).
 */
function buildTailStitchBridge(host, prefixLen, prefixSuffix, targetState, tasMode, prevButtonsInit, bridgeLen = 3) {
    // Advance host from current checkpoint through prefixSuffix to measure drifted state
    const dv = host.dataView;
    let prevBtn = prevButtonsInit;
    for (let i = 0; i < prefixSuffix.length; i++) {
        const cmd = prefixSuffix[i];
        if ((cmd.buttons & BT_ATTACK) !== 0) host.episodeViolations.firedAttack = true;
        host.injectTicCmd(cmd);
        host.runSingleTic();
        prevBtn = cmd.buttons;
        const hp = dv.getInt32(host.playerMobjPtr + 108, true);
        if (hp <= 0) return null;
    }

    const bridge = [];
    for (let b = 0; b < bridgeLen; b++) {
        const curX = dv.getInt32(host.playerMobjPtr + 12, true) / 65536.0;
        const curY = dv.getInt32(host.playerMobjPtr + 16, true) / 65536.0;
        const curAngRaw = dv.getUint32(host.playerMobjPtr + 32, true);
        const curDeg = (curAngRaw / 4294967296.0) * 360.0;

        const dx = targetState.x - curX;
        const dy = targetState.y - curY;
        const dist = Math.hypot(dx, dy);

        let cmd;
        if (b === bridgeLen - 1 || dist < 14.0) {
            // Final bridge tic: align angle to targetState.angleDeg and sprint forward
            const angErr = normalizeDeg(targetState.angleDeg - curDeg);
            const turn = degToShortTurn(angErr);
            const side = turn === 0 ? 50 : 40;
            cmd = sanitizeTasTicCmd({
                forwardmove: dist > 6 ? 50 : 25,
                sidemove: dist > 18 ? side : 0,
                angleturn: turn,
                buttons: 0
            }, tasMode, prevBtn);
        } else {
            const desiredDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
            const angErr = normalizeDeg(desiredDeg - curDeg);
            const turn = degToShortTurn(angErr * 0.85);
            const side = Math.abs(angErr) < 12 ? 50 : (angErr > 0 ? -40 : 40);
            cmd = sanitizeTasTicCmd({
                forwardmove: 50,
                sidemove: turn === 0 ? (side > 0 ? 50 : -50) : side,
                angleturn: turn,
                buttons: 0
            }, tasMode, prevBtn);
        }

        host.injectTicCmd(cmd);
        host.runSingleTic();
        prevBtn = cmd.buttons;
        bridge.push(cmd);
        const hp = dv.getInt32(host.playerMobjPtr + 108, true);
        if (hp <= 0) return null;
    }
    return bridge;
}

/**
 * Executes the multi-operator LNS Shaver on `baseTics`.
 */
export function runShaverLNS(host, baseTics, options = {}) {
    const tasMode = options.tasMode || host.tasMode || 'vanilla';
    host.setTasMode(tasMode);
    const maxBudgetIters = options.iterations || 60;
    const headerOverrides = options.headerOverrides || (host.demoHeader ? {
        skill: host.demoHeader.skill,
        episode: host.episode,
        map: host.mapNum,
        respawn: host.demoHeader.respawn ?? host.demoHeader.respawnparm,
        nomonsters: host.demoHeader.nomonsters,
        preserveSpawnedMonsters: !host.demoHeader.nomonsters
    } : null);
    const targetMapNum = headerOverrides?.map ?? host.mapNum;

    let bestTics = baseTics.map(t => ({
        forwardmove: t.forwardmove || 0,
        sidemove: t.sidemove || 0,
        angleturn: t.angleturn || 0,
        buttons: t.buttons || 0
    }));

    const heapByteLength = host.module.HEAPU8.length;
    const checkpointBuf = new Uint8Array(heapByteLength);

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
    const coachDirectives = options.coachDirectives instanceof Map ? options.coachDirectives : new Map();

    const stats = {
        candidatesTested: 0,
        rejectedDesyncOrInvariant: 0,
        acceptedPrngRelaxed: 0,
        opCounts: {
            tail_exit: 0,
            sr50_upgrade: 0,
            turn_compress: 0,
            tic_delete_stitch: 0,
            early_use: 0,
            prng_nudge: 0,
            polish_1tic: 0
        },
        opSaved: {
            tail_exit: 0,
            sr50_upgrade: 0,
            turn_compress: 0,
            tic_delete_stitch: 0,
            early_use: 0,
            prng_nudge: 0,
            polish_1tic: 0
        }
    };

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
            prevButtons: prefixLen > 0 ? tics[prefixLen - 1].buttons : 0,
            prndBefore: prefixLen > 0 && currentTrace[prefixLen - 1] ? currentTrace[prefixLen - 1].prndIndex : 0
        };
    }

    function evaluateSuffixFromCheckpoint(prefixTics, suffixTics, cpMeta, maxAllowedTotalTics) {
        stats.candidatesTested++;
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
            if (hp <= 0) {
                stats.rejectedDesyncOrInvariant++;
                return null;
            }

            const gs = host.module._get_gamestate();
            const curMap = host.module._get_gamemap();
            if (gs === 1 || gs === 2 || curMap !== targetMapNum) {
                const totalTics = prefixLen + j + 1;
                const finalStats = host.getPlayerStats();
                const fullCandidate = prefixTics.concat(suffixTics.slice(0, j + 1));
                const check = host.validateCategoryCompliance({
                    exited: true,
                    stats: finalStats,
                    tics: fullCandidate,
                    tasMode: 'unrestricted',
                    baselineKills
                });
                if (!check.valid) {
                    stats.rejectedDesyncOrInvariant++;
                    return null;
                }
                if (host.category.requireAllKills && finalStats.kills < Math.min(finalStats.totalKills, baselineKills)) {
                    stats.rejectedDesyncOrInvariant++;
                    return null;
                }
                if (host.category.requireAllSecrets && finalStats.secrets < Math.min(finalStats.totalSecrets, baselineSecrets)) {
                    stats.rejectedDesyncOrInvariant++;
                    return null;
                }
                return {
                    exitTic: totalTics,
                    tics: fullCandidate,
                    stats: finalStats,
                    endPrnd: dv.getInt32(host.playerMobjPtr + 108, true) // placeholder, checked via trace
                };
            }
        }
        stats.rejectedDesyncOrInvariant++;
        return null;
    }

    function acceptCandidate(res, opKey) {
        if (!res || res.exitTic >= bestTics.length) return false;
        const delta = bestTics.length - res.exitTic;
        stats.opCounts[opKey] = (stats.opCounts[opKey] || 0) + 1;
        stats.opSaved[opKey] = (stats.opSaved[opKey] || 0) + delta;
        bestTics = res.tics;
        const refreshed = host.replayTicSequence(bestTics, { recordTrace: true, headerOverrides });
        if (refreshed.exited) {
            if (currentTrace.length > 0 && refreshed.trace.length > 0 &&
                refreshed.trace.at(-1).prndIndex !== currentTrace.at(-1).prndIndex) {
                stats.acceptedPrngRelaxed++;
            }
            currentTrace = refreshed.trace;
        }
        return true;
    }

    // =========================================================================
    // PASS 1: TAIL-FIRST / EXIT SWITCH SHAVER
    // =========================================================================
    if (bestTics.length >= 12 && startExit !== null) {
        const tailWindows = [18, 30, 44, 60].filter(w => w < bestTics.length - 2);
        for (const win of tailWindows) {
            const prefixLen = Math.max(1, bestTics.length - win);
            const prefix = bestTics.slice(0, prefixLen);
            const origSuffix = bestTics.slice(prefixLen);
            const cpMeta = prepareCheckpointAt(bestTics, prefixLen);

            for (let cutPos = 0; cutPos < Math.min(origSuffix.length - 3, 24); cutPos += 2) {
                for (const cutLen of [1, 2, 3, 4]) {
                    if (cutPos + cutLen >= origSuffix.length - 1) continue;
                    const s = origSuffix.map(t => ({ ...t }));
                    s.splice(cutPos, cutLen);
                    let prevBtn = cpMeta.prevButtons;
                    for (let k = Math.max(0, cutPos - 1); k < s.length; k++) {
                        let fwd = s[k].forwardmove >= 15 ? 50 : s[k].forwardmove;
                        let side = Math.abs(s[k].sidemove) >= 24 ? (s[k].sidemove > 0 ? 50 : -50) : s[k].sidemove;
                        let btn = s[k].buttons;
                        if (k >= s.length - 12 && (host.category.allowAttack || (btn & BT_ATTACK) === 0)) {
                            btn = ((prevBtn & BT_USE) === 0) ? (btn | BT_USE) : (btn & ~BT_USE);
                        }
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: s[k].angleturn, buttons: btn }, tasMode, prevBtn);
                        prevBtn = s[k].buttons;
                    }
                    const res = evaluateSuffixFromCheckpoint(prefix, s, cpMeta, bestTics.length - 1);
                    if (res) acceptCandidate(res, 'tail_exit');
                }
            }

            for (const angleStep of [0, -1, 1, -2, 2, -4, 4]) {
                for (const strafeSide of [0, 50, -50]) {
                    const s = origSuffix.map(t => ({ ...t }));
                    let prevBtn = cpMeta.prevButtons;
                    for (let k = 0; k < s.length; k++) {
                        let fwd = s[k].forwardmove >= 0 ? 50 : s[k].forwardmove;
                        let turn = s[k].angleturn + (k < 3 ? angleStep * 256 : 0);
                        let side = strafeSide !== 0 && k >= 2 ? strafeSide : (Math.abs(s[k].sidemove) >= 24 ? (s[k].sidemove > 0 ? 50 : -50) : s[k].sidemove);
                        let btn = s[k].buttons;
                        if (k >= Math.max(0, s.length - 16)) {
                            btn = ((prevBtn & BT_USE) === 0) ? (btn | BT_USE) : (btn & ~BT_USE);
                        }
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        s[k] = sanitizeTasTicCmd({ forwardmove: fwd, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                        prevBtn = s[k].buttons;
                    }
                    const res = evaluateSuffixFromCheckpoint(prefix, s, cpMeta, bestTics.length - 1);
                    if (res) acceptCandidate(res, 'tail_exit');
                }
            }
        }
    }

    // =========================================================================
    // PASS 2: SEGMENTED LNS MULTI-OPERATOR (FROM TAIL TO HEAD)
    // =========================================================================
    if (bestTics.length >= 20 && startExit !== null) {
        const segments = segmentDemoTrace(currentTrace, bestTics, host.category?.key || 'uv_speed');
        // Prioritize by coach directive if available, otherwise by segment potential & proximity to tail
        segments.sort((a, b) => {
            const da = coachDirectives.get(a.id);
            const db = coachDirectives.get(b.id);
            const pa = da ? (da.priorityScore * 40 + a.potential) : a.potential;
            const pb = db ? (db.priorityScore * 40 + b.potential) : b.potential;
            return (pb - pa) || (b.startTic - a.startTic);
        });

        const maxSegments = Math.min(segments.length, Math.max(10, Math.floor(maxBudgetIters * 0.45)));
        for (let sIdx = 0; sIdx < maxSegments; sIdx++) {
            const seg = segments[sIdx];
            if (seg.startTic >= bestTics.length - 6) continue;
            const t0 = Math.max(1, seg.startTic);
            const t1 = Math.min(bestTics.length - 4, seg.endTic);
            if (t1 <= t0) continue;

            const prefix = bestTics.slice(0, t0);
            const winOrig = bestTics.slice(t0, t1 + 1);
            const tailOrig = bestTics.slice(t1 + 1);
            const cpMeta = prepareCheckpointAt(bestTics, t0);
            const targetState = currentTrace[Math.min(currentTrace.length - 1, t1 + 1)] || currentTrace[t1];

            // Operator A: SR50 Straight / Diagonal Upgrade (+/-45 deg entry & exit + k-tic cut)
            if (seg.type === 'straight_clean' || seg.subSr50Tics >= 3) {
                for (const dirSign of [1, -1]) {
                    const entryTurn = dirSign * 8192; // +45 deg (left) or -45 deg (right)
                    const exitTurn = -entryTurn;
                    const sideVal = dirSign * 50; // +yaw (left) pairs with +sidemove (right) so net vector stays 0 deg
                    for (const cutK of [1, 2, 3, 4, 5, 6]) {
                        if (winOrig.length <= cutK + 2) continue;
                        const upgraded = [];
                        let prevBtn = cpMeta.prevButtons;
                        const newLen = winOrig.length - cutK;
                        for (let k = 0; k < newLen; k++) {
                            const orig = winOrig[k];
                            let turn = 0;
                            let side = sideVal;
                            if (k === 0) {
                                turn = entryTurn;
                                side = 0; // Vanilla forbids SR50 on turn tic
                            } else if (k === newLen - 1) {
                                turn = exitTurn;
                                side = 0;
                            }
                            let btn = orig.buttons;
                            if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                            const cmd = sanitizeTasTicCmd({ forwardmove: 50, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                            upgraded.push(cmd);
                            prevBtn = cmd.buttons;
                        }

                        // Direct attach + tail-stitch bridge variants
                        const directCand = upgraded.concat(tailOrig);
                        const resDirect = evaluateSuffixFromCheckpoint(prefix, directCand, cpMeta, bestTics.length - 1);
                        if (resDirect && acceptCandidate(resDirect, 'sr50_upgrade')) break;

                        if (targetState && upgraded.length >= 3) {
                            host.module.HEAPU8.set(checkpointBuf);
                            host.episodeViolations.firedAttack = cpMeta.firedAttackBefore;
                            host.episodeViolations.illegalTysonWeapon = cpMeta.illegalWeaponBefore;
                            const trimmed = upgraded.slice(0, Math.max(1, upgraded.length - 2));
                            const bridge = buildTailStitchBridge(host, t0, trimmed, targetState, tasMode, cpMeta.prevButtons, 2);
                            if (bridge) {
                                const stitched = trimmed.concat(bridge, tailOrig);
                                const resStitch = evaluateSuffixFromCheckpoint(prefix, stitched, cpMeta, bestTics.length - 1);
                                if (resStitch && acceptCandidate(resStitch, 'sr50_upgrade')) break;
                            }
                        }
                    }
                }
            }

            // Operator B: Turn Compression (Zero Turning-Loss)
            if (seg.type === 'turning_loss' && winOrig.length >= 3) {
                let totalTurn = 0;
                let anyUse = 0;
                for (const c of winOrig) {
                    totalTurn += (c.angleturn || 0);
                    anyUse |= (c.buttons & BT_USE);
                }
                for (const cutK of [1, 2, 3]) {
                    if (winOrig.length <= cutK + 2) continue;
                    const newLen = winOrig.length - cutK;
                    const compressed = [];
                    let prevBtn = cpMeta.prevButtons;
                    const tHalf = clampTurn(totalTurn / 2);
                    const tRem = clampTurn(totalTurn - tHalf);
                    for (let k = 0; k < newLen; k++) {
                        let turn = 0;
                        let side = k >= 2 ? (totalTurn >= 0 ? -50 : 50) : 0;
                        if (k === 0) turn = tHalf;
                        else if (k === 1) turn = tRem;
                        let btn = (k === 0 && anyUse) ? (((prevBtn & BT_USE) === 0) ? BT_USE : 0) : (winOrig[k].buttons & ~BT_USE);
                        if (!host.category.allowAttack) btn &= ~BT_ATTACK;
                        const cmd = sanitizeTasTicCmd({ forwardmove: 50, sidemove: side, angleturn: turn, buttons: btn }, tasMode, prevBtn);
                        compressed.push(cmd);
                        prevBtn = cmd.buttons;
                    }
                    const res = evaluateSuffixFromCheckpoint(prefix, compressed.concat(tailOrig), cpMeta, bestTics.length - 1);
                    if (res && acceptCandidate(res, 'turn_compress')) break;
                }
            }

            // Operator C: Tic-Deletion + Deterministic PD/Steering Tail-Stitching
            if (winOrig.length >= 5 && targetState) {
                for (const cutK of [1, 2, 3, 4]) {
                    if (winOrig.length <= cutK + 3) continue;
                    const baseSlice = winOrig.slice(0, winOrig.length - cutK - 2).map(t => ({ ...t }));
                    host.module.HEAPU8.set(checkpointBuf);
                    host.episodeViolations.firedAttack = cpMeta.firedAttackBefore;
                    host.episodeViolations.illegalTysonWeapon = cpMeta.illegalWeaponBefore;
                    const bridge = buildTailStitchBridge(host, t0, baseSlice, targetState, tasMode, cpMeta.prevButtons, 2);
                    if (bridge) {
                        const res = evaluateSuffixFromCheckpoint(prefix, baseSlice.concat(bridge, tailOrig), cpMeta, bestTics.length - 1);
                        if (res && acceptCandidate(res, 'tic_delete_stitch')) break;
                    }
                }
            }

            // Operator D: Early USE / Door Trigger
            if (seg.type === 'door_use' || seg.useCount > 0) {
                for (const shift of [1, 2, 3, 4, 5]) {
                    const lookback = Math.min(t0, shift);
                    const pLen = t0 - lookback;
                    if (pLen < 1) continue;
                    const pSlice = bestTics.slice(0, pLen);
                    const sSlice = bestTics.slice(pLen).map(t => ({ ...t }));
                    const localCp = prepareCheckpointAt(bestTics, pLen);
                    // Put rising-edge USE at frame 0..1 and prune 1..2 dead frames after
                    sSlice[0].buttons = ((localCp.prevButtons & BT_USE) === 0) ? (sSlice[0].buttons | BT_USE) : (sSlice[0].buttons & ~BT_USE);
                    sSlice[0].forwardmove = 50;
                    if (sSlice.length > 4) sSlice.splice(2, 1);
                    const res = evaluateSuffixFromCheckpoint(pSlice, sSlice, localCp, bestTics.length - 1);
                    if (res && acceptCandidate(res, 'early_use')) break;
                }
            }

            // Operator E: PRNG-Nudge (1-tic micro-angle nudge before combat to roll better damage)
            if (seg.type === 'combat' && t0 >= 2) {
                for (const nudge of [-256, 256, -512, 512]) {
                    const s = bestTics.slice(t0).map(t => ({ ...t }));
                    if (s.length < 4) continue;
                    s[0].angleturn = clampTurn((s[0].angleturn || 0) + nudge);
                    // Remove 1 trailing wait tic if better RNG kills faster
                    s.splice(Math.min(3, s.length - 2), 1);
                    const res = evaluateSuffixFromCheckpoint(prefix, s, cpMeta, bestTics.length - 1);
                    if (res && acceptCandidate(res, 'prng_nudge')) break;
                }
            }
        }
    }

    // =========================================================================
    // PASS 3: FINE BACKWARD 1-TIC GREEDY POLISH (PRNG-RELAXED)
    // =========================================================================
    if (bestTics.length >= 14 && startExit !== null) {
        const scanFloor = Math.max(2, bestTics.length - Math.min(bestTics.length - 2, 140));
        for (let pos = bestTics.length - 3; pos >= scanFloor; pos -= 2) {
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
                angleturn: clampTurn((s[0].angleturn || 0) + (dropped.angleturn || 0)),
                buttons: s[0].buttons | (dropped.buttons & BT_USE)
            }, tasMode, cpMeta.prevButtons);

            if ((cpMeta.prevButtons & BT_USE) !== 0 && (s[0].buttons & BT_USE) !== 0 && s.length > 1) {
                s[0].buttons &= ~BT_USE;
                s[1].buttons |= BT_USE;
            }

            const res = evaluateSuffixFromCheckpoint(prefix, s, cpMeta, bestTics.length - 1);
            if (res) acceptCandidate(res, 'polish_1tic');
        }
    }

    const finalReplay = host.replayTicSequence(bestTics, {
        recordTrace: true,
        headerOverrides
    });

    const finalExitTics = finalReplay.exited ? finalReplay.exitTic : startExit;
    if (!finalReplay.exited && startExit !== null) {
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
        stageBreakdown: {
            tailSaved: stats.opSaved.tail_exit,
            spliceSaved: stats.opSaved.sr50_upgrade + stats.opSaved.turn_compress + stats.opSaved.tic_delete_stitch + stats.opSaved.early_use + stats.opSaved.prng_nudge,
            polishSaved: stats.opSaved.polish_1tic,
            candidatesTested: stats.candidatesTested,
            rejectedDesyncOrInvariant: stats.rejectedDesyncOrInvariant,
            acceptedPrngRelaxed: stats.acceptedPrngRelaxed,
            opCounts: stats.opCounts,
            opSaved: stats.opSaved
        },
        compliance: finalReplay.compliance,
        stats: finalReplay.stats,
        tics: bestTics,
        telemetry
    };
}

export function inferMapFromHeader(header, wadHint = '') {
    const w = String(wadHint || '').toLowerCase();
    const ep = Number(header?.episode || 1);
    const mp = Number(header?.map || 1);
    if (!w.includes('doom2') && !w.includes('plutonia') && !w.includes('tnt') && ep >= 1 && ep <= 5 && mp >= 1 && mp <= 9) {
        return `E${ep}M${mp}`;
    }
    return `MAP${String(mp).padStart(2, '0')}`;
}

export function normalizeCategoryArg(rawCat, header = null) {
    if (!rawCat) {
        if (header?.nomonsters) return 'nomo';
        if (Number(header?.skill) === 4) return 'nm_speed';
        return 'uv_speed';
    }
    const clean = String(rawCat).trim().toLowerCase().replace(/[\s-]+/g, '_');
    const aliases = {
        uvspeed: 'uv_speed',
        uv_speed: 'uv_speed',
        uvmax: 'uv_max',
        uv_max: 'uv_max',
        nmspeed: 'nm_speed',
        nm_speed: 'nm_speed',
        nm100s: 'nm100s',
        pacifist: 'pacifist',
        uv_pacifist: 'pacifist',
        tyson: 'tyson',
        uv_tyson: 'tyson',
        uvfast: 'uv_fast',
        uv_fast: 'uv_fast',
        nomo: 'nomo',
        no_monsters: 'nomo',
        any_pct: 'any_pct',
        nightmare: 'nightmare'
    };
    return aliases[clean] || clean;
}

function parseCliFlag(argv, name, fallback = '') {
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith(`--${name}=`)) return a.split('=').slice(1).join('=');
        if (a === `--${name}` && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1];
    }
    return fallback;
}

async function runCli() {
    const argv = process.argv.slice(2);
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('Usage: node shaver_lns.mjs --lmp <path.lmp> [--map E1Mx] [--category UV-Speed|NoMo|Pacifist] [--wad doom1] [--tas-mode vanilla|unrestricted] [--iters 60] [--out <out.lmp>] [--summary <out.json>]');
        return;
    }
    const lmpPath = parseCliFlag(argv, 'lmp', parseCliFlag(argv, 'demo-file', ''));
    if (!lmpPath || !fs.existsSync(lmpPath)) {
        throw new Error(`Missing or non-existent --lmp file: "${lmpPath}"`);
    }
    const parsed = parseLMP(lmpPath);
    const wadHint = parseCliFlag(argv, 'wad', '');
    const mapArg = parseCliFlag(argv, 'map', '');
    const mapName = (mapArg || inferMapFromHeader(parsed.header, wadHint)).toUpperCase();
    const category = normalizeCategoryArg(parseCliFlag(argv, 'category', ''), parsed.header);
    const tasMode = parseCliFlag(argv, 'tas-mode', 'vanilla').toLowerCase() === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const iterations = Math.max(5, parseInt(parseCliFlag(argv, 'iters', '60'), 10) || 60);
    const iwadPath = path.resolve(parseCliFlag(argv, 'iwad', resolveWadFile(wadHint, mapName)));

    const host = new TASHost({
        iwadPath,
        mapName,
        category,
        tasMode,
        maxTicksPerEpisode: Math.max(35 * 180, parsed.tics.length + 35 * 10)
    });
    await host.boot();

    const headerOverrides = {
        skill: parsed.header.skill,
        episode: mapName.startsWith('E') ? parseInt(mapName[1], 10) : (parsed.header.episode || 1),
        map: mapName.startsWith('E') ? parseInt(mapName[3], 10) : (parseInt(mapName.slice(3), 10) || parsed.header.map || 1),
        respawn: parsed.header.respawnparm ?? parsed.header.respawn,
        nomonsters: parsed.header.nomonsters,
        preserveSpawnedMonsters: !parsed.header.nomonsters
    };

    const baseReplay = host.replayTicSequence(parsed.tics, { recordTrace: true, headerOverrides, enforceTasMode: 'unrestricted' });
    if (!baseReplay.exited) {
        throw new Error(`Demo ${path.basename(lmpPath)} did not exit on ${mapName} (tics=${parsed.tics.length}, deadTic=${baseReplay.deadTic})`);
    }

    const segs = segmentDemoTrace(baseReplay.trace, parsed.tics, category);
    const coach = new GeminiDecisionCoach({ enabled: false });
    const triage = await coach.triageSegmentsBatch(segs, { map: mapName, category, forceOffline: true });

    const res = runShaverLNS(host, parsed.tics, {
        tasMode,
        iterations,
        coachDirectives: triage.directives,
        headerOverrides
    });

    const r1 = host.replayTicSequence(res.tics, { recordTrace: false, headerOverrides });
    const r2 = host.replayTicSequence(res.tics, { recordTrace: false, headerOverrides });
    const parityOk = r1.exited && r2.exited &&
        r1.exitTic === r2.exitTic &&
        r1.endFixedX === r2.endFixedX &&
        r1.endFixedY === r2.endFixedY &&
        r1.endAngleBam === r2.endAngleBam &&
        r1.prndIndex === r2.prndIndex;

    const outPath = parseCliFlag(argv, 'out', '');
    if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        exportLMP(res.tics, path.resolve(outPath), {
            skill: headerOverrides.skill,
            episode: headerOverrides.episode,
            map: headerOverrides.map,
            respawn: headerOverrides.respawn ? 1 : 0,
            fast: parsed.header.fastparm ? 1 : 0,
            nomonsters: headerOverrides.nomonsters ? 1 : 0
        });
    }

    const summary = {
        ok: Boolean(parityOk && res.compliance?.valid),
        map: mapName,
        category,
        tasMode,
        headerDetected: {
            version: parsed.header.version,
            skill: parsed.header.skill,
            episode: parsed.header.episode,
            map: parsed.header.map,
            nomonsters: parsed.header.nomonsters
        },
        baselineTics: res.startExitTics,
        shavedTics: res.finalExitTics,
        savedTics: res.savedTics,
        savedSeconds: +(res.savedTics / 35).toFixed(2),
        parityOk,
        complianceValid: Boolean(res.compliance?.valid),
        complianceReasons: res.compliance?.reasons || [],
        candidatesTested: res.stageBreakdown?.candidatesTested || 0,
        stageBreakdown: res.stageBreakdown,
        outLmp: outPath ? path.resolve(outPath) : null
    };

    const summaryPath = parseCliFlag(argv, 'summary', '');
    if (summaryPath) {
        fs.mkdirSync(path.dirname(path.resolve(summaryPath)), { recursive: true });
        fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(summary, null, 2));
    }

    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    runCli().catch(err => {
        console.error('[shaver_lns] Error:', err.message || err);
        process.exit(1);
    });
}
