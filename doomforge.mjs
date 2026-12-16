#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { TASHost, SPEEDRUN_CATEGORIES } from './tas_host.mjs';
import { evolveDemoTrajectory, evolveDemoTrajectoryWithCoach, runTraining } from './train_neat.mjs';
import { loadGeminiEnvSilently, getCoachStatus } from './gemini_decision_coach.mjs';
import { listAvailableSeeds, buildAutoTasSeed } from './tas_seed_builder.mjs';
import { runDoom1Episode1 } from './episode1_doom1_runner.mjs';
import { exportLMP, parseLMP } from './tas_doom2_runner.mjs';
import {
    resolveWadFile,
    applyWorkbenchOperations,
    analyzeDemoDiagnostics,
    extractDenseWebWaypoints,
    inspectPrngState,
    SPEEDRUNNER_TRICKS
} from './tas_studio_engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getOpt(args, name, fallback = '') {
    const hit = args.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : fallback;
}

function printHelp() {
    console.log(`
==============================================================================
 🔥 DoomForge AI v4.0 — Deterministic Vanilla Doom v1.9 TAS & NEAT Engine
==============================================================================
Usage:
  node doomforge.mjs <command> [options]

Commands:
  shave      Optimize a human/DSDA demo with PRNG-aware Multi-Stage Shaver
             Options: --map=E1M1 --wad=doom --category=uv_speed --tas-mode=vanilla|unrestricted
                      --demo-file=<path.lmp> --iters=60 --out=<out.lmp>
  edit-tics  Interactive XDRE-style WASM tic editor, trick injector & micro-bruteforcer
             Options: --payload=<edit_job.json> (or --map=E1M1 --trick=SR50_R --start=20 --end=60)
  train      Run NEAT + RLfD + Shaver training loop
             Options: --map=MAP01 --category=uv_speed --mode=hybrid|neat|evolve_demo
                      --tas-mode=vanilla|unrestricted --gens=18 --pop=24 --no-gemini
  campaign   Optimize full episodes (Ep 1-4: E*M1..M9, Doom II Ep 1-3 / MAP01..MAP32)
             Options: --episode=1..4 | --maps=MAP01..MAP11 --category=uv_speed
                      --tas-mode=vanilla|unrestricted --seed=human|best --iters=50
  harvest    Download & validate Vanilla Doom v1.9 demos from DSDA (Doom 1/2, Plutonia, TNT, etc.)
             Options: --wad=plutonia --map=MAP01 --category=uv_max --human --add-wad=<slug>
  verify     Verify deterministic run1==run2, PRNG forecast & diagnostics of any .lmp
             Options: --map=E1M1 --category=uv_speed --demo-file=<path.lmp>
  seeds      List all ready-to-use .lmp TAS seeds in ./assets
  build-tas  Auto-build a Vanilla v1.9 TAS seed from scratch (WADNavigator + SR50 + gemini-decision-1)
             Options: --map=E1M1 --category=nomo --coach=decision|local --no-shave --out=<out.lmp>
  applet     Launch native Tkinter desktop TAS Studio (XDRE table + Live Manual Takeover)
  web        Launch 3D Web Studio server on http://127.0.0.1:8080
  test       Run full automated verification suite

Supported Categories:
  ${Object.keys(SPEEDRUN_CATEGORIES).filter(k => !['any_pct', 'nightmare'].includes(k)).join(', ')}
Built-in Speedrunner Tricks:
  ${Object.keys(SPEEDRUNNER_TRICKS).join(', ')}
==============================================================================
`.trim());
}

function writeLiveStateSnapshot(outDir, payload) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'live_state.json'), JSON.stringify(payload));
}

async function cmdShave(restArgs) {
    loadGeminiEnvSilently();
    let demoFile = getOpt(restArgs, 'demo-file', '') || getOpt(restArgs, 'lmp', '');
    const wadSlug = getOpt(restArgs, 'wad', '');
    let mapOpt = getOpt(restArgs, 'map', '');
    let catOpt = getOpt(restArgs, 'category', '');
    if (demoFile && fs.existsSync(demoFile) && (!mapOpt || !catOpt)) {
        const hdr = parseLMP(demoFile).header;
        if (!mapOpt) {
            const w = wadSlug.toLowerCase();
            mapOpt = (!w.includes('doom2') && !w.includes('plutonia') && !w.includes('tnt') && hdr.episode >= 1 && hdr.episode <= 5 && hdr.map >= 1 && hdr.map <= 9)
                ? `E${hdr.episode}M${hdr.map}`
                : `MAP${String(hdr.map || 1).padStart(2, '0')}`;
        }
        if (!catOpt) {
            catOpt = hdr.nomonsters ? 'nomo' : (hdr.skill === 4 ? 'nm_speed' : 'uv_speed');
        }
    }
    const mapName = (mapOpt || 'E1M1').toUpperCase();
    const category = (catOpt || 'uv_speed').toLowerCase().replace(/[\s-]+/g, '_');
    const tasMode = (getOpt(restArgs, 'tas-mode', 'vanilla')).toLowerCase() === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const coachMode = (getOpt(restArgs, 'coach', 'local')).toLowerCase();
    const iters = parseInt(getOpt(restArgs, 'iters', '60'), 10);
    const iwad = path.resolve(getOpt(restArgs, 'iwad', resolveWadFile(wadSlug, mapName)));
    const outDir = path.resolve(getOpt(restArgs, 'out-dir', path.join(__dirname, 'colab_out')));
    fs.mkdirSync(outDir, { recursive: true });

    const host = new TASHost({ iwadPath: iwad, mapName, category, tasMode, maxTicksPerEpisode: 35 * 300 });
    await host.boot();

    let chosenMeta = null;
    if (!demoFile) {
        const pyArgs = [path.join(__dirname, 'dsda_harvester.py'), `--map=${mapName}`, `--category=${category}`, '--candidates=5', '--human'];
        if (wadSlug) pyArgs.push(`--wad=${wadSlug}`);
        const rawOut = execFileSync('python', pyArgs, { encoding: 'utf8', timeout: 30000 });
        const cands = JSON.parse(rawOut);
        const list = Array.isArray(cands) ? cands : [cands];
        for (const c of list) {
            if (!c?.lmpPath || !fs.existsSync(c.lmpPath)) continue;
            const trial = host.learnFromDemo(c.lmpPath, 72.0);
            if (trial.exitTic && trial.header.map === host.mapNum) {
                demoFile = c.lmpPath;
                chosenMeta = c;
                break;
            }
        }
    }

    if (!demoFile || !fs.existsSync(demoFile)) {
        throw new Error(`Demo file not found for ${mapName} [${category}]`);
    }

    const base = host.learnFromDemo(demoFile, 72.0);
    if (!base.exitTic) {
        throw new Error(`Seed demo ${path.basename(demoFile)} did not reach exit on ${mapName} (tics=${base.totalDemoTics}).`);
    }

    console.log(`🔥 [DoomForge AI :: Shaver] Seed=${path.basename(demoFile)} | Map=${mapName} | Cat=${category} | Mode=${tasMode} | Coach=${coachMode}`);
    console.log(`   Baseline Exit: ${base.exitTic} tics (${(base.exitTic / 35).toFixed(2)}s) | Kills=${base.finalStats.kills}/${base.finalStats.totalKills} | Secrets=${base.finalStats.secrets}/${base.finalStats.totalSecrets}`);

    const shaved = (coachMode === 'decision' || coachMode === 'gemini')
        ? await evolveDemoTrajectoryWithCoach(host, base.tics, { iterations: iters, tasMode, coachMode })
        : evolveDemoTrajectory(host, base.tics, { iterations: iters, tasMode });
    const outPath = path.resolve(getOpt(restArgs, 'out', path.join(outDir, `doomforge_shaved_${mapName.toLowerCase()}_${category}_${tasMode}.lmp`)));

    const lmpBuf = exportLMP(shaved.tics, outPath, {
        skill: base.header.skill,
        episode: host.episode,
        map: host.mapNum,
        respawn: base.header.respawn,
        fast: base.header.fast,
        nomonsters: base.header.nomonsters
    });

    const verify1 = host.learnFromDemo(lmpBuf, 68.0);
    const verify2 = host.learnFromDemo(lmpBuf, 68.0);
    const deterministic = verify1.exitTic === verify2.exitTic &&
        verify1.finalStats.prndIndex === verify2.finalStats.prndIndex &&
        verify1.finalStats.kills === verify2.finalStats.kills;

    const fullTraceRun = host.replayTicSequence(shaved.tics, { recordTrace: true, headerOverrides: base.header });
    const trace = fullTraceRun.trace || shaved.telemetry || [];
    const denseWps = extractDenseWebWaypoints(trace, { sampleUnits: 68.0 });
    const diagnostics = analyzeDemoDiagnostics(trace, tasMode);

    writeLiveStateSnapshot(outDir, {
        trainer: 'DoomForge AI v4.0',
        map: mapName,
        wad: wadSlug || (host.isDoom2 ? 'doom2' : 'doom'),
        category,
        tasMode,
        mode: 'shave',
        iwad,
        fastestExitTicks: shaved.finalExitTics,
        fastestExitSec: +(shaved.finalExitTics / 35.0).toFixed(2),
        baseExitTicks: shaved.startExitTics,
        savedTics: shaved.savedTics,
        lmpFile: outPath,
        demoHeader: base.header,
        demoRef: chosenMeta,
        stats: shaved.stats,
        diagnostics,
        waypoints: denseWps.length >= 2 ? denseWps : host.waypoints,
        doors: host.doors,
        linedefs: (host.geometry?.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]),
        baseTrajectory: base.trajectory || [],
        rawTics: shaved.tics,
        tics: trace,
        coachCalls: shaved.coachReport?.totalCalls || 0,
        coachInputTokens: shaved.coachReport?.inputTokens || 0,
        coachStatus: getCoachStatus(),
        coachReport: shaved.coachReport || null
    });

    console.log(`🏆 [DoomForge AI :: Result] ${shaved.startExitTics} -> ${shaved.finalExitTics} tics (Shaved: -${shaved.savedTics} tics / -${(shaved.savedTics / 35).toFixed(2)}s)`);
    console.log(`   Breakdown: tail=-${shaved.stageBreakdown.tailSaved}t | splice=-${shaved.stageBreakdown.spliceSaved}t | polish=-${shaved.stageBreakdown.polishSaved}t | prngLocked=${shaved.stageBreakdown.prngLockedWindows || 0} | skipped=${shaved.stageBreakdown.skippedWindows || 0}`);
    if (shaved.coachReport?.enabled) {
        console.log(`   🧠 Decision Coach (${shaved.coachReport.source}): windows=${shaved.coachReport.evaluatedWindows} | live=${shaved.coachReport.liveCalls} | fallback=${shaved.coachReport.fallbackCalls} | inTokens=${shaved.coachReport.inputTokens} | outTokens=0 | PRNG-locked=${shaved.coachReport.prngLockedCount}`);
    }
    console.log(`   Verified v1.9 LMP: ${outPath} (${lmpBuf.length} bytes) | Deterministic=${deterministic} | CategoryValid=${shaved.compliance.valid} | Waypoints=${denseWps.length}`);
}

async function cmdEditTics(restArgs) {
    const payloadPath = getOpt(restArgs, 'payload', '');
    const outDir = path.resolve(getOpt(restArgs, 'out-dir', path.join(__dirname, 'colab_out')));
    fs.mkdirSync(outDir, { recursive: true });

    let job = {};
    if (payloadPath && fs.existsSync(payloadPath)) {
        job = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
    } else {
        const trick = getOpt(restArgs, 'trick', '');
        const startTic = parseInt(getOpt(restArgs, 'start', '1'), 10);
        const endTic = parseInt(getOpt(restArgs, 'end', String(startTic + 10)), 10);
        job = {
            map: getOpt(restArgs, 'map', 'E1M1'),
            wad: getOpt(restArgs, 'wad', ''),
            category: getOpt(restArgs, 'category', 'uv_speed'),
            tasMode: getOpt(restArgs, 'tas-mode', 'vanilla'),
            demoFile: getOpt(restArgs, 'demo-file', ''),
            ops: trick ? [{ op: 'apply_trick', trick, startTic, endTic }] : []
        };
    }

    const mapName = (job.map || 'E1M1').toUpperCase();
    const category = (job.category || 'uv_speed').toLowerCase();
    const tasMode = (job.tasMode || 'vanilla') === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const iwad = path.resolve(job.iwad || resolveWadFile(job.wad || '', mapName));

    const host = new TASHost({ iwadPath: iwad, mapName, category, tasMode, maxTicksPerEpisode: 35 * 300 });
    await host.boot();

    let inputTics = job.tics;
    let demoHeader = job.demoHeader || null;
    if (!Array.isArray(inputTics) || inputTics.length === 0) {
        const statePath = path.join(outDir, 'live_state.json');
        if (job.demoFile && fs.existsSync(job.demoFile)) {
            const parsed = parseLMP(job.demoFile);
            inputTics = parsed.tics;
            demoHeader = parsed.header;
        } else if (fs.existsSync(statePath)) {
            const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
            inputTics = st.rawTics || (st.tics || []).map(t => ({
                forwardmove: t.forwardmove || 0,
                sidemove: t.sidemove || 0,
                angleturn: t.angleturn || 0,
                buttons: t.buttons || 0
            }));
            demoHeader = st.demoHeader || null;
        } else {
            const fallbackLmp = path.join(__dirname, 'assets', 'map01_tas_ani.lmp');
            const parsed = parseLMP(fallbackLmp);
            inputTics = parsed.tics;
            demoHeader = parsed.header;
        }
    }

    const res = applyWorkbenchOperations(host, inputTics, job.ops || [], {
        tasMode,
        headerOverrides: demoHeader
    });

    const outLmp = path.resolve(job.outLmp || path.join(outDir, `doomforge_workbench_${mapName.toLowerCase()}_${category}.lmp`));
    exportLMP(res.tics, outLmp, {
        skill: demoHeader?.skill ?? host.skill,
        episode: host.episode,
        map: host.mapNum,
        respawn: demoHeader?.respawn ?? (host.category.respawn ? 1 : 0),
        fast: demoHeader?.fast ?? (host.category.fast ? 1 : 0),
        nomonsters: demoHeader?.nomonsters ?? (host.category.nomonsters ? 1 : 0)
    });

    const stateFile = path.join(outDir, 'live_state.json');
    let prev = {};
    if (fs.existsSync(stateFile)) {
        try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    }

    const nextState = {
        ...prev,
        trainer: 'DoomForge AI v4.0 // TAS Workbench',
        map: mapName,
        category,
        tasMode,
        mode: 'workbench_manual',
        iwad,
        fastestExitTicks: res.exitTic || prev.fastestExitTicks || null,
        fastestExitSec: res.exitTic ? +(res.exitTic / 35.0).toFixed(2) : (prev.fastestExitSec || null),
        lmpFile: outLmp,
        demoHeader,
        stats: res.stats,
        prng: res.prng,
        diagnostics: res.diagnostics,
        waypoints: res.waypoints.length >= 2 ? res.waypoints : (prev.waypoints || host.waypoints),
        doors: host.doors,
        linedefs: (host.geometry?.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]),
        rawTics: res.tics,
        tics: res.trace
    };
    writeLiveStateSnapshot(outDir, nextState);

    console.log(JSON.stringify({
        ok: true,
        map: mapName,
        category,
        tasMode,
        totalTics: res.tics.length,
        exited: res.exited,
        exitTic: res.exitTic,
        compliance: res.compliance,
        prng: res.prng,
        diagnostics: res.diagnostics,
        waypointCount: nextState.waypoints.length,
        outLmp
    }));
}

async function cmdVerify(restArgs) {
    const mapName = (getOpt(restArgs, 'map', 'E1M1')).toUpperCase();
    const category = (getOpt(restArgs, 'category', 'uv_speed')).toLowerCase();
    const demoFile = path.resolve(getOpt(restArgs, 'demo-file', path.join(__dirname, 'assets', 'map01_tas_ani.lmp')));
    const iwad = path.resolve(getOpt(restArgs, 'iwad', resolveWadFile('', mapName)));

    const host = new TASHost({ iwadPath: iwad, mapName, category });
    await host.boot();

    const parsed = host.learnFromDemo(demoFile, 68.0);
    const r1 = host.replayTicSequence(parsed.tics, { headerOverrides: parsed.header, recordTrace: true });
    const r2 = host.replayTicSequence(parsed.tics, { headerOverrides: parsed.header });

    const exactMatch = r1.endFixedX === r2.endFixedX &&
        r1.endFixedY === r2.endFixedY &&
        r1.endAngleBam === r2.endAngleBam &&
        r1.prndIndex === r2.prndIndex &&
        r1.exitTic === r2.exitTic;

    console.log(JSON.stringify({
        tool: 'DoomForge AI v4.0',
        demo: path.basename(demoFile),
        map: mapName,
        category,
        deterministic: exactMatch,
        exited: r1.exited,
        exitTic: r1.exitTic,
        endPos: { x: +r1.endX.toFixed(4), y: +r1.endY.toFixed(4) },
        prndIndex: r1.prndIndex,
        prngForecast: inspectPrngState(r1.prndIndex, 4),
        diagnostics: analyzeDemoDiagnostics(r1.trace || [], 'vanilla'),
        stats: r1.stats,
        categoryCompliance: r1.compliance
    }, null, 2));

    if (!exactMatch) process.exit(1);
}

async function main() {
    const argv = process.argv.slice(2);
    const cmd = (argv[0] && !argv[0].startsWith('--')) ? argv[0].toLowerCase() : 'help';
    const rest = (argv[0] && !argv[0].startsWith('--')) ? argv.slice(1) : argv;

    if (cmd === 'help' || argv.includes('--help') || argv.includes('-h')) {
        printHelp();
        return;
    }

    if (cmd === 'shave') {
        await cmdShave(rest);
    } else if (cmd === 'edit-tics') {
        await cmdEditTics(rest);
    } else if (cmd === 'train') {
        await runTraining();
    } else if (cmd === 'campaign' || cmd === 'episode') {
        await runDoom1Episode1();
    } else if (cmd === 'verify') {
        await cmdVerify(rest);
    } else if (cmd === 'seeds') {
        const seeds = listAvailableSeeds();
        console.log(JSON.stringify({ ok: true, count: seeds.length, seeds }, null, 2));
    } else if (cmd === 'build-tas') {
        loadGeminiEnvSilently();
        const mapName = getOpt(rest, 'map', 'E1M1').toUpperCase();
        const category = getOpt(rest, 'category', 'nomo').toLowerCase();
        const coachMode = getOpt(rest, 'coach', 'decision').toLowerCase();
        const tasMode = getOpt(rest, 'tas-mode', 'vanilla').toLowerCase();
        const wad = getOpt(rest, 'wad', '');
        const noShave = rest.includes('--no-shave');
        const outPath = getOpt(rest, 'out', path.join(__dirname, 'assets', `auto_seed_${mapName.toLowerCase()}_${category}.lmp`));
        const res = await buildAutoTasSeed({
            mapName,
            category,
            coachMode,
            tasMode,
            wad,
            shave: !noShave,
            outPath
        });
        console.log(JSON.stringify(res, null, 2));
    } else if (cmd === 'harvest') {
        const out = execFileSync('python', [path.join(__dirname, 'dsda_harvester.py'), ...rest], { encoding: 'utf8', stdio: 'inherit' });
        if (out) console.log(out);
    } else if (cmd === 'applet') {
        const appletScript = 'doomforge_applet.py';
        const child = spawn('python', [path.join(__dirname, appletScript), ...rest], { stdio: 'inherit' });
        child.on('exit', code => process.exit(code ?? 0));
    } else if (cmd === 'web') {
        await import('./server_tas.mjs');
    } else if (cmd === 'test') {
        await import('./test_suite_all.mjs');
    } else {
        console.error(`[DoomForge AI] Unknown subcommand: ${cmd}`);
        printHelp();
        process.exit(1);
    }
}

main().catch(err => {
    console.error('[DoomForge AI] Fatal error:', err.message || err);
    process.exit(1);
});
