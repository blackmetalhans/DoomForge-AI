import fs from 'fs';
import { SPECIAL_EXITS, SPECIAL_DOORS } from './wad_navigator.mjs';
import { loadWadTextures } from './wad_textures.mjs';

// Real WAD textures (TEXTURE1/2 + PNAMES, flats, COLORMAP). Set DOOMFORGE_NO_TEXTURES=1 to force flat colors.
function texPixel(rgb, idx, T, wt, u, v, row) {
    const x = (((Math.floor(u)) % wt.w) + wt.w) % wt.w;
    const y = (((Math.floor(v)) % wt.h) + wt.h) % wt.h;
    const pi = wt.cols[x][y];
    if (pi === 255) return false;
    const ci = T.colormap ? T.colormap[row * 256 + pi] : pi;
    rgb[idx] = T.palette[ci * 3];
    rgb[idx + 1] = T.palette[ci * 3 + 1];
    rgb[idx + 2] = T.palette[ci * 3 + 2];
    return true;
}
function flatPixel(rgb, idx, T, fl, wx, wy, row) {
    const pi = fl[((Math.floor(wy) & 63) << 6) | (Math.floor(wx) & 63)];
    const ci = T.colormap ? T.colormap[row * 256 + pi] : pi;
    rgb[idx] = T.palette[ci * 3];
    rgb[idx + 1] = T.palette[ci * 3 + 1];
    rgb[idx + 2] = T.palette[ci * 3 + 2];
}
function lightRow(light, dist, contrast = 0) {
    return Math.max(0, Math.min(31, 31 - (light >> 3) + Math.floor(dist / 160) + contrast));
}

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Faithful WAD 2.5D Portal / Sector Raycaster (`wad_renderer_3d.mjs`)
 * ==============================================================================
 * Reads genuine binary lumps directly from any IWAD/PWAD (`PLAYPAL`, `COLORMAP`,
 * `VERTEXES`, `LINEDEFS`, `SIDEDEFS`, `SECTORS`, `THINGS`) and renders crisp
 * 320x200 first-person 3D views synchronized with exact WASM player coordinates
 * (`x`, `y`, `z`, `angleDeg`) + optional 5-metric HUD overlay.
 *
 * Works identically in Node.js (`/api/frame` & `generate_studio_gif.mjs`) and can
 * export parsed map geometry JSON so the Web Studio 3D Canvas runs at 60 FPS
 * locally with ZERO black screen or headless WASM video traps!
 */

const wadSceneCache = new Map();

// Compact 3x5 pixel bitmap font for clean in-buffer HUD rendering (320x200)
const MINI_FONT_3X5 = {
    '0': [7, 5, 5, 5, 7], '1': [2, 6, 2, 2, 7], '2': [7, 1, 7, 4, 7],
    '3': [7, 1, 7, 1, 7], '4': [5, 5, 7, 1, 1], '5': [7, 4, 7, 1, 7],
    '6': [7, 4, 7, 5, 7], '7': [7, 1, 2, 2, 2], '8': [7, 5, 7, 5, 7],
    '9': [7, 5, 7, 1, 7], 'A': [2, 5, 7, 5, 5], 'B': [6, 5, 6, 5, 6],
    'C': [7, 4, 4, 4, 7], 'D': [6, 5, 5, 5, 6], 'E': [7, 4, 6, 4, 7],
    'F': [7, 4, 6, 4, 4], 'G': [7, 4, 5, 5, 7], 'H': [5, 5, 7, 5, 5],
    'I': [7, 2, 2, 2, 7], 'J': [1, 1, 1, 5, 7], 'K': [5, 5, 6, 5, 5],
    'L': [4, 4, 4, 4, 7], 'M': [5, 7, 7, 5, 5], 'N': [5, 7, 7, 7, 5],
    'O': [7, 5, 5, 5, 7], 'P': [7, 5, 7, 4, 4], 'Q': [7, 5, 5, 7, 3],
    'R': [6, 5, 6, 5, 5], 'S': [7, 4, 7, 1, 7], 'T': [7, 2, 2, 2, 2],
    'U': [5, 5, 5, 5, 7], 'V': [5, 5, 5, 2, 2], 'W': [5, 5, 7, 7, 5],
    'X': [5, 5, 2, 5, 5], 'Y': [5, 5, 2, 2, 2], 'Z': [7, 1, 2, 4, 7],
    '.': [0, 0, 0, 0, 2], ':': [0, 2, 0, 2, 0], '/': [1, 1, 2, 4, 4],
    '-': [0, 0, 7, 0, 0], '+': [0, 2, 7, 2, 0], '%': [5, 1, 2, 4, 5],
    '|': [2, 2, 2, 2, 2], '(': [2, 4, 4, 4, 2], ')': [2, 1, 1, 1, 2],
    ' ': [0, 0, 0, 0, 0]
};

function hashTextureColor(texName, palette) {
    if (!texName || texName === '-') return [118, 108, 96];
    const u = texName.toUpperCase();
    if (u.includes('EXIT')) return [230, 52, 42];
    if (u.includes('DOOR') || u.includes('SPCDOOR') || u.includes('BIGDOOR')) return [156, 126, 86];
    if (u.includes('SW1') || u.includes('SW2')) return [218, 178, 56];
    if (u.includes('NUKAGE') || u.includes('SFALL')) return [54, 178, 64];
    if (u.includes('LAVA') || u.includes('FIRE') || u.includes('RED')) return [205, 64, 38];
    if (u.includes('COMP') || u.includes('TEKWALL') || u.includes('LITE')) return [105, 148, 198];
    if (u.includes('STARTAN') || u.includes('STARG')) return [148, 122, 96];
    if (u.includes('BROWN') || u.includes('STONE') || u.includes('BRICK')) return [132, 114, 94];

    let h = 2166136261;
    for (let i = 0; i < u.length; i++) {
        h ^= u.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    // Map into mid-range PLAYPAL indices (avoid pure black/white extremes)
    const palIdx = 64 + (Math.abs(h) % 112);
    return [
        palette[palIdx * 3 + 0] || 128,
        palette[palIdx * 3 + 1] || 120,
        palette[palIdx * 3 + 2] || 110
    ];
}

function parseAscii8(buf, offset) {
    let s = buf.toString('latin1', offset, offset + 8);
    const z = s.indexOf('\0');
    if (z !== -1) s = s.slice(0, z);
    return s.trim().toUpperCase();
}

/**
 * Parses a WAD map + PLAYPAL into a fast renderable 3D scene structure.
 */
export function loadWad3DScene(wadPath, mapName = 'E1M1') {
    const normMap = (mapName || 'E1M1').trim().toUpperCase();
    const cacheKey = `${wadPath}::${normMap}`;
    if (wadSceneCache.has(cacheKey)) return wadSceneCache.get(cacheKey);

    const buf = fs.readFileSync(wadPath);
    const numLumps = buf.readInt32LE(4);
    const dirOfs = buf.readInt32LE(8);

    const directory = [];
    let playpalEntry = null;
    for (let i = 0; i < numLumps; i++) {
        const pos = dirOfs + i * 16;
        if (pos + 16 > buf.length) break;
        const filepos = buf.readInt32LE(pos);
        const size = buf.readInt32LE(pos + 4);
        const name = parseAscii8(buf, pos + 8);
        const entry = { name, filepos, size, index: i };
        directory.push(entry);
        if (name === 'PLAYPAL' && !playpalEntry && size >= 768) {
            playpalEntry = entry;
        }
    }

    const palette = new Uint8Array(768);
    if (playpalEntry) {
        buf.copy(palette, 0, playpalEntry.filepos, playpalEntry.filepos + 768);
    } else {
        for (let i = 0; i < 256; i++) {
            palette[i * 3] = i;
            palette[i * 3 + 1] = i;
            palette[i * 3 + 2] = i;
        }
    }

    const mapIdx = directory.findIndex(d => d.name === normMap);
    if (mapIdx === -1) {
        throw new Error(`Map ${normMap} not found in ${wadPath}`);
    }

    const lumps = {};
    for (let i = mapIdx + 1; i < Math.min(directory.length, mapIdx + 12); i++) {
        const e = directory[i];
        if (['THINGS', 'LINEDEFS', 'SIDEDEFS', 'VERTEXES', 'SECTORS'].includes(e.name)) {
            lumps[e.name] = buf.subarray(e.filepos, e.filepos + e.size);
        }
    }

    const vBuf = lumps['VERTEXES'];
    const verts = [];
    for (let i = 0; i < Math.floor(vBuf.length / 4); i++) {
        verts.push({
            x: vBuf.readInt16LE(i * 4),
            y: vBuf.readInt16LE(i * 4 + 2)
        });
    }

    const secBuf = lumps['SECTORS'];
    const sectors = [];
    for (let i = 0; i < Math.floor(secBuf.length / 26); i++) {
        const base = i * 26;
        const floorTex = parseAscii8(secBuf, base + 4);
        const ceilTex = parseAscii8(secBuf, base + 12);
        sectors.push({
            index: i,
            floor: secBuf.readInt16LE(base + 0),
            ceil: secBuf.readInt16LE(base + 2),
            floorTex,
            ceilTex,
            isSky: ceilTex === 'F_SKY1',
            light: Math.max(48, Math.min(255, secBuf.readInt16LE(base + 20))),
            special: secBuf.readInt16LE(base + 22),
            tag: secBuf.readInt16LE(base + 24),
            floorRgb: hashTextureColor(floorTex, palette),
            ceilRgb: ceilTex === 'F_SKY1' ? [74, 104, 148] : hashTextureColor(ceilTex, palette)
        });
    }

    const sideBuf = lumps['SIDEDEFS'];
    const sides = [];
    for (let i = 0; i < Math.floor(sideBuf.length / 30); i++) {
        const base = i * 30;
        const upper = parseAscii8(sideBuf, base + 4);
        const lower = parseAscii8(sideBuf, base + 12);
        const mid = parseAscii8(sideBuf, base + 20);
        const sectorIdx = sideBuf.readUInt16LE(base + 28);
        sides.push({
            xOff: sideBuf.readInt16LE(base + 0),
            yOff: sideBuf.readInt16LE(base + 2),
            upper,
            lower,
            mid,
            upperRgb: hashTextureColor(upper, palette),
            lowerRgb: hashTextureColor(lower, palette),
            midRgb: hashTextureColor(mid, palette),
            sector: sectors[sectorIdx] || sectors[0]
        });
    }

    const lineBuf = lumps['LINEDEFS'];
    const walls = [];
    let spawn = { x: 1056, y: -3616, angle: 90 };
    for (let i = 0; i < Math.floor(lineBuf.length / 14); i++) {
        const base = i * 14;
        const v1 = verts[lineBuf.readUInt16LE(base + 0)];
        const v2 = verts[lineBuf.readUInt16LE(base + 2)];
        if (!v1 || !v2) continue;
        const flags = lineBuf.readUInt16LE(base + 4);
        const special = lineBuf.readUInt16LE(base + 6);
        const s1Idx = lineBuf.readUInt16LE(base + 10);
        const s2Idx = lineBuf.readUInt16LE(base + 12);
        const side1 = s1Idx !== 0xFFFF ? sides[s1Idx] : null;
        const side2 = s2Idx !== 0xFFFF ? sides[s2Idx] : null;
        if (!side1) continue;

        walls.push({
            id: i,
            x1: v1.x,
            y1: v1.y,
            x2: v2.x,
            y2: v2.y,
            len: Math.max(1, Math.hypot(v2.x - v1.x, v2.y - v1.y)),
            flags,
            special,
            isExit: SPECIAL_EXITS.has(special),
            isDoor: SPECIAL_DOORS.has(special),
            twoSided: Boolean(side1 && side2),
            side1,
            side2
        });
    }

    const thingBuf = lumps['THINGS'];
    const things = [];
    for (let i = 0; i < Math.floor(thingBuf.length / 10); i++) {
        const base = i * 10;
        const x = thingBuf.readInt16LE(base + 0);
        const y = thingBuf.readInt16LE(base + 2);
        const angle = thingBuf.readInt16LE(base + 4);
        const type = thingBuf.readInt16LE(base + 6);
        if (type === 1) {
            spawn = { x, y, angle };
            continue;
        }
        // Categorize key items, monsters, barrels & pickups for 3D billboard sprites
        let kind = null;
        let rgb = [180, 180, 180];
        let radius = 14;
        let height = 44;
        if ([3004, 9, 3001, 3002, 58, 3005, 3003, 69, 64, 65, 66, 67, 68, 71, 16, 7].includes(type)) {
            kind = 'monster';
            rgb = type === 3001 ? [178, 98, 56] : (type === 9 ? [96, 96, 110] : [170, 125, 95]);
            radius = 16;
            height = 54;
        } else if ([5, 6, 13, 38, 39, 40].includes(type)) {
            kind = 'key';
            rgb = (type === 5 || type === 40) ? [60, 140, 255] : ((type === 6 || type === 39) ? [255, 220, 48] : [255, 60, 60]);
            radius = 10;
            height = 24;
        } else if (type === 2035) {
            kind = 'barrel';
            rgb = [76, 176, 64];
            radius = 11;
            height = 34;
        } else if ([2011, 2012, 2013, 2014, 2015, 2018, 2019, 2001, 2002, 2003, 2004, 2006, 82].includes(type)) {
            kind = 'pickup';
            rgb = [88, 198, 232];
            radius = 9;
            height = 20;
        }
        const THING_SPRITES = {
            3004: 'POSSA1', 9: 'SPOSA1', 3001: 'TROOA1', 3002: 'SARGA1', 58: 'SARGA1',
            3005: 'HEADA1', 3003: 'BOSSA1', 69: 'BOS2A1', 65: 'CPOSA1', 66: 'SKELA1',
            2035: 'BAR1A0', 2018: 'ARM1A0', 2019: 'ARM2A0', 2014: 'BON1A0', 2015: 'BON2A0',
            2011: 'STIMA0', 2012: 'MEDIA0', 2013: 'SOULA0', 2001: 'SHOTA0', 2002: 'MGUNA0',
            2003: 'LAUNA0', 2004: 'PLASA0', 2007: 'CLIPA0', 2008: 'SHELA0',
            5: 'BKEYA0', 40: 'BSKUA0', 6: 'YKEYA0', 39: 'YSKUA0', 13: 'RKEYA0', 38: 'RSKUA0'
        };
        if (kind) {
            things.push({ x, y, type, kind, rgb, radius, height, spriteName: THING_SPRITES[type] || null });
        }
    }

    const scene = {
        map: normMap,
        tex: process.env.DOOMFORGE_NO_TEXTURES ? null : loadWadTextures(wadPath),
        palette,
        sectors,
        walls,
        things,
        spawn
    };
    wadSceneCache.set(cacheKey, scene);
    return scene;
}

/**
 * Compact JSON geometry export for client-side 60 FPS Web Studio 3D Canvas rendering!
 */
export function exportClientSceneJSON(scene) {
    return {
        map: scene.map,
        spawn: scene.spawn,
        sectors: scene.sectors.map(s => ({
            floor: s.floor,
            ceil: s.ceil,
            light: s.light,
            isSky: s.isSky,
            floorRgb: s.floorRgb,
            ceilRgb: s.ceilRgb
        })),
        walls: scene.walls.map(w => ({
            x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, len: +w.len.toFixed(1),
            isExit: w.isExit,
            isDoor: w.isDoor,
            twoSided: w.twoSided,
            s1: w.side1.sector.index,
            s2: w.side2 ? w.side2.sector.index : -1,
            midRgb: w.isExit ? [235, 58, 46] : (w.isDoor ? [168, 134, 88] : w.side1.midRgb),
            upRgb: w.isDoor ? [168, 134, 88] : w.side1.upperRgb,
            lowRgb: w.side1.lowerRgb,
            bUpRgb: w.side2 ? w.side2.upperRgb : w.side1.upperRgb,
            bLowRgb: w.side2 ? w.side2.lowerRgb : w.side1.lowerRgb
        })),
        things: scene.things.slice(0, 180)
    };
}

/**
 * Estimates current player floor height from nearest linedef sector when exact Z is omitted.
 */
export function estimateFloorZ(scene, px, py) {
    let bestDistSq = Infinity;
    let floorZ = 0;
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
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
            bestDistSq = dSq;
            // Side determination via cross product
            const cross = vx * (py - w.y1) - vy * (px - w.x1);
            const sec = (cross <= 0 || !w.side2) ? w.side1.sector : w.side2.sector;
            floorZ = sec.floor;
        }
    }
    return floorZ;
}

export function drawMiniText(rgbBuf, width, height, x, y, text, color = [235, 245, 255], scale = 1) {
    const str = String(text || '').toUpperCase();
    let cx = x;
    for (let i = 0; i < str.length; i++) {
        const rows = MINI_FONT_3X5[str[i]] || MINI_FONT_3X5[' '];
        for (let r = 0; r < 5; r++) {
            const bits = rows[r];
            for (let c = 0; c < 3; c++) {
                if ((bits >> (2 - c)) & 1) {
                    for (let sy = 0; sy < scale; sy++) {
                        for (let sx = 0; sx < scale; sx++) {
                            const px = cx + c * scale + sx;
                            const py = y + r * scale + sy;
                            if (px >= 0 && px < width && py >= 0 && py < height) {
                                const idx = (py * width + px) * 3;
                                rgbBuf[idx] = color[0];
                                rgbBuf[idx + 1] = color[1];
                                rgbBuf[idx + 2] = color[2];
                            }
                        }
                    }
                }
            }
        }
        cx += 4 * scale;
    }
}

export function fillRectAlpha(rgbBuf, width, height, x0, y0, w, h, rgb, alpha = 0.75) {
    const xEnd = Math.min(width, x0 + w);
    const yEnd = Math.min(height, y0 + h);
    const inv = 1 - alpha;
    for (let y = Math.max(0, y0); y < yEnd; y++) {
        for (let x = Math.max(0, x0); x < xEnd; x++) {
            const idx = (y * width + x) * 3;
            rgbBuf[idx] = Math.round(rgbBuf[idx] * inv + rgb[0] * alpha);
            rgbBuf[idx + 1] = Math.round(rgbBuf[idx + 1] * inv + rgb[1] * alpha);
            rgbBuf[idx + 2] = Math.round(rgbBuf[idx + 2] * inv + rgb[2] * alpha);
        }
    }
}

/**
 * Renders a 320x200 RGB24 first-person 3D frame from real WAD portal geometry!
 * Supports multi-sector portals (upper walls, lower steps, open skies, doors, exits,
 * brick/grid procedural relief, distance fog & live 5-metric TAS HUD).
 */
export function renderWad3DFrame(scene, camera = {}, options = {}) {
    const width = options.width || 320;
    const height = options.height || 200;
    const rgb = new Uint8Array(width * height * 3);

    const px = Number.isFinite(camera.x) ? camera.x : scene.spawn.x;
    const py = Number.isFinite(camera.y) ? camera.y : scene.spawn.y;
    const angleDeg = Number.isFinite(camera.angleDeg) ? camera.angleDeg : scene.spawn.angle;
    const baseFloor = Number.isFinite(camera.z) ? camera.z : estimateFloorZ(scene, px, py);
    const eyeZ = baseFloor + 41.0; // Official Vanilla Doom VIEWHEIGHT = 41 units

    const rad = (angleDeg * Math.PI) / 180.0;
    const dirX = Math.cos(rad);
    const dirY = Math.sin(rad);
    const halfFovTan = Math.tan((45 * Math.PI) / 180.0); // 90-degree horizontal FOV
    const planeX = dirY * halfFovTan;
    const planeY = -dirX * halfFovTan;
    const focal = (width * 0.5) / halfFovTan;
    const halfH = height * 0.5;

    // 1. Pre-transform walls into camera space once per frame (with near-plane clipping z >= 1.0)
    const zNear = 1.0;
    const camWalls = [];
    for (let i = 0; i < scene.walls.length; i++) {
        const w = scene.walls[i];
        const dx1 = w.x1 - px;
        const dy1 = w.y1 - py;
        const dx2 = w.x2 - px;
        const dy2 = w.y2 - py;

        let z1 = dx1 * dirX + dy1 * dirY;
        let z2 = dx2 * dirX + dy2 * dirY;
        if (z1 <= zNear && z2 <= zNear) continue;

        let x1 = dx1 * dirY - dy1 * dirX;
        let x2 = dx2 * dirY - dy2 * dirX;
        let u1 = 0.0;
        let u2 = w.len;

        // Clip segment against near plane z = zNear to prevent extreme perspective distortion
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

        // Exact Doom world-space front/back side check: right side of (v1->v2) is side1
        const wdx = w.x2 - w.x1;
        const wdy = w.y2 - w.y1;
        const crossWorld = wdx * (py - w.y1) - wdy * (px - w.x1);
        const frontIsS1 = (crossWorld <= 0 || !w.side2);
        const frontSide = frontIsS1 ? w.side1 : w.side2;
        const backSide = frontIsS1 ? w.side2 : w.side1;

        camWalls.push({ w, x1, z1, x2, z2, u1, u2, frontSide, backSide });
    }

    const T = scene.tex || null;
    const zBuffer = new Float32Array(width);
    zBuffer.fill(1e9);

    // 2. Column-by-column portal raycaster (front-to-back clipping `[yTop..yBot]`)
    for (let col = 0; col < width; col++) {
        const camX = (2.0 * col) / width - 1.0; // -1..+1
        const raySlope = camX * halfFovTan;

        // Gather all wall intersections along this column ray: x(t) = raySlope * z(t)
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
                wall: cw.w,
                frontSec: cw.frontSide.sector,
                backSec: cw.backSide ? cw.backSide.sector : null,
                frontSide: cw.frontSide,
                backSide: cw.backSide
            });
        }

        hits.sort((a, b) => a.dist - b.dist);
        if (hits.length > 0) zBuffer[col] = hits[0].dist;

        let openTop = 0;
        let openBot = height - 1;

        for (let hIdx = 0; hIdx < hits.length && openTop <= openBot; hIdx++) {
            const hit = hits[hIdx];
            const fSec = hit.frontSec;
            const invDist = focal / hit.dist;

            const ceilY = Math.round(halfH - (fSec.ceil - eyeZ) * invDist);
            const floorY = Math.round(halfH - (fSec.floor - eyeZ) * invDist);

            // Draw ceiling slice above current wall
            const cEnd = Math.min(openBot, ceilY - 1);
            if (cEnd >= openTop) {
                for (let y = openTop; y <= cEnd; y++) {
                    const idx = (y * width + col) * 3;
                    if (fSec.isSky) {
                        const grad = Math.max(0.45, 1.0 - y / (halfH + 20));
                        rgb[idx] = Math.round(62 * grad + 28);
                        rgb[idx + 1] = Math.round(98 * grad + 38);
                        rgb[idx + 2] = Math.round(156 * grad + 52);
                    } else if (T && T.getFlat(fSec.ceilTex)) {
                        const rowDist = Math.abs((fSec.ceil - eyeZ) * focal / Math.max(1, halfH - y));
                        flatPixel(rgb, idx, T, T.getFlat(fSec.ceilTex), px + (dirX + planeX * camX) * rowDist, py + (dirY + planeY * camX) * rowDist, lightRow(fSec.light, rowDist));
                    } else {
                        const rowDist = Math.abs((fSec.ceil - eyeZ) * focal / Math.max(1, halfH - y));
                        const shade = Math.min(1.0, (fSec.light / 255) * (1.0 / (1.0 + rowDist * 0.0014)));
                        rgb[idx] = Math.round(fSec.ceilRgb[0] * shade);
                        rgb[idx + 1] = Math.round(fSec.ceilRgb[1] * shade);
                        rgb[idx + 2] = Math.round(fSec.ceilRgb[2] * shade);
                    }
                }
                openTop = cEnd + 1;
            }

            // Draw floor slice below current wall
            const fStart = Math.max(openTop, floorY + 1);
            if (fStart <= openBot) {
                for (let y = fStart; y <= openBot; y++) {
                    const idx = (y * width + col) * 3;
                    const rowDist = Math.abs((eyeZ - fSec.floor) * focal / Math.max(1, y - halfH));
                    if (T && T.getFlat(fSec.floorTex)) {
                        flatPixel(rgb, idx, T, T.getFlat(fSec.floorTex), px + (dirX + planeX * camX) * rowDist, py + (dirY + planeY * camX) * rowDist, lightRow(fSec.light, rowDist));
                        continue;
                    }
                    const checker = ((Math.floor((px + (dirX + planeX * camX) * rowDist) / 64) ^
                                      Math.floor((py + (dirY + planeY * camX) * rowDist) / 64)) & 1) ? 0.92 : 1.04;
                    const shade = Math.min(1.05, (fSec.light / 255) * checker * (1.0 / (1.0 + rowDist * 0.0014)));
                    rgb[idx] = Math.min(255, Math.round(fSec.floorRgb[0] * shade));
                    rgb[idx + 1] = Math.min(255, Math.round(fSec.floorRgb[1] * shade));
                    rgb[idx + 2] = Math.min(255, Math.round(fSec.floorRgb[2] * shade));
                }
                openBot = fStart - 1;
            }

            if (openTop > openBot) break;

            // Compute distance + orientation lighting (Doom fake contrast: N/S vs E/W walls!)
            const wx = Math.abs(hit.wall.x2 - hit.wall.x1);
            const wy = Math.abs(hit.wall.y2 - hit.wall.y1);
            const fakeContrast = wx > wy ? 1.08 : 0.90;
            const baseShade = Math.min(1.12, (fSec.light / 255) * fakeContrast * (1.0 / (1.0 + hit.dist * 0.0011)));
            const uGrid = (Math.floor(hit.u) % 32 === 0) ? 0.76 : 1.0;

            if (!hit.backSec) {
                // Solid 1-sided wall (or closed exit/door)
                const baseCol = hit.wall.isExit
                    ? [235, 58, 46]
                    : (hit.wall.isDoor ? [168, 134, 88] : hit.frontSide.midRgb);
                const y0 = Math.max(openTop, ceilY);
                const y1 = Math.min(openBot, floorY);
                const midTex = T && !hit.wall.isExit ? T.getWall(hit.frontSide.mid) : null;
                const midTopZ = (hit.wall.flags & 0x10) && midTex ? fSec.floor + midTex.h : fSec.ceil;
                const midRow = lightRow(fSec.light, hit.dist, wx > wy ? -1 : 1);
                for (let y = y0; y <= y1; y++) {
                    const worldZ = eyeZ + ((halfH - y) / invDist);
                    if (midTex && texPixel(rgb, (y * width + col) * 3, T, midTex, hit.u + hit.frontSide.xOff, midTopZ - worldZ + hit.frontSide.yOff, midRow)) continue;
                    const mortar = (Math.floor(worldZ) % 16 === 0) ? 0.78 : uGrid;
                    const s = baseShade * mortar;
                    const idx = (y * width + col) * 3;
                    rgb[idx] = Math.min(255, Math.round(baseCol[0] * s));
                    rgb[idx + 1] = Math.min(255, Math.round(baseCol[1] * s));
                    rgb[idx + 2] = Math.min(255, Math.round(baseCol[2] * s));
                }
                openTop = openBot + 1;
                break;
            } else {
                // 2-sided portal: render upper wall (if back ceiling < front ceiling) and lower step (if back floor > front floor)
                const bSec = hit.backSec;
                if (bSec.ceil < fSec.ceil && !(fSec.isSky && bSec.isSky)) {
                    const bCeilY = Math.round(halfH - (bSec.ceil - eyeZ) * invDist);
                    const y0 = Math.max(openTop, ceilY);
                    const y1 = Math.min(openBot, bCeilY);
                    const upCol = hit.wall.isDoor ? [168, 134, 88] : hit.frontSide.upperRgb;
                    const upTex = T && !hit.wall.isDoor ? T.getWall(hit.frontSide.upper) : null;
                    const upTopZ = (hit.wall.flags & 0x8) ? bSec.ceil + (upTex ? upTex.h : 0) : fSec.ceil;
                    const upRow = lightRow(fSec.light, hit.dist, wx > wy ? -1 : 1);
                    for (let y = y0; y <= y1; y++) {
                        const worldZ = eyeZ + ((halfH - y) / invDist);
                        if (upTex && texPixel(rgb, (y * width + col) * 3, T, upTex, hit.u + hit.frontSide.xOff, upTopZ - worldZ + hit.frontSide.yOff, upRow)) continue;
                        const s = baseShade * ((Math.floor(worldZ) % 16 === 0) ? 0.78 : uGrid);
                        const idx = (y * width + col) * 3;
                        rgb[idx] = Math.min(255, Math.round(upCol[0] * s));
                        rgb[idx + 1] = Math.min(255, Math.round(upCol[1] * s));
                        rgb[idx + 2] = Math.min(255, Math.round(upCol[2] * s));
                    }
                    if (bCeilY >= openTop) openTop = bCeilY + 1;
                }

                if (bSec.floor > fSec.floor) {
                    const bFloorY = Math.round(halfH - (bSec.floor - eyeZ) * invDist);
                    const y0 = Math.max(openTop, bFloorY);
                    const y1 = Math.min(openBot, floorY);
                    const lowCol = hit.wall.isExit ? [235, 58, 46] : hit.frontSide.lowerRgb;
                    const lowTex = T && !hit.wall.isExit ? T.getWall(hit.frontSide.lower) : null;
                    const lowTopZ = (hit.wall.flags & 0x10) ? fSec.ceil : bSec.floor;
                    const lowRow = lightRow(fSec.light, hit.dist, wx > wy ? -1 : 1);
                    for (let y = y0; y <= y1; y++) {
                        const worldZ = eyeZ + ((halfH - y) / invDist);
                        if (lowTex && texPixel(rgb, (y * width + col) * 3, T, lowTex, hit.u + hit.frontSide.xOff, lowTopZ - worldZ + hit.frontSide.yOff, lowRow)) continue;
                        const s = baseShade * ((Math.floor(worldZ) % 16 === 0) ? 0.78 : uGrid);
                        const idx = (y * width + col) * 3;
                        rgb[idx] = Math.min(255, Math.round(lowCol[0] * s));
                        rgb[idx + 1] = Math.min(255, Math.round(lowCol[1] * s));
                        rgb[idx + 2] = Math.min(255, Math.round(lowCol[2] * s));
                    }
                    if (bFloorY <= openBot) openBot = bFloorY - 1;
                }

                // 2-sided portal: clamp vertical aperture to current portal frame so distant sectors never bleed through
                if (ceilY > openTop) openTop = Math.min(openBot + 1, ceilY);
                if (floorY < openBot) openBot = Math.max(openTop - 1, floorY);

                // Closed door sector (`bSec.ceil <= bSec.floor`) seals the portal
                if (bSec.ceil <= bSec.floor) {
                    openTop = openBot + 1;
                    break;
                }
            }
        }

        // Fill any remaining horizon gap safely
        if (openTop <= openBot) {
            for (let y = openTop; y <= openBot; y++) {
                const idx = (y * width + col) * 3;
                const isSkyHalf = y < halfH;
                rgb[idx] = isSkyHalf ? 48 : 56;
                rgb[idx + 1] = isSkyHalf ? 64 : 52;
                rgb[idx + 2] = isSkyHalf ? 92 : 48;
            }
        }
    }

    // 3. Render 3D Things (Monsters, Keys, Barrels, Pickups) depth-tested against zBuffer
    const visThings = [];
    for (let i = 0; i < scene.things.length; i++) {
        const th = scene.things[i];
        const dx = th.x - px;
        const dy = th.y - py;
        const tz = dx * dirX + dy * dirY;
        if (tz <= 16.0 || tz > 2200.0) continue;
        const tx = dx * dirY - dy * dirX;
        if (Math.abs(tx) > tz * 1.25) continue;
        visThings.push({ th, tx, tz });
    }
    visThings.sort((a, b) => b.tz - a.tz);

    for (const vt of visThings) {
        const screenX = Math.round((width * 0.5) * (1.0 + vt.tx / (vt.tz * halfFovTan)));
        const invDist = focal / vt.tz;
        const thFloor = baseFloor;
        const yBot = Math.round(halfH - (thFloor - eyeZ) * invDist);
        const sprite = (T && vt.th.spriteName && typeof T.findSprite === 'function')
            ? T.findSprite(vt.th.spriteName)
            : null;

        if (sprite && sprite.w > 0 && sprite.h > 0 && T.palette) {
            const sprH = Math.max(2, Math.round(sprite.h * invDist));
            const sprW = Math.max(2, Math.round(sprite.w * invDist));
            const yTopSpr = yBot - sprH;
            const xStart = screenX - Math.floor(sprW / 2);
            const cmapIdx = T.colormap ? Math.min(31, Math.max(0, Math.floor(vt.tz / 44))) : 0;
            const cmapOff = cmapIdx * 256;

            for (let x = Math.max(0, xStart); x < Math.min(width, xStart + sprW); x++) {
                if (vt.tz >= zBuffer[x]) continue;
                const sx = Math.min(sprite.w - 1, Math.floor(((x - xStart) / sprW) * sprite.w));
                const colData = sprite.cols[sx];
                if (!colData) continue;
                for (let y = Math.max(0, yTopSpr); y < Math.min(height, yBot); y++) {
                    const sy = Math.min(sprite.h - 1, Math.floor(((y - yTopSpr) / sprH) * sprite.h));
                    const palIdx = colData[sy];
                    if (palIdx === 255) continue;
                    const mapped = T.colormap ? T.colormap[cmapOff + palIdx] : palIdx;
                    const p = mapped * 3;
                    const idx = (y * width + x) * 3;
                    rgb[idx] = T.palette[p];
                    rgb[idx + 1] = T.palette[p + 1];
                    rgb[idx + 2] = T.palette[p + 2];
                }
            }
            continue;
        }

        const yTop = Math.round(halfH - (thFloor + vt.th.height - eyeZ) * invDist);
        const halfW = Math.max(1, Math.round(vt.th.radius * invDist));
        const shade = Math.min(1.0, 1.0 / (1.0 + vt.tz * 0.0012));

        for (let x = Math.max(0, screenX - halfW); x <= Math.min(width - 1, screenX + halfW); x++) {
            if (vt.tz >= zBuffer[x]) continue;
            const normX = Math.abs(x - screenX) / Math.max(1, halfW);
            for (let y = Math.max(0, yTop); y <= Math.min(height - 1, yBot); y++) {
                const normY = (y - yTop) / Math.max(1, yBot - yTop);
                // Silhouette taper for recognizable Doom sprite capsule
                if (normY < 0.2 && normX > 0.65) continue;
                const rim = (normX > 0.8 || normY < 0.08) ? 0.65 : 1.0;
                const idx = (y * width + x) * 3;
                rgb[idx] = Math.round(vt.th.rgb[0] * shade * rim);
                rgb[idx + 1] = Math.round(vt.th.rgb[1] * shade * rim);
                rgb[idx + 2] = Math.round(vt.th.rgb[2] * shade * rim);
            }
        }
    }

    // 4. Classic Doom marine weapon PSprite (real WAD sprite with fallback)
    const speed = Number(camera.speed || 0);
    const tic = Number(camera.tic || 0);
    const bobX = Math.round(Math.sin(tic * 0.35) * Math.min(6, speed * 0.25));
    const bobY = Math.round(Math.abs(Math.cos(tic * 0.35)) * Math.min(4, speed * 0.18));
    const pspriteName = camera.weaponSprite || (camera.attacking ? 'PISFA0' : 'PISGA0');
    const psprite = (T && typeof T.findSprite === 'function')
        ? (T.findSprite(pspriteName) || T.findSprite('PISGA0'))
        : null;
    if (psprite && psprite.w > 0 && psprite.h > 0 && T.palette) {
        const scale = width / 320.0;
        const drawW = Math.round(psprite.w * scale);
        const drawH = Math.round(psprite.h * scale);
        const dstX0 = Math.round(width / 2 - drawW / 2 + bobX);
        const dstY0 = Math.round(height - drawH + bobY + Math.round(4 * scale));
        for (let x = Math.max(0, dstX0); x < Math.min(width, dstX0 + drawW); x++) {
            const sx = Math.min(psprite.w - 1, Math.floor(((x - dstX0) / drawW) * psprite.w));
            const colData = psprite.cols[sx];
            if (!colData) continue;
            for (let y = Math.max(0, dstY0); y < Math.min(height, dstY0 + drawH); y++) {
                const sy = Math.min(psprite.h - 1, Math.floor(((y - dstY0) / drawH) * psprite.h));
                const palIdx = colData[sy];
                if (palIdx === 255) continue;
                const p = palIdx * 3;
                const idx = (y * width + x) * 3;
                rgb[idx] = T.palette[p];
                rgb[idx + 1] = T.palette[p + 1];
                rgb[idx + 2] = T.palette[p + 2];
            }
        }
    } else {
        fillRectAlpha(rgb, width, height, Math.round(width / 2 - 11 + bobX), height - 28 + bobY, 22, 28, [72, 76, 84], 0.92);
        fillRectAlpha(rgb, width, height, Math.round(width / 2 - 5 + bobX), height - 34 + bobY, 10, 10, [118, 124, 136], 0.95);
        if (camera.attacking) {
            fillRectAlpha(rgb, width, height, Math.round(width / 2 - 8 + bobX), height - 44 + bobY, 16, 12, [255, 210, 72], 0.9);
        }
    }

    // 5. Optional Trajectory Trail Minimap + Minimal 5-Metric HUD
    if (options.hud !== false) {
        fillRectAlpha(rgb, width, height, 0, 0, width, 15, [10, 14, 22], 0.82);
        const timeSec = (tic / 35.0).toFixed(2);
        const hudTop = `${scene.map} | TIC ${tic}/${options.totalTics || tic} | ${timeSec}S | ${speed.toFixed(1)} U/T`;
        drawMiniText(rgb, width, height, 5, 5, hudTop, [56, 228, 255], 1);

        const statusOk = options.desync ? 'DESYNC' : 'OK';
        const statusCol = options.desync ? [255, 84, 84] : [82, 242, 142];
        const hudRight = `K:${camera.kills || 0} S:${camera.secrets || 0} ${statusOk}`;
        drawMiniText(rgb, width, height, Math.max(185, width - hudRight.length * 4 - 5), 5, hudRight, statusCol, 1);

        if (options.banner) {
            fillRectAlpha(rgb, width, height, 0, height - 14, width, 14, [10, 14, 22], 0.82);
            drawMiniText(rgb, width, height, 5, height - 9, options.banner, [250, 204, 21], 1);
        }
    }

    return { width, height, rgb };
}

/**
 * Encodes a 24-bit RGB buffer (`width * height * 3`) into an uncompressed 24-bit BMP Buffer
 * so `<img>`, `<canvas>`, and Python `tk.PhotoImage` / browser endpoints can display it cleanly!
 */
export function encodeRgbToBmp(rgb, width = 320, height = 200) {
    const rowStride = (width * 3 + 3) & ~3;
    const pixelBytes = rowStride * height;
    const bmp = Buffer.alloc(54 + pixelBytes);

    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(54 + pixelBytes, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(width, 18);
    bmp.writeInt32LE(-height, 22); // Top-down DIB
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(0, 30);
    bmp.writeUInt32LE(pixelBytes, 34);

    for (let y = 0; y < height; y++) {
        const srcRow = y * width * 3;
        const dstRow = 54 + y * rowStride;
        for (let x = 0; x < width; x++) {
            const s = srcRow + x * 3;
            const d = dstRow + x * 3;
            bmp[d + 0] = rgb[s + 2]; // B
            bmp[d + 1] = rgb[s + 1]; // G
            bmp[d + 2] = rgb[s + 0]; // R
        }
    }
    return bmp;
}
