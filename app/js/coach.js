// Coach : messages variés (jamais deux fois de suite les mêmes) + règles joker / imtihan / streak.
import { CONFIG } from "./config.js";
import { addDays, diffDays, monthKey } from "./time.js";

const LS_RECENT = "fi.recentMsgs.v1";
let library = { app: {}, telegram: {} };

export async function loadMessages() {
  const res = await fetch("data/messages.json", { cache: "no-cache" });
  library = await res.json();
}

export function fill(text, vars = {}) {
  return text.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`));
}

/** Choisit un message de la catégorie en évitant les plus récents. */
export function pick(category, vars = {}) {
  const list = library.app?.[category] || [];
  if (!list.length) return "";
  let recent = {};
  try { recent = JSON.parse(localStorage.getItem(LS_RECENT) || "{}"); } catch { /* */ }
  const seen = recent[category] || [];
  let pool = list.filter((m) => !seen.includes(m.id));
  if (!pool.length) pool = list.filter((m) => m.id !== seen[seen.length - 1]);
  const msg = pool[Math.floor(Math.random() * pool.length)];
  recent[category] = [...seen, msg.id].slice(-Math.max(1, list.length - 1));
  localStorage.setItem(LS_RECENT, JSON.stringify(recent));
  return fill(msg.text, vars);
}

/* ------------------------------------------------------------ règles */

/** Le mode imtihan couvre-t-il ce jour ? (fin auto = lendemain de la date de fin) */
export function examCovers(exam, day) {
  if (!exam || exam.status === "cancelled") return false;
  const end = exam.ended_on && exam.ended_on < exam.end_day ? exam.ended_on : exam.end_day;
  return day >= exam.start_day && day <= end;
}

export function activeExam(exams, today) {
  return exams.find((e) => e.status === "active" && today >= e.start_day && today <= e.end_day) || null;
}

export function goalMinFor(day, daysMap, exams) {
  if (daysMap[day]?.joker) return CONFIG.LIGHT_GOAL_MIN;
  if (exams.some((e) => examCovers(e, day))) return CONFIG.LIGHT_GOAL_MIN;
  return CONFIG.GOAL_MIN;
}

/** Streak actuelle + record. Le jour en cours ne casse pas la streak tant qu'il n'est pas fini. */
export function computeStreak(totals, goalFor, today) {
  const ok = (d) => (totals[d] || 0) >= goalFor(d) * 60;
  const todayOk = ok(today);
  let current = todayOk ? 1 : 0;
  let d = addDays(today, -1);
  while (ok(d)) { current++; d = addDays(d, -1); }

  const days = Object.keys(totals).filter((x) => totals[x] > 0).sort();
  let best = current;
  let run = 0;
  let prev = null;
  for (const day of days) {
    if (ok(day)) {
      run = prev && diffDays(day, prev) === 1 ? run + 1 : 1;
      prev = day;
      best = Math.max(best, run);
    } else {
      run = 0;
      prev = null;
    }
  }
  const missedYesterday = !ok(addDays(today, -1)) && days.some((x) => x < today);
  return { current, best, todayOk, missedYesterday };
}

export function jokersInMonth(daysMap, day) {
  const mk = monthKey(day);
  return Object.values(daysMap).filter((r) => r.joker && monthKey(r.day) === mk).length;
}

export function jokersInLastDays(daysMap, today, n) {
  return Object.values(daysMap).filter((r) => r.joker && diffDays(today, r.day) < n && diffDays(today, r.day) >= 0).length;
}

export function refusedInMonth(daysMap, day) {
  const mk = monthKey(day);
  return Object.values(daysMap)
    .filter((r) => monthKey(r.day) === mk)
    .reduce((acc, r) => acc + (r.refused_attempts || 0), 0);
}

/** Radar Anti-Kdoub : détecte les abus (jokers en série, extensions, "baqi" répétés). */
export function radarLevel({ daysMap, exams, today }) {
  const reasons = [];
  if (jokersInLastDays(daysMap, today, 7) >= 2) reasons.push("2 jokers f had s-simana");
  if (refusedInMonth(daysMap, today) >= 2) reasons.push("joker refusé déjà 2 fois had ch-har");
  const ex = activeExam(exams, today);
  if (ex && (ex.extensions || 0) >= 1) reasons.push(`l-imtihan t-madded ${ex.extensions} marra`);
  if (ex && (ex.baqi_count || 0) >= 2) reasons.push(`goulti "baqi" ${ex.baqi_count} marrat`);
  const recentExams = exams.filter((e) => diffDays(today, e.start_day) <= 45).length;
  if (recentExams >= 3) reasons.push(`${recentExams} modes imtihan f 45 nhar`);
  return reasons;
}

export const MIRROR_QUESTIONS = [
  {
    q: "Ila 3titek daba 30 min fabor, chno ghadi t-dir bihom b sraha ?",
    options: [
      ["N-n3es / n-rtah, jismi m-hlek b sah", false],
      ["N-rja3 l-révision / l-khedma li 3liya", false],
      ["N-scrolli chwiya f téléphone", true],
      ["N-t-farraj f chi série / match", true],
    ],
  },
  {
    q: "Chhal mn waqt dyal écran (TikTok / Insta / YouTube machi b l-Français) derti l-youm ?",
    options: [["Qal mn 30 min", false], ["Bin 30 min w 1h", false], ["Ktar mn 1h", true]],
  },
  {
    q: "Ila sahbek goul lik nafs had l-excuse, chno ghadi t-goul lih ?",
    options: [["Mfhoum, sir t-rtah, 3ndek l-haqq", false], ["Hadchi 3gaz asahbi, dir 30 min", true]],
  },
  {
    q: "Chno derti f akhir sa3a ?",
    options: [
      ["Kont kan-qra / n-khdem / m3a l-3a2ila", false],
      ["Kont mrid / n3ast / kan-rtah", false],
      ["Scrolling / Netflix / gaming", true],
    ],
  },
  {
    q: "Had l-3aya / imprévu, wach kayn b sah hta lo ma kanch l-Français ?",
    options: [["Ah, l-mouchkil haqiqi w mostaqil", false], ["Sraha... ghir ma 3ndich l-khater", true]],
  },
];

export const ENGAGEMENT_PHRASE = "Kan-t3ahhad m3a rassi bli hada machi 3gaz";
