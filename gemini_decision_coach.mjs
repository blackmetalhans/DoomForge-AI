import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * ==============================================================================
 * DoomForge AI v4.1 :: Official `gemini-decision-1` Coach (`gemini_decision_coach.mjs`)
 * ==============================================================================
 * Strict implementation of Gemini Decisions API Best Practices:
 * - Model: `gemini-decision-1` | API Version: `v1beta` | `ai.decisions.create`
 * - 0 output tokens, low latency, Free Tier ($0 CLP)
 * - Ultra-compact categorical bucket payload per demo window (no noisy raw numbers)
 * - Optional 1 low-res JPEG/PNG frame (~266 tokens)
 * - 5 atomic positive questions in 1 parallel call:
 *   1) `has_shave_opportunity` (noul)
 *   2) `lock_prng_combat` (noul)
 *   3) `target_xdre_technique` (choice + "other")
 *   4) `shave_priority` (linear score: skip..wr_critical)
 *   5) `search_radius` (choice + "other")
 * - Confidence gating (`confidence >= 0.70`) with deterministic $0 offline fallback
 * - Secure stdlib-only GEMINI_API_KEY loader (never prints or logs key)
 */

export const DECISION_CONFIDENCE_THRESHOLD = 0.70;
export const SHAVE_PRIORITY_LABELS = ['skip', 'low', 'medium', 'high', 'wr_critical'];
export const COMBAT_PRNG_CATEGORIES = new Set(['uv_max', 'nm100s', 'tyson', 'uv_fast', 'uv_respawn']);
export const SPEED_PURE_CATEGORIES = new Set(['uv_speed', 'nomo', 'nm_speed', 'pacifist']);

export function isPureSpeedCategory(category = 'uv_speed') {
    return SPEED_PURE_CATEGORIES.has(String(category || 'uv_speed').trim().toLowerCase());
}

export const DECISION_QUESTIONS_SCHEMA = {
    has_shave_opportunity: {
        type: 'noul',
        instructions: 'Based on the categorical telemetry buckets of this Doom v1.9 TAS window (including sr50_opportunity and tic_waste_profile), is there a realistic opportunity to shave at least 1 tic via localized XDRE input optimization without breaking the route?'
    },
    lock_prng_combat: {
        type: 'noul',
        instructions: 'Given the `category` and `prng_combat_state` in the input: for combat/100% categories (uv_max, nm100s, tyson, uv_fast), return positive whenever combat or PRNG state is active so monster RNG and kills stay intact. For pure speed categories (uv_speed, nomo, nm_speed, pacifist), return positive ONLY if the window has critical damage/death or a door/enemy desync blocking passage; return negative on clean movement windows so SR50, turns, and wallruns can be shaved freely.'
    },
    target_xdre_technique: {
        type: 'choice',
        instructions: 'Select the single most effective Doom v1.9 XDRE micro-optimization technique to apply in this window given the speed (SR40~21.3 u/t, SR50~23.6 u/t, wallrun>28 u/t), sr50_opportunity, tic_waste_profile, wall alignment, door/gap, and turn efficiency buckets.',
        criteria: {
            sr50_straight_optimize: 'Open corridor, sub-SR50 straightaway, or unstrafe movement where enforcing pure SR50 (MF50+SL/SR50, zero turn) shaves tics.',
            wallrun_north_east: 'Player is aligned along a north or east orthogonal wall candidate where wallrunning doubles velocity (>28 u/t).',
            glide_32u_squeeze: 'Player is approaching a 32-unit narrow gap candidate requiring micro-step alignment and squeeze brute-forcing.',
            door_use_timing: 'Player is approaching a door or exit switch (or waiting at a door) where earlier rising-edge BT_USE timing shaves waiting tics.',
            corner_tighten: 'Turn efficiency shows micro_wobble, overturn, or turn_clamped_sr40 where compressing turns into 1-2 sharp tics + SR50 shaves tics.',
            momentum_preserve: 'Speed is already optimal_sr50 or wallrun_boost with clean turns and zero waste; preserve momentum and avoid disruptive mutations.',
            other: 'None of the above techniques cleanly fit this window or insufficient signal.'
        }
    },
    shave_priority: {
        type: 'score',
        instructions: 'Rate the expected TAS tic-shaving priority of brute-forcing this window on a linear scale from skip (0) to wr_critical (4).',
        criteria: SHAVE_PRIORITY_LABELS
    },
    search_radius: {
        type: 'choice',
        instructions: 'Select the optimal tic search radius for localized brute-force mutation around this anchor window.',
        criteria: {
            tight_3_tics: 'High-precision micro-adjustment (door use-tic, 32u glide, or PRNG-sensitive edge) needing a tight 3-tic radius.',
            medium_8_tics: 'Standard corner tightening, wobble removal, wall-bonk recovery, or short SR50 burst needing an 8-tic radius.',
            wide_15_tics: 'Long open straightaway or sustained wallrun segment benefiting from a wider 15-tic optimization window.',
            other: 'Window should be skipped or requires an unconventional radius outside these buckets.'
        }
    }
};

let _cachedApiKey = null;
let _cachedApiKeySource = 'none';
let _cachedKeyPool = null; // Array<{ index, label, key, masked, source }>
let _selectedKeyMode = 'auto_rotate'; // 'auto_rotate' | 'slot_0'..'slot_N'
let _rrCursor = 0;
let _liveStatusState = {
    verifiedOnline: false,
    lastHttpOk: false,
    lastLatencyMs: null,
    lastCheckedAt: null,
    lastError: null,
    activeSlotIndex: null,
    activeSlotLabel: null
};

function _readWindowsUserEnvVar(varName) {
    if (process.platform !== 'win32') return '';
    try {
        const out = execFileSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `[System.Environment]::GetEnvironmentVariable('${varName}', 'User')`
            ],
            { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        return (out || '').trim();
    } catch {
        return '';
    }
}

function _parseEnvFileForKey(filePath, varName = 'GEMINI_API_KEY') {
    if (!fs.existsSync(filePath)) return '';
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const re = new RegExp(`^\\s*${varName}\\s*=\\s*["']?([^"'\\r\\n#]+)["']?`, 'm');
        const m = raw.match(re);
        return m && m[1] ? m[1].trim() : '';
    } catch {
        return '';
    }
}

function _maskKey(key) {
    if (!key) return null;
    return key.length >= 10 ? `${key.slice(0, 4)}...${key.slice(-4)}` : 'SET';
}

function _parseEnvFileAllVars(filePath) {
    const vars = {};
    if (!fs.existsSync(filePath)) return vars;
    try {
        const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eq = trimmed.indexOf('=');
            if (eq <= 0) continue;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
            if (k && v) vars[k] = v;
        }
    } catch {}
    return vars;
}

/**
 * Resolves the full pool of Gemini API keys (1..N) securely using stdlib only,
 * without ever printing or logging any raw key.
 * Supports:
 * - GEMINI_API_KEY_1..N (+ optional GEMINI_API_KEY_1_LABEL..N)
 * - GEMINI_API_KEYS (comma-separated)
 * - GEMINI_API_KEY (single key)
 * Order: process.env -> local `.env` in project root -> Windows User env var.
 */
export function resolveGeminiKeyPool(options = {}) {
    if (!options.forceReload && _cachedKeyPool !== null) {
        return _cachedKeyPool;
    }

    const rootEnvCandidates = [
        path.join(__dirname, '.env'),
        path.resolve('./.env')
    ];
    let fileVars = {};
    let loadedFromFile = false;
    for (const p of rootEnvCandidates) {
        const parsed = _parseEnvFileAllVars(p);
        if (Object.keys(parsed).length > 0) {
            fileVars = parsed;
            loadedFromFile = true;
            break;
        }
    }

    const merged = { ...fileVars };
    for (const [k, v] of Object.entries(process.env)) {
        if (k.startsWith('GEMINI_') && v && String(v).trim()) {
            merged[k] = String(v).trim();
        }
    }

    const pool = [];
    const seen = new Set();
    const pushKey = (key, label, source) => {
        const clean = String(key || '').trim();
        if (!clean || seen.has(clean)) return;
        seen.add(clean);
        const idx = pool.length;
        pool.push({
            index: idx,
            id: `slot_${idx}`,
            label: label || `Key #${idx + 1}`,
            key: clean,
            masked: _maskKey(clean),
            source
        });
    };

    const srcBase = process.env.GEMINI_API_KEY ? 'process.env' : (loadedFromFile ? 'local.env' : 'none');

    // 1. Numbered slots GEMINI_API_KEY_1..20 (preserves custom labels)
    for (let i = 1; i <= 20; i++) {
        const k = merged[`GEMINI_API_KEY_${i}`];
        if (k) {
            const lbl = merged[`GEMINI_API_KEY_${i}_LABEL`] || `Key #${i}`;
            pushKey(k, lbl, process.env[`GEMINI_API_KEY_${i}`] ? 'process.env' : 'local.env');
        }
    }

    // 2. Comma-separated GEMINI_API_KEYS
    if (merged.GEMINI_API_KEYS) {
        const parts = merged.GEMINI_API_KEYS.split(',').map(s => s.trim()).filter(Boolean);
        for (let i = 0; i < parts.length; i++) {
            pushKey(parts[i], `Key #${pool.length + 1}`, process.env.GEMINI_API_KEYS ? 'process.env' : 'local.env');
        }
    }

    // 3. Single GEMINI_API_KEY
    if (merged.GEMINI_API_KEY) {
        pushKey(merged.GEMINI_API_KEY, 'Key #1', srcBase);
    }

    // 4. Windows User environment fallback if still empty
    if (pool.length === 0) {
        const winUserVal = _readWindowsUserEnvVar('GEMINI_API_KEY');
        if (winUserVal) {
            process.env.GEMINI_API_KEY = winUserVal;
            pushKey(winUserVal, 'Windows User Key', 'windows.user_env');
        }
    }

    // Respect optional GEMINI_KEY_MODE from env/.env
    if (merged.GEMINI_KEY_MODE) {
        _selectedKeyMode = merged.GEMINI_KEY_MODE;
    }

    if (pool.length > 0 && !process.env.GEMINI_API_KEY) {
        process.env.GEMINI_API_KEY = pool[0].key;
    }

    _cachedKeyPool = pool;
    _cachedApiKey = pool.length > 0 ? pool[0].key : '';
    _cachedApiKeySource = pool.length > 0 ? pool[0].source : 'none';
    return _cachedKeyPool;
}

export function resolveGeminiApiKey(options = {}) {
    const pool = resolveGeminiKeyPool(options);
    return pool.length > 0 ? pool[0].key : '';
}

export function setKeySelectionMode(mode = 'auto_rotate_free') {
    const pool = resolveGeminiKeyPool();
    if (mode === 'auto_rotate_free' || mode === 'free') {
        _selectedKeyMode = 'auto_rotate_free';
        return getKeyPoolPublicInfo();
    }
    if (mode === 'auto_rotate' || mode === 'auto') {
        _selectedKeyMode = 'auto_rotate';
        return getKeyPoolPublicInfo();
    }
    const m = String(mode).match(/^slot_(\d+)$/);
    if (m) {
        const idx = parseInt(m[1], 10);
        if (idx >= 0 && idx < pool.length) {
            _selectedKeyMode = `slot_${idx}`;
        }
    } else if (/^\d+$/.test(String(mode))) {
        const idx = parseInt(String(mode), 10);
        if (idx >= 0 && idx < pool.length) {
            _selectedKeyMode = `slot_${idx}`;
        }
    }
    return getKeyPoolPublicInfo();
}

export function getKeyPoolPublicInfo() {
    const pool = resolveGeminiKeyPool();
    return {
        mode: _selectedKeyMode,
        totalKeys: pool.length,
        activeSlotIndex: _liveStatusState.activeSlotIndex,
        activeSlotLabel: _liveStatusState.activeSlotLabel,
        slots: pool.map(s => ({
            index: s.index,
            id: s.id,
            label: s.label,
            masked: s.masked,
            source: s.source
        }))
    };
}

export function loadGeminiEnvSilently() {
    const pool = resolveGeminiKeyPool();
    return pool.length > 0;
}

export function getMaskedKeyInfo() {
    const pool = resolveGeminiKeyPool();
    if (pool.length === 0) return { configured: false, masked: null, source: 'none', totalKeys: 0 };
    return {
        configured: true,
        masked: pool[0].masked,
        source: pool[0].source,
        totalKeys: pool.length,
        mode: _selectedKeyMode
    };
}

export function getCoachStatus() {
    const pool = resolveGeminiKeyPool();
    const hasKeys = pool.length > 0;
    const onlineVerified = Boolean(hasKeys && _liveStatusState.verifiedOnline && _liveStatusState.lastHttpOk);
    let badge = 'Offline Determinista $0';
    if (hasKeys) {
        const freeCount = pool.filter(s => /NO BILLING|FREE|GRATUITO|PREPAGO/i.test(s.label)).length;
        const poolTag = pool.length > 1
            ? (_selectedKeyMode === 'auto_rotate_free'
                ? `Auto Free ${freeCount || pool.length}x`
                : _selectedKeyMode === 'auto_rotate'
                ? `Auto Pool ${pool.length}x`
                : `Slot ${Number(_selectedKeyMode.replace('slot_', '')) + 1}/${pool.length}`)
            : 'Free Tier';
        badge = `Online: gemini-decision-1 (Free Tier · ${poolTag})`;
    }
    return {
        model: 'gemini-decision-1',
        apiVersion: 'v1beta',
        onlineConfigured: hasKeys,
        verifiedOnline: onlineVerified,
        keySource: _cachedApiKeySource,
        keyPool: getKeyPoolPublicInfo(),
        lastLatencyMs: _liveStatusState.lastLatencyMs,
        lastCheckedAt: _liveStatusState.lastCheckedAt,
        badge,
        confidenceThreshold: DECISION_CONFIDENCE_THRESHOLD
    };
}

/**
 * Pre-computes an ultra-compact categorical bucket payload from a demo window slice
 * (eliminating raw noisy numbers for crisp Decisions API calibration).
 */
export function buildWindowBuckets(windowInfo = {}) {
    // Allow passing pre-bucketed objects directly
    if (windowInfo.speed_bucket && windowInfo.wall_alignment && windowInfo.door_or_gap_bucket) {
        return {
            map: String(windowInfo.map || 'E1M1'),
            category: String(windowInfo.category || 'uv_speed'),
            speed_bucket: windowInfo.speed_bucket,
            wall_alignment: windowInfo.wall_alignment,
            door_or_gap_bucket: windowInfo.door_or_gap_bucket,
            prng_combat_state: windowInfo.prng_combat_state || 'static',
            turn_efficiency: windowInfo.turn_efficiency || 'clean',
            sr50_opportunity: windowInfo.sr50_opportunity || (windowInfo.speed_bucket === 'sr50_max' ? 'optimal_sr50' : 'sub_sr50_straight'),
            tic_waste_profile: windowInfo.tic_waste_profile || (windowInfo.door_or_gap_bucket === 'door_approach' ? 'door_wait' : 'clean')
        };
    }

    const traceSlice = Array.isArray(windowInfo.traceSlice) ? windowInfo.traceSlice : [];
    const ticSlice = Array.isArray(windowInfo.ticSlice) ? windowInfo.ticSlice : [];

    // 1. speed_bucket calibrated to Vanilla Doom v1.9 physics:
    //    walk~8.3 u/t, run~16.67 u/t, SR40~21.34 u/t, SR50~23.57 u/t, wallrun>28 u/t
    let avgSpeed = Number(windowInfo.avgSpeed ?? windowInfo.speed ?? 0);
    let wallBonkCount = Number(windowInfo.wallBonkTics || 0);
    if (traceSlice.length > 0 && !Number.isFinite(windowInfo.avgSpeed)) {
        avgSpeed = traceSlice.reduce((s, t) => s + Number(t.speed || 0), 0) / traceSlice.length;
    }
    if (traceSlice.length >= 2) {
        for (let i = 1; i < traceSlice.length; i++) {
            const prevSpd = Number(traceSlice[i - 1].speed || 0);
            const curSpd = Number(traceSlice[i].speed || 0);
            if (prevSpd >= 12.0 && (prevSpd - curSpd) >= 4.5) wallBonkCount++;
        }
    }
    let speed_bucket = 'sr40';
    if (avgSpeed < 2.0) speed_bucket = 'stopped';
    else if (avgSpeed < 14.5) speed_bucket = 'sub_sr40';
    else if (avgSpeed < 19.5) speed_bucket = 'sr40';
    else if (avgSpeed < 22.4) speed_bucket = 'near_sr50';
    else speed_bucket = 'sr50_max';

    // 2. wall_alignment: north_wallrun_candidate | east_wallrun_candidate | open_space
    let wall_alignment = 'open_space';
    if (windowInfo.wallAlignment) {
        wall_alignment = windowInfo.wallAlignment;
    } else if (traceSlice.length >= 2) {
        const dx = Math.abs((traceSlice[traceSlice.length - 1].x || 0) - (traceSlice[0].x || 0));
        const dy = Math.abs((traceSlice[traceSlice.length - 1].y || 0) - (traceSlice[0].y || 0));
        const dySigned = (traceSlice[traceSlice.length - 1].y || 0) - (traceSlice[0].y || 0);
        const dxSigned = (traceSlice[traceSlice.length - 1].x || 0) - (traceSlice[0].x || 0);
        if (dySigned > 24 && dx < 6) wall_alignment = 'north_wallrun_candidate';
        else if (dxSigned > 24 && dy < 6) wall_alignment = 'east_wallrun_candidate';
    } else if (windowInfo.orthogonalWall) {
        wall_alignment = 'north_wallrun_candidate';
    }

    // 3. door_or_gap_bucket: glide_32u_gap | door_approach | open
    const hasUseBtn = ticSlice.some(t => ((t.buttons || 0) & 2) !== 0) || Boolean(windowInfo.nearDoor || windowInfo.approachingSwitch);
    const isGlide = Boolean(windowInfo.narrowGap || windowInfo.glideCandidate) ||
        (avgSpeed > 0.2 && avgSpeed < 4.5 && ticSlice.some(t => Math.abs(t.forwardmove || 0) >= 25));
    let door_or_gap_bucket = 'open';
    if (hasUseBtn) door_or_gap_bucket = 'door_approach';
    else if (isGlide) door_or_gap_bucket = 'glide_32u_gap';

    // 4. prng_combat_state: static | combat_active
    // Pure speed categories (uv_speed, nomo, nm_speed, pacifist) only lock PRNG on critical damage/death
    // or a door/enemy blockage; passive ambient P_Random ticks (lights/distant monsters) stay static.
    const normCategory = String(windowInfo.category || 'uv_speed').trim().toLowerCase();
    const pureSpeed = isPureSpeedCategory(normCategory);
    let prngChanged = Boolean(windowInfo.prngCombatActive);
    if (!prngChanged && traceSlice.length >= 2) {
        const firstTr = traceSlice[0];
        const lastTr = traceSlice[traceSlice.length - 1];
        const firstPrnd = firstTr.prndIndex;
        const lastPrnd = lastTr.prndIndex;
        const killsDelta = (lastTr.kills || 0) - (firstTr.kills || 0);
        const firedAttack = ticSlice.some(t => ((t.buttons || 0) & 1) !== 0);
        const healthDrop = (Number(firstTr.health ?? 100) - Number(lastTr.health ?? 100));
        const criticalDamageOrDeath = healthDrop >= 25 || Number(lastTr.health ?? 100) <= 20;
        const doorOrEnemyBlock = (door_or_gap_bucket === 'door_approach' && avgSpeed < 3.5 && (firstPrnd !== lastPrnd));
        if (pureSpeed) {
            prngChanged = criticalDamageOrDeath || doorOrEnemyBlock;
        } else {
            prngChanged = (firstPrnd !== lastPrnd) || killsDelta > 0 || firedAttack || criticalDamageOrDeath;
        }
    }
    const prng_combat_state = prngChanged ? 'combat_active' : 'static';

    // 5. turn_efficiency: clean | micro_wobble | overturn
    let turn_efficiency = 'clean';
    if (ticSlice.length >= 2) {
        let signFlips = 0;
        let maxAbsTurn = 0;
        let prevSign = 0;
        for (const t of ticSlice) {
            const turn = Number(t.angleturn || 0);
            const absT = Math.abs(turn);
            if (absT > maxAbsTurn) maxAbsTurn = absT;
            const s = turn > 0 ? 1 : (turn < 0 ? -1 : 0);
            if (s !== 0 && prevSign !== 0 && s !== prevSign) signFlips++;
            if (s !== 0) prevSign = s;
        }
        if (maxAbsTurn >= 4096) turn_efficiency = 'overturn';
        else if (signFlips >= 2) turn_efficiency = 'micro_wobble';
    } else if (Number(windowInfo.wallBonkTics || 0) > 2) {
        turn_efficiency = 'micro_wobble';
    }

    // 6. sr50_opportunity & tic_waste_profile (Vanilla v1.9 movement physics diagnostics)
    let turnClampedSr40Tics = 0;
    let unstrafeTics = 0;
    let idleTics = 0;
    for (const t of ticSlice) {
        const fm = Math.abs(Number(t.forwardmove || 0));
        const sm = Math.abs(Number(t.sidemove || 0));
        const turn = Math.abs(Number(t.angleturn || 0));
        if (fm === 0 && sm === 0) idleTics++;
        else if (fm >= 40 && sm === 0) unstrafeTics++;
        else if (fm >= 40 && sm >= 40 && turn > 0) turnClampedSr40Tics++;
    }

    let sr50_opportunity = 'optimal_sr50';
    if (avgSpeed >= 27.5) sr50_opportunity = 'wallrun_boost';
    else if (speed_bucket === 'stopped' || wallBonkCount >= 2 || idleTics >= 2) sr50_opportunity = 'idle_or_bonk';
    else if (turnClampedSr40Tics >= 2) sr50_opportunity = 'turn_clamped_sr40';
    else if (speed_bucket !== 'sr50_max' || unstrafeTics >= 2) sr50_opportunity = 'sub_sr50_straight';

    let tic_waste_profile = 'clean';
    if (door_or_gap_bucket === 'door_approach' && avgSpeed < 10.0) tic_waste_profile = 'door_wait';
    else if (turn_efficiency !== 'clean' || wallBonkCount >= 2) tic_waste_profile = 'wobble_drag';
    else if (unstrafeTics >= 2 || idleTics >= 2) tic_waste_profile = 'unstrafe_straight';

    return {
        map: String(windowInfo.map || 'E1M1'),
        category: String(windowInfo.category || 'uv_speed'),
        speed_bucket,
        wall_alignment,
        door_or_gap_bucket,
        prng_combat_state,
        turn_efficiency,
        sr50_opportunity,
        tic_waste_profile
    };
}

function _scoreNumberToLabel(scoreVal) {
    if (typeof scoreVal === 'string' && SHAVE_PRIORITY_LABELS.includes(scoreVal)) {
        return scoreVal;
    }
    const idx = Math.max(0, Math.min(SHAVE_PRIORITY_LABELS.length - 1, Math.round(Number(scoreVal) || 0)));
    return SHAVE_PRIORITY_LABELS[idx];
}

function _scoreLabelToNumber(label) {
    const idx = SHAVE_PRIORITY_LABELS.indexOf(label);
    return idx >= 0 ? idx : 1;
}

/**
 * Deterministic $0 offline heuristic matching the exact 5-question typed output shape
 * of `ai.decisions.create` (`noul`, `choice`, `score` + `.confidence` / `.probabilities`).
 */
export function evaluateOfflineDeterministic(windowInfo = {}) {
    const buckets = buildWindowBuckets(windowInfo);

    const combatActive = buckets.prng_combat_state === 'combat_active';
    const prngProb = combatActive ? 0.91 : 0.08;

    let technique = 'momentum_preserve';
    let priorityIdx = 1; // low
    let radius = 'medium_8_tics';
    let oppProb = 0.62;

    if (buckets.door_or_gap_bucket === 'door_approach') {
        technique = 'door_use_timing';
        priorityIdx = combatActive ? 2 : 3;
        radius = 'tight_3_tics';
        oppProb = 0.86;
    } else if (buckets.door_or_gap_bucket === 'glide_32u_gap') {
        technique = 'glide_32u_squeeze';
        priorityIdx = 3;
        radius = 'tight_3_tics';
        oppProb = 0.82;
    } else if (buckets.wall_alignment !== 'open_space') {
        technique = 'wallrun_north_east';
        priorityIdx = combatActive ? 2 : 3;
        radius = 'wide_15_tics';
        oppProb = 0.84;
    } else if (buckets.turn_efficiency === 'micro_wobble' || buckets.turn_efficiency === 'overturn') {
        technique = 'corner_tighten';
        priorityIdx = combatActive ? 2 : 3;
        radius = 'medium_8_tics';
        oppProb = 0.80;
    } else if (buckets.speed_bucket === 'stopped' || buckets.speed_bucket === 'sub_sr40' || buckets.speed_bucket === 'sr40') {
        technique = 'sr50_straight_optimize';
        priorityIdx = buckets.speed_bucket === 'stopped' ? 4 : (combatActive ? 2 : 3);
        radius = buckets.speed_bucket === 'sr40' ? 'wide_15_tics' : 'medium_8_tics';
        oppProb = 0.88;
    } else {
        technique = 'momentum_preserve';
        priorityIdx = combatActive ? 0 : 1;
        radius = 'tight_3_tics';
        oppProb = 0.24;
    }

    const priorityLabel = SHAVE_PRIORITY_LABELS[priorityIdx];
    const techKeys = Object.keys(DECISION_QUESTIONS_SCHEMA.target_xdre_technique.criteria);
    const radKeys = Object.keys(DECISION_QUESTIONS_SCHEMA.search_radius.criteria);

    const techProbs = Object.fromEntries(techKeys.map(k => [k, k === technique ? 0.84 : +(0.16 / (techKeys.length - 1)).toFixed(3)]));
    const radProbs = Object.fromEntries(radKeys.map(k => [k, k === radius ? 0.82 : +(0.18 / (radKeys.length - 1)).toFixed(3)]));
    const prioProbs = Object.fromEntries(SHAVE_PRIORITY_LABELS.map((_, i) => [String(i), i === priorityIdx ? 0.85 : 0.0375]));

    return {
        source: 'offline_deterministic_0clp',
        model: 'gemini-decision-1',
        confident: true,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        buckets,
        hasShaveOpportunity: oppProb >= 0.5,
        lockPrngCombat: prngProb >= DECISION_CONFIDENCE_THRESHOLD,
        targetTechnique: technique,
        shavePriorityScore: priorityIdx,
        shavePriorityLabel: priorityLabel,
        searchRadius: radius,
        // Backward-compatible aliases for server_tas.mjs / applet / train_neat.mjs
        selectedMacro: technique,
        isStuck: buckets.speed_bucket === 'stopped',
        quality: priorityLabel,
        answers: {
            has_shave_opportunity: { type: 'noul', noul: oppProb, confidence: Math.max(oppProb, 1 - oppProb) },
            lock_prng_combat: { type: 'noul', noul: prngProb, confidence: Math.max(prngProb, 1 - prngProb) },
            target_xdre_technique: { type: 'choice', choice: technique, confidence: 0.84, probabilities: techProbs },
            shave_priority: { type: 'score', score: priorityIdx, label: priorityLabel, confidence: 0.85, probabilities: prioProbs },
            search_radius: { type: 'choice', choice: radius, confidence: 0.82, probabilities: radProbs }
        }
    };
}

export class GeminiDecisionCoach {
    constructor(options = {}) {
        this.enabled = options.enabled ?? true;
        this.apiKey = options.apiKey ?? resolveGeminiApiKey();
        this.confidenceThreshold = options.confidenceThreshold ?? DECISION_CONFIDENCE_THRESHOLD;
        this._aiClient = options.client || null;
        this._clientsBySlot = new Map();
        this._decisionCache = new Map();
        this._decisionCacheMax = options.cacheMax ?? 256;
        this.totalCalls = 0;
        this.cacheHits = 0;
        this.totalInputTokens = 0;
        this.totalOutputTokens = 0;
        this.liveCalls = 0;
        this.fallbackCalls = 0;
    }

    _pickOrderedSlots() {
        const pool = resolveGeminiKeyPool();
        if (pool.length === 0) {
            return this.apiKey ? [{ index: 0, id: 'slot_0', label: 'Custom Key', key: this.apiKey, masked: _maskKey(this.apiKey) }] : [];
        }
        if (_selectedKeyMode.startsWith('slot_')) {
            const pinnedIdx = parseInt(_selectedKeyMode.replace('slot_', ''), 10);
            if (pinnedIdx >= 0 && pinnedIdx < pool.length) {
                return [pool[pinnedIdx]];
            }
        }
        let activePool = pool;
        if (_selectedKeyMode === 'auto_rotate_free') {
            const freeOnly = pool.filter(s => /NO BILLING|FREE|GRATUITO|PREPAGO/i.test(s.label));
            if (freeOnly.length > 0) activePool = freeOnly;
        }
        // Round-robin rotation starting at current cursor, with automatic failover across active pool
        const start = (_rrCursor++) % activePool.length;
        const ordered = [];
        for (let i = 0; i < activePool.length; i++) {
            ordered.push(activePool[(start + i) % activePool.length]);
        }
        return ordered;
    }

    async _getClientForSlot(slot) {
        if (this._aiClient) return this._aiClient;
        if (!slot?.key) return null;
        if (this._clientsBySlot.has(slot.key)) {
            return this._clientsBySlot.get(slot.key);
        }
        const { GoogleGenAI } = await import('@google/genai');
        const client = new GoogleGenAI({
            apiKey: slot.key,
            apiVersion: 'v1beta',
            httpOptions: { apiVersion: 'v1beta' }
        });
        this._clientsBySlot.set(slot.key, client);
        return client;
    }

    /**
     * Builds the exact `ai.decisions.create` request payload (0 output tokens).
     */
    buildDecisionRequest(windowInfo = {}, frameBase64 = null, mimeType = 'image/jpeg') {
        const buckets = buildWindowBuckets(windowInfo);
        const input = [
            { type: 'text', text: JSON.stringify(buckets) }
        ];
        if (frameBase64 && typeof frameBase64 === 'string') {
            input.push({
                type: 'image',
                data: frameBase64,
                mime_type: mimeType,
                resolution: 'low'
            });
        }
        return {
            model: 'gemini-decision-1',
            input,
            questions: DECISION_QUESTIONS_SCHEMA
        };
    }

    /**
     * Evaluates a single TAS telemetry window via official `gemini-decision-1` (`ai.decisions.create`),
     * gating decisions by `confidence >= 0.70` and falling back cleanly to $0 offline determinism.
     */
    async evaluateWindow(windowInfo = {}, options = {}) {
        const fallback = evaluateOfflineDeterministic(windowInfo);
        const orderedSlots = this._pickOrderedSlots();
        if (!this.enabled || options.forceOffline || orderedSlots.length === 0) {
            this.fallbackCalls++;
            return fallback;
        }

        const payload = this.buildDecisionRequest(
            windowInfo,
            options.frameBase64 || null,
            options.mimeType || 'image/jpeg'
        );

        // Zero-token LRU cache for identical categorical bucket signatures (when no frame image is attached)
        const cacheKey = (!options.frameBase64 && !options.bypassCache)
            ? JSON.stringify(fallback.buckets)
            : null;
        if (cacheKey && this._decisionCache.has(cacheKey)) {
            this.cacheHits++;
            const cached = this._decisionCache.get(cacheKey);
            return { ...cached, cacheHit: true, latencyMs: 0, inputTokens: 0 };
        }

        let lastErr = null;
        const t0 = Date.now();
        for (const slot of orderedSlots) {
            try {
                const ai = await this._getClientForSlot(slot);
                if (!ai || !ai.decisions || typeof ai.decisions.create !== 'function') {
                    this.fallbackCalls++;
                    return { ...fallback, fallbackReason: 'sdk_decisions_namespace_unavailable' };
                }

                const result = await ai.decisions.create(payload);
                const latencyMs = Date.now() - t0;
                const ans = result?.answers || {};

                const inTokens = Number(result?.usage?.total_input_tokens ?? result?.usage?.totalInputTokens ?? 0);
                this.totalCalls++;
                this.liveCalls++;
                this.totalInputTokens += inTokens;
                _liveStatusState = {
                    verifiedOnline: true,
                    lastHttpOk: true,
                    lastLatencyMs: latencyMs,
                    lastCheckedAt: new Date().toISOString(),
                    lastError: null,
                    activeSlotIndex: slot.index,
                    activeSlotLabel: `${slot.label} (${slot.masked})`
                };

                const oppAns = ans.has_shave_opportunity || fallback.answers.has_shave_opportunity;
                const prngAns = ans.lock_prng_combat || fallback.answers.lock_prng_combat;
                const techAns = ans.target_xdre_technique || fallback.answers.target_xdre_technique;
                const prioAns = ans.shave_priority || fallback.answers.shave_priority;
                const radAns = ans.search_radius || fallback.answers.search_radius;

                const oppConf = Number(oppAns.confidence ?? 0) >= this.confidenceThreshold;
                const prngConf = Number(prngAns.confidence ?? 0) >= this.confidenceThreshold;
                const techConf = Number(techAns.confidence ?? 0) >= this.confidenceThreshold;
                const prioConf = Number(prioAns.confidence ?? 0) >= this.confidenceThreshold;
                const radConf = Number(radAns.confidence ?? 0) >= this.confidenceThreshold;

                const hasShaveOpportunity = oppConf
                    ? Number(oppAns.noul ?? 0) >= 0.5
                    : fallback.hasShaveOpportunity;

                const pureSpeedCat = isPureSpeedCategory(fallback.buckets?.category);
                const rawLockPrng = prngConf
                    ? Number(prngAns.noul ?? 0) >= this.confidenceThreshold
                    : fallback.lockPrngCombat;
                // In pure speed categories, never over-lock clean movement windows where prng_combat_state is static.
                const lockPrngCombat = pureSpeedCat
                    ? (fallback.buckets?.prng_combat_state === 'combat_active' && rawLockPrng)
                    : rawLockPrng;

                const targetTechnique = (techConf && techAns.choice && techAns.choice !== 'other')
                    ? techAns.choice
                    : fallback.targetTechnique;

                const rawPrioScore = prioConf ? Number(prioAns.score ?? fallback.shavePriorityScore) : fallback.shavePriorityScore;
                const shavePriorityLabel = _scoreNumberToLabel(rawPrioScore);
                const shavePriorityScore = Number.isFinite(rawPrioScore) ? +rawPrioScore.toFixed(3) : _scoreLabelToNumber(shavePriorityLabel);

                const searchRadius = (radConf && radAns.choice && radAns.choice !== 'other')
                    ? radAns.choice
                    : fallback.searchRadius;

                const outObj = {
                    source: 'gemini-decision-1',
                    model: 'gemini-decision-1',
                    keySlot: { index: slot.index, label: slot.label, masked: slot.masked },
                    confident: Boolean(oppConf && techConf && prioConf),
                    latencyMs,
                    inputTokens: inTokens,
                    outputTokens: 0,
                    buckets: fallback.buckets,
                    hasShaveOpportunity,
                    lockPrngCombat,
                    targetTechnique,
                    shavePriorityScore,
                    shavePriorityLabel,
                    searchRadius,
                    selectedMacro: targetTechnique,
                    isStuck: fallback.buckets.speed_bucket === 'stopped',
                    quality: shavePriorityLabel,
                    answers: {
                        has_shave_opportunity: {
                            type: 'noul',
                            noul: Number(oppAns.noul ?? 0),
                            confidence: Number(oppAns.confidence ?? 0)
                        },
                        lock_prng_combat: {
                            type: 'noul',
                            noul: Number(prngAns.noul ?? 0),
                            confidence: Number(prngAns.confidence ?? 0)
                        },
                        target_xdre_technique: {
                            type: 'choice',
                            choice: techAns.choice,
                            probabilities: techAns.probabilities || {},
                            confidence: Number(techAns.confidence ?? 0)
                        },
                        shave_priority: {
                            type: 'score',
                            score: Number(prioAns.score ?? 0),
                            label: _scoreNumberToLabel(prioAns.score),
                            probabilities: prioAns.probabilities || {},
                            confidence: Number(prioAns.confidence ?? 0)
                        },
                        search_radius: {
                            type: 'choice',
                            choice: radAns.choice,
                            probabilities: radAns.probabilities || {},
                            confidence: Number(radAns.confidence ?? 0)
                        }
                    }
                };
                if (cacheKey) {
                    if (this._decisionCache.size >= this._decisionCacheMax) {
                        const firstKey = this._decisionCache.keys().next().value;
                        this._decisionCache.delete(firstKey);
                    }
                    this._decisionCache.set(cacheKey, outObj);
                }
                return outObj;
            } catch (err) {
                lastErr = err;
                // Rotate to next key in pool on 429 / quota / auth / transient error
                continue;
            }
        }

        this.fallbackCalls++;
        _liveStatusState = {
            verifiedOnline: false,
            lastHttpOk: false,
            lastLatencyMs: Date.now() - t0,
            lastCheckedAt: new Date().toISOString(),
            lastError: lastErr?.message || 'request_failed',
            activeSlotIndex: null,
            activeSlotLabel: null
        };
        return {
            ...fallback,
            fallbackReason: lastErr?.message || 'request_failed'
        };
    }

    /**
     * Evaluates a batch of candidate demo windows in parallel with bounded concurrency
     * so `train_neat.mjs` can prune/rank/direct XDRE brute-force at $0 Free Tier.
     */
    async evaluateWindowsBatch(windows = [], options = {}) {
        const concurrency = Math.max(1, Math.min(8, options.concurrency || 6));
        const results = new Array(windows.length);
        let cursor = 0;

        async function worker(coach) {
            while (cursor < windows.length) {
                const i = cursor++;
                results[i] = await coach.evaluateWindow(windows[i], options);
            }
        }

        const workers = Array.from({ length: Math.min(concurrency, windows.length) }, () => worker(this));
        await Promise.all(workers);
        return results;
    }

    /**
     * Multi-segment triage in ONE single `ai.decisions.create` request (0 output tokens).
     * Evaluates top 8-12 demo segments simultaneously and ranks them for the LNS Shaver.
     */
    async triageSegmentsBatch(segments = [], options = {}) {
        const topSegs = (segments || []).slice(0, Math.min(12, Math.max(1, options.maxSegments || 10)));
        const fallbackMap = new Map();
        for (let i = 0; i < topSegs.length; i++) {
            const s = topSegs[i];
            const op = s.type === 'straight_clean' ? 'sr50_upgrade'
                : s.type === 'turning_loss' ? 'turn_compress'
                : s.type === 'door_use' ? 'early_use'
                : s.type === 'combat' ? 'prng_nudge'
                : 'tic_delete_stitch';
            const prioScore = Math.max(1, Math.min(4, Math.round((s.potential || 60) / 30)));
            fallbackMap.set(s.id, {
                segmentId: s.id,
                operator: op,
                priorityScore: prioScore,
                priorityLabel: _scoreNumberToLabel(prioScore),
                source: 'offline_deterministic_0clp'
            });
        }

        const orderedSlots = this._pickOrderedSlots();
        if (!this.enabled || options.forceOffline || orderedSlots.length === 0 || topSegs.length === 0) {
            this.fallbackCalls++;
            return { source: 'offline_deterministic_0clp', directives: fallbackMap, inputTokens: 0, outputTokens: 0, live: false };
        }

        const compactSummary = topSegs.map((s, idx) => ({
            idx,
            id: s.id,
            type: s.type,
            len: s.length,
            avgSpd: s.avgSpeed,
            sr50GapPct: s.length > 0 ? Math.round(((s.subSr50Tics || 0) / s.length) * 100) : 0,
            prndDelta: s.prndChanges,
            use: s.useCount,
            failedOps: Array.isArray(s.failedOps) ? s.failedOps : undefined
        }));

        const questions = {};
        for (let i = 0; i < topSegs.length; i++) {
            questions[`seg_${i}_op`] = {
                type: 'choice',
                instructions: `Best Vanilla Doom v1.9 LNS operator for segment idx=${i} (${topSegs[i].type}, len=${topSegs[i].length}, avgSpd=${topSegs[i].avgSpeed}).`,
                criteria: {
                    sr50_upgrade: 'Upgrade straight/diagonal tics to pure SR50 (23.57 u/t).',
                    turn_compress: 'Compress strafe-turning loss into 1-2 sharp turns + SR50.',
                    tic_delete_stitch: 'Delete redundant frames and bridge trajectory back.',
                    early_use: 'Trigger rising-edge BT_USE 1-5 tics earlier.',
                    prng_nudge: 'Micro-nudge angle before combat for faster RNG kill.',
                    skip: 'Segment already optimal.'
                }
            };
            questions[`seg_${i}_prio`] = {
                type: 'score',
                instructions: `Expected tic-shave priority for segment idx=${i}.`,
                criteria: SHAVE_PRIORITY_LABELS
            };
        }

        const payload = {
            model: 'gemini-decision-1',
            input: [{ type: 'text', text: JSON.stringify({ map: options.map || 'E1M1', category: options.category || 'uv_speed', segments: compactSummary }) }],
            questions
        };

        const t0 = Date.now();
        for (const slot of orderedSlots) {
            try {
                const ai = await this._getClientForSlot(slot);
                if (!ai || !ai.decisions || typeof ai.decisions.create !== 'function') break;
                const result = await ai.decisions.create(payload);
                const ans = result?.answers || {};
                const inTokens = Number(result?.usage?.total_input_tokens ?? result?.usage?.totalInputTokens ?? 0);
                this.totalCalls++;
                this.liveCalls++;
                this.totalInputTokens += inTokens;
                _liveStatusState = {
                    verifiedOnline: true,
                    lastHttpOk: true,
                    lastLatencyMs: Date.now() - t0,
                    lastCheckedAt: new Date().toISOString(),
                    lastError: null,
                    activeSlotIndex: slot.index,
                    activeSlotLabel: `${slot.label} (${slot.masked})`
                };

                const directives = new Map();
                for (let i = 0; i < topSegs.length; i++) {
                    const s = topSegs[i];
                    const fb = fallbackMap.get(s.id);
                    const opAns = ans[`seg_${i}_op`];
                    const prAns = ans[`seg_${i}_prio`];
                    const op = (opAns && Number(opAns.confidence ?? 0) >= this.confidenceThreshold && opAns.choice)
                        ? opAns.choice
                        : fb.operator;
                    let secondaryOperator = null;
                    if (opAns?.probabilities && typeof opAns.probabilities === 'object') {
                        const ranked = Object.entries(opAns.probabilities)
                            .filter(([k]) => k !== op && k !== 'skip')
                            .sort((a, b) => Number(b[1]) - Number(a[1]));
                        if (ranked.length > 0 && Number(ranked[0][1]) >= 0.12) {
                            secondaryOperator = ranked[0][0];
                        }
                    }
                    const prioScore = (prAns && Number(prAns.confidence ?? 0) >= this.confidenceThreshold)
                        ? Number(prAns.score ?? fb.priorityScore)
                        : fb.priorityScore;
                    directives.set(s.id, {
                        segmentId: s.id,
                        operator: op,
                        secondaryOperator,
                        confidence: Number(opAns?.confidence ?? 0),
                        priorityScore: prioScore,
                        priorityLabel: _scoreNumberToLabel(prioScore),
                        source: 'gemini-decision-1'
                    });
                }
                return { source: 'gemini-decision-1', directives, inputTokens: inTokens, outputTokens: 0, live: true };
            } catch {
                continue;
            }
        }
        this.fallbackCalls++;
        return { source: 'offline_deterministic_0clp', directives: fallbackMap, inputTokens: 0, outputTokens: 0, live: false };
    }

    /**
     * Backward-compatible wrapper used by `train_neat.mjs` NEAT generation loop.
     */
    async evaluateGenerationState(state = {}, options = {}) {
        const res = await this.evaluateWindow(state, options);
        const tacticMap = {
            sr50_straight_optimize: 'keep_current_route',
            wallrun_north_east: 'flank_left_96u',
            glide_32u_squeeze: 'widen_corner_arc',
            door_use_timing: 'keep_current_route',
            corner_tighten: 'widen_corner_arc',
            momentum_preserve: 'keep_current_route'
        };
        return {
            source: res.source,
            tactic: tacticMap[res.targetTechnique] || 'keep_current_route',
            regime: res.shavePriorityScore >= 2.5 ? 'fine_sr50_exploit' : 'high_novelty_escape',
            interveneProb: res.answers.has_shave_opportunity.noul,
            qualityScore: res.shavePriorityScore,
            answers: res.answers
        };
    }

    async coachPlateau(telemetrySummary = {}, options = {}) {
        const res = await this.evaluateWindow(telemetrySummary, options);
        return {
            source: res.source,
            recommendedMacro: res.selectedMacro,
            isStuck: res.isStuck,
            windowQuality: res.quality,
            answers: res.answers
        };
    }
}

// Self-contained CLI smoke test (`node gemini_decision_coach.mjs --smoke-test`)
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun && process.argv.includes('--smoke-test')) {
    const coach = new GeminiDecisionCoach();
    const sampleWindow = {
        map: 'E1M1',
        category: 'uv_speed',
        speed_bucket: 'sr40',
        wall_alignment: 'north_wallrun_candidate',
        door_or_gap_bucket: 'door_approach',
        prng_combat_state: 'static',
        turn_efficiency: 'micro_wobble'
    };
    const reqPayload = coach.buildDecisionRequest(sampleWindow);
    const keysValid = Object.keys(reqPayload.questions).every(k => /^[A-Za-z0-9_-]{1,64}$/.test(k));
    const res = await coach.evaluateWindow(sampleWindow);
    const keyInfo = getMaskedKeyInfo();
    console.log(JSON.stringify({
        ok: Boolean(
            keysValid &&
            res.answers?.has_shave_opportunity &&
            res.answers?.lock_prng_combat &&
            res.answers?.target_xdre_technique?.choice &&
            res.answers?.shave_priority &&
            res.answers?.search_radius?.choice
        ),
        liveConnected: res.source === 'gemini-decision-1',
        latencyMs: res.latencyMs,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        keyConfigured: keyInfo.configured,
        keySource: keyInfo.source,
        status: getCoachStatus(),
        keysValid,
        sampleDecision: {
            source: res.source,
            confident: res.confident,
            hasShaveOpportunity: res.hasShaveOpportunity,
            lockPrngCombat: res.lockPrngCombat,
            targetTechnique: res.targetTechnique,
            shavePriorityLabel: res.shavePriorityLabel,
            shavePriorityScore: res.shavePriorityScore,
            searchRadius: res.searchRadius,
            fallbackReason: res.fallbackReason || null,
            answers: res.answers
        }
    }, null, 2));
}
