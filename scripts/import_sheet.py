"""
Import de la bibliothèque (Google Sheet "What Are You Listening To? (French)")
-> app/data/catalog.json

- Lit l'onglet "Videos & Podcasts" (export CSV public).
- Range chaque source par niveau (Level 1 -> Level 7).
- Pour les chaînes / playlists YouTube : résout le channel_id puis récupère les
  dernières vidéos via le flux RSS public (aucune clé API nécessaire).
  -> chaque chaîne a donc des Video IDs jouables dans le player de l'app.

Usage :
    python scripts/import_sheet.py            # import complet (réseau requis)
    python scripts/import_sheet.py --no-rss   # seulement la structure du Sheet
"""
from __future__ import annotations

import csv
import io
import json
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "app" / "data"
CATALOG_PATH = DATA_DIR / "catalog.json"
CACHE_PATH = DATA_DIR / "channel_ids.json"

SHEET_BASE = (
    "https://docs.google.com/spreadsheets/d/e/"
    "2PACX-1vS35pIJ5A3g5tBSyOcYY6RXhkfGyHGYUc_iD08MYbRmZta8R4ydXbMyrgOpy9Ignq7iyrqyThusQ8mu/"
)
SHEET_GID = "984361874"  # onglet "Videos & Podcasts"
CSV_URL = f"{SHEET_BASE}pub?gid={SHEET_GID}&single=true&output=csv"
SHEET_URL = f"{SHEET_BASE}pubhtml"

LEVELS = [
    {"level": 1, "min_hours": 0},
    {"level": 2, "min_hours": 50},
    {"level": 3, "min_hours": 150},
    {"level": 4, "min_hours": 300},
    {"level": 5, "min_hours": 600},
    {"level": 6, "min_hours": 1000},
    {"level": 7, "min_hours": 1500},
]
MAX_VIDEOS = 15

# Playlists sélectionnées conservées et enrichies en ordre complet (Épisode 1 -> N)
CURATED_PLAYLISTS = [
    {
        "id": "l1-french-happens-playlist",
        "name": "French Happens — Complete Beginner (Playlist ordonnée)",
        "level": 1,
        "url": "https://www.youtube.com/playlist?list=PL0rJGcNd2ykYtsp0fBjReoPHc0nVA8oW5",
        "location_label": None,
        "platform": "youtube",
        "type": "video",
        "category": "For Learners",
        "region": "France",
        "notes": "Playlist ordonnée Épisode 1 → N (Comprehensible Input débutant complet)",
        "other_links": ["https://www.youtube.com/@FrenchHappens"],
        "other_label": "",
        "ordered": True,
        "yt": {
            "kind": "playlist",
            "playlist_id": "PL0rJGcNd2ykYtsp0fBjReoPHc0nVA8oW5",
            "page": "https://www.youtube.com/@FrenchHappens",
        },
        "videos": [],
    },
]
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
    # Évite la page de consentement cookies de YouTube.
    "Cookie": "CONSENT=YES+cb; SOCS=CAI",
}
UC_RE = re.compile(r"UC[\w-]{22}")
NS = {
    "atom": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
    "media": "http://search.yahoo.com/mrss/",
}


def log(*a):
    print(*a, flush=True)


def http_get(url: str, timeout: int = 25, retries: int = 2) -> str:
    last = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", errors="replace")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise last  # type: ignore[misc]


def slugify(s: str) -> str:
    s = s.lower()
    s = re.sub(r"[àâä]", "a", s)
    s = re.sub(r"[éèêë]", "e", s)
    s = re.sub(r"[îï]", "i", s)
    s = re.sub(r"[ôö]", "o", s)
    s = re.sub(r"[ùûü]", "u", s)
    s = re.sub(r"ç", "c", s)
    return re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:60] or "source"


def normalize_url(raw: str) -> str | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    if raw.startswith("http://") or raw.startswith("https://"):
        return raw
    if re.match(r"^[\w.-]+\.[a-z]{2,}(/.*)?$", raw, re.I):  # ex: immersion.co
        return "https://" + raw
    return None  # ex: "Netflix", "Disney+"


def find_urls(text: str) -> list[str]:
    return re.findall(r"https?://[^\s,\"]+", text or "")


def platform_of(url: str | None) -> str:
    if not url:
        return "streaming"
    host = urllib.parse.urlparse(url).netloc.lower()
    if "youtube.com" in host or "youtu.be" in host:
        return "youtube"
    if "spotify.com" in host:
        return "spotify"
    if "podcasts.apple.com" in host:
        return "apple"
    return "web"


def youtube_ref(url: str) -> dict | None:
    """Analyse un lien YouTube -> {'kind': 'playlist'|'channel'|'video', ...}."""
    p = urllib.parse.urlparse(url)
    if "youtu" not in p.netloc:
        return None
    q = urllib.parse.parse_qs(p.query)
    if "list" in q:
        return {"kind": "playlist", "playlist_id": q["list"][0]}
    if p.path == "/watch" and "v" in q:
        return {"kind": "video", "video_id": q["v"][0]}
    m = re.match(r"^/channel/(UC[\w-]{22})", p.path)
    if m:
        return {"kind": "channel", "channel_id": m.group(1), "page": url}
    # /@handle, /c/Name, /user/Name, /LegacyName -> URL de la page de la chaîne
    parts = [x for x in p.path.split("/") if x]
    if not parts:
        return None
    if parts[0] in ("c", "user") and len(parts) > 1:
        page = f"https://www.youtube.com/{parts[0]}/{parts[1]}"
    else:
        page = f"https://www.youtube.com/{parts[0]}"
    return {"kind": "channel", "channel_id": None, "page": page}


def classify_type(category: str, notes: str, platform: str) -> str:
    blob = f"{category} {notes}".lower()
    if platform in ("spotify", "apple") or "podcast" in category.lower():
        return "podcast"
    if "audiobook" in blob:
        return "podcast"
    if platform == "web" and "podcast" in blob:
        return "podcast"
    return "video"


def parse_sheet(csv_text: str) -> list[dict]:
    rows = list(csv.reader(io.StringIO(csv_text)))
    sources: list[dict] = []
    seen: set[str] = set()
    level = None
    for row in rows:
        row = (row + [""] * 6)[:6]
        name, location, category, region, notes, other = [c.strip() for c in row]
        m = re.match(r"^Level\s*(\d)", name, re.I)
        if m:
            level = int(m.group(1))
            continue
        if level is None or not name or name.lower() in ("content", "space"):
            continue
        url = normalize_url(location)
        platform = platform_of(url)
        other_urls = find_urls(other)
        yt_url = url if platform == "youtube" else next(
            (u for u in other_urls if "youtube.com" in u or "youtu.be" in u), None
        )
        yt = youtube_ref(yt_url) if yt_url else None
        key = (yt or {}).get("page") or (yt or {}).get("playlist_id") or url or name
        key = key.lower().rstrip("/")
        key = re.sub(r"/(videos|featured|playlists)$", "", key)
        if key in seen:
            continue
        seen.add(key)
        sid = f"l{level}-{slugify(name)}"
        sources.append(
            {
                "id": sid,
                "name": name,
                "level": level,
                "url": url,
                "location_label": None if url else location,
                "platform": platform,
                "type": classify_type(category, notes, platform),
                "category": category,
                "region": region,
                "notes": notes,
                "other_links": other_urls,
                "other_label": other if not other_urls else "",
                "yt": yt,
                "videos": [],
            }
        )
    return sources


def resolve_channel_id(page: str, cache: dict) -> str | None:
    if page in cache:
        return cache[page]
    try:
        html = http_get(page)
    except Exception as e:  # noqa: BLE001
        log(f"   ! page inaccessible {page}: {e}")
        return None
    cid = None
    for pat in (
        r'<link rel="canonical" href="https://www\.youtube\.com/channel/(UC[\w-]{22})"',
        r'"externalId":"(UC[\w-]{22})"',
        r'<meta itemprop="identifier" content="(UC[\w-]{22})"',
        r'"browseId":"(UC[\w-]{22})"',
    ):
        m = re.search(pat, html)
        if m:
            cid = m.group(1)
            break
    if cid:
        cache[page] = cid
    return cid


def fetch_feed(param: str) -> list[dict]:
    xml = http_get(f"https://www.youtube.com/feeds/videos.xml?{param}")
    root = ET.fromstring(xml)
    videos = []
    for entry in root.findall("atom:entry", NS):
        vid = entry.findtext("yt:videoId", default="", namespaces=NS)
        title = entry.findtext("atom:title", default="", namespaces=NS)
        published = entry.findtext("atom:published", default="", namespaces=NS)
        link = entry.find("atom:link", NS)
        href = link.get("href", "") if link is not None else ""
        if not vid or "/shorts/" in href:
            continue
        videos.append({"id": vid, "title": title, "published": published[:10]})
    return videos[:MAX_VIDEOS]


def fetch_playlist_ordered(playlist_id: str) -> list[dict]:
    """Récupère TOUS les épisodes d'une playlist YouTube dans l'ordre exact (1 -> N)."""
    try:
        html = http_get(f"https://www.youtube.com/playlist?list={playlist_id}")
        m = re.search(r"var ytInitialData = (\{.*?\});</script>", html, re.S)
        if m:
            data = json.loads(m.group(1))
            videos: list[dict] = []
            seen: set[str] = set()

            def walk(obj):
                if isinstance(obj, dict):
                    if "playlistVideoRenderer" in obj:
                        p = obj["playlistVideoRenderer"]
                        vid = p.get("videoId")
                        if vid and vid not in seen:
                            seen.add(vid)
                            title = "".join(r.get("text", "") for r in (p.get("title", {}).get("runs") or [])) or p.get("title", {}).get("simpleText", "")
                            videos.append({"id": vid, "title": title, "published": "", "ep": len(videos) + 1})
                        return
                    if "lockupViewModel" in obj:
                        lv = obj["lockupViewModel"]
                        vid = lv.get("contentId")
                        title = lv.get("metadata", {}).get("lockupMetadataViewModel", {}).get("title", {}).get("content", "")
                        if vid and len(vid) == 11 and vid not in seen:
                            seen.add(vid)
                            videos.append({"id": vid, "title": title, "published": "", "ep": len(videos) + 1})
                        return
                    for v in obj.values():
                        walk(v)
                elif isinstance(obj, list):
                    for x in obj:
                        walk(x)

            walk(data)
            if videos:
                return videos
    except Exception as e:  # noqa: BLE001
        log(f"   ! playlist HTML fallback RSS ({playlist_id}): {e}")
    vids = fetch_feed(f"playlist_id={playlist_id}")
    for i, v in enumerate(vids, 1):
        v["ep"] = i
    return vids


def enrich_youtube(src: dict, cache: dict) -> None:
    yt = src.get("yt")
    if not yt:
        return
    try:
        if yt["kind"] == "playlist":
            src["videos"] = fetch_playlist_ordered(yt["playlist_id"]) if src.get("ordered") else fetch_feed(f"playlist_id={yt['playlist_id']}")
        elif yt["kind"] == "channel":
            cid = yt.get("channel_id") or resolve_channel_id(yt["page"], cache)
            if not cid:
                log(f"   ! channel_id introuvable : {src['name']}")
                return
            yt["channel_id"] = cid
            # "UULF" = uploads longs uniquement (sans Shorts). Repli sur le flux chaîne.
            try:
                vids = fetch_feed(f"playlist_id=UULF{cid[2:]}")
            except Exception:  # noqa: BLE001
                vids = []
            if not vids:
                vids = fetch_feed(f"channel_id={cid}")
            src["videos"] = vids
    except Exception as e:  # noqa: BLE001
        log(f"   ! RSS échoué pour {src['name']}: {e}")


def main() -> int:
    no_rss = "--no-rss" in sys.argv
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    log("-> Téléchargement du Google Sheet…")
    sources = parse_sheet(http_get(CSV_URL))
    # Ajoute les playlists sélectionnées (en tête de leur niveau) sans toucher au reste
    curated = [json.loads(json.dumps(c)) for c in CURATED_PLAYLISTS]
    sources = curated + sources
    log(f"   {len(sources)} sources trouvées")

    cache = {}
    if CACHE_PATH.exists():
        cache = json.loads(CACHE_PATH.read_text(encoding="utf-8"))

    previous = {}
    if CATALOG_PATH.exists():
        try:
            for s in json.loads(CATALOG_PATH.read_text(encoding="utf-8")).get("sources", []):
                previous[s["id"]] = s.get("videos", [])
        except Exception:  # noqa: BLE001
            pass

    if not no_rss:
        yt_sources = [s for s in sources if s.get("yt")]
        log(f"-> Récupération des vidéos YouTube ({len(yt_sources)} chaînes/playlists)…")
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda s: enrich_youtube(s, cache), yt_sources))
        CACHE_PATH.write_text(json.dumps(cache, indent=1, ensure_ascii=False), encoding="utf-8")

    # Garde les anciennes vidéos si le RSS a échoué cette fois-ci.
    for s in sources:
        if not s["videos"] and previous.get(s["id"]):
            s["videos"] = previous[s["id"]]

    catalog = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sheet_url": SHEET_URL,
        "levels": LEVELS,
        "sources": sources,
    }
    CATALOG_PATH.write_text(json.dumps(catalog, ensure_ascii=False, indent=1), encoding="utf-8")

    by_level = {}
    for s in sources:
        by_level.setdefault(s["level"], [0, 0])
        by_level[s["level"]][0] += 1
        by_level[s["level"]][1] += len(s["videos"])
    log("-> Résumé :")
    for lv in sorted(by_level):
        log(f"   Level {lv}: {by_level[lv][0]} sources, {by_level[lv][1]} vidéos jouables")
    log(f"OK -> {CATALOG_PATH.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
