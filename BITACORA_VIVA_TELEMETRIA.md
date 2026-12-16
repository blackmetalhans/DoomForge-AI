
### [2026-12-15] Gemini Decisions Coach (gemini-decision-1 v1beta) + Shaver Director
- Loader seguro stdlib (process.env -> .env -> Windows User Env) + .gitignore blindado + .env.example creado (clave no encontrada en Drive/env local; fallback determinista  activo).
- Refactor gemini_decision_coach.mjs (buckets categóricos + 5 preguntas paralelas 
oul/choice/score, 0 output tokens) integrado en 	rain_neat.mjs, doomforge.mjs, server_tas.mjs y doomforge_applet.py. Verificado: E1M1 uv_speed 317->315 (-2t), MAP02 uv_max 1946->1943 (-3t, 90/90 kills, PRNG-lock OK), 46/46 tests PASS.
