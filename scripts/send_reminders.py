"""
Rappels Telegram intelligents pour Immersion FR (12:00, 18:30, 23:00 — Maroc).

Fonctionnement :
- Calcule la journée logique (Africa/Casablanca, reset à 03:00 du matin).
- Lit Supabase (service role key) : si l'objectif du jour (30 min, ou 10 min en
  Mode Imtihan / Joker) est déjà atteint -> n'envoie RIEN.
- Vérifie que le créneau du jour n'a pas déjà été envoyé (zéro doublon, même
  avec le décalage Ramadan UTC+0 / UTC+1).
- Choisit un message unique dans app/data/messages.json jamais encore envoyé
  (suivi dans public.sent_notifications) selon le contexte :
  midi / soir / nuit / partial / exam / exam_checkin / tough / comeback.
- Envoie sur Telegram avec un bouton inline "🎬 Bda l-hissa daba".

Usage :
    python scripts/send_reminders.py
    python scripts/send_reminders.py --force-slot soir --dry-run
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
MESSAGES_PATH = ROOT / "app" / "data" / "messages.json"

TZ = ZoneInfo("Africa/Casablanca")
DAY_RESET_HOUR = 3
GOAL_MIN = 30
LIGHT_GOAL_MIN = 10
EXAM_CHECKIN_DAYS = 3

LEVELS = [
    (1, 0), (2, 50), (3, 150), (4, 300), (5, 600), (6, 1000), (7, 1500),
]

MONTHS_FR = [
    "", "janvier", "février", "mars", "avril", "mai", "juin",
    "juillet", "août", "septembre", "octobre", "novembre", "décembre",
]

# Fenêtres locales Maroc continues sans trou (11:50 -> 02:50, en minutes depuis minuit).
# Absorbe tout retard GitHub Actions ; l'unicité (user_id, day, slot) dans sent_notifications
# garantit qu'un seul message est envoyé par créneau et par journée logique.
SLOT_WINDOWS = {
    "midi": (11 * 60 + 50, 18 * 60 + 19),
    "soir": (18 * 60 + 20, 22 * 60 + 49),
    "nuit": (22 * 60 + 50, 26 * 60 + 50),  # 22:50 -> 02:50 (10 min avant reset 03:00)
}


def log(*args):
    print(*args, flush=True)


def now_morocco() -> datetime:
    return datetime.now(TZ)


def logical_day(dt: datetime) -> date:
    return (dt - timedelta(hours=DAY_RESET_HOUR)).date()


def detect_slot(dt: datetime) -> str | None:
    mins = dt.hour * 60 + dt.minute
    # 00:00..02:59 appartient encore à la journée logique en cours (reset à 03:00)
    adj_mins = mins + 24 * 60 if dt.hour < DAY_RESET_HOUR else mins
    for slot, (start, end) in SLOT_WINDOWS.items():
        if start <= adj_mins <= end:
            return slot
    return None


def fmt_day_fr(d_str: str | None) -> str:
    if not d_str:
        return ""
    try:
        d = date.fromisoformat(d_str)
        return f"{d.day} {MONTHS_FR[d.month]}"
    except ValueError:
        return d_str


def level_for_hours(hours: float) -> int:
    lvl = 1
    for n, threshold in LEVELS:
        if hours >= threshold:
            lvl = n
    return lvl


# ------------------------------------------------------------------ HTTP / Supabase
def normalize_supabase_url(url: str) -> str:
    """Normalise SUPABASE_URL vers l'URL racine (retire un éventuel /rest/v1/)."""
    clean = (url or "").strip().rstrip("/")
    if clean.lower().endswith("/rest/v1"):
        clean = clean[:-8].rstrip("/")
    return clean


def is_legacy_jwt_key(key: str) -> bool:
    """Distingue une ancienne clé JWT (eyJ...) d'une nouvelle clé opaque (sb_secret_ / sb_publishable_)."""
    k = (key or "").strip()
    return (not k.startswith("sb_")) and k.count(".") == 2


class SupabaseAdmin:
    def __init__(self, url: str, service_key: str):
        self.base = normalize_supabase_url(url)
        self.key = (service_key or "").strip()

    def _build_headers(self, extra_headers: dict | None = None) -> dict[str, str]:
        headers = {
            "apikey": self.key,
            "Accept": "application/json",
            # User-Agent non-navigateur obligatoire pour les clés sb_secret_...
            "User-Agent": "immersion-fr-reminders/1.0",
        }
        # Les nouvelles clés sb_secret_... ne sont PAS des JWT : PostgREST renvoie 401
        # si elles sont envoyées dans Authorization: Bearer. On ne garde Bearer que pour
        # les anciennes clés JWT service_role (eyJ...).
        if is_legacy_jwt_key(self.key):
            headers["Authorization"] = f"Bearer {self.key}"
        if extra_headers:
            headers.update(extra_headers)
        return headers

    def _req(self, method: str, path: str, body: dict | list | None = None, extra_headers: dict | None = None):
        headers = self._build_headers(extra_headers)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(f"{self.base}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Supabase {method} {path} -> HTTP {e.code}: {detail}") from e

    def select(self, table: str, params: dict[str, str]) -> list[dict]:
        qs = urllib.parse.urlencode(params)
        return self._req("GET", f"/rest/v1/{table}?{qs}") or []

    def select_all(self, table: str, params: dict[str, str], page_size: int = 1000) -> list[dict]:
        rows: list[dict] = []
        offset = 0
        while True:
            page_params = {**params, "limit": str(page_size), "offset": str(offset)}
            batch = self.select(table, page_params)
            rows.extend(batch)
            if len(batch) < page_size:
                break
            offset += page_size
        return rows

    def insert(self, table: str, row: dict):
        return self._req("POST", f"/rest/v1/{table}", body=row, extra_headers={"Prefer": "return=minimal"})

    def resolve_single_user_id(self) -> str:
        # 1. Tente user_settings
        rows = self.select("user_settings", {"select": "user_id", "limit": "2"})
        if len(rows) == 1:
            return rows[0]["user_id"]
        # 2. Repli sur l'API Auth Admin (compte unique de Yasser)
        res = self._req("GET", "/auth/v1/admin/users?page=1&per_page=5") or {}
        users = res.get("users") or []
        if len(users) == 1:
            return users[0]["id"]
        if len(users) > 1:
            raise RuntimeError(
                f"{len(users)} utilisateurs trouvés dans Supabase : définis le secret SUPABASE_USER_ID."
            )
        raise RuntimeError(
            "Aucun utilisateur trouvé dans Supabase. Crée ton compte dans Authentication -> Users (voir SETUP.md)."
        )


# ------------------------------------------------------------------ Règles métier (miroir de coach.js)
def exam_covers(exam: dict, d_str: str) -> bool:
    if not exam or exam.get("status") == "cancelled":
        return False
    end = exam["end_day"]
    ended_on = exam.get("ended_on")
    if ended_on and ended_on < end:
        end = ended_on
    return exam["start_day"] <= d_str <= end


def active_exam(exams: list[dict], today_str: str) -> dict | None:
    for ex in exams:
        if ex.get("status") == "active" and ex["start_day"] <= today_str <= ex["end_day"]:
            return ex
    return None


def goal_min_for(d_str: str, days_map: dict[str, dict], exams: list[dict]) -> int:
    if (days_map.get(d_str) or {}).get("joker"):
        return LIGHT_GOAL_MIN
    if any(exam_covers(e, d_str) for e in exams):
        return LIGHT_GOAL_MIN
    return GOAL_MIN


def compute_streak(totals: dict[str, int], days_map: dict[str, dict], exams: list[dict], today: date) -> tuple[int, bool]:
    def is_ok(d: date) -> bool:
        ds = d.isoformat()
        return totals.get(ds, 0) >= goal_min_for(ds, days_map, exams) * 60

    cur = 1 if is_ok(today) else 0
    cursor = today - timedelta(days=1)
    while is_ok(cursor):
        cur += 1
        cursor -= timedelta(days=1)

    yesterday = today - timedelta(days=1)
    has_past = any(ds < today.isoformat() and sec > 0 for ds, sec in totals.items())
    missed_yesterday = (not is_ok(yesterday)) and has_past
    return cur, missed_yesterday


def is_radar_triggered(days_map: dict[str, dict], exams: list[dict], today: date) -> bool:
    today_str = today.isoformat()
    mk = today_str[:7]
    jokers_7d = sum(
        1 for ds, row in days_map.items()
        if row.get("joker") and 0 <= (today - date.fromisoformat(ds)).days < 7
    )
    refused_month = sum(
        int(row.get("refused_attempts") or 0)
        for ds, row in days_map.items()
        if ds[:7] == mk
    )
    ex = active_exam(exams, today_str)
    recent_exams = sum(
        1 for e in exams if (today - date.fromisoformat(e["start_day"])).days <= 45
    )
    return (
        jokers_7d >= 2
        or refused_month >= 2
        or (ex is not None and int(ex.get("extensions") or 0) >= 1)
        or (ex is not None and int(ex.get("baqi_count") or 0) >= 2)
        or recent_exams >= 3
    )


def choose_category(
    slot: str,
    today_sec: int,
    streak: int,
    missed_yesterday: bool,
    ex: dict | None,
    has_joker_today: bool,
    radar: bool,
    today: date,
) -> str:
    if ex:
        last_ci = date.fromisoformat(ex.get("last_checkin") or ex["start_day"])
        if (today - last_ci).days >= EXAM_CHECKIN_DAYS and slot == "midi":
            return "exam_checkin"
        return "exam"
    if has_joker_today:
        return "exam"
    if radar and (slot == "nuit" or (slot == "soir" and random.random() < 0.45)):
        return "tough"
    if today_sec >= 180 and slot in ("soir", "nuit"):
        if slot == "soir" or random.random() < 0.55:
            return "partial"
    if missed_yesterday and streak == 0 and slot == "midi":
        return "comeback"
    return slot


def pick_unused_message(library: dict, category: str, sent_history: list[dict]) -> dict:
    pool = library.get("telegram", {}).get(category) or []
    if not pool:
        pool = library["telegram"]["soir"]

    # Ordre chronologique inverse dans sent_history (le plus récent en premier)
    sent_ids_ordered = [row["message_id"] for row in sent_history]
    sent_set = set(sent_ids_ordered)

    unseen = [m for m in pool if m["id"] not in sent_set]
    if unseen:
        return random.choice(unseen)

    # Tout le pool a déjà été envoyé au moins une fois -> on évite les plus récents
    last_pos = {}
    for idx, mid in enumerate(sent_ids_ordered):
        if mid not in last_pos:
            last_pos[mid] = idx  # plus idx est grand, plus l'envoi est ancien
    oldest = sorted(pool, key=lambda m: last_pos.get(m["id"], 10**9), reverse=True)
    top_slice = oldest[: max(1, len(oldest) // 3)]
    return random.choice(top_slice)


def render_template(text: str, variables: dict) -> str:
    out = text
    for k, v in variables.items():
        out = out.replace("{" + k + "}", str(v))
    return out


# ------------------------------------------------------------------ Telegram
def send_telegram(token: str, chat_id: str, text: str, app_url: str | None) -> None:
    payload: dict = {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
    }
    if app_url:
        payload["reply_markup"] = {
            "inline_keyboard": [[{"text": "🎬 Bda l-hissa daba", "url": app_url}]]
        }
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            res = json.loads(resp.read().decode("utf-8"))
            if not res.get("ok"):
                raise RuntimeError(f"Telegram API error: {res}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Telegram HTTP {e.code}: {detail}") from e


# ------------------------------------------------------------------ Main
def main() -> int:
    parser = argparse.ArgumentParser(description="Rappels Telegram Immersion FR")
    parser.add_argument("--force-slot", choices=["midi", "soir", "nuit"], help="Forcer un créneau (test manuel)")
    parser.add_argument("--dry-run", action="store_true", help="Simuler sans envoyer ni écrire en base")
    args = parser.parse_args()

    now = now_morocco()
    today = logical_day(now)
    today_str = today.isoformat()
    slot = args.force_slot or detect_slot(now)

    log(
        f"🕒 UTC : {now.astimezone(ZoneInfo('UTC')).strftime('%Y-%m-%d %H:%M')} | "
        f"Maroc : {now.strftime('%Y-%m-%d %H:%M %Z')} | "
        f"Journée logique : {today_str} | Créneau : {slot}"
    )
    if not slot:
        log("⏭️ Hors fenêtre active (02:51–11:49 Maroc) — rien à faire.")
        return 0

    sb_url = os.environ.get("SUPABASE_URL", "").strip()
    sb_key = (
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        or os.environ.get("SUPABASE_SECRET_KEY", "").strip()
    )
    tg_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    tg_chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    app_url = os.environ.get("APP_URL", "").strip() or None

    missing = [k for k, v in (
        ("SUPABASE_URL", sb_url),
        ("SUPABASE_SERVICE_ROLE_KEY", sb_key),
        ("TELEGRAM_BOT_TOKEN", tg_token),
        ("TELEGRAM_CHAT_ID", tg_chat),
    ) if not v]
    if missing:
        log(f"❌ Variables d'environnement manquantes : {', '.join(missing)}")
        return 1

    sb = SupabaseAdmin(sb_url, sb_key)
    user_id = os.environ.get("SUPABASE_USER_ID", "").strip() or sb.resolve_single_user_id()

    # 1. Anti-doublon créneau (sauf force-slot en dry-run)
    existing_slot = sb.select("sent_notifications", {
        "select": "id,message_id,sent_at",
        "user_id": f"eq.{user_id}",
        "day": f"eq.{today_str}",
        "slot": f"eq.{slot}",
        "limit": "1",
    })
    if existing_slot and not args.dry_run:
        log(f"⏭️ Rappel '{slot}' déjà envoyé pour {today_str} ({existing_slot[0]['message_id']}).")
        return 0

    # 2. Chargement des données utilisateur
    settings_rows = sb.select("user_settings", {"select": "*", "user_id": f"eq.{user_id}", "limit": "1"})
    settings = settings_rows[0] if settings_rows else {}
    name = settings.get("name") or "Yasser"
    start_hours = float(settings.get("start_hours") or 0)

    day_total_rows = sb.select_all("day_totals", {"select": "day,seconds", "user_id": f"eq.{user_id}"})
    totals: dict[str, int] = {r["day"]: int(r.get("seconds") or 0) for r in day_total_rows}

    days_rows = sb.select_all("days", {"select": "*", "user_id": f"eq.{user_id}"})
    days_map = {r["day"]: r for r in days_rows}

    exams = sb.select_all("exam_periods", {"select": "*", "user_id": f"eq.{user_id}"})

    # 3. Vérification de validation du jour
    today_sec = totals.get(today_str, 0)
    goal_min = goal_min_for(today_str, days_map, exams)
    today_min = today_sec // 60
    left_min = max(0, math.ceil((goal_min * 60 - today_sec) / 60))

    if today_sec >= goal_min * 60:
        log(f"✅ Journée {today_str} déjà validée ({today_min}/{goal_min} min) — aucun rappel envoyé.")
        return 0

    # 4. Calcul contexte & choix du message unique
    streak, missed_yesterday = compute_streak(totals, days_map, exams, today)
    total_hours = sum(totals.values()) / 3600.0 + start_hours
    level = level_for_hours(total_hours)
    ex = active_exam(exams, today_str)
    has_joker_today = bool((days_map.get(today_str) or {}).get("joker"))
    radar = is_radar_triggered(days_map, exams, today)

    category = choose_category(slot, today_sec, streak, missed_yesterday, ex, has_joker_today, radar, today)

    sent_history = sb.select("sent_notifications", {
        "select": "message_id,sent_at",
        "user_id": f"eq.{user_id}",
        "order": "sent_at.desc",
        "limit": "250",
    })
    library = json.loads(MESSAGES_PATH.read_text(encoding="utf-8"))
    chosen = pick_unused_message(library, category, sent_history)

    variables = {
        "name": name,
        "streak": streak,
        "today_min": today_min,
        "left_min": left_min,
        "goal_min": goal_min,
        "level": level,
        "hours": int(total_hours),
        "exam_end": fmt_day_fr(ex["end_day"]) if ex else "",
    }
    body = render_template(chosen["text"], variables)
    status_line = f"⏱ {today_min}/{goal_min} min · 🔥 {streak} j · Level {level}"
    if ex:
        status_line += f" · 📚 Imtihan → {variables['exam_end']}"
    elif has_joker_today:
        status_line += " · 🛡️ Joker"
    full_text = f"{body}\n\n{status_line}"

    log(f"📨 Catégorie={category} | ID={chosen['id']} | DryRun={args.dry_run}")
    log(f"   Message : {full_text}")

    if args.dry_run:
        return 0

    send_telegram(tg_token, tg_chat, full_text, app_url)

    # Enregistre pour l'anti-répétition et l'anti-doublon
    try:
        sb.insert("sent_notifications", {
            "user_id": user_id,
            "day": today_str,
            "slot": slot,
            "category": category,
            "message_id": chosen["id"],
            "message_text": body,
        })
    except Exception as e:  # noqa: BLE001
        log(f"⚠️ Message envoyé mais log Supabase échoué : {e}")

    log("✅ Rappel Telegram envoyé avec succès.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
