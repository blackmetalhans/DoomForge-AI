import fs from 'fs';

/**
 * DoomForge AI :: WAD texture pipeline (`wad_textures.mjs`)
 * Decodes PLAYPAL/COLORMAP, PNAMES + TEXTURE1/TEXTURE2 (composited wall textures),
 * flats (F_START..F_END, 64x64) and sprite patches into palette-index buffers.
 * Every lookup is safe: missing lumps/textures return null so callers can fall back
 * to the flat-color renderer.
 *
 * API:
 *   loadWadTextures(wadPath) -> { getWall(name), getFlat(name), getSprite(name), colormap, palette }
 *   wall = { w, h, cols: Uint8Array[w] (each h bytes, 255 = transparent) }
 *   flat = Uint8Array(4096)
 *   colormap = Uint8Array(34*256)
 */

const cache = new Map();

function name8(buf, off) {
    let s = buf.toString('latin1', off, off + 8);
    const z = s.indexOf('\0');
    if (z !== -1) s = s.slice(0, z);
    return s.trim().toUpperCase();
}

/** Decodes a Doom patch (column-post format) into columns of palette indices (255 = transparent). */
export function decodePatch(buf) {
    if (!buf || buf.length < 8) return null;
    const w = buf.readInt16LE(0);
    const h = buf.readInt16LE(2);
    if (w <= 0 || h <= 0 || w > 2048 || h > 2048 || buf.length < 8 + w * 4) return null;
    const cols = [];
    for (let x = 0; x < w; x++) {
        const col = new Uint8Array(h).fill(255);
        let p = buf.readInt32LE(8 + x * 4);
        while (p >= 0 && p < buf.length) {
            const top = buf[p];
            if (top === 255) break;
            const len = buf[p + 1];
            for (let i = 0; i < len; i++) {
                const y = top + i;
                if (y < h && p + 3 + i < buf.length) col[y] = buf[p + 3 + i];
            }
            p += len + 4;
        }
        cols.push(col);
    }
    return { w, h, cols, leftOffset: buf.readInt16LE(4), topOffset: buf.readInt16LE(6) };
}

export function loadWadTextures(wadPath) {
    if (cache.has(wadPath)) return cache.get(wadPath);
    let result = null;
    try {
        result = _load(wadPath);
    } catch {
        result = null;
    }
    cache.set(wadPath, result);
    return result;
}

function _load(wadPath) {
    const buf = fs.readFileSync(wadPath);
    const num = buf.readInt32LE(4);
    const dirOfs = buf.readInt32LE(8);
    const dir = [];
    const byName = new Map();
    for (let i = 0; i < num; i++) {
        const pos = dirOfs + i * 16;
        if (pos + 16 > buf.length) break;
        const e = { filepos: buf.readInt32LE(pos), size: buf.readInt32LE(pos + 4), name: name8(buf, pos + 8), index: i };
        dir.push(e);
        byName.set(e.name, e); // later lumps override earlier ones (PWAD-style)
    }
    const lump = (n) => {
        const e = byName.get(n);
        return e && e.size > 0 ? buf.subarray(e.filepos, e.filepos + e.size) : null;
    };

    const playpal = lump('PLAYPAL');
    const palette = playpal ? new Uint8Array(playpal.subarray(0, 768)) : null;
    const cm = lump('COLORMAP');
    const colormap = cm && cm.length >= 34 * 256 ? new Uint8Array(cm.subarray(0, 34 * 256)) : null;
    if (!palette) return null;

    // Patch names
    const pn = lump('PNAMES');
    const pnames = [];
    if (pn) {
        const n = pn.readInt32LE(0);
        for (let i = 0; i < n && 4 + i * 8 + 8 <= pn.length; i++) pnames.push(name8(pn, 4 + i * 8));
    }
    const patchCache = new Map();
    const getPatch = (n) => {
        if (patchCache.has(n)) return patchCache.get(n);
        const l = lump(n);
        const p = l ? decodePatch(l) : null;
        patchCache.set(n, p);
        return p;
    };

    // Texture definitions
    const defs = new Map();
    for (const tn of ['TEXTURE1', 'TEXTURE2']) {
        const t = lump(tn);
        if (!t) continue;
        const count = t.readInt32LE(0);
        for (let i = 0; i < count; i++) {
            const off = t.readInt32LE(4 + i * 4);
            if (off < 0 || off + 22 > t.length) continue;
            const nm = name8(t, off);
            const w = t.readInt16LE(off + 12);
            const h = t.readInt16LE(off + 14);
            const pc = t.readInt16LE(off + 20);
            const patches = [];
            for (let k = 0; k < pc; k++) {
                const po = off + 22 + k * 10;
                if (po + 10 > t.length) break;
                patches.push({ ox: t.readInt16LE(po), oy: t.readInt16LE(po + 2), pn: t.readInt16LE(po + 4) });
            }
            defs.set(nm, { w, h, patches });
        }
    }
    const wallCache = new Map();
    const getWall = (name) => {
        const key = String(name || '').toUpperCase();
        if (!key || key === '-') return null;
        if (wallCache.has(key)) return wallCache.get(key);
        const d = defs.get(key);
        let tex = null;
        if (d && d.w > 0 && d.h > 0) {
            const cols = Array.from({ length: d.w }, () => new Uint8Array(d.h).fill(255));
            for (const p of d.patches) {
                const patch = getPatch(pnames[p.pn]);
                if (!patch) continue;
                for (let px = 0; px < patch.w; px++) {
                    const x = p.ox + px;
                    if (x < 0 || x >= d.w) continue;
                    const src = patch.cols[px];
                    const dst = cols[x];
                    for (let py = 0; py < patch.h; py++) {
                        const y = p.oy + py;
                        if (y >= 0 && y < d.h && src[py] !== 255) dst[y] = src[py];
                    }
                }
            }
            tex = { w: d.w, h: d.h, cols };
        }
        wallCache.set(key, tex);
        return tex;
    };

    // Flats between F_START and F_END, and Sprites between S_START and S_END
    const flats = new Map();
    const spriteNames = [];
    let inFlats = false;
    let inSprites = false;
    for (const e of dir) {
        if (e.name === 'F_START' || e.name === 'FF_START') { inFlats = true; continue; }
        if (e.name === 'F_END' || e.name === 'FF_END') { inFlats = false; continue; }
        if (e.name === 'S_START' || e.name === 'SS_START') { inSprites = true; continue; }
        if (e.name === 'S_END' || e.name === 'SS_END') { inSprites = false; continue; }
        if (inFlats && e.size === 4096) flats.set(e.name, new Uint8Array(buf.subarray(e.filepos, e.filepos + 4096)));
        if (inSprites && e.size > 8) spriteNames.push(e.name);
    }
    const getFlat = (name) => flats.get(String(name || '').toUpperCase()) || null;
    const getSprite = (name) => getPatch(String(name || '').toUpperCase());
    const findSprite = (nameOrPrefix) => {
        const key = String(nameOrPrefix || '').toUpperCase();
        if (!key) return null;
        const exact = getPatch(key);
        if (exact) return exact;
        const pref4 = key.slice(0, 4);
        const match = spriteNames.find(n => n.startsWith(pref4));
        return match ? getPatch(match) : null;
    };

    return { palette, colormap, getWall, getFlat, getSprite, findSprite, wallCount: defs.size, flatCount: flats.size, spriteCount: spriteNames.length };
}
