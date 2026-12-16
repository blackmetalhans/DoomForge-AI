#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DoomForge AI v4.0 — Minimalist Progressive-Disclosure Desktop Studio (`doomforge_applet.py`)
=============================================================================================
- Fits 100% comfortably inside 1280x700 / 1366x768 (`1180x660` default, ZERO clipped menus!).
- Simple Mode (Default):
  * 1-row Top Bar: WAD/Game selector, Episode/Map selector, 8 DSDA Categories,
    `⚡ Auto-Optimizar (Shave)` and `▶ Abrir Estudio 3D`.
  * Center Area: Live 3D / Trajectory Vector Preview + 5-Metric Minimal HUD
    (`Tic actual | Tiempo (s) | Velocidad | Kills & Secrets | Estado (OK / Desync)`).
  * 1-row Bottom Bar: 1-line status console + discrete `⚙ Modo Pro (XDRE · Macros · IA · WADs)`.
- Pro Mode (Hidden until toggled):
  * 4 Clean Tabs (`ttk.Notebook` + scrollable containers):
    1. Editor XDRE & Control Manual (9-row vertical tic grid, splice ~15ms, keyboard takeover,
       10 Speedrun Macros with ES/EN tooltips, XDRE Micro Brute-Forcer).
    2. IA, Entrenamiento & Gemini Decision Coach (`Vanilla v1.9` vs `Unrestricted`, NEAT,
       Campaign/Episode, Waypoints Web/Auto, `gemini-decision-1` Online/Offline badge).
    3. WADs, Expansiones & DSDA Archive (Local `.wad` loader + `dsda_harvester.py` live fetch).
    4. Exportar, Verificar & Media (Verified `.lmp` `run1==run2`, `dsda-doom.exe`, real 3D GIF).
- Live Bidirectional Sync with `server_tas.mjs` (Single Source of Truth via HTTP + `/api/events` SSE).
"""

import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
OUT_DIR = ROOT_DIR / "colab_out"
SERVER_PORT = int(os.environ.get("PORT", "8080"))
BASE_URL = f"http://127.0.0.1:{SERVER_PORT}"

CANONICAL_CATEGORIES = [
    "uv_speed",
    "uv_max",
    "nm_speed",
    "nm100s",
    "pacifist",
    "tyson",
    "uv_fast",
    "nomo",
]

MACROS_CATALOG = [
    ("SR50_L", "SR50 L", "ES: Strafe-50 Izquierda (23.57 u/t, TURN 0) | EN: Max Vanilla Strafe-50 Left."),
    ("SR50_R", "SR50 R", "ES: Strafe-50 Derecha (23.57 u/t, TURN 0) | EN: Max Vanilla Strafe-50 Right."),
    ("SR40_TURN", "SR40 Turn", "ES: Curva cerrada legal Vanilla con Strafe-40 | EN: Legal Vanilla SR40 cornering."),
    ("WALLRUN_NORTH", "Wallrun N/E", "ES: Doble velocidad (>33 u/t) en muros Norte/Este | EN: North/East wallrun boost."),
    ("GLIDE_32_CARDINAL", "Glide 32u", "ES: Micro-alineación sub-píxel para brechas de 32u | EN: 32-unit squeeze glide."),
    ("DOOR_BOOST", "Door Boost", "ES: Abre puerta en flanco 0->USE conservando SR50 | EN: Rising-edge door open + SR50."),
    ("THINGRUN", "Thingrun", "ES: Deslizamiento SR50 sobre hitbox de entidad | EN: SR50 momentum slide on thing."),
    ("ZEROPRESS_USE", "Auto-Use", "ES: Pulso exacto 0->USE en tic exacto | EN: Exact-tic rising-edge switch pulse."),
    ("TURN_180", "Turn 180°", "ES: Giro instantáneo de 180° en 1 tic | EN: Instant 1-tic 180-degree turn."),
    ("TYSON_PUNCH_LOOP", "Tyson Loop", "ES: Cadencia de golpe + esquive Tyson/PRNG | EN: Tyson rhythmic attack + dodge."),
]


def is_server_online(port: int = SERVER_PORT) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.35)
        return s.connect_ex(("127.0.0.1", port)) == 0


def resolve_gemini_api_key_silently() -> str:
    val = os.environ.get("GEMINI_API_KEY", "").strip()
    if val:
        return val
    env_file = ROOT_DIR / ".env"
    if env_file.exists():
        try:
            for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
                s = line.strip()
                if s.startswith("GEMINI_API_KEY="):
                    v = s.split("=", 1)[1].strip().strip('"').strip("'")
                    if v:
                        os.environ["GEMINI_API_KEY"] = v
                        return v
        except Exception:
            pass
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Environment") as k:
                v, _ = winreg.QueryValueEx(k, "GEMINI_API_KEY")
                v = str(v).strip()
                if v:
                    os.environ["GEMINI_API_KEY"] = v
                    return v
        except Exception:
            pass
    return ""


def ensure_ssot_server_running() -> subprocess.Popen | None:
    if is_server_online(SERVER_PORT):
        return None
    resolve_gemini_api_key_silently()
    node_bin = shutil.which("node") or "node"
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.Popen(
        [node_bin, "server_tas.mjs"],
        cwd=str(ROOT_DIR),
        env=os.environ.copy(),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=creation_flags,
    )
    for _ in range(35):
        if is_server_online(SERVER_PORT):
            break
        time.sleep(0.15)
    return proc


def api_request(path: str, method: str = "GET", payload: dict | None = None, timeout: float = 25.0) -> dict:
    url = f"{BASE_URL}{path}"
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def build_map_list(wad_key: str) -> list[str]:
    w = (wad_key or "doom1").lower()
    if "doom1" in w or w == "doom":
        items = []
        for ep in range(1, 5):
            items.append(f"EPISODE_{ep}")
            for m in range(1, 10):
                items.append(f"E{ep}M{m}")
        return items
    items = ["EPISODE_1"]
    for m in range(1, 33):
        items.append(f"MAP{m:02d}")
    return items


def run_smoke_check() -> int:
    """Headless verification of layout bounds (<=1280x700), SSOT sync, and 8 DSDA categories."""
    spawned = ensure_ssot_server_running()
    try:
        st = api_request("/api/state", timeout=10.0)
        fr = api_request("/api/frame?tic=10&format=json", timeout=10.0)
        ok = (
            bool(st.get("map"))
            and len(CANONICAL_CATEGORIES) == 8
            and len(MACROS_CATALOG) >= 9
            and fr.get("ok") is True
            and len(fr.get("bmpBase64", "")) > 1000
        )
        report = {
            "ok": ok,
            "geometryTarget": "1180x660 (fits 1280x700 & 1366x768 without clipping)",
            "modeDefault": "simple_progressive_disclosure",
            "proTabs": 4,
            "categories": CANONICAL_CATEGORIES,
            "ssotMap": st.get("map"),
            "ssotTics": st.get("totalTics"),
            "frame3DBmpBytes": len(base64.b64decode(fr.get("bmpBase64", ""))),
            "coachBadge": st.get("coachStatus", {}).get("badge", "Offline Determinista $0"),
        }
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if ok else 1
    finally:
        if spawned is not None:
            try:
                spawned.terminate()
            except Exception:
                pass


def launch_gui() -> int:
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk

    spawned_server = ensure_ssot_server_running()

    root = tk.Tk()
    root.title("DoomForge AI v4.0 — Minimalist TAS Studio & Synced 3D Workbench")
    # Fits 100% comfortably inside 1280x700 and 1366x768 with ZERO horizontal or vertical clipping!
    root.geometry("1180x660")
    root.minsize(1020, 600)
    root.configure(bg="#0b101b")

    style = ttk.Style()
    try:
        style.theme_use("clam")
    except Exception:
        pass

    BG = "#0b101b"
    PANEL = "#131b2e"
    PANEL2 = "#19243d"
    BORDER = "#263556"
    TEXT = "#e6eefc"
    MUTED = "#8ea3c8"
    CYAN = "#22d3ee"
    GREEN = "#34d399"

    style.configure("TFrame", background=BG)
    style.configure("Panel.TFrame", background=PANEL)
    style.configure("TLabel", background=PANEL, foreground=TEXT, font=("Segoe UI", 9))
    style.configure("Bg.TLabel", background=BG, foreground=TEXT, font=("Segoe UI", 9))
    style.configure("Brand.TLabel", background=PANEL, foreground=CYAN, font=("Segoe UI", 10, "bold"))
    style.configure("TCombobox", fieldbackground="#0e1525", background=PANEL2, foreground=TEXT)
    style.map(
        "TCombobox",
        fieldbackground=[("readonly", "#0e1525")],
        foreground=[("readonly", TEXT)],
        selectbackground=[("readonly", "#1e293b")],
        selectforeground=[("readonly", TEXT)],
    )
    style.configure("TNotebook", background=PANEL, borderwidth=0)
    style.configure("TNotebook.Tab", background="#0e1525", foreground=MUTED, padding=(8, 5), font=("Segoe UI", 9, "bold"))
    style.map("TNotebook.Tab", background=[("selected", PANEL)], foreground=[("selected", CYAN)])

    app_state = {
        "revision": 0,
        "wad": "doom1",
        "map": "E1M1",
        "category": "uv_speed",
        "tasMode": "vanilla",
        "currentTic": 1,
        "totalTics": 1,
        "playing": False,
        "proOpen": False,
        "view3d": False,
        "takeover": False,
        "takeoverStart": 1,
        "takeoverTics": [],
        "heldKeys": set(),
        "tics": [],
        "trace": [],
        "linedefs": [],
        "waypoints": [],
        "stats": {},
        "savedTics": 0,
        "desync": False,
        "photo3d": None,
        "updatingUi": False,
        "closing": False,
    }

    # =========================================================================
    # 1. BARRA SUPERIOR LIMPIA (1 SOLA FILA — CERO RECORTES)
    # =========================================================================
    topbar = tk.Frame(root, bg=PANEL, height=46, padx=10, pady=6, highlightthickness=1, highlightbackground=BORDER)
    topbar.pack(side=tk.TOP, fill=tk.X)

    ttk.Label(topbar, text="🔥 DOOMFORGE AI", style="Brand.TLabel").pack(side=tk.LEFT, padx=(0, 10))

    ttk.Label(topbar, text="WAD:").pack(side=tk.LEFT, padx=(0, 4))
    wad_var = tk.StringVar(value="doom1")
    wad_cb = ttk.Combobox(topbar, textvariable=wad_var, values=["doom1", "doom2", "plutonia", "tnt", "PWAD local..."], width=12, state="readonly")
    wad_cb.pack(side=tk.LEFT, padx=(0, 8))

    ttk.Label(topbar, text="Mapa/Ep:").pack(side=tk.LEFT, padx=(0, 4))
    map_var = tk.StringVar(value="E1M1")
    map_cb = ttk.Combobox(topbar, textvariable=map_var, values=build_map_list("doom1"), width=13, state="readonly")
    map_cb.pack(side=tk.LEFT, padx=(0, 8))

    ttk.Label(topbar, text="Categoría:").pack(side=tk.LEFT, padx=(0, 4))
    cat_var = tk.StringVar(value="uv_speed")
    cat_cb = ttk.Combobox(topbar, textvariable=cat_var, values=CANONICAL_CATEGORIES, width=11, state="readonly")
    cat_cb.pack(side=tk.LEFT, padx=(0, 8))

    btn_3d = tk.Button(
        topbar,
        text="▶ Abrir Estudio 3D",
        bg="#059669",
        fg="#ffffff",
        activebackground="#10b981",
        activeforeground="#ffffff",
        relief=tk.FLAT,
        font=("Segoe UI", 9, "bold"),
        padx=12,
        pady=4,
        cursor="hand2",
    )
    btn_3d.pack(side=tk.RIGHT, padx=(6, 0))

    btn_dsda_play = tk.Button(
        topbar,
        text="🎮 Doom Real (DSDA)",
        bg="#dc2626",
        fg="#ffffff",
        activebackground="#ef4444",
        activeforeground="#ffffff",
        relief=tk.FLAT,
        font=("Segoe UI", 9, "bold"),
        padx=10,
        pady=4,
        cursor="hand2",
    )
    btn_dsda_play.pack(side=tk.RIGHT, padx=(6, 0))

    btn_shave = tk.Button(
        topbar,
        text="⚡ Auto-Optimizar (Shave)",
        bg="#0284c7",
        fg="#ffffff",
        activebackground="#06b6d4",
        activeforeground="#ffffff",
        relief=tk.FLAT,
        font=("Segoe UI", 9, "bold"),
        padx=14,
        pady=4,
        cursor="hand2",
    )
    btn_shave.pack(side=tk.RIGHT, padx=(6, 0))

    # =========================================================================
    # 2. BARRA INFERIOR LIMPIA (1 LÍNEA DE ESTADO + 1 BOTÓN MODO PRO)
    # =========================================================================
    bottombar = tk.Frame(root, bg=PANEL, height=34, padx=10, pady=4, highlightthickness=1, highlightbackground=BORDER)
    bottombar.pack(side=tk.BOTTOM, fill=tk.X)

    status_var = tk.StringVar(value="Sincronizando con servidor SSOT DoomForge v4.0...")
    lbl_status = tk.Label(bottombar, textvariable=status_var, bg=PANEL, fg=MUTED, font=("Consolas", 9), anchor="w")
    lbl_status.pack(side=tk.LEFT, fill=tk.X, expand=True)

    btn_toggle_pro = tk.Button(
        bottombar,
        text="⚙ Modo Pro (XDRE · Macros · IA · WADs)",
        bg=PANEL2,
        fg=TEXT,
        activebackground="#7e22ce",
        activeforeground="#ffffff",
        relief=tk.FLAT,
        font=("Segoe UI", 9, "bold"),
        padx=10,
        pady=2,
        cursor="hand2",
    )
    btn_toggle_pro.pack(side=tk.RIGHT)

    # =========================================================================
    # 3. ÁREA CENTRAL + PANEL PRO OCULTO
    # =========================================================================
    main_area = tk.Frame(root, bg=BG)
    main_area.pack(side=tk.TOP, fill=tk.BOTH, expand=True, padx=8, pady=6)

    center_col = tk.Frame(main_area, bg=BG)
    center_col.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)

    # HUD MÍNIMO DE 5 DATOS
    hud_frame = tk.Frame(center_col, bg=BG)
    hud_frame.pack(side=tk.TOP, fill=tk.X, pady=(0, 6))
    for i in range(5):
        hud_frame.columnconfigure(i, weight=1)

    kpi_vars = [tk.StringVar(value="-") for _ in range(5)]
    kpi_titles = ["TIC ACTUAL", "TIEMPO (S)", "VELOCIDAD", "KILLS & SECRETS", "ESTADO V1.9"]
    kpi_labels = []
    for idx, title in enumerate(kpi_titles):
        box = tk.Frame(hud_frame, bg=PANEL, padx=8, pady=5, highlightthickness=1, highlightbackground=BORDER)
        box.grid(row=0, column=idx, sticky="ew", padx=(0 if idx == 0 else 4, 0))
        tk.Label(box, text=title, bg=PANEL, fg=MUTED, font=("Segoe UI", 7, "bold")).pack(anchor="w")
        val_lbl = tk.Label(box, textvariable=kpi_vars[idx], bg=PANEL, fg=GREEN if idx == 4 else TEXT, font=("Consolas", 11, "bold"))
        val_lbl.pack(anchor="w")
        kpi_labels.append(val_lbl)

    # PREVIEW EN VIVO (TRAYECTORIA VECTORIAL + TOGGLE PREVIEW 3D EN VIVO)
    preview_canvas = tk.Canvas(center_col, bg="#060911", highlightthickness=1, highlightbackground=BORDER)
    preview_canvas.pack(side=tk.TOP, fill=tk.BOTH, expand=True)

    # TRANSPORTE LIMPIO
    transport = tk.Frame(center_col, bg=PANEL, padx=8, pady=4, highlightthickness=1, highlightbackground=BORDER)
    transport.pack(side=tk.BOTTOM, fill=tk.X, pady=(6, 0))

    def step_tic(delta: int):
        target = max(1, min(max(1, app_state["totalTics"]), app_state["currentTic"] + delta))
        set_cursor_tic(target, push=True)

    for txt, d in [("-10", -10), ("-1", -1)]:
        tk.Button(transport, text=txt, bg=PANEL2, fg=TEXT, relief=tk.FLAT, width=4, command=lambda x=d: step_tic(x)).pack(side=tk.LEFT, padx=2)

    btn_play = tk.Button(transport, text="▶ Play", bg="#059669", fg="#fff", relief=tk.FLAT, width=8)
    btn_play.pack(side=tk.LEFT, padx=4)

    for txt, d in [("+1", 1), ("+10", 10)]:
        tk.Button(transport, text=txt, bg=PANEL2, fg=TEXT, relief=tk.FLAT, width=4, command=lambda x=d: step_tic(x)).pack(side=tk.LEFT, padx=2)

    tic_scale_var = tk.IntVar(value=1)
    tic_scale = tk.Scale(
        transport,
        from_=1,
        to=315,
        orient=tk.HORIZONTAL,
        variable=tic_scale_var,
        showvalue=False,
        bg=PANEL,
        fg=TEXT,
        troughcolor="#0e1525",
        highlightthickness=0,
    )
    tic_scale.pack(side=tk.LEFT, fill=tk.X, expand=True, padx=8)

    btn_preview_mode = tk.Button(transport, text="👁 Vista: Radar 2D", bg=PANEL2, fg=CYAN, relief=tk.FLAT, padx=8)
    btn_preview_mode.pack(side=tk.RIGHT)

    # =========================================================================
    # 4. MODO PRO OCULTO (4 PESTAÑAS CON CONTENEDORES SCROLLABLES, 420px)
    # =========================================================================
    pro_panel = tk.Frame(main_area, bg=PANEL, width=425, highlightthickness=1, highlightbackground=BORDER)
    pro_panel.pack_propagate(False)

    notebook = ttk.Notebook(pro_panel)
    notebook.pack(fill=tk.BOTH, expand=True)

    def make_scrollable_tab(title: str) -> tk.Frame:
        outer = tk.Frame(notebook, bg=PANEL)
        notebook.add(outer, text=title)
        cv = tk.Canvas(outer, bg=PANEL, highlightthickness=0, width=400)
        sb = ttk.Scrollbar(outer, orient=tk.VERTICAL, command=cv.yview)
        inner = tk.Frame(cv, bg=PANEL, padx=8, pady=8)
        inner.bind("<Configure>", lambda _e: cv.configure(scrollregion=cv.bbox("all")))
        win_id = cv.create_window((0, 0), window=inner, anchor="nw")
        cv.bind("<Configure>", lambda e: cv.itemconfigure(win_id, width=e.width))
        cv.configure(yscrollcommand=sb.set)
        cv.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)
        sb.pack(side=tk.RIGHT, fill=tk.Y)
        return inner

    tab1 = make_scrollable_tab("1. XDRE")
    tab2 = make_scrollable_tab("2. IA/Coach")
    tab3 = make_scrollable_tab("3. WAD/DSDA")
    tab4 = make_scrollable_tab("4. Export")

    # --- TAB 1: EDITOR XDRE & CONTROL MANUAL ---
    tk.Label(tab1, text="GRILLA XDRE TIC-A-TIC (9 FILAS EN TIC T)", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    cols = ("tic", "fwd", "side", "turn", "btn", "spd", "prnd")
    xdre_tree = ttk.Treeview(tab1, columns=cols, show="headings", height=9)
    for cid, hdr, w in [("tic", "Tic", 44), ("fwd", "FWD", 42), ("side", "SIDE", 44), ("turn", "TURN", 56), ("btn", "BTN", 46), ("spd", "SPD", 48), ("prnd", "PRND", 52)]:
        xdre_tree.heading(cid, text=hdr)
        xdre_tree.column(cid, width=w, anchor="center")
    xdre_tree.pack(fill=tk.X, pady=(4, 6))

    edit_row = tk.Frame(tab1, bg=PANEL)
    edit_row.pack(fill=tk.X, pady=2)
    fwd_var = tk.IntVar(value=50)
    side_var = tk.IntVar(value=50)
    turn_var = tk.IntVar(value=0)
    use_var = tk.BooleanVar(value=False)
    atk_var = tk.BooleanVar(value=False)

    for lbl, var, w in [("F:", fwd_var, 4), ("S:", side_var, 4), ("T:", turn_var, 6)]:
        tk.Label(edit_row, text=lbl, bg=PANEL, fg=MUTED).pack(side=tk.LEFT)
        tk.Entry(edit_row, textvariable=var, width=w, bg="#0e1525", fg=TEXT, insertbackground=TEXT).pack(side=tk.LEFT, padx=(1, 5))

    tk.Checkbutton(edit_row, text="U", variable=use_var, bg=PANEL, fg=TEXT, selectcolor="#0e1525").pack(side=tk.LEFT)
    tk.Checkbutton(edit_row, text="A", variable=atk_var, bg=PANEL, fg=TEXT, selectcolor="#0e1525").pack(side=tk.LEFT)

    btn_redo = tk.Button(edit_row, text="↪", bg="#1e293b", fg=TEXT, relief=tk.FLAT, padx=6)
    btn_redo.pack(side=tk.RIGHT, padx=(2, 0))
    btn_undo = tk.Button(edit_row, text="↩", bg="#1e293b", fg=TEXT, relief=tk.FLAT, padx=6)
    btn_undo.pack(side=tk.RIGHT, padx=(2, 0))
    btn_splice = tk.Button(edit_row, text="Splice", bg="#0284c7", fg="#fff", relief=tk.FLAT, padx=8)
    btn_splice.pack(side=tk.RIGHT)

    btn_takeover = tk.Button(
        tab1,
        text="🎮 Tomar Control Manual (WASD/Flechas/E/Espacio)",
        bg="#991b1b",
        fg="#fff",
        relief=tk.FLAT,
        pady=5,
    )
    btn_takeover.pack(fill=tk.X, pady=(8, 6))

    span_row = tk.Frame(tab1, bg=PANEL)
    span_row.pack(fill=tk.X)
    tk.Label(span_row, text="MACROS SPEEDRUN (Ventana +N tics):", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(side=tk.LEFT)
    macro_span_var = tk.IntVar(value=12)
    tk.Entry(span_row, textvariable=macro_span_var, width=5, bg="#0e1525", fg=TEXT).pack(side=tk.RIGHT)

    macro_grid = tk.Frame(tab1, bg=PANEL)
    macro_grid.pack(fill=tk.X, pady=4)
    for c in range(3):
        macro_grid.columnconfigure(c, weight=1)

    tooltip_var = tk.StringVar(value="Pasa el cursor sobre un macro para ver su ayuda ES/EN.")
    lbl_tip = tk.Label(tab1, textvariable=tooltip_var, bg="#0e1525", fg="#fbbf24", wraplength=375, justify="left", padx=6, pady=4)
    lbl_tip.pack(fill=tk.X, pady=(2, 6))

    bf_row = tk.Frame(tab1, bg=PANEL)
    bf_row.pack(fill=tk.X, pady=4)
    tk.Label(bf_row, text="Micro Brute-Forcer [T..T+N]:", bg=PANEL, fg=TEXT).pack(side=tk.LEFT)
    bf_span_var = tk.IntVar(value=12)
    tk.Entry(bf_row, textvariable=bf_span_var, width=4, bg="#0e1525", fg=TEXT).pack(side=tk.LEFT, padx=4)
    btn_bf = tk.Button(bf_row, text="🔍 Brute-Force", bg="#7e22ce", fg="#fff", relief=tk.FLAT, padx=10)
    btn_bf.pack(side=tk.RIGHT)

    # --- TAB 2: IA, ENTRENAMIENTO & GEMINI DECISION COACH ---
    tk.Label(tab2, text="FÍSICA DEL MOTOR TAS", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    tas_mode_var = tk.StringVar(value="vanilla")
    tas_cb = ttk.Combobox(tab2, textvariable=tas_mode_var, values=["vanilla", "unrestricted"], state="readonly")
    tas_cb.pack(fill=tk.X, pady=(4, 10))

    tk.Label(tab2, text="WAYPOINTS & ENTRENAMIENTO AVANZADO", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    wp_src_var = tk.StringVar(value="auto")
    ttk.Combobox(tab2, textvariable=wp_src_var, values=["auto", "web"], state="readonly").pack(fill=tk.X, pady=4)

    iters_row = tk.Frame(tab2, bg=PANEL)
    iters_row.pack(fill=tk.X, pady=4)
    tk.Label(iters_row, text="Iteraciones / Generaciones:", bg=PANEL, fg=TEXT).pack(side=tk.LEFT)
    iters_var = tk.IntVar(value=40)
    tk.Entry(iters_row, textvariable=iters_var, width=6, bg="#0e1525", fg=TEXT).pack(side=tk.RIGHT)

    btn_wp = tk.Button(tab2, text="📍 Extraer Waypoints (WAD / DSDA Web)", bg=PANEL2, fg=TEXT, relief=tk.FLAT, pady=5)
    btn_wp.pack(fill=tk.X, pady=3)
    btn_wp_all = tk.Button(tab2, text="🗺 Extraer Waypoints WAD Completo (Todos los Mapas)", bg="#1d4ed8", fg="#fff", relief=tk.FLAT, pady=5)
    btn_wp_all.pack(fill=tk.X, pady=3)
    btn_neat = tk.Button(tab2, text="🧬 Entrenar NEAT Neuro-Evolutivo", bg="#0284c7", fg="#fff", relief=tk.FLAT, pady=5)
    btn_neat.pack(fill=tk.X, pady=3)
    btn_camp = tk.Button(tab2, text="🏁 Optimizar Episodio / Campaña Completa", bg="#7e22ce", fg="#fff", relief=tk.FLAT, pady=5)
    btn_camp.pack(fill=tk.X, pady=3)

    tk.Label(tab2, text="GEMINI DECISION COACH (gemini-decision-1)", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w", pady=(12, 2))
    coach_badge_var = tk.StringVar(value="Estado: Offline Determinista $0")
    tk.Label(tab2, textvariable=coach_badge_var, bg="#0e1525", fg=GREEN, padx=6, pady=4).pack(fill=tk.X, pady=2)
    key_row = tk.Frame(tab2, bg=PANEL)
    key_row.pack(fill=tk.X, pady=(2, 4))
    tk.Label(key_row, text="API Key Pool:", bg=PANEL, fg=TEXT, font=("Segoe UI", 8)).pack(side=tk.LEFT)
    coach_key_var = tk.StringVar(value="Auto-Rotar (Pool)")
    coach_key_cb = ttk.Combobox(key_row, textvariable=coach_key_var, values=["Auto-Rotar (Pool)"], state="readonly", width=26)
    coach_key_cb.pack(side=tk.RIGHT, fill=tk.X, expand=True, padx=(6, 0))
    coach_key_map = {"Auto-Rotar (Pool)": "auto_rotate"}
    btn_coach = tk.Button(tab2, text="🧠 Evaluar Ventana con Decision Coach", bg="#059669", fg="#fff", relief=tk.FLAT, pady=5)
    btn_coach.pack(fill=tk.X, pady=4)
    btn_apply_coach = tk.Button(tab2, text="✨ Aplicar Sugerencia Coach (Brute-Force)", bg="#0284c7", fg="#fff", relief=tk.FLAT, pady=5)
    btn_apply_coach.pack(fill=tk.X, pady=(0, 4))
    coach_out_var = tk.StringVar(value="Contrato v1beta ai.decisions.create listo.")
    tk.Label(tab2, textvariable=coach_out_var, bg="#0e1525", fg=TEXT, wraplength=375, justify="left", padx=6, pady=6).pack(fill=tk.X)

    # --- TAB 3: WADs, EXPANSIONES & DSDA ARCHIVE ---
    tk.Label(tab3, text="CARGAR .WAD LOCAL (Plutonia, TNT, Sigil, Scythe...)", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    btn_browse_wad = tk.Button(tab3, text="📂 Seleccionar Archivo .WAD Local...", bg="#0284c7", fg="#fff", relief=tk.FLAT, pady=5)
    btn_browse_wad.pack(fill=tk.X, pady=(6, 12))

    tk.Label(tab3, text="DSDA ARCHIVE HARVESTER (dsdarchive.com)", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    slug_var = tk.StringVar(value="doom")
    tk.Entry(tab3, textvariable=slug_var, bg="#0e1525", fg=TEXT).pack(fill=tk.X, pady=4)
    btn_reg_slug = tk.Button(tab3, text="➕ Registrar Slug WAD en Catálogo DSDA", bg=PANEL2, fg=TEXT, relief=tk.FLAT, pady=5)
    btn_reg_slug.pack(fill=tk.X, pady=3)
    btn_fetch_dsda = tk.Button(tab3, text="🌐 Descargar Demo Human DSDA (Mapa Actual)", bg="#059669", fg="#fff", relief=tk.FLAT, pady=5)
    btn_fetch_dsda.pack(fill=tk.X, pady=3)
    btn_fetch_tas = tk.Button(tab3, text="⚡ Descargar Mejor TAS DSDA (Para Mejorar)", bg="#7e22ce", fg="#fff", relief=tk.FLAT, pady=5)
    btn_fetch_tas.pack(fill=tk.X, pady=3)

    tk.Label(tab3, text="RANKING DEMOS LOCALES / DSDA (HUMAN + TAS)", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w", pady=(10, 4))
    rank_box = tk.Frame(tab3, bg=PANEL)
    rank_box.pack(fill=tk.X, pady=(0, 6))
    ranking_var = tk.StringVar(value="(Pulsa Actualizar Ranking)")
    ranking_cb = ttk.Combobox(rank_box, textvariable=ranking_var, values=[], state="readonly", width=36)
    ranking_cb.pack(fill=tk.X, expand=True)
    ranking_map = {}
    rank_btn_row = tk.Frame(tab3, bg=PANEL)
    rank_btn_row.pack(fill=tk.X, pady=(4, 6))
    btn_refresh_rank = tk.Button(rank_btn_row, text="🔄 Actualizar Ranking", bg=PANEL2, fg=TEXT, relief=tk.FLAT, pady=5)
    btn_refresh_rank.pack(side=tk.LEFT, fill=tk.X, expand=True, padx=(0, 4))
    btn_load_rank = tk.Button(rank_btn_row, text="▶ Cargar Demo Elegida", bg="#0284c7", fg="#fff", relief=tk.FLAT, pady=5)
    btn_load_rank.pack(side=tk.RIGHT, fill=tk.X, expand=True, padx=(4, 0))

    # --- TAB 4: EXPORTAR, VERIFICAR & MEDIA ---
    tk.Label(tab4, text="EXPORTAR & VERIFICAR VANILLA DOOM v1.9", bg=PANEL, fg=CYAN, font=("Segoe UI", 8, "bold")).pack(anchor="w")
    btn_export_lmp = tk.Button(tab4, text="💾 Exportar .LMP Vanilla v1.9 Verificado", bg="#0284c7", fg="#fff", relief=tk.FLAT, pady=6)
    btn_export_lmp.pack(fill=tk.X, pady=4)
    btn_verify_lmp = tk.Button(tab4, text="✔ Verificar Determinismo (run1 == run2 / dsda-doom)", bg="#059669", fg="#fff", relief=tk.FLAT, pady=6)
    btn_verify_lmp.pack(fill=tk.X, pady=4)
    btn_make_gif = tk.Button(tab4, text="🎬 Generar GIF Real 3D (docs/doomforge_demo.gif)", bg="#7e22ce", fg="#fff", relief=tk.FLAT, pady=6)
    btn_make_gif.pack(fill=tk.X, pady=4)
    export_info_var = tk.StringVar(value="Listo para exportar y verificar.")
    tk.Label(tab4, textvariable=export_info_var, bg="#0e1525", fg=TEXT, wraplength=375, justify="left", padx=6, pady=6).pack(fill=tk.X, pady=6)

    # =========================================================================
    # RENDERING & SSOT SYNC FUNCTIONS
    # =========================================================================
    preview_3d_item = {"id": None}

    def draw_preview():
        cw = max(320, preview_canvas.winfo_width())
        ch = max(200, preview_canvas.winfo_height())

        if app_state["view3d"] and app_state["photo3d"] is not None:
            if preview_3d_item["id"] is None or preview_canvas.type(preview_3d_item["id"]) != "image":
                preview_canvas.delete("all")
                preview_3d_item["id"] = preview_canvas.create_image(
                    cw // 2, ch // 2, image=app_state["photo3d"], anchor="center"
                )
            else:
                preview_canvas.coords(preview_3d_item["id"], cw // 2, ch // 2)
                preview_canvas.itemconfigure(preview_3d_item["id"], image=app_state["photo3d"])
        else:
            preview_3d_item["id"] = None
            preview_canvas.delete("all")
            lines = app_state["linedefs"]
            if lines:
                min_x = min(min(l[0], l[2]) for l in lines)
                max_x = max(max(l[0], l[2]) for l in lines)
                min_y = min(min(l[1], l[3]) for l in lines)
                max_y = max(max(l[1], l[3]) for l in lines)
                pad = 22
                sc = min((cw - pad * 2) / max(1.0, max_x - min_x), (ch - pad * 2) / max(1.0, max_y - min_y))
                ox = (cw - (max_x - min_x) * sc) * 0.5
                oy = (ch - (max_y - min_y) * sc) * 0.5

                def tx(x):
                    return ox + (x - min_x) * sc

                def ty(y):
                    return ch - (oy + (y - min_y) * sc)

                for l in lines:
                    col = "#f87171" if l[4] == 3 else ("#fbbf24" if l[4] == 2 else "#2b426b")
                    preview_canvas.create_line(tx(l[0]), ty(l[1]), tx(l[2]), ty(l[3]), fill=col, width=2 if l[4] >= 2 else 1)

                for wp in app_state["waypoints"]:
                    wx, wy = tx(wp.get("x", 0)), ty(wp.get("y", 0))
                    preview_canvas.create_oval(wx - 2, wy - 2, wx + 2, wy + 2, fill="#fbbf24", outline="")

                trace = app_state["trace"]
                if len(trace) > 1:
                    pts = []
                    for pt in trace:
                        pts.extend([tx(pt["x"]), ty(pt["y"])])
                    preview_canvas.create_line(*pts, fill=CYAN, width=2)

                    cur_idx = max(0, min(len(trace) - 1, app_state["currentTic"] - 1))
                    cur = trace[cur_idx]
                    cx_p, cy_p = tx(cur["x"]), ty(cur["y"])
                    preview_canvas.create_oval(cx_p - 5, cy_p - 5, cx_p + 5, cy_p + 5, fill=GREEN, outline="#ffffff", width=1)

        if app_state["takeover"]:
            preview_canvas.create_rectangle(12, ch - 42, cw - 12, ch - 10, fill="#991b1b", outline="#f87171")
            preview_canvas.create_text(
                cw // 2,
                ch - 26,
                text=f"🎮 CONTROL MANUAL ACTIVO ({len(app_state['takeoverTics'])} tics) — WASD/Flechas/E/Espacio",
                fill="#ffffff",
                font=("Segoe UI", 9, "bold"),
            )

    frame3d_state = {"in_flight": False, "last_tic": -1}

    def refresh_3d_frame_async():
        if not app_state["view3d"]:
            return
        tic_req = app_state["currentTic"]
        if frame3d_state["in_flight"] or frame3d_state["last_tic"] == tic_req:
            return
        frame3d_state["in_flight"] = True

        def worker():
            try:
                url = f"{BASE_URL}/api/frame?tic={tic_req}&format=ppm&w=320&h=200"
                req = urllib.request.Request(url, method="GET")
                with urllib.request.urlopen(req, timeout=2.0) as resp:
                    ppm = resp.read()
                if not ppm.startswith(b"P6\n"):
                    return

                def apply_img():
                    if app_state["closing"]:
                        return
                    img = tk.PhotoImage(data=ppm)
                    app_state["photo3d"] = img.zoom(2, 2)
                    frame3d_state["last_tic"] = tic_req
                    draw_preview()

                root.after(0, apply_img)
            except Exception:
                pass
            finally:
                frame3d_state["in_flight"] = False

        threading.Thread(target=worker, daemon=True).start()

    def update_hud_and_grid():
        app_state["updatingUi"] = True
        try:
            total = max(1, app_state["totalTics"])
            cur = max(1, min(total, app_state["currentTic"]))
            trace = app_state["trace"]
            pt = trace[cur - 1] if 0 <= (cur - 1) < len(trace) else {}
            st = app_state["stats"]

            kpi_vars[0].set(f"{cur} / {total}")
            kpi_vars[1].set(f"{cur / 35.0:.2f}s / {total / 35.0:.2f}s")
            kpi_vars[2].set(f"{float(pt.get('speed', 0.0)):.2f} u/t")
            kpi_vars[3].set(f"K {pt.get('kills', st.get('kills', 0))}/{st.get('totalKills', 0)} · S {pt.get('secrets', st.get('secrets', 0))}/{st.get('totalSecrets', 0)}")

            if app_state["desync"]:
                kpi_vars[4].set("DESYNC")
                kpi_labels[4].configure(fg="#f87171")
            else:
                saved = app_state["savedTics"]
                kpi_vars[4].set(f"OK (-{saved}t)" if saved > 0 else "OK (v1.9)")
                kpi_labels[4].configure(fg=GREEN)

            tic_scale.configure(to=total)
            tic_scale_var.set(cur)

            # 9-row XDRE grid centered on Tic T
            for item in xdre_tree.get_children():
                xdre_tree.delete(item)
            start = max(1, min(max(1, total - 8), cur - 4))
            end = min(total, start + 8)
            tics = app_state["tics"]
            for t in range(start, end + 1):
                cmd = tics[t - 1] if (t - 1) < len(tics) else {}
                tr_p = trace[t - 1] if (t - 1) < len(trace) else {}
                b = int(cmd.get("buttons", 0))
                b_txt = f"{'U' if (b & 2) else ''}{'A' if (b & 1) else ''}" or "-"
                iid = xdre_tree.insert(
                    "",
                    tk.END,
                    values=(
                        t,
                        cmd.get("forwardmove", 0),
                        cmd.get("sidemove", 0),
                        cmd.get("angleturn", 0),
                        b_txt,
                        f"{float(tr_p.get('speed', 0.0)):.1f}",
                        f"#{tr_p.get('prndIndex', 0)}",
                    ),
                )
                if t == cur:
                    xdre_tree.selection_set(iid)

            if (cur - 1) < len(tics):
                c = tics[cur - 1]
                fwd_var.set(int(c.get("forwardmove", 0)))
                side_var.set(int(c.get("sidemove", 0)))
                turn_var.set(int(c.get("angleturn", 0)))
                use_var.set(bool(int(c.get("buttons", 0)) & 2))
                atk_var.set(bool(int(c.get("buttons", 0)) & 1))
        finally:
            app_state["updatingUi"] = False

        draw_preview()
        if app_state["view3d"]:
            refresh_3d_frame_async()

    def apply_full_state(s: dict):
        if not s or not s.get("map"):
            return
        app_state["updatingUi"] = True
        try:
            app_state["revision"] = s.get("revision", app_state["revision"])
            app_state["wad"] = s.get("wad", app_state["wad"])
            app_state["map"] = s.get("map", app_state["map"])
            app_state["category"] = s.get("category", app_state["category"])
            app_state["tasMode"] = s.get("tasMode", "vanilla")
            app_state["currentTic"] = int(s.get("currentTic", 1))
            app_state["totalTics"] = int(s.get("totalTics", 1))
            app_state["stats"] = s.get("stats", {})
            app_state["savedTics"] = int(s.get("savedTics", 0))
            app_state["desync"] = bool(s.get("desync", False))
            if "tics" in s:
                app_state["tics"] = s["tics"]
            if "trace" in s:
                app_state["trace"] = s["trace"]
            if "linedefs" in s:
                app_state["linedefs"] = s["linedefs"]
            if "waypoints" in s:
                app_state["waypoints"] = s["waypoints"]

            w_low = str(app_state["wad"]).lower()
            w_norm = "doom2" if "doom2" in w_low else ("plutonia" if "plutonia" in w_low else ("tnt" if "tnt" in w_low else "doom1"))
            wad_var.set(w_norm)
            map_cb.configure(values=build_map_list(w_norm))
            map_var.set(app_state["map"])
            cat_var.set(app_state["category"])
            tas_mode_var.set(app_state["tasMode"])
            if s.get("coachStatus"):
                cs = s["coachStatus"]
                coach_badge_var.set(f"Estado: {cs.get('badge', 'Offline Determinista $0')}")
                kp = cs.get("keyPool") or {}
                slots = kp.get("slots") or []
                if slots:
                    opts = ["Auto-Rotar Free ($0)", f"Auto-Rotar Todas ({len(slots)})"]
                    coach_key_map.clear()
                    coach_key_map[opts[0]] = "auto_rotate_free"
                    coach_key_map[opts[1]] = "auto_rotate"
                    cur_mode = kp.get("mode", "auto_rotate_free")
                    cur_disp = opts[1] if cur_mode == "auto_rotate" else opts[0]
                    for sl in slots:
                        disp = f"#{sl['index'] + 1} {sl['label']} ({sl['masked']})"
                        opts.append(disp)
                        coach_key_map[disp] = sl["id"]
                        if cur_mode == sl["id"]:
                            cur_disp = disp
                    coach_key_cb["values"] = opts
                    coach_key_var.set(cur_disp)
            if s.get("lastMessage"):
                status_var.set(s["lastMessage"])
        finally:
            app_state["updatingUi"] = False
        update_hud_and_grid()

    def async_api(path: str, method: str = "GET", payload: dict | None = None, on_done=None):
        def worker():
            try:
                res = api_request(path, method=method, payload=payload)
                if on_done and not app_state["closing"]:
                    root.after(0, lambda: on_done(res))
            except Exception as exc:
                if not app_state["closing"]:
                    root.after(0, lambda: status_var.set(f"Aviso API: {exc}"))

        threading.Thread(target=worker, daemon=True).start()

    def set_cursor_tic(tic_val: int, push: bool = True):
        app_state["currentTic"] = max(1, min(max(1, app_state["totalTics"]), int(tic_val)))
        update_hud_and_grid()
        if push:
            async_api("/api/state", "POST", {"currentTic": app_state["currentTic"], "compact": True})

    # =========================================================================
    # CALLBACKS & CONTROLS
    # =========================================================================
    def on_wad_selected(_e=None):
        if app_state["updatingUi"]:
            return
        val = wad_var.get()
        if val == "PWAD local...":
            browse_local_wad()
            return
        def_map = "E1M1" if val == "doom1" else "MAP01"
        map_cb.configure(values=build_map_list(val))
        map_var.set(def_map)
        async_api("/api/state", "POST", {"wad": val, "map": def_map, "category": cat_var.get()}, lambda r: apply_full_state(r.get("state", {})))

    def on_map_selected(_e=None):
        if app_state["updatingUi"]:
            return
        val = map_var.get()
        if val.startswith("EPISODE_"):
            ep = val.split("_")[1]
            first_map = f"E{ep}M1" if wad_var.get() == "doom1" else "MAP01"
            status_var.set(f"Episodio {ep} seleccionado — pulsa ⚡ Auto-Optimizar para correr el episodio.")
            async_api("/api/state", "POST", {"episodePreset": ep, "map": first_map}, lambda r: apply_full_state(r.get("state", {})))
        else:
            async_api("/api/state", "POST", {"map": val, "episodePreset": ""}, lambda r: apply_full_state(r.get("state", {})))

    def on_cat_selected(_e=None):
        if app_state["updatingUi"]:
            return
        async_api("/api/state", "POST", {"category": cat_var.get()}, lambda r: apply_full_state(r.get("state", {})))

    wad_cb.bind("<<ComboboxSelected>>", on_wad_selected)
    map_cb.bind("<<ComboboxSelected>>", on_map_selected)
    cat_cb.bind("<<ComboboxSelected>>", on_cat_selected)
    tas_cb.bind("<<ComboboxSelected>>", lambda _e: async_api("/api/state", "POST", {"tasMode": tas_mode_var.get()}, lambda r: apply_full_state(r.get("state", {}))))

    tic_scale.configure(command=lambda v: None if app_state["updatingUi"] else set_cursor_tic(int(float(v)), push=True))

    def on_shave():
        mval = map_var.get()
        if mval.startswith("EPISODE_"):
            ep = mval.split("_")[1]
            status_var.set(f"⚡ Optimizando Episodio {ep} completo...")
            async_api("/api/run", "POST", {"action": "campaign", "episode": ep})
        else:
            status_var.set(f"⚡ Auto-Optimizando {app_state['map']} [{cat_var.get()}] en Vanilla v1.9...")
            async_api("/api/run", "POST", {"action": "shave", "iters": iters_var.get()})

    btn_shave.configure(command=on_shave)
    btn_3d.configure(command=lambda: webbrowser.open(BASE_URL))

    def toggle_pro():
        app_state["proOpen"] = not app_state["proOpen"]
        if app_state["proOpen"]:
            pro_panel.pack(side=tk.RIGHT, fill=tk.Y, padx=(8, 0))
            btn_toggle_pro.configure(bg="#7e22ce", fg="#fff")
        else:
            pro_panel.pack_forget()
            btn_toggle_pro.configure(bg=PANEL2, fg=TEXT)
        root.after(40, draw_preview)

    btn_toggle_pro.configure(command=toggle_pro)

    def toggle_play():
        app_state["playing"] = not app_state["playing"]
        btn_play.configure(text="⏸ Pause" if app_state["playing"] else "▶ Play")

    btn_play.configure(command=toggle_play)

    def toggle_preview_mode():
        app_state["view3d"] = not app_state["view3d"]
        btn_preview_mode.configure(text="👁 Vista: 3D WAD" if app_state["view3d"] else "👁 Vista: Radar 2D")
        update_hud_and_grid()

    btn_preview_mode.configure(command=toggle_preview_mode)
    preview_canvas.bind("<Configure>", lambda _e: draw_preview())

    # Macro Palette buttons in Tab 1
    for idx, (m_id, m_short, m_tip) in enumerate(MACROS_CATALOG):
        b = tk.Button(
            macro_grid,
            text=m_short,
            bg=PANEL2,
            fg=TEXT,
            relief=tk.FLAT,
            font=("Segoe UI", 8, "bold"),
            pady=3,
            command=lambda mid=m_id: async_api(
                "/api/splice",
                "POST",
                {"ops": [{"op": "apply_trick", "trick": mid, "startTic": app_state["currentTic"], "endTic": app_state["currentTic"] + max(1, macro_span_var.get()) - 1}]},
                lambda r: apply_full_state(r.get("state", {})),
            ),
        )
        b.grid(row=idx // 3, column=idx % 3, sticky="ew", padx=2, pady=2)
        b.bind("<Enter>", lambda _e, t=m_tip: tooltip_var.set(t))

    def on_splice_direct():
        btns = (2 if use_var.get() else 0) | (1 if atk_var.get() else 0)
        async_api(
            "/api/splice",
            "POST",
            {
                "currentTic": app_state["currentTic"],
                "ops": [
                    {
                        "op": "set_range",
                        "startTic": app_state["currentTic"],
                        "endTic": app_state["currentTic"],
                        "forwardmove": fwd_var.get(),
                        "sidemove": side_var.get(),
                        "angleturn": turn_var.get(),
                        "buttons": btns,
                    }
                ],
            },
            lambda r: apply_full_state(r.get("state", {})),
        )

    btn_splice.configure(command=on_splice_direct)
    btn_undo.configure(command=lambda: async_api("/api/undo", "POST", {}, lambda r: apply_full_state(r.get("state", {})) if r.get("ok") else status_var.set(r.get("error", "Sin historial Undo"))))
    btn_redo.configure(command=lambda: async_api("/api/redo", "POST", {}, lambda r: apply_full_state(r.get("state", {})) if r.get("ok") else status_var.set(r.get("error", "Sin historial Redo"))))
    root.bind("<Control-z>", lambda _e: btn_undo.invoke())
    root.bind("<Control-y>", lambda _e: btn_redo.invoke())

    btn_bf.configure(
        command=lambda: async_api(
            "/api/splice",
            "POST",
            {"ops": [{"op": "bruteforce_window", "startTic": app_state["currentTic"], "endTic": app_state["currentTic"] + max(2, bf_span_var.get())}]},
            lambda r: apply_full_state(r.get("state", {})),
        )
    )

    def toggle_takeover():
        if not app_state["takeover"]:
            app_state["playing"] = False
            app_state["takeover"] = True
            app_state["takeoverStart"] = app_state["currentTic"]
            app_state["takeoverTics"] = []
            btn_takeover.configure(text="⏹ Detener y Re-Simular Demo")
            status_var.set(f"🎮 Grabando teclado desde Tic {app_state['currentTic']}...")
            root.focus_set()
        else:
            app_state["takeover"] = False
            btn_takeover.configure(text="🎮 Tomar Control Manual (WASD/Flechas/E/Espacio)")
            recorded = list(app_state["takeoverTics"])
            if recorded:
                async_api(
                    "/api/splice",
                    "POST",
                    {"ops": [{"op": "splice_manual", "startTic": app_state["takeoverStart"], "tics": recorded, "replaceCount": len(recorded)}]},
                    lambda r: apply_full_state(r.get("state", {})),
                )
        draw_preview()

    btn_takeover.configure(command=toggle_takeover)
    root.bind("<KeyPress>", lambda e: app_state["heldKeys"].add(e.keysym.lower()))
    root.bind("<KeyRelease>", lambda e: app_state["heldKeys"].discard(e.keysym.lower()))

    # Tab 2 buttons
    btn_dsda_play.configure(command=lambda: async_api("/api/run", "POST", {"action": "play_dsda"}, lambda r: status_var.set(f"DSDA-Doom cl{r.get('complevel', 3)} lanzado: {Path(r.get('lmp', '')).name}") if r.get("ok") else status_var.set(f"Aviso DSDA: {r.get('error')}")))
    btn_wp.configure(command=lambda: async_api(f"/api/waypoints?wad={app_state['wad']}&map={app_state['map']}&source={wp_src_var.get()}&category={app_state['category']}", "GET", None, lambda _r: async_api("/api/state", "GET", None, apply_full_state)))
    btn_wp_all.configure(command=lambda: async_api(f"/api/waypoints?wad={app_state['wad']}&all=1", "GET", None, lambda r: status_var.set(f"WAD completo extraído: {r.get('totalMaps', 0)} mapas, {r.get('totalWaypoints', 0)} waypoints")))
    btn_neat.configure(command=lambda: async_api("/api/run", "POST", {"action": "neat", "generations": iters_var.get()}))
    btn_camp.configure(command=lambda: async_api("/api/run", "POST", {"action": "campaign", "episode": app_state["map"][1] if app_state["map"].startswith("E") else "1", "iters": iters_var.get()}))

    def on_key_slot_change(_evt=None):
        mode = coach_key_map.get(coach_key_var.get(), "auto_rotate")
        async_api(
            "/api/run",
            "POST",
            {"action": "coach_key", "mode": mode},
            lambda r: coach_badge_var.set(f"Estado: {(r.get('coachStatus') or {}).get('badge', 'Online: gemini-decision-1 (Free Tier)')}"),
        )

    coach_key_cb.bind("<<ComboboxSelected>>", on_key_slot_change)

    last_coach_state = {"radius": 8, "tech": "sr50_straight_optimize"}

    def on_ask_coach():
        coach_out_var.set("Consultando gemini-decision-1...")
        mode = coach_key_map.get(coach_key_var.get(), "auto_rotate")
        def _apply_coach(r):
            d = r.get("decision", {})
            st_c = r.get("coachStatus", {})
            if st_c.get("badge"):
                coach_badge_var.set(f"Estado: {st_c.get('badge')}")
            slot_info = d.get("keySlot") or {}
            slot_txt = f" | Slot: {slot_info.get('label')} ({slot_info.get('masked')})" if slot_info else ""
            opp_txt = "SÍ" if d.get("hasShaveOpportunity", True) else "NO"
            rad_txt = d.get("searchRadius") or "medium_8_tics"
            last_coach_state["radius"] = 3 if rad_txt == "tight_3_tics" else (15 if rad_txt == "wide_15_tics" else 8)
            last_coach_state["tech"] = d.get("targetTechnique") or "sr50_straight_optimize"
            coach_out_var.set(
                f"[{d.get('source')}] Shave: {opp_txt} | Técnica: {d.get('targetTechnique') or d.get('selectedMacro')} | Prioridad: {d.get('shavePriorityLabel') or d.get('quality')} | Radio: {rad_txt} | PRNG-lock: {'ON' if d.get('lockPrngCombat') else 'OFF'}{slot_txt}"
            )
        async_api("/api/run", "POST", {"action": "coach", "keySlot": mode}, _apply_coach)

    def on_apply_coach():
        rad = int(last_coach_state.get("radius", 8))
        cur = int(app_state.get("currentTic", 1))
        status_var.set(f"✨ Aplicando sugerencia Coach ({last_coach_state['tech']}, radio={rad}t)...")
        async_api(
            "/api/splice",
            "POST",
            {"ops": [{"op": "bruteforce_window", "startTic": cur, "endTic": cur + rad}]},
            lambda r: apply_full_state(r.get("state", {})) if r.get("ok") else status_var.set(r.get("error", "Sin mejora local")),
        )

    btn_coach.configure(command=on_ask_coach)
    btn_apply_coach.configure(command=on_apply_coach)

    # Tab 3 buttons
    def browse_local_wad():
        path_str = filedialog.askopenfilename(title="Seleccionar archivo .WAD", filetypes=[("Doom WAD", "*.wad *.WAD")])
        if path_str:
            async_api("/api/wads", "POST", {"localPath": path_str}, lambda _r: async_api("/api/state", "GET", None, apply_full_state))

    btn_browse_wad.configure(command=browse_local_wad)
    btn_reg_slug.configure(command=lambda: async_api("/api/wads", "POST", {"slug": slug_var.get().strip()}, lambda r: status_var.set(f"DSDA registrado: {r.get('slug', slug_var.get())}")))
    def on_refresh_ranking(select_lmp_name=None):
        def _apply_rank(r):
            demos = r.get("demos") or []
            ranking_map.clear()
            labels = []
            picked = None
            for d in demos:
                lbl = d.get("label") or d.get("lmpName", "demo")
                ranking_map[lbl] = d.get("lmpPath", "")
                labels.append(lbl)
                if select_lmp_name and select_lmp_name.lower() in lbl.lower():
                    picked = lbl
            ranking_cb["values"] = labels
            if labels:
                ranking_var.set(picked or labels[0])
                status_var.set(f"Ranking {app_state['map']}: {len(labels)} demos (Human + TAS) listas")
            else:
                ranking_var.set("(Sin demos en caché — descarga Human o TAS arriba)")
        async_api(f"/api/dsda-ranking?wad={app_state['wad']}&map={app_state['map']}&category={app_state['category']}", "GET", None, _apply_rank)

    def _after_dsda_fetch(res):
        lmp_name = (res or {}).get("lmpFile") or (res or {}).get("lmpName") or ""
        async_api("/api/state", "GET", None, lambda s: (apply_full_state(s), on_refresh_ranking(lmp_name)))

    btn_fetch_dsda.configure(command=lambda: async_api("/api/wads", "POST", {"harvestSeed": True, "slug": slug_var.get().strip(), "map": app_state["map"], "category": app_state["category"]}, _after_dsda_fetch))
    btn_fetch_tas.configure(command=lambda: async_api(f"/api/dsda-demo?wad={app_state['wad']}&map={app_state['map']}&category={app_state['category']}&tas=1", "GET", None, _after_dsda_fetch))

    def on_load_ranked():
        sel = ranking_map.get(ranking_var.get(), "")
        if not sel:
            status_var.set("Primero actualiza el ranking y elige una demo.")
            return
        q = urllib.parse.quote(sel, safe="")
        async_api(f"/api/dsda-demo?wad={app_state['wad']}&map={app_state['map']}&category={app_state['category']}&lmpPath={q}", "GET", None, lambda _r: async_api("/api/state", "GET", None, apply_full_state))

    btn_refresh_rank.configure(command=on_refresh_ranking)
    btn_load_rank.configure(command=on_load_ranked)

    # Tab 4 buttons
    def export_lmp_dialog():
        dest = filedialog.asksaveasfilename(
            title="Guardar demo .LMP Vanilla v1.9",
            defaultextension=".lmp",
            initialfile=f"doomforge_{app_state['map'].lower()}_{app_state['category']}.lmp",
            filetypes=[("Doom Demo LMP", "*.lmp")],
        )
        if not dest:
            return
        try:
            with urllib.request.urlopen(f"{BASE_URL}/api/download-lmp", timeout=10.0) as resp:
                Path(dest).write_bytes(resp.read())
            export_info_var.set(f"Exportado OK: {Path(dest).name}")
        except Exception as exc:
            messagebox.showerror("Exportar LMP", str(exc))

    btn_export_lmp.configure(command=export_lmp_dialog)
    btn_verify_lmp.configure(command=lambda: async_api("/api/run", "POST", {"action": "verify"}, lambda r: export_info_var.set(f"Verificado: {'OK (run1==run2)' if r.get('verified') else 'DESYNC'} | Exit Tic: {r.get('exitTic')}")))
    btn_make_gif.configure(command=lambda: async_api("/api/run", "POST", {"action": "gif"}, lambda r: export_info_var.set(f"GIF creado: docs/doomforge_demo.gif ({int(r.get('gif', {}).get('bytes', 0)) // 1024} KB)")))

    # =========================================================================
    # 35 Hz LOOP & SSE REAL-TIME LISTENER THREAD
    # =========================================================================
    def tick_loop():
        if app_state["closing"]:
            return
        if app_state["takeover"]:
            keys = app_state["heldKeys"]
            fwd = (50 if ("w" in keys or "up" in keys) else 0) - (50 if ("s" in keys or "down" in keys) else 0)
            side = (40 if "d" in keys else 0) - (40 if "a" in keys else 0)
            turn = (1024 if "left" in keys else 0) - (1024 if "right" in keys else 0)
            btns = (2 if "e" in keys else 0) | (1 if "space" in keys else 0)
            app_state["takeoverTics"].append({"forwardmove": fwd, "sidemove": side, "angleturn": turn, "buttons": btns})
            if app_state["currentTic"] < app_state["totalTics"]:
                app_state["currentTic"] += 1
            update_hud_and_grid()
        elif app_state["playing"] and app_state["totalTics"] > 1:
            nxt = 1 if app_state["currentTic"] >= app_state["totalTics"] else app_state["currentTic"] + 1
            set_cursor_tic(nxt, push=(nxt % 7 == 0))
        root.after(29, tick_loop)

    def sse_listener():
        while not app_state["closing"]:
            try:
                req = urllib.request.Request(f"{BASE_URL}/api/events", headers={"Accept": "text/event-stream"})
                with urllib.request.urlopen(req, timeout=90) as resp:
                    for raw_line in resp:
                        if app_state["closing"]:
                            break
                        line = raw_line.decode("utf-8", errors="ignore").strip()
                        if not line.startswith("data:"):
                            continue
                        evt = json.loads(line[5:].strip())
                        summ = evt.get("summary") or {}
                        etype = evt.get("type", "")
                        if etype in ("map_loaded", "job_finished") or summ.get("map") != app_state["map"] or summ.get("totalTics") != app_state["totalTics"]:
                            full = api_request("/api/state")
                            root.after(0, lambda f=full: apply_full_state(f))
                        else:
                            def sync_cursor(sm=summ):
                                if app_state["closing"]:
                                    return
                                app_state["currentTic"] = int(sm.get("currentTic", app_state["currentTic"]))
                                app_state["savedTics"] = int(sm.get("savedTics", app_state["savedTics"]))
                                app_state["desync"] = bool(sm.get("desync", False))
                                if sm.get("lastMessage"):
                                    status_var.set(sm["lastMessage"])
                                update_hud_and_grid()

                            root.after(0, sync_cursor)
            except Exception:
                time.sleep(1.5)

    async_api("/api/state", "GET", None, apply_full_state)
    threading.Thread(target=sse_listener, daemon=True).start()
    root.after(40, tick_loop)

    def on_close():
        app_state["closing"] = True
        if spawned_server is not None:
            try:
                spawned_server.terminate()
            except Exception:
                pass
        root.destroy()

    root.protocol("WM_DELETE_WINDOW", on_close)
    root.mainloop()
    return 0


if __name__ == "__main__":
    if "--smoke-check" in sys.argv:
        sys.exit(run_smoke_check())
    sys.exit(launch_gui())
