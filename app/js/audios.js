// "Mes Audios" : stockage local IndexedDB (MP3, M4A, WAV, OGG...) + lecteur HTML5
// + Media Session API pour continuer la lecture écran éteint sur téléphone.
import { uuid } from "./time.js";

const DB_NAME = "immersion-fr-audios";
const STORE_NAME = "tracks";
const DB_VERSION = 1;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function probeDuration(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("audio");
    a.preload = "metadata";
    const done = (dur) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0);
    };
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 4000);
    a.src = url;
  });
}

function cleanName(filename) {
  return (filename || "Audio").replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim() || "Audio";
}

export async function listAudios() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => {
      const items = (req.result || [])
        .map(({ id, name, mime, size, duration, addedAt }) => ({ id, name, mime, size, duration, addedAt }))
        .sort((a, b) => (a.addedAt || "").localeCompare(b.addedAt || ""));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getAudioTrack(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function addAudioFiles(fileList) {
  const files = [...(fileList || [])].filter((f) => f && f.size > 0);
  if (!files.length) return [];
  const records = [];
  for (const file of files) {
    const duration = await probeDuration(file);
    records.push({
      id: uuid(),
      name: cleanName(file.name),
      mime: file.type || "audio/mpeg",
      size: file.size,
      duration,
      addedAt: new Date().toISOString(),
      blob: file,
    });
  }
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const st = tx.objectStore(STORE_NAME);
    for (const r of records) st.put(r);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return records.map(({ blob, ...meta }) => meta); // eslint-disable-line no-unused-vars
}

export async function deleteAudio(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function fmtSize(bytes) {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

/** Lecteur HTML5 persistant relié au timer et à Media Session API (lecture écran éteint). */
export class LocalAudioPlayer {
  constructor(audioEl, { onPlay, onPause, onTimeUpdate, onEnded, onPrev, onNext } = {}) {
    this.el = audioEl;
    this.cb = { onPlay, onPause, onTimeUpdate, onEnded, onPrev, onNext };
    this.current = null; // { id, name, duration }
    this.objectUrl = null;
    this._bind();
  }

  _bind() {
    this.el.addEventListener("play", () => {
      this._updateMediaSessionState("playing");
      this.cb.onPlay?.(this.current);
    });
    this.el.addEventListener("pause", () => {
      this._updateMediaSessionState("paused");
      this.cb.onPause?.(this.current);
    });
    this.el.addEventListener("ended", () => {
      this._updateMediaSessionState("paused");
      this.cb.onEnded?.(this.current);
    });
    this.el.addEventListener("timeupdate", () => {
      this._updatePositionState();
      this.cb.onTimeUpdate?.(this.el.currentTime, this.el.duration);
    });
    this.el.addEventListener("loadedmetadata", () => this._updatePositionState());

    if ("mediaSession" in navigator) {
      const ms = navigator.mediaSession;
      const safe = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* unsupported */ } };
      safe("play", () => this.play());
      safe("pause", () => this.pause());
      safe("previoustrack", () => this.cb.onPrev?.());
      safe("nexttrack", () => this.cb.onNext?.());
      safe("seekbackward", (d) => { this.el.currentTime = Math.max(0, this.el.currentTime - (d?.seekOffset || 10)); });
      safe("seekforward", (d) => {
        const dur = Number.isFinite(this.el.duration) ? this.el.duration : this.el.currentTime + 10;
        this.el.currentTime = Math.min(dur, this.el.currentTime + (d?.seekOffset || 10));
      });
      safe("seekto", (d) => {
        if (d && Number.isFinite(d.seekTime)) this.el.currentTime = d.seekTime;
      });
    }
  }

  async load(id, autoplay = true) {
    const track = await getAudioTrack(id);
    if (!track || !track.blob) return false;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = URL.createObjectURL(track.blob);
    this.current = { id: track.id, name: track.name, duration: track.duration };
    this.el.src = this.objectUrl;
    this.el.load();
    this._updateMediaMetadata(track);
    if (autoplay) {
      try { await this.el.play(); } catch (e) { console.warn("audio play:", e); }
    }
    return true;
  }

  async play() {
    if (!this.current) return;
    try { await this.el.play(); } catch (e) { console.warn("audio play:", e); }
  }

  pause() {
    try { this.el.pause(); } catch { /* */ }
  }

  clearIfCurrent(id) {
    if (this.current?.id !== id) return;
    this.pause();
    this.el.removeAttribute("src");
    this.el.load();
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
    this.current = null;
    this._updateMediaSessionState("none");
  }

  isPlaying() { return !this.el.paused && !this.el.ended && !!this.el.currentSrc; }

  _updateMediaMetadata(track) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    const base = new URL(".", location.href).href;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.name,
      artist: "Immersion FR — Mes Audios",
      album: "Comprehensible Input",
      artwork: [
        { src: base + "icons/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: base + "icons/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    });
  }

  _updateMediaSessionState(state) {
    if ("mediaSession" in navigator) {
      try { navigator.mediaSession.playbackState = state; } catch { /* */ }
    }
  }

  _updatePositionState() {
    if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
    const dur = this.el.duration;
    if (!Number.isFinite(dur) || dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.el.playbackRate || 1,
        position: Math.min(this.el.currentTime || 0, dur),
      });
    } catch { /* */ }
  }
}
