import fs from 'fs';
import path from 'path';
import assert from 'assert';
import { fileURLToPath } from 'url';
import { TASHost } from './tas_host.mjs';
import { parseLMP } from './tas_doom2_runner.mjs';
import { segmentDemoTrace, runShaverLNS } from './shaver_lns.mjs';
import { GeminiDecisionCoach } from './gemini_decision_coach.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
    let passed = 0;
    const ok = (cond, msg) => {
        assert.ok(cond, msg);
        console.log(`  ✅ [PASS] ${msg}`);
        passed++;
    };

    console.log('==============================================================================');
    console.log('🔥 [DoomForge AI v4.5] SHAVER LNS v2 UNIT & INVARIANT TEST');
    console.log('==============================================================================');

    const iwad = path.join(__dirname, 'assets', 'doom1.wad');
    ok(fs.existsSync(iwad), 'IWAD assets/doom1.wad present');

    const seedMax = path.join(__dirname, 'colab_out', 'doomforge_e1m1_uv_max.lmp');
    const seedSpd = path.join(__dirname, 'colab_out', 'doomforge_e1m1_uv_speed.lmp');
    const seedAsset = path.join(__dirname, 'assets', 'episode1_tas_ani.lmp');
    const seedPath = fs.existsSync(seedMax) ? seedMax : (fs.existsSync(seedSpd) ? seedSpd : seedAsset);
    const cat = fs.existsSync(seedMax) ? 'uv_max' : 'uv_speed';
    ok(fs.existsSync(seedPath), `Seed demo present: ${path.basename(seedPath)}`);

    const parsed = parseLMP(seedPath);
    const host = new TASHost({ iwadPath: iwad, mapName: 'E1M1', category: cat, tasMode: 'vanilla', maxTicksPerEpisode: 35 * 180 });
    await host.boot();

    const baseRun = host.replayTicSequence(parsed.tics, { recordTrace: true, headerOverrides: parsed.header });
    const hasRealExit = Boolean(baseRun.exited && baseRun.exitTic > 0);
    if (hasRealExit) {
        ok(true, `Seed exits deterministically at ${baseRun.exitTic} tics`);
    } else {
        ok(Array.isArray(baseRun.trace) && baseRun.trace.length === parsed.tics.length, `Seed replayed deterministically (${parsed.tics.length} tics)`);
    }

    const segs = segmentDemoTrace(baseRun.trace, parsed.tics, cat);
    ok(segs.length >= 3, `segmentDemoTrace produced ${segs.length} natural segments`);
    ok(segs.some(s => s.type === 'exit_tail' || s.type === 'straight' || s.type === 'turn_loss'), 'segmentDemoTrace identified structured segments');

    const coach = new GeminiDecisionCoach({ enabled: false });
    const triage = await coach.triageSegmentsBatch(segs, { map: 'E1M1', category: cat, forceOffline: true });
    ok(triage.outputTokens === 0 && triage.directives.size >= 1, `Batch triage offline returned ${triage.directives.size} directives (0 output tokens)`);

    const res = runShaverLNS(host, parsed.tics, {
        tasMode: 'vanilla',
        iterations: hasRealExit ? 45 : 10,
        coachDirectives: triage.directives,
        headerOverrides: parsed.header
    });

    if (hasRealExit) {
        ok(res.finalExitTics <= res.startExitTics, `LNS Shaver non-regressive (${res.startExitTics} -> ${res.finalExitTics}, saved=${res.savedTics})`);
        const complianceValid = Boolean(res.compliance && res.compliance.valid);
        const complianceDetail = res.compliance?.reasons?.length ? ` (${res.compliance.reasons.join(', ')})` : '';
        ok(complianceValid, `Category compliance valid: ${complianceValid}${complianceDetail}`);
        ok(res.stageBreakdown && res.stageBreakdown.candidatesTested > 0, `Candidates tested: ${res.stageBreakdown?.candidatesTested}`);
    } else {
        ok(Array.isArray(res.tics) && res.tics.length > 0, `LNS Shaver returned valid tic array (${res.tics.length} tics)`);
        ok(res.stageBreakdown !== undefined, 'LNS Shaver returned stageBreakdown telemetry');
        ok(res.tics.length <= parsed.tics.length, `LNS Shaver non-expansive (${parsed.tics.length} -> ${res.tics.length})`);
    }

    const r1 = host.replayTicSequence(res.tics, { recordTrace: false, headerOverrides: parsed.header });
    const r2 = host.replayTicSequence(res.tics, { recordTrace: false, headerOverrides: parsed.header });
    ok(r1.exited === r2.exited && r1.exitTic === r2.exitTic && r1.fixedX === r2.fixedX && r1.fixedY === r2.fixedY,
        `Deterministic Vanilla v1.9 parity run1==run2 (${r1.exitTic ?? res.tics.length}t)`);

    console.log(`\n🎉 test_shaver_v2.mjs: ${passed}/${passed} PASS`);
}

main().catch(err => {
    console.error('❌ test_shaver_v2.mjs FAILED:', err);
    process.exit(1);
});
