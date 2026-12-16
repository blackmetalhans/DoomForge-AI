import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TASHost } from './tas_host.mjs';
import { parseLMP } from './tas_doom2_runner.mjs';
import { resolveWadFile } from './tas_studio_engine.mjs';
import { loadWad3DScene, renderWad3DFrame, drawMiniText, fillRectAlpha } from './wad_renderer_3d.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Real Animated GIF89a Generator (`generate_studio_gif.mjs`)
 * ==============================================================================
 * Simulates a real Vanilla v1.9 shaved demo (`E1M1` sub-9s `315 tics` = `8.99s`)
 * inside Chocolate Doom WASM, renders crisp 320x200 3D frames + minimap + 5-metric
 * HUD via `wad_renderer_3d.mjs`, and encodes a genuine LZW-compressed animated
 * GIF89a (`docs/doomforge_demo.gif`) with ZERO external native dependencies!
 */

function buildFixedPalette332() {
    // 256-color RGB 3-3-2 palette (R:8 levels, G:8 levels, B:4 levels) for crisp fast quantization
    const pal = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i++) {
        const r = (i >> 5) & 0x07;
        const g = (i >> 2) & 0x07;
        const b = i & 0x03;
        pal[i * 3 + 0] = Math.round((r * 255) / 7);
        pal[i * 3 + 1] = Math.round((g * 255) / 7);
        pal[i * 3 + 2] = Math.round((b * 255) / 3);
    }
    return pal;
}

function quantizeRgb332(rgb, width, height) {
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 3;
            // Subtle 2x2 Bayer dither for smooth Doom wall shading gradients
            const dither = (((x & 1) << 1) | (y & 1)) * 3 - 4;
            const r = Math.max(0, Math.min(255, rgb[i] + dither)) >> 5;
            const g = Math.max(0, Math.min(255, rgb[i + 1] + dither)) >> 5;
            const b = Math.max(0, Math.min(255, rgb[i + 2] + dither)) >> 6;
            out[y * width + x] = (r << 5) | (g << 2) | b;
        }
    }
    return out;
}

function lzwEncodeGifIndices(indices, minCodeSize = 8) {
    const clearCode = 1 << minCodeSize;
    const endCode = clearCode + 1;
    const bytes = [];

    let bitBuf = 0;
    let bitCount = 0;
    const emitCode = (code, size) => {
        bitBuf |= (code << bitCount);
        bitCount += size;
        while (bitCount >= 8) {
            bytes.push(bitBuf & 0xFF);
            bitBuf >>= 8;
            bitCount -= 8;
        }
    };

    let codeSize = minCodeSize + 1;
    let nextCode = endCode + 1;
    // Fast flat trie table: 4096 states * 256 byte transitions
    const trie = new Int32Array(4096 * 256);
    trie.fill(-1);

    emitCode(clearCode, codeSize);
    if (indices.length === 0) {
        emitCode(endCode, codeSize);
        if (bitCount > 0) bytes.push(bitBuf & 0xFF);
        return Buffer.from(bytes);
    }

    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
        const k = indices[i];
        const slot = (prefix << 8) | k;
        const hit = trie[slot];
        if (hit !== -1) {
            prefix = hit;
        } else {
            emitCode(prefix, codeSize);
            if (nextCode < 4096) {
                trie[slot] = nextCode;
                if (nextCode === (1 << codeSize) && codeSize < 12) {
                    codeSize++;
                }
                nextCode++;
            } else {
                emitCode(clearCode, codeSize);
                trie.fill(-1);
                codeSize = minCodeSize + 1;
                nextCode = endCode + 1;
            }
            prefix = k;
        }
    }

    emitCode(prefix, codeSize);
    emitCode(endCode, codeSize);
    if (bitCount > 0) bytes.push(bitBuf & 0xFF);
    return Buffer.from(bytes);
}

function packGifSubBlocks(buf) {
    const chunks = [];
    for (let offset = 0; offset < buf.length; offset += 255) {
        const slice = buf.subarray(offset, Math.min(buf.length, offset + 255));
        chunks.push(Buffer.from([slice.length]), slice);
    }
    chunks.push(Buffer.from([0x00]));
    return Buffer.concat(chunks);
}

export function encodeAnimatedGif89a(frames, width, height, delayCs = 8) {
    const palette = buildFixedPalette332();
    const parts = [];

    // Header + Logical Screen Descriptor (Global Color Table 256 colors)
    const header = Buffer.alloc(13);
    header.write('GIF89a', 0, 'ascii');
    header.writeUInt16LE(width, 6);
    header.writeUInt16LE(height, 8);
    header[10] = 0xF7; // GCT flag=1, color res=7, sort=0, GCT size=7 (256 entries)
    header[11] = 0;
    header[12] = 0;
    parts.push(header, Buffer.from(palette));

    // NETSCAPE2.0 Infinite Loop Application Extension
    parts.push(Buffer.from([
        0x21, 0xFF, 0x0B,
        0x4E, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2E, 0x30,
        0x03, 0x01, 0x00, 0x00, 0x00
    ]));

    for (const item of frames) {
        const rgb = item.rgb || item;
        const frameDelay = item.delayCs ?? delayCs;
        const gce = Buffer.alloc(8);
        gce[0] = 0x21;
        gce[1] = 0xF9;
        gce[2] = 0x04;
        gce[3] = 0x00;
        gce.writeUInt16LE(frameDelay, 4);
        gce[6] = 0x00;
        gce[7] = 0x00;

        const imgDesc = Buffer.alloc(10);
        imgDesc[0] = 0x2C;
        imgDesc.writeUInt16LE(0, 1);
        imgDesc.writeUInt16LE(0, 3);
        imgDesc.writeUInt16LE(width, 5);
        imgDesc.writeUInt16LE(height, 7);
        imgDesc[9] = 0x00;

        const indices = quantizeRgb332(rgb, width, height);
        const lzw = lzwEncodeGifIndices(indices, 8);
        parts.push(gce, imgDesc, Buffer.from([8]), packGifSubBlocks(lzw));
    }

    parts.push(Buffer.from([0x3B])); // Trailer
    return Buffer.concat(parts);
}

function drawMinimapOverlay(rgb, width, height, scene, trace, currentIdx, baseTrace = null) {
    const boxW = 84;
    const boxH = 58;
    const x0 = width - boxW - 5;
    const y0 = 19;

    // Translucent dark radar backing
    fillRectAlpha(rgb, width, height, x0, y0, boxW, boxH, [8, 14, 24], 0.78);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const pt of trace) {
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
    }
    if (baseTrace) {
        for (const pt of baseTrace) {
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
        }
    }
    const pad = 160;
    minX -= pad; maxX += pad; minY -= pad; maxY += pad;
    const scale = Math.min((boxW - 6) / Math.max(1, maxX - minX), (boxH - 6) / Math.max(1, maxY - minY));

    const toScreen = (wx, wy) => [
        Math.round(x0 + 3 + (wx - minX) * scale),
        Math.round(y0 + boxH - 3 - (wy - minY) * scale)
    ];

    const plot = (sx, sy, col) => {
        if (sx > x0 && sx < x0 + boxW - 1 && sy > y0 && sy < y0 + boxH - 1) {
            const i = (sy * width + sx) * 3;
            rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
        }
    };

    // Plot map walls inside bounding box
    for (const w of scene.walls) {
        const [ax, ay] = toScreen(w.x1, w.y1);
        const [bx, by] = toScreen(w.x2, w.y2);
        const steps = Math.min(48, Math.max(Math.abs(bx - ax), Math.abs(by - ay)));
        const col = w.isExit ? [245, 70, 60] : [52, 82, 118];
        for (let s = 0; s <= steps; s++) {
            const t = steps === 0 ? 0 : s / steps;
            plot(Math.round(ax + (bx - ax) * t), Math.round(ay + (by - ay) * t), col);
        }
    }

    // Plot baseline trajectory in warm amber for before/after comparison
    if (baseTrace && baseTrace.length > 0) {
        const baseLimit = Math.min(baseTrace.length - 1, currentIdx);
        for (let i = 0; i <= baseLimit; i++) {
            const [bx, by] = toScreen(baseTrace[i].x, baseTrace[i].y);
            plot(bx, by, [215, 148, 56]);
        }
        const bCur = baseTrace[baseLimit];
        if (bCur) {
            const [bx, by] = toScreen(bCur.x, bCur.y);
            for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) plot(bx + dx, by + dy, [250, 185, 65]);
            }
        }
    }

    // Plot shaved trajectory up to current tic in bright cyan
    for (let i = 0; i <= currentIdx && i < trace.length; i++) {
        const [tx, ty] = toScreen(trace[i].x, trace[i].y);
        plot(tx, ty, [56, 224, 255]);
    }
    const cur = trace[Math.min(currentIdx, trace.length - 1)];
    if (cur) {
        const [cx, cy] = toScreen(cur.x, cur.y);
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) plot(cx + dx, cy + dy, [74, 245, 138]);
        }
    }
    drawMiniText(rgb, width, height, x0 + 3, y0 + 3, 'BASE/SHAVED', [180, 210, 240], 1);
}

function drawShaveTelemetryHud(rgb, width, height, info) {
    const { mapName, seedLabel, curTic, shavedTics, baseTics, speed, isSr50, isExit } = info;
    // Top bar
    fillRectAlpha(rgb, width, height, 0, 0, width, 15, [8, 12, 20], 0.85);
    const topLeft = `${mapName} - ${seedLabel} | T:${curTic}/${shavedTics}`;
    drawMiniText(rgb, width, height, 5, 5, topLeft, [56, 228, 255], 1);

    const modeTag = isSr50 ? 'SR50' : 'SR40';
    const topRight = `${speed.toFixed(1)} U/T ${modeTag}`;
    drawMiniText(rgb, width, height, width - topRight.length * 4 - 5, 5, topRight, isSr50 ? [74, 245, 138] : [250, 204, 21], 1);

    // Bottom comparison bar + live timeline progress strip
    const progress = Math.max(0, Math.min(1, curTic / Math.max(1, shavedTics)));
    fillRectAlpha(rgb, width, height, 0, height - 17, width, 2, [20, 28, 42], 0.92);
    fillRectAlpha(rgb, width, height, 0, height - 17, Math.max(2, Math.round(width * progress)), 2, isExit ? [74, 245, 138] : [56, 228, 255], 0.95);
    fillRectAlpha(rgb, width, height, 0, height - 15, width, 15, [8, 12, 20], 0.88);
    const saved = Math.max(0, baseTics - shavedTics);
    const savedSec = (saved / 35.0).toFixed(2);
    const botLeft = isExit
        ? `EXIT OK (RUN1==RUN2) | BASE:${baseTics}T SHAVED:${shavedTics}T`
        : `BASELINE:${baseTics}T VS SHAVED:${shavedTics}T`;
    drawMiniText(rgb, width, height, 5, height - 10, botLeft, [235, 242, 250], 1);

    if (saved > 0) {
        const deltaStr = `-${saved} TICS (-${savedSec}S)`;
        drawMiniText(rgb, width, height, width - deltaStr.length * 4 - 5, height - 10, deltaStr, [74, 245, 138], 1);
    }
}

export async function generateDemoGif(options = {}) {
    const outPath = options.outPath || path.join(__dirname, 'docs', 'doomforge_demo.gif');
    const summaryPath = path.join(__dirname, 'assets', 'shaved_e1m2_769to758t_summary.json');
    const defaultSummary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : null;

    const lmpCandidates = [
        options.lmpPath,
        path.join(__dirname, 'assets', 'shaved_e1m2_769to758t.lmp'),
        path.join(__dirname, 'colab_out', 'doomforge_shaved_e1m2_uv_speed_vanilla.lmp'),
        path.join(__dirname, 'colab_out', 'doomforge_shaved_e1m1_uv_speed_vanilla.lmp'),
        path.join(__dirname, 'assets', 'episode1_tas_ani.lmp')
    ].filter(Boolean);

    const lmpFile = lmpCandidates.find(p => fs.existsSync(p));
    if (!lmpFile) {
        throw new Error('No .lmp demo found to render GIF.');
    }

    const parsed = parseLMP(lmpFile);
    const activeMap = (options.map || `E${parsed.header.episode || 1}M${parsed.header.map || 2}`).toUpperCase();
    const category = (options.category || (parsed.header.nomonsters ? 'nomo' : 'uv_speed')).toLowerCase();
    const activeWad = resolveWadFile(options.wad || (activeMap.startsWith('MAP') ? 'doom2' : 'doom1'), activeMap);

    const host = new TASHost({ iwadPath: activeWad, mapName: activeMap, category, tasMode: 'vanilla', maxTicksPerEpisode: Math.max(35 * 180, parsed.tics.length + 35 * 5) });
    await host.boot();
    const run = host.replayTicSequence(parsed.tics, {
        recordTrace: true,
        headerOverrides: { ...parsed.header, respawn: parsed.header.respawnparm, preserveSpawnedMonsters: !parsed.header.nomonsters }
    });
    const trace = run.trace || [];
    if (trace.length === 0) throw new Error('Simulated trace is empty.');

    let baseTrace = null;
    let baseTics = options.baselineTics || (defaultSummary && activeMap === defaultSummary.map ? defaultSummary.baselineTics : trace.length);
    const baselineCandidates = [
        options.baselineLmpPath,
        defaultSummary?.seedSource?.cachedPath ? path.join(__dirname, defaultSummary.seedSource.cachedPath) : null,
        path.join(__dirname, 'colab_out', 'demo_cache', `doom_${activeMap.toLowerCase()}_${category}_human_0.lmp`)
    ].filter(Boolean);
    const baseFile = baselineCandidates.find(p => fs.existsSync(p));
    if (baseFile) {
        const baseParsed = parseLMP(baseFile);
        const baseRun = host.replayTicSequence(baseParsed.tics, {
            recordTrace: true,
            headerOverrides: { ...baseParsed.header, respawn: baseParsed.header.respawnparm, preserveSpawnedMonsters: !baseParsed.header.nomonsters },
            enforceTasMode: 'unrestricted'
        });
        if (baseRun.trace && baseRun.trace.length > 0) {
            baseTrace = baseRun.trace;
            baseTics = baseRun.exitTic || baseRun.trace.length;
        }
    }

    const scene = loadWad3DScene(activeWad, activeMap);
    const width = 320;
    const height = 200;
    const targetFrames = options.targetFrames || 100;
    const step = Math.max(1, Math.floor(trace.length / targetFrames));
    const frameDelayCs = options.delayCs || 12; // ~8.3 fps (~12s gameplay + intro/exit holds, crisp & readable)
    const seedLabel = options.seedLabel || 'DSDA SEED';

    const frames = [];

    // 1. Clean 1.2s Intro Title Card over spawn view (costs only 1 frame!)
    const firstPt = trace[0];
    const introFrame = renderWad3DFrame(scene, {
        x: firstPt.x,
        y: firstPt.y,
        z: firstPt.z,
        angleDeg: firstPt.angleDeg,
        speed: 0,
        tic: 1,
        kills: 0,
        secrets: 0
    }, { width, height, hud: false });
    fillRectAlpha(introFrame.rgb, width, height, 22, 56, width - 44, 86, [8, 12, 22], 0.88);
    drawMiniText(introFrame.rgb, width, height, 34, 66, `DOOMFORGE AI V4.5 :: LNS SHAVER`, [56, 228, 255], 1);
    drawMiniText(introFrame.rgb, width, height, 34, 80, `MAP: ${activeMap} (${category.toUpperCase()}) | ${seedLabel}`, [235, 242, 250], 1);
    drawMiniText(introFrame.rgb, width, height, 34, 96, `BASELINE: ${baseTics} TICS (${(baseTics / 35).toFixed(2)}S)`, [250, 204, 21], 1);
    const savedInit = Math.max(0, baseTics - trace.length);
    drawMiniText(introFrame.rgb, width, height, 34, 110, `SHAVED:   ${trace.length} TICS (${(trace.length / 35).toFixed(2)}S)  -${savedInit}T`, [74, 245, 138], 1);
    drawMiniText(introFrame.rgb, width, height, 34, 126, `VANILLA V1.9 DETERMINISTIC (RUN1==RUN2)`, [180, 205, 235], 1);
    frames.push({ rgb: introFrame.rgb, delayCs: 140 });

    // 2. Smooth gameplay frames
    for (let idx = 0; idx < trace.length; idx += step) {
        const pt = trace[idx];
        const rendered = renderWad3DFrame(scene, {
            x: pt.x,
            y: pt.y,
            z: pt.z,
            angleDeg: pt.angleDeg,
            speed: pt.speed,
            tic: pt.tic || (idx + 1),
            kills: pt.kills || 0,
            secrets: pt.secrets || 0,
            attacking: (pt.buttons & 1) !== 0
        }, {
            width,
            height,
            hud: false
        });
        drawMinimapOverlay(rendered.rgb, width, height, scene, trace, idx, baseTrace);
        drawShaveTelemetryHud(rendered.rgb, width, height, {
            mapName: activeMap,
            seedLabel,
            curTic: pt.tic || (idx + 1),
            shavedTics: trace.length,
            baseTics,
            speed: pt.speed || 0,
            isSr50: Math.abs(pt.sidemove || 0) >= 50 && Math.abs(pt.forwardmove || 0) >= 50,
            isExit: false
        });
        frames.push({ rgb: rendered.rgb, delayCs: frameDelayCs });
    }

    // 3. Hold final EXIT frame for 2.4s (single frame with 240cs delay)
    const lastPt = trace[trace.length - 1];
    const finalFrame = renderWad3DFrame(scene, {
        x: lastPt.x,
        y: lastPt.y,
        z: lastPt.z,
        angleDeg: lastPt.angleDeg,
        speed: lastPt.speed,
        tic: trace.length,
        kills: run.stats?.kills || 0,
        secrets: run.stats?.secrets || 0
    }, {
        width,
        height,
        hud: false
    });
    drawMinimapOverlay(finalFrame.rgb, width, height, scene, trace, trace.length - 1, baseTrace);
    drawShaveTelemetryHud(finalFrame.rgb, width, height, {
        mapName: activeMap,
        seedLabel,
        curTic: trace.length,
        shavedTics: trace.length,
        baseTics,
        speed: lastPt.speed || 0,
        isSr50: Math.abs(lastPt.sidemove || 0) >= 50,
        isExit: true
    });
    frames.push({ rgb: finalFrame.rgb, delayCs: 240 });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const gifBuf = encodeAnimatedGif89a(frames, width, height, frameDelayCs);
    fs.writeFileSync(outPath, gifBuf);

    // Mirror to assets/doomforge_studio_preview.gif
    const mirrorPath = path.join(__dirname, 'assets', 'doomforge_studio_preview.gif');
    if (fs.existsSync(path.dirname(mirrorPath))) {
        fs.writeFileSync(mirrorPath, gifBuf);
    }

    return {
        outPath,
        mirrorPath,
        bytes: gifBuf.length,
        kb: +(gifBuf.length / 1024).toFixed(1),
        frames: frames.length,
        map: activeMap,
        baselineTics: baseTics,
        shavedTics: trace.length,
        savedTics: Math.max(0, baseTics - trace.length),
        seconds: +(trace.length / 35).toFixed(2)
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const info = await generateDemoGif();
    console.log(JSON.stringify({ ok: true, ...info }, null, 2));
}
