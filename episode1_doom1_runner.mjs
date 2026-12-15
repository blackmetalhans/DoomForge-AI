import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { TASHost, SPEEDRUN_CATEGORIES } from './tas_host.mjs';
import { evolveDemoTrajectory, resolveDefaultIwad, runTraining } from './train_neat.mjs';
import { exportLMP } from './tas_doom2_runner.mjs';

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Universal Campaign & Episode Runner
 * ==============================================================================
 */

function getArg(args, name, fallback) {
    const found = args.find(a => a.startsWith(`--${name}=`));
    return found ? found.split('=').slice(1).join('=') : fallback;
}

function expandMapList(episodeArg, mapsArg) {
    if (mapsArg) {
        if (mapsArg.includes('..')) {
            const [start, end] = mapsArg.toUpperCase().split('..');
            if (start.startsWith('MAP') && end.startsWith('MAP')) {
                const s = parseInt(start.slice(3), 10);
                const e = parseInt(end.slice(3), 10);
                const out = [];
                for (let n = s; n <= e; n++) out.push(`MAP${String(n).padStart(2, '0')}`);
                return out;
            }
            if (start[0] === 'E' && end[0] === 'E') {
                const ep = start[1];
                const s = parseInt(start[3], 10);
                const e = parseInt(end[3], 10);
                const out = [];
                for (let n = s; n <= e; n++) out.push(`E${ep}M${n}`);
                return out;
            }
        }
        return mapsArg.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    }
    const ep = parseInt(episodeArg || '1', 10);
    return Array.from({ length: 9 }, (_, i) => `E${ep}M${i + 1}`);
}

function fetchDemoCandidates(mapName, categoryKey, preferHuman = true, count = 5) {
    try {
        const pyArgs = ['dsda_harvester.py', `--map=${mapName}`, `--category=${categoryKey}`, `--candidates=${count}`];
        if (preferHuman) pyArgs.push('--human');
        const out = execFileSync('python', pyArgs, { encoding: 'utf8', timeout: 35000 });
        const parsed = JSON.parse(out);
        return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
        return [];
    }
}

export async function runDoom1Episode1(opts = {}) {
    const args = process.argv.slice(2);
    const episodeArg = opts.episode || getArg(args, 'episode', '1');
    const mapsArg = opts.maps || getArg(args, 'maps', '');
    const maps = expandMapList(episodeArg, mapsArg);
    const categoryKey = (opts.category || getArg(args, 'category', 'uv_speed')).toLowerCase();
    const tasMode = (opts.tasMode || getArg(args, 'tas-mode', 'vanilla')).toLowerCase() === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const seedMode = (opts.seed || getArg(args, 'seed', 'human')).toLowerCase();
    const shaveIters = parseInt(opts.iters || getArg(args, 'iters', '50'), 10);
    const outDir = path.resolve(opts.outDir || getArg(args, 'out-dir', './colab_out'));
    const iwadPath = path.resolve(opts.iwad || getArg(args, 'iwad', resolveDefaultIwad(maps[0])));

    fs.mkdirSync(outDir, { recursive: true });
    const preferHuman = seedMode !== 'best';

    console.log("==============================================================================");
    console.log(` 🔥 DoomForge AI v4.0 :: CAMPAIGN RUNNER (${maps[0]} -> ${maps[maps.length - 1]})`);
    console.log(` 🎯 IWAD: ${iwadPath}`);
    console.log(` 🏆 Category: ${SPEEDRUN_CATEGORIES[categoryKey]?.label || categoryKey} | TAS Mode: ${tasMode.toUpperCase()} | Seed: ${preferHuman ? 'Human Non-TAS + PRNG Shaver' : 'DSDA Top + PRNG Shaver'}`);
    console.log("==============================================================================\n");

    const results = [];
    let totalBaseTics = 0;
    let totalFinalTics = 0;
    let totalSavedTics = 0;
    let totalKills = 0;
    let totalSecrets = 0;
    let lastLiveState = null;

    for (const mapName of maps) {
        const t0 = Date.now();
        const candidates = [
            ...fetchDemoCandidates(mapName, categoryKey, preferHuman, 5),
            ...(preferHuman ? fetchDemoCandidates(mapName, categoryKey, false, 4) : [])
        ];

        const host = new TASHost({
            iwadPath,
            mapName,
            category: categoryKey,
            tasMode,
            maxTicksPerEpisode: 35 * 180
        });
        await host.boot();

        let chosenMeta = null;
        let baseline = null;

        for (const cand of candidates) {
            if (!cand || !cand.lmpPath || !fs.existsSync(cand.lmpPath)) continue;
            const trial = host.learnFromDemo(cand.lmpPath);
            if (trial.exitTic && trial.header.map === host.mapNum && (host.isDoom2 || trial.header.episode === host.episode)) {
                chosenMeta = cand;
                baseline = trial;
                break;
            }
        }

        let baseExitTics = null;
        let finalExitTics = null;
        let savedTics = 0;
        let finalTics = [];
        let finalTelemetry = [];
        let stats = { kills: 0, items: 0, secrets: 0, totalKills: 0, totalSecrets: 0 };
        let verified = false;
        let note = '';

        if (baseline && baseline.exitTic) {
            baseExitTics = baseline.exitTic;
            const shaved = evolveDemoTrajectory(host, baseline.tics, { iterations: shaveIters, tasMode });
            if (shaved.finalExitTics) {
                finalExitTics = shaved.finalExitTics;
                savedTics = shaved.savedTics;
                finalTics = shaved.tics;
                finalTelemetry = shaved.telemetry;
                stats = shaved.stats;
                verified = true;
            } else {
                finalExitTics = baseline.exitTic;
                finalTics = baseline.tics;
                finalTelemetry = baseline.trajectory;
                stats = baseline.finalStats;
                verified = true;
            }
            note = `${chosenMeta.players?.join(',') || 'DSDA'} (${chosenMeta.time}, TAS=${chosenMeta.tas})`;
        } else {
            const neatRes = await runTraining({
                map: mapName,
                category: categoryKey,
                tasMode,
                mode: 'neat',
                webDemo: 'none',
                iwad: iwadPath,
                generations: 16,
                population: 22,
                useDecisionApi: opts.useDecisionApi !== false,
                outDir
            });
            if (neatRes.fastestExitTicks) {
                baseExitTics = neatRes.fastestExitTicks;
                finalExitTics = neatRes.fastestExitTicks;
                finalTics = neatRes.tics || [];
                stats = neatRes.stats;
                verified = true;
                note = 'Pure Local NEAT Autonomous';
            }
        }

        const lmpOutPath = path.join(outDir, `doomforge_ep_${mapName.toLowerCase()}_${categoryKey}.lmp`);
        if (verified && finalTics.length > 0) {
            const hdr = baseline?.header || {};
            const lmpBuf = exportLMP(finalTics, null, {
                skill: hdr.skill ?? host.skill,
                episode: host.episode,
                map: host.mapNum,
                respawn: hdr.respawn ?? (host.category.respawn ? 1 : 0),
                fast: hdr.fast ?? (host.category.fast ? 1 : 0),
                nomonsters: hdr.nomonsters ?? (host.category.nomonsters ? 1 : 0)
            });
            fs.writeFileSync(lmpOutPath, lmpBuf);

            totalBaseTics += baseExitTics;
            totalFinalTics += finalExitTics;
            totalSavedTics += savedTics;
            totalKills += (stats.kills || 0);
            totalSecrets += (stats.secrets || 0);

            lastLiveState = {
                trainer: 'DoomForge AI v4.0',
                map: mapName,
                category: categoryKey,
                tasMode,
                mode: 'campaign_evolution',
                iwad: iwadPath,
                generation: shaveIters,
                totalGenerations: shaveIters,
                bestFitness: +(50000 - finalExitTics * 10).toFixed(2),
                fastestExitTicks: finalExitTics,
                fastestExitSec: +(finalExitTics / 35.0).toFixed(2),
                savedTics,
                stats,
                demoRef: chosenMeta,
                baseTrajectory: baseline?.trajectory || [],
                coachCalls: 0,
                coachInputTokens: 0,
                coachOutputTokens: 0,
                waypoints: host.waypoints,
                doors: host.doors,
                linedefs: (host.geometry?.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]),
                history: [],
                coachDecisions: [],
                tics: finalTelemetry
            };
        }

        const elapsedMs = Date.now() - t0;
        const statusIcon = verified ? '✅' : '⚠️';
        const secBase = baseExitTics ? (baseExitTics / 35.0).toFixed(2) : '--';
        const secFinal = finalExitTics ? (finalExitTics / 35.0).toFixed(2) : '--';
        console.log(`${statusIcon} [${mapName}] Base=${baseExitTics || '--'}t (${secBase}s) -> Final=${finalExitTics || '--'}t (${secFinal}s) | Shaved=-${savedTics}t | WP=${host.waypoints.length} | K=${stats.kills}/${stats.totalKills ?? '?'} S=${stats.secrets}/${stats.totalSecrets ?? '?'} | ${note} [${elapsedMs}ms]`);

        results.push({
            map: mapName,
            verified,
            tasMode,
            baseExitTics,
            finalExitTics,
            finalSec: finalExitTics ? +(finalExitTics / 35.0).toFixed(2) : null,
            savedTics,
            waypointsLearned: host.waypoints.length,
            kills: stats.kills,
            secrets: stats.secrets,
            sourceDemo: note,
            lmpFile: verified ? lmpOutPath : null
        });
    }

    const summary = {
        suite: `DoomForge AI v4.0 — Campaign (${maps[0]}..${maps[maps.length - 1]})`,
        category: categoryKey,
        tasMode,
        seedMode,
        mapsCompleted: results.filter(r => r.verified).length,
        totalMaps: maps.length,
        totalBaseTics,
        totalFinalTics,
        totalBaseSec: +(totalBaseTics / 35.0).toFixed(2),
        totalFinalSec: +(totalFinalTics / 35.0).toFixed(2),
        totalSavedTics,
        totalSavedSec: +(totalSavedTics / 35.0).toFixed(2),
        totalKills,
        totalSecrets,
        costCLP: 0,
        results
    };

    fs.writeFileSync(path.join(outDir, 'episode1_summary.json'), JSON.stringify(summary, null, 2));
    if (lastLiveState) {
        fs.writeFileSync(path.join(outDir, 'live_state.json'), JSON.stringify(lastLiveState));
    }

    console.log("\n==============================================================================");
    console.log(` 🏆 CAMPAIGN COMPLETED: ${summary.mapsCompleted}/${summary.totalMaps} maps verified on Chocolate Doom WASM!`);
    console.log(` ⏱️ Total Time: ${summary.totalFinalTics} tics (${summary.totalFinalSec}s) [Base: ${summary.totalBaseTics}t / ${summary.totalBaseSec}s | Shaved: -${summary.totalSavedTics} tics / -${summary.totalSavedSec}s]`);
    console.log(` 💀 Total Kills: ${totalKills} | 🔍 Secrets: ${totalSecrets} | 💰 Runtime API Cost: $0.00`);
    console.log(` 📄 Summary saved to: ${path.join(outDir, 'episode1_summary.json')}`);
    console.log("==============================================================================");

    return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve('./episode1_doom1_runner.mjs')) {
    runDoom1Episode1().catch(err => {
        console.error("[!] Fatal error in DoomForge AI Campaign Runner:", err);
        process.exit(1);
    });
}
