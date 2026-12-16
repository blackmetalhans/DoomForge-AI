# Reglas Locales del Repositorio — Doom1-TAS-IA

1. **Response Mode:** Always respond in direct technical engineering mode without activating narrative personas or global creative-writing rules.
2. **Frozen WASM Toolchain:** Never install or run `emsdk`, `cmake`, or `ninja` locally (hardware: AMD E2-9000e, 8 GB RAM, 5400 RPM HDD); `wasm/chocolate-doom.wasm` is frozen.
3. **I/O & Indexing Hygiene:** Never read files `>50 KB` in full or scan `node_modules`, `build`, `legacy`, `.jsonl`, `.db`, or binary `.wad`/`.wasm` files; append telemetry only via PowerShell `Add-Content -Encoding UTF8`.
4. **UTF-8 Without BOM:** Never use PowerShell `Set-Content -Encoding UTF8` on JSON or HTML files (it injects a UTF-8 BOM); always write UTF-8 without BOM (e.g. `[System.IO.File]::WriteAllText(..., (New-Object System.Text.UTF8Encoding $false))` or Node `fs.writeFileSync`).
5. **TAS Optimization Invariant:** Never lock entire windows on PRNG changes when category invariants (`exit`, `kills`, `secrets`) still pass; always pair local window speedups with tail time-shifting and trajectory re-stitching.
6. **Verification & Clean Teardown:** Always run `node --check` on modified `.mjs` files and `npm test` before closing, and kill background test servers cleanly.
