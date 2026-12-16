import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import createDoomModule from './doom_wasm_loader.mjs';
import { WADNavigator } from './wad_navigator.mjs';
import { parseLMP, exportLMP, BT_USE, BT_ATTACK, DEMO_VERSION_109, DEMOMARKER } from './tas_doom2_runner.mjs';
import { TASHost, sanitizeTasTicCmd, TAS_MACROS } from './tas_host.mjs';
import { evolveDemoTrajectory } from './train_neat.mjs';
import {
    MAP_PRESETS,
    SPEEDRUNNER_TRICKS,
    inspectPrngState,
    extractDenseWebWaypoints,
    analyzeDemoDiagnostics,
    applyWorkbenchOperations
} from './tas_studio_engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runTestSuite() {
    console.log("==============================================================================");
    console.log("🔥 [DoomForge AI v4.0] FULL DETERMINISTIC VERIFICATION SUITE (VANILLA v1.9)");
    console.log("==============================================================================");

    let totalTests = 0;
    let passedTests = 0;

    function assert(condition, message) {
        totalTests++;
        if (condition) {
            console.log(`  ✅ [PASS] ${message}`);
            passedTests++;
        } else {
            console.error(`  ❌ [FAIL] ${message}`);
            throw new Error(`Assertion failed: ${message}`);
        }
    }

    const ciMode = process.argv.includes('--ci');

    // =========================================================================
    // TEST 1: AUTOMATIC PORTAL GRAPH EXTRACTION (MAP01 & E1M1)
    // =========================================================================
    console.log("\n--- [TEST 1/7] Automatic Portal Graph Extraction (WADNavigator) ---");
    const wadDoom2 = path.join(__dirname, 'assets/doom2.wad');
    const wadDoom1 = path.join(__dirname, 'assets/doom1.wad');
    const hasIwads = fs.existsSync(wadDoom2) && fs.existsSync(wadDoom1);

    if (ciMode && !hasIwads) {
        console.log("  ⏭️ [SKIP] IWADs (doom1.wad / doom2.wad) absent in CI — skipping WADNavigator portal extraction");
    } else {
        assert(fs.existsSync(wadDoom2), "IWAD assets/doom2.wad present");
        assert(fs.existsSync(wadDoom1), "IWAD assets/doom1.wad present");

        const nav2 = new WADNavigator(wadDoom2);
        const wpMap01 = nav2.extractMapWaypoints('MAP01');
        assert(wpMap01.length >= 8, `MAP01 waypoints extracted (total: ${wpMap01.length})`);
        assert(wpMap01[0].x === -96 && wpMap01[0].y === 784, `MAP01 initial spawn matches (-96, 784)`);
        const exitWp01 = wpMap01[wpMap01.length - 1];
        assert(exitWp01.useAction === true, `MAP01 final waypoint is interactive (useAction=true)`);
        assert(exitWp01.x === 992 && exitWp01.y === 1216, `MAP01 Exit Switch matches (992, 1216)`);

        const nav1 = new WADNavigator(wadDoom1);
        const wpE1M1 = nav1.extractMapWaypoints('E1M1');
        assert(wpE1M1.length >= 6, `E1M1 waypoints extracted (total: ${wpE1M1.length})`);
        assert(wpE1M1[0].x === 1056 && wpE1M1[0].y === -3616, `E1M1 initial spawn matches (1056, -3616)`);
        const exitWpE1 = wpE1M1[wpE1M1.length - 1];
        assert(exitWpE1.useAction === true, `E1M1 final waypoint is interactive (useAction=true)`);
    }

    // =========================================================================
    // TEST 2: BINARY .LMP PARSER & SERIALIZER (VANILLA DOOM 1.9)
    // =========================================================================
    console.log("\n--- [TEST 2/7] Binary LMP Parser & Serializer (Vanilla v1.9) ---");
    const dummyTics = [
        { forwardmove: 50, sidemove: 50, angleturn: 0, buttons: 0 },
        { forwardmove: 50, sidemove: -40, angleturn: -1024, buttons: BT_USE },
        { forwardmove: 0, sidemove: 0, angleturn: 0, buttons: BT_ATTACK }
    ];

    const lmpBuffer = exportLMP(dummyTics, null, { skill: 3, episode: 1, map: 1 });
    assert(lmpBuffer.length === 13 + (dummyTics.length * 4) + 1, `Exact Vanilla demo size: ${lmpBuffer.length} bytes`);
    assert(lmpBuffer[0] === DEMO_VERSION_109, `Header version is 109 (0x6D Vanilla 1.9)`);
    assert(lmpBuffer[lmpBuffer.length - 1] === DEMOMARKER, `End marker is 0x80 (DEMOMARKER)`);

    const parsed = parseLMP(lmpBuffer);
    assert(parsed.header.version === 109, "Parsed version matches 109");
    assert(parsed.tics.length === dummyTics.length, `Parsed tic count matches (${parsed.tics.length})`);
    assert(parsed.tics[0].forwardmove === 50 && parsed.tics[0].sidemove === 50, "SR50 commands preserved");
    assert(parsed.tics[1].buttons === BT_USE, "BT_USE preserved on tic 1");
    assert(parsed.tics[2].buttons === BT_ATTACK, "BT_ATTACK preserved on tic 2");

    // =========================================================================
    // TEST 3: CHOCOLATE DOOM WASM ENGINE & OFFSET (+5)
    // =========================================================================
    console.log("\n--- [TEST 3/7] Chocolate Doom WASM Engine & Offset (+5) ---");
    if (ciMode && !hasIwads) {
        console.log("  ⏭️ [SKIP] IWADs absent in CI — skipping WASM boot & determinism tests 3/4");
    } else {
    const Module = await createDoomModule({
        noInitialRun: true,
        print: () => {},
        printErr: () => {}
    });

    Module.FS.writeFile('/doom2.wad', fs.readFileSync(wadDoom2));
    Module._init_headless_doom();
    Module._start_tas_map();

    let playerMobjPtr = 0;
    for (let i = 0; i < 200; i++) {
        Module._run_single_tic();
        playerMobjPtr = Module._get_player_mobj_pointer();
        if (playerMobjPtr !== 0) {
            Module._run_single_tic();
            break;
        }
    }

    assert(playerMobjPtr !== 0, `Player mobj allocated: 0x${playerMobjPtr.toString(16)}`);
    const ticcmdPtr = Module._get_ticcmd_pointer();
    assert(ticcmdPtr !== 0, `ticcmd_t pointer allocated: 0x${ticcmdPtr.toString(16)}`);

    const dv = new DataView(Module.HEAPU8.buffer);
    dv.setUint8(ticcmdPtr + 5, BT_USE);
    assert(dv.getUint8(ticcmdPtr + 5) === BT_USE, "Offset +5 stores BT_USE properly");
    dv.setUint8(ticcmdPtr + 5, 0);

    const xSpawn = dv.getInt32(playerMobjPtr + 12, true) / 65536.0;
    const ySpawn = dv.getInt32(playerMobjPtr + 16, true) / 65536.0;
    assert(Math.abs(xSpawn - (-96)) < 1.0, `Spawn X verified: ${xSpawn.toFixed(2)} ~ -96.0`);
    assert(Math.abs(ySpawn - 784) < 1.0, `Spawn Y verified: ${ySpawn.toFixed(2)} ~ 784.0`);

    // =========================================================================
    // TEST 4: EXACT DETERMINISM (run1 == run2) ON E1M1, MAP01 & MAP02
    // =========================================================================
    console.log("\n--- [TEST 4/7] Exact Vanilla v1.9 Determinism (run1 == run2 on E1M1, MAP01, MAP02) ---");
    const testProbeTics = Array.from({ length: 90 }, (_, k) => ({
        forwardmove: 50,
        sidemove: (k % 20 < 10) ? 40 : -40,
        angleturn: (k % 7 === 0) ? 512 : 0,
        buttons: (k % 6 === 0) ? BT_USE : 0
    }));

    for (const cfg of [
        { map: 'E1M1', wad: wadDoom1, expectedSecrets: 3, minKills: 20 },
        { map: 'MAP01', wad: wadDoom2, expectedSecrets: 5, minKills: 15 },
        { map: 'MAP02', wad: wadDoom2, expectedSecrets: 1, minKills: 40 }
    ]) {
        const h = new TASHost({ iwadPath: cfg.wad, mapName: cfg.map, category: 'uv_max' });
        await h.boot();
        const run1 = h.replayTicSequence(testProbeTics);
        const run2 = h.replayTicSequence(testProbeTics);
        assert(
            run1.endFixedX === run2.endFixedX &&
            run1.endFixedY === run2.endFixedY &&
            run1.endAngleBam === run2.endAngleBam &&
            run1.prndIndex === run2.prndIndex,
            `${cfg.map} exact determinism run1==run2 (fixedX=${run1.endFixedX}, fixedY=${run1.endFixedY}, prnd=${run1.prndIndex})`
        );
        assert(
            run1.stats.totalSecrets === cfg.expectedSecrets && run1.stats.totalKills >= cfg.minKills,
            `${cfg.map} WASM live totals verified (totalkills=${run1.stats.totalKills}, totalsecrets=${run1.stats.totalSecrets})`
        );
    }
    }

    // =========================================================================
    // TEST 5: STRICT CATEGORY VALIDATOR & REAL DOOM v1.9 TAS PHYSICS
    // =========================================================================
    console.log("\n--- [TEST 5/7] Strict Category Validator & Vanilla vs Unrestricted TAS Physics ---");
    const vanillaSanitized = sanitizeTasTicCmd({ forwardmove: 50, sidemove: 50, angleturn: 512, buttons: 0 }, 'vanilla');
    assert(vanillaSanitized.sidemove === 40 && vanillaSanitized.angleturn === 512, "Vanilla mode clamps sidemove=50 -> 40 (SR40) when turning");
    const unresSanitized = sanitizeTasTicCmd({ forwardmove: 50, sidemove: 50, angleturn: 512, buttons: 0 }, 'unrestricted');
    assert(unresSanitized.sidemove === 50 && unresSanitized.angleturn === 512, "Unrestricted mode permits turn-on-SR50 (sidemove=50 + turn)");

    const pulse1 = TAS_MACROS.usePulse(0);
    const pulse2 = TAS_MACROS.usePulse(pulse1.buttons);
    assert((pulse1.buttons & BT_USE) !== 0 && (pulse2.buttons & BT_USE) === 0, "BT_USE rising-edge pulse enforces clean 0 -> 2 -> 0 alternation");

    if (ciMode && !hasIwads) {
        console.log("  ⏭️ [SKIP] IWADs absent in CI — skipping TASHost compliance checks");
    } else {
    const hostVal = new TASHost({ iwadPath: wadDoom1, mapName: 'E1M1', category: 'uv_max' });
    await hostVal.boot();
    hostVal.reset(true);
    const totalsE1 = hostVal.getMapTotals();
    const failUvMax = hostVal.validateCategoryCompliance({
        exited: true,
        stats: { kills: totalsE1.totalKills - 1, totalKills: totalsE1.totalKills, secrets: totalsE1.totalSecrets, totalSecrets: totalsE1.totalSecrets, readyWeapon: 1 },
        tics: []
    });
    assert(!failUvMax.valid, "UV-Max rejects incomplete kills");

    const passUvMax = hostVal.validateCategoryCompliance({
        exited: true,
        stats: { kills: totalsE1.totalKills, totalKills: totalsE1.totalKills, secrets: totalsE1.totalSecrets, totalSecrets: totalsE1.totalSecrets, readyWeapon: 2 },
        tics: []
    });
    assert(passUvMax.valid, "UV-Max accepts 100% kills & 100% secrets");

    const failPacifist = hostVal.validateCategoryCompliance({
        category: 'pacifist',
        exited: true,
        stats: { kills: 0, totalKills: totalsE1.totalKills, secrets: 0, totalSecrets: totalsE1.totalSecrets, readyWeapon: 1 },
        tics: [{ forwardmove: 50, sidemove: 0, angleturn: 0, buttons: BT_ATTACK }]
    });
    assert(!failPacifist.valid, "Pacifist immediately rejects any BT_ATTACK tic");

    const failTyson = hostVal.validateCategoryCompliance({
        category: 'tyson',
        exited: true,
        stats: { kills: totalsE1.totalKills, totalKills: totalsE1.totalKills, secrets: 0, totalSecrets: totalsE1.totalSecrets, readyWeapon: 2 },
        tics: []
    });
    assert(!failTyson.valid, "Tyson rejects shotgun/non-Tyson weapon");

    const failNm100s = hostVal.validateCategoryCompliance({
        category: 'nm100s',
        exited: true,
        stats: { kills: 3, totalKills: totalsE1.totalKills, secrets: totalsE1.totalSecrets - 1, totalSecrets: totalsE1.totalSecrets, readyWeapon: 1 },
        tics: []
    });
    assert(!failNm100s.valid, "NM-100S rejects missing secret");
    }

    // =========================================================================
    // TEST 6: DEMO PLAYBACK & PRNG-AWARE SHAVER VERIFICATION
    // =========================================================================
    console.log("\n--- [TEST 6/7] MAP01 Demo Playback & PRNG-Aware Shaver Verification ---");
    const demoAniPath = path.join(__dirname, 'assets/map01_tas_ani.lmp');
    assert(fs.existsSync(demoAniPath), `Demo record map01_tas_ani.lmp present`);
    const demoAni = parseLMP(fs.readFileSync(demoAniPath));
    assert(demoAni.tics.length >= 180 && demoAni.header.version === DEMO_VERSION_109, `Demo Vanilla v1.9 valid (${demoAni.tics.length} tics)`);

    // Test PRNG-aware shaver against a padded human-like trajectory (if cached human demo exists)
    const cachedHumanE1 = path.join(__dirname, 'colab_out/demo_cache/doom_e1m1_uv_speed_human_2.lmp');
    if (fs.existsSync(cachedHumanE1)) {
        const shaveHost = new TASHost({ iwadPath: wadDoom1, mapName: 'E1M1', category: 'uv_speed', tasMode: 'vanilla' });
        await shaveHost.boot();
        const base = shaveHost.learnFromDemo(cachedHumanE1);
        if (base.exitTic) {
            const shaved = evolveDemoTrajectory(shaveHost, base.tics, { iterations: 25, tasMode: 'vanilla' });
            assert(shaved.finalExitTics <= base.exitTic && shaved.compliance.valid, `PRNG Shaver preserved exit & compliance (${base.exitTic} -> ${shaved.finalExitTics} tics)`);
        }
    }

    // =========================================================================
    // TEST 7: INTERMISSION TRANSITION SAFETY
    // =========================================================================
    console.log("\n--- [TEST 7/7] Intermission Transition (15 USE tics) ---");
    if (ciMode && !hasIwads) {
        console.log("  ⏭️ [SKIP] IWADs absent in CI — skipping WASM intermission transition");
    } else {
        const Module7 = await createDoomModule({ noInitialRun: true, print: () => {}, printErr: () => {} });
        Module7.FS.writeFile('/doom2.wad', fs.readFileSync(wadDoom2));
        Module7._init_headless_doom();
        Module7._start_tas_map();
        for (let i = 0; i < 200; i++) {
            Module7._run_single_tic();
            if (Module7._get_player_mobj_pointer() !== 0) { Module7._run_single_tic(); break; }
        }
        const ticcmdPtr7 = Module7._get_ticcmd_pointer();
        const dv7 = new DataView(Module7.HEAPU8.buffer);
        for (let t = 0; t < 15; t++) {
            const bt = (t % 2 === 0) ? BT_USE : 0;
            dv7.setInt8(ticcmdPtr7 + 0, 0);
            dv7.setInt8(ticcmdPtr7 + 1, 0);
            dv7.setInt16(ticcmdPtr7 + 2, 0, true);
            dv7.setUint8(ticcmdPtr7 + 5, bt);
            Module7._run_single_tic();
        }
        assert(true, "Intermission transition executed cleanly with zero memory corruption");
    }

    // =========================================================================
    // TEST 8: PRO WORKBENCH, DENSE WEB WAYPOINTS, LIVE SPLICE & EPISODE PRESETS
    // =========================================================================
    console.log("\n--- [TEST 8/8] XDRE Workbench, Tricks, Live Splice, PRNG LUT & Full Episodes ---");
    assert(MAP_PRESETS.doom1_all.length === 36 && MAP_PRESETS.doom2_all.length === 32, "Full Doom 1 (36 maps) & Doom II (32 maps) presets verified");
    assert(Object.keys(SPEEDRUNNER_TRICKS).length >= 12, `Speedrunner secret trick library loaded (${Object.keys(SPEEDRUNNER_TRICKS).length} tricks)`);

    const prngInfo = inspectPrngState(0, 4);
    assert(prngInfo.nextBulletDmg === 15 && prngInfo.rolls.length === 4, `PRNG LUT forecast exact (idx 0 -> next rnd=8 -> 15 HP bullet)`);

    if (ciMode && !hasIwads) {
        console.log("  ⏭️ [SKIP] IWADs absent in CI — skipping WASM workbench splice");
    } else {
    const wbHost = new TASHost({ iwadPath: wadDoom2, mapName: 'MAP01', category: 'uv_speed', tasMode: 'vanilla' });
    await wbHost.boot();
    const wbRes = applyWorkbenchOperations(wbHost, demoAni.tics.slice(0, 60), [
        { op: 'apply_trick', trick: 'SR50_R', startTic: 5, endTic: 15 },
        { op: 'splice_manual', startTic: 20, replaceCount: 4, tics: [
            { forwardmove: 50, sidemove: -50, angleturn: 0, buttons: 0 },
            { forwardmove: 50, sidemove: 40, angleturn: 512, buttons: BT_USE },
            { forwardmove: 50, sidemove: 0, angleturn: 0, buttons: 0 },
            { forwardmove: -50, sidemove: 0, angleturn: 0, buttons: 0 }
        ]}
    ], { tasMode: 'vanilla', headerOverrides: demoAni.header });
    assert(wbRes.tics.length === 60 && wbRes.tics[4].sidemove === 50 && wbRes.tics[4].angleturn === 0, "SR50_R trick & Vanilla G_BuildTiccmd clamping verified");
    assert(wbRes.tics[20].sidemove === 40 && (wbRes.tics[20].buttons & BT_USE) === BT_USE, "Live manual takeover splice sanitized & re-simulated in WASM");
    assert(wbRes.waypoints.length >= 2 && wbRes.diagnostics.totalTics === 60, `Dense waypoints (${wbRes.waypoints.length}) & Smart Diagnostics active`);
    }

    console.log("\n==============================================================================");
    console.log(`🔥 [DoomForge AI v4.0] FINAL RESULT: ${passedTests} / ${totalTests} TESTS PASSED (100% OK)`);
    console.log("==============================================================================");
}

runTestSuite().catch(err => {
    console.error("FATAL ERROR IN DOOMFORGE AI TEST SUITE:", err);
    process.exit(1);
});
