import { CONFIG } from "./config.js";

const TZ = CONFIG.TIMEZONE;
const dateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
});
const partsFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: TZ, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** Date calendaire (YYYY-MM-DD) dans le fuseau du Maroc. */
export function tzDate(date = new Date()) {
  return dateFmt.format(date);
}

/** Heure locale Maroc {h, m, s}. */
export function tzTime(date = new Date()) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { h: Number(p.hour) % 24, m: Number(p.minute), s: Number(p.second) };
}

/** "Journée logique" : se termine à 03:00 (00:30 compte pour la veille). */
export function logicalDay(date = new Date()) {
  return tzDate(new Date(date.getTime() - CONFIG.DAY_RESET_HOUR * 3600_000));
}

/** Millisecondes avant le prochain reset (03:00 heure du Maroc). */
export function msUntilReset(date = new Date()) {
  const { h, m, s } = tzTime(date);
  const since = (((h - CONFIG.DAY_RESET_HOUR) + 24) % 24) * 3600 + m * 60 + s;
  return (86400 - since) * 1000;
}

export function addDays(day, n) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function diffDays(a, b) {
  return Math.round((new Date(a + "T12:00:00Z") - new Date(b + "T12:00:00Z")) / 86400_000);
}

export const monthKey = (day) => day.slice(0, 7);

export function fmtDayFr(day, opts = { weekday: "short", day: "numeric", month: "short" }) {
  return new Date(day + "T12:00:00Z").toLocaleDateString("fr-FR", { ...opts, timeZone: "UTC" });
}

export function fmtClock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function fmtHours(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}` : `${m} min`;
}

export function fmtDuration(ms) {
  const t = Math.max(0, Math.round(ms / 60000));
  const h = Math.floor(t / 60);
  const m = t % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, "0")}` : `${m} min`;
}

/** PRNG déterministe (suggestion du jour stable sur PC et téléphone). */
export function seededRandom(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) {
    h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return function () {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
