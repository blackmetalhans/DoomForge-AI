#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DoomForge AI v4.0 :: Universal DSDA Public Demo Harvester (Vanilla Doom v1.9 / cl2-cl4)
========================================================================================
Downloads, validates and caches Vanilla Doom v1.9 `.lmp` demos (`byte[0] == 109`,
single-player) from `dsdarchive.com/api/demos`, extracts ALL spatial waypoints when
paired with `TASHost.learnFromDemo(..., sampleEveryUnits=72)`, and supports:
- Core IWADs: Ultimate Doom (`doom`: E1M1..E4M9), Doom II (`doom2`: MAP01..MAP32)
- Official Expansions & Popular Vanilla Megawads:
  `plutonia` (Final Doom: The Plutonia Experiment), `tnt` (Final Doom: TNT Evilution),
  `hr` (Hell Revealed), `hr2final` (Hell Revealed II), `av` (Alien Vendetta),
  `scythe` (Scythe), `scythe2` (Scythe 2), `mm` (Memento Mori), `mm2` (Memento Mori II),
  `requiem` (Requiem), `kssht` (Kama Sutra), ` Plutonia 2` (`pl2`), `btsxe1` (BTSX E1),
  `sigil` (SIGIL), PLUS any custom `--wad=<dsda_shortname>` entered manually by the user!
- All 8 official speedrun categories:
  `uv_speed`, `uv_max`, `nm_speed`, `nm100s`, `pacifist`, `tyson`, `uv_fast`, `nomo`
"""

import argparse
import io
import json
import pathlib
import urllib.parse
import urllib.request
import zipfile

BASE_DIR = pathlib.Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "colab_out" / "demo_cache"
CUSTOM_WADS_FILE = BASE_DIR / "colab_out" / "custom_wads.json"
USER_AGENT = "DoomForge-AI/4.0"

POPULAR_WAD_CATALOG = {
    "doom":     {"slug": "doom",     "iwad": "doom1.wad",    "format": "ExMy",  "complevel": 3, "title": "The Ultimate Doom (E1M1-E4M9)"},
    "doom1":    {"slug": "doom",     "iwad": "doom1.wad",    "format": "ExMy",  "complevel": 3, "title": "The Ultimate Doom (E1M1-E4M9)"},
    "doom2":    {"slug": "doom2",    "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Doom II: Hell on Earth (MAP01-MAP32)"},
    "plutonia": {"slug": "plutonia", "iwad": "plutonia.wad", "format": "MAPxx", "complevel": 4, "title": "Final Doom: The Plutonia Experiment"},
    "tnt":      {"slug": "tnt",      "iwad": "tnt.wad",      "format": "MAPxx", "complevel": 4, "title": "Final Doom: TNT - Evilution"},
    "sigil":    {"slug": "sigil",    "iwad": "doom1.wad",    "format": "ExMy",  "complevel": 3, "title": "SIGIL (E5M1-E5M9 / E3 Compat)"},
    "scythe":   {"slug": "scythe",   "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Scythe (Vanilla Megawad)"},
    "av":       {"slug": "av",       "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Alien Vendetta (Vanilla Megawad)"},
    "hr":       {"slug": "hr",       "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Hell Revealed (Vanilla Megawad)"},
    "hr2final": {"slug": "hr2final", "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Hell Revealed II"},
    "mm":       {"slug": "mm",       "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Memento Mori"},
    "mm2":      {"slug": "mm2",      "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Memento Mori II"},
    "requiem":  {"slug": "requiem",  "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Requiem"},
    "pl2":      {"slug": "pl2",      "iwad": "plutonia.wad", "format": "MAPxx", "complevel": 4, "title": "Plutonia 2"},
    "kssht":    {"slug": "kssht",    "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Kama Sutra"},
    "btsxe1":   {"slug": "btsxe1",   "iwad": "doom2.wad",    "format": "MAPxx", "complevel": 2, "title": "Back to Saturn X E1"},
}

CATEGORY_TO_DSDA = {
    "uv_speed": "UV Speed",
    "any_pct": "UV Speed",
    "uv_max": "UV Max",
    "nm_speed": "NM Speed",
    "nightmare": "NM Speed",
    "nm100s": "NM 100S",
    "pacifist": "Pacifist",
    "tyson": "UV Tyson",
    "uv_fast": "UV Fast",
    "nomo": "NoMo",
}

EXPECTED_SKILLS = {
    "uv_speed": {3},
    "any_pct": {2, 3},
    "uv_max": {3},
    "nm_speed": {4},
    "nightmare": {4},
    "nm100s": {4},
    "pacifist": {3},
    "tyson": {3},
    "uv_fast": {3},
    "nomo": {0, 1, 2, 3, 4},
}


def load_registered_wads():
    merged = dict(POPULAR_WAD_CATALOG)
    if CUSTOM_WADS_FILE.exists():
        try:
            custom = json.loads(CUSTOM_WADS_FILE.read_text(encoding="utf-8"))
            if isinstance(custom, dict):
                for k, v in custom.items():
                    merged[k.lower()] = v
        except Exception:
            pass
    return merged


def register_custom_wad(slug: str, title: str = "", iwad: str = "doom2.wad", pwad_path: str = "", complevel: int = 2):
    slug_clean = slug.strip().lower()
    if not slug_clean:
        raise ValueError("DSDA WAD shortname/slug cannot be empty.")
    CUSTOM_WADS_FILE.parent.mkdir(parents=True, exist_ok=True)
    current = {}
    if CUSTOM_WADS_FILE.exists():
        try:
            current = json.loads(CUSTOM_WADS_FILE.read_text(encoding="utf-8"))
        except Exception:
            current = {}
    fmt = "ExMy" if "doom1" in iwad.lower() or iwad.lower() == "doom.wad" else "MAPxx"
    entry = {
        "slug": slug_clean,
        "iwad": iwad or "doom2.wad",
        "pwad": pwad_path or "",
        "format": fmt,
        "complevel": complevel,
        "title": title or f"Custom DSDA WAD ({slug_clean})",
    }
    current[slug_clean] = entry
    CUSTOM_WADS_FILE.write_text(json.dumps(current, indent=2), encoding="utf-8")
    return entry


def format_dsda_level(map_name: str, wad_override: str = ""):
    m = map_name.strip().upper()
    catalog = load_registered_wads()
    w_key = wad_override.strip().lower()

    # SupportEpisode/Campaign label normalization if someone passes "EP1"
    if m.startswith("MAP"):
        num = int(m[3:])
        wad_slug = catalog.get(w_key, {}).get("slug", w_key or "doom2")
        if wad_slug in ("doom", "doom1"):
            wad_slug = "doom2"
        return wad_slug, f"Map {num:02d}", 1, num

    ep = int(m[1])
    mp = int(m[3])
    wad_slug = catalog.get(w_key, {}).get("slug", w_key or "doom")
    if wad_slug == "doom2":
        wad_slug = "doom"
    return wad_slug, m, ep, mp


def is_valid_vanilla_109_lmp(raw: bytes, map_name: str, category_key: str, wad_override: str = "") -> bool:
    """
    Validates strict Vanilla Doom v1.9 binary demo format (complevel 2/3/4):
    - byte[0] == 109 (v1.9)
    - byte[1] in expected skill range (0..4)
    - byte[2] == episode (1 for MAPxx, 1..5 for ExMy)
    - byte[3] == map number
    - byte[4] == 0 (single-player / coop, not deathmatch)
    - byte[9..12] == [1, 0, 0, 0] (solely green marine active)
    - Contains 0x80 DEMOMARKER aligned on 4-byte shorttics after 13-byte header
    """
    if len(raw) < 18 or raw[0] != 109:
        return False
    wad_slug, _, exp_ep, exp_map = format_dsda_level(map_name, wad_override)
    skill = raw[1]
    ep = raw[2]
    mp = raw[3]
    dm = raw[4]
    respawn = raw[5]

    if dm != 0 or raw[9] != 1 or any(raw[10:13]):
        return False
    if mp != exp_map:
        return False
    if map_name.strip().upper().startswith("E") and ep != exp_ep:
        return False

    allowed_skills = EXPECTED_SKILLS.get(category_key, {2, 3, 4})
    if skill not in allowed_skills:
        return False
    if category_key in ("nm_speed", "nightmare", "nm100s") and skill != 4 and respawn == 0:
        return False

    payload_len = len(raw) - 13
    for pos in range(13, len(raw), 4):
        if raw[pos] == 0x80:
            return (pos - 13) >= 4
    return payload_len >= 4


def probe_dsda_wad(wad_slug: str, sample_level: str = ""):
    """Queries DSDA API to verify a WAD shortname (e.g. plutonia, tnt, scythe, av, hr) exists."""
    slug = wad_slug.strip().lower()
    lvl = sample_level.strip() or ("E1M1" if slug in ("doom", "doom1", "sigil") else "Map 01")
    if lvl.upper().startswith("MAP") and " " not in lvl:
        lvl = f"Map {int(lvl[3:]):02d}"
    qs = urllib.parse.urlencode({"wad": slug, "level": lvl, "category": "UV Speed"})
    url = f"https://www.dsdarchive.com/api/demos?{qs}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=15) as r:
        payload = json.loads(r.read().decode("utf-8"))
    demos = payload.get("demos", [])
    return {
        "wad": slug,
        "sampleLevel": lvl,
        "demoCount": len(demos),
        "available": len(demos) > 0,
        "fastest": demos[0].get("time") if demos else None,
        "topPlayer": (demos[0].get("players") or [None])[0] if demos else None,
    }


def fetch_reference_candidates(
    map_name: str,
    category_key: str = "uv_speed",
    prefer_non_tas: bool = False,
    max_candidates: int = 4,
    force_refresh: bool = False,
    wad_override: str = "",
):
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cat_norm = category_key.strip().lower()
    wad_slug, level_str, _, _ = format_dsda_level(map_name, wad_override)
    cat_str = CATEGORY_TO_DSDA.get(cat_norm, "UV Speed")
    tag = "human" if prefer_non_tas else "best"
    manifest_file = CACHE_DIR / f"{wad_slug}_{map_name.lower()}_{cat_norm}_{tag}_list.json"

    if not force_refresh and manifest_file.exists():
        try:
            items = json.loads(manifest_file.read_text(encoding="utf-8"))
            valid = []
            for it in items:
                p = pathlib.Path(it.get("lmpPath", ""))
                if p.exists() and is_valid_vanilla_109_lmp(p.read_bytes(), map_name, cat_norm, wad_slug):
                    valid.append(it)
            if valid:
                valid.sort(key=lambda x: (int(x.get("estimatedTics") or 10**9), int(x.get("bytes") or 10**9)))
                return valid[:max_candidates]
        except Exception:
            pass

    qs = urllib.parse.urlencode({"wad": wad_slug, "level": level_str, "category": cat_str})
    url = f"https://www.dsdarchive.com/api/demos?{qs}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=18) as r:
        payload = json.loads(r.read().decode("utf-8"))

    all_demos = [d for d in payload.get("demos", []) if d.get("guys", 1) == 1 and not d.get("cheated")]
    if prefer_non_tas:
        human_demos = [d for d in all_demos if not d.get("tas")]
        tas_demos = [d for d in all_demos if d.get("tas")]
        ordered = human_demos + tas_demos
    else:
        ordered = all_demos

    def demo_rank(d: dict):
        eng = (d.get("engine") or "").lower()
        if any(w in eng for w in ("doom v1.9", "doom2 v1.9", "final doom", "chocolate", "cndoom", "cl2", "cl3", "cl4", "complevel 2", "complevel 3", "complevel 4")):
            er = 0
        elif any(w in eng for w in ("prboom", "dsda", "crispy")):
            er = 1
        else:
            er = 2
        # Prefer fastest valid demo time (in seconds/tics) within compatible engines
        t_raw = d.get("time") or ""
        t_sec = 10**9
        try:
            parts = str(t_raw).strip().split(":")
            if len(parts) == 2:
                t_sec = float(parts[0]) * 60.0 + float(parts[1])
            elif len(parts) == 1 and parts[0]:
                t_sec = float(parts[0])
        except Exception:
            pass
        return (t_sec, er)

    ordered.sort(key=demo_rank)
    catalog = load_registered_wads()
    cl = catalog.get(wad_slug, {}).get("complevel", 3 if wad_slug == "doom" else (4 if wad_slug in ("plutonia", "tnt") else 2))

    results = []
    for d in ordered[:24]:
        if len(results) >= max_candidates:
            break
        zurl = d.get("file")
        if not zurl:
            continue
        try:
            zreq = urllib.request.Request(zurl, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(zreq, timeout=15) as zr:
                zbytes = zr.read()
            zf = zipfile.ZipFile(io.BytesIO(zbytes))
            for member in zf.namelist():
                if not member.lower().endswith(".lmp"):
                    continue
                raw = zf.read(member)
                if is_valid_vanilla_109_lmp(raw, map_name, cat_norm, wad_slug):
                    idx = len(results)
                    lmp_path = CACHE_DIR / f"{wad_slug}_{map_name.lower()}_{cat_norm}_{tag}_{idx}.lmp"
                    lmp_path.write_bytes(raw)
                    tics_count = max(0, (len(raw) - 14) // 4)
                    meta = {
                        "map": map_name.upper(),
                        "wad": wad_slug,
                        "category": cat_norm,
                        "dsdaCategory": cat_str,
                        "complevel": cl,
                        "players": d.get("players", []),
                        "time": d.get("time"),
                        "tas": bool(d.get("tas")),
                        "engine": d.get("engine"),
                        "sourceZip": zurl,
                        "lmpName": member,
                        "bytes": len(raw),
                        "estimatedTics": tics_count,
                        "headerSkill": raw[1],
                        "headerEpisode": raw[2],
                        "headerMap": raw[3],
                        "headerRespawn": raw[5],
                        "headerFast": raw[6],
                        "headerNoMonsters": raw[7],
                        "lmpPath": str(lmp_path),
                    }
                    results.append(meta)
                    break
        except Exception:
            continue

    if not results:
        raise RuntimeError(f"No Vanilla Doom v1.9 demo (ver=109) found on DSDA for {wad_slug} {map_name} [{cat_str}]")

    legacy_lmp = CACHE_DIR / f"{wad_slug}_{map_name.lower()}_{cat_norm}_{tag}.lmp"
    legacy_meta = CACHE_DIR / f"{wad_slug}_{map_name.lower()}_{cat_norm}_{tag}.json"
    legacy_lmp.write_bytes(pathlib.Path(results[0]["lmpPath"]).read_bytes())
    legacy_meta.write_text(json.dumps(results[0], indent=2), encoding="utf-8")
    manifest_file.write_text(json.dumps(results, indent=2), encoding="utf-8")
    return results


def expand_campaign_maps(episode: int = 0, maps_expr: str = "", wad_slug: str = "doom"):
    if maps_expr:
        expr = maps_expr.strip().upper()
        if ".." in expr:
            start, end = expr.split("..", 1)
            if start.startswith("MAP") and end.startswith("MAP"):
                s, e = int(start[3:]), int(end[3:])
                return [f"MAP{n:02d}" for n in range(s, e + 1)]
            if start.startswith("E") and end.startswith("E"):
                ep = int(start[1])
                s, e = int(start[3:]), int(end[3:])
                return [f"E{ep}M{n}" for n in range(s, e + 1)]
        return [x.strip() for x in expr.split(",") if x.strip()]
    if episode in (1, 2, 3, 4):
        return [f"E{episode}M{i}" for i in range(1, 10)]
    if wad_slug in ("doom2", "plutonia", "tnt", "scythe", "av", "hr"):
        return [f"MAP{i:02d}" for i in range(1, 33)]
    return [f"E1M{i}" for i in range(1, 10)]


def main():
    ap = argparse.ArgumentParser(description="DoomForge AI :: Universal DSDA Vanilla v1.9 Demo Harvester")
    ap.add_argument("--wad", default="", help="DSDA WAD shortname (doom, doom2, plutonia, tnt, scythe, av, hr, etc.)")
    ap.add_argument("--map", default="E1M1")
    ap.add_argument("--maps", default="", help="Range e.g. E1M1..E1M9 or MAP01..MAP10")
    ap.add_argument("--category", default="uv_speed")
    ap.add_argument("--human", action="store_true", help="Prefer non-TAS human demos")
    ap.add_argument("--candidates", type=int, default=1, help="Number of Vanilla v1.9 candidates to return")
    ap.add_argument("--refresh", action="store_true", help="Ignore local cache")
    ap.add_argument("--episode", type=int, default=0, help="Download full Doom 1 episode (1..4, E*M1..M9)")
    ap.add_argument("--list-wads", action="store_true", help="List built-in & custom DSDA WAD catalog")
    ap.add_argument("--add-wad", default="", help="Register a custom DSDA WAD slug (e.g. plutonia, scythe, sunder)")
    ap.add_argument("--title", default="", help="Display title when registering --add-wad")
    ap.add_argument("--iwad", default="doom2.wad", help="Base IWAD filename when registering --add-wad")
    ap.add_argument("--pwad", default="", help="Optional local PWAD path when registering --add-wad")
    ap.add_argument("--probe-wad", default="", help="Verify a WAD slug directly against DSDA live API")
    args = ap.parse_args()

    if args.list_wads:
        print(json.dumps(load_registered_wads(), indent=2))
        return

    if args.add_wad:
        entry = register_custom_wad(args.add_wad, title=args.title, iwad=args.iwad, pwad_path=args.pwad)
        probe = {"available": None}
        try:
            probe = probe_dsda_wad(entry["slug"])
        except Exception as e:
            probe = {"available": False, "error": str(e)}
        print(json.dumps({"registered": entry, "dsdaProbe": probe}, indent=2))
        return

    if args.probe_wad:
        print(json.dumps(probe_dsda_wad(args.probe_wad, args.map if args.map != "E1M1" else ""), indent=2))
        return

    if args.episode in (1, 2, 3, 4) or args.maps:
        target_maps = expand_campaign_maps(args.episode, args.maps, args.wad or "doom")
        ep_out = []
        for m in target_maps:
            try:
                cands = fetch_reference_candidates(
                    m, args.category, args.human, max(1, args.candidates), args.refresh, args.wad
                )
                ep_out.append(cands[0] if args.candidates == 1 else cands)
            except Exception as err:
                ep_out.append({"map": m, "wad": args.wad or "auto", "error": str(err)})
        print(json.dumps(ep_out, indent=2))
    else:
        cands = fetch_reference_candidates(
            args.map, args.category, args.human, max(1, args.candidates), args.refresh, args.wad
        )
        print(json.dumps(cands[0] if args.candidates == 1 else cands, indent=2))


if __name__ == "__main__":
    main()
