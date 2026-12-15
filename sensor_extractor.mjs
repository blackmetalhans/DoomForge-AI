/**
 * Extractor y normalizador de telemetría sensorial v4.0 para NEAT (DoomForge AI).
 * Inspecciona directamente la memoria lineal de WASM (WASM32 / ILP32) con cero sobrecarga.
 *
 * Mejoras v2.0 (Colín, Dic 2026):
 * - 7 rayos Lidar (-90°, -55°, -25°, 0°, +25°, +55°, +90°) para cubrir el ángulo ciego de SR50 (±45°).
 * - Respuesta no-lineal de proximidad (1.0 = pegado a muro, 0.0 = libre >512u) para reacción inmediata anti-murallas.
 * - Vector de velocidad proyectado hacia el objetivo y detección de fricción lateral.
 */

export const E1M1_EXIT_TARGET = {
    x: 2912.0,
    y: -4768.0
};

export const LIDAR_ANGLES = [-90.0, -55.0, -25.0, 0.0, 25.0, 55.0, 90.0];

export function getEnvironmentSensors(Module, playerMobjPtr, currentTarget = E1M1_EXIT_TARGET) {
    if (!Module || playerMobjPtr === 0) return null;

    const HEAP32 = Module.HEAP32;
    const ptr32 = playerMobjPtr >> 2;

    const x = HEAP32[ptr32 + 3] / 65536.0;
    const y = HEAP32[ptr32 + 4] / 65536.0;
    const z = HEAP32[ptr32 + 5] / 65536.0;

    const angleBam = HEAP32[ptr32 + 8] >>> 0;
    const angleDeg = (angleBam / 4294967296.0) * 360.0;
    const angleRad = angleDeg * (Math.PI / 180.0);

    const momx = HEAP32[ptr32 + 18] / 65536.0;
    const momy = HEAP32[ptr32 + 19] / 65536.0;
    const speed = Math.hypot(momx, momy);
    const health = HEAP32[ptr32 + 27];

    const target = currentTarget || E1M1_EXIT_TARGET;
    const dx = target.x - x;
    const dy = target.y - y;
    const distanceToTarget = Math.hypot(dx, dy);

    const targetAngleRad = Math.atan2(dy, dx);
    const targetAngleDeg = targetAngleRad * (180.0 / Math.PI);

    let relativeAngle = targetAngleDeg - angleDeg;
    while (relativeAngle <= -180.0) relativeAngle += 360.0;
    while (relativeAngle > 180.0) relativeAngle -= 360.0;
    const relRad = relativeAngle * (Math.PI / 180.0);

    // 7 rayos Lidar en distancias físicas crudas (unidades Doom) y proximidad [0..1]
    const lidarRaw = [512, 512, 512, 512, 512, 512, 512];
    const lidarProx = [0, 0, 0, 0, 0, 0, 0];
    if (typeof Module._get_ray_distance === 'function') {
        for (let i = 0; i < 7; i++) {
            const d = Math.max(0.0, Module._get_ray_distance(LIDAR_ANGLES[i]));
            lidarRaw[i] = d;
            // Proximidad alta cuando hay pared a menos de 384 unidades (crítico a <64u)
            lidarProx[i] = Math.max(0.0, 1.0 - Math.min(d, 384.0) / 384.0);
        }
    }

    // Compatibilidad retroactiva de 5 rayos normalizados
    const lidar = [
        Math.min(lidarRaw[1] / 2048.0, 1.0),
        Math.min(lidarRaw[2] / 2048.0, 1.0),
        Math.min(lidarRaw[3] / 2048.0, 1.0),
        Math.min(lidarRaw[4] / 2048.0, 1.0),
        Math.min(lidarRaw[5] / 2048.0, 1.0)
    ];

    // Velocidad proyectada en el eje de mirada y lateral
    const fwdVel = (momx * Math.cos(angleRad) + momy * Math.sin(angleRad)) / 24.0;
    const sideVel = (momx * Math.sin(angleRad) - momy * Math.cos(angleRad)) / 24.0;
    const useHint = target.useAction && distanceToTarget < 140.0 ? 1.0 : 0.0;

    // Vector de entrada normalizado de 15 dimensiones (100% acotado en [-1.5, 1.5])
    const rawVector = new Float32Array([
        Math.min(distanceToTarget / 1500.0, 1.5), // 0: distancia al waypoint
        Math.sin(relRad),                         // 1: seno error angular (giro suave sin salto en ±180°)
        Math.cos(relRad),                         // 2: coseno alineación (+1 mirando al waypoint, -1 de espaldas)
        Math.min(speed / 24.0, 1.2),              // 3: rapidez escalada a SR50 (~23.5 u/tic)
        Math.max(-1.2, Math.min(1.2, fwdVel)),    // 4: avance real (0 si choca frontalmente con muro)
        Math.max(-1.2, Math.min(1.2, sideVel)),   // 5: strafe real
        useHint,                                  // 6: indicador de puerta/switch cercano
        lidarProx[0],                             // 7: muro -90° (izq pura)
        lidarProx[1],                             // 8: muro -55° (izq SR50)
        lidarProx[2],                             // 9: muro -25° (frente-izq)
        lidarProx[3],                             // 10: muro 0° (frente puro)
        lidarProx[4],                             // 11: muro +25° (frente-der)
        lidarProx[5],                             // 12: muro +55° (der SR50)
        lidarProx[6],                             // 13: muro +90° (der pura)
        (lidarProx[1] + lidarProx[2]) - (lidarProx[4] + lidarProx[5]) // 14: gradiente libre izq vs der
    ]);

    return {
        x, y, z,
        angleBam, angleDeg, angleRad,
        momx, momy, speed,
        health, distanceToTarget, relativeAngle,
        lidar,
        lidarRaw,
        lidarProx,
        minFrontDist: Math.min(lidarRaw[2], lidarRaw[3], lidarRaw[4]),
        rawVector
    };
}
