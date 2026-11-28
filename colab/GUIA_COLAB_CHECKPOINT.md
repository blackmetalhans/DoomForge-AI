# 🎮 ESTACIÓN MATA-DSDA // GUÍA DEFINITIVA & CHECKPOINT

> **Para Hans y para Gemini Web:** Este documento explica cómo opera la estación de trabajo **Doom1-TAS-IA (Mata-DSDA)** en Google Colab con el nuevo **Reproductor Visual Interactivo (HTML5 Canvas + Telemetría TIC a TIC)** y el motor de optimización Beam Search.

---

## 1. 🌟 Novedades del Cuaderno Refactorizado
El cuaderno `colab/Doom_TAS_IA_Cloud_Trainer.ipynb` fue completamente elevado de categoría:
- **Reproductor HTML5 Canvas Integrado (Celda 4):**
  - No depende de imágenes estáticas ni GIFs ciegos.
  - Dibuja el mapa topológico, los waypoints BFS de `WADNavigator`, el rastro del marine y su vector de mirada angular.
  - **Controles tácticos:** Play/Pause, Step TIC a TIC (inspección milimétrica de inputs), Reset, barra de desplazamiento temporal (scrubber) y selector de velocidad (0.5x, 1x, 2x, 4x).
  - **Telemetría viva:** Muestra en pantalla el TIC actual, tiempo en segundos, velocidad instantánea, pico máximo, ángulo y estado de botones inyectados (`forwardmove`, `sidemove`, `USE`).
- **Soporte Nativo E1M1 & MAP01 (Celda 2):**
  - Permite alternar entre Doom 1 (`E1M1: Hangar`) y Doom 2 (`MAP01: Entryway`).
  - Provisión desatendida con Freedoom 0.13.0 BSD (o montaje opcional de Google Drive con tus WADs originales).
- **Beam Search Optimizer Activado (Celda 5):**
  - Ejecuta la exploración en haz de caminos directamente en la nube (`beam_search_tas.mjs`), calculando las mejores ramas de velocidad y técnicas como Strafe-50 (SR50).
- **Descarga Directa (Celda 6):**
  - Entrega los archivos `.lmp` verificados para reproducirlos en `chocolate-doom` o `dsda-doom`.

---

## 2. 🚀 Cómo Ejecutar la Estación en Google Colab
1. Sube los cambios al repositorio remoto:
   ```bash
   git add -A && git commit -m "feat(colab): reproductor visual interactivo html5 canvas y telemetria tic a tic" && git push
   ```
2. Abre el cuaderno directamente en Colab:
   `https://colab.research.google.com/github/blackmetalhans/Doom1-TAS-IA/blob/master/colab/Doom_TAS_IA_Cloud_Trainer.ipynb`
3. Dale a **Entorno de ejecución -> Ejecutar todas** (Runtime -> Run all).
4. En la **Celda 4**, interactúa con el reproductor: dale a **Play**, ajusta la velocidad o avanza **TIC a TIC** con **Step** para ver cómo la IA ejecuta cada micro-maniobra.

---

## 3. 💬 Prompt de Reanudación para Gemini Web
Si retomas la sesión en Gemini Web más adelante, pégale este texto tal cual:
> *"Estoy retomando el proyecto https://github.com/blackmetalhans/Doom1-TAS-IA. Abre colab/Doom_TAS_IA_Cloud_Trainer.ipynb. El repositorio ya cuenta con Chocolate Doom WASM empaquetado, WADNavigator para extracción BFS de waypoints, optimizador Beam Search ('Mata-DSDA') y un Reproductor Visual Interactivo en HTML5 Canvas con telemetría TIC a TIC integrado en la Celda 4. Ayúdame a afinar los waypoints de E1M1 en beam_search_tas.mjs para recortar más tics a la ruta hasta el switch de salida."*
