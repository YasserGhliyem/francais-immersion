// Player YouTube (IFrame API) sur https://www.youtube.com (compatible YouTube Premium sans pubs).
// Play => le compteur démarre, Pause => il s'arrête. Supporte vidéos simples et playlists complètes.
let apiPromise = null;

function loadApi() {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    if (window.YT?.Player) return resolve(window.YT);
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(window.YT); };
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.onerror = () => { apiPromise = null; reject(new Error("YouTube API inaccessible")); };
    document.head.appendChild(s);
  });
  return apiPromise;
}

export class YouTubePlayer {
  constructor(elementId, { onPlay, onPause, onEnded, onError, onReady } = {}) {
    this.elementId = elementId;
    this.cb = { onPlay, onPause, onEnded, onError, onReady };
    this.player = null;
    this.ready = null;
    this.current = null; // { type: "video"|"playlist", id, index? }
  }

  async _ensure(initial) {
    if (this.ready) return this.ready;
    this.ready = loadApi().then((YT) => new Promise((resolve) => {
      const vars = {
        rel: 0,
        modestbranding: 1,
        playsinline: 1,
        hl: "fr",
        cc_lang_pref: "fr",
        iv_load_policy: 3,
      };
      if (location.protocol.startsWith("http")) vars.origin = location.origin;
      const opts = {
        width: "100%",
        height: "100%",
        // Explicitly https://www.youtube.com (NOT youtube-nocookie.com) so YouTube Premium applies
        host: "https://www.youtube.com",
        playerVars: vars,
        events: {
          onReady: () => { this.cb.onReady?.(); resolve(this.player); },
          onStateChange: (e) => this._onState(e.data),
          onError: (e) => this.cb.onError?.(e.data),
        },
      };
      if (initial?.type === "playlist") {
        vars.listType = "playlist";
        vars.list = initial.id;
      } else if (initial?.type === "video") {
        opts.videoId = initial.id;
      }
      this.player = new YT.Player(this.elementId, opts);
    }));
    return this.ready;
  }

  _onState(state) {
    const S = window.YT.PlayerState;
    if (state === S.PLAYING) this.cb.onPlay?.();
    else if (state === S.PAUSED) this.cb.onPause?.();
    else if (state === S.ENDED) { this.cb.onPause?.(); this.cb.onEnded?.(); }
  }

  /** Charge une vidéo ou playlist. autoplay=false => simplement "cue" (pas de lecture). */
  async load(ref, autoplay = true) {
    const fresh = !this.ready;
    let p;
    try {
      p = await this._ensure(ref);
    } catch (e) {
      this.ready = null;
      this.current = ref;
      console.warn("YouTube player indisponible:", e?.message || e);
      return;
    }
    this.current = ref;
    if (fresh && !autoplay) return;
    if (ref.type === "playlist") {
      const plOpts = { list: ref.id, listType: "playlist", index: ref.index || 0 };
      autoplay ? p.loadPlaylist(plOpts) : p.cuePlaylist(plOpts);
    } else {
      autoplay ? p.loadVideoById(ref.id) : p.cueVideoById(ref.id);
    }
  }

  pause() { try { this.player?.pauseVideo(); } catch { /* not ready */ } }
  play() { try { this.player?.playVideo(); } catch { /* not ready */ } }
  nextVideo() { try { this.player?.nextVideo(); } catch { /* not ready */ } }
  playVideoAt(idx) { try { this.player?.playVideoAt(idx); } catch { /* not ready */ } }
  isPlaying() {
    try { return this.player?.getPlayerState() === window.YT.PlayerState.PLAYING; } catch { return false; }
  }
  currentVideoId() {
    try { return this.player?.getVideoData()?.video_id || (this.current?.type === "video" ? this.current.id : null); }
    catch { return this.current?.type === "video" ? this.current.id : null; }
  }
  currentTitle() {
    try { return this.player?.getVideoData()?.title || ""; } catch { return ""; }
  }
  getPlaylist() {
    try {
      const list = this.player?.getPlaylist();
      return Array.isArray(list) ? list : null;
    } catch { return null; }
  }
  getPlaylistIndex() {
    try {
      const idx = this.player?.getPlaylistIndex();
      return typeof idx === "number" && idx >= 0 ? idx : -1;
    } catch { return -1; }
  }
}

/** Analyse un lien YouTube collé par l'utilisateur (vidéo, playlist, vidéo+playlist, chaîne). */
export function parseYouTubeUrl(input) {
  const raw = (input || "").trim();
  if (/^[\w-]{11}$/.test(raw)) return { type: "video", id: raw };
  let u;
  try { u = new URL(raw.startsWith("http") ? raw : "https://" + raw); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, "");
  if (host === "youtu.be") {
    const id = u.pathname.slice(1, 12);
    const list = u.searchParams.get("list") || undefined;
    return /^[\w-]{11}$/.test(id) ? { type: "video", id, list } : null;
  }
  if (!host.endsWith("youtube.com") && !host.endsWith("youtube-nocookie.com")) return null;
  const v = u.searchParams.get("v");
  const list = u.searchParams.get("list") || undefined;
  const indexParam = Number(u.searchParams.get("index"));
  const index = Number.isFinite(indexParam) && indexParam > 0 ? indexParam - 1 : undefined;
  if (u.pathname.startsWith("/playlist") && list) return { type: "playlist", id: list };
  if (v && /^[\w-]{11}$/.test(v)) return { type: "video", id: v, list, index };
  const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
  if (m) return { type: "video", id: m[1], list };
  if (list) return { type: "playlist", id: list, index };
  if (/^\/(@|c\/|channel\/|user\/)/.test(u.pathname)) return { type: "channel", url: u.href };
  return null;
}
