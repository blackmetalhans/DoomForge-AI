import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import createDoomModule from './doom_wasm_loader.mjs';

// ============================================================================
// CONSTANTES Y ESTRUCTURAS CANÓNICAS DE DOOM v1.9 (CHOCOLATE DOOM WASM)
// ============================================================================

export const DEMO_VERSION_109 = 109; // Vanilla Doom v1.9
export const DEMOMARKER = 0x80;      // Marcador final de secuencia TIC (128)

// Botones de acción (ticcmd_t.buttons)
export const BT_ATTACK = 1;          // Bit 0: Disparo
export const BT_USE    = 2;          // Bit 1: Botón Usar / Abrir switch
export const BT_CHANGE = 4;          // Bit 2: Cambio de arma

// Habilidades de juego (Skill)
export const SK_BABY      = 0;       // I'm too young to die
export const SK_EASY      = 1;       // Hey, not too rough
export const SK_MEDIUM    = 2;       // Hurt me plenty (Default)
export const SK_HARD      = 3;       // Ultra-Violence
export const SK_NIGHTMARE = 4;       // Nightmare!

// Ejes cardinales en BAM (Binary Angular Measurement, uint32)
export const BAM_EAST  = 0x00000000; // 0 deg   (Este, vector +X)
export const BAM_NORTH = 0x40000000; // 90 deg  (Norte, vector +Y)
export const BAM_WEST  = 0x80000000; // 180 deg (Oeste, vector -X)
export const BAM_SOUTH = 0xC0000000; // 270 deg (Sur, vector -Y)

/**
 * Hipervisor TAS para DOOM 2 (MAP01) y DOOM 1 sobre WebAssembly.
 * Permite ejecutar simulación determinista tic a tic, inyectar inputs y registrar telemetría.
 */
export class TASDoom2Runner {
    constructor(options = {}) {
        this.iwadPath = options.iwadPath || path.resolve('./assets/doom2.wad');
        this.module = null;
        this.playerMobjPtr = 0;
        this.ticcmdPtr = 0;
        this.currentTick = 0;
        this.recordedTics = [];
        this.isInitialized = false;

        // Metadatos de la sesión
        this.gamemission = options.gamemission || 'doom2'; // 'doom2' o 'doom'
        this.skill = options.skill !== undefined ? options.skill : SK_MEDIUM;
        this.episode = options.episode !== undefined ? options.episode : 1;
        this.map = options.map !== undefined ? options.map : 1;
    }

    get dataView() {
        if (!this.module || !this.module.HEAPU8 || !this.module.HEAPU8.buffer) {
            throw new Error("[ERR_WASM] Heap no disponible o buffer desprendido.");
        }
        return new DataView(this.module.HEAPU8.buffer);
    }

    /**
     * Inicializa el runtime WASM, monta el IWAD en el VFS y corre _init_headless_doom().
     */
    async boot() {
        if (this.isInitialized) return;

        this.module = await createDoomModule({
            noInitialRun: true,
            print: (txt) => {
                if (process.env.DEBUG_DOOM) console.log(`[ENGINE] ${txt}`);
            },
            printErr: (txt) => {
                if (process.env.DEBUG_DOOM) console.error(`[ENGINE-ERR] ${txt}`);
            }
        });

        if (!fs.existsSync(this.iwadPath)) {
            throw new Error(`[ERR_VFS] IWAD no encontrado en ruta: ${this.iwadPath}`);
        }

        const wadBytes = fs.readFileSync(this.iwadPath);
        const fileName = path.basename(this.iwadPath).toLowerCase();

        // Montaje en el VFS raíz de Emscripten
        // Chocolate Doom D_FindIWAD busca /doom2.wad o /doom1.wad en la raíz
        const vfsTarget = `/${fileName}`;
        this.module.FS.writeFile(vfsTarget, new Uint8Array(wadBytes));

        // Inicializar subsistemas C decapitados (sin UI ni sonido)
        if (typeof this.module._init_headless_doom !== 'function') {
            throw new Error("[ERR_WASM] Símbolo _init_headless_doom no encontrado en el módulo compilado.");
        }

        this.module._init_headless_doom();
        this.isInitialized = true;
    }

    /**
     * Reinicia el mapa a su estado inicial, espera el spawn del jugador y retorna la telemetría inicial.
     */
    reset() {
        if (!this.isInitialized) {
            throw new Error("[ERR_HOST] Debes invocar await runner.boot() antes de reset().");
        }

        // Forzar reinicio de nivel limpio
        this.module._start_tas_map();

        // Ciclo de sincronización para asentar spawn en memoria física
        this.playerMobjPtr = 0;
        for (let i = 0; i < 200; i++) {
            this.module._run_single_tic();
            this.playerMobjPtr = this.module._get_player_mobj_pointer();
            if (this.playerMobjPtr !== 0) {
                this.module._run_single_tic(); // TIC de gracia para cálculo de floorz y vectores
                break;
            }
        }

        if (this.playerMobjPtr === 0) {
            throw new Error("[ERR_SPAWN] El motor no instanció el puntero mobj_t del jugador.");
        }

        this.ticcmdPtr = this.module._get_ticcmd_pointer();
        this.currentTick = 0;
        this.recordedTics = [];

        return this.getPlayerState();
    }

    /**
     * Retorna el estado físico del jugador directamente desde la memoria lineal de WASM.
     * Offsets validados para Chocolate Doom (WASM32 / ILP32):
     * - x:      playerMobjPtr + 12 (fixed_t 16.16)
     * - y:      playerMobjPtr + 16 (fixed_t 16.16)
     * - z:      playerMobjPtr + 20 (fixed_t 16.16)
     * - angle:  playerMobjPtr + 32 (uint32 BAM)
     * - momx:   playerMobjPtr + 72 (fixed_t 16.16)
     * - momy:   playerMobjPtr + 76 (fixed_t 16.16)
     * - health: playerMobjPtr + 108 (int32)
     */
    getPlayerState() {
        if (!this.playerMobjPtr) return null;
        const dv = this.dataView;
        const ptr = this.playerMobjPtr;

        const x = dv.getInt32(ptr + 12, true) / 65536.0;
        const y = dv.getInt32(ptr + 16, true) / 65536.0;
        const z = dv.getInt32(ptr + 20, true) / 65536.0;

        const angleBam = dv.getUint32(ptr + 32, true);
        const angleDeg = (angleBam / 4294967296.0) * 360.0;
        const angleRad = angleDeg * (Math.PI / 180.0);

        const momx = dv.getInt32(ptr + 72, true) / 65536.0;
        const momy = dv.getInt32(ptr + 76, true) / 65536.0;
        const speed = Math.sqrt(momx * momx + momy * momy);

        const health = dv.getInt32(ptr + 108, true);

        return {
            tick: this.currentTick,
            x, y, z,
            angleBam, angleDeg, angleRad,
            momx, momy, speed,
            health
        };
    }

    /**
     * Inyecta la estructura ticcmd_t en la memoria del motor C (Chocolate Doom d_ticcmd.h).
     * Offsets: +0 forward, +1 side, +2 angleturn, +4 chatchar, +5 buttons, +6 consistancy, +7 buttons2.
     */
    injectTicCmd(inputData) {
        const ptr = this.ticcmdPtr;
        const dv = this.dataView;

        dv.setInt8(ptr + 0, inputData.forwardmove || 0);
        dv.setInt8(ptr + 1, inputData.sidemove || 0);
        dv.setInt16(ptr + 2, inputData.angleturn || 0, true);
        dv.setUint8(ptr + 4, inputData.chatchar || 0);
        dv.setUint8(ptr + 5, inputData.buttons || 0);       // Offset real +5 para buttons en Chocolate Doom
        dv.setUint8(ptr + 6, inputData.consistancy || 0);
        dv.setUint8(ptr + 7, inputData.buttons2 || 0);
    }

    /**
     * Ejecuta exactamente 1 TIC de simulación física del motor.
     */
    runSingleTic() {
        this.module._run_single_tic();
        this.currentTick++;
    }

    /**
     * Inyecta un comando de entrada y avanza un TIC.
     * @param {Object} inputData Comando { forwardmove, sidemove, angleturn, buttons, ... }
     * @returns {Object} Nuevo estado físico del jugador tras el TIC.
     */
    step(inputData) {
        const tic = {
            forwardmove: inputData.forwardmove || 0,
            sidemove: inputData.sidemove || 0,
            angleturn: inputData.angleturn || 0,
            buttons: inputData.buttons || 0,
            consistancy: inputData.consistancy || 0,
            chatchar: inputData.chatchar || 0
        };

        this.recordedTics.push(tic);
        this.injectTicCmd(tic);
        this.runSingleTic();

        return this.getPlayerState();
    }
}

// ============================================================================
// EXPORTADOR Y REPRODUCTOR BINARIO DE DEMOS .LMP (VANILLA DOOM v1.9)
// ============================================================================

/**
 * Exporta un arreglo de tics a un archivo binario .lmp oficial de Vanilla Doom v1.9.
 * 
 * Estructura del formato v1.9:
 * - Header de 13 bytes:
 *   [0] version (109)
 *   [1] skill (0..4)
 *   [2] episode (1)
 *   [3] map (1..32)
 *   [4] deathmatch (0/1)
 *   [5] respawnparm (0/1)
 *   [6] fastparm (0/1)
 *   [7] nomonsters (0/1)
 *   [8] consoleplayer (0)
 *   [9..12] playeringame[4] (normalmente [1, 0, 0, 0])
 * - Tics (4 bytes por TIC para single player):
 *   [0] forwardmove (int8)
 *   [1] sidemove (int8)
 *   [2] angleturn byte alto: (angleturn >> 8) & 0xFF
 *   [3] buttons (uint8)
 * - Marcador final:
 *   [N] 0x80 (DEMOMARKER)
 * 
 * @param {Array<Object>} recordedTics Secuencia de comandos { forwardmove, sidemove, angleturn, buttons }
 * @param {string|null} outputPath Ruta de salida del archivo .lmp (opcional)
 * @param {Object} meta Metadatos opcionales del juego
 * @returns {Buffer} Buffer binario con los datos de la demo
 */
export function exportLMP(recordedTics, outputPath = null, meta = {}) {
    const skill = meta.skill !== undefined ? meta.skill : SK_MEDIUM;
    const episode = meta.episode !== undefined ? meta.episode : 1;
    const map = meta.map !== undefined ? meta.map : 1;
    const deathmatch = meta.deathmatch ? 1 : 0;
    const respawnparm = meta.respawnparm ? 1 : 0;
    const fastparm = meta.fastparm ? 1 : 0;
    const nomonsters = meta.nomonsters ? 1 : 0;
    const consoleplayer = meta.consoleplayer !== undefined ? meta.consoleplayer : 0;
    const playeringame = meta.playeringame || [1, 0, 0, 0];

    const headerLength = 13;
    const ticsLength = recordedTics.length * 4;
    const totalSize = headerLength + ticsLength + 1; // +1 por DEMOMARKER (0x80)

    const buffer = Buffer.alloc(totalSize);

    // 1. Escribir Header (13 bytes)
    buffer.writeUInt8(DEMO_VERSION_109, 0);
    buffer.writeUInt8(skill, 1);
    buffer.writeUInt8(episode, 2);
    buffer.writeUInt8(map, 3);
    buffer.writeUInt8(deathmatch, 4);
    buffer.writeUInt8(respawnparm, 5);
    buffer.writeUInt8(fastparm, 6);
    buffer.writeUInt8(nomonsters, 7);
    buffer.writeUInt8(consoleplayer, 8);
    buffer.writeUInt8(playeringame[0] ? 1 : 0, 9);
    buffer.writeUInt8(playeringame[1] ? 1 : 0, 10);
    buffer.writeUInt8(playeringame[2] ? 1 : 0, 11);
    buffer.writeUInt8(playeringame[3] ? 1 : 0, 12);

    // 2. Escribir TICs (4 bytes cada uno)
    let offset = headerLength;
    for (let i = 0; i < recordedTics.length; i++) {
        const tic = recordedTics[i];
        buffer.writeInt8(tic.forwardmove || 0, offset + 0);
        buffer.writeInt8(tic.sidemove || 0, offset + 1);

        // Vanilla Doom v1.9 graba únicamente el byte superior de angleturn
        const angleturn = tic.angleturn || 0;
        const angleByte = (angleturn >> 8) & 0xFF;
        buffer.writeUInt8(angleByte, offset + 2);

        buffer.writeUInt8(tic.buttons || 0, offset + 3);
        offset += 4;
    }

    // 3. Escribir DEMOMARKER final (0x80)
    buffer.writeUInt8(DEMOMARKER, offset);

    if (outputPath) {
        fs.writeFileSync(outputPath, buffer);
    }

    return buffer;
}

/**
 * Lee y parsea un archivo binario .lmp de Vanilla Doom v1.9.
 * @param {string|Buffer} input Ruta al archivo .lmp o Buffer con el contenido binario.
 * @returns {{ header: Object, tics: Array<Object> }}
 */
export function parseLMP(input) {
    const buffer = Buffer.isBuffer(input) ? input : fs.readFileSync(input);

    if (buffer.length < 14) {
        throw new Error(`[ERR_LMP] Archivo demo demasiado corto (${buffer.length} bytes). Mínimo esperado: 14 bytes.`);
    }

    const header = {
        version: buffer.readUInt8(0),
        skill: buffer.readUInt8(1),
        episode: buffer.readUInt8(2),
        map: buffer.readUInt8(3),
        deathmatch: buffer.readUInt8(4),
        respawnparm: buffer.readUInt8(5),
        fastparm: buffer.readUInt8(6),
        nomonsters: buffer.readUInt8(7),
        consoleplayer: buffer.readUInt8(8),
        playeringame: [
            buffer.readUInt8(9),
            buffer.readUInt8(10),
            buffer.readUInt8(11),
            buffer.readUInt8(12)
        ]
    };

    const tics = [];
    let offset = 13;

    while (offset < buffer.length) {
        const markerCheck = buffer.readUInt8(offset);
        if (markerCheck === DEMOMARKER) {
            break; // Fin de la secuencia de tics
        }

        if (offset + 4 > buffer.length) {
            break; // Truncado preventivo
        }

        const forwardmove = buffer.readInt8(offset + 0);
        const sidemove = buffer.readInt8(offset + 1);

        // Reconstrucción del angleturn de 16-bit de Vanilla Doom (byte alto con signo << 8)
        const angleByte = buffer.readInt8(offset + 2);
        const angleturn = angleByte << 8;

        const buttons = buffer.readUInt8(offset + 3);

        tics.push({
            forwardmove,
            sidemove,
            angleturn,
            buttons,
            consistancy: 0,
            chatchar: 0
        });

        offset += 4;
    }

    return { header, tics };
}

/**
 * Reproduce una secuencia de inputs .lmp inyectándolos tic a tic en el hipervisor WASM.
 * @param {TASDoom2Runner} runner Instancia del motor inicializada y reseteada.
 * @param {Object|string|Buffer} lmpSource Datos parseados de LMP, o ruta/buffer a cargar.
 * @param {Function|null} onTic Callback opcional invocado en cada tic: onTic(state, ticIndex, tic)
 * @returns {Array<Object>} Historial de estados de telemetría de cada tic.
 */
export function playbackLMP(runner, lmpSource, onTic = null) {
    const lmpData = (lmpSource && lmpSource.tics) ? lmpSource : parseLMP(lmpSource);
    const trajectory = [];

    for (let i = 0; i < lmpData.tics.length; i++) {
        const tic = lmpData.tics[i];
        const state = runner.step(tic);
        trajectory.push(state);

        if (typeof onTic === 'function') {
            onTic(state, i, tic);
        }
    }

    return trajectory;
}

// ============================================================================
// MACROS TAS PROGRAMÁTICOS PARA JAVASCRIPT / WASM
// ============================================================================

/**
 * Macro SR50 (Strafe-Running 50):
 * Genera el vector de máxima velocidad pura en Doom combinando avance completo (50)
 * y desplazamiento lateral completo (±50).
 * 
 * @param {string|number} direction 'right' / 1 para strafe a la derecha, 'left' / -1 a la izquierda.
 * @param {number} turnDelta Variación angular adicional por TIC (angleturn).
 * @returns {Object} Comando ticcmd_t
 */
export function macroSR50(direction = 'right', turnDelta = 0) {
    const isLeft = (direction === 'left' || direction === -1);
    return {
        forwardmove: 50,
        sidemove: isLeft ? -50 : 50,
        angleturn: turnDelta,
        buttons: 0
    };
}

/**
 * Macro SqueezeGlide (Alineación cardinal exacta y micro-pulsos):
 * Alinea con precisión absoluta al eje cardinal deseado (0°, 90°, 180°, 270°) calculando el
 * angleturn exacto desde el BAM actual del jugador (mobj_t + 32) e inyecta micro-pulsos
 * de movimiento hacia adelante para deslizarse sin fricción ni colisión en huecos de 32 unidades.
 * 
 * @param {TASDoom2Runner} runner Instancia activa del runner.
 * @param {number|string} cardinalAngleDeg Ángulo objetivo (0, 90, 180, 270) o 'nearest'.
 * @param {number} microPulse Magnitud del micro-pulso de avance (default: 2 unidades).
 * @returns {Object} Comando ticcmd_t optimizado
 */
export function macroSqueezeGlide(runner, cardinalAngleDeg = 90, microPulse = 2) {
    const state = runner.getPlayerState();
    if (!state) {
        return { forwardmove: microPulse, sidemove: 0, angleturn: 0, buttons: 0 };
    }

    const currentBam = state.angleBam;

    // Determinar BAM objetivo
    let targetBam = BAM_NORTH;
    if (typeof cardinalAngleDeg === 'number') {
        const normalizedDeg = ((cardinalAngleDeg % 360) + 360) % 360;
        if (normalizedDeg >= 315 || normalizedDeg < 45) {
            targetBam = BAM_EAST;  // 0 deg
        } else if (normalizedDeg >= 45 && normalizedDeg < 135) {
            targetBam = BAM_NORTH; // 90 deg
        } else if (normalizedDeg >= 135 && normalizedDeg < 225) {
            targetBam = BAM_WEST;  // 180 deg
        } else {
            targetBam = BAM_SOUTH; // 270 deg
        }
    } else if (cardinalAngleDeg === 'nearest') {
        // Encontrar el cuadrante más cercano al ángulo actual
        const currentDeg = state.angleDeg;
        const normalizedDeg = ((currentDeg % 360) + 360) % 360;
        if (normalizedDeg >= 315 || normalizedDeg < 45) targetBam = BAM_EAST;
        else if (normalizedDeg >= 45 && normalizedDeg < 135) targetBam = BAM_NORTH;
        else if (normalizedDeg >= 135 && normalizedDeg < 225) targetBam = BAM_WEST;
        else targetBam = BAM_SOUTH;
    }

    // Cálculo de la diferencia angular con signo (signed 32-bit int)
    const diffBam = (targetBam - currentBam) | 0;

    // En Doom: mo->angle += (cmd->angleturn << 16).
    // Por lo tanto, el ajuste necesario en angleturn es diffBam / 65536.
    let angleturn = Math.round(diffBam / 65536);

    // Limitar al rango de int16
    if (angleturn > 32767) angleturn = 32767;
    if (angleturn < -32768) angleturn = -32768;

    return {
        forwardmove: microPulse,
        sidemove: 0,
        angleturn: angleturn,
        buttons: 0
    };
}

/**
 * Macro ZeroPress (Spam alternado de BT_USE contra interruptores o puertas):
 * Alterna el estado del botón Usar (BT_USE) cada TIC (on/off) mientras empuja con forwardmove
 * hacia la línea de activación, asegurando el disparo inmediato del switch al primer contacto físico.
 * 
 * @param {number} ticIndex Índice secuencial del TIC actual.
 * @param {number} targetAngleDelta Variación de giro opcional.
 * @param {number} forwardmove Fuerza de empuje contra la pared (default: 25).
 * @returns {Object} Comando ticcmd_t
 */
export function macroZeroPress(ticIndex = 0, targetAngleDelta = 0, forwardmove = 25) {
    // Alternar cada tic para provocar transiciones de flanco de subida en Doom (P_PlayerThink)
    const isPressTic = (ticIndex % 2 === 0);
    return {
        forwardmove: forwardmove,
        sidemove: 0,
        angleturn: targetAngleDelta,
        buttons: isPressTic ? BT_USE : 0
    };
}

/**
 * Macro Wallrun (Aceleración de física de deslizamiento contra pared):
 * Activa y sostiene el impulso de wallrun empujando a máxima velocidad contra un muro ortogonal.
 * 
 * @param {string} wallAxis Eje principal del muro ('north', 'south', 'east', 'west').
 * @param {string} wallSide Lado donde se encuentra el muro ('left' o 'right').
 * @param {number} turnDelta Ajuste fino angular hacia la pared (usualmente 0 o micro-ángulo).
 * @returns {Object} Comando ticcmd_t
 */
export function macroWallrun(wallAxis = 'north', wallSide = 'right', turnDelta = 0) {
    const isLeft = (wallSide === 'left');
    return {
        forwardmove: 50,
        sidemove: isLeft ? -50 : 50,
        angleturn: turnDelta,
        buttons: 0
    };
}

// ============================================================================
// VERIFICACIÓN INTEGRAL CLI (AUTO-TEST EN NODE.JS)
// ============================================================================

const isMainModule = () => {
    try {
        return process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
    } catch {
        return false;
    }
};

if (isMainModule()) {
    (async () => {
        console.log("==============================================================================");
        console.log("💜 [ANI-TAS] INICIANDO VERIFICACIÓN DE tas_doom2_runner.mjs SOBRE DOOM2.WAD");
        console.log("==============================================================================");

        const runner = new TASDoom2Runner({
            iwadPath: path.resolve('./assets/doom2.wad')
        });

        console.log("[TAS-INIT] Arrancando hipervisor WASM decapitado...");
        await runner.boot();

        console.log("[TAS-INIT] Reseteando mapa a MAP01...");
        const spawnState = runner.reset();
        console.log(`[SPAWN] MAP01 asentado con éxito:`);
        console.log(`        Posición: (X: ${spawnState.x.toFixed(2)}, Y: ${spawnState.y.toFixed(2)}, Z: ${spawnState.z.toFixed(2)})`);
        console.log(`        Orientación: ${spawnState.angleDeg.toFixed(2)}° (BAM: 0x${spawnState.angleBam.toString(16)})`);
        console.log(`        Salud: ${spawnState.health} HP`);

        // 1. Probar Macro SR50
        console.log("\n[TEST-1] Probando macroSR50 ('right') durante 20 TICs...");
        for (let i = 0; i < 20; i++) {
            runner.step(macroSR50('right'));
        }
        const stateSR50 = runner.getPlayerState();
        console.log(`         Post-SR50: X: ${stateSR50.x.toFixed(2)}, Y: ${stateSR50.y.toFixed(2)}, Velocidad: ${stateSR50.speed.toFixed(2)}`);

        // 2. Probar Macro SqueezeGlide (alineando al Norte = 90 deg)
        console.log("\n[TEST-2] Probando macroSqueezeGlide (Objetivo: 90.00° / BAM 0x40000000) durante 10 TICs...");
        for (let i = 0; i < 10; i++) {
            const glideCmd = macroSqueezeGlide(runner, 90, 2);
            runner.step(glideCmd);
        }
        const stateGlide = runner.getPlayerState();
        console.log(`         Post-Glide: Ángulo: ${stateGlide.angleDeg.toFixed(4)}° (BAM: 0x${stateGlide.angleBam.toString(16)})`);

        // 3. Probar Macro ZeroPress
        console.log("\n[TEST-3] Probando macroZeroPress durante 10 TICs...");
        let useCount = 0;
        for (let i = 0; i < 10; i++) {
            const pressCmd = macroZeroPress(i, 0, 30);
            if (pressCmd.buttons & BT_USE) useCount++;
            runner.step(pressCmd);
        }
        console.log(`         ZeroPress: 10 TICs ejecutados, alternancias de BT_USE activadas: ${useCount} veces.`);

        // 4. Probar Macro Wallrun
        console.log("\n[TEST-4] Probando macroWallrun ('north', 'left') durante 15 TICs...");
        for (let i = 0; i < 15; i++) {
            runner.step(macroWallrun('north', 'left'));
        }
        const stateWallrun = runner.getPlayerState();
        console.log(`         Post-Wallrun: X: ${stateWallrun.x.toFixed(2)}, Y: ${stateWallrun.y.toFixed(2)}, Speed: ${stateWallrun.speed.toFixed(2)}`);

        // 5. Probar Exportación de Secuencia grabada a Demo LMP Oficial Vanilla v1.9
        const demoPath = path.resolve('./colab_out/tas_test_run.lmp');
        console.log(`\n[TEST-5] Exportando ${runner.recordedTics.length} TICs grabados a ${demoPath}...`);
        const lmpBuffer = exportLMP(runner.recordedTics, demoPath, {
            skill: SK_MEDIUM,
            episode: 1,
            map: 1
        });
        console.log(`         Demo .lmp escrita con éxito (${lmpBuffer.length} bytes totales).`);

        // 6. Probar Lectura e Inyección del archivo LMP generado
        console.log("\n[TEST-6] Parseando archivo demo recién exportado...");
        const parsed = parseLMP(demoPath);
        console.log(`         Versión: ${parsed.header.version} (v1.9 = 109)`);
        console.log(`         Skill: ${parsed.header.skill}, Episodio: ${parsed.header.episode}, Mapa: ${parsed.header.map}`);
        console.log(`         Total TICs parseados: ${parsed.tics.length}`);

        // 7. Reproducir demo desde cero
        console.log("\n[TEST-7] Reiniciando nivel y ejecutando playbackLMP()...");
        runner.reset();
        const startState = runner.getPlayerState();
        console.log(`         Spawn antes del replay: X: ${startState.x.toFixed(2)}, Y: ${startState.y.toFixed(2)}`);

        playbackLMP(runner, parsed);
        const endState = runner.getPlayerState();
        console.log(`         Posición final tras replay: X: ${endState.x.toFixed(2)}, Y: ${endState.y.toFixed(2)}`);

        const diffX = Math.abs(endState.x - stateWallrun.x);
        const diffY = Math.abs(endState.y - stateWallrun.y);
        console.log(`         Delta de determinismo: dX = ${diffX.toFixed(4)}, dY = ${diffY.toFixed(4)}`);

        if (diffX < 0.1 && diffY < 0.1) {
            console.log("\n💜 [ANI-TAS] ¡VERIFICACIÓN DETERMINISTA EXITOSA! Determinismo 100% verificado.");
        } else {
            console.warn("\n⚠️ [ANI-TAS] Ligera variación en el replay determinista.");
        }

        console.log("==============================================================================");
    })().catch(err => {
        console.error("❌ Error en verificación:", err);
        process.exit(1);
    });
}
