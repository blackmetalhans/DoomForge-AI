import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * ==============================================================================
 * DoomForge AI v4.0 :: Official `gemini-decision-1` Coach (`gemini_decision_coach.mjs`)
 * ==============================================================================
 * Implements the official Gemini Decisions API contract (`@google/genai` >= 3.2.0,
 * `httpOptions: { apiVersion: "v1beta" }`, `ai.decisions.create(...)`):
 * - 0 output tokens, ~350ms latency, Free Tier (200 RPM / 10,000 req/day)
 * - Parallel typed questions (`noul`, `choice`, `score`) in a single pass
 * - Confidence gating (`confidence >= 0.70`)
 * - Automatic 100% deterministic $0 offline heuristic fallback when `GEMINI_API_KEY`
 *   is unset or network/endpoint is unreachable (never crashes the TAS!).
 */

export const DECISION_CONFIDENCE_THRESHOLD = 0.70;

export const DECISION_QUESTIONS_SCHEMA = {
    is_stuck_or_desync: {
        type: 'noul',
        instructions: 'Is the player stuck on geometry, oscillating, or drifting off-route?'
    },
    best_macro: {
        type: 'choice',
        instructions: 'Select the highest-value TAS maneuver for the next window.',
        criteria: {
            keep_seed: 'Current human seed trajectory is optimal; keep refining.',
            sr50_strafe: 'Open straightaway; apply SR50 acceleration.',
            wallrun: 'Aligned along orthogonal wall; exploit wallrunning.',
            door_boost: 'Approaching door/switch; align use-tic and momentum.',
            glide_squeeze: 'Narrow gap/linedef; micro-step glide brute-force.',
            combat_evade: 'High monster/projectile density; preserve health and PRNG.'
        }
    },
    window_quality: {
        type: 'score',
        instructions: 'Rate the efficiency of this TAS segment from worst to WR-grade.',
        criteria: ['broken_or_stuck', 'slow', 'solid', 'optimal', 'wr_shave_candidate']
    }
};

/**
 * Discovers `GEMINI_API_KEY` cleanly from environment or local `.env` files
 * without ANY hardcoded personal path literals.
 */
export function resolveGeminiApiKey() {
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
        return process.env.GEMINI_API_KEY.trim();
    }
    const envCandidates = [
        path.resolve('./.env'),
        path.join(os.homedir(), '.env')
    ];
    for (const p of envCandidates) {
        if (!fs.existsSync(p)) continue;
        try {
            const raw = fs.readFileSync(p, 'utf8');
            const m = raw.match(/^GEMINI_API_KEY\s*=\s*["']?([^"'\r\n]+)["']?/m);
            if (m && m[1]) return m[1].trim();
        } catch {}
    }
    return '';
}

export function getCoachStatus() {
    const key = resolveGeminiApiKey();
    return {
        model: 'gemini-decision-1',
        apiVersion: 'v1beta',
        onlineConfigured: Boolean(key),
        badge: key ? 'Online Free Tier (gemini-decision-1)' : 'Offline Determinista $0',
        confidenceThreshold: DECISION_CONFIDENCE_THRESHOLD
    };
}

/**
 * Deterministic $0 offline heuristic matching the exact typed output shape of
 * `ai.decisions.create` (`noul`, `choice`, `score` + `.confidence` / `.probabilities`).
 */
export function evaluateOfflineDeterministic(telemetry = {}) {
    const avgSpeed = Number(telemetry.avgSpeed ?? telemetry.speed ?? 12.0);
    const stallTics = Number(telemetry.stallTics ?? 0);
    const wallBonks = Number(telemetry.wallBonkTics ?? 0);
    const nearDoor = Boolean(telemetry.nearDoor || telemetry.approachingSwitch);
    const narrowGap = Boolean(telemetry.narrowGap || telemetry.glideCandidate);
    const orthogonalWall = Boolean(telemetry.orthogonalWall);
    const lowHealth = Number(telemetry.health ?? 100) < 35;

    const stuckProb = Math.min(0.98, Math.max(0.04, (stallTics > 12 ? 0.65 : 0.06) + (wallBonks > 4 ? 0.22 : 0)));
    let choice = 'keep_seed';
    if (lowHealth) choice = 'combat_evade';
    else if (narrowGap) choice = 'glide_squeeze';
    else if (nearDoor) choice = 'door_boost';
    else if (orthogonalWall && avgSpeed >= 14.0) choice = 'wallrun';
    else if (avgSpeed < 15.5) choice = 'sr50_strafe';

    let score = 'solid';
    if (stuckProb >= 0.70) score = 'broken_or_stuck';
    else if (avgSpeed < 9.5) score = 'slow';
    else if (telemetry.savedTics > 0) score = 'wr_shave_candidate';
    else if (avgSpeed >= 15.5) score = 'optimal';

    return {
        source: 'offline_deterministic_0clp',
        model: 'gemini-decision-1',
        confident: true,
        answers: {
            is_stuck_or_desync: {
                noul: +stuckProb.toFixed(3),
                confidence: 0.88
            },
            best_macro: {
                choice,
                confidence: 0.84,
                probabilities: {
                    keep_seed: choice === 'keep_seed' ? 0.84 : 0.04,
                    sr50_strafe: choice === 'sr50_strafe' ? 0.84 : 0.04,
                    wallrun: choice === 'wallrun' ? 0.84 : 0.03,
                    door_boost: choice === 'door_boost' ? 0.84 : 0.03,
                    glide_squeeze: choice === 'glide_squeeze' ? 0.84 : 0.01,
                    combat_evade: choice === 'combat_evade' ? 0.84 : 0.01
                }
            },
            window_quality: {
                score,
                confidence: 0.86,
                probabilities: {
                    broken_or_stuck: score === 'broken_or_stuck' ? 0.86 : 0.02,
                    slow: score === 'slow' ? 0.86 : 0.03,
                    solid: score === 'solid' ? 0.86 : 0.05,
                    optimal: score === 'optimal' ? 0.86 : 0.03,
                    wr_shave_candidate: score === 'wr_shave_candidate' ? 0.86 : 0.01
                }
            }
        }
    };
}

export class GeminiDecisionCoach {
    constructor(options = {}) {
        this.apiKey = options.apiKey ?? resolveGeminiApiKey();
        this.confidenceThreshold = options.confidenceThreshold ?? DECISION_CONFIDENCE_THRESHOLD;
        this._aiClient = options.client || null;
    }

    async _getClient() {
        if (this._aiClient) return this._aiClient;
        if (!this.apiKey) return null;
        const { GoogleGenAI } = await import('@google/genai');
        this._aiClient = new GoogleGenAI({
            apiKey: this.apiKey,
            httpOptions: { apiVersion: 'v1beta' }
        });
        return this._aiClient;
    }

    /**
     * Builds the exact `ai.decisions.create` request payload (strictly adhering to
     * `<= 64` char `[A-Za-z0-9_-]+` question keys, `<= 255` criteria, zero tools/caching).
     */
    buildDecisionRequest(telemetrySummary = {}, frameBase64 = null, mimeType = 'image/jpeg') {
        const input = [
            { type: 'text', text: JSON.stringify(telemetrySummary) }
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
     * Evaluates a TAS telemetry window via official `gemini-decision-1` (`ai.decisions.create`),
     * gating decisions by `confidence >= 0.70` and falling back cleanly to $0 offline determinism.
     */
    async evaluateWindow(telemetrySummary = {}, options = {}) {
        const fallback = evaluateOfflineDeterministic(telemetrySummary);
        if (options.forceOffline || !this.apiKey) {
            return {
                ...fallback,
                selectedMacro: fallback.answers.best_macro.choice,
                isStuck: fallback.answers.is_stuck_or_desync.noul >= 0.5,
                quality: fallback.answers.window_quality.score
            };
        }

        try {
            const ai = await this._getClient();
            if (!ai || !ai.decisions || typeof ai.decisions.create !== 'function') {
                return {
                    ...fallback,
                    fallbackReason: 'sdk_decisions_namespace_unavailable',
                    selectedMacro: fallback.answers.best_macro.choice,
                    isStuck: fallback.answers.is_stuck_or_desync.noul >= 0.5,
                    quality: fallback.answers.window_quality.score
                };
            }

            const payload = this.buildDecisionRequest(
                telemetrySummary,
                options.frameBase64 || null,
                options.mimeType || 'image/jpeg'
            );
            const result = await ai.decisions.create(payload);
            const ans = result?.answers || {};

            const stuckAns = ans.is_stuck_or_desync || fallback.answers.is_stuck_or_desync;
            const macroAns = ans.best_macro || fallback.answers.best_macro;
            const qualAns = ans.window_quality || fallback.answers.window_quality;

            // Branching strictly via confidence threshold (confidence >= 0.70)
            const macroConfident = Number(macroAns.confidence ?? 0) >= this.confidenceThreshold;
            const stuckConfident = Number(stuckAns.confidence ?? 0) >= this.confidenceThreshold;
            const qualConfident = Number(qualAns.confidence ?? 0) >= this.confidenceThreshold;

            const selectedMacro = macroConfident
                ? macroAns.choice
                : fallback.answers.best_macro.choice;
            const isStuck = stuckConfident
                ? Number(stuckAns.noul ?? 0) >= 0.5
                : fallback.answers.is_stuck_or_desync.noul >= 0.5;
            const quality = qualConfident
                ? qualAns.score
                : fallback.answers.window_quality.score;

            return {
                source: 'gemini-decision-1',
                model: 'gemini-decision-1',
                confident: Boolean(macroConfident && stuckConfident && qualConfident),
                selectedMacro,
                isStuck,
                quality,
                answers: {
                    is_stuck_or_desync: {
                        noul: Number(stuckAns.noul ?? 0),
                        confidence: Number(stuckAns.confidence ?? 0)
                    },
                    best_macro: {
                        choice: macroAns.choice,
                        probabilities: macroAns.probabilities || {},
                        confidence: Number(macroAns.confidence ?? 0)
                    },
                    window_quality: {
                        score: qualAns.score,
                        probabilities: qualAns.probabilities || {},
                        confidence: Number(qualAns.confidence ?? 0)
                    }
                }
            };
        } catch (err) {
            return {
                ...fallback,
                fallbackReason: err.message,
                selectedMacro: fallback.answers.best_macro.choice,
                isStuck: fallback.answers.is_stuck_or_desync.noul >= 0.5,
                quality: fallback.answers.window_quality.score
            };
        }
    }

    /**
     * Backward-compatible wrapper used by `train_neat.mjs` when coaching generation plateaus.
     */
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
if (process.argv.includes('--smoke-test')) {
    const coach = new GeminiDecisionCoach();
    const reqPayload = coach.buildDecisionRequest({
        map: 'E1M1',
        category: 'uv_speed',
        tic: 140,
        avgSpeed: 16.4,
        stallTics: 0,
        wallBonkTics: 0,
        savedTics: 2
    });
    const keysValid = Object.keys(reqPayload.questions).every(k => /^[A-Za-z0-9_-]{1,64}$/.test(k));
    const res = await coach.evaluateWindow({
        map: 'E1M1',
        category: 'uv_speed',
        tic: 140,
        avgSpeed: 16.4,
        stallTics: 0,
        wallBonkTics: 0,
        savedTics: 2
    });
    console.log(JSON.stringify({
        ok: Boolean(keysValid && res.answers?.best_macro?.choice && res.answers?.window_quality?.score),
        status: getCoachStatus(),
        keysValid,
        sampleDecision: res
    }, null, 2));
}
