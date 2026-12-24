// Catalogue (Google Sheet importé) + suggestions du jour + niveaux.
import { seededRandom, shuffle } from "./time.js";

export const LEVELS = [
  { level: 1, min: 0 }, { level: 2, min: 50 }, { level: 3, min: 150 }, { level: 4, min: 300 },
  { level: 5, min: 600 }, { level: 6, min: 1000 }, { level: 7, min: 1500 },
];

export function levelInfo(hours) {
  let idx = 0;
  for (let i = 0; i < LEVELS.length; i++) if (hours >= LEVELS[i].min) idx = i;
  const cur = LEVELS[idx];
  const next = LEVELS[idx + 1] || null;
  const progress = next ? (hours - cur.min) / (next.min - cur.min) : 1;
  return { level: cur.level, min: cur.min, next, progress: Math.min(1, Math.max(0, progress)), hoursToNext: next ? next.min - hours : 0 };
}

export const thumb = (videoId) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
export const ytWatchUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId}`;

export class Catalog {
  constructor() {
    this.sources = [];
    this.custom = [];
    this.generatedAt = null;
    this.sheetUrl = null;
  }

  async load() {
    const res = await fetch("data/catalog.json", { cache: "no-cache" });
    const data = await res.json();
    this.sources = data.sources || [];
    this.generatedAt = data.generated_at;
    this.sheetUrl = data.sheet_url;
    return this;
  }

  setCustom(items) { this.custom = items || []; }

  /** Toutes les sources (Sheet + contenu perso). */
  all() {
    const custom = this.custom.map((c) => ({
      id: "custom-" + c.id,
      custom_id: c.id,
      name: c.title,
      level: Number(c.level) || 1,
      url: c.url,
      platform: c.platform || "web",
      type: c.type || "video",
      category: "Mon contenu",
      region: "",
      notes: c.notes || "",
      other_links: [],
      yt: c.yt || null,
      videos: c.video_id ? [{ id: c.video_id, title: c.title, published: "" }] : [],
      isCustom: true,
    }));
    return this.sources.concat(custom);
  }

  findSource(id) { return this.all().find((s) => s.id === id); }

  findPlaylist(playlistId) {
    return this.all().find((s) => s.yt?.playlist_id === playlistId) || null;
  }

  findVideo(videoId) {
    // Priorise les playlists ordonnées (ex: French Happens) pour conserver l'ordre des épisodes
    const all = this.all();
    for (const s of all) {
      if (!s.ordered) continue;
      const v = s.videos?.find((x) => x.id === videoId);
      if (v) return { video: v, source: s };
    }
    for (const s of all) {
      const v = s.videos?.find((x) => x.id === videoId);
      if (v) return { video: v, source: s };
    }
    return null;
  }

  /** Prochain épisode d'une source/playlist ordonnée (ou premier non vu). */
  nextInSource(source, currentVideoId, watched = new Set()) {
    const vids = source?.videos || [];
    if (!vids.length) return [];
    const idx = currentVideoId ? vids.findIndex((v) => v.id === currentVideoId) : -1;
    if (idx >= 0) {
      const after = vids.slice(idx + 1);
      if (after.length) return after;
    }
    return vids.filter((v) => v.id !== currentVideoId && !watched.has(v.id));
  }

  /** Vidéos jouables suggérées pour un niveau, stables pour la journée (même seed sur tous les appareils). */
  suggestions({ level, watched = new Set(), day, salt = 0, count = 6 }) {
    const rand = seededRandom(`${day}#${salt}`);
    const picks = [];
    const usedSources = new Set();
    const tryLevel = (lv) => {
      const sources = shuffle(this.all().filter((s) => s.level === lv && s.videos?.length), rand);
      for (const s of sources) {
        if (picks.length >= count) return;
        if (usedSources.has(s.id)) continue;
        const fresh = s.videos.filter((v) => !watched.has(v.id));
        if (!fresh.length) continue;
        const v = fresh[Math.floor(rand() * fresh.length)];
        picks.push({ video: v, source: s });
        usedSources.add(s.id);
      }
    };
    tryLevel(level);
    for (let d = 1; picks.length < count && d < 7; d++) {
      if (level - d >= 1) tryLevel(level - d);
      if (picks.length < count && level + d <= 7 && d === 1) tryLevel(level + 1);
    }
    return picks;
  }

  /** Podcast / contenu externe du jour (Spotify, Apple, sites…). */
  podcastOfTheDay({ level, day, salt = 0 }) {
    const rand = seededRandom(`${day}#pod#${salt}`);
    for (let lv = level; lv >= 1; lv--) {
      const pods = this.all().filter((s) => s.level === lv && s.type === "podcast" && s.url);
      if (pods.length) return pods[Math.floor(rand() * pods.length)];
    }
    // Si aucun podcast au niveau actuel (ex: Level 1), prend le premier niveau supérieur dispo (Level 2)
    for (let lv = level + 1; lv <= 7; lv++) {
      const pods = this.all().filter((s) => s.level === lv && s.type === "podcast" && s.url);
      if (pods.length) return pods[Math.floor(rand() * pods.length)];
    }
    return null;
  }
}
