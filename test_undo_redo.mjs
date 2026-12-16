import { spawn } from 'child_process';

// Integration test: splice -> undo -> redo against a live server_tas.mjs on a scratch port.
const PORT = 8097;
const base = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server_tas.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const j = async (p, m = 'GET', b) => (await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined })).json();
let failed = 0;
const check = (name, ok) => { console.log(`${ok ? '✅ [PASS]' : '❌ [FAIL]'} ${name}`); if (!ok) failed++; };

try {
    for (let i = 0; i < 60; i++) { try { await j('/api/history'); break; } catch { await sleep(500); } }
    const h0 = await j('/api/history');
    check('history endpoint reachable', h0.ok === true);
    const st = await j('/api/state');
    const s0 = st.state || st;
    const before = JSON.stringify((s0.tics || []).slice(10, 12));
    const sp = await j('/api/splice', 'POST', { ops: [{ op: 'set_range', startTic: 11, endTic: 11, forwardmove: 25, sidemove: 0, angleturn: 0, buttons: 0 }] });
    check('splice ok', sp.ok === true);
    const afterSplice = JSON.stringify((sp.state?.tics || []).slice(10, 12));
    check('undo depth 1 after splice', (sp.state?.history?.undo ?? (await j('/api/history')).undo) === 1);
    const un = await j('/api/undo', 'POST', {});
    check('undo ok', un.ok === true);
    const afterUndo = JSON.stringify((un.state?.tics || []).slice(10, 12));
    check('undo restores original tics', afterUndo === before);
    const re = await j('/api/redo', 'POST', {});
    check('redo ok', re.ok === true);
    check('redo re-applies edit', afterSplice !== '[]' && JSON.stringify((re.state?.tics || []).slice(10, 12)) === afterSplice);
    const empty = await j('/api/redo', 'POST', {});
    check('redo on empty stack reports error', empty.ok === false);
} catch (e) {
    console.log('❌ [FAIL] exception', e.message);
    failed++;
} finally {
    srv.kill();
}
process.exit(failed ? 1 : 0);
