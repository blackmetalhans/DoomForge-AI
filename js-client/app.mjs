/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Synced Web Studio 3D Client (`js-client/app.mjs`)
 * ==============================================================================
 * - Progressive Disclosure UX (Minimalist Simple Mode + 4-Tab Pro Mode)
 * - Real-time SSE synchronization (`/api/events`) with `doomforge_applet.py`
 * - Guaranteed 60 FPS WAD 2.5D Portal 3D Canvas Renderer (reads `state.scene3d`
 *   sectors, heights, light levels, exits, doors, things + live WASM coordinates)
 *   -> ZERO black screen, ZERO desync!
 */

const state = {
    revision: 0,
    wad: 'doom1',
    map: 'E1M1',
    category: 'uv_speed',
    tasMode: 'vanilla',
    currentTic: 1,
    totalTics: 1,
    playing: false,
    playSpeed: 1,
    proOpen: false,
    takeoverActive: false,
    takeoverStartTic: 1,
    takeoverTics: [],
    heldKeys: new Set(),
    tics: [],
    trace: [],
    waypoints: [],
    linedefs: [],
    scene3d: null,
    stats: { kills: 0, totalKills: 0, secrets: 0, totalSecrets: 0 },
    savedTics: 0,
    desync: false,
    coachStatus: null,
    lastCoachDecision: null,
    cursorPrng: null,
    ghostMeta: null,
    ghostTrace: null,
    useWadTextures: (typeof localStorage !== 'undefined' && localStorage.getItem('doomforge_wad_tex') === '1'),
    complevel: 3
};

const MACROS_UI = [
    { id: 'SR50_L', short: 'SR50 L', tip: 'ES: Strafe-50 Izquierda (23.57 u/t, TURN 0) | EN: Max Vanilla Strafe-50 Left.' },
    { id: 'SR50_R', short: 'SR50 R', tip: 'ES: Strafe-50 Derecha (23.57 u/t, TURN 0) | EN: Max Vanilla Strafe-50 Right.' },
    { id: 'SR40_TURN', short: 'SR40 Turn', tip: 'ES: Curva cerrada legal Vanilla con Strafe-40 | EN: Legal Vanilla SR40 cornering.' },
    { id: 'WALLRUN_NORTH', short: 'Wallrun N/E', tip: 'ES: Doble velocidad (>33 u/t) en muros Norte/Este | EN: North/East wallrun boost.' },
    { id: 'GLIDE_32_CARDINAL', short: 'Glide 32u', tip: 'ES: Micro-alineación sub-píxel para brechas de 32u | EN: 32-unit squeeze glide.' },
    { id: 'DOOR_BOOST', short: 'Door Boost', tip: 'ES: Abre puerta en flanco 0->USE sin perder SR50 | EN: Rising-edge door open + SR50.' },
    { id: 'THINGRUN', short: 'Thingrun', tip: 'ES: Deslizamiento SR50 sobre hitbox de entidad | EN: SR50 momentum slide on thing.' },
    { id: 'ZEROPRESS_USE', short: 'Auto-Use', tip: 'ES: Pulso exacto 0->USE para switches/zero-press | EN: Exact-tic rising-edge USE.' },
    { id: 'TURN_180', short: 'Turn 180°', tip: 'ES: Giro instantáneo de 180° en 1 tic | EN: 1-tic 180-degree snap turn.' },
    { id: 'TYSON_PUNCH_LOOP', short: 'Tyson Loop', tip: 'ES: Cadencia de golpe + esquive para Tyson/PRNG | EN: Tyson punch + micro-dodge loop.' }
];

const el = id => document.getElementById(id);
const canvas3d = el('canvas3d');
const ctx3d = canvas3d.getContext('2d');
const offscreen = document.createElement('canvas');
offscreen.width = 320;
offscreen.height = 200;
const offCtx = offscreen.getContext('2d');
const imgData = offCtx.createImageData(320, 200);

const miniCanvas = el('minimapCanvas');
const miniCtx = miniCanvas.getContext('2d');
const miniCacheCanvas = document.createElement('canvas');
miniCacheCanvas.width = miniCanvas.width;
miniCacheCanvas.height = miniCanvas.height;
const miniCacheCtx = miniCacheCanvas.getContext('2d');
let miniCacheKey = '';

function setConnStatus(mode) {
    const dot = el('statusDot');
    if (!dot) return;
    dot.className = 'status-dot' + (mode ? ' ' + mode : '');
}

function setStatus(msg) {
    el('statusLine').textContent = msg;
}

let toastTimer = null;
function toast(msg) {
    const t = el('toast');
    if (!t) return;
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.opacity = '0'; }, 2200);
}

function updateHistoryButtons(h) {
    if (!h) return;
    el('btnUndo').disabled = !(h.undo > 0);
    el('btnRedo').disabled = !(h.redo > 0);
    el('undoCount').textContent = h.undo > 0 ? `(${h.undo})` : '';
    el('redoCount').textContent = h.redo > 0 ? `(${h.redo})` : '';
}

async function doHistory(kind) {
    const res = await apiJson(`/api/${kind}`, 'POST', {});
    if (res.ok && res.state) {
        applyFullState(res.state);
        toast(kind === 'undo' ? '↶ Edición deshecha' : '↷ Edición rehecha');
    } else if (res.error) {
        toast(res.error);
    }
    updateHistoryButtons(res);
}

function renderCoachDecision(d) {
    if (!d) return;
    state.lastCoachDecision = d;
    const out = el('coachOutput');
    const grid = el('coachGrid');
    const btn = el('btnApplyCoach');
    if (out) {
        out.textContent = `[${d.source}] ${d.confident ? 'Confianza OK' : 'Fallback'} · ${d.latencyMs ?? 0}ms · 0 tokens salida`;
    }
    if (grid) {
        const oppConf = Math.round((d.answers?.has_shave_opportunity?.confidence || 0) * 100);
        grid.innerHTML = [
            `<div class="coach-item"><b>Shave Opp</b>${d.hasShaveOpportunity ? 'SÍ' : 'NO'} (${oppConf}%)</div>`,
            `<div class="coach-item"><b>PRNG Lock</b>${d.lockPrngCombat ? 'BLOQUEADO' : 'LIBRE'}</div>`,
            `<div class="coach-item"><b>Técnica</b>${d.targetTechnique || d.selectedMacro || '-'}</div>`,
            `<div class="coach-item"><b>Prioridad</b>${d.shavePriorityLabel || d.quality || '-'}</div>`,
            `<div class="coach-item" style="grid-column:span 2"><b>Radio</b>${d.searchRadius || 'medium_8_tics'}</div>`
        ].join('');
    }
    if (btn) btn.disabled = false;
}

function populateMapOptions(wadValue, keepMap = null) {
    const sel = el('mapSelect');
    const isDoom1 = String(wadValue).toLowerCase().includes('doom1') || String(wadValue).toLowerCase() === 'doom';
    sel.innerHTML = '';

    if (isDoom1) {
        for (let ep = 1; ep <= 4; ep++) {
            const optEp = document.createElement('option');
            optEp.value = `EPISODE_${ep}`;
            optEp.textContent = `★ Episodio ${ep} Completo (E${ep}M1..M9)`;
            sel.appendChild(optEp);
            for (let m = 1; m <= 9; m++) {
                const code = `E${ep}M${m}`;
                const o = document.createElement('option');
                o.value = code;
                o.textContent = code;
                sel.appendChild(o);
            }
        }
    } else {
        const optAll = document.createElement('option');
        optAll.value = 'EPISODE_1';
        optAll.textContent = '★ Episodio 1 Starport (MAP01..MAP11)';
        sel.appendChild(optAll);
        for (let m = 1; m <= 32; m++) {
            const code = `MAP${String(m).padStart(2, '0')}`;
            const o = document.createElement('option');
            o.value = code;
            o.textContent = code;
            sel.appendChild(o);
        }
    }
    const target = keepMap || (isDoom1 ? 'E1M1' : 'MAP01');
    if ([...sel.options].some(o => o.value === target)) sel.value = target;
}

async function apiJson(url, method = 'GET', body = null) {
    const opts = { method, headers: {} };
    if (body !== null) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    return await res.json();
}

/**
 * 60 FPS Client-Side WAD 2.5D Portal Renderer (320x200 -> scaled cleanly to Canvas)
 */
let texFrameSeq = 0;
let texFrameTimer = null;
function renderWadTextureFrame(tic) {
    const seq = ++texFrameSeq;
    clearTimeout(texFrameTimer);
    texFrameTimer = setTimeout(() => {
        const img = new Image();
        img.onload = () => {
            if (seq !== texFrameSeq || !state.useWadTextures) return;
            ctx3d.imageSmoothingEnabled = false;
            ctx3d.drawImage(img, 0, 0, canvas3d.width, canvas3d.height);
        };
        img.src = `/api/frame?tic=${tic}&hud=0&w=320&h=200&r=${state.revision}&t=${Date.now()}`;
    }, state.playing ? 70 : 12);
}

function render3DViewport() {
    if (state.useWadTextures) {
        renderWadTextureFrame(state.currentTic);
        if (!state.scene3d) return;
    }
    const scene = state.scene3d;
    const W = 320;
    const H = 200;
    const data = imgData.data;

    if (!scene || !scene.walls || scene.walls.length === 0) {
        for (let i = 0; i < W * H * 4; i += 4) {
            data[i] = 14; data[i + 1] = 20; data[i + 2] = 34; data[i + 3] = 255;
        }
        offCtx.putImageData(imgData, 0, 0);
        ctx3d.imageSmoothingEnabled = false;
        ctx3d.drawImage(offscreen, 0, 0, canvas3d.width, canvas3d.height);
        return;
    }

    const idx = Math.max(0, Math.min((state.trace.length || 1) - 1, state.currentTic - 1));
    const pt = state.trace[idx] || {
        x: scene.spawn.x,
        y: scene.spawn.y,
        z: 0,
        angleDeg: scene.spawn.angle,
        speed: 0,
        buttons: 0
    };

    const px = pt.x;
    const py = pt.y;
    const rad = ((pt.angleDeg ?? scene.spawn.angle) * Math.PI) / 180.0;
    const dirX = Math.cos(rad);
    const dirY = Math.sin(rad);
    const halfFov = 1.0; // tan(45 deg)
    const focal = (W * 0.5) / halfFov;
    const halfH = H * 0.5;

    // Estimate floor Z from nearest linedef segment + world-space side check
    let floorZ = Number.isFinite(pt.z) ? pt.z : 0;
    if (!Number.isFinite(pt.z)) {
        let bestD = 1e12;
        for (let i = 0; i < scene.walls.length; i++) {
            const w = scene.walls[i];
            const vx = w.x2 - w.x1;
            const vy = w.y2 - w.y1;
            const lenSq = vx * vx + vy * vy || 1;
            let t = ((px - w.x1) * vx + (py - w.y1) * vy) / lenSq;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
            const dx = px - (w.x1 + t * vx);
            const dy = py - (w.y1 + t * vy);
            const d = dx * dx + dy * dy;
            if (d < bestD) {
                bestD = d;
                const crossW = vx * (py - w.y1) - vy * (px - w.x1);
                const sIdx = (crossW <= 0 || w.s2 < 0) ? w.s1 : w.s2;
                floorZ = scene.sectors[sIdx]?.floor || 0;
            }
        }
    }
    const eyeZ = floorZ + 41.0;

    const zNear = 1.0;
    const camWalls = [];
    for (let i = 0; i < scene.walls.length; i++) {
        const w = scene.walls[i];
        const dx1 = w.x1 - px, dy1 = w.y1 - py;
        const dx2 = w.x2 - px, dy2 = w.y2 - py;
        let z1 = dx1 * dirX + dy1 * dirY;
        let z2 = dx2 * dirX + dy2 * dirY;
        if (z1 <= zNear && z2 <= zNear) continue;
        let x1 = dx1 * dirY - dy1 * dirX;
        let x2 = dx2 * dirY - dy2 * dirX;
        let u1 = 0.0;
        let u2 = w.len;

        if (z1 < zNear) {
            const frac = (zNear - z1) / (z2 - z1);
            x1 = x1 + frac * (x2 - x1);
            u1 = u1 + frac * (u2 - u1);
            z1 = zNear;
        } else if (z2 < zNear) {
            const frac = (zNear - z2) / (z1 - z2);
            x2 = x2 + frac * (x1 - x2);
            u2 = u2 + frac * (u1 - u2);
            z2 = zNear;
        }

        const wdx = w.x2 - w.x1;
        const wdy = w.y2 - w.y1;
        const crossW = wdx * (py - w.y1) - wdy * (px - w.x1);
        const frontIsS1 = (crossW <= 0 || w.s2 < 0);
        const fSec = scene.sectors[frontIsS1 ? w.s1 : w.s2] || scene.sectors[0];
        const bSec = w.s2 >= 0 ? scene.sectors[frontIsS1 ? w.s2 : w.s1] : null;
        camWalls.push({ w, x1, z1, x2, z2, u1, u2, fSec, bSec, frontIsS1 });
    }

    const zBuf = new Float32Array(W);
    zBuf.fill(1e9);

    for (let col = 0; col < W; col++) {
        const camX = (2.0 * col) / W - 1.0;
        const raySlope = camX * halfFov;
        const hits = [];

        for (let i = 0; i < camWalls.length; i++) {
            const cw = camWalls[i];
            const vx = cw.x2 - cw.x1;
            const vz = cw.z2 - cw.z1;
            const denom = vx - raySlope * vz;
            if (Math.abs(denom) < 1e-5) continue;
            const t = (raySlope * cw.z1 - cw.x1) / denom;
            if (t < 0.0 || t > 1.0) continue;
            const dist = cw.z1 + t * vz;
            if (dist <= zNear) continue;

            hits.push({
                dist,
                u: cw.u1 + t * (cw.u2 - cw.u1),
                w: cw.w,
                fSec: cw.fSec,
                bSec: cw.bSec,
                frontIsS1: cw.frontIsS1
            });
        }

        hits.sort((a, b) => a.dist - b.dist);
        if (hits.length > 0) zBuf[col] = hits[0].dist;

        let openTop = 0;
        let openBot = H - 1;

        for (let h = 0; h < hits.length && openTop <= openBot; h++) {
            const hit = hits[h];
            const fSec = hit.fSec;
            const invD = focal / hit.dist;
            const ceilY = Math.round(halfH - (fSec.ceil - eyeZ) * invD);
            const floorY = Math.round(halfH - (fSec.floor - eyeZ) * invD);

            const cEnd = Math.min(openBot, ceilY - 1);
            if (cEnd >= openTop) {
                for (let y = openTop; y <= cEnd; y++) {
                    const p = (y * W + col) * 4;
                    if (fSec.isSky) {
                        const g = Math.max(0.45, 1.0 - y / (halfH + 20));
                        data[p] = 62 * g + 28; data[p + 1] = 98 * g + 38; data[p + 2] = 156 * g + 52; data[p + 3] = 255;
                    } else {
                        const rd = Math.abs((fSec.ceil - eyeZ) * focal / Math.max(1, halfH - y));
                        const sh = Math.min(1.0, (fSec.light / 255) / (1.0 + rd * 0.0014));
                        data[p] = fSec.ceilRgb[0] * sh; data[p + 1] = fSec.ceilRgb[1] * sh; data[p + 2] = fSec.ceilRgb[2] * sh; data[p + 3] = 255;
                    }
                }
                openTop = cEnd + 1;
            }

            const fStart = Math.max(openTop, floorY + 1);
            if (fStart <= openBot) {
                for (let y = fStart; y <= openBot; y++) {
                    const p = (y * W + col) * 4;
                    const rd = Math.abs((eyeZ - fSec.floor) * focal / Math.max(1, y - halfH));
                    const sh = Math.min(1.05, (fSec.light / 255) / (1.0 + rd * 0.0014));
                    data[p] = fSec.floorRgb[0] * sh; data[p + 1] = fSec.floorRgb[1] * sh; data[p + 2] = fSec.floorRgb[2] * sh; data[p + 3] = 255;
                }
                openBot = fStart - 1;
            }
            if (openTop > openBot) break;

            const fakeC = Math.abs(hit.w.x2 - hit.w.x1) > Math.abs(hit.w.y2 - hit.w.y1) ? 1.08 : 0.90;
            const baseSh = Math.min(1.12, (fSec.light / 255) * fakeC / (1.0 + hit.dist * 0.0011));
            const uGrid = (Math.floor(hit.u) % 32 === 0) ? 0.76 : 1.0;

            if (!hit.bSec) {
                const colRgb = hit.w.midRgb;
                const y0 = Math.max(openTop, ceilY);
                const y1 = Math.min(openBot, floorY);
                for (let y = y0; y <= y1; y++) {
                    const wz = eyeZ + ((halfH - y) / invD);
                    const s = baseSh * ((Math.floor(wz) % 16 === 0) ? 0.78 : uGrid);
                    const p = (y * W + col) * 4;
                    data[p] = Math.min(255, colRgb[0] * s);
                    data[p + 1] = Math.min(255, colRgb[1] * s);
                    data[p + 2] = Math.min(255, colRgb[2] * s);
                    data[p + 3] = 255;
                }
                openTop = openBot + 1;
                break;
            } else {
                const bSec = hit.bSec;
                if (bSec.ceil < fSec.ceil && !(fSec.isSky && bSec.isSky)) {
                    const bCeilY = Math.round(halfH - (bSec.ceil - eyeZ) * invD);
                    const y0 = Math.max(openTop, ceilY);
                    const y1 = Math.min(openBot, bCeilY);
                    const upCol = hit.frontIsS1 ? hit.w.upRgb : hit.w.bUpRgb;
                    for (let y = y0; y <= y1; y++) {
                        const wz = eyeZ + ((halfH - y) / invD);
                        const s = baseSh * ((Math.floor(wz) % 16 === 0) ? 0.78 : uGrid);
                        const p = (y * W + col) * 4;
                        data[p] = Math.min(255, upCol[0] * s);
                        data[p + 1] = Math.min(255, upCol[1] * s);
                        data[p + 2] = Math.min(255, upCol[2] * s);
                        data[p + 3] = 255;
                    }
                    if (bCeilY >= openTop) openTop = bCeilY + 1;
                }
                if (bSec.floor > fSec.floor) {
                    const bFloorY = Math.round(halfH - (bSec.floor - eyeZ) * invD);
                    const y0 = Math.max(openTop, bFloorY);
                    const y1 = Math.min(openBot, floorY);
                    const lowCol = hit.frontIsS1 ? hit.w.lowRgb : hit.w.bLowRgb;
                    for (let y = y0; y <= y1; y++) {
                        const wz = eyeZ + ((halfH - y) / invD);
                        const s = baseSh * ((Math.floor(wz) % 16 === 0) ? 0.78 : uGrid);
                        const p = (y * W + col) * 4;
                        data[p] = Math.min(255, lowCol[0] * s);
                        data[p + 1] = Math.min(255, lowCol[1] * s);
                        data[p + 2] = Math.min(255, lowCol[2] * s);
                        data[p + 3] = 255;
                    }
                    if (bFloorY <= openBot) openBot = bFloorY - 1;
                }
                if (bSec.ceil <= bSec.floor) {
                    openTop = openBot + 1;
                    break;
                }
            }
        }

        if (openTop <= openBot) {
            for (let y = openTop; y <= openBot; y++) {
                const p = (y * W + col) * 4;
                data[p] = 44; data[p + 1] = 54; data[p + 2] = 74; data[p + 3] = 255;
            }
        }
    }

    // Billboard Things (Monsters, Keys, Barrels, Pickups)
    if (Array.isArray(scene.things)) {
        const vis = [];
        for (const th of scene.things) {
            const dx = th.x - px, dy = th.y - py;
            const tz = dx * dirX + dy * dirY;
            if (tz <= 16 || tz > 2200) continue;
            const tx = dx * dirY - dy * dirX;
            if (Math.abs(tx) > tz * 1.25) continue;
            vis.push({ th, tx, tz });
        }
        vis.sort((a, b) => b.tz - a.tz);
        for (const vt of vis) {
            const sx = Math.round((W * 0.5) * (1.0 + vt.tx / (vt.tz * halfFov)));
            const invD = focal / vt.tz;
            const yBot = Math.round(halfH - (floorZ - eyeZ) * invD);
            const yTop = Math.round(halfH - (floorZ + vt.th.height - eyeZ) * invD);
            const hw = Math.max(1, Math.round(vt.th.radius * invD));
            const sh = Math.min(1.0, 1.0 / (1.0 + vt.tz * 0.0012));
            for (let x = Math.max(0, sx - hw); x <= Math.min(W - 1, sx + hw); x++) {
                if (vt.tz >= zBuf[x]) continue;
                const nx = Math.abs(x - sx) / Math.max(1, hw);
                for (let y = Math.max(0, yTop); y <= Math.min(H - 1, yBot); y++) {
                    const ny = (y - yTop) / Math.max(1, yBot - yTop);
                    if (ny < 0.2 && nx > 0.65) continue;
                    const p = (y * W + x) * 4;
                    data[p] = vt.th.rgb[0] * sh;
                    data[p + 1] = vt.th.rgb[1] * sh;
                    data[p + 2] = vt.th.rgb[2] * sh;
                    data[p + 3] = 255;
                }
            }
        }
    }

    offCtx.putImageData(imgData, 0, 0);

    // Classic marine weapon bob + crosshair on scaled canvas
    ctx3d.imageSmoothingEnabled = false;
    ctx3d.drawImage(offscreen, 0, 0, canvas3d.width, canvas3d.height);

    const spd = pt.speed || 0;
    const bobX = Math.sin(state.currentTic * 0.35) * Math.min(12, spd * 0.5);
    const bobY = Math.abs(Math.cos(state.currentTic * 0.35)) * Math.min(8, spd * 0.35);
    const cx = canvas3d.width * 0.5 + bobX;
    const by = canvas3d.height;

    if ((pt.buttons & 1) !== 0) {
        ctx3d.fillStyle = 'rgba(255, 210, 64, 0.9)';
        ctx3d.beginPath();
        ctx3d.arc(cx, by - 76 + bobY, 18, 0, Math.PI * 2);
        ctx3d.fill();
    }
    ctx3d.fillStyle = '#4b5563';
    ctx3d.fillRect(cx - 22, by - 58 + bobY, 44, 58);
    ctx3d.fillStyle = '#9ca3af';
    ctx3d.fillRect(cx - 10, by - 70 + bobY, 20, 18);

    // Subtle center reticle
    ctx3d.strokeStyle = 'rgba(34, 211, 238, 0.7)';
    ctx3d.lineWidth = 1.5;
    ctx3d.beginPath();
    ctx3d.moveTo(canvas3d.width / 2 - 6, canvas3d.height / 2);
    ctx3d.lineTo(canvas3d.width / 2 + 6, canvas3d.height / 2);
    ctx3d.moveTo(canvas3d.width / 2, canvas3d.height / 2 - 6);
    ctx3d.lineTo(canvas3d.width / 2, canvas3d.height / 2 + 6);
    ctx3d.stroke();
}

function renderMinimap() {
    const W = miniCanvas.width;
    const H = miniCanvas.height;
    miniCtx.clearRect(0, 0, W, H);

    const lines = state.linedefs || [];
    if (lines.length === 0) return;

    const cacheKey = `${state.wad}::${state.map}::${lines.length}`;
    if (miniCacheKey !== cacheKey || !miniCanvas._proj) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const l of lines) {
            minX = Math.min(minX, l[0], l[2]);
            maxX = Math.max(maxX, l[0], l[2]);
            minY = Math.min(minY, l[1], l[3]);
            maxY = Math.max(maxY, l[1], l[3]);
        }
        const pad = 8;
        const scale = Math.min((W - pad * 2) / Math.max(1, maxX - minX), (H - pad * 2) / Math.max(1, maxY - minY));
        const tx = x => pad + (x - minX) * scale;
        const ty = y => H - pad - (y - minY) * scale;
        miniCanvas._proj = { minX, minY, scale, pad, H };

        miniCacheCtx.clearRect(0, 0, W, H);
        miniCacheCtx.lineWidth = 1;
        for (const l of lines) {
            miniCacheCtx.strokeStyle = l[4] === 3 ? '#f87171' : (l[4] === 2 ? '#fbbf24' : '#334e7b');
            miniCacheCtx.beginPath();
            miniCacheCtx.moveTo(tx(l[0]), ty(l[1]));
            miniCacheCtx.lineTo(tx(l[2]), ty(l[3]));
            miniCacheCtx.stroke();
        }
        miniCacheKey = cacheKey;
    }

    miniCtx.drawImage(miniCacheCanvas, 0, 0);
    const { minX, minY, scale, pad } = miniCanvas._proj;
    const tx = x => pad + (x - minX) * scale;
    const ty = y => H - pad - (y - minY) * scale;

    if (Array.isArray(state.ghostTrace) && state.ghostTrace.length > 1) {
        miniCtx.save();
        miniCtx.strokeStyle = '#e879f9';
        miniCtx.lineWidth = 1.4;
        miniCtx.setLineDash([3, 2]);
        miniCtx.beginPath();
        for (let i = 0; i < state.ghostTrace.length; i++) {
            const p = state.ghostTrace[i];
            if (i === 0) miniCtx.moveTo(tx(p.x), ty(p.y));
            else miniCtx.lineTo(tx(p.x), ty(p.y));
        }
        miniCtx.stroke();
        miniCtx.restore();
        const gCur = state.ghostTrace[Math.min(state.ghostTrace.length - 1, Math.max(0, state.currentTic - 1))];
        if (gCur) {
            miniCtx.fillStyle = '#e879f9';
            miniCtx.beginPath();
            miniCtx.arc(tx(gCur.x), ty(gCur.y), 3.0, 0, Math.PI * 2);
            miniCtx.fill();
        }
    }

    if (state.trace.length > 1) {
        miniCtx.strokeStyle = '#22d3ee';
        miniCtx.lineWidth = 1.6;
        miniCtx.beginPath();
        for (let i = 0; i < state.trace.length; i++) {
            const p = state.trace[i];
            if (i === 0) miniCtx.moveTo(tx(p.x), ty(p.y));
            else miniCtx.lineTo(tx(p.x), ty(p.y));
        }
        miniCtx.stroke();

        const cur = state.trace[Math.max(0, Math.min(state.trace.length - 1, state.currentTic - 1))];
        if (cur) {
            miniCtx.fillStyle = '#34d399';
            miniCtx.beginPath();
            miniCtx.arc(tx(cur.x), ty(cur.y), 3.5, 0, Math.PI * 2);
            miniCtx.fill();
        }
    }
}

function updateHUDAndTable() {
    const total = Math.max(1, state.totalTics || state.trace.length || 1);
    const cur = Math.max(1, Math.min(total, state.currentTic || 1));
    const pt = state.trace[cur - 1] || { speed: 0, kills: 0, secrets: 0, prndIndex: 0 };

    el('hudTic').textContent = `${cur} / ${total}`;
    el('hudTime').textContent = `${(cur / 35).toFixed(2)}s / ${(total / 35).toFixed(2)}s`;
    el('hudSpeed').textContent = `${(pt.speed || 0).toFixed(2)} u/t`;
    el('hudKS').textContent = `K ${pt.kills ?? state.stats.kills}/${state.stats.totalKills || 0} · S ${pt.secrets ?? state.stats.secrets}/${state.stats.totalSecrets || 0}`;

    const stEl = el('hudStatus');
    if (state.desync) {
        stEl.textContent = 'DESYNC';
        stEl.className = 'kpi-val bad';
    } else {
        stEl.textContent = state.savedTics > 0 ? `OK (+${state.savedTics}t)` : 'OK (v1.9)';
        stEl.className = 'kpi-val ok';
    }

    const slider = el('ticSlider');
    slider.max = String(total);
    slider.value = String(cur);

    const ov = el('hud3dOverlay');
    if (ov) {
        const ang = Math.round(((pt.angleDeg ?? 0) % 360 + 360) % 360);
        const spd = pt.speed || 0;
        const tech = spd >= 32.5 ? 'WALLRUN' : (spd >= 23.0 ? 'SR50' : (spd >= 16.0 ? 'SR40' : ''));
        let ghostDeltaHtml = '';
        if (Array.isArray(state.ghostTrace) && state.ghostTrace.length > 0) {
            const gPt = state.ghostTrace[Math.min(state.ghostTrace.length - 1, cur - 1)];
            if (gPt) {
                const distDelta = Math.round(Math.hypot((pt.x || 0) - gPt.x, (pt.y || 0) - gPt.y));
                const tDelta = state.ghostMeta ? (total - state.ghostMeta.totalTics) : 0;
                const tTxt = tDelta === 0 ? '0t' : (tDelta > 0 ? `+${tDelta}t` : `${tDelta}t`);
                ghostDeltaHtml = ` · <span style="color:#e879f9">👻 ${tTxt} (${distDelta}u)</span>`;
            }
        }
        ov.innerHTML = `X:${Math.round(pt.x || 0)} Y:${Math.round(pt.y || 0)} · ${ang}°${tech ? ` · <b>${tech}</b>` : ''}${ghostDeltaHtml}`;
    }

    if (state.proOpen) {
        // Populate 9-row XDRE table centered on Tic T only when Pro Drawer is visible
        const tbody = el('xdreBody');
        tbody.innerHTML = '';
        const start = Math.max(1, Math.min(Math.max(1, total - 8), cur - 4));
        const end = Math.min(total, start + 8);
        for (let t = start; t <= end; t++) {
            const cmd = state.tics[t - 1] || { forwardmove: 0, sidemove: 0, angleturn: 0, buttons: 0 };
            const trPt = state.trace[t - 1] || { speed: 0, prndIndex: 0 };
            const prevPt = state.trace[Math.max(0, t - 2)] || trPt;
            const btnTxt = `${(cmd.buttons & 2) ? 'U' : ''}${(cmd.buttons & 1) ? 'A' : ''}` || '-';
            const spdT = trPt.speed || 0;
            const isWallrun = spdT >= 32.5;
            const isSr50 = Math.abs(cmd.forwardmove) === 50 && Math.abs(cmd.sidemove) === 50 && cmd.angleturn === 0;
            const isSr40 = !isSr50 && Math.abs(cmd.forwardmove) === 50 && Math.abs(cmd.sidemove) >= 40;
            const isTurnLoss = cmd.angleturn !== 0 && Math.abs(cmd.sidemove) >= 40;
            const tags = [];
            if (isWallrun) tags.push('<span class="tag-pill wall">WALL</span>');
            else if (isSr50) tags.push('<span class="tag-pill sr50">SR50</span>');
            else if (isSr40) tags.push('<span class="tag-pill">SR40</span>');
            if (isTurnLoss) tags.push('<span class="tag-pill ev">T-LOSS</span>');
            if (cmd.buttons & 2) tags.push('<span class="tag-pill ev">USE</span>');
            if (cmd.buttons & 1) tags.push('<span class="tag-pill ev">ATK</span>');
            if ((trPt.kills || 0) > (prevPt.kills || 0)) tags.push('<span class="tag-pill ev">KILL</span>');
            if ((trPt.secrets || 0) > (prevPt.secrets || 0)) tags.push('<span class="tag-pill ev">SEC</span>');
            if (t === total && state.exited) tags.push('<span class="tag-pill sr50">EXIT</span>');

            const row = document.createElement('tr');
            const cls = [t === cur ? 'active-tic' : '', isWallrun ? 'tic-wallrun' : (isSr50 ? 'tic-sr50' : ''), isTurnLoss ? 'tic-turnloss' : ''].filter(Boolean).join(' ');
            if (cls) row.className = cls;
            row.innerHTML = `<td>${t}</td><td>${cmd.forwardmove}</td><td>${cmd.sidemove}</td><td>${cmd.angleturn}</td><td>${btnTxt}</td><td>${spdT.toFixed(1)}</td><td>#${trPt.prndIndex ?? 0}</td><td>${tags.join(' ') || '-'}</td>`;
            row.addEventListener('click', () => setCursorTic(t, true));
            tbody.appendChild(row);
        }

        // Update PRNG Inspector (P_Random LUT)
        const prngSum = el('prngSummary');
        const prngRolls = el('prngRolls');
        if (prngSum && prngRolls) {
            const p = state.cursorPrng;
            if (p && Array.isArray(p.rolls)) {
                prngSum.textContent = `idx=${pt.prndIndex ?? p.prndIndex ?? 0} · Próximo Hitscan=${p.nextBulletDmg} HP · Proyectil=${p.nextProjMult}x`;
                prngRolls.innerHTML = p.rolls.map(r => `<span class="prng-cell ${r.highRoll ? 'high' : ''}" title="idx ${r.index} | Hitscan ${r.bulletDmg} HP | Proj ${r.projMult}x">#${r.index}:${r.raw} (${r.bulletDmg})</span>`).join('');
            }
        }

        const curCmd = state.tics[cur - 1];
        if (curCmd) {
            el('editFwd').value = curCmd.forwardmove;
            el('editSide').value = curCmd.sidemove;
            el('editTurn').value = curCmd.angleturn;
            el('editUse').checked = (curCmd.buttons & 2) !== 0;
            el('editAtk').checked = (curCmd.buttons & 1) !== 0;
        }
    }

    if (state.coachStatus) {
        el('coachBadge').textContent = state.coachStatus.badge;
    }

    render3DViewport();
    renderMinimap();
}

async function fetchFullState() {
    const s = await apiJson('/api/state');
    applyFullState(s);
}

function applyFullState(s) {
    if (!s || !s.map) return;
    if (s.history) updateHistoryButtons(s.history);
    state.revision = s.revision || state.revision;
    state.wad = s.wad || state.wad;
    state.map = s.map || state.map;
    state.category = s.category || state.category;
    state.tasMode = s.tasMode || 'vanilla';
    state.currentTic = s.currentTic || 1;
    state.totalTics = s.totalTics || (s.trace ? s.trace.length : 1);
    state.stats = s.stats || state.stats;
    state.savedTics = s.savedTics || 0;
    state.desync = Boolean(s.desync);
    state.coachStatus = s.coachStatus || state.coachStatus;
    if (s.lastCoachDecision) renderCoachDecision(s.lastCoachDecision);
    if (s.cursorPrng) state.cursorPrng = s.cursorPrng;
    if (s.complevel) {
        state.complevel = s.complevel;
        if (el('complevelSelect')) el('complevelSelect').value = String(s.complevel);
    }
    if ('ghostMeta' in s) {
        state.ghostMeta = s.ghostMeta;
        if (!s.ghostMeta) state.ghostTrace = null;
        if (el('ghostStatus')) el('ghostStatus').textContent = s.ghostMeta ? `Activo: ${s.ghostMeta.name}` : 'Sin ghost activo.';
    }
    if (Array.isArray(s.ghostTrace)) state.ghostTrace = s.ghostTrace;
    if (Array.isArray(s.tics)) state.tics = s.tics;
    if (Array.isArray(s.trace)) state.trace = s.trace;
    if (Array.isArray(s.waypoints)) state.waypoints = s.waypoints;
    if (Array.isArray(s.linedefs)) state.linedefs = s.linedefs;
    if (s.scene3d) state.scene3d = s.scene3d;

    const wadSel = el('wadSelect');
    const normWad = state.wad.toLowerCase().includes('doom2') ? 'doom2' : (
        state.wad.toLowerCase().includes('plutonia') ? 'plutonia' : (
            state.wad.toLowerCase().includes('tnt') ? 'tnt' : 'doom1'
        )
    );
    if (wadSel.value !== normWad) wadSel.value = normWad;
    populateMapOptions(normWad, state.map);
    el('catSelect').value = state.category;
    el('tasModeSelect').value = state.tasMode;
    if (s.lastMessage) setStatus(s.lastMessage);

    updateHUDAndTable();
}

let syncTimer = null;
function setCursorTic(newTic, pushToServer = true) {
    const total = Math.max(1, state.totalTics);
    state.currentTic = Math.max(1, Math.min(total, Math.round(newTic)));
    updateHUDAndTable();
    if (pushToServer) {
        clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            apiJson('/api/state', 'POST', { currentTic: state.currentTic, compact: true }).catch(() => {});
        }, 35);
    }
}

// =========================================================================
// UI EVENT WIRING
// =========================================================================
function initUI() {
    populateMapOptions('doom1', 'E1M1');

    // Macro buttons + bilingual ES/EN tooltips
    const pal = el('macroPalette');
    for (const m of MACROS_UI) {
        const b = document.createElement('button');
        b.className = 'btn';
        b.textContent = m.short;
        b.title = m.tip;
        b.addEventListener('mouseenter', () => { el('macroTooltip').textContent = m.tip; });
        b.addEventListener('click', async () => {
            const span = Math.max(1, Number(el('macroSpan').value || 10));
            setStatus(`Aplicando macro ${m.short} en tics ${state.currentTic}..${state.currentTic + span - 1}...`);
            const res = await apiJson('/api/splice', 'POST', {
                ops: [{ op: 'apply_trick', trick: m.id, startTic: state.currentTic, endTic: state.currentTic + span - 1 }]
            });
            if (res.ok && res.state) applyFullState(res.state);
        });
        pal.appendChild(b);
    }

    // Pro Mode toggle & 4 Tabs
    el('btnTogglePro').addEventListener('click', () => {
        state.proOpen = !state.proOpen;
        el('workspace').classList.toggle('pro-open', state.proOpen);
        el('btnTogglePro').classList.toggle('btn-purple', state.proOpen);
        if (state.proOpen) updateHUDAndTable();
    });

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-btn').forEach(x => x.classList.remove('active'));
            document.querySelectorAll('.tab-body').forEach(x => x.classList.remove('active'));
            btn.classList.add('active');
            el(btn.dataset.tab).classList.add('active');
        });
    });

    // Top bar selectors
    el('wadSelect').addEventListener('change', async () => {
        const w = el('wadSelect').value;
        const defaultMap = w === 'doom1' ? 'E1M1' : 'MAP01';
        populateMapOptions(w, defaultMap);
        const res = await apiJson('/api/state', 'POST', { wad: w, map: defaultMap, category: el('catSelect').value });
        if (res.state) applyFullState(res.state);
    });

    el('mapSelect').addEventListener('change', async () => {
        const val = el('mapSelect').value;
        if (val.startsWith('EPISODE_')) {
            const ep = val.split('_')[1];
            const firstMap = el('wadSelect').value === 'doom1' ? `E${ep}M1` : 'MAP01';
            const res = await apiJson('/api/state', 'POST', { episodePreset: ep, map: firstMap });
            if (res.state) applyFullState(res.state);
            setStatus(`Episodio ${ep} seleccionado — usa ⚡ Auto-Optimizar o 🏁 Episodio Completo.`);
        } else {
            const res = await apiJson('/api/state', 'POST', { map: val, episodePreset: '' });
            if (res.state) applyFullState(res.state);
        }
    });

    el('catSelect').addEventListener('change', async () => {
        const res = await apiJson('/api/state', 'POST', { category: el('catSelect').value });
        if (res.state) applyFullState(res.state);
    });

    // 2 Primary Simple-Mode Buttons
    el('btnShave').addEventListener('click', async () => {
        const mapVal = el('mapSelect').value;
        if (mapVal.startsWith('EPISODE_')) {
            const ep = mapVal.split('_')[1];
            setStatus(`⚡ Optimizando Episodio ${ep} completo...`);
            await apiJson('/api/run', 'POST', { action: 'campaign', episode: ep });
            return;
        }
        el('btnShave').disabled = true;
        setStatus(`⚡ Auto-Optimizando ${state.map} [${state.category}] en Vanilla v1.9...`);
        try {
            const res = await apiJson('/api/run', 'POST', { action: 'shave', iters: 40 });
            if (res.error) setStatus(`Aviso: ${res.error}`);
        } finally {
            setTimeout(() => { el('btnShave').disabled = false; }, 1200);
        }
    });

    el('btnFocus3D').addEventListener('click', () => {
        state.playing = !state.playing;
        el('btnPlay').textContent = state.playing ? '⏸ Pause' : '▶ Play';
    });

    // Transport controls
    el('btnStepStart').addEventListener('click', () => setCursorTic(1, true));
    el('btnStepM10').addEventListener('click', () => setCursorTic(state.currentTic - 10, true));
    el('btnStepM1').addEventListener('click', () => setCursorTic(state.currentTic - 1, true));
    el('btnStepP1').addEventListener('click', () => setCursorTic(state.currentTic + 1, true));
    el('btnStepP10').addEventListener('click', () => setCursorTic(state.currentTic + 10, true));
    el('btnStepEnd').addEventListener('click', () => setCursorTic(state.totalTics, true));
    el('playSpeed').addEventListener('change', e => {
        state.playSpeed = Number(e.target.value || 1);
    });
    el('ticSlider').addEventListener('input', e => setCursorTic(Number(e.target.value), true));
    el('btnPlay').addEventListener('click', () => {
        state.playing = !state.playing;
        el('btnPlay').textContent = state.playing ? '⏸ Pause' : '▶ Play';
    });

    const chkTex = el('chkWadTextures');
    if (chkTex) chkTex.checked = state.useWadTextures;
    chkTex?.addEventListener('change', e => {
        state.useWadTextures = e.target.checked;
        try { localStorage.setItem('doomforge_wad_tex', state.useWadTextures ? '1' : '0'); } catch {}
        render3DViewport();
        toast(state.useWadTextures ? '🧱 Texturas WAD reales activadas' : '⚡ Modo 60 FPS vectorial activo');
    });

    el('btnGhostQuick')?.addEventListener('click', async () => {
        const act = state.ghostMeta ? 'clear' : 'capture_current';
        const res = await apiJson('/api/ghost', 'POST', { action: act });
        if (res.ok && res.state) {
            applyFullState(res.state);
            toast(act === 'clear' ? '🧹 Ghost limpiado' : '👻 Ghost fijado del intento actual');
        }
    });

    el('btnUndo').addEventListener('click', () => doHistory('undo'));
    el('btnRedo').addEventListener('click', () => doHistory('redo'));

    // Global TAS editor shortcuts when not typing in inputs or takeover mode
    window.addEventListener('keydown', e => {
        if (state.takeoverActive) return;
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

        if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); doHistory('undo'); return; }
        if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey))) { e.preventDefault(); doHistory('redo'); return; }

        if (e.code === 'Space') {
            e.preventDefault();
            state.playing = !state.playing;
            el('btnPlay').textContent = state.playing ? '⏸ Pause' : '▶ Play';
        } else if (e.code === 'ArrowLeft') {
            e.preventDefault();
            setCursorTic(state.currentTic - (e.shiftKey ? 10 : 1), true);
        } else if (e.code === 'ArrowRight') {
            e.preventDefault();
            setCursorTic(state.currentTic + (e.shiftKey ? 10 : 1), true);
        } else if (e.code === 'Home') {
            e.preventDefault();
            setCursorTic(1, true);
        } else if (e.code === 'End') {
            e.preventDefault();
            setCursorTic(state.totalTics, true);
        } else if (e.code === 'KeyP') {
            el('btnTogglePro').click();
        }
    });

    // Minimap click -> jump to nearest trajectory tic
    miniCanvas.addEventListener('click', e => {
        if (!miniCanvas._proj || state.trace.length === 0) return;
        const rect = miniCanvas.getBoundingClientRect();
        const sx = (e.clientX - rect.left) * (miniCanvas.width / rect.width);
        const sy = (e.clientY - rect.top) * (miniCanvas.height / rect.height);
        const { minX, minY, scale, pad, H } = miniCanvas._proj;
        const wx = minX + (sx - pad) / scale;
        const wy = minY + (H - pad - sy) / scale;
        let bestTic = 1, bestD = Infinity;
        for (let i = 0; i < state.trace.length; i++) {
            const d = Math.hypot(state.trace[i].x - wx, state.trace[i].y - wy);
            if (d < bestD) { bestD = d; bestTic = i + 1; }
        }
        setCursorTic(bestTic, true);
    });

    // Tab 1: Direct Splice, Live Manual Takeover, Micro Brute-Force
    el('btnSpliceTic').addEventListener('click', async () => {
        const btns = (el('editUse').checked ? 2 : 0) | (el('editAtk').checked ? 1 : 0);
        const res = await apiJson('/api/splice', 'POST', {
            currentTic: state.currentTic,
            ops: [{
                op: 'set_range',
                startTic: state.currentTic,
                endTic: state.currentTic,
                forwardmove: Number(el('editFwd').value || 0),
                sidemove: Number(el('editSide').value || 0),
                angleturn: Number(el('editTurn').value || 0),
                buttons: btns
            }]
        });
        if (res.ok && res.state) applyFullState(res.state);
    });

    el('btnBruteforce').addEventListener('click', async () => {
        const span = Math.max(2, Math.min(35, Number(el('bfSpan').value || 12)));
        setStatus(`🔍 Micro Brute-Forcer probando variantes WASM en [${state.currentTic}..${state.currentTic + span}]...`);
        const res = await apiJson('/api/splice', 'POST', {
            ops: [{ op: 'bruteforce_window', startTic: state.currentTic, endTic: state.currentTic + span }]
        });
        if (res.ok && res.state) applyFullState(res.state);
    });

    el('btnTakeover').addEventListener('click', async () => {
        if (!state.takeoverActive) {
            state.playing = false;
            state.takeoverActive = true;
            state.takeoverStartTic = state.currentTic;
            state.takeoverTics = [];
            el('takeoverBanner').classList.add('active');
            el('btnTakeover').textContent = '⏹ Detener y Re-Enganchar Demo';
            setStatus(`🎮 Grabando tics manuales desde Tic ${state.currentTic}... Usa WASD / Flechas / E / Espacio.`);
        } else {
            state.takeoverActive = false;
            el('takeoverBanner').classList.remove('active');
            el('btnTakeover').textContent = '🎮 Grabar Teclado desde Tic T (WASD/Flechas/E/Espacio)';
            if (state.takeoverTics.length > 0) {
                setStatus(`Empalmando ${state.takeoverTics.length} tics manuales en WASM...`);
                const res = await apiJson('/api/splice', 'POST', {
                    ops: [{
                        op: 'splice_manual',
                        startTic: state.takeoverStartTic,
                        tics: state.takeoverTics,
                        replaceCount: state.takeoverTics.length
                    }]
                });
                if (res.ok && res.state) applyFullState(res.state);
            }
        }
    });

    window.addEventListener('keydown', e => {
        if (!state.takeoverActive) return;
        state.heldKeys.add(e.code);
        if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', e => state.heldKeys.delete(e.code));

    // Tab 2: Physics, Waypoints, NEAT, Campaign, Gemini Decision Coach
    el('tasModeSelect').addEventListener('change', async () => {
        const res = await apiJson('/api/state', 'POST', { tasMode: el('tasModeSelect').value });
        if (res.state) applyFullState(res.state);
    });

    el('btnLoadWaypoints').addEventListener('click', async () => {
        const src = el('wpSourceSelect').value;
        setStatus(`Extrayendo waypoints (${src})...`);
        const res = await apiJson(`/api/waypoints?wad=${encodeURIComponent(state.wad)}&map=${encodeURIComponent(state.map)}&source=${src}&category=${state.category}`);
        if (res.ok) setStatus(`Waypoints listos: ${res.count} nodos (${res.source}).`);
    });

    el('btnRunNeat').addEventListener('click', async () => {
        const gens = Number(el('trainIters').value || 20);
        await apiJson('/api/run', 'POST', { action: 'neat', generations: gens });
    });

    el('btnRunCampaign').addEventListener('click', async () => {
        const ep = state.map.startsWith('E') ? state.map[1] : '1';
        await apiJson('/api/run', 'POST', { action: 'campaign', episode: ep, iters: Number(el('trainIters').value || 30) });
    });

    el('btnAskCoach').addEventListener('click', async () => {
        el('coachOutput').textContent = 'Consultando gemini-decision-1...';
        const res = await apiJson('/api/run', 'POST', { action: 'coach' });
        if (res.ok && res.decision) {
            renderCoachDecision(res.decision);
        }
    });

    el('btnApplyCoach')?.addEventListener('click', async () => {
        const d = state.lastCoachDecision;
        if (!d) return;
        const radMap = { tight_3_tics: 3, medium_8_tics: 8, wide_15_tics: 15 };
        const span = radMap[d.searchRadius] || 8;
        const tech = d.targetTechnique || 'sr50_straight_optimize';
        setStatus(`✨ Aplicando sugerencia Coach (${tech}, ${span} tics)...`);
        const res = await apiJson('/api/splice', 'POST', {
            ops: [{ op: 'bruteforce_window', startTic: state.currentTic, endTic: state.currentTic + span }]
        });
        if (res.ok && res.state) {
            applyFullState(res.state);
            toast(`✨ Ventana [${state.currentTic}..${state.currentTic + span}] optimizada (${tech})`);
        }
    });

    // Tab 3: WADs & DSDA
    apiJson('/api/wads').then(res => {
        const sel = el('localWadList');
        sel.innerHTML = '';
        for (const w of (res.localWads || [])) {
            const o = document.createElement('option');
            o.value = w.path;
            o.textContent = `${w.name} (${w.sizeKB} KB)`;
            sel.appendChild(o);
        }
    }).catch(() => {});

    el('btnLoadLocalWad').addEventListener('click', async () => {
        const p = el('customWadPath').value.trim() || el('localWadList').value;
        if (!p) return;
        const res = await apiJson('/api/wads', 'POST', { localPath: p });
        if (res.ok) await fetchFullState();
        else setStatus(`Error WAD: ${res.error}`);
    });

    el('btnRegisterWad').addEventListener('click', async () => {
        const slug = el('dsdaSlug').value.trim();
        if (!slug) return;
        const res = await apiJson('/api/wads', 'POST', { slug });
        setStatus(res.error ? `Error DSDA: ${res.error}` : `Slug DSDA registrado: ${slug}`);
    });

    el('btnHarvestSeed').addEventListener('click', async () => {
        const slug = el('dsdaSlug').value.trim() || state.wad;
        setStatus(`🌐 Cosechando demo DSDA para ${state.map} [${state.category}]...`);
        const res = await apiJson('/api/wads', 'POST', { harvestSeed: true, slug, map: state.map, category: state.category });
        if (res.ok) await fetchFullState();
        else setStatus(`Aviso DSDA: ${res.error}`);
    });

    // Tab 4: Export, Verify & Media
    el('btnExportLmp').addEventListener('click', () => {
        window.location.href = '/api/download-lmp';
    });

    el('btnVerifyRun').addEventListener('click', async () => {
        const cl = Number(el('complevelSelect')?.value || 3);
        const res = await apiJson('/api/run', 'POST', { action: 'verify', complevel: cl });
        if (res.ok) {
            el('exportLog').textContent = `Verificado (cl${res.complevel || cl}): ${res.verified ? 'DETERMINISTA 100% (run1==run2)' : 'DESYNC'} | Exited=${res.exited} @ Tic ${res.exitTic || '-'}${res.dsdaExeFound ? ' | dsda-doom.exe OK' : ''}`;
        }
    });

    el('btnPlayDsda')?.addEventListener('click', async () => {
        const cl = Number(el('complevelSelect')?.value || 3);
        const res = await apiJson('/api/run', 'POST', { action: 'play_dsda', complevel: cl });
        if (res.ok) {
            el('exportLog').textContent = `Lanzado en dsda-doom.exe (-complevel ${res.complevel})`;
            toast(`▶ Lanzado en dsda-doom (cl${res.complevel})`);
        } else {
            el('exportLog').textContent = `Aviso: ${res.error || 'No se encontró dsda-doom.exe (define DSDA_DOOM_EXE).'}`;
            toast('No se encontró dsda-doom.exe');
        }
    });

    el('btnGhostCapture')?.addEventListener('click', async () => {
        const res = await apiJson('/api/ghost', 'POST', { action: 'capture_current' });
        if (res.ok && res.state) { applyFullState(res.state); toast('👻 Ghost fijado'); }
    });
    el('btnGhostClear')?.addEventListener('click', async () => {
        const res = await apiJson('/api/ghost', 'POST', { action: 'clear' });
        if (res.ok && res.state) { applyFullState(res.state); toast('🧹 Ghost limpiado'); }
    });
    el('ghostFileInput')?.addEventListener('change', async e => {
        const f = e.target.files?.[0];
        if (!f) return;
        const buf = new Uint8Array(await f.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        const res = await apiJson('/api/ghost', 'POST', { action: 'load', name: f.name, lmpBase64: btoa(bin) });
        if (res.ok && res.state) { applyFullState(res.state); toast(`👻 Ghost cargado: ${f.name}`); }
        else toast(res.error || 'Error cargando Ghost .lmp');
    });

    el('btnMakeGif').addEventListener('click', async () => {
        el('exportLog').textContent = 'Renderizando GIF 3D real...';
        const res = await apiJson('/api/run', 'POST', { action: 'gif' });
        if (res.ok && res.gif) {
            el('exportLog').textContent = `GIF creado: docs/doomforge_demo.gif (${Math.round(res.gif.bytes / 1024)} KB, ${res.gif.frames} cuadros).`;
        }
    });
}

// 35 Hz playback (with variable speed) & live manual takeover loop
let lastFrameTs = performance.now();
let ticAccum = 0;
function playbackLoop(now) {
    const dt = Math.min(100, now - lastFrameTs);
    lastFrameTs = now;

    if (state.takeoverActive) {
        ticAccum += dt;
        const stepMs = 1000 / 35;
        while (ticAccum >= stepMs) {
            ticAccum -= stepMs;
            let fwd = 0, side = 0, turn = 0, btns = 0;
            if (state.heldKeys.has('KeyW') || state.heldKeys.has('ArrowUp')) fwd += 50;
            if (state.heldKeys.has('KeyS') || state.heldKeys.has('ArrowDown')) fwd -= 50;
            if (state.heldKeys.has('KeyD')) side += 40;
            if (state.heldKeys.has('KeyA')) side -= 40;
            if (state.heldKeys.has('ArrowLeft')) turn += 4 * 256;
            if (state.heldKeys.has('ArrowRight')) turn -= 4 * 256;
            if (state.heldKeys.has('KeyE')) btns |= 2;
            if (state.heldKeys.has('Space')) btns |= 1;
            state.takeoverTics.push({ forwardmove: fwd, sidemove: side, angleturn: turn, buttons: btns });
            if (state.currentTic < state.totalTics) {
                state.currentTic++;
                updateHUDAndTable();
            }
        }
    } else if (state.playing && state.totalTics > 1) {
        ticAccum += dt * (state.playSpeed || 1);
        const stepMs = 1000 / 35;
        if (ticAccum >= stepMs) {
            const steps = Math.floor(ticAccum / stepMs);
            ticAccum -= steps * stepMs;
            let next = state.currentTic + steps;
            if (next > state.totalTics) next = 1;
            setCursorTic(next, next % 10 === 0);
        }
    } else {
        ticAccum = 0;
    }
    requestAnimationFrame(playbackLoop);
}
requestAnimationFrame(playbackLoop);

// Connect SSE `/api/events` so Applet Python <-> Web Studio 3D move in instant lockstep!
function connectSSE() {
    setConnStatus('');
    const es = new EventSource('/api/events');
    es.onopen = () => setConnStatus('connected');
    es.onmessage = async ev => {
        try {
            const msg = JSON.parse(ev.data);
            if (!msg.summary) return;
            if (msg.type === 'job_started' || msg.type === 'job_progress') setConnStatus('busy');
            else setConnStatus('connected');

            if (msg.type === 'map_loaded' || msg.type === 'job_finished' || state.trace.length === 0 || msg.summary.map !== state.map || msg.summary.totalTics !== state.totalTics) {
                await fetchFullState();
            } else {
                state.currentTic = msg.summary.currentTic || state.currentTic;
                state.desync = Boolean(msg.summary.desync);
                state.savedTics = msg.summary.savedTics || 0;
                if (msg.summary.lastMessage) setStatus(msg.summary.lastMessage);
                updateHUDAndTable();
            }
        } catch {}
    };
    es.onerror = () => {
        setConnStatus('error');
        es.close();
        setTimeout(connectSSE, 2000);
    };
}

initUI();
fetchFullState().then(connectSSE);
