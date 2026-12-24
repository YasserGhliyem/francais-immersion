import { CONFIG } from "./config.js";
import { createStore, isCloudConfigured } from "./store.js";
import { ImmersionTimer } from "./timer.js";
import { YouTubePlayer, parseYouTubeUrl } from "./player.js";
import { LocalAudioPlayer, listAudios, addAudioFiles, deleteAudio, fmtSize } from "./audios.js";
import { Catalog, levelInfo, thumb, ytWatchUrl } from "./catalog.js";
import {
  loadMessages, pick, goalMinFor, computeStreak, activeExam, examCovers, jokersInMonth, radarLevel,
  MIRROR_QUESTIONS, ENGAGEMENT_PHRASE,
} from "./coach.js";
import {
  addDays, diffDays, fmtClock, fmtDayFr, fmtDuration, fmtHours, monthKey, msUntilReset, shuffle, uuid,
} from "./time.js";

/* ================================================================ helpers */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return "lien"; } };

const LS_MANUAL_SEEN = "fi.seenManual.v1";
function readManualSeen() {
  try { return JSON.parse(localStorage.getItem(LS_MANUAL_SEEN) || "{}"); } catch { return {}; }
}
function writeManualSeen(map) {
  try { localStorage.setItem(LS_MANUAL_SEEN, JSON.stringify(map)); } catch { /* quota */ }
}

function toast(text, ms = 3500) {
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = text;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}

let modalQueue = Promise.resolve();
/** Modal générique mis en file (jamais deux modals superposés). */
function modal(opts) {
  const p = modalQueue.then(() => openModal(opts));
  modalQueue = p.catch(() => {});
  return p;
}
function openModal({ emoji, title, text, html = "", tone = "", actions, onMount, dismissible = true }) {
  actions = actions || [{ label: "OK", value: true, cls: "primary" }];
  return new Promise((resolve) => {
    const m = $("#modal");
    $(".modal-card", m).className = "modal-card " + tone;
    $("#modal-body").innerHTML =
      (emoji ? `<div class="modal-emoji">${emoji}</div>` : "") +
      (title ? `<div class="modal-title">${esc(title)}</div>` : "") +
      (text ? `<p class="modal-text">${esc(text)}</p>` : "") +
      html + `<p class="error" id="modal-error"></p>`;
    const wrap = $("#modal-actions");
    wrap.innerHTML = "";
    const close = (v) => { m.classList.add("hidden"); m.onclick = null; resolve(v); };
    for (const a of actions) {
      const b = document.createElement("button");
      b.className = "btn " + (a.cls || "");
      b.textContent = a.label;
      if (a.id) b.id = a.id;
      b.disabled = !!a.disabled;
      b.onclick = async () => {
        if (a.validate) {
          const err = await a.validate($("#modal-body"));
          if (err) { $("#modal-error").textContent = err; return; }
        }
        close(a.value);
      };
      wrap.appendChild(b);
    }
    m.classList.remove("hidden");
    m.onclick = (e) => { if (dismissible && e.target === m) close(null); };
    onMount?.($("#modal-body"), wrap);
  });
}

/* ================================================================ état */
const store = createStore();
const catalog = new Catalog();
let timer;
let player;
let audioPlayer;
let heroAutoTimer = null;

const S = {
  settings: { name: CONFIG.USER_NAME, start_hours: 0 },
  totals: {},
  daysMap: {},
  exams: [],
  watched: new Set(),
  manualSeen: readManualSeen(), // { [videoId]: true | false }
  audios: [],                   // métadonnées IndexedDB
  level: 1,
  suggSalt: 0,
  mode: "youtube",              // "youtube" | "audios" | "spotify"
  yt: null,                     // { type: "video"|"playlist", id, title, sourceId, videoId? }
  upNextExpanded: false,
  ext: null,                    // { id, title, url }
  lib: { level: "auto", type: "all", q: "", open: new Set() },
  route: "today",               // "today" | "library"
  gearOpen: false,
  gearTab: "stats",
};

function isWatched(id) {
  if (id in S.manualSeen) return !!S.manualSeen[id];
  return S.watched.has(id);
}

function toggleManualSeen(id) {
  const next = !isWatched(id);
  S.manualSeen[id] = next;
  writeManualSeen(S.manualSeen);
  renderUpNext();
  if (S.route === "library") renderLibrary();
  toast(next ? "✓ Marqué comme vu" : "Marqué comme non vu", 1800);
}

function effectiveWatchedSet() {
  const set = new Set(S.watched);
  for (const [id, val] of Object.entries(S.manualSeen)) {
    if (val) set.add(id);
    else set.delete(id);
  }
  return set;
}

const vars = (extra = {}) => {
  const d = derived();
  const goal = rules().goalMin;
  return {
    name: S.settings.name || CONFIG.USER_NAME,
    streak: d.streak.current,
    today_min: Math.floor(timer.totalSec() / 60),
    left_min: Math.max(0, Math.ceil((goal * 60 - timer.totalSec()) / 60)),
    goal_min: goal,
    level: d.lvl.level,
    hours: Math.floor(d.hours),
    ...extra,
  };
};

function rules() {
  const day = timer?.day;
  return {
    goalMin: goalMinFor(day, S.daysMap, S.exams),
    graceUsed: !!S.daysMap[day]?.grace_used,
  };
}

function liveTotals() {
  const t = { ...S.totals };
  if (timer) t[timer.day] = timer.totalSec();
  return t;
}

function derived() {
  const today = timer.day;
  const totals = liveTotals();
  const streak = computeStreak(totals, (d) => goalMinFor(d, S.daysMap, S.exams), today);
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  const allSec = sum + (Number(S.settings.start_hours) || 0) * 3600;
  const hours = allSec / 3600;
  const mk = monthKey(today);
  const monthSec = Object.entries(totals).filter(([d]) => monthKey(d) === mk).reduce((a, [, s]) => a + s, 0);
  return { today, totals, streak, allSec, hours, lvl: levelInfo(hours), monthSec };
}

async function refreshState() {
  const [settings, totals, days, exams, custom, watched] = await Promise.all([
    store.getSettings(), store.listDayTotals(), store.listDays(), store.listExams(), store.listCustom(), store.listWatchedIds(),
  ]);
  S.settings = settings;
  S.totals = totals;
  S.daysMap = Object.fromEntries(days.map((d) => [d.day, d]));
  S.exams = exams;
  S.watched = watched;
  catalog.setCustom(custom);
}

async function refreshAudios() {
  try {
    S.audios = await listAudios();
  } catch (e) {
    console.warn("IndexedDB indisponible:", e);
    S.audios = [];
  }
  renderAudios();
}

async function saveDay(patch) {
  const day = patch.day || timer.day;
  const row = { ...(S.daysMap[day] || { day }), ...patch, day };
  S.daysMap[day] = row;
  await store.upsertDay(row);
  timer.recheck();
}

/* ================================================================ intro hero */
function dismissIntroHero() {
  if (heroAutoTimer) { clearTimeout(heroAutoTimer); heroAutoTimer = null; }
  $("#intro-hero")?.classList.add("dismissed");
}

function scheduleIntroDismiss() {
  if (heroAutoTimer) clearTimeout(heroAutoTimer);
  heroAutoTimer = setTimeout(dismissIntroHero, 30_000);
}

/* ================================================================ boot */
async function boot() {
  applyTheme(localStorage.getItem("fi.theme") || "dark");
  try {
    const logged = await store.init();
    if (store.mode === "cloud" && !logged) {
      await showLogin();
    }
  } catch (e) {
    console.error(e);
    toast("⚠️ Supabase inaccessible — vérifie config.js / ta connexion.", 6000);
    if (store.mode === "cloud") {
      throw new Error("Impossible de joindre Supabase. Vérifie SUPABASE_URL / SUPABASE_ANON_KEY dans app/js/config.js ou ta connexion internet.");
    }
  }

  await Promise.all([loadMessages(), catalog.load()]);
  await refreshState();

  timer = new ImmersionTimer(store, { getRules: rules, onTick: renderLive, onEvent: onTimerEvent });
  $("#app").classList.remove("hidden");
  const recovery = await timer.init();

  player = new YouTubePlayer("yt-player", {
    onPlay: onYtPlay,
    onPause: () => { if (timer.source === "youtube") timer.pause(); },
    onEnded: onYtEnded,
    onError: onYtError,
  });

  audioPlayer = new LocalAudioPlayer($("#local-audio-el"), {
    onPlay: onAudioPlay,
    onPause: onAudioPause,
    onTimeUpdate: () => { if (timer.source === "audio") timer.checkNow(); },
    onEnded: onAudioEnded,
    onPrev: () => stepAudio(-1),
    onNext: () => stepAudio(1),
  });

  S.level = derived().lvl.level;
  bindUI();
  await refreshAudios();
  route();
  renderAll();
  $("#coach-line").textContent = pick("greeting", vars());
  scheduleIntroDismiss();

  // Pré-charge la vidéo idéale : en Level 1 -> prochain épisode non vu de French Happens, sinon suggestion du jour
  cueInitialVideo();

  if (recovery) await handleRecovery(recovery);
  await examHousekeeping();

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

function cueInitialVideo() {
  const seen = effectiveWatchedSet();
  if (S.level === 1) {
    const fh = catalog.findSource("l1-french-happens-playlist");
    if (fh?.videos?.length) {
      const next = fh.videos.find((v) => !seen.has(v.id)) || fh.videos[0];
      cueVideo(next, fh);
      return;
    }
  }
  const first = catalog.suggestions({ level: S.level, watched: seen, day: timer.day, count: 1 })[0];
  if (first) cueVideo(first.video, first.source);
}

function showLogin() {
  return new Promise((resolve) => {
    $("#login").classList.remove("hidden");
    $("#login-form").onsubmit = async (e) => {
      e.preventDefault();
      $("#login-error").textContent = "";
      try {
        await store.signIn($("#login-email").value.trim(), $("#login-password").value);
        $("#login").classList.add("hidden");
        resolve();
      } catch (err) {
        $("#login-error").textContent = err.message || "Connexion échouée";
      }
    };
  });
}

async function handleRecovery({ gapMs, content_title }) {
  const gapMin = Math.round(gapMs / 60000);
  if (gapMin < 1) return;
  const v = await modal({
    emoji: "🎧",
    title: "Session en cours récupérée",
    text: `Kan l-compteur khddam ("${content_title || "Écoute"}") w l-app t-sddat. Fat ${fmtDuration(gapMs)}. Kont kat-sma3 had l-waqt kamel ?`,
    actions: [
      { label: `Ah, hseb ${gapMin} min`, value: true, cls: "primary" },
      { label: "La, ma t-hsebch", value: false, cls: "ghost" },
    ],
    dismissible: false,
  });
  if (v) timer.addSeconds(gapMs / 1000);
  timer.persistLive();
  timer.sync();
}

/* ================================================================ timer events */
async function onTimerEvent(name, payload) {
  if (name === "synced") {
    S.totals = { ...payload };
    try {
      const dayRow = await store.getDay(timer.day);
      if (dayRow) S.daysMap[timer.day] = dayRow;
    } catch { /* offline */ }
    renderStats();
    return;
  }
  if (name === "dayroll") {
    await refreshState();
    S.level = derived().lvl.level;
    renderAll();
    toast("🌅 Nhar jdid ! Compteur rja3 l-0.");
    return;
  }
  if (name === "validated") {
    const light = rules().goalMin < CONFIG.GOAL_MIN;
    if (!S.daysMap[timer.day]?.validated_at) saveDay({ validated_at: new Date().toISOString() }).catch(() => {});
    renderStats();
    await modal({
      emoji: light ? "🛡️" : "🎉",
      title: light ? "Objectif réduit validé !" : "Nhar validé !",
      text: pick(light ? "validated_light" : "validated", vars()),
      tone: "success",
      actions: [
        { label: "Kammel (max 45 min)", value: "go", cls: "primary" },
        { label: "Safi, n-waqaf daba", value: "stop", cls: "ghost" },
      ],
    }).then((v) => {
      if (v === "stop") stopEverything();
    });
    return;
  }
  if (name === "limit" || name === "locked") {
    player?.pause();
    audioPlayer?.pause();
    const graceUsed = rules().graceUsed;
    const resumeSource = timer.source;
    const v = await modal({
      emoji: "🛑",
      title: "45:00 — Hard Limit !",
      text: pick("limit", vars()),
      tone: "tough",
      dismissible: false,
      actions: [
        ...(!graceUsed ? [{ label: `+${CONFIG.GRACE_MIN} min bach n-sali (marra wahda)`, value: "grace", cls: "ghost" }] : []),
        { label: "Safi, n-waqaf ✋", value: "stop", cls: "primary" },
      ],
    });
    if (v === "grace") await useGrace(resumeSource);
    renderLive();
    return;
  }
  if (name === "final_lock") {
    player?.pause();
    audioPlayer?.pause();
    await modal({ emoji: "🔒", title: "Verrouillé htal 03:00", text: pick("final_lock", vars()), tone: "tough" });
    renderLive();
  }
}

async function useGrace(resumeSource) {
  await saveDay({ grace_used: true });
  toast(`⏳ +${CONFIG.GRACE_MIN} min — sali l-hissa w safi !`);
  if (resumeSource === "external") toggleExternal(true);
  else if (resumeSource === "audio") audioPlayer?.play();
  else player?.play();
}

function stopEverything() {
  player?.pause();
  audioPlayer?.pause();
  timer.pause();
}

/* ================================================================ YouTube player */
function cueVideo(video, source) {
  S.yt = { type: "video", id: video.id, videoId: video.id, title: video.title, sourceId: source?.id };
  player.load({ type: "video", id: video.id }, false);
  renderNowPlaying();
  renderUpNext();
}

function playVideo(video, source) {
  if (timer.isLocked()) return onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
  dismissIntroHero();
  switchMode("youtube");
  S.yt = { type: "video", id: video.id, videoId: video.id, title: video.title, sourceId: source?.id };
  player.load({ type: "video", id: video.id }, true);
  renderNowPlaying();
  renderUpNext();
  if (S.route !== "today") location.hash = "#/";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function playPlaylist(listId, title, source = null, index = 0) {
  if (timer.isLocked()) return onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
  dismissIntroHero();
  switchMode("youtube");
  const knownSource = source || catalog.findPlaylist(listId);
  // Si la playlist est dans notre catalogue (ex: French Happens), on joue directement l'épisode demandé
  if (knownSource?.videos?.length) {
    const ep = knownSource.videos[Math.min(index, knownSource.videos.length - 1)] || knownSource.videos[0];
    return playVideo(ep, knownSource);
  }
  S.yt = { type: "playlist", id: listId, videoId: null, title: title || "Playlist YouTube", sourceId: knownSource?.id || null };
  player.load({ type: "playlist", id: listId, index }, true);
  renderNowPlaying();
  renderUpNext();
  if (S.route !== "today") location.hash = "#/";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function onYtPlay() {
  if (timer.isLocked()) {
    player.pause();
    onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
    return;
  }
  dismissIntroHero();
  if (audioPlayer?.isPlaying()) audioPlayer.pause();
  if (timer.running && timer.source !== "youtube") timer.pause();
  const vid = player.currentVideoId();
  const known = vid && catalog.findVideo(vid);
  const title = known?.video.title || player.currentTitle() || S.yt?.title || "Vidéo YouTube";
  if (vid) {
    timer.setContent({ id: vid, title });
    S.watched.add(vid);
    if (S.yt) S.yt.videoId = vid;
  }
  if (S.yt && S.yt.type === "playlist") S.yt.title = title;
  if (known && S.yt && !S.yt.sourceId) S.yt.sourceId = known.source.id;
  timer.start("youtube");
  renderNowPlaying();
  renderUpNext();
}

function onYtEnded() {
  const next = getNextUpItem();
  if (next) toast(`🎬 Vidéo salat — « À suivre » wajed taht l-player !`, 4500);
  else toast("🎬 Vidéo salat — khtar wahda okhra mn suggestions.");
  renderUpNext();
}

function onYtError(code) {
  const msg = code === 101 || code === 150
    ? "Had l-vidéo ma kat-t-khddemch dakhel l-app (embed bloqué). Hell-ha f YouTube w khdem b « Mode Spotify / Podcast »."
    : "Vidéo indisponible. Khtar wahda okhra.";
  toast("⚠️ " + msg, 6000);
}

/* ================================================================ Mes Audios (IndexedDB) */
function onAudioPlay(track) {
  if (timer.isLocked()) {
    audioPlayer.pause();
    onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
    return;
  }
  dismissIntroHero();
  if (player?.isPlaying()) player.pause();
  if (timer.running && timer.source !== "audio") timer.pause();
  if (track) {
    const cid = "audio:" + track.id;
    timer.setContent({ id: cid, title: track.name });
    S.watched.add(cid);
  }
  timer.start("audio");
  renderAudios();
  renderLive();
}

function onAudioPause() {
  if (timer.source === "audio") timer.pause();
  renderAudios();
  renderLive();
}

function onAudioEnded() {
  if (timer.source === "audio") timer.pause();
  if (!timer.isLocked() && S.audios.length > 1) {
    const curIdx = S.audios.findIndex((a) => a.id === audioPlayer.current?.id);
    if (curIdx >= 0 && curIdx + 1 < S.audios.length) {
      playLocalAudio(S.audios[curIdx + 1].id);
      return;
    }
  }
  renderAudios();
  renderLive();
}

async function playLocalAudio(id) {
  if (timer.isLocked()) return onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
  const ok = await audioPlayer.load(id, true);
  if (!ok) toast("⚠️ Fichier audio introuvable.");
  renderAudios();
}

function stepAudio(delta) {
  if (!S.audios.length) return;
  const idx = S.audios.findIndex((a) => a.id === audioPlayer.current?.id);
  const next = idx < 0 ? 0 : (idx + delta + S.audios.length) % S.audios.length;
  playLocalAudio(S.audios[next].id);
}

/* ================================================================ Mode Spotify / Podcast */
function setExternal(source, { open = false, start = false } = {}) {
  S.ext = { id: "ext:" + (source.url || source.id), title: source.name, url: source.url || null };
  $("#sp-label").value = source.name || "";
  switchMode("spotify");
  renderSpotify();
  if (open && source.url) window.open(source.url, "_blank", "noopener");
  if (start) toggleExternal(true);
  if (S.route !== "today") location.hash = "#/";
}

function toggleExternal(forceStart = false) {
  if (timer.running && timer.source === "external" && !forceStart) {
    timer.pause();
    toast("⏸ Chrono Spotify / Podcast en pause");
  } else {
    if (timer.isLocked()) return onTimerEvent(timer.isFinalLocked() ? "final_lock" : "locked");
    dismissIntroHero();
    if (player?.isPlaying()) player.pause();
    if (audioPlayer?.isPlaying()) audioPlayer.pause();
    const typed = $("#sp-label")?.value.trim();
    const title = typed || S.ext?.title || "Spotify / Podcast";
    const id = S.ext?.title === title ? S.ext.id : "ext:" + title.toLowerCase().slice(0, 60);
    timer.setContent({ id, title });
    if (timer.start("external")) toast("▶ Chrono Spotify / Podcast lancé 🎧");
  }
  renderSpotify();
  renderLive();
}

/* ================================================================ modes & gear menu */
function switchMode(mode) {
  S.mode = mode;
  for (const m of ["youtube", "audios", "spotify"]) {
    $(`#panel-${m}`)?.classList.toggle("hidden", m !== mode);
  }
  $$(".mode-tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  renderAudioMini();
}

function openGear(tab = "stats") {
  S.gearOpen = true;
  $("#gear-modal").classList.remove("hidden");
  switchGearTab(tab);
}

function closeGear() {
  S.gearOpen = false;
  $("#gear-modal").classList.add("hidden");
}

function switchGearTab(tab) {
  S.gearTab = tab;
  for (const t of ["stats", "history", "shield", "settings"]) {
    $(`#gtab-${t}`).classList.toggle("hidden", t !== tab);
  }
  $$("#gear-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.gtab === tab));
  if (tab === "stats") renderStats();
  if (tab === "history") renderHistory();
  if (tab === "shield") renderGearShield();
  if (tab === "settings") renderSettings();
}

/* ================================================================ rendering */
function renderAll() {
  renderStats();
  renderLive();
  renderSuggestions();
  renderUpNext();
  renderAudios();
  renderSpotify();
  renderNowPlaying();
  renderExamCard();
  if (S.route === "library") renderLibrary();
  if (S.gearOpen) switchGearTab(S.gearTab);
}

function renderStats() {
  if (!timer) return;
  const d = derived();
  const bestText = `Record : ${d.streak.best} j · ` + (d.streak.todayOk ? "l\u2011youm ✅" : "l\u2011youm mazal");
  const totalText = fmtHours(d.allSec);
  const monthText = `Ce mois : ${fmtHours(d.monthSec)}`;
  const pct = (d.lvl.progress * 100).toFixed(1) + "%";
  const lvlSub = d.lvl.next
    ? `${fmtHours(d.allSec)} / ${d.lvl.next.min} h → Level ${d.lvl.next.level} (baqi ${Math.ceil(d.lvl.hoursToNext)} h)`
    : `${fmtHours(d.allSec)} — Level max atteint 🏆`;

  // Cartes intro hero + miroir dans le menu ⚙️
  for (const p of ["", "g-"]) {
    $(`#${p}stat-streak`).textContent = d.streak.current;
    $(`#${p}stat-best`).textContent = bestText;
    $(`#${p}stat-total`).textContent = totalText;
    $(`#${p}stat-month`).textContent = monthText;
    $(`#${p}stat-level`).textContent = d.lvl.level;
    $(`#${p}level-bar`).style.width = pct;
    $(`#${p}level-sub`).textContent = lvlSub;
  }

  if (S.level && d.lvl.level > S.level) {
    S.level = d.lvl.level;
    toast(`🏆 Mabrouk! Tla3ti l-Level ${S.level}!`, 5000);
    renderSuggestions();
  }

  const pill = $("#streak-pill");
  pill.textContent = `🔥 ${d.streak.current}`;
  pill.classList.toggle("dead", d.streak.current === 0);

  const r = rules();
  const gSum = $("#g-today-summary");
  if (gSum) {
    gSum.textContent = `Temps du jour : ${fmtClock(timer.totalSec())} · Objectif : ${r.goalMin} min · Limite : ${Math.round(timer.limitSec() / 60)} min`;
  }
}

let lastStatsRender = 0;
let lastLockKey = null;
function renderLive() {
  if (!timer) return;
  const total = timer.totalSec();
  const r = rules();
  const goal = r.goalMin * 60;
  const limit = timer.limitSec();
  const locked = timer.isLocked();

  // Barre compteur journalier TOUJOURS VISIBLE
  $("#daily-dot").classList.toggle("on", timer.running);
  $("#today-clock").textContent = fmtClock(total);
  $("#today-goal").textContent = total >= goal ? `/ ${fmtClock(limit)}` : `/ ${fmtClock(goal)}`;

  const st = $("#today-status");
  if (locked) st.textContent = "— 🔒 Hissa salat";
  else if (total >= goal) st.textContent = timer.running ? "— ✅ Validé (en cours)" : "— ✅ Nhar validé";
  else {
    const leftMin = Math.max(1, Math.ceil((goal - total) / 60));
    st.textContent = timer.running ? `— baqi ${leftMin} min` : (total > 0 ? `— en pause, baqi ${leftMin} min` : `— baqi ${leftMin} min`);
  }

  const fill = $("#daily-fill");
  fill.style.width = Math.min(100, (total / limit) * 100).toFixed(2) + "%";
  fill.classList.toggle("ok", total >= goal && total < limit - 1);
  fill.classList.toggle("over", total >= limit - 1);
  $("#daily-tick").style.left = Math.min(99, (goal / limit) * 100).toFixed(2) + "%";

  $("#ms-goal").textContent = `✅ ${r.goalMin} min`;
  $("#ms-goal").classList.toggle("done", total >= goal);
  $("#ms-limit").textContent = `🛑 ${Math.round(limit / 60)} min`;
  $("#ms-limit").classList.toggle("hit", total >= limit - 1);

  const badges = [];
  if (S.daysMap[timer.day]?.joker) badges.push("🛡️ Joker 10m");
  const ex = activeExam(S.exams, timer.day);
  if (ex) badges.push(`📚 Imtihan → ${fmtDayFr(ex.end_day)}`);
  else if (S.exams.some((e) => examCovers(e, timer.day))) badges.push("📚 Imtihan (dernier j)");
  if (r.graceUsed) badges.push("⏳ +5m");
  $("#today-badge").innerHTML = badges.map((b) => `<span class="badge">${esc(b)}</span>`).join("");

  const devEl = $("#today-devices");
  if (timer.othersSec > 30) {
    devEl.textContent = `Dont ${fmtHours(timer.othersSec)} sur tes autres sessions / appareils`;
    devEl.classList.remove("hidden");
  } else {
    devEl.classList.add("hidden");
  }

  // Verrou du player YouTube + bannière Mes Audios (sans recréer le bouton à chaque seconde)
  const lock = $("#player-lock");
  lock.classList.toggle("hidden", !locked);
  const lockKey = locked ? (r.graceUsed ? "final" : "grace") : "open";
  if (lockKey !== lastLockKey) {
    lastLockKey = lockKey;
    if (locked) {
      $("#player-lock-text").innerHTML = r.graceUsed
        ? "Hissa dyal l-youm salat. Ghedda n-kammlo 💪"
        : `45 min salaw. <br><button class="btn ghost small-btn" id="lock-grace">+${CONFIG.GRACE_MIN} min (grâce unique)</button>`;
      const g = $("#lock-grace");
      if (g) g.onclick = () => useGrace("youtube");
    }
  }
  if (locked) {
    const txt = `Déverrouillage dans ${fmtDuration(msUntilReset())} (03:00)`;
    $("#player-lock-timer").textContent = txt;
    const ab = $("#audio-lock-banner");
    ab.textContent = `🔒 Limite atteinte — ${txt}`;
    ab.classList.remove("hidden");
  } else {
    $("#audio-lock-banner").classList.add("hidden");
  }

  // Chrono dédié Mode Spotify / Podcast
  const extRunning = timer.running && timer.source === "external";
  $("#sp-chrono").textContent = fmtClock(timer.externalChronoSec());
  $("#sp-state").textContent = locked
    ? "🔒 Limite atteinte pour aujourd'hui"
    : extRunning
      ? "● En cours — Date.now() actif même écran éteint"
      : (timer.externalChronoSec() > 0 ? "En pause" : "Prêt à lancer");
  const extBtn = $("#btn-ext");
  extBtn.disabled = locked && !extRunning;
  extBtn.textContent = extRunning ? "⏸ Pause" : "▶ Démarrer le chrono";
  extBtn.classList.toggle("running", extRunning);
  $("#spotify-live-dot").classList.toggle("hidden", !extRunning);

  // Sync dot
  const dot = $("#sync-dot");
  dot.classList.toggle("ok", timer.syncOk);
  dot.classList.toggle("err", !timer.syncOk);
  dot.title = store.mode === "cloud" ? (timer.syncOk ? "Synchronisé" : "Hors ligne — sera synchronisé") : "Mode local";

  renderAudioMini();

  if (Date.now() - lastStatsRender > 5000) { lastStatsRender = Date.now(); renderStats(); }
}

function renderAudioMini() {
  const playing = audioPlayer?.isPlaying();
  const show = playing && S.mode !== "audios";
  $("#audio-mini").classList.toggle("hidden", !show);
  if (show) {
    $("#audio-mini-title").textContent = audioPlayer.current?.name || "Audio en cours";
    $("#audio-mini-toggle").textContent = playing ? "⏸ Pause" : "▶ Play";
  }
}

function renderNowPlaying() {
  const y = S.yt;
  $("#player-empty").classList.toggle("hidden", !!y);
  if (!y) return;
  const src = y.sourceId ? catalog.findSource(y.sourceId) : null;
  $("#np-title").textContent = y.title || "—";
  const epInfo = src?.ordered && y.videoId
    ? (() => {
        const idx = src.videos.findIndex((v) => v.id === y.videoId);
        return idx >= 0 ? ` · Épisode ${idx + 1}/${src.videos.length}` : "";
      })()
    : "";
  $("#np-source").textContent = src ? `${src.name} · Level ${src.level}${epInfo}` : (y.type === "playlist" ? "Playlist YouTube" : "Lien perso");
  const open = $("#np-open");
  open.href = y.type === "playlist" && !y.videoId
    ? `https://www.youtube.com/playlist?list=${y.id}`
    : ytWatchUrl(y.videoId || y.id);
  const ch = $("#np-channel");
  const chUrl = src ? channelUrl(src) : null;
  ch.classList.toggle("hidden", !chUrl);
  if (chUrl) ch.href = chUrl;
}

function channelUrl(src) {
  if (src.platform === "youtube" && src.url) return src.url;
  if (src.yt?.page) return src.yt.page;
  return src.url || null;
}

/* ---------------------------------------------------------------- À suivre (Up Next) */
function getNextUpItem() {
  const seen = effectiveWatchedSet();
  const curSrc = S.yt?.sourceId ? catalog.findSource(S.yt.sourceId) : null;
  if (curSrc?.videos?.length > 1) {
    const upcoming = catalog.nextInSource(curSrc, S.yt.videoId || S.yt.id, seen);
    if (upcoming.length) return { kind: "catalog", source: curSrc, video: upcoming[0], more: upcoming.slice(1, 4) };
  }
  // Playlist libre collée dans le player (via YouTube IFrame API)
  if (S.yt?.type === "playlist") {
    const ids = player?.getPlaylist?.();
    const idx = player?.getPlaylistIndex?.();
    if (ids && ids.length > 1 && idx >= 0 && idx + 1 < ids.length) {
      return { kind: "yt_playlist", nextIdx: idx + 1, nextId: ids[idx + 1], total: ids.length };
    }
  }
  // Repli : prochain épisode non vu de French Happens en Level 1, ou suggestion du niveau
  if (S.level === 1) {
    const fh = catalog.findSource("l1-french-happens-playlist");
    if (fh?.videos?.length) {
      const next = fh.videos.find((v) => v.id !== S.yt?.videoId && !seen.has(v.id));
      if (next) return { kind: "catalog", source: fh, video: next, more: catalog.nextInSource(fh, next.id, seen).slice(0, 3) };
    }
  }
  const picks = catalog.suggestions({ level: S.level, watched: seen, day: timer.day, salt: S.suggSalt, count: 4 })
    .filter((p) => p.video.id !== S.yt?.videoId);
  if (picks.length) return { kind: "suggestion", source: picks[0].source, video: picks[0].video, more: picks.slice(1, 4) };
  return null;
}

function renderUpNext() {
  const box = $("#up-next-body");
  const badge = $("#up-next-badge");
  const allBtn = $("#btn-upnext-all");
  const curSrc = S.yt?.sourceId ? catalog.findSource(S.yt.sourceId) : null;
  const next = getNextUpItem();

  if (!next) {
    box.innerHTML = `<p class="muted small">Choisis une vidéo ou colle une playlist YouTube ci-dessus.</p>`;
    badge.classList.add("hidden");
    allBtn.classList.add("hidden");
    return;
  }

  if (next.kind === "yt_playlist") {
    badge.textContent = `Playlist · ${next.nextIdx + 1}/${next.total}`;
    badge.classList.remove("hidden");
    allBtn.classList.add("hidden");
    box.innerHTML = `<div class="upnext-featured" data-pl-idx="${next.nextIdx}">
      <img src="${thumb(next.nextId)}" alt="" />
      <div class="upnext-info">
        <div class="upnext-kicker">Épisode suivant (#${next.nextIdx + 1} / ${next.total})</div>
        <div class="upnext-title">Passer à la vidéo suivante de la playlist</div>
      </div>
      <button class="btn primary small-btn" type="button">▶ Suivant</button>
    </div>`;
    return;
  }

  const src = next.source;
  const v = next.video;
  const ordered = !!src.ordered;
  const epIdx = ordered ? src.videos.findIndex((x) => x.id === v.id) : -1;
  const seenCount = ordered ? src.videos.filter((x) => isWatched(x.id)).length : 0;

  if (ordered) {
    badge.textContent = `${seenCount}/${src.videos.length} vus`;
    badge.classList.remove("hidden");
    allBtn.classList.remove("hidden");
    allBtn.textContent = S.upNextExpanded ? "Masquer les épisodes" : `Tous les épisodes (${src.videos.length})`;
  } else {
    badge.textContent = src.name;
    badge.classList.remove("hidden");
    allBtn.classList.add("hidden");
  }

  const kicker = epIdx >= 0 ? `Épisode ${epIdx + 1} / ${src.videos.length} · ${src.name}` : `À suivre · ${src.name}`;
  let html = `<div class="upnext-featured" data-play-vid="${esc(v.id)}" data-play-src="${esc(src.id)}">
    <img src="${thumb(v.id)}" alt="" />
    <div class="upnext-info">
      <div class="upnext-kicker">${esc(kicker)}</div>
      <div class="upnext-title">${esc(v.title)}</div>
      <div class="muted small">${isWatched(v.id) ? "✓ Déjà vu" : "Non vu"}</div>
    </div>
    <button class="btn primary small-btn" type="button">▶ Suivant</button>
  </div>`;

  if (ordered && S.upNextExpanded) {
    const curVid = S.yt?.videoId || S.yt?.id;
    html += `<div class="ep-list">${src.videos.map((ep, i) => {
      const seen = isWatched(ep.id);
      const isCur = curSrc?.id === src.id && ep.id === curVid;
      return `<div class="ep-row ${isCur ? "current" : ""}">
        <span class="ep-num">#${i + 1}</span>
        <span class="ep-title" data-play-vid="${esc(ep.id)}" data-play-src="${esc(src.id)}">${esc(ep.title)}</span>
        <button type="button" class="ep-check ${seen ? "seen" : ""}" data-toggle-seen="${esc(ep.id)}" title="Basculer vu / non vu">${seen ? "✓ Vu" : "À voir"}</button>
      </div>`;
    }).join("")}</div>`;
  } else if (next.more?.length) {
    const items = next.kind === "suggestion"
      ? next.more.map((p) => videoCard(p.video, p.source))
      : next.more.map((ep) => videoCard(ep, src));
    html += `<div class="upnext-strip">${items.join("")}</div>`;
  }
  box.innerHTML = html;
}

function videoCard(video, source, main = false) {
  const seen = isWatched(video.id);
  const epBadge = source.ordered && video.ep ? `Ép. ${video.ep} · ` : "";
  return `<div class="vcard ${main ? "main" : ""}" data-video="${esc(video.id)}" data-source="${esc(source.id)}">
    <img loading="lazy" src="${thumb(video.id)}" alt="" />
    <div class="vbody">
      <div class="vtitle">${esc(epBadge + video.title)}</div>
      <div class="vsrc">${esc(source.name)} · L${source.level}${seen ? ' · <span class="watched-mark">✓ vu</span>' : ""}</div>
    </div></div>`;
}

function renderSuggestions() {
  $("#sugg-level").textContent = `Level ${S.level}`;
  const seen = effectiveWatchedSet();
  const picks = catalog.suggestions({ level: S.level, watched: seen, day: timer.day, salt: S.suggSalt, count: 7 });
  $("#suggestions").innerHTML = picks.length
    ? picks.map((p, i) => videoCard(p.video, p.source, i === 0)).join("")
    : `<p class="muted">Aucune vidéo pour l'instant — lance <code>python scripts/import_sheet.py</code>.</p>`;
}

/* ---------------------------------------------------------------- Mes Audios UI */
function renderAudios() {
  const countEl = $("#audios-count");
  countEl.textContent = String(S.audios.length);
  countEl.classList.toggle("hidden", S.audios.length === 0);

  const cur = audioPlayer?.current;
  const playing = audioPlayer?.isPlaying();
  $("#audio-now-title").textContent = cur ? cur.name : "Aucun audio sélectionné";
  $("#audio-now-status").textContent = cur
    ? (playing ? "● En lecture · compteur auto actif (écran éteint OK)" : "En pause")
    : (S.audios.length ? "Clique sur un audio ci-dessous pour démarrer" : "Ajoute tes fichiers MP3, M4A ou WAV");

  const list = $("#audio-list");
  if (!S.audios.length) {
    list.innerHTML = `<p class="muted small" style="margin:0.3rem 0">Aucun fichier audio enregistré. Clique sur <strong>➕ Ajouter des audios</strong> pour importer plusieurs MP3 / M4A / WAV (stockés uniquement sur ton appareil).</p>`;
    return;
  }
  list.innerHTML = S.audios.map((a) => {
    const active = cur?.id === a.id;
    const seen = isWatched("audio:" + a.id);
    const dur = a.duration ? fmtClock(a.duration) : "";
    const meta = [dur, fmtSize(a.size), seen ? "✓ écouté" : ""].filter(Boolean).join(" · ");
    return `<div class="audio-row ${active ? "active" : ""}">
      <button type="button" class="icon-btn" data-play-audio="${esc(a.id)}" title="Lire">${active && playing ? "⏸" : "▶"}</button>
      <div class="audio-row-main" data-play-audio="${esc(a.id)}">
        <div class="audio-row-title">${esc(a.name)}</div>
        <div class="audio-row-meta">${esc(meta)}</div>
      </div>
      <button type="button" class="btn ghost small-btn" data-del-audio="${esc(a.id)}" title="Supprimer">🗑</button>
    </div>`;
  }).join("");
}

/* ---------------------------------------------------------------- Mode Spotify / Podcast UI */
function renderSpotify() {
  const c = S.ext;
  const a = $("#ext-open");
  a.classList.toggle("hidden", !c?.url);
  if (c?.url) a.href = c.url;

  const pod = catalog.podcastOfTheDay({ level: S.level, day: timer.day, salt: S.suggSalt });
  $("#podcast-day").innerHTML = pod
    ? `<div class="pod-card"><div><div class="muted small">🎧 Podcast du jour (Level ${pod.level})</div><strong>${esc(pod.name)}</strong>
        <div class="muted small">${esc(pod.category)} · ${esc(pod.region)}${pod.notes ? " · " + esc(pod.notes) : ""}</div></div>
        <button class="btn primary small-btn" type="button" data-ext-source="${esc(pod.id)}">Ouvrir + Lancer Chrono ↗</button></div>`
    : "";
}

function renderExamCard() {
  const ex = activeExam(S.exams, timer.day);
  const card = $("#exam-card");
  card.classList.toggle("hidden", !ex);
  if (!ex) return;
  const left = diffDays(ex.end_day, timer.day);
  card.innerHTML = `<h3>📚 Mode Imtihan actif</h3>
    <div>Objectif : <strong>10 min / nhar</strong> htal <strong>${fmtDayFr(ex.end_day, { weekday: "long", day: "numeric", month: "long" })}</strong>
    (${left === 0 ? "akhir nhar" : `baqi ${left} j`})</div>
    <div class="muted small" style="margin-top:.3rem">${esc(ex.reason)}${ex.extensions ? ` · ${ex.extensions} extension(s)` : ""}</div>
    <div class="row">
      <button class="btn ghost small-btn" type="button" id="exam-extend">📅 L-imtihan t-ajjel</button>
      <button class="btn ok small-btn" type="button" id="exam-done">✅ Salaw l-imtihanat</button>
    </div>`;
  $("#exam-extend").onclick = () => extendExam(ex);
  $("#exam-done").onclick = () => endExam(ex, true);
}

/* ---------------------------------------------------------------- library */
function renderLibrary() {
  const lvlNow = S.level;
  const levels = ["all", 1, 2, 3, 4, 5, 6, 7];
  const curLevel = S.lib.level === "auto" ? lvlNow : S.lib.level;
  $("#lib-levels").innerHTML = levels.map((l) => `<button type="button" data-lvl="${l}" class="${String(curLevel) === String(l) ? "active" : ""}">
    ${l === "all" ? "Tous niveaux" : `Level ${l}${l === lvlNow ? " ⭐" : ""}`}</button>`).join("");
  const types = [["all", "Tout"], ["video", "🎬 Vidéos"], ["podcast", "🎧 Podcasts"], ["custom", "⭐ Mon contenu"]];
  $("#lib-types").innerHTML = types.map(([k, l]) => `<button type="button" data-type="${k}" class="${S.lib.type === k ? "active" : ""}">${l}</button>`).join("");

  const q = S.lib.q.trim().toLowerCase();
  const effectiveLevel = q && S.lib.level === "auto" ? "all" : curLevel;
  const list = catalog.all().filter((s) => {
    if (effectiveLevel !== "all" && s.level !== Number(effectiveLevel)) return false;
    if (S.lib.type === "custom" && !s.isCustom) return false;
    if ((S.lib.type === "video" || S.lib.type === "podcast") && s.type !== S.lib.type) return false;
    if (q && !`${s.name} ${s.category} ${s.notes} ${s.region}`.toLowerCase().includes(q)) return false;
    return true;
  });
  $("#lib-count").textContent = `${list.length} source(s)`;
  const emptyMsg = Number(curLevel) === 7 && !q && S.lib.type !== "custom"
    ? `<p class="muted">Level 7 (1500h+) est libre dans le Google Sheet — à ce stade tu es prêt pour n'importe quel contenu natif français ! Ajoute tes chaînes/films préférés dans « ➕ Ajouter mon propre contenu ».</p>`
    : `<p class="muted">Walou — badel les filtres.</p>`;
  $("#lib-list").innerHTML = list.map(sourceCard).join("") || emptyMsg;
}

function sourceCard(s) {
  const open = S.lib.open.has(s.id);
  const chUrl = channelUrl(s);
  const nVideos = s.videos?.length || 0;
  const isPlaylist = s.yt?.kind === "playlist";
  const ordered = !!s.ordered;
  const seenCount = ordered ? s.videos.filter((v) => isWatched(v.id)).length : 0;
  const actions = [];
  if (nVideos) {
    actions.push(`<button type="button" class="btn primary small-btn" data-play-first="${esc(s.id)}">${ordered && seenCount > 0 ? `▶ Reprendre (Ép. ${Math.min(seenCount + 1, nVideos)})` : "▶ Lire"}</button>`);
  } else if (isPlaylist) {
    actions.push(`<button type="button" class="btn primary small-btn" data-play-list="${esc(s.id)}">▶ Lire la playlist</button>`);
  }
  if (nVideos > 1) {
    actions.push(`<button type="button" class="btn ghost small-btn" data-toggle="${esc(s.id)}">${open ? "Masquer" : `${ordered ? "Épisodes" : "Vidéos"} (${nVideos})`}</button>`);
  }
  if (s.platform !== "youtube" || s.type === "podcast" || !nVideos) {
    if (s.url) actions.push(`<button type="button" class="btn ghost small-btn" data-ext-source="${esc(s.id)}">🎧 Mode Spotify / Podcast ↗</button>`);
  }
  if (chUrl) actions.push(`<a class="btn ghost small-btn" href="${esc(chUrl)}" target="_blank" rel="noopener">${s.platform === "youtube" ? "Ouvrir la chaîne" : "Ouvrir"} ↗</a>`);
  if (s.isCustom) actions.push(`<button type="button" class="btn ghost small-btn" data-del-custom="${esc(s.custom_id)}">🗑</button>`);
  const extra = [...(s.other_links || [])].slice(0, 2)
    .map((u) => `<a class="muted small" href="${esc(u)}" target="_blank" rel="noopener">${esc(hostOf(u))} ↗</a>`).join(" · ");

  let expandedHtml = "";
  if (open) {
    if (ordered) {
      expandedHtml = `<div class="ep-list">${s.videos.map((ep, i) => {
        const seen = isWatched(ep.id);
        return `<div class="ep-row">
          <span class="ep-num">#${i + 1}</span>
          <span class="ep-title" data-play-vid="${esc(ep.id)}" data-play-src="${esc(s.id)}">${esc(ep.title)}</span>
          <button type="button" class="ep-check ${seen ? "seen" : ""}" data-toggle-seen="${esc(ep.id)}">${seen ? "✓ Vu" : "À voir"}</button>
        </div>`;
      }).join("")}</div>`;
    } else {
      expandedHtml = `<div class="src-videos">${s.videos.map((v) => videoCard(v, s)).join("")}</div>`;
    }
  }

  return `<div class="card src-card">
    <div class="src-head"><div class="src-name">${esc(s.name)}</div></div>
    <div class="src-meta">
      <span class="lv">Level ${s.level}</span>
      ${ordered ? `<span class="ordered">📋 ${seenCount}/${nVideos} vus</span>` : ""}
      <span>${s.type === "podcast" ? "🎧 Podcast" : "🎬 Vidéo"}</span>
      ${s.category ? `<span>${esc(s.category)}</span>` : ""}
      ${s.region ? `<span>${esc(s.region)}</span>` : ""}
      ${s.location_label ? `<span>📺 ${esc(s.location_label)}</span>` : ""}
    </div>
    ${s.notes ? `<div class="src-notes">${esc(s.notes)}</div>` : ""}
    ${extra ? `<div>${extra}</div>` : ""}
    ${expandedHtml}
    <div class="src-actions">${actions.join("")}</div>
  </div>`;
}

/* ---------------------------------------------------------------- gear tabs: history / shield / settings */
async function renderHistory() {
  const totals = liveTotals();
  const today = timer.day;
  const days = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
  const maxSec = Math.max(CONFIG.LIMIT_MIN * 60, ...days.map((d) => totals[d] || 0));
  const goalLine = (CONFIG.GOAL_MIN * 60) / maxSec;
  let validated = 0;
  const bars = days.map((d) => {
    const sec = totals[d] || 0;
    const goal = goalMinFor(d, S.daysMap, S.exams);
    const ok = sec >= goal * 60;
    if (ok) validated++;
    const cls = ok ? (goal < CONFIG.GOAL_MIN ? "light" : "ok") : sec > 0 ? "partial" : "";
    const h = Math.max(1.5, (sec / maxSec) * 100);
    return `<div class="hist-bar" title="${fmtDayFr(d)} — ${Math.round(sec / 60)} min${goal < CONFIG.GOAL_MIN ? " (objectif 10)" : ""}">
      <div class="bar-track"><div class="b ${cls}" style="height:${h}%"></div></div><div class="lbl">${d.slice(8)}</div></div>`;
  }).join("");
  $("#hist-chart").innerHTML = bars + `<div class="hist-goal" style="bottom:${(goalLine * 172 + 18).toFixed(1)}px"></div>`;
  $("#hist-summary").textContent = `${validated}/30 jours validés · 🟩 30 min · 🟦 objectif réduit`;

  const shields = [];
  for (const r of Object.values(S.daysMap).filter((x) => x.joker).sort((a, b) => b.day.localeCompare(a.day))) {
    shields.push(`<div class="list-row"><span>🛡️ ${fmtDayFr(r.day)} — ${esc(r.joker.category || "")}</span><span class="muted small">${esc((r.joker.reason || "").slice(0, 60))}</span></div>`);
  }
  for (const e of [...S.exams].reverse()) {
    shields.push(`<div class="list-row"><span>📚 ${fmtDayFr(e.start_day)} → ${fmtDayFr(e.end_day)} <span class="muted small">(${esc(e.status)}${e.extensions ? `, ${e.extensions} ext.` : ""}${e.baqi_count ? `, ${e.baqi_count}× baqi` : ""})</span></span>
      <button type="button" class="btn ghost small-btn" data-proof="${esc(e.id)}">Preuve</button></div>`);
  }
  const left = CONFIG.JOKERS_PER_MONTH - jokersInMonth(S.daysMap, today);
  $("#hist-shields").innerHTML = `<p class="muted small">Jokers restants ce mois : <strong>${left}/${CONFIG.JOKERS_PER_MONTH}</strong></p>` +
    (shields.join("") || `<p class="muted">Aucun joker utilisé. Respect 💪</p>`);

  try {
    const sessions = await store.listRecentSessions(25);
    $("#hist-sessions").innerHTML = sessions.map((s) => `<div class="list-row"><span>${esc(s.content_title || "—")}</span>
      <span class="muted small">${fmtDayFr(s.day)} · ${Math.round(s.seconds / 60)} min · ${s.device === "mobile" ? "📱" : "💻"}</span></div>`).join("")
      || `<p class="muted">Mazal walou.</p>`;
  } catch { $("#hist-sessions").innerHTML = `<p class="muted">Hors ligne.</p>`; }
}

function renderGearShield() {
  const today = timer.day;
  const ex = activeExam(S.exams, today);
  const jokerToday = S.daysMap[today]?.joker;
  const left = CONFIG.JOKERS_PER_MONTH - jokersInMonth(S.daysMap, today);
  const el = $("#gear-shield-body");

  let statusHtml = "";
  if (ex) {
    const daysLeft = diffDays(ex.end_day, today);
    statusHtml = `<div class="card exam-card" style="margin-bottom:0.8rem">
      <h3>📚 Mode Imtihan actif</h3>
      <p style="margin:0.3rem 0">Objectif réduit à <strong>10 min / nhar</strong> htal <strong>${fmtDayFr(ex.end_day, { weekday: "long", day: "numeric", month: "long" })}</strong> (${daysLeft === 0 ? "akhir nhar" : `baqi ${daysLeft} j`}).</p>
      <p class="muted small" style="margin:0.2rem 0">${esc(ex.reason)}${ex.extensions ? ` · ${ex.extensions} extension(s)` : ""}</p>
      <div class="row">
        <button class="btn ghost small-btn" type="button" id="g-exam-extend">📅 L-imtihan t-ajjel</button>
        <button class="btn ok small-btn" type="button" id="g-exam-done">✅ Salaw l-imtihanat</button>
      </div>
    </div>`;
  } else if (jokerToday) {
    statusHtml = `<div class="card" style="margin-bottom:0.8rem">
      <h3>🛡️ Joker actif aujourd'hui</h3>
      <p class="muted small" style="margin:0.2rem 0">Objectif réduit à <strong>10 min</strong> pour garder ta streak. Demain retour à 30 min !</p>
    </div>`;
  }

  el.innerHTML = `${statusHtml}
    <div class="card">
      <h3>🛡️ Mode Imtihan & Jokers « 3aya »</h3>
      <p class="muted small" style="line-height:1.55">En cas d'examens de Master ou de vraie fatigue, réduis ton objectif à <strong>10 min</strong> pour préserver ta streak — protégé par le protocole Anti-3gaz et le Radar Anti-Kdoub.</p>
      <p class="small">Jokers « 3aya » restants ce mois : <strong>${left}/${CONFIG.JOKERS_PER_MONTH}</strong></p>
      <button id="btn-shield" class="btn primary" type="button">🛡️ Ouvrir Mode Imtihan / Joker 3aya</button>
    </div>`;

  $("#btn-shield").onclick = openShield;
  if ($("#g-exam-extend")) $("#g-exam-extend").onclick = () => extendExam(ex);
  if ($("#g-exam-done")) $("#g-exam-done").onclick = () => endExam(ex, true);
}

function renderSettings() {
  $("#s-name").value = S.settings.name || "";
  $("#s-start").value = S.settings.start_hours || 0;
  $("#data-mode").innerHTML = store.mode === "cloud"
    ? `<p>☁️ <strong>Mode cloud</strong> (Supabase) — sync PC + téléphone + Telegram.</p><p class="muted small">Connecté : ${esc(store.user?.email || "")}</p>`
    : `<p>💾 <strong>Mode local</strong> — les données restent dans ce navigateur.</p><p class="muted small">Pour la sync PC + téléphone + Telegram : remplis <code>app/js/config.js</code> (voir SETUP.md), puis importe ton export JSON.</p>`;
  $("#btn-signout").classList.toggle("hidden", store.mode !== "cloud");
  $("#rules-list").innerHTML = [
    `Journée = jusqu'à <strong>03:00</strong> du matin (heure du Maroc)`,
    `<strong>${CONFIG.GOAL_MIN} min</strong> = nhar validé (streak)`,
    `<strong>${CONFIG.LIMIT_MIN} min</strong> = hard limit, +${CONFIG.GRACE_MIN} min de grâce une seule fois`,
    `${CONFIG.JOKERS_PER_MONTH} jokers « 3aya » / mois → objectif ${CONFIG.LIGHT_GOAL_MIN} min`,
    `Mode Imtihan : ${CONFIG.LIGHT_GOAL_MIN} min / nhar jusqu'à la date de fin, check-in tous les ${CONFIG.EXAM_CHECKIN_DAYS} jours`,
    `Le temps se cumule sur tous tes appareils (horloge Date.now() exacte même écran éteint), sauvegarde toutes les ${CONFIG.SYNC_INTERVAL_SEC} s`,
  ].map((x) => `<li>${x}</li>`).join("");
  const n = catalog.sources.length;
  const v = catalog.sources.reduce((a, s) => a + (s.videos?.length || 0), 0);
  $("#catalog-info").innerHTML = `${n} sources · ${v} vidéos jouables · importé le ${catalog.generatedAt ? new Date(catalog.generatedAt).toLocaleDateString("fr-FR") : "?"}
    · <a href="${esc(catalog.sheetUrl || "#")}" target="_blank" rel="noopener">Google Sheet ↗</a>`;
}

/* ================================================================ shield : joker + imtihan */
async function openShield() {
  const today = timer.day;
  const ex = activeExam(S.exams, today);
  if (ex) return modal({ emoji: "📚", title: "Mode Imtihan déjà actif", text: `Objectif 10 min / nhar htal ${fmtDayFr(ex.end_day)}. Courage !` });
  if (S.daysMap[today]?.joker) return modal({ emoji: "🛡️", title: "Joker déjà activé l-youm", text: "Objectif dyal l-youm : 10 min. Dir-hom w rtah." });
  if (timer.totalSec() >= CONFIG.GOAL_MIN * 60) return modal({ emoji: "✅", title: "Ma mhtajch joker", text: "Deja validiti l-youm ! 💪" });

  const left = CONFIG.JOKERS_PER_MONTH - jokersInMonth(S.daysMap, today);
  const choice = await modal({
    emoji: "🛡️",
    title: "Mode Imtihan / 3aya",
    html: `<p class="modal-text">L-objectif ghadi y-hbat l-<strong>10 min</strong> bach ma t-tharrasch l-streak…<br>Walakin qbel, khassni n-t2akked bli machi 3gaz 😉</p>
      <p class="modal-text muted small">Jokers « 3aya » restants had ch-har : <strong>${left}/${CONFIG.JOKERS_PER_MONTH}</strong></p>`,
    actions: [
      { label: "📚 3ndi imtihanat", value: "exam", cls: "primary" },
      { label: "😮‍💨 3aya / Imprévu (1 nhar)", value: "joker", disabled: left <= 0 },
      { label: "Annuler", value: null, cls: "ghost" },
    ],
  });
  if (choice === "exam") return examFlow();
  if (choice === "joker") return jokerFlow();
}

function dots(n, total) {
  return `<div class="steps-dots">${Array.from({ length: total }, (_, i) => `<span class="${i < n ? "on" : ""}"></span>`).join("")}</div>`;
}

async function radarGate() {
  const reasons = radarLevel({ daysMap: S.daysMap, exams: S.exams, today: timer.day });
  if (!reasons.length) return true;
  const v = await modal({
    emoji: "🚨",
    title: "Radar Anti-Kdoub",
    tone: "tough",
    html: `<p class="modal-text"><strong>${esc(pick("radar", vars()))}</strong></p>
      <p class="modal-text muted small">Chno chaft : ${reasons.map(esc).join(" · ")}</p>`,
    actions: [
      { label: "3ndek l-haqq — ghadi n-dir 30 min", value: false, cls: "primary" },
      { label: "La, b sah m7taj", value: true, cls: "ghost" },
    ],
  });
  if (!v) toast("💪 Hadak howa Yasser li kan-3arfo !");
  return !!v;
}

async function engagementStep(stepHtml = "") {
  return modal({
    emoji: "✍️",
    title: "Engagement",
    html: `${stepHtml}<p class="modal-text">Ktab had l-jomla b yeddek :</p>
      <div class="phrase">${ENGAGEMENT_PHRASE}</div>
      <div class="form-stack"><input id="eng-input" autocomplete="off" placeholder="Ktab l-jomla hna…" /></div>`,
    dismissible: false,
    actions: [
      { label: "Annuler", value: false, cls: "ghost" },
      {
        label: "Confirmer (5)", value: true, cls: "primary", id: "eng-ok", disabled: true,
        validate: (root) => {
          const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
          return norm($("#eng-input", root).value) === norm(ENGAGEMENT_PHRASE) ? null : "L-jomla machi hiya hadik — ktabha kamla.";
        },
      },
    ],
    onMount: () => {
      let n = 5;
      const b = $("#eng-ok");
      const iv = setInterval(() => {
        n--;
        if (!b.isConnected) return clearInterval(iv);
        b.textContent = n > 0 ? `Confirmer (${n})` : "Confirmer";
        if (n <= 0) { b.disabled = false; clearInterval(iv); }
      }, 1000);
    },
  });
}

async function jokerFlow() {
  const today = timer.day;
  let reason = "", category = "";
  const ok1 = await modal({
    emoji: "😮‍💨",
    title: "Chno w9e3 l-youm ?",
    html: `${dots(1, 3)}<div class="form-stack">
      <label>Type<select id="j-cat">
        <option>Mrid / 3ayan jismiyan</option><option>Imprévu familial</option><option>Safar / déplacement</option>
        <option>Khedma / stage zayda</option><option>Révision intense</option><option>Autre</option></select></label>
      <label>Chreh b sraha (min 25 caractères)<textarea id="j-reason" placeholder="Ex : Kont f sbitar m3a l-walida mn s-sbah htal daba…"></textarea></label></div>`,
    actions: [
      { label: "Annuler", value: false, cls: "ghost" },
      {
        label: "Suivant →", value: true, cls: "primary",
        validate: (root) => {
          reason = $("#j-reason", root).value.trim();
          category = $("#j-cat", root).value;
          return reason.length < 25 ? `Chreh ktar (${reason.length}/25). Sabab haqiqi kay-t-chreh b sahoula 😉` : null;
        },
      },
    ],
  });
  if (!ok1) return;
  if (!(await radarGate())) return;

  const qs = shuffle(MIRROR_QUESTIONS).slice(0, 2);
  const answers = [];
  const ok2 = await modal({
    emoji: "🪞",
    title: "Questions miroir",
    html: `${dots(2, 3)}<p class="modal-text muted small">Jaweb b sraha — hadchi bin-ek w bin rassek.</p>` +
      qs.map((q, qi) => `<div class="form-stack"><label>${esc(q.q)}</label>${q.options.map((o, oi) =>
        `<label class="choice"><input type="radio" name="mq${qi}" value="${oi}" /> ${esc(o[0])}</label>`).join("")}</div>`).join(""),
    actions: [
      { label: "Annuler", value: false, cls: "ghost" },
      {
        label: "Suivant →", value: true, cls: "primary",
        validate: (root) => {
          answers.length = 0;
          for (let qi = 0; qi < qs.length; qi++) {
            const el = $(`input[name="mq${qi}"]:checked`, root);
            if (!el) return "Jaweb 3la l-as2ila b jouj.";
            const opt = qs[qi].options[Number(el.value)];
            answers.push({ q: qs[qi].q, a: opt[0], lazy: opt[1] });
          }
          return null;
        },
      },
    ],
  });
  if (!ok2) return;
  if (answers.some((a) => a.lazy)) {
    await saveDay({ day: today, refused_attempts: (S.daysMap[today]?.refused_attempts || 0) + 1 });
    await modal({ emoji: "❌", title: "Joker refusé", tone: "tough", text: pick("joker_refused", vars()), actions: [{ label: "Wakha… ghadi n-bda 💪", value: true, cls: "primary" }] });
    return;
  }

  const ok3 = await engagementStep(dots(3, 3));
  if (!ok3) return;

  await saveDay({ day: today, joker: { reason, category, answers, at: new Date().toISOString() } });
  renderAll();
  await modal({ emoji: "🛡️", title: "Joker activé", tone: "success", text: pick("joker_ok", vars()) });
}

function compressImage(file, maxSide = 1000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.6));
    };
    img.onerror = reject;
    img.src = url;
  });
}

function proofFields(prefix) {
  return `<label>Preuve : colle l-message dyal délégué / l-emploi du temps<textarea id="${prefix}-proof" placeholder="Ex : « Salam, l-examen dyal Réseaux nhar 15/01 f 9h… »"></textarea></label>
    <label>… wla screenshot (optionnel)<input id="${prefix}-img" type="file" accept="image/*" /></label>
    <img id="${prefix}-preview" class="proof-img hidden" alt="" />`;
}

function bindProofPreview(root, prefix, holder) {
  $(`#${prefix}-img`, root).onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    holder.image = await compressImage(f);
    const p = $(`#${prefix}-preview`, root);
    p.src = holder.image;
    p.classList.remove("hidden");
  };
}

async function examFlow() {
  const today = timer.day;
  const proof = { image: null };
  let reason = "", endDay = "", proofText = "";
  const ok = await modal({
    emoji: "📚",
    title: "Activer le Mode Imtihan",
    html: `<div class="form-stack">
      <label>Matière / imtihanat<input id="x-reason" placeholder="Ex : Examens S3 — Réseaux, Sécurité, Java" /></label>
      <label>Date de fin (akhir imtihan)<input id="x-end" type="date" min="${today}" max="${addDays(today, 60)}" /></label>
      ${proofFields("x")}</div>`,
    actions: [
      { label: "Annuler", value: false, cls: "ghost" },
      {
        label: "Activer", value: true, cls: "primary",
        validate: (root) => {
          reason = $("#x-reason", root).value.trim();
          endDay = $("#x-end", root).value;
          proofText = $("#x-proof", root).value.trim();
          if (reason.length < 6) return "Ktab chno homa l-imtihanat.";
          if (!endDay || endDay < today) return "Khtar date de fin s7i7a.";
          if (diffDays(endDay, today) > 60) return "Max 60 jours. Ila ktar, rah machi imtihanat — rah 3am kamel 😅";
          if (proofText.length < 10 && !proof.image) return "Khass preuve : message (min 10 caractères) wla screenshot.";
          return null;
        },
      },
    ],
    onMount: (root) => bindProofPreview(root, "x", proof),
  });
  if (!ok) return;
  if (!(await radarGate())) return;

  const examId = uuid();
  const storedImage = proof.image ? await store.uploadProofImage(proof.image, examId) : null;
  const exam = {
    id: examId,
    start_day: today,
    end_day: endDay,
    reason,
    proof_text: proofText,
    proof_image: storedImage,
    extensions: 0,
    baqi_count: 0,
    last_checkin: today,
    status: "active",
    ended_on: null,
    history: [{ at: new Date().toISOString(), type: "start", end_day: endDay, reason }],
    created_at: new Date().toISOString(),
  };
  await store.upsertExam(exam);
  S.exams.push(exam);
  timer.recheck();
  renderAll();
  await modal({ emoji: "📚", title: "Mode Imtihan activé", tone: "success", text: pick("exam_ok", vars({ exam_end: fmtDayFr(endDay, { day: "numeric", month: "long" }) })) });
}

async function extendExam(ex) {
  if ((ex.extensions || 0) >= 1) {
    const go = await modal({
      emoji: "🚨", title: "Radar Anti-Kdoub", tone: "tough",
      html: `<p class="modal-text"><strong>${esc(pick("radar", vars()))}</strong></p>
        <p class="modal-text muted small">Hadi extension n° ${(ex.extensions || 0) + 1}.</p>`,
      actions: [
        { label: "3ndek l-haqq, n-khalli l-date", value: false, cls: "primary" },
        { label: "L-prof b sah ajjel", value: true, cls: "ghost" },
      ],
    });
    if (!go) return;
    if (!(await engagementStep())) return;
  }
  const proof = { image: null };
  let newEnd = "", reason = "", proofText = "";
  const ok = await modal({
    emoji: "📅", title: "L-imtihan t-ajjel",
    html: `<div class="form-stack">
      <label>Nouvelle date de fin<input id="e-end" type="date" min="${addDays(ex.end_day, 1)}" max="${addDays(timer.day, 60)}" /></label>
      <label>Sabab jdid (min 15 caractères)<textarea id="e-reason" placeholder="Ex : L-prof ajjel l-examen dyal Java l-20/01…"></textarea></label>
      ${proofFields("e")}</div>`,
    actions: [
      { label: "Annuler", value: false, cls: "ghost" },
      {
        label: "Modifier", value: true, cls: "primary",
        validate: (root) => {
          newEnd = $("#e-end", root).value;
          reason = $("#e-reason", root).value.trim();
          proofText = $("#e-proof", root).value.trim();
          if (!newEnd || newEnd <= ex.end_day) return "Date jdida khassha t-koun mor l-date l-qdima.";
          if (diffDays(newEnd, timer.day) > 60) return "Max 60 jours.";
          if (reason.length < 15) return "Chreh l-sabab (min 15 caractères).";
          return null;
        },
      },
    ],
    onMount: (root) => bindProofPreview(root, "e", proof),
  });
  if (!ok) return;
  const storedImage = proof.image ? await store.uploadProofImage(proof.image, ex.id) : ex.proof_image;
  const updated = {
    ...ex,
    end_day: newEnd,
    extensions: (ex.extensions || 0) + 1,
    proof_text: proofText ? `${ex.proof_text || ""}\n---\n${proofText}` : ex.proof_text,
    proof_image: storedImage,
    history: [...(ex.history || []), { at: new Date().toISOString(), type: "extend", from: ex.end_day, end_day: newEnd, reason }],
  };
  await saveExam(updated);
  toast(`📅 Mode Imtihan madded htal ${fmtDayFr(newEnd)}`);
}

async function endExam(ex, manual) {
  if (manual) {
    const ok = await modal({ emoji: "🎓", title: "Salaw l-imtihanat ?", text: "Mn ghedda, l-objectif y-rja3 l-30 min.", actions: [
      { label: "Ah, salaw", value: true, cls: "primary" }, { label: "Annuler", value: false, cls: "ghost" }] });
    if (!ok) return;
  }
  const endedOn = manual ? timer.day : ex.end_day;
  await saveExam({ ...ex, status: "ended", ended_on: endedOn, history: [...(ex.history || []), { at: new Date().toISOString(), type: manual ? "end_manual" : "end_auto" }] });
  await modal({ emoji: "🎓", title: "Mode Imtihan terminé", tone: "success", text: pick("exam_end", vars()) });
}

async function saveExam(ex) {
  await store.upsertExam(ex);
  S.exams = S.exams.map((e) => (e.id === ex.id ? ex : e));
  timer.recheck();
  renderAll();
}

/** Fin automatique + check-in tous les 3 jours. */
async function examHousekeeping() {
  const today = timer.day;
  for (const ex of S.exams.filter((e) => e.status === "active")) {
    if (today > ex.end_day) { await endExam(ex, false); continue; }
    const since = diffDays(today, ex.last_checkin || ex.start_day);
    if (since >= CONFIG.EXAM_CHECKIN_DAYS) {
      const v = await modal({
        emoji: "🕵️", title: "Check-in Mode Imtihan",
        text: `${S.settings.name || "Yasser"}, wach mazal m3a daght d-l-imtihanat ? (Mode Imtihan htal ${fmtDayFr(ex.end_day)})`,
        dismissible: false,
        actions: [{ label: "Ah, mazal (baqi)", value: "baqi", cls: "ghost" }, { label: "La, salaw ✅", value: "done", cls: "primary" }],
      });
      if (v === "done") { await endExam({ ...ex }, true); continue; }
      const updated = {
        ...ex, baqi_count: (ex.baqi_count || 0) + 1, last_checkin: today,
        history: [...(ex.history || []), { at: new Date().toISOString(), type: "checkin_baqi" }],
      };
      await saveExam(updated);
      if (updated.baqi_count >= 2) {
        await modal({ emoji: "🚨", title: "Radar Anti-Kdoub", tone: "tough", text: pick("radar", vars()), actions: [{ label: "Fhemt… b sah 3ndi imtihanat", value: true, cls: "primary" }] });
      }
    }
  }
}

/* ================================================================ UI bindings */
function bindUI() {
  window.addEventListener("hashchange", route);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && S.gearOpen && $("#modal").classList.contains("hidden")) closeGear();
  });

  $("#theme-toggle").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  $("#btn-dismiss-hero").onclick = dismissIntroHero;

  // Menu ⚙️
  $("#btn-gear").onclick = () => openGear("stats");
  $("#btn-gear-mobile").onclick = () => openGear("stats");
  $("#streak-pill").onclick = () => openGear("stats");
  $("#gear-close").onclick = closeGear;
  $("#gear-modal").onclick = (e) => { if (e.target === $("#gear-modal")) closeGear(); };
  $("#gear-tabs").onclick = (e) => {
    const b = e.target.closest("button[data-gtab]");
    if (b) switchGearTab(b.dataset.gtab);
  };

  // 3 modes (YouTube / Mes Audios / Mode Spotify)
  $("#mode-tabs").onclick = (e) => {
    const b = e.target.closest("button[data-mode]");
    if (b) switchMode(b.dataset.mode);
  };

  // Mini-barre audio
  $("#audio-mini-toggle").onclick = () => audioPlayer.isPlaying() ? audioPlayer.pause() : audioPlayer.play();
  $("#audio-mini-open").onclick = () => { switchMode("audios"); if (S.route !== "today") location.hash = "#/"; };

  // Mes Audios
  $("#audio-upload").onchange = async (e) => {
    const files = e.target.files;
    if (!files?.length) return;
    try {
      const added = await addAudioFiles(files);
      await refreshAudios();
      toast(`🎵 ${added.length} audio(s) ajouté(s) localement !`);
      if (!audioPlayer.current && added.length) await audioPlayer.load(added[0].id, false);
      renderAudios();
    } catch (err) {
      console.error(err);
      toast("⚠️ Impossible d'enregistrer l'audio : " + err.message);
    }
    e.target.value = "";
  };
  $("#audio-prev").onclick = () => stepAudio(-1);
  $("#audio-next").onclick = () => stepAudio(1);

  // Mode Spotify / Podcast
  $("#btn-ext").onclick = () => toggleExternal();
  $("#btn-sp-reset").onclick = () => {
    timer.resetExternalChrono();
    renderLive();
    toast("↺ Affichage du chrono remis à 00:00 (ton total du jour est conservé)");
  };

  // Suggestions & À suivre
  $("#btn-reshuffle").onclick = () => { S.suggSalt++; renderSuggestions(); };
  $("#btn-upnext-all").onclick = () => { S.upNextExpanded = !S.upNextExpanded; renderUpNext(); };

  // Lien libre YouTube (vidéo OU playlist complète dans le player)
  $("#paste-form").onsubmit = (e) => {
    e.preventDefault();
    const ref = parseYouTubeUrl($("#paste-input").value);
    if (!ref) return toast("⚠️ Lien YouTube machi valide.");
    if (ref.type === "channel") {
      window.open(ref.url, "_blank", "noopener");
      return toast("📺 Lien dyal chaîne : khtar vidéo wla playlist temma, w lsaq l-lien dyalha hna.", 5000);
    }
    if (ref.type === "playlist") {
      playPlaylist(ref.id, "Playlist YouTube", null, ref.index || 0);
    } else if (ref.list && !ref.list.startsWith("RD")) {
      const knownPl = catalog.findPlaylist(ref.list);
      if (knownPl) {
        const ep = knownPl.videos.find((v) => v.id === ref.id);
        if (ep) playVideo(ep, knownPl);
        else playPlaylist(ref.list, knownPl.name, knownPl, ref.index || 0);
      } else {
        playPlaylist(ref.list, "Playlist YouTube", null, ref.index || 0);
      }
    } else {
      const known = catalog.findVideo(ref.id);
      playVideo(known?.video || { id: ref.id, title: "Vidéo YouTube" }, known?.source);
    }
    $("#paste-input").value = "";
  };

  // Délégation de clics globale
  document.addEventListener("click", async (e) => {
    const toggleSeen = e.target.closest("[data-toggle-seen]");
    if (toggleSeen) {
      e.stopPropagation();
      return toggleManualSeen(toggleSeen.dataset.toggleSeen);
    }
    const playVid = e.target.closest("[data-play-vid]");
    if (playVid) {
      const src = catalog.findSource(playVid.dataset.playSrc);
      const vid = src?.videos.find((v) => v.id === playVid.dataset.playVid) || { id: playVid.dataset.playVid, title: "" };
      return playVideo(vid, src);
    }
    const plIdx = e.target.closest("[data-pl-idx]");
    if (plIdx) {
      const idx = Number(plIdx.dataset.plIdx);
      player?.playVideoAt?.(idx);
      return;
    }
    const vc = e.target.closest(".vcard");
    if (vc) {
      const src = catalog.findSource(vc.dataset.source);
      const video = src?.videos.find((v) => v.id === vc.dataset.video) || { id: vc.dataset.video, title: "" };
      return playVideo(video, src);
    }
    const t = e.target.closest("[data-ext-source],[data-play-first],[data-play-list],[data-toggle],[data-del-custom],[data-proof],[data-play-audio],[data-del-audio]");
    if (!t) return;
    if (t.dataset.playAudio) {
      const id = t.dataset.playAudio;
      if (audioPlayer.current?.id === id) {
        audioPlayer.isPlaying() ? audioPlayer.pause() : audioPlayer.play();
      } else {
        await playLocalAudio(id);
      }
      return;
    }
    if (t.dataset.delAudio) {
      const id = t.dataset.delAudio;
      audioPlayer.clearIfCurrent(id);
      await deleteAudio(id);
      await refreshAudios();
      toast("🗑 Audio supprimé");
      return;
    }
    if (t.dataset.extSource) {
      const s = catalog.findSource(t.dataset.extSource);
      return s && setExternal(s, { open: true, start: true });
    }
    if (t.dataset.playFirst) {
      const s = catalog.findSource(t.dataset.playFirst);
      if (!s?.videos?.length) return;
      const seen = effectiveWatchedSet();
      const fresh = s.videos.find((v) => !seen.has(v.id)) || s.videos[0];
      return playVideo(fresh, s);
    }
    if (t.dataset.playList) {
      const s = catalog.findSource(t.dataset.playList);
      return s?.yt?.playlist_id && playPlaylist(s.yt.playlist_id, s.name, s);
    }
    if (t.dataset.toggle) {
      S.lib.open.has(t.dataset.toggle) ? S.lib.open.delete(t.dataset.toggle) : S.lib.open.add(t.dataset.toggle);
      return renderLibrary();
    }
    if (t.dataset.delCustom) {
      return store.deleteCustom(t.dataset.delCustom).then(refreshState).then(renderLibrary);
    }
    if (t.dataset.proof) {
      const ex = S.exams.find((x) => x.id === t.dataset.proof);
      if (!ex) return;
      const imgUrl = ex.proof_image ? await store.resolveProofImage(ex.proof_image) : null;
      return modal({
        emoji: "📎", title: "Preuve & historique",
        html: `<div class="modal-text left"><p><strong>${esc(ex.reason)}</strong></p>
          <p class="muted small" style="white-space:pre-wrap">${esc(ex.proof_text || "—")}</p>
          ${imgUrl ? `<img class="proof-img" src="${esc(imgUrl)}" alt="preuve" />` : ""}
          ${(ex.history || []).map((h) => `<div class="list-row"><span>${esc(h.type)}</span><span class="muted small">${new Date(h.at).toLocaleString("fr-FR")}${h.end_day ? " → " + h.end_day : ""}</span></div>`).join("")}</div>`,
      });
    }
  });

  // Bibliothèque : filtres
  $("#lib-search").oninput = (e) => { S.lib.q = e.target.value; renderLibrary(); };
  $("#lib-levels").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    S.lib.level = b.dataset.lvl === "all" ? "all" : Number(b.dataset.lvl);
    renderLibrary();
  };
  $("#lib-types").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    S.lib.type = b.dataset.type;
    renderLibrary();
  };
  $("#custom-form").onsubmit = async (e) => {
    e.preventDefault();
    const url = $("#c-url").value.trim();
    const ref = parseYouTubeUrl(url);
    const item = {
      id: uuid(),
      title: $("#c-title").value.trim(),
      url,
      level: Number($("#c-level").value),
      type: $("#c-type").value,
      platform: ref ? "youtube" : /spotify\.com/.test(url) ? "spotify" : "web",
      video_id: ref?.type === "video" ? ref.id : null,
      yt: ref?.type === "playlist" ? { kind: "playlist", playlist_id: ref.id } : (ref?.list ? { kind: "playlist", playlist_id: ref.list } : null),
      created_at: new Date().toISOString(),
    };
    await store.addCustom(item);
    await refreshState();
    e.target.reset();
    S.lib.type = "custom"; S.lib.level = "all";
    renderLibrary();
    toast("⭐ Zadt l-contenu dyalek !");
  };

  // Réglages (dans menu ⚙️)
  $("#settings-form").onsubmit = async (e) => {
    e.preventDefault();
    S.settings = { ...S.settings, name: $("#s-name").value.trim() || CONFIG.USER_NAME, start_hours: Number($("#s-start").value) || 0 };
    await store.saveSettings(S.settings);
    S.level = derived().lvl.level;
    renderAll();
    toast("✅ Enregistré");
  };
  $("#btn-export").onclick = exportData;
  $("#file-import").onchange = importData;
  $("#btn-signout").onclick = async () => { await store.signOut(); location.reload(); };
}

function route() {
  const h = location.hash.replace(/^#\/?/, "");
  // Compatibilité si on accède à #/historique ou #/reglages -> ouvre directement l'onglet ⚙️
  if (h === "historique" && timer) { openGear("history"); location.hash = "#/"; return; }
  if (h === "reglages" && timer) { openGear("settings"); location.hash = "#/"; return; }

  S.route = h === "bibliotheque" ? "library" : "today";
  $("#view-today").classList.toggle("hidden", S.route !== "today");
  $("#view-library").classList.toggle("hidden", S.route !== "library");
  $$("[data-route]").forEach((a) => a.classList.toggle("active", a.dataset.route === S.route));
  if (!timer) return;
  if (S.route === "library") renderLibrary();
}

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem("fi.theme", t);
  const btn = $("#theme-toggle");
  if (btn) btn.textContent = t === "dark" ? "🌙" : "☀️";
  document.querySelector('meta[name="theme-color"]').content = t === "dark" ? "#0d0e12" : "#f6f5f2";
}

/* ================================================================ export / import */
async function exportData() {
  const data = {
    version: 1,
    exported_at: new Date().toISOString(),
    settings: await store.getSettings(),
    sessions: await store.listAllSessions(),
    days: await store.listDays(),
    exams: await store.listExams(),
    custom: await store.listCustom(),
  };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `immersion-fr-${timer.day}.json`;
  a.click();
}

async function importData(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    const strip = ({ user_id, ...rest }) => rest; // eslint-disable-line no-unused-vars
    for (const s of data.sessions || []) {
      const row = strip(s);
      if (store.mode === "cloud") store.queueSessionLocally(row);
      else await store.upsertSession(row);
    }
    if (store.mode === "cloud") await store.flushPending();
    for (const d of data.days || []) await store.upsertDay(strip(d));
    for (const x of data.exams || []) await store.upsertExam(strip(x));
    const existing = new Set((await store.listCustom()).map((c) => c.id));
    for (const c of data.custom || []) if (!existing.has(c.id)) await store.addCustom(strip(c));
    if (data.settings) await store.saveSettings(strip(data.settings));
    await refreshState();
    await timer.sync();
    renderAll();
    toast("✅ Import réussi");
  } catch (err) {
    console.error(err);
    toast("⚠️ Import échoué : " + err.message);
  }
  e.target.value = "";
}

boot().catch((e) => {
  console.error(e);
  document.body.insertAdjacentHTML("afterbegin", `<p style="padding:1rem;color:#ff5d5d">Erreur au démarrage : ${esc(e.message)}</p>`);
});

// Accès debug depuis la console
window.__fi = { S, get timer() { return timer; }, get player() { return player; }, get audioPlayer() { return audioPlayer; }, store, catalog, isCloudConfigured, openGear, dismissIntroHero };
