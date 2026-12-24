// Moteur du compteur : horloge réelle Date.now() (fiable écran éteint), cumul multi-appareils,
// sauvegarde toutes les 30 s, règles 30 / 45 / +5 min.
import { CONFIG } from "./config.js";
import { logicalDay, uuid } from "./time.js";

const LS_LIVE = "fi.live.v1";
const DEVICE = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) ? "mobile" : "pc";

export class ImmersionTimer {
  /**
   * @param store  couche de données
   * @param opts.getRules () => ({ goalMin, graceUsed })   règles du jour (joker / imtihan / grâce)
   * @param opts.onTick   (timer) => void                  appelé chaque seconde (et sur events audio)
   * @param opts.onEvent  (name, payload) => void           validated | limit | final_lock | locked | synced | dayroll
   */
  constructor(store, { getRules, onTick, onEvent }) {
    this.store = store;
    this.getRules = getRules;
    this.onTick = onTick || (() => {});
    this.onEvent = onEvent || (() => {});
    this.day = logicalDay();
    this.session = this._newSession();
    this.othersSec = 0;
    this.totals = {};
    this.running = false;
    this.source = null; // "youtube" | "audio" | "external"
    // Ancre Date.now() pour un décompte 100 % exact même écran éteint / onglet throttlé
    this.runStartWall = null;
    this.runBaseSec = 0;
    // Chrono dédié pour la session Spotify / Podcast en cours
    this.extRunAccumSec = 0;
    this.extRunStartWall = null;

    this.lastSync = 0;
    this.lastPersist = 0;
    this.syncing = false;
    this.syncOk = true;
    this.validatedFired = false;
  }

  _newSession(content = null) {
    return {
      id: uuid(),
      day: this.day,
      device: DEVICE,
      seconds: 0,
      content_id: content?.id || null,
      content_title: content?.title || null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  }

  /** Restaure l'état après fermeture / rechargement. Retourne une récupération éventuelle. */
  async init() {
    let recovery = null;
    const live = readLive();
    if (live?.session) {
      if (live.session.seconds > 0) await this._saveSnapshot(live.session);
      if (live.day === this.day) {
        this.session = { ...live.session };
        if (live.running && (live.source === "external" || live.source === "audio")) {
          const since = live.lastSeen || live.runStartWall;
          const gapMs = since ? Date.now() - since : 0;
          if (gapMs > 10_000) {
            recovery = { gapMs, source: live.source, content_title: live.session.content_title };
          }
        }
      }
    }
    this.persistLive();
    await this.sync();
    this.validatedFired = this.totalSec() >= this.goalSec();

    this._interval = setInterval(() => this._tick(), 1000);
    document.addEventListener("visibilitychange", () => this._onVisibility());
    window.addEventListener("pagehide", () => this._emergencySave());
    window.addEventListener("beforeunload", () => this._emergencySave());
    return recovery;
  }

  /* ------------------------------------------------------------ getters */
  goalSec() { return this.getRules().goalMin * 60; }
  limitSec() { return (CONFIG.LIMIT_MIN + (this.getRules().graceUsed ? CONFIG.GRACE_MIN : 0)) * 60; }

  /** Calcule les secondes exactes de la session courante via Date.now(). */
  _currentSessionSec(now = Date.now()) {
    if (!this.running || this.runStartWall == null) return this.session.seconds;
    const elapsed = Math.max(0, (now - this.runStartWall) / 1000);
    const allowed = Math.max(0, this.limitSec() - this.othersSec);
    return Math.min(this.runBaseSec + elapsed, allowed);
  }

  totalSec(now = Date.now()) {
    return this.othersSec + this._currentSessionSec(now);
  }

  /** Chrono dédié Mode Spotify / Podcast (en secondes, basé sur Date.now()). */
  externalChronoSec(now = Date.now()) {
    if (this.running && this.source === "external" && this.extRunStartWall != null) {
      return this.extRunAccumSec + Math.max(0, (now - this.extRunStartWall) / 1000);
    }
    return this.extRunAccumSec;
  }

  resetExternalChrono() {
    this.extRunAccumSec = 0;
    this.extRunStartWall = this.running && this.source === "external" ? Date.now() : null;
  }

  isLocked() { return this.totalSec() >= this.limitSec() - 0.5; }
  isFinalLocked() { return this.getRules().graceUsed && this.isLocked(); }

  /* ------------------------------------------------------------ contrôle */
  _commitWall(now = Date.now()) {
    if (!this.running || this.runStartWall == null) return;
    this.session.seconds = this._currentSessionSec(now);
    this.runBaseSec = this.session.seconds;
    this.runStartWall = now;
    if (this.source === "external" && this.extRunStartWall != null) {
      this.extRunAccumSec += Math.max(0, (now - this.extRunStartWall) / 1000);
      this.extRunStartWall = now;
    }
  }

  setContent(content) {
    if (!content || this.session.content_id === content.id) return;
    const now = Date.now();
    this._commitWall(now);
    if (this.session.seconds >= 5) {
      const prevSec = Math.floor(this.session.seconds);
      this.othersSec += prevSec;
      this._saveSnapshot({ ...this.session, seconds: prevSec });
      this.session = this._newSession(content);
      this.runBaseSec = 0;
      if (this.running) this.runStartWall = now;
    } else {
      this.session.content_id = content.id;
      this.session.content_title = content.title;
    }
    this.persistLive();
  }

  start(source) {
    if (this.isLocked()) {
      this.onEvent(this.isFinalLocked() ? "final_lock" : "locked");
      return false;
    }
    const now = Date.now();
    if (this.running && this.source !== source) this._commitWall(now);
    this.running = true;
    this.source = source;
    this.runBaseSec = this.session.seconds;
    this.runStartWall = now;
    if (source === "external") {
      this.extRunStartWall = now;
    } else {
      this.extRunStartWall = null;
    }
    this.persistLive();
    this.onTick(this);
    return true;
  }

  pause() {
    if (!this.running) return;
    this._commitWall();
    this.running = false;
    this.runStartWall = null;
    this.extRunStartWall = null;
    this.persistLive();
    this.sync();
    this.onTick(this);
  }

  addSeconds(sec) {
    const now = Date.now();
    if (this.running) this._commitWall(now);
    const allowed = Math.max(0, this.limitSec() - this.othersSec);
    this.session.seconds = Math.min(this.session.seconds + Math.max(0, sec), allowed);
    this.runBaseSec = this.session.seconds;
    if (this.running) this.runStartWall = now;
    this.persistLive();
    this._checkThresholds();
    this.onTick(this);
  }

  /** Appelable à tout moment (ex: timeupdate audio écran éteint) pour appliquer la limite immédiatement. */
  checkNow() {
    if (!this.running) return;
    const now = Date.now();
    const today = logicalDay();
    if (today !== this.day) {
      this._rollDay(today);
      return;
    }
    this.session.seconds = this._currentSessionSec(now);
    this._checkThresholds();
  }

  /* ------------------------------------------------------------ boucle */
  _tick() {
    const now = Date.now();
    const today = logicalDay();
    if (today !== this.day) this._rollDay(today);

    if (this.running && this.runStartWall != null) {
      this.session.seconds = this._currentSessionSec(now);
    }
    this._checkThresholds();

    if (now - this.lastPersist > 5000) this.persistLive();
    const syncEvery = (this.running ? CONFIG.SYNC_INTERVAL_SEC : 60) * 1000;
    if (now - this.lastSync > syncEvery) this.sync();
    this.onTick(this);
  }

  _checkThresholds() {
    const total = this.totalSec();
    if (!this.validatedFired && total >= this.goalSec()) {
      this.validatedFired = true;
      this.onEvent("validated");
    }
    if (this.running && total >= this.limitSec() - 0.5) {
      this._commitWall();
      this.running = false;
      this.runStartWall = null;
      this.extRunStartWall = null;
      this.persistLive();
      this.sync();
      this.onEvent(this.getRules().graceUsed ? "final_lock" : "limit");
    }
  }

  /** Re-vérifie l'objectif quand les règles changent (joker activé, grâce, etc.). */
  recheck() {
    this.validatedFired = this.validatedFired && this.totalSec() >= this.goalSec();
    this._checkThresholds();
    this.onTick(this);
  }

  _rollDay(today) {
    const wasRunning = this.running;
    const prevSource = this.source;
    const now = Date.now();
    this._commitWall(now);
    this._saveSnapshot({ ...this.session, seconds: Math.floor(this.session.seconds) });
    const content = { id: this.session.content_id, title: this.session.content_title };
    this.day = today;
    this.session = this._newSession(content.id ? content : null);
    this.othersSec = 0;
    this.runBaseSec = 0;
    this.runStartWall = wasRunning ? now : null;
    this.extRunAccumSec = 0;
    this.extRunStartWall = wasRunning && prevSource === "external" ? now : null;
    this.validatedFired = false;
    this.running = wasRunning;
    this.persistLive();
    this.onEvent("dayroll");
    this.sync();
  }

  _onVisibility() {
    if (document.hidden) {
      if (this.running) this.session.seconds = this._currentSessionSec();
      this.persistLive();
      this._emergencySave();
      return;
    }
    // Au retour (écran rallumé / retour depuis Spotify), Date.now() rattrape exactement le temps écoulé
    const today = logicalDay();
    if (today !== this.day) this._rollDay(today);
    if (this.running) {
      this.session.seconds = this._currentSessionSec();
      this._checkThresholds();
    }
    this.onTick(this);
    this.sync();
  }

  /* ------------------------------------------------------------ persistance */
  persistLive() {
    this.lastPersist = Date.now();
    const curSec = Math.floor(this._currentSessionSec());
    try {
      localStorage.setItem(LS_LIVE, JSON.stringify({
        day: this.day,
        session: { ...this.session, seconds: curSec },
        running: this.running,
        source: this.source,
        runStartWall: this.runStartWall,
        lastSeen: Date.now(),
      }));
    } catch { /* quota */ }
  }

  _snapshot() {
    return {
      ...this.session,
      seconds: Math.floor(this._currentSessionSec()),
      updated_at: new Date().toISOString(),
    };
  }

  async _saveSnapshot(s) {
    try { await this.store.upsertSession({ ...s, updated_at: new Date().toISOString() }); } catch (e) { console.warn(e); }
  }

  _emergencySave() {
    const s = this._snapshot();
    if (s.seconds <= 0) return;
    if (this.store.mode === "cloud") {
      this.store.queueSessionLocally(s);
      this.store.flushPending();
    } else {
      this.store.upsertSession(s);
    }
    this.persistLive();
  }

  async sync() {
    if (this.syncing) return;
    this.syncing = true;
    this.lastSync = Date.now();
    try {
      const s = this._snapshot();
      if (s.seconds > 0) await this.store.upsertSession(s);
      const totals = await this.store.listDayTotals();
      const dayTotal = totals[this.day] || 0;
      const sameSession = this.session.id === s.id;
      this.othersSec = Math.max(0, dayTotal - (sameSession && s.seconds > 0 ? s.seconds : 0));
      this.totals = totals;
      this.syncOk = this.store.mode === "local" || this.store.online;
      this.onEvent("synced", totals);
    } catch (e) {
      console.warn("sync", e);
      this.syncOk = false;
    } finally {
      this.syncing = false;
    }
  }
}

function readLive() {
  try { return JSON.parse(localStorage.getItem(LS_LIVE) || "null"); } catch { return null; }
}
