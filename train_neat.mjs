import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { TASHost, SPEEDRUN_CATEGORIES, sanitizeTasTicCmd, TAS_MACROS } from './tas_host.mjs';
import { Population, NeuralNetwork } from './neat_engine.mjs';
import { exportLMP, BT_USE, BT_ATTACK } from './tas_doom2_runner.mjs';
import { GeminiDecisionCoach, buildWindowBuckets, isPureSpeedCategory } from './gemini_decision_coach.mjs';
import { extractSpeedCriticalWaypoints } from './wad_navigator.mjs';
import { runShaverLNS, segmentDemoTrace } from './shaver_lns.mjs';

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
    return runShaverLNS(host, baseTics, options);
}

/**
 * Decision-Directed Shaver Orchestrator (`--coach=decision`):
 * 1) Replays baseline demo once to extract trace & candidate anchor windows.
 * 2) Pre-computes compact categorical buckets per window and evaluates them in parallel
 *    via `gemini-decision-1` (Free Tier $0; confidence < 0.70 or offline falls back cleanly).
 * 3) Feeds the resulting typed directives (`shave_priority`, `lock_prng_combat`,
 *    `target_xdre_technique`, `search_radius`) into `evolveDemoTrajectory`.
 */
export async function evolveDemoTrajectoryWithCoach(host, baseTics, options = {}) {
    const coachMode = String(options.coachMode || 'decision').toLowerCase();
    if (coachMode === 'none' || coachMode === 'off' || coachMode === 'local') {
        const res = evolveDemoTrajectory(host, baseTics, options);
        return { ...res, coachReport: { enabled: false, mode: coachMode, totalCalls: 0, liveCalls: 0, inputTokens: 0, outputTokens: 0 } };
    }

    const headerOverrides = options.headerOverrides || (host.demoHeader ? {
        skill: host.demoHeader.skill,
        episode: host.episode,
        map: host.mapNum,
        respawn: host.demoHeader.respawn,
        nomonsters: host.demoHeader.nomonsters,
        preserveSpawnedMonsters: !host.demoHeader.nomonsters
    } : null);

    const baseRun = host.replayTicSequence(baseTics, {
        recordTrace: true,
        headerOverrides,
        enforceTasMode: 'unrestricted'
    });
    const trace = baseRun.trace || [];
    const usableLen = (baseRun.exited && baseRun.exitTic) ? Math.min(baseTics.length, baseRun.exitTic) : baseTics.length;

    // Upgrade active waypoints with speed-critical vertices (turns, door/switch BT_USE, N/E wallrun straights)
    // fused with real WAD exit/door/key linedefs.
    if (trace.length >= 6 && host.iwadPath) {
        try {
            const criticalWps = extractSpeedCriticalWaypoints(host.iwadPath, host.mapName || 'E1M1', trace.slice(0, usableLen), baseTics.slice(0, usableLen));
            if (Array.isArray(criticalWps) && criticalWps.length >= 3 && typeof host.setWaypoints === 'function') {
                host.setWaypoints(criticalWps);
            }
        } catch {
            // Keep existing host waypoints on any WAD parse edge case
        }
    }

    const segments = segmentDemoTrace(trace.slice(0, usableLen), baseTics.slice(0, usableLen), host.category?.key || 'uv_speed');
    const rankedSegs = [...segments].sort((a, b) => b.potential - a.potential).slice(0, 10);

    const coach = options.coach instanceof GeminiDecisionCoach
        ? options.coach
        : new GeminiDecisionCoach({ enabled: true });

    const triage = await coach.triageSegmentsBatch(rankedSegs, {
        map: host.mapName || 'E1M1',
        category: host.category?.key || 'uv_speed',
        maxSegments: 10
    });

    const shaved = runShaverLNS(host, baseTics, {
        ...options,
        coachDirectives: triage.directives
    });

    const sb = shaved.stageBreakdown || {};
    console.log(
        `📊 [LNS Shaver] Probados=${sb.candidatesTested || 0} | Rechazados=${sb.rejectedDesyncOrInvariant || 0} | ` +
        `PRNG-Relajado=${sb.acceptedPrngRelaxed || 0} | Triage=${triage.source} (${triage.inputTokens || 0} in / 0 out)`
    );
    if (sb.opSaved) {
        console.log(`   Operadores netos (tics): ${JSON.stringify(sb.opSaved)}`);
    }

    return {
        ...shaved,
        coachReport: {
            enabled: true,
            mode: coachMode,
            source: triage.source,
            evaluatedWindows: rankedSegs.length,
            totalCalls: coach.totalCalls,
            liveCalls: coach.liveCalls,
            fallbackCalls: coach.fallbackCalls,
            inputTokens: triage.inputTokens || coach.totalInputTokens,
            outputTokens: 0,
            prngLockedCount: 0,
            skippedCount: 0,
            activeKeyWaypoints: Array.isArray(host.waypoints) ? host.waypoints.length : 0,
            opSaved: sb.opSaved || {},
            candidatesTested: sb.candidatesTested || 0,
            rejectedDesyncOrInvariant: sb.rejectedDesyncOrInvariant || 0
        }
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

    // Phase A: NEAT Neuroevolution (supports `residual` guided-seed mode)
    const isResidualSeed = mode === 'residual' && demoBaseline && Array.isArray(demoBaseline.tics) && demoBaseline.tics.length > 0;
    if (mode === 'neat' || mode === 'hybrid' || mode === 'residual') {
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
                let lastWpIdx = 0;
                let lastWpProgressTick = 0;
                let anchorX = host.prevPos.x;
                let anchorY = host.prevPos.y;
                let lastInfo = null;
                let speedSum = 0;
                let ticksRun = 0;

                for (let t = 0; t < MAX_TICKS; t++) {
                    let actions = net.activate(obs);
                    if (isResidualSeed && t < demoBaseline.tics.length) {
                        const bc = demoBaseline.tics[t];
                        const bFwd = (bc.forwardmove || 0) / 50.0;
                        const bSide = (bc.sidemove || 0) / 50.0;
                        const bTurn = (bc.angleturn || 0) / 2048.0;
                        actions = [
                            Math.max(-1, Math.min(1, bFwd + (actions[0] * 0.25))),
                            Math.max(-1, Math.min(1, bSide + (actions[1] * 0.35))),
                            Math.max(-1, Math.min(1, bTurn + ((bc.buttons === 0 ? actions[2] : 0) * 0.15))),
                            (bc.buttons & BT_USE) ? 1.0 : -1.0,
                            (bc.buttons & BT_ATTACK) ? 1.0 : -1.0
                        ];
                    }
                    const stepResult = host.step(actions, false);
                    obs = stepResult.observation;
                    totalReward += stepResult.reward;
                    lastInfo = stepResult.info;
                    speedSum += lastInfo.speed;
                    ticksRun++;

                    if ((lastInfo.waypointIndex || 0) > lastWpIdx) {
                        lastWpIdx = lastInfo.waypointIndex;
                        lastWpProgressTick = t;
                    } else if (t - lastWpProgressTick >= 90) {
                        totalReward -= 60.0;
                        lastInfo.reason = 'stagnation_90t';
                        break;
                    }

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

                let finalFitness;
                if (lastInfo && lastInfo.reason === 'exit_reached') {
                    genExitsCount++;
                    if (lastInfo.tick < fastestExitTicks) fastestExitTicks = lastInfo.tick;
                    // Dominant lexicographic jump: completing the map always beats any partial waypoint farming
                    finalFitness = 1_000_000 - (lastInfo.tick * 100) + Math.min(50_000, Math.max(0, totalReward));
                } else {
                    // Partial waypoint runs capped strictly below 50,000 so reward hacking never outscores an exit
                    finalFitness = Math.min(49_999, Math.max(0.01, totalReward + 400.0));
                }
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
    const canShaveDemo = (mode === 'evolve_demo' || mode === 'residual' || (mode === 'hybrid' && (!demoBaseline || demoBaseline.exitTic <= fastestExitTicks))) && demoBaseline && demoBaseline.tics.length > 0;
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
