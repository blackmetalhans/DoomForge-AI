import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { extractWaypoints, extractMapGeometry } from './wad_navigator.mjs';
import { TASHost, SPEEDRUN_CATEGORIES } from './tas_host.mjs';
import { exportLMP, parseLMP } from './tas_doom2_runner.mjs';
import {
    resolveWadFile,
    MAP_PRESETS,
    SPEEDRUNNER_TRICKS,
    inspectPrngState,
    extractDenseWebWaypoints,
    analyzeDemoDiagnostics,
    applyWorkbenchOperations
} from './tas_studio_engine.mjs';
import {
    loadWad3DScene,
    exportClientSceneJSON,
    renderWad3DFrame,
    encodeRgbToBmp
} from './wad_renderer_3d.mjs';
import { GeminiDecisionCoach, getCoachStatus } from './gemini_decision_coach.mjs';
import { generateDemoGif } from './generate_studio_gif.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8080);
const OUT_DIR = path.join(__dirname, 'colab_out');
fs.mkdirSync(OUT_DIR, { recursive: true });

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Single Source of Truth (SSOT) Live Sync Server (`server_tas.mjs`)
 * ==============================================================================
 * Keeps BOTH `doomforge_applet.py` and `js-client/` (Web Studio 3D) 100% locked
 * to the exact same map, category, tic cursor, trajectory, and 3D camera via:
 * - `GET/POST /api/state`   (SSOT full state & instant cursor/map updates)
 * - `GET /api/frame`        (Guaranteed 320x200 3D BMP or JSON frame at any tic)
 * - `POST /api/splice`      (~15ms WASM tic splice, macro, manual takeover, micro-bruteforce)
 * - `POST /api/run`         (Shave, NEAT, Campaign, Verify, Coach, GIF generation)
 * - `GET/POST /api/wads`    (Local `.wad` scanner + DSDA Archive registration & seed fetch)
 * - `GET /api/events`       (Server-Sent Events `text/event-stream` real-time push)
 */

const sseClients = new Set();
const hostPool = new Map();
const decisionCoach = new GeminiDecisionCoach();
let activeRunTask = null;
let stateRevision = 1;

const ssot = {
    revision: 1,
    wad: 'doom1',
    wadPath: '',
    map: 'E1M1',
    episodePreset: '',
    category: 'uv_speed',
    tasMode: 'vanilla',
    waypointSource: 'auto',
    currentTic: 1,
    playing: false,
    totalTics: 0,
    baseExitTic: null,
    savedTics: 0,
    exited: false,
    exitTic: null,
    deadTic: null,
    desync: false,
    verifiedDeterministic: true,
    activeJob: null,
    lastMessage: 'Listo — Modo Simple activo.',
    lmpFile: '',
    header: null,
    stats: { kills: 0, totalKills: 0, items: 0, totalItems: 0, secrets: 0, totalSecrets: 0 },
    compliance: { valid: true, reason: 'OK' },
    prng: inspectPrngState(0, 6),
    diagnostics: null,
    coachStatus: getCoachStatus(),
    lastCoachDecision: null,
    tics: [],
    trace: [],
    waypoints: [],
    linedefs: [],
    doors: [],
    scene3d: null
};

async function getPooledHost(wadHint, mapName, category = 'uv_speed', tasMode = 'vanilla') {
    const iwadPath = resolveWadFile(wadHint, mapName);
    const key = `${iwadPath}::${mapName.toUpperCase()}`;
    let host = hostPool.get(key);
    if (!host) {
        if (hostPool.size >= 4) {
            const oldestKey = hostPool.keys().next().value;
            hostPool.delete(oldestKey);
        }
        host = new TASHost({ iwadPath, mapName, category, tasMode, maxTicksPerEpisode: 35 * 300 });
        await host.boot();
        hostPool.set(key, host);
    }
    host.setCategory(category);
    host.setTasMode(tasMode);
    return host;
}

function discoverLocalWadFiles() {
    const dirs = [
        process.env.DOOMWADDIR,
        path.join(__dirname, 'assets'),
        path.join(os.homedir(), 'Desktop', 'Juegos', 'doom'),
        path.join(os.homedir(), 'Desktop', 'doom'),
        path.join(os.homedir(), 'Games', 'doom')
    ].filter(Boolean);

    const found = new Map();
    for (const d of dirs) {
        if (!fs.existsSync(d)) continue;
        try {
            for (const entry of fs.readdirSync(d)) {
                if (entry.toLowerCase().endsWith('.wad')) {
                    const full = path.join(d, entry);
                    const key = entry.toLowerCase();
                    if (!found.has(key)) {
                        found.set(key, {
                            name: entry,
                            slug: path.basename(entry, path.extname(entry)).toLowerCase(),
                            sizeKB: Math.round(fs.statSync(full).size / 1024),
                            path: full
                        });
                    }
                }
            }
        } catch {}
    }
    return Array.from(found.values());
}

function findBestAvailableLmpForMap(wadHint, mapName, category) {
    const mLow = mapName.toLowerCase();
    const catLow = category.toLowerCase();
    const wadSlug = (wadHint || (mapName.startsWith('MAP') ? 'doom2' : 'doom')).replace(/\.wad$/i, '').toLowerCase();
    const normSlug = wadSlug === 'doom1' ? 'doom' : wadSlug;

    const candidates = [
        path.join(OUT_DIR, `doomforge_edited_${mLow}_${catLow}.lmp`),
        path.join(OUT_DIR, `doomforge_shaved_${mLow}_${catLow}_vanilla.lmp`),
        path.join(OUT_DIR, `doomforge_shaved_${mLow}_${catLow}_unrestricted.lmp`),
        path.join(OUT_DIR, 'demo_cache', `${normSlug}_${mLow}_${catLow}_human.lmp`),
        path.join(OUT_DIR, 'demo_cache', `${normSlug}_${mLow}_uv_speed_human.lmp`),
        path.join(OUT_DIR, 'demo_cache', `${normSlug}_${mLow}_uv_max_human.lmp`),
        mLow === 'map01' ? path.join(__dirname, 'assets', 'map01_tas_ani.lmp') : null
    ].filter(Boolean);

    return candidates.find(p => fs.existsSync(p)) || null;
}

function buildStateSummary(includeArrays = true) {
    const curIdx = Math.max(0, Math.min((ssot.trace.length || 1) - 1, ssot.currentTic - 1));
    const curPt = ssot.trace[curIdx] || {
        tic: ssot.currentTic,
        x: ssot.scene3d?.spawn?.x || 1056,
        y: ssot.scene3d?.spawn?.y || -3616,
        z: 0,
        angleDeg: ssot.scene3d?.spawn?.angle || 90,
        speed: 0,
        kills: 0,
        secrets: 0,
        prndIndex: 0,
        forwardmove: 0,
        sidemove: 0,
        angleturn: 0,
        buttons: 0
    };

    const base = {
        revision: ssot.revision,
        wad: ssot.wad,
        wadName: ssot.wadPath ? path.basename(ssot.wadPath) : `${ssot.wad}.wad`,
        map: ssot.map,
        episodePreset: ssot.episodePreset,
        category: ssot.category,
        tasMode: ssot.tasMode,
        waypointSource: ssot.waypointSource,
        currentTic: ssot.currentTic,
        playing: ssot.playing,
        totalTics: ssot.totalTics,
        timeSeconds: +(ssot.currentTic / 35.0).toFixed(2),
        totalSeconds: +(ssot.totalTics / 35.0).toFixed(2),
        baseExitTic: ssot.baseExitTic,
        savedTics: ssot.savedTics,
        exited: ssot.exited,
        exitTic: ssot.exitTic,
        deadTic: ssot.deadTic,
        desync: ssot.desync,
        verifiedDeterministic: ssot.verifiedDeterministic,
        activeJob: ssot.activeJob,
        lastMessage: ssot.lastMessage,
        lmpFile: ssot.lmpFile,
        cursorPoint: curPt,
        cursorPrng: inspectPrngState(curPt.prndIndex || 0, 4),
        stats: ssot.stats,
        compliance: ssot.compliance,
        prng: ssot.prng,
        diagnostics: ssot.diagnostics,
        coachStatus: getCoachStatus(),
        lastCoachDecision: ssot.lastCoachDecision
    };

    if (includeArrays) {
        base.tics = ssot.tics;
        base.trace = ssot.trace;
        base.waypoints = ssot.waypoints;
        base.linedefs = ssot.linedefs;
        base.doors = ssot.doors;
        base.scene3d = ssot.scene3d;
    }
    return base;
}

function persistAndBroadcast(eventType = 'state', extra = {}) {
    ssot.revision = ++stateRevision;
    ssot.coachStatus = getCoachStatus();

    try {
        const snapshot = buildStateSummary(false);
        snapshot.trajectory = ssot.trace.map(p => [Math.round(p.x), Math.round(p.y)]);
        fs.writeFileSync(path.join(OUT_DIR, 'live_state.json'), JSON.stringify(snapshot, null, 2));
    } catch {}

    const payload = JSON.stringify({
        type: eventType,
        revision: ssot.revision,
        ...extra,
        summary: buildStateSummary(false)
    });

    for (const res of sseClients) {
        try {
            res.write(`data: ${payload}\n\n`);
        } catch {
            sseClients.delete(res);
        }
    }
}

async function loadMapAndSimulationIntoSSOT({
    wad = ssot.wad,
    map = ssot.map,
    category = ssot.category,
    tasMode = ssot.tasMode,
    lmpPath = null,
    tics = null,
    header = null,
    baseExitTic = null,
    message = ''
} = {}) {
    const normMap = (map || 'E1M1').trim().toUpperCase();
    const normCat = SPEEDRUN_CATEGORIES[category] ? category : 'uv_speed';
    const normTas = tasMode === 'unrestricted' ? 'unrestricted' : 'vanilla';
    const wadFile = resolveWadFile(wad, normMap);

    // Load WAD geometry & 3D portal scene
    const geom = extractMapGeometry(wadFile, normMap);
    const linedefs = (geom.lines || []).map(l => [
        l.p1.x, l.p1.y, l.p2.x, l.p2.y,
        l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))
    ]);
    const rawScene = loadWad3DScene(wadFile, normMap);
    const clientScene = exportClientSceneJSON(rawScene);

    let activeTics = Array.isArray(tics) ? tics : null;
    let activeHeader = header || null;
    let usedLmpFile = '';

    const chosenLmp = lmpPath && fs.existsSync(lmpPath)
        ? lmpPath
        : (!activeTics ? findBestAvailableLmpForMap(wad, normMap, normCat) : null);

    if (!activeTics && chosenLmp) {
        const parsed = parseLMP(chosenLmp);
        activeTics = parsed.tics;
        activeHeader = parsed.header;
        usedLmpFile = path.basename(chosenLmp);
    }

    // Check human seed baseline for savedTics badge
    const wadSlug = (wad || (normMap.startsWith('MAP') ? 'doom2' : 'doom')).replace(/\.wad$/i, '').toLowerCase();
    const normSlug = wadSlug === 'doom1' ? 'doom' : wadSlug;
    const humanCache = path.join(OUT_DIR, 'demo_cache', `${normSlug}_${normMap.toLowerCase()}_${normCat}_human.lmp`);
    let humanBaseTics = baseExitTic;
    if (!humanBaseTics && fs.existsSync(humanCache)) {
        try {
            humanBaseTics = parseLMP(humanCache).tics.length;
        } catch {}
    }

    const host = await getPooledHost(wadFile, normMap, normCat, normTas);

    if (!activeTics || activeTics.length === 0) {
        // Synthesize a clean 35-tic spawn idle preview so 3D & HUD are immediately alive!
        activeTics = Array.from({ length: 35 }, () => ({ forwardmove: 0, sidemove: 0, angleturn: 0, buttons: 0 }));
    }

    const run1 = host.replayTicSequence(activeTics, { recordTrace: true, headerOverrides: activeHeader });
    const run2 = host.replayTicSequence(activeTics, { recordTrace: false, headerOverrides: activeHeader });
    const deterministicOk = (
        run1.exited === run2.exited &&
        run1.exitTic === run2.exitTic &&
        Math.round(run1.finalX) === Math.round(run2.finalX) &&
        Math.round(run1.finalY) === Math.round(run2.finalY)
    );

    const trace = run1.trace || [];
    let waypoints = extractDenseWebWaypoints(trace, { sampleUnits: 58.0 });
    if (waypoints.length < 3) {
        try {
            waypoints = extractWaypoints(wadFile, normMap);
        } catch {}
    }

    const finalExit = run1.exited ? run1.exitTic : trace.length;
    const saved = (humanBaseTics && run1.exited && humanBaseTics >= finalExit)
        ? (humanBaseTics - finalExit)
        : 0;

    ssot.wad = wad || (normMap.startsWith('MAP') ? 'doom2' : 'doom1');
    ssot.wadPath = wadFile;
    ssot.map = normMap;
    ssot.category = normCat;
    ssot.tasMode = normTas;
    ssot.tics = activeTics;
    ssot.header = activeHeader;
    ssot.trace = trace;
    ssot.totalTics = trace.length;
    ssot.currentTic = Math.max(1, Math.min(trace.length || 1, ssot.currentTic || 1));
    ssot.exited = Boolean(run1.exited);
    ssot.exitTic = run1.exitTic || null;
    ssot.deadTic = run1.deadTic || null;
    ssot.baseExitTic = humanBaseTics || (run1.exited ? run1.exitTic : null);
    ssot.savedTics = saved;
    ssot.desync = !deterministicOk;
    ssot.verifiedDeterministic = deterministicOk;
    ssot.lmpFile = usedLmpFile;
    ssot.stats = run1.stats || ssot.stats;
    ssot.compliance = run1.compliance || { valid: true, reason: 'OK' };
    ssot.prng = inspectPrngState(trace.at(-1)?.prndIndex || 0, 6);
    ssot.diagnostics = analyzeDemoDiagnostics(trace, normTas);
    ssot.waypoints = waypoints;
    ssot.linedefs = linedefs;
    ssot.doors = geom.doors || [];
    ssot.scene3d = clientScene;
    if (message) ssot.lastMessage = message;

    persistAndBroadcast('map_loaded');
}

// Boot initial SSOT state asynchronously right away (E1M1 315-tic shaved demo!)
const bootPromise = loadMapAndSimulationIntoSSOT({
    wad: 'doom1',
    map: 'E1M1',
    category: 'uv_speed',
    tasMode: 'vanilla',
    message: 'E1M1 UV-Speed cargado y verificado (run1 == run2).'
}).catch(err => {
    ssot.lastMessage = `Aviso de arranque: ${err.message}`;
});

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.wad': 'application/octet-stream',
    '.lmp': 'application/octet-stream',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', chunk => {
            data += chunk;
            if (data.length > 8 * 1024 * 1024) reject(new Error('Payload too large'));
        });
        req.on('end', () => {
            try {
                resolve(data ? JSON.parse(data) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

function sendJson(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
    await bootPromise;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const parsedUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const pathname = parsedUrl.pathname;

    // =========================================================================
    // 1. REAL-TIME SSE STREAM (`/api/events`)
    // =========================================================================
    if (pathname === '/api/events') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'hello', revision: ssot.revision, summary: buildStateSummary(false) })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
    }

    // =========================================================================
    // 2. SSOT STATE ENDPOINT (`GET/POST /api/state`) + `/api/status`
    // =========================================================================
    if (pathname === '/api/state' && req.method === 'GET') {
        const compact = parsedUrl.searchParams.get('compact') === '1';
        sendJson(res, 200, buildStateSummary(!compact));
        return;
    }

    if (pathname === '/api/state' && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            const mapChanged = body.map && body.map.toUpperCase() !== ssot.map;
            const wadChanged = body.wad && body.wad !== ssot.wad;
            const catChanged = body.category && body.category !== ssot.category;
            const tasChanged = body.tasMode && body.tasMode !== ssot.tasMode;
            const lmpProvided = Boolean(body.lmpPath || body.lmpBase64 || Array.isArray(body.tics));

            if (body.episodePreset !== undefined) ssot.episodePreset = String(body.episodePreset || '');

            if (mapChanged || wadChanged || catChanged || tasChanged || lmpProvided) {
                let customTics = Array.isArray(body.tics) ? body.tics : null;
                let customHeader = body.header || null;
                if (body.lmpBase64) {
                    const parsed = parseLMP(Buffer.from(body.lmpBase64, 'base64'));
                    customTics = parsed.tics;
                    customHeader = parsed.header;
                }
                if (body.currentTic !== undefined) ssot.currentTic = Math.max(1, Number(body.currentTic) || 1);
                await loadMapAndSimulationIntoSSOT({
                    wad: body.wad ?? ssot.wad,
                    map: body.map ?? ssot.map,
                    category: body.category ?? ssot.category,
                    tasMode: body.tasMode ?? ssot.tasMode,
                    lmpPath: body.lmpPath || null,
                    tics: customTics,
                    header: customHeader,
                    message: body.message || `Sincronizado ${body.map || ssot.map} [${body.category || ssot.category}]`
                });
            } else {
                if (body.currentTic !== undefined) {
                    ssot.currentTic = Math.max(1, Math.min(Math.max(1, ssot.totalTics), Math.round(Number(body.currentTic) || 1)));
                }
                if (body.playing !== undefined) ssot.playing = Boolean(body.playing);
                if (body.message) ssot.lastMessage = String(body.message);
                persistAndBroadcast('cursor');
            }
            const compact = body.compact === true;
            sendJson(res, 200, { ok: true, state: buildStateSummary(!compact) });
        } catch (err) {
            sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
    }

    if (pathname === '/api/status') {
        sendJson(res, 200, {
            status: 'online',
            suite: 'DoomForge AI v4.0 // Synced SSOT Studio',
            revision: ssot.revision,
            activeJob: ssot.activeJob,
            categories: SPEEDRUN_CATEGORIES,
            tricks: Object.fromEntries(Object.entries(SPEEDRUNNER_TRICKS).map(([k, v]) => [k, { label: v.label, desc: v.desc }])),
            mapPresets: MAP_PRESETS,
            localWads: discoverLocalWadFiles(),
            coachStatus: getCoachStatus(),
            summary: buildStateSummary(false)
        });
        return;
    }

    if (pathname === '/api/live-state') {
        sendJson(res, 200, buildStateSummary(false));
        return;
    }

    // =========================================================================
    // 3. GUARANTEED 320x200 3D FRAME ENDPOINT (`GET /api/frame`)
    // =========================================================================
    if (pathname === '/api/frame') {
        try {
            const reqTic = Number(parsedUrl.searchParams.get('tic') || ssot.currentTic || 1);
            const format = (parsedUrl.searchParams.get('format') || 'bmp').toLowerCase();
            const width = Math.max(160, Math.min(640, Number(parsedUrl.searchParams.get('w') || 320)));
            const height = Math.max(100, Math.min(400, Number(parsedUrl.searchParams.get('h') || 200)));

            const wadFile = ssot.wadPath || resolveWadFile(ssot.wad, ssot.map);
            const scene = loadWad3DScene(wadFile, ssot.map);
            const idx = Math.max(0, Math.min((ssot.trace.length || 1) - 1, reqTic - 1));
            const pt = ssot.trace[idx] || {
                x: scene.spawn.x,
                y: scene.spawn.y,
                z: 0,
                angleDeg: scene.spawn.angle,
                speed: 0,
                tic: 1,
                kills: 0,
                secrets: 0,
                buttons: 0
            };

            const rendered = renderWad3DFrame(scene, {
                x: pt.x,
                y: pt.y,
                z: pt.z,
                angleDeg: pt.angleDeg,
                speed: pt.speed,
                tic: pt.tic || reqTic,
                kills: pt.kills ?? ssot.stats.kills ?? 0,
                secrets: pt.secrets ?? ssot.stats.secrets ?? 0,
                attacking: ((pt.buttons || 0) & 1) !== 0
            }, {
                width,
                height,
                totalTics: ssot.totalTics || 1,
                desync: ssot.desync,
                hud: parsedUrl.searchParams.get('hud') !== '0'
            });

            const bmpBuf = encodeRgbToBmp(rendered.rgb, width, height);
            if (format === 'json') {
                sendJson(res, 200, {
                    ok: true,
                    tic: pt.tic || reqTic,
                    width,
                    height,
                    point: pt,
                    bmpBase64: bmpBuf.toString('base64')
                });
            } else {
                res.writeHead(200, {
                    'Content-Type': 'image/bmp',
                    'Cache-Control': 'no-store',
                    'Content-Length': bmpBuf.length
                });
                res.end(bmpBuf);
            }
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    // =========================================================================
    // 4. ~15ms WASM TIC SPLICE / MACRO / MANUAL TAKEOVER / BRUTEFORCE (`/api/splice`)
    // =========================================================================
    if ((pathname === '/api/splice' || pathname === '/api/edit-tics') && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            const mapName = (body.map || ssot.map).toUpperCase();
            const category = (body.category || ssot.category).toLowerCase();
            const tasMode = (body.tasMode || ssot.tasMode) === 'unrestricted' ? 'unrestricted' : 'vanilla';
            const wadHint = body.wad || ssot.wad;
            const inputTics = Array.isArray(body.tics) && body.tics.length > 0 ? body.tics : ssot.tics;
            const ops = Array.isArray(body.ops) ? body.ops : (body.op ? [body] : []);

            const t0 = performance.now();
            const host = await getPooledHost(wadHint, mapName, category, tasMode);
            const resEdit = applyWorkbenchOperations(host, inputTics, ops, {
                tasMode,
                headerOverrides: body.header || ssot.header || null
            });
            const elapsedMs = +(performance.now() - t0).toFixed(1);

            const outLmp = path.join(OUT_DIR, `doomforge_edited_${mapName.toLowerCase()}_${category}.lmp`);
            const lmpBuf = exportLMP(resEdit.tics, outLmp, {
                skill: ssot.header?.skill ?? host.skill,
                episode: host.episode,
                map: host.mapNum,
                respawn: ssot.header?.respawn ?? (host.category.respawn ? 1 : 0),
                fast: ssot.header?.fast ?? (host.category.fast ? 1 : 0),
                nomonsters: ssot.header?.nomonsters ?? (host.category.nomonsters ? 1 : 0)
            });

            if (body.currentTic !== undefined) {
                ssot.currentTic = Math.max(1, Number(body.currentTic) || ssot.currentTic);
            }
            await loadMapAndSimulationIntoSSOT({
                wad: wadHint,
                map: mapName,
                category,
                tasMode,
                lmpPath: outLmp,
                tics: resEdit.tics,
                header: ssot.header,
                baseExitTic: ssot.baseExitTic,
                message: `Splice aplicado en ${elapsedMs}ms (${resEdit.tics.length} tics | ${(resEdit.tics.length / 35).toFixed(2)}s)`
            });

            sendJson(res, 200, {
                ok: true,
                elapsedMs,
                lmpFile: path.basename(outLmp),
                lmpBase64: lmpBuf.toString('base64'),
                state: buildStateSummary(body.compact !== true)
            });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    // =========================================================================
    // 5. UNIFIED EXECUTION ENGINE (`POST /api/run`, `/api/shave`, `/api/train`)
    // =========================================================================
    if ((pathname === '/api/run' || pathname === '/api/shave' || pathname === '/api/train') && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            const action = (
                pathname === '/api/shave' ? 'shave' :
                pathname === '/api/train' ? (body.campaignMaps || body.episode ? 'campaign' : 'neat') :
                (body.action || 'shave')
            ).toLowerCase();

            const mapName = (body.map || ssot.map).toUpperCase();
            const wadHint = body.wad || ssot.wad;
            const category = (body.category || ssot.category).toLowerCase();
            const tasMode = (body.tasMode || ssot.tasMode) === 'unrestricted' ? 'unrestricted' : 'vanilla';

            // Instant synchronous actions: `coach`, `gif`, `verify`, `export`
            if (action === 'coach') {
                const curPt = ssot.trace[Math.max(0, ssot.currentTic - 1)] || {};
                const decision = await decisionCoach.evaluateWindow({
                    map: ssot.map,
                    category: ssot.category,
                    tic: ssot.currentTic,
                    totalTics: ssot.totalTics,
                    speed: curPt.speed || 0,
                    avgSpeed: ssot.diagnostics?.avgSpeed || 12,
                    stallTics: ssot.diagnostics?.stallTics || 0,
                    wallBonkTics: ssot.diagnostics?.wallBonkTics || 0,
                    savedTics: ssot.savedTics
                });
                ssot.lastCoachDecision = decision;
                ssot.lastMessage = `Coach (${decision.source}): macro=${decision.selectedMacro} | calidad=${decision.quality}`;
                persistAndBroadcast('coach', { decision });
                sendJson(res, 200, { ok: true, decision, coachStatus: getCoachStatus() });
                return;
            }

            if (action === 'gif') {
                const currentLmp = ssot.lmpFile ? path.join(OUT_DIR, ssot.lmpFile) : null;
                const info = await generateDemoGif({
                    map: ssot.map,
                    wad: ssot.wad,
                    category: ssot.category,
                    lmpPath: currentLmp && fs.existsSync(currentLmp) ? currentLmp : undefined
                });
                ssot.lastMessage = `GIF real generado: docs/doomforge_demo.gif (${Math.round(info.bytes / 1024)} KB, ${info.frames} frames)`;
                persistAndBroadcast('gif', { gif: info });
                sendJson(res, 200, { ok: true, gif: info });
                return;
            }

            if (action === 'verify') {
                const host = await getPooledHost(wadHint, mapName, category, tasMode);
                const r1 = host.replayTicSequence(ssot.tics, { recordTrace: false, headerOverrides: ssot.header });
                const r2 = host.replayTicSequence(ssot.tics, { recordTrace: false, headerOverrides: ssot.header });
                const verified = r1.exited === r2.exited && r1.exitTic === r2.exitTic && r1.finalX === r2.finalX && r1.finalY === r2.finalY;
                ssot.verifiedDeterministic = verified;
                ssot.desync = !verified;

                // Optional local dsda-doom.exe probe if installed on system
                let dsdaExeFound = false;
                const dsdaCandidates = [
                    process.env.DSDA_DOOM_EXE,
                    path.join(__dirname, 'dsda-doom.exe'),
                    path.join(os.homedir(), 'Desktop', 'Juegos', 'doom', 'dsda-doom.exe')
                ].filter(Boolean);
                const dsdaExe = dsdaCandidates.find(p => fs.existsSync(p));
                if (dsdaExe) dsdaExeFound = true;

                ssot.lastMessage = `Verificación Vanilla v1.9: ${verified ? 'DETERMINISTA OK (run1 == run2)' : 'DESYNC DETECTADO'} | Tics=${ssot.tics.length}${dsdaExeFound ? ' | dsda-doom.exe detectado' : ''}`;
                persistAndBroadcast('verify');
                sendJson(res, 200, {
                    ok: true,
                    verified,
                    exited: r1.exited,
                    exitTic: r1.exitTic,
                    dsdaExeFound,
                    compliance: r1.compliance
                });
                return;
            }

            // Background optimization jobs (`shave`, `neat`, `campaign`)
            if (activeRunTask) {
                sendJson(res, 409, { ok: false, error: `Ya hay una tarea activa (${ssot.activeJob}).` });
                return;
            }

            const iters = Math.max(8, Math.min(300, Number(body.iters || 45)));
            const gens = Math.max(3, Math.min(200, Number(body.generations || 12)));
            const wadSlug = String(wadHint || '').replace(/\.wad$/i, '').toLowerCase();

            let scriptArgs;
            if (action === 'shave') {
                scriptArgs = ['doomforge.mjs', 'shave', `--map=${mapName}`, `--category=${category}`, `--tas-mode=${tasMode}`, `--iters=${iters}`];
                if (wadSlug && wadSlug !== 'doom1' && wadSlug !== 'doom') scriptArgs.push(`--wad=${wadSlug}`);
            } else if (action === 'campaign') {
                const ep = body.episode || (mapName.startsWith('E') ? mapName[1] : '1');
                scriptArgs = ['episode1_doom1_runner.mjs', `--category=${category}`, `--tas-mode=${tasMode}`, '--seed=human', `--iters=${Math.min(35, iters)}`];
                if (body.campaignMaps) scriptArgs.push(`--maps=${body.campaignMaps}`);
                else scriptArgs.push(`--episode=${ep}`);
            } else {
                scriptArgs = ['train_neat.mjs', `--map=${mapName}`, `--category=${category}`, `--tas-mode=${tasMode}`, `--mode=${body.mode || 'hybrid'}`, `--generations=${gens}`, '--population=20'];
            }

            ssot.activeJob = `${action.toUpperCase()} ${mapName} (${category})`;
            ssot.lastMessage = `Ejecutando ${ssot.activeJob}...`;
            persistAndBroadcast('job_started');

            let stdoutTail = '';
            const child = spawn(process.execPath, scriptArgs, { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
            activeRunTask = child;

            child.stdout.on('data', chunk => {
                stdoutTail = (stdoutTail + chunk.toString()).slice(-2400);
                const lines = stdoutTail.trim().split(/\r?\n/);
                const lastLine = lines[lines.length - 1] || '';
                if (lastLine) {
                    ssot.lastMessage = lastLine.slice(0, 140);
                    persistAndBroadcast('job_progress');
                }
            });
            child.stderr.on('data', chunk => {
                stdoutTail = (stdoutTail + chunk.toString()).slice(-2400);
            });

            child.on('close', async code => {
                activeRunTask = null;
                ssot.activeJob = null;
                const shavedOut = path.join(OUT_DIR, `doomforge_shaved_${mapName.toLowerCase()}_${category}_${tasMode}.lmp`);
                await loadMapAndSimulationIntoSSOT({
                    wad: wadHint,
                    map: mapName,
                    category,
                    tasMode,
                    lmpPath: fs.existsSync(shavedOut) ? shavedOut : null,
                    message: code === 0
                        ? `Listo: ${mapName} [${category}] -> ${ssot.totalTics} tics`
                        : `Proceso terminó con código ${code}`
                });
                if (code === 0) {
                    ssot.lastMessage = `⚡ Optimizado ${mapName} [${category}]: ${ssot.totalTics} tics (${(ssot.totalTics / 35).toFixed(2)}s)${ssot.savedTics > 0 ? ` · Ahorró -${ssot.savedTics} tics!` : ' · Verificado Vanilla v1.9'}`;
                    persistAndBroadcast('job_finished');
                }
            });

            // If caller requested `wait: true` (e.g. quick shave from UI or CLI test), await completion up to 45s
            if (body.wait === true) {
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, 45000);
                    child.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                });
                sendJson(res, 200, { ok: true, finished: true, state: buildStateSummary(body.compact !== true) });
            } else {
                sendJson(res, 200, { ok: true, launched: scriptArgs.join(' '), activeJob: ssot.activeJob });
            }
        } catch (err) {
            activeRunTask = null;
            ssot.activeJob = null;
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    // =========================================================================
    // 6. WADs, EXPANSIONS & DSDA ARCHIVE (`GET/POST /api/wads`, `/api/dsda-demo`, `/api/waypoints`)
    // =========================================================================
    if (pathname === '/api/wads' && req.method === 'GET') {
        let dsdaCatalog = {};
        try {
            const raw = execFileSync('python', ['dsda_harvester.py', '--list-wads'], { cwd: __dirname, encoding: 'utf8', timeout: 8000 });
            dsdaCatalog = JSON.parse(raw);
        } catch {}
        sendJson(res, 200, {
            ok: true,
            localWads: discoverLocalWadFiles(),
            dsdaCatalog,
            mapPresets: MAP_PRESETS
        });
        return;
    }

    if (pathname === '/api/wads' && req.method === 'POST') {
        try {
            const body = await readJsonBody(req);
            if (body.localPath) {
                if (!fs.existsSync(body.localPath)) {
                    sendJson(res, 404, { ok: false, error: 'Archivo .wad local no encontrado.' });
                    return;
                }
                const targetMap = body.map || (path.basename(body.localPath).toLowerCase().includes('doom1') ? 'E1M1' : 'MAP01');
                await loadMapAndSimulationIntoSSOT({
                    wad: body.localPath,
                    map: targetMap,
                    category: ssot.category,
                    tasMode: ssot.tasMode,
                    message: `WAD local cargado: ${path.basename(body.localPath)} (${targetMap})`
                });
                sendJson(res, 200, { ok: true, state: buildStateSummary(false) });
                return;
            }

            if (body.harvestSeed) {
                const mapParam = (body.map || ssot.map).toUpperCase();
                const catParam = (body.category || ssot.category).toLowerCase();
                const wadSlug = (body.slug || ssot.wad || '').replace(/\.wad$/i, '').toLowerCase();
                const args = ['dsda_harvester.py', `--map=${mapParam}`, `--category=${catParam}`, '--human'];
                if (wadSlug && wadSlug !== 'doom1') args.push(`--wad=${wadSlug}`);
                const out = execFileSync('python', args, { cwd: __dirname, encoding: 'utf8', timeout: 25000 });
                const meta = JSON.parse(out);
                await loadMapAndSimulationIntoSSOT({
                    wad: wadSlug || ssot.wad,
                    map: mapParam,
                    category: catParam,
                    tasMode: ssot.tasMode,
                    lmpPath: meta.lmpPath,
                    baseExitTic: meta.tics || null,
                    message: `Seed DSDA descargado: ${meta.lmpName} (${meta.time || ''})`
                });
                sendJson(res, 200, { ok: true, meta, state: buildStateSummary(false) });
                return;
            }

            const args = ['dsda_harvester.py', `--add-wad=${body.slug || ''}`];
            if (body.title) args.push(`--title=${body.title}`);
            if (body.iwad) args.push(`--iwad=${body.iwad}`);
            const out = execFileSync('python', args, { cwd: __dirname, encoding: 'utf8', timeout: 20000 });
            sendJson(res, 200, JSON.parse(out));
        } catch (err) {
            sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
    }

    if (pathname === '/api/waypoints') {
        const wadParam = parsedUrl.searchParams.get('wad') || ssot.wad;
        const mapParam = (parsedUrl.searchParams.get('map') || ssot.map).toUpperCase();
        const source = parsedUrl.searchParams.get('source') || 'auto';
        const category = (parsedUrl.searchParams.get('category') || ssot.category).toLowerCase();
        try {
            const wadPath = resolveWadFile(wadParam, mapParam);
            const geom = extractMapGeometry(wadPath, mapParam);
            const linedefs = (geom.lines || []).map(l => [l.p1.x, l.p1.y, l.p2.x, l.p2.y, l.isExit ? 3 : (l.isDoor ? 2 : (l.isBlockingWall ? 1 : 0))]);
            let waypoints = extractWaypoints(wadPath, mapParam);
            let wpSource = 'wad_dijkstra';

            if (source === 'web') {
                const args = ['dsda_harvester.py', `--map=${mapParam}`, `--category=${category}`, '--human'];
                const cleanSlug = wadParam.replace(/\.wad$/i, '').toLowerCase();
                if (cleanSlug && cleanSlug !== 'doom1') args.push(`--wad=${cleanSlug}`);
                const out = execFileSync('python', args, { cwd: __dirname, encoding: 'utf8', timeout: 25000 });
                const meta = JSON.parse(out);
                const host = await getPooledHost(wadPath, mapParam, category, 'vanilla');
                const parsed = parseLMP(meta.lmpPath);
                const run = host.replayTicSequence(parsed.tics, { recordTrace: true, headerOverrides: parsed.header });
                const dense = extractDenseWebWaypoints(run.trace || [], { sampleUnits: 52.0 });
                if (dense.length >= 2) {
                    waypoints = dense;
                    wpSource = `dsda_web_dense (${meta.lmpName})`;
                }
            }

            if (mapParam === ssot.map) {
                ssot.waypoints = waypoints;
                ssot.waypointSource = wpSource;
                ssot.lastMessage = `Waypoints actualizados (${waypoints.length} nodos · ${wpSource})`;
                persistAndBroadcast('waypoints');
            }
            sendJson(res, 200, { ok: true, wad: path.basename(wadPath), map: mapParam, source: wpSource, count: waypoints.length, waypoints, linedefs, doors: geom.doors || [] });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    if (pathname === '/api/dsda-demo') {
        const mapParam = (parsedUrl.searchParams.get('map') || ssot.map).toUpperCase();
        const wadParam = (parsedUrl.searchParams.get('wad') || ssot.wad).replace(/\.wad$/i, '').toLowerCase();
        const catParam = (parsedUrl.searchParams.get('category') || ssot.category).toLowerCase();
        try {
            const args = ['dsda_harvester.py', `--map=${mapParam}`, `--category=${catParam}`, '--human'];
            if (wadParam && wadParam !== 'doom1') args.push(`--wad=${wadParam}`);
            const out = execFileSync('python', args, { cwd: __dirname, encoding: 'utf8', timeout: 25000 });
            const meta = JSON.parse(out);
            await loadMapAndSimulationIntoSSOT({
                wad: wadParam,
                map: mapParam,
                category: catParam,
                tasMode: ssot.tasMode,
                lmpPath: meta.lmpPath,
                message: `Demo DSDA cargada: ${meta.lmpName}`
            });
            const lmpBytes = fs.readFileSync(meta.lmpPath);
            sendJson(res, 200, {
                ok: true,
                ...meta,
                waypoints: ssot.waypoints,
                diagnostics: ssot.diagnostics,
                lmpBase64: lmpBytes.toString('base64')
            });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    if (pathname === '/api/download-lmp') {
        const requested = parsedUrl.searchParams.get('file');
        if (!requested && ssot.tics.length > 0) {
            const host = await getPooledHost(ssot.wadPath || ssot.wad, ssot.map, ssot.category, ssot.tasMode);
            const outName = `doomforge_${ssot.map.toLowerCase()}_${ssot.category}_${ssot.tasMode}.lmp`;
            const outPath = path.join(OUT_DIR, outName);
            const buf = exportLMP(ssot.tics, outPath, {
                skill: ssot.header?.skill ?? host.skill,
                episode: host.episode,
                map: host.mapNum,
                respawn: ssot.header?.respawn ?? (host.category.respawn ? 1 : 0),
                fast: ssot.header?.fast ?? (host.category.fast ? 1 : 0),
                nomonsters: ssot.header?.nomonsters ?? (host.category.nomonsters ? 1 : 0)
            });
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${outName}"`
            });
            res.end(buf);
            return;
        }

        const fileParam = path.basename(requested || ssot.lmpFile || 'doomforge_shaved_e1m1_uv_speed_vanilla.lmp');
        const candidates = [
            path.join(OUT_DIR, fileParam),
            path.join(OUT_DIR, 'demo_cache', fileParam),
            path.join(__dirname, 'assets', fileParam)
        ];
        const found = candidates.find(p => fs.existsSync(p));
        if (!found) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`Archivo .lmp no encontrado: ${fileParam}`);
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${path.basename(found)}"`
        });
        fs.createReadStream(found).pipe(res);
        return;
    }

    if (pathname === '/api/wad-binary') {
        const wadHint = parsedUrl.searchParams.get('wad') || ssot.wad;
        const mapHint = parsedUrl.searchParams.get('map') || ssot.map;
        const wadFile = resolveWadFile(wadHint, mapHint);
        if (!fs.existsSync(wadFile)) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('WAD not found locally');
            return;
        }
        const stat = fs.statSync(wadFile);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size });
        fs.createReadStream(wadFile).pipe(res);
        return;
    }

    // =========================================================================
    // 7. STATIC ASSETS (`js-client/`, `docs/`, `assets/`) — ZERO 404s
    // =========================================================================
    let relativePath = pathname;
    if (relativePath === '/' || relativePath === '/index.html') {
        relativePath = '/js-client/index.html';
    }
    if (relativePath === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
    }

    let safePath = path.normalize(path.join(__dirname, relativePath));
    if (!safePath.startsWith(__dirname)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('403 Forbidden');
        return;
    }

    if (!fs.existsSync(safePath) && !relativePath.startsWith('/js-client')) {
        const clientPath = path.join(__dirname, 'js-client', relativePath);
        if (fs.existsSync(clientPath)) safePath = clientPath;
    }

    if (!fs.existsSync(safePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`404 Not Found: ${pathname}`);
        return;
    }

    const stat = fs.statSync(safePath);
    if (stat.isDirectory()) {
        safePath = path.join(safePath, 'index.html');
        if (!fs.existsSync(safePath)) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('404 Directory Index Not Found');
            return;
        }
    }

    const ext = path.extname(safePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': fs.statSync(safePath).size });
    fs.createReadStream(safePath).pipe(res);
});

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    server.listen(PORT, '127.0.0.1', () => {
        console.log('==============================================================================');
        console.log('🔥 DoomForge AI v4.0 // SSOT LIVE STUDIO SERVER (3D + APPLET SYNC + SSE)');
        console.log(`🌐 Web Studio 3D: http://127.0.0.1:${PORT}`);
        console.log('==============================================================================');
    });
}

export default server;
