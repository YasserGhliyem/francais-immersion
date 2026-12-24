// Couche de données : même interface en MODE LOCAL (localStorage) et MODE CLOUD (Supabase).
import { CONFIG } from "./config.js";

const LS_DB = "fi.db.v1";
const LS_PENDING = "fi.pending.v1";

const DEFAULT_SETTINGS = { name: CONFIG.USER_NAME, start_hours: 0 };

function readJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
const writeJSON = (key, v) => localStorage.setItem(key, JSON.stringify(v));

/* ------------------------------------------------------------------ LOCAL */
class LocalStore {
  constructor() {
    this.mode = "local";
    this.db = readJSON(LS_DB, null) || { sessions: {}, days: {}, exams: {}, custom: [], settings: { ...DEFAULT_SETTINGS } };
  }
  async init() { return true; }
  _save() { writeJSON(LS_DB, this.db); }
  async getUser() { return { email: "local" }; }

  async getSettings() { return { ...DEFAULT_SETTINGS, ...this.db.settings }; }
  async saveSettings(s) { this.db.settings = { ...this.db.settings, ...s }; this._save(); }

  async upsertSession(s) { this.db.sessions[s.id] = { ...s }; this._save(); }
  async listDayTotals() {
    const t = {};
    for (const s of Object.values(this.db.sessions)) t[s.day] = (t[s.day] || 0) + (s.seconds || 0);
    return t;
  }
  async listWatchedIds() {
    return new Set(Object.values(this.db.sessions).map((s) => s.content_id).filter(Boolean));
  }
  async listRecentSessions(limit = 30) {
    return Object.values(this.db.sessions)
      .filter((s) => s.seconds > 30)
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""))
      .slice(0, limit);
  }
  async listAllSessions() {
    return Object.values(this.db.sessions);
  }
  async uploadProofImage(dataUrl) { return dataUrl; }
  async resolveProofImage(ref) { return ref || null; }

  async listDays() { return Object.values(this.db.days); }
  async getDay(day) { return this.db.days[day] || null; }
  async upsertDay(row) { this.db.days[row.day] = { ...(this.db.days[row.day] || {}), ...row }; this._save(); }

  async listExams() { return Object.values(this.db.exams).sort((a, b) => (a.created_at || "").localeCompare(b.created_at || "")); }
  async upsertExam(e) { this.db.exams[e.id] = { ...e }; this._save(); }

  async listCustom() { return this.db.custom.slice(); }
  async addCustom(item) { this.db.custom.push(item); this._save(); }
  async deleteCustom(id) { this.db.custom = this.db.custom.filter((c) => c.id !== id); this._save(); }

  async flushPending() { return true; }
  exportAll() { return JSON.parse(JSON.stringify(this.db)); }
  importAll(data) { this.db = data; this._save(); }
}

function normalizeSupabaseUrl(raw) {
  return String(raw || "").trim().replace(/\/rest\/v1\/?$/i, "").replace(/\/+$/, "");
}

/* ------------------------------------------------------------------ CLOUD */
class CloudStore {
  constructor() {
    this.mode = "cloud";
    this.sb = null;
    this.user = null;
    this.online = true;
  }

  async init() {
    const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
    // @supabase/supabase-js v2 gère nativement les nouvelles clés sb_publishable_...
    // (envoie apikey: sb_publishable_... et Authorization: Bearer <user_jwt> après connexion).
    this.sb = createClient(normalizeSupabaseUrl(CONFIG.SUPABASE_URL), CONFIG.SUPABASE_ANON_KEY.trim(), {
      auth: { persistSession: true, autoRefreshToken: true },
    });
    const { data } = await this.sb.auth.getSession();
    this.user = data.session?.user || null;
    return !!this.user;
  }
  async signIn(email, password) {
    const { data, error } = await this.sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
    this.user = data.user;
  }
  async signOut() { await this.sb.auth.signOut(); this.user = null; }
  async getUser() { return this.user; }

  _check({ data, error }) {
    if (error) { this.online = false; throw error; }
    this.online = true;
    return data;
  }
  _uid() { return this.user.id; }

  async getSettings() {
    const data = this._check(await this.sb.from("user_settings").select("*").maybeSingle());
    return { ...DEFAULT_SETTINGS, ...(data || {}) };
  }
  async saveSettings(s) {
    const row = { user_id: this._uid(), name: s.name, start_hours: s.start_hours ?? 0 };
    this._check(await this.sb.from("user_settings").upsert(row));
  }

  // Les sessions passent d'abord par une file locale : rien ne se perd si le réseau tombe
  // ou si l'onglet est fermé avant la synchro.
  async upsertSession(s) {
    const pending = readJSON(LS_PENDING, {});
    pending[s.id] = s;
    writeJSON(LS_PENDING, pending);
    await this.flushPending();
  }
  queueSessionLocally(s) {
    const pending = readJSON(LS_PENDING, {});
    pending[s.id] = s;
    writeJSON(LS_PENDING, pending);
  }
  async flushPending() {
    const pending = readJSON(LS_PENDING, {});
    const rows = Object.values(pending).map((s) => ({ ...s, user_id: this._uid() }));
    if (!rows.length) return true;
    try {
      this._check(await this.sb.from("sessions").upsert(rows));
      const after = readJSON(LS_PENDING, {});
      for (const r of rows) if (after[r.id] && after[r.id].seconds <= r.seconds) delete after[r.id];
      writeJSON(LS_PENDING, after);
      return true;
    } catch (e) {
      console.warn("sync différée", e);
      return false;
    }
  }
  async listDayTotals() {
    const data = this._check(await this.sb.from("day_totals").select("day,seconds"));
    const t = {};
    for (const r of data) t[r.day] = Number(r.seconds) || 0;
    // Ajoute ce qui est encore en file d'attente locale (pas encore synchronisé)
    const pending = readJSON(LS_PENDING, {});
    if (Object.keys(pending).length) {
      const ids = Object.keys(pending);
      const remote = this._check(await this.sb.from("sessions").select("id,seconds").in("id", ids));
      const remoteMap = Object.fromEntries(remote.map((r) => [r.id, r.seconds]));
      for (const s of Object.values(pending)) {
        const extra = s.seconds - (remoteMap[s.id] || 0);
        if (extra > 0) t[s.day] = (t[s.day] || 0) + extra;
      }
    }
    return t;
  }
  async listWatchedIds() {
    const data = this._check(
      await this.sb.from("sessions").select("content_id").not("content_id", "is", null)
        .order("updated_at", { ascending: false }).limit(2000)
    );
    return new Set(data.map((r) => r.content_id));
  }
  async listRecentSessions(limit = 30) {
    return this._check(
      await this.sb.from("sessions").select("*").gt("seconds", 30)
        .order("updated_at", { ascending: false }).limit(limit)
    );
  }
  async listAllSessions() {
    const all = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const batch = this._check(
        await this.sb.from("sessions").select("*")
          .order("updated_at", { ascending: false }).range(from, from + pageSize - 1)
      );
      all.push(...batch);
      if (batch.length < pageSize) break;
    }
    return all;
  }
  async uploadProofImage(dataUrl, examId) {
    if (!dataUrl || !dataUrl.startsWith("data:")) return dataUrl;
    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const path = `${this._uid()}/${examId}-${Date.now()}.jpg`;
      const { error } = await this.sb.storage
        .from("exam-proofs")
        .upload(path, blob, { contentType: "image/jpeg", upsert: true });
      if (error) throw error;
      return `storage:exam-proofs/${path}`;
    } catch (e) {
      console.warn("Storage upload fallback to inline base64:", e);
      return dataUrl;
    }
  }
  async resolveProofImage(ref) {
    if (!ref) return null;
    if (!ref.startsWith("storage:")) return ref;
    const rest = ref.slice("storage:".length);
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const bucket = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    try {
      const { data, error } = await this.sb.storage.from(bucket).createSignedUrl(path, 300);
      if (error) throw error;
      return data?.signedUrl || null;
    } catch (e) {
      console.warn("Signed URL error:", e);
      return null;
    }
  }

  async listDays() { return this._check(await this.sb.from("days").select("*")); }
  async getDay(day) { return this._check(await this.sb.from("days").select("*").eq("day", day).maybeSingle()); }
  async upsertDay(row) {
    this._check(await this.sb.from("days").upsert({ ...row, user_id: this._uid() }, { onConflict: "user_id,day" }));
  }

  async listExams() { return this._check(await this.sb.from("exam_periods").select("*").order("created_at")); }
  async upsertExam(e) { this._check(await this.sb.from("exam_periods").upsert({ ...e, user_id: this._uid() })); }

  async listCustom() { return this._check(await this.sb.from("custom_content").select("*").order("created_at")); }
  async addCustom(item) { this._check(await this.sb.from("custom_content").insert({ ...item, user_id: this._uid() })); }
  async deleteCustom(id) { this._check(await this.sb.from("custom_content").delete().eq("id", id)); }
}

export const isCloudConfigured = () => !!(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY);
export function createStore() {
  return isCloudConfigured() ? new CloudStore() : new LocalStore();
}
