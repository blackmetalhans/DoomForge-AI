# 🔥 DoomForge AI v4.5 (Español)

> **Estudio Determinista de Nueva Generación para Speedrunning y TAS de Doom v1.9: Editor XDRE Tic-a-Tic, Toma de Control Manual en Vivo, Trucos Secretos y Neuroevolución WASM (`0` dependencias pip · 1 paquete npm opcional para el coach IA · `$0.00 CLP` costo operativo).**

**[🇺🇸 Read English Documentation](./README.md)**

![DoomForge AI v4.0 Estudio 3D WAD + Radar Vectorial + Editor XDRE en Vivo](./docs/doomforge_demo.gif)

---

## 🎯 ¿Por qué DoomForge AI jubila a las reliquias antiguas de TAS?

Las herramientas clásicas para armar demos de Doom (como viejos builds de XDRE o editores hexadecimales a ciegas) obligaban a elegir entre editar tablas interminables sin ver la geometría del mapa o usar bots ciegos que giraban en círculos y rompían el `P_Random()` de los combates.

**DoomForge AI v4.5** integra **Chocolate Doom v1.9 real compilado a WebAssembly (`complevel 2 / 3 / 4`, `byte[0] == 109`)** y se adapta a **todo tipo de jugador o creador de TAS**:

1. **⚡ PRNG-Aware Human-Seed TAS Shaver (`doomforge.mjs shave`):**
   - Toma demos reales de `dsdarchive.com`, guarda snapshots instantáneos del heap WASM de 64 MB (`0 GC`) y recorta tics desde el switch de salida hacia atrás (`Tail-First -> Empalme de Puertas/Inercia -> Pulido de Micro-Ángulos`) sin desincronizar el `prndindex` (`0..255`) ni los monstruos.
   - **Resultados verificados:** `E1M2 UV-Speed` semilla humana real de DSDA (`e1m2-021.lmp` por `depr4vity`) recortada de **`769 -> 758 tics` (`-11 tics / -0.31s`, `21.97s -> 21.66s`, `run1 === run2`, `compliance.valid: true`)**; `E1M1 UV-Speed` **`317 -> 315 tics` (`8.99s`)**; `MAP02 UV-Max` **`1946 -> 1943 tics`** (`90/90 Kills` y `1/1 Secret`).
2. **🎛️ Editor Manual Estilo XDRE + Fuerza Bruta Local en WASM:**
   - Tabla tic a tic en vivo (`Tic | FWD | SIDE | TURN | BTN | Velocidad | X,Y | PRND Daño Siguiente`) para artesanos de tics hechos a mano, con edición por rangos, inserción/borrado de tics, `Undo/Redo`, Savestates instantáneos y botón **`🔬 Brute-Force Ventana [A..B]`** que resuelve puertas y curvas cerradas en `<30ms`.
3. **🕹️ Toma de Control Manual en Vivo ("Tomar el Volante unos Segundos"):**
   - Pausa cualquier demo en el tic que quieras (tanto en el **Estudio Web 3D** como en el **Estudio Nativo de Escritorio**), pulsa **`🔴 Tomar Control Manual Aquí`**, juega tú mismo por `1–10 segundos` (`WASD + Flechas + Espacio=USE + F=Disparo`) y empalma tus tics humanos directamente dentro del `.lmp` validado en WASM.
4. **🗺️ Episodios Completos, Todos los Waypoints Web y Expansiones DSDA:**
   - Selector directo de mapas individuales o **episodios/campañas completas** de **The Ultimate Doom (`E1M1..E4M9`, Episodios 1 al 4)** y **Doom II (`MAP01..MAP32`, Starport / City / Hell / Secretos)**.
   - Soporte integrado + botón **`+WAD DSDA`** para **Final Doom (`plutonia`, `tnt`)**, **SIGIL** y megawads clásicos (**`scythe`, `av`, `hr`, `mm`, `mm2`, `requiem`, `pl2`, `btsxe1`**, o cualquier slug en `dsdarchive.com/api/demos`).
   - Extrae y usa **todos los waypoints de las demos web** (spawn, puertas, switches, vértices de curva, secretos y ruta densa) y permite agregar/borrar waypoints propios con un clic en el radar.

---

## 🖥️ Interfaz Progressive Disclosure: Modo Simple vs Modo Pro (4 Pestañas) + Estudio 3D SSE

Tanto la **App Nativa de Escritorio (`doomforge_applet.py`, `1180x660`)** como el **Estudio Web 3D (`js-client/`, `http://127.0.0.1:8080`)** caben holgados en pantallas `1280x700` / `1366x768` sin botones cortados, sincronizados en tiempo real contra una única fuente de verdad (`server_tas.mjs`) mediante **SSE (`/api/events`)**:

- **✨ Modo Simple (Activo por Defecto al Abrir):**
  - Barra superior limpia de 1 fila (`WAD`, `Mapa/Episodio`, `8 Categorías DSDA`, `⚡ Auto-Optimizar (Shave)`, `▶ Abrir Estudio 3D`), visor central (`wad_renderer_3d.mjs` con geometría `.wad` real `PLAYPAL` + portales + radar táctico), **HUD en vivo de 5 datos** (`Tic actual | Tiempo (s) | Velocidad | Kills & Secrets | Estado`) y botón único `⚙ Modo Pro` (panel avanzado colapsado por defecto).
- **⚙️ Modo Pro (Oculto hasta Activarlo — 4 Pestañas Limpias):**
  1. **`1. XDRE`** — Grilla de 9 filas tic a tic, splice WASM en `~15ms`, toma de control con teclado en vivo (`WASD + Flechas + Espacio + F`), 10 macros speedrun con tooltips bilingües `ES / EN` y micro brute-forcer de ventana.
  2. **`2. IA / Coach`** — Diagnóstico táctico de atascos y recomendación de macros con `gemini-decision-1` (o fallback 100% offline determinista `$0`).
  3. **`3. WAD / DSDA`** — Ejecutor de episodios completos, carga de `.wad` propios y cosechador en vivo de demos `dsdarchive.com`.
  4. **`4. Export`** — Verificación determinista y exportación `.lmp` Vanilla v1.9 (`byte[0] == 109`).

---

## 🎩 Librería de Macros y Trucos Secretos de Speedrunners (Doom v1.9)

| Macro / Truco | Mecánica Física en Doom v1.9 | Uso Táctico |
| :--- | :--- | :--- |
| `SR50_R` / `SR50_L` | `FWD=50, SIDE=±50, TURN=0` (`23.57 u/tic`) | Sprint diagonal máximo legal en Vanilla (+41% de velocidad) |
| `SR40_ARC_L` / `SR40_ARC_R` | `FWD=50, SIDE=±40, TURN=±768` | Curvas rápidas respetando la regla `G_BuildTiccmd` de Vanilla |
| `GLIDE_32_CARDINAL` | Alineación cardinal BAM exacta + `FWD=4` | Cruzar grietas exactas de `32.000u` con el radio de `32u` del marine |
| `WALLRUN_NORTH` | Bug `P_SlideMove` en muros Norte/Este | Impulso de ~`33+ u/tic` deslizándose pegado a murallas N/E |
| `ZEROPRESS_USE` | Pulso limpio de flanco de subida `0 -> BT_USE` | Activar switches a través de muros (Zero-Press) y puertas al primer tic |
| `KEYGRAB_BUMP` | Choque diagonal `SR50` contra pedestal | Agarrar llaves elevadas por solapamiento de caja (`<20u`) |
| `ROCKET_BOOST_FIRE` | `BT_ATTACK` sincronizado con vector `SR50/40` | Impulso por explosión (Rocket/Damage Boost) hacia salidas altas |
| `BRAKE_STOP` | Contrafreno `FWD=-50` por `1–2 tics` | Clavar la inercia al instante sobre plataformas o bordes estrechos |
| `RNG_CYCLE_FIRE` | Avance controlado de `P_Random()` + vista previa | Manipular `prndindex` para asegurar tiros de `15 HP` o `8x` en proyectiles |
| `WEAPON_SLOT` | `BT_CHANGE \| ((slot-1) << 3)` en 1 tic | Cambio instantáneo de arma sin soltar `SR50` |

---

## 🚀 Inicio Rápido (Cero Dependencias Externas)

### Requisitos
- **Node.js `>= 18`** (1 paquete `npm` opcional `@google/genai` solo para el coach IA; todo lo demás funciona offline).
- **Python `>= 3.9`** (`tkinter` estándar incluido; 0 paquetes `pip` externos).
- **Tus IWADs originales:** Copia `doom1.wad` y/o `doom2.wad` (y opcionalmente `plutonia.wad` / `tnt.wad`) en `./assets/` o define `DOOMWADDIR`. *(Los `.wad` comerciales están protegidos en `.gitignore`).*

### 1. Abrir Estudio Nativo de Escritorio (Inicia en Modo Simple, 0 RAM de Navegador)
```bash
python doomforge_applet.py
# O doble clic en Launch_DoomForge_AI.bat en Windows (o: node doomforge.mjs applet)
```

### 2. Abrir Estudio Web 3D Sincronizado por SSE (`http://127.0.0.1:8080`)
```bash
node server_tas.mjs
# O también: node doomforge.mjs web
```

### 3. Comandos Unificados por Consola (`doomforge.mjs`)
```bash
# Afeitar récord humano DSDA en E1M1 (física Vanilla estricta, exporta .lmp v1.9)
node doomforge.mjs shave --map=E1M1 --category=uv_speed --tas-mode=vanilla --iters=60

# Afeitar demo UV-Max con combate preservando 100% Kills y 100% Secrets
node doomforge.mjs shave --map=MAP02 --category=uv_max --tas-mode=vanilla --iters=60

# Optimizar un Episodio completo de Doom 1 (E1M1..E1M9) o campaña de Doom II (MAP01..MAP11)
node doomforge.mjs campaign --episode=1 --category=uv_speed --tas-mode=vanilla --iters=50
node doomforge.mjs campaign --maps=MAP01..MAP11 --category=uv_speed --iters=50

# Cosechar demos de expansiones (Plutonia / TNT) o registrar megawads de DSDA
node doomforge.mjs harvest --wad=plutonia --map=MAP01 --category=uv_speed --human
node doomforge.mjs harvest --add-wad=scythe --title="Scythe Megawad"

# Inyectar trucos o editar rangos de tics desde CLI
node doomforge.mjs edit-tics --map=E1M1 --trick=SR50_R --start=25 --end=70

# Ejecutar la suite completa de verificación determinista
node doomforge.mjs test
```

---

## 🧠 Coach Opcional `gemini-decision-1` (`$0.00 CLP` Offline-First)

DoomForge AI funciona **100% offline a costo `$0`** de fábrica con su motor determinista local (`Offline Determinista $0`). Si opcionalmente defines `GEMINI_API_KEY`, `gemini_decision_coach.mjs` consulta **`gemini-decision-1`** mediante `@google/genai` (`httpOptions: { apiVersion: "v1beta" }`, `ai.decisions.create`) con 5 decisiones tipadas sin tokens de salida por ventana de telemetría (`has_shave_opportunity`, `lock_prng_combat`, `target_xdre_technique`, `shave_priority`, `search_radius`) y umbral `confidence >= 0.70`. Soporta un pool de llaves (`GEMINI_API_KEY_1..N`) con rotación y failover, y vuelve automáticamente al modo offline si no hay llave o internet. Copia `.env.example` a `.env` para configurarlo.

## ☕ Apoyo

Si DoomForge AI te ahorra tics, puedes [invitarme un café](https://buymeacoffee.com/punkito).

## 📜 Licencia

Distribuido bajo **GPL-2.0** (compatible con el código fuente oficial de Chocolate Doom / Doom v1.9). Utiliza tus propios archivos IWAD originales.
