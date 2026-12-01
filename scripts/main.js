/**
 * Radio Stations — a Foundry VTT module (v12 & v13).
 *
 * The GM creates radio stations (name, frequency, playlists, play order). Every station "broadcasts"
 * nonstop on a schedule derived from the synchronised server clock, so every client that tunes in hears
 * the same track at the same moment, without anyone having to keep the station "running".
 * Each user tunes in locally to whatever station they want; nothing is played through Foundry's shared
 * playlist playback, so players never affect each other.
 */

const MODULE_ID = "radio-stations";
const TAB = "radio";
const ICON = "fa-solid fa-radio";
const DRIFT_TOLERANCE = 3;          // seconds of drift tolerated before we re-seek
const RESYNC_INTERVAL = 15000;      // ms between drift checks
const DEFAULT_COLORS = ["#e8a33d", "#4fc3f7", "#81c784", "#e57373", "#ba68c8", "#ffd54f", "#4db6ac", "#f06292"];

const isV13 = () => (game.release?.generation ?? 12) >= 13;
const t = (key, data) => data ? game.i18n.format(`RADIO.${key}`, data) : game.i18n.localize(`RADIO.${key}`);
const serverNow = () => game.time?.serverTime ?? Date.now();

/** Global GM override: while paused, every station is frozen and nobody hears the radio. */
function pauseState() {
  const value = game.settings.get(MODULE_ID, "pause");
  return (value && typeof value === "object") ? value : { paused: false, since: 0 };
}
const isPaused = () => !!pauseState().paused;

/** The moment the broadcast schedule is evaluated at — frozen while the radio is paused. */
function broadcastNow() {
  const state = pauseState();
  return state.paused ? (state.since || serverNow()) : serverNow();
}

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
}

function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  seconds = Math.floor(seconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function fmtFreq(freq) {
  return Number(freq).toFixed(1);
}

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  return function() {
    seed |= 0;
    seed = (seed + 0x6D2B79F5) | 0;
    let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function userColor(user) {
  const c = user.color;
  return c?.css ?? (typeof c === "string" ? c : "#888888");
}

function debounce(fn, ms) {
  let id;
  return (...args) => {
    clearTimeout(id);
    id = setTimeout(() => fn(...args), ms);
  };
}

/* -------------------------------------------- */
/*  Station data                                */
/* -------------------------------------------- */

/**
 * @typedef {object} RadioTrack
 * @property {string} id
 * @property {string} playlist
 * @property {string} name
 * @property {string} path
 * @property {number} duration   Seconds
 *
 * @typedef {object} RadioStation
 * @property {string} id
 * @property {string} name
 * @property {number} frequency
 * @property {string[]} playlists
 * @property {"sequential"|"shuffle"} order
 * @property {boolean} hidden
 * @property {string} color
 * @property {number} epoch      Server timestamp (ms) at which the broadcast started
 * @property {RadioTrack[]} tracks
 */

/** @returns {RadioStation[]} */
function getStations() {
  const value = game.settings.get(MODULE_ID, "stations");
  return Array.isArray(value) ? value : [];
}

/** @returns {RadioStation|undefined} */
function getStation(id) {
  if (!id) return undefined;
  return getStations().find(s => s.id === id);
}

function canSee(station) {
  return !!station && (game.user.isGM || !station.hidden);
}

function visibleStations() {
  return getStations().filter(canSee).sort((a, b) => a.frequency - b.frequency);
}

async function setStations(stations) {
  return game.settings.set(MODULE_ID, "stations", stations);
}

/* -------------------------------------------- */
/*  Broadcast schedule                          */
/* -------------------------------------------- */

const orderCache = new Map();

function rawOrder(stationId, n, cycle) {
  const idx = Array.from({ length: n }, (_, i) => i);
  const rand = mulberry32(hashString(`${stationId}|${cycle}`));
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx;
}

/** The track order for one loop of the station. Shuffle gets a new deterministic mix every loop. */
function cycleOrder(station, cycle) {
  const n = station.tracks.length;
  if ((station.order !== "shuffle") || (n < 2)) return Array.from({ length: n }, (_, i) => i);
  const key = `${station.id}|${n}|${cycle}`;
  if (orderCache.has(key)) return orderCache.get(key);
  const order = rawOrder(station.id, n, cycle);
  // Avoid playing the same track twice in a row across the loop boundary
  if (n > 2) {
    const prevLast = rawOrder(station.id, n, cycle - 1).at(-1);
    if (order[0] === prevLast) [order[0], order[1]] = [order[1], order[0]];
  }
  if (orderCache.size > 200) orderCache.clear();
  orderCache.set(key, order);
  return order;
}

function totalDuration(station) {
  return (station.tracks ?? []).reduce((sum, tr) => sum + (tr.duration > 0 ? tr.duration : 0), 0);
}

/**
 * What a station is broadcasting at a given moment.
 * @returns {{track: RadioTrack, offset: number, remaining: number, cycle: number, position: number}|null}
 */
function nowPlaying(station, now = broadcastNow()) {
  if (!station?.tracks?.length) return null;
  const total = totalDuration(station);
  if (total <= 0) return null;
  const elapsed = Math.max(0, (now - (station.epoch ?? 0)) / 1000);
  const cycle = Math.floor(elapsed / total);
  let pos = elapsed - (cycle * total);
  const order = cycleOrder(station, cycle);
  for (let k = 0; k < order.length; k++) {
    const track = station.tracks[order[k]];
    const d = track.duration > 0 ? track.duration : 0;
    if ((pos < d) || (k === order.length - 1)) {
      const offset = Math.min(pos, d);
      return { track, offset, remaining: Math.max(0, d - offset), cycle, position: k };
    }
    pos -= d;
  }
  return null;
}

function upNext(station, np, now = broadcastNow()) {
  if (!np) return null;
  return nowPlaying(station, now + (np.remaining * 1000) + 5)?.track ?? null;
}

/* -------------------------------------------- */
/*  Track list building (GM)                    */
/* -------------------------------------------- */

const durationCache = new Map();

/** Read the duration of an audio file from its metadata. Resolves to 0 if it cannot be read. */
function probeDuration(src) {
  if (durationCache.has(src)) return Promise.resolve(durationCache.get(src));
  return new Promise(resolve => {
    const audio = new Audio();
    audio.preload = "metadata";
    audio.muted = true;
    let finished = false;
    const finish = d => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      audio.removeAttribute("src");
      try { audio.load(); } catch(e) { /* ignore */ }
      const value = (Number.isFinite(d) && (d > 0)) ? Math.round(d * 1000) / 1000 : 0;
      if (value) durationCache.set(src, value);
      resolve(value);
    };
    const timeout = setTimeout(() => finish(0), 30000);
    audio.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(audio.duration) && (audio.duration > 0)) return finish(audio.duration);
      // Some encoders (e.g. webm/ogg from recorders) report Infinity until the end is seeked
      audio.addEventListener("durationchange", () => {
        if (Number.isFinite(audio.duration) && (audio.duration > 0)) finish(audio.duration);
      });
      try { audio.currentTime = 1e7; } catch(e) { finish(0); }
    }, { once: true });
    audio.addEventListener("error", () => finish(0), { once: true });
    audio.src = src;
  });
}

function sortedSounds(playlist) {
  const sounds = playlist.sounds.contents.slice();
  if (playlist.sorting === "m") sounds.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
  else sounds.sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
  return sounds;
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Build a station's track list from its playlists, re-using known durations where possible.
 * @returns {Promise<{tracks: RadioTrack[], skipped: number}>}
 */
async function buildTracks(playlistIds, previous = []) {
  const known = new Map(previous.filter(tr => tr.duration > 0).map(tr => [tr.path, tr.duration]));
  const items = [];
  for (const pid of playlistIds) {
    const playlist = game.playlists.get(pid);
    if (!playlist) continue;
    for (const sound of sortedSounds(playlist)) {
      if (!sound.path) continue;
      items.push({ id: sound.id, playlist: pid, name: sound.name, path: sound.path, duration: 0 });
    }
  }
  await mapLimit(items, 4, async item => {
    item.duration = known.get(item.path) ?? await probeDuration(item.path);
  });
  const tracks = items.filter(it => it.duration > 0);
  return { tracks, skipped: items.length - tracks.length };
}

function isPrimaryGM() {
  if (!game.user.isGM) return false;
  const active = game.users.activeGM;
  return !active || active.isSelf || (active.id === game.user.id);
}

/**
 * Rebuild track lists of stations (all, or only those using the given playlist). Primary GM only.
 */
async function refreshStations({ playlistId = null, notify = false } = {}) {
  if (!isPrimaryGM()) return;
  const stations = foundry.utils.deepClone(getStations());
  let changed = false;
  for (const station of stations) {
    if (playlistId && !station.playlists.includes(playlistId)) continue;
    station.playlists = station.playlists.filter(id => game.playlists.has(id));
    const { tracks, skipped } = await buildTracks(station.playlists, station.tracks);
    if (JSON.stringify(tracks) !== JSON.stringify(station.tracks)) {
      station.tracks = tracks;
      changed = true;
    }
    if (notify) {
      ui.notifications.info(tracks.length ? t("Built", { name: station.name, count: tracks.length }) : t("BuiltEmpty", { name: station.name }));
      if (skipped) ui.notifications.warn(t("Skipped", { count: skipped }));
    }
  }
  if (changed) {
    // Merge into the latest data in case something changed while durations were being read
    const latest = foundry.utils.deepClone(getStations());
    for (const st of latest) {
      const updated = stations.find(s => s.id === st.id);
      if (updated) st.tracks = updated.tracks;
    }
    await setStations(latest);
  }
}

const pendingRefresh = new Set();
const flushRefresh = debounce(async () => {
  const ids = Array.from(pendingRefresh);
  pendingRefresh.clear();
  if (ids.includes("*")) return refreshStations();
  for (const id of ids) await refreshStations({ playlistId: id });
}, 1500);

function queueRefresh(playlistId) {
  if (!isPrimaryGM()) return;
  if (!playlistId) pendingRefresh.add("*");
  else if (getStations().some(s => s.playlists.includes(playlistId))) pendingRefresh.add(playlistId);
  else return;
  flushRefresh();
}

/* -------------------------------------------- */
/*  Local player                                */
/* -------------------------------------------- */

class RadioPlayer {
  /** @type {string|null} */
  stationId = null;

  /** @type {HTMLAudioElement|null} */
  audio = null;

  /** Identifies the scheduled slot currently loaded in the audio element */
  currentKey = null;

  /** Foundry's global music volume (the "Music" slider in the Playlists tab) */
  master = 1;

  #timer = null;
  #interval = null;
  #awaitingGesture = false;

  get station() {
    return getStation(this.stationId);
  }

  get inputVolume() {
    return Number(game.settings.get(MODULE_ID, "volume")) || 0;
  }

  volumeFor(input) {
    const helper = foundry.audio?.AudioHelper;
    const v = helper?.inputToVolume ? helper.inputToVolume(input) : (input * input);
    return Math.clamp ? Math.clamp(v * this.master, 0, 1) : Math.min(1, Math.max(0, v * this.master));
  }

  applyVolume(input = this.inputVolume) {
    if (this.audio) this.audio.volume = this.volumeFor(input);
  }

  /** Tune in to a station (or turn the radio off with null). */
  async tune(stationId, { persist = true } = {}) {
    if (stationId && (stationId === this.stationId) && this.audio) return;
    this.stationId = stationId || null;
    this.currentKey = null;
    if (persist) {
      const flag = game.user.getFlag(MODULE_ID, "station") ?? null;
      try {
        if (this.stationId && (flag !== this.stationId)) game.user.setFlag(MODULE_ID, "station", this.stationId);
        else if (!this.stationId && flag) game.user.unsetFlag(MODULE_ID, "station");
      } catch(err) {
        console.warn(`${MODULE_ID} | Could not store tuned station`, err);
      }
    }
    clearInterval(this.#interval);
    if (this.stationId) this.#interval = setInterval(() => this.sync(), RESYNC_INTERVAL);
    this.sync();
    renderRadio();
  }

  stopAudio() {
    if (this.audio) {
      const a = this.audio;
      this.audio = null;
      a.pause();
      a.removeAttribute("src");
      try { a.load(); } catch(e) { /* ignore */ }
    }
    this.currentKey = null;
  }

  /** Bring local playback in line with the broadcast schedule. */
  sync() {
    clearTimeout(this.#timer);
    const station = this.station;
    if (!station || !canSee(station) || isPaused()) return this.stopAudio();
    const np = nowPlaying(station);
    if (!np) return this.stopAudio();

    const key = `${station.id}|${np.cycle}|${np.position}|${np.track.path}`;
    if ((key !== this.currentKey) || !this.audio) this.#load(np, key);
    else if (this.audio.readyState >= 1 && !this.audio.paused) {
      const drift = Math.abs(this.audio.currentTime - np.offset);
      if (drift > DRIFT_TOLERANCE) {
        try { this.audio.currentTime = np.offset; } catch(e) { /* ignore */ }
      }
    }
    this.#timer = setTimeout(() => this.sync(), Math.max(250, (np.remaining * 1000) + 50));
  }

  #load(np, key) {
    this.stopAudio();
    const audio = new Audio();
    const requested = performance.now();
    audio.preload = "auto";
    audio.volume = this.volumeFor(this.inputVolume);
    this.audio = audio;
    this.currentKey = key;

    audio.addEventListener("loadedmetadata", () => {
      if (audio !== this.audio) return;
      const offset = np.offset + ((performance.now() - requested) / 1000);
      const max = Number.isFinite(audio.duration) ? audio.duration - 0.25 : offset;
      if (offset > 0.5) {
        try { audio.currentTime = Math.max(0, Math.min(offset, max)); } catch(e) { /* ignore */ }
      }
      this.#start(audio);
    }, { once: true });
    audio.addEventListener("ended", () => {
      if (audio === this.audio) this.sync();
    });
    audio.addEventListener("error", () => {
      if (audio !== this.audio) return;
      console.warn(`${MODULE_ID} | Could not play "${np.track.path}"`);
    });
    audio.src = np.track.path;
  }

  #start(audio) {
    const p = audio.play();
    if (!p?.catch) return;
    p.catch(err => {
      if (audio !== this.audio) return;
      if (err?.name === "NotAllowedError") this.#waitForGesture();
      else if (err?.name !== "AbortError") console.warn(`${MODULE_ID} |`, err);
    });
  }

  #waitForGesture() {
    if (this.#awaitingGesture) return;
    this.#awaitingGesture = true;
    ui.notifications?.info(t("ClickToStart"));
    const resume = () => {
      document.removeEventListener("pointerdown", resume, true);
      document.removeEventListener("keydown", resume, true);
      this.#awaitingGesture = false;
      this.currentKey = null;
      this.sync();
    };
    document.addEventListener("pointerdown", resume, true);
    document.addEventListener("keydown", resume, true);
  }
}

const player = new RadioPlayer();

/* -------------------------------------------- */
/*  Rendering                                   */
/* -------------------------------------------- */

function getContext() {
  const stations = visibleStations();
  const tuned = player.station;
  const tunedVisible = canSee(tuned) ? tuned : null;
  const freqs = stations.map(s => Number(s.frequency));
  const min = Math.floor(Math.min(87.5, ...freqs));
  const max = Math.ceil(Math.max(108, ...freqs));
  const pct = f => ((Number(f) - min) / (max - min)) * 100;
  const listeners = id => game.users.filter(u => u.active && (u.getFlag(MODULE_ID, "station") === id));
  const playlistName = id => game.playlists.get(id)?.name;

  return {
    isGM: game.user.isGM,
    volume: player.inputVolume,
    tuned: tunedVisible,
    tunedId: player.stationId,
    lostSignal: !!player.stationId && !tunedVisible,
    paused: isPaused(),
    dial: {
      min, max,
      ticks: Array.from({ length: max - min + 1 }, (_, i) => min + i).map(f => ({ f, pct: pct(f), major: f % 4 === 0 })),
      needle: tunedVisible ? pct(tunedVisible.frequency) : null
    },
    stations: stations.map(s => ({
      ...s,
      freq: fmtFreq(s.frequency),
      pct: pct(s.frequency),
      active: s.id === player.stationId,
      color: s.color || DEFAULT_COLORS[0],
      trackCount: s.tracks?.length ?? 0,
      total: fmtTime(totalDuration(s)),
      orderLabel: s.order === "shuffle" ? t("Shuffle") : t("Sequential"),
      playlistNames: s.playlists.map(playlistName).filter(Boolean).join(", "),
      listeners: listeners(s.id)
    }))
  };
}

function renderBody(ctx) {
  const tuned = ctx.tuned;
  const accent = tuned?.color || DEFAULT_COLORS[0];
  const freqLabel = tuned ? fmtFreq(tuned.frequency) : "--.-";
  const stationLabel = tuned ? esc(tuned.name) : (ctx.lostSignal ? t("NoSignal") : t("Off"));

  const ticks = ctx.dial.ticks.map(tk => `
    <span class="radio-tick ${tk.major ? "major" : ""}" style="left:${tk.pct}%">${tk.major ? `<em>${tk.f}</em>` : ""}</span>`).join("");
  const markers = ctx.stations.map(s => `
    <button type="button" class="radio-marker ${s.active ? "active" : ""}" style="left:${s.pct}%; --radio-accent:${esc(s.color)}"
      data-radio-action="tune" data-station-id="${s.id}" data-tooltip="${esc(s.freq)} — ${esc(s.name)}" aria-label="${esc(s.name)}"></button>`).join("");
  const needle = ctx.dial.needle === null ? "" : `<span class="radio-needle" style="left:${ctx.dial.needle}%"></span>`;

  const list = ctx.stations.length ? ctx.stations.map(s => {
    const people = s.listeners.map(u => `
      <img class="radio-listener" src="${esc(u.avatar || "icons/svg/mystery-man.svg")}" style="border-color:${esc(userColor(u))}"
        data-tooltip="${esc(u.name)}" alt="${esc(u.name)}">`).join("");
    const gm = ctx.isGM ? `
      <div class="radio-item-gm">
        <a data-radio-action="toggle-hidden" data-station-id="${s.id}" data-tooltip="${esc(t("ToggleVisible"))}"><i class="fa-solid ${s.hidden ? "fa-eye-slash" : "fa-eye"}"></i></a>
        <a data-radio-action="refresh" data-station-id="${s.id}" data-tooltip="${esc(t("Refresh"))}"><i class="fa-solid fa-rotate"></i></a>
        <a data-radio-action="edit" data-station-id="${s.id}" data-tooltip="${esc(t("Edit"))}"><i class="fa-solid fa-pen-to-square"></i></a>
        <a data-radio-action="delete" data-station-id="${s.id}" data-tooltip="${esc(t("Delete"))}"><i class="fa-solid fa-trash"></i></a>
      </div>` : "";
    return `
    <li class="radio-item ${s.active ? "active" : ""} ${s.hidden ? "is-hidden" : ""}" data-radio-action="tune" data-station-id="${s.id}" style="--radio-accent:${esc(s.color)}">
      <div class="radio-item-freq">${esc(s.freq)}<small>MHz</small></div>
      <div class="radio-item-body">
        <div class="radio-item-name">
          ${s.hidden ? `<i class="fa-solid fa-eye-slash" data-tooltip="${esc(t("Hidden"))}"></i>` : ""}
          <span>${esc(s.name)}</span>
          ${s.active ? `<span class="radio-live">${esc(t("TunedIn"))}</span>` : ""}
        </div>
        <div class="radio-item-track"><i class="fa-solid fa-music"></i> <span data-live="item-track" data-station-id="${s.id}"></span></div>
        <div class="radio-item-meta">
          <span>${esc(t("Tracks", { count: s.trackCount }))} · ${esc(s.total)} · ${esc(s.orderLabel)}</span>
          ${ctx.isGM && s.playlistNames ? `<span class="radio-item-playlists"><i class="fa-solid fa-list"></i> ${esc(s.playlistNames)}</span>` : ""}
        </div>
        ${people ? `<div class="radio-listeners">${people}</div>` : ""}
      </div>
      ${gm}
    </li>`;
  }).join("") : `<li class="radio-empty">${esc(ctx.isGM ? t("NoStationsGM") : t("NoStations"))}</li>`;

  const pauseBanner = ctx.paused ? `
      <div class="radio-pause-banner">
        <i class="fa-solid fa-circle-pause"></i>
        <span>${esc(ctx.isGM ? t("PausedGM") : t("PausedByGM"))}</span>
        ${ctx.isGM ? `<button type="button" data-radio-action="toggle-pause"><i class="fa-solid fa-play"></i> ${esc(t("Resume"))}</button>` : ""}
      </div>` : "";

  return `
  <div class="radio-stations-root ${ctx.paused ? "is-paused" : ""}">
    ${pauseBanner}
    <section class="radio-set" style="--radio-accent:${esc(accent)}">
      <div class="radio-display ${tuned ? "on" : "off"} ${ctx.paused ? "paused" : ""}">
        <div class="radio-display-top">
          <span class="radio-freq">${freqLabel}<small>MHz</small></span>
          <span class="radio-station-name">${stationLabel}</span>
        </div>
        <div class="radio-now">
          <span class="radio-now-label">${esc(t("NowPlaying"))}</span>
          <span class="radio-marquee"><span data-live="track"></span></span>
        </div>
        <div class="radio-progress"><span class="radio-progress-bar" data-live="bar"></span></div>
        <div class="radio-times">
          <span data-live="elapsed"></span>
          <span class="radio-next"><span data-live="next"></span></span>
          <span data-live="total"></span>
        </div>
      </div>
      <div class="radio-dial">
        <div class="radio-scale">${ticks}${markers}${needle}</div>
      </div>
      <div class="radio-controls">
        <button type="button" class="radio-btn" data-radio-action="seek-prev" data-tooltip="${esc(t("SeekPrev"))}" aria-label="${esc(t("SeekPrev"))}"><i class="fa-solid fa-backward-step"></i></button>
        <button type="button" class="radio-btn radio-power ${ctx.tunedId ? "on" : ""}" data-radio-action="off" data-tooltip="${esc(t("TurnOff"))}" aria-label="${esc(t("TurnOff"))}"><i class="fa-solid fa-power-off"></i></button>
        <button type="button" class="radio-btn" data-radio-action="seek-next" data-tooltip="${esc(t("SeekNext"))}" aria-label="${esc(t("SeekNext"))}"><i class="fa-solid fa-forward-step"></i></button>
        <label class="radio-volume" data-tooltip="${esc(t("Volume"))}">
          <i class="fa-solid fa-volume-high"></i>
          <input type="range" min="0" max="1" step="0.01" value="${ctx.volume}" data-radio-input="volume" aria-label="${esc(t("Volume"))}">
        </label>
      </div>
    </section>
    <ol class="radio-list">${list}</ol>
    ${ctx.isGM ? `
    <footer class="radio-footer">
      ${ctx.paused ? "" : `<button type="button" data-radio-action="toggle-pause"><i class="fa-solid fa-pause"></i> ${esc(t("Pause"))}</button>`}
      <button type="button" data-radio-action="create"><i class="fa-solid fa-tower-broadcast"></i> ${esc(t("Create"))}</button>
    </footer>` : ""}
  </div>`;
}

/** Update the live parts (current track, progress) without a full re-render. */
function tick() {
  const roots = document.querySelectorAll(".radio-stations-root");
  if (!roots.length) return;
  const now = broadcastNow();
  const cache = new Map();
  const np = id => {
    if (!cache.has(id)) {
      const st = getStation(id);
      cache.set(id, canSee(st) ? nowPlaying(st, now) : null);
    }
    return cache.get(id);
  };
  const set = (el, text) => { if (el && (el.textContent !== text)) el.textContent = text; };

  for (const root of roots) {
    const station = canSee(player.station) ? player.station : null;
    const cur = station ? np(station.id) : null;
    set(root.querySelector('[data-live="track"]'), cur ? cur.track.name : (station ? t("Silence") : "—"));
    set(root.querySelector('[data-live="elapsed"]'), cur ? fmtTime(cur.offset) : "");
    set(root.querySelector('[data-live="total"]'), cur ? fmtTime(cur.track.duration) : "");
    const next = station && cur ? upNext(station, cur, now) : null;
    set(root.querySelector('[data-live="next"]'), next ? `${t("Next")}: ${next.name}` : "");
    const bar = root.querySelector('[data-live="bar"]');
    if (bar) bar.style.width = cur && cur.track.duration ? `${(cur.offset / cur.track.duration) * 100}%` : "0%";
    for (const el of root.querySelectorAll('[data-live="item-track"]')) {
      const n = np(el.dataset.stationId);
      set(el, n ? n.track.name : t("Silence"));
    }
  }
}

/** Wire up interactions. Uses delegation on the persistent tab element so it is bound only once. */
function activateUI(root) {
  if (!root || root.dataset.radioBound) return;
  root.dataset.radioBound = "1";

  root.addEventListener("click", event => {
    const target = event.target.closest("[data-radio-action]");
    if (!target || !root.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
    const id = target.dataset.stationId;
    switch (target.dataset.radioAction) {
      case "tune": return player.tune(id);
      case "off": return player.tune(null);
      case "seek-prev": return seek(-1);
      case "seek-next": return seek(1);
      case "create": return openStationEditor(null);
      case "edit": return openStationEditor(getStation(id));
      case "delete": return deleteStation(id);
      case "toggle-hidden": return toggleHidden(id);
      case "refresh": return refreshOne(id);
      case "toggle-pause": return togglePause();
    }
  });

  root.addEventListener("input", event => {
    if (event.target.dataset?.radioInput === "volume") player.applyVolume(Number(event.target.value));
  });
  root.addEventListener("change", event => {
    if (event.target.dataset?.radioInput === "volume") game.settings.set(MODULE_ID, "volume", Number(event.target.value));
  });
}

function seek(direction) {
  const stations = visibleStations();
  if (!stations.length) return;
  const current = stations.findIndex(s => s.id === player.stationId);
  let index;
  if (current === -1) index = direction > 0 ? 0 : stations.length - 1;
  else index = (current + direction + stations.length) % stations.length;
  return player.tune(stations[index].id);
}

/* -------------------------------------------- */
/*  Sidebar tab — Foundry v13 (ApplicationV2)   */
/* -------------------------------------------- */

function defineV13Tab() {
  const { AbstractSidebarTab } = foundry.applications.sidebar;
  return class RadioSidebarTab extends AbstractSidebarTab {
    static tabName = TAB;

    static DEFAULT_OPTIONS = {
      classes: ["radio-stations"],
      window: {
        title: "RADIO.Title",
        icon: ICON
      }
    };

    async _prepareContext(options) {
      const context = await super._prepareContext(options);
      return Object.assign(context, getContext());
    }

    async _renderHTML(context, _options) {
      return renderBody(context);
    }

    _replaceHTML(result, content, _options) {
      content.innerHTML = result;
    }

    async _onRender(context, options) {
      await super._onRender(context, options);
      activateUI(this.element);
      tick();
    }

    _onActivate() {
      super._onActivate?.();
      this.render();
    }
  };
}

function registerV13Tab() {
  const Sidebar = foundry.applications.sidebar.Sidebar;
  const tabs = {};
  for (const [key, value] of Object.entries(Sidebar.TABS)) {
    if (key === "settings" && !(TAB in tabs)) tabs[TAB] = { tooltip: "RADIO.Title", icon: ICON };
    tabs[key] = value;
  }
  tabs[TAB] ??= { tooltip: "RADIO.Title", icon: ICON };
  Sidebar.TABS = tabs;
  CONFIG.ui[TAB] = defineV13Tab();
}

/* -------------------------------------------- */
/*  Sidebar tab — Foundry v12 (Application v1)  */
/* -------------------------------------------- */

const V12Tab = {
  tabName: TAB,
  get element() {
    return document.getElementById(TAB);
  },
  get active() {
    return this.element?.classList.contains("active") ?? false;
  },
  render() {
    const el = this.element;
    if (!el) return;
    el.innerHTML = renderBody(getContext());
    activateUI(el);
    tick();
  },
  activate() {
    ui.sidebar.activateTab(TAB);
  },
  renderPopout() {
    this.activate();
  }
};

function injectV12Tab(html) {
  const root = html instanceof HTMLElement ? html : html?.[0] ?? document.getElementById("sidebar");
  if (!root) return;
  const nav = root.querySelector("#sidebar-tabs") ?? root.querySelector("nav.tabs");
  if (nav && !nav.querySelector(`[data-tab="${TAB}"]`)) {
    const item = document.createElement("a");
    item.className = "item";
    item.dataset.tab = TAB;
    item.dataset.tooltip = t("Title");
    item.setAttribute("aria-label", t("Title"));
    item.setAttribute("role", "tab");
    item.innerHTML = `<i class="fas fa-radio"></i>`;
    const after = nav.querySelector('[data-tab="playlists"]');
    const before = nav.querySelector('[data-tab="compendium"]') ?? nav.querySelector(".collapse");
    if (after) after.after(item);
    else if (before) before.before(item);
    else nav.append(item);
  }
  if (!root.querySelector(`#${TAB}`)) {
    const section = document.createElement("section");
    section.id = TAB;
    section.className = "tab sidebar-tab radio-sidebar radio-stations directory flexcol";
    section.dataset.tab = TAB;
    const settings = root.querySelector("#settings");
    if (settings) settings.before(section);
    else root.append(section);
  }
  V12Tab.render();
}

function onV12ChangeTab(app) {
  const section = document.getElementById(TAB);
  if (!section) return;
  const isRadio = (app === V12Tab) || (app?.tabName === TAB) || (ui.sidebar?.activeTab === TAB);
  if (isRadio) {
    for (const tab of document.querySelectorAll("#sidebar > .sidebar-tab, #sidebar > .tab")) {
      if (tab !== section) tab.classList.remove("active");
    }
    section.classList.add("active");
    document.querySelector(`#sidebar-tabs [data-tab="${TAB}"]`)?.classList.add("active");
    if (ui.sidebar?._collapsed) ui.sidebar.expand?.();
    V12Tab.render();
  }
  else {
    section.classList.remove("active");
    document.querySelector(`#sidebar-tabs [data-tab="${TAB}"]`)?.classList.remove("active");
  }
}

/* -------------------------------------------- */
/*  Shared render entry point                   */
/* -------------------------------------------- */

const renderRadio = debounce(() => {
  if (isV13()) {
    const app = ui[TAB];
    if (app?.rendered) app.render();
    else if (app?.popout?.rendered) app.popout.render();
  }
  else V12Tab.render();
}, 50);

function activateRadioTab() {
  if (isV13()) ui[TAB]?.activate();
  else ui.sidebar?.activateTab?.(TAB);
}

/* -------------------------------------------- */
/*  GM: station editor                          */
/* -------------------------------------------- */

function nextFreeFrequency() {
  const used = new Set(getStations().map(s => fmtFreq(s.frequency)));
  for (let f = 88; f <= 108; f += 2) if (!used.has(fmtFreq(f))) return f;
  for (let f = 88.5; f <= 108; f += 0.5) if (!used.has(fmtFreq(f))) return f;
  return Math.max(...getStations().map(s => s.frequency)) + 0.5;
}

function editorHTML(values, isEdit) {
  const playlists = game.playlists.contents.slice().sort((a, b) => a.name.localeCompare(b.name, game.i18n.lang));
  const playlistList = playlists.length ? playlists.map(p => `
    <label class="radio-playlist-option">
      <input type="checkbox" name="playlists" value="${p.id}" ${values.playlists.includes(p.id) ? "checked" : ""}>
      <span>${esc(p.name)}</span>
      <small>${p.sounds.size}</small>
    </label>`).join("") : `<p class="hint">${esc(t("NoPlaylists"))}</p>`;

  return `
  <div class="radio-stations-editor">
    <div class="form-group">
      <label>${esc(t("Field.Name"))}</label>
      <div class="form-fields"><input type="text" name="stationName" value="${esc(values.name)}" autofocus></div>
    </div>
    <div class="form-group">
      <label>${esc(t("Field.Frequency"))}</label>
      <div class="form-fields"><input type="number" name="frequency" value="${esc(values.frequency)}" step="0.1" min="0"></div>
    </div>
    <div class="form-group">
      <label>${esc(t("Field.Order"))}</label>
      <div class="form-fields">
        <select name="order">
          <option value="sequential" ${values.order !== "shuffle" ? "selected" : ""}>${esc(t("Field.OrderSequential"))}</option>
          <option value="shuffle" ${values.order === "shuffle" ? "selected" : ""}>${esc(t("Field.OrderShuffle"))}</option>
        </select>
      </div>
    </div>
    <div class="form-group">
      <label>${esc(t("Field.Color"))}</label>
      <div class="form-fields"><input type="color" name="color" value="${esc(values.color)}"></div>
    </div>
    <div class="form-group">
      <label>${esc(t("Field.Hidden"))}</label>
      <div class="form-fields"><input type="checkbox" name="hidden" ${values.hidden ? "checked" : ""}></div>
    </div>
    ${isEdit ? `
    <div class="form-group">
      <label>${esc(t("Field.Restart"))}</label>
      <div class="form-fields"><input type="checkbox" name="restart" ${values.restart ? "checked" : ""}></div>
    </div>` : ""}
    <fieldset>
      <legend>${esc(t("Field.Playlists"))}</legend>
      <p class="hint">${esc(t("Field.PlaylistsHint"))}</p>
      <div class="radio-playlist-list">${playlistList}</div>
    </fieldset>
  </div>`;
}

function readEditor(form) {
  const el = name => form.elements.namedItem(name);
  return {
    name: String(el("stationName")?.value ?? "").trim(),
    frequency: Number.parseFloat(el("frequency")?.value),
    order: el("order")?.value === "shuffle" ? "shuffle" : "sequential",
    color: el("color")?.value || DEFAULT_COLORS[0],
    hidden: !!el("hidden")?.checked,
    restart: !!el("restart")?.checked,
    playlists: Array.from(form.querySelectorAll('input[name="playlists"]:checked')).map(i => i.value)
  };
}

function validateEditor(data, stationId) {
  if (!data.name) return t("Warn.Name");
  if (!Number.isFinite(data.frequency) || data.frequency <= 0) return t("Warn.Frequency");
  const taken = getStations().find(s => (s.id !== stationId) && (fmtFreq(s.frequency) === fmtFreq(data.frequency)));
  if (taken) return t("Warn.FrequencyTaken", { freq: fmtFreq(data.frequency), name: taken.name });
  if (!data.playlists.length) return t("Warn.Playlists");
  return null;
}

async function openStationEditor(station) {
  if (!game.user.isGM) return ui.notifications.warn(t("NoGM"));
  const DialogV2 = foundry.applications.api.DialogV2;
  const isEdit = !!station;
  let values = isEdit ? {
    name: station.name,
    frequency: fmtFreq(station.frequency),
    order: station.order,
    color: station.color || DEFAULT_COLORS[0],
    hidden: !!station.hidden,
    restart: false,
    playlists: station.playlists.slice()
  } : {
    name: "",
    frequency: fmtFreq(nextFreeFrequency()),
    order: "sequential",
    color: DEFAULT_COLORS[getStations().length % DEFAULT_COLORS.length],
    hidden: false,
    restart: false,
    playlists: []
  };

  while (true) {
    let data;
    try {
      data = await DialogV2.wait({
        window: { title: isEdit ? `${t("Edit")}: ${station.name}` : t("Create"), icon: ICON },
        classes: ["radio-stations-dialog"],
        position: { width: 460 },
        content: editorHTML(values, isEdit),
        buttons: [
          {
            action: "save",
            label: t("Save"),
            icon: "fa-solid fa-floppy-disk",
            default: true,
            callback: (event, button) => readEditor(button.form)
          },
          { action: "cancel", label: t("Cancel"), icon: "fa-solid fa-xmark" }
        ],
        rejectClose: false
      });
    } catch(err) {
      return;
    }
    if (!data || (typeof data !== "object")) return;
    const error = validateEditor(data, station?.id);
    if (error) {
      ui.notifications.warn(error);
      values = { ...data, frequency: Number.isFinite(data.frequency) ? data.frequency : "" };
      continue;
    }
    return saveStation(station, data);
  }
}

async function saveStation(existing, data) {
  const draft = existing ? foundry.utils.deepClone(existing) : {
    id: foundry.utils.randomID(),
    epoch: serverNow(),
    tracks: []
  };
  Object.assign(draft, {
    name: data.name,
    frequency: Math.round(data.frequency * 10) / 10,
    playlists: data.playlists,
    order: data.order,
    color: data.color,
    hidden: data.hidden
  });
  if (data.restart) draft.epoch = serverNow();

  ui.notifications.info(t("Building", { name: draft.name }));
  const { tracks, skipped } = await buildTracks(draft.playlists, draft.tracks);
  draft.tracks = tracks;

  const stations = foundry.utils.deepClone(getStations());
  const index = stations.findIndex(s => s.id === draft.id);
  if (index >= 0) stations[index] = draft;
  else stations.push(draft);
  await setStations(stations);

  ui.notifications.info(tracks.length ? t("Built", { name: draft.name, count: tracks.length }) : t("BuiltEmpty", { name: draft.name }));
  if (skipped) ui.notifications.warn(t("Skipped", { count: skipped }));
}

async function deleteStation(id) {
  if (!game.user.isGM) return;
  const station = getStation(id);
  if (!station) return;
  const DialogV2 = foundry.applications.api.DialogV2;
  let ok = false;
  try {
    ok = await DialogV2.confirm({
      window: { title: t("Delete"), icon: "fa-solid fa-trash" },
      content: `<p>${t("DeleteConfirm", { name: esc(station.name) })}</p>`,
      rejectClose: false
    });
  } catch(err) {
    ok = false;
  }
  if (!ok) return;
  await setStations(getStations().filter(s => s.id !== id));
}

async function toggleHidden(id) {
  if (!game.user.isGM) return;
  const stations = foundry.utils.deepClone(getStations());
  const station = stations.find(s => s.id === id);
  if (!station) return;
  station.hidden = !station.hidden;
  await setStations(stations);
}

async function refreshOne(id) {
  if (!game.user.isGM) return;
  const station = getStation(id);
  if (!station) return;
  ui.notifications.info(t("Building", { name: station.name }));
  const stations = foundry.utils.deepClone(getStations());
  const target = stations.find(s => s.id === id);
  target.playlists = target.playlists.filter(pid => game.playlists.has(pid));
  const { tracks, skipped } = await buildTracks(target.playlists, []);
  target.tracks = tracks;
  await setStations(stations);
  ui.notifications.info(tracks.length ? t("Built", { name: target.name, count: tracks.length }) : t("BuiltEmpty", { name: target.name }));
  if (skipped) ui.notifications.warn(t("Skipped", { count: skipped }));
}

/* -------------------------------------------- */
/*  GM: global pause override                   */
/* -------------------------------------------- */

async function setPaused(paused) {
  if (!game.user.isGM) return ui.notifications.warn(t("NoGM"));
  if (paused === isPaused()) return;
  if (paused) {
    await game.settings.set(MODULE_ID, "pause", { paused: true, since: serverNow() });
    ui.notifications.info(t("PausedNotice"));
  }
  else {
    // Shift every broadcast by the length of the pause, so stations continue exactly where they were frozen.
    const since = pauseState().since || serverNow();
    const shift = Math.max(0, serverNow() - since);
    const stations = foundry.utils.deepClone(getStations());
    for (const st of stations) st.epoch = (st.epoch ?? 0) + shift;
    if (stations.length) await setStations(stations);
    await game.settings.set(MODULE_ID, "pause", { paused: false, since: 0 });
    ui.notifications.info(t("ResumedNotice"));
  }
}

function togglePause() {
  return setPaused(!isPaused());
}

/** Blink the Radio tab icon for the GM while the radio is paused, as a reminder. */
function updatePauseIndicators() {
  const alert = game.user?.isGM && isPaused();
  for (const el of document.querySelectorAll(`#sidebar [data-tab="${TAB}"]:not(section)`)) {
    el.classList.toggle("radio-paused-alert", !!alert);
  }
  for (const el of document.querySelectorAll(".radio-stations-pause")) updatePauseButton(el);
}

function updatePauseButton(button) {
  const paused = isPaused();
  button.classList.toggle("is-paused", paused);
  button.innerHTML = paused
    ? `<i class="fa-solid fa-play"></i> ${esc(t("Resume"))}`
    : `<i class="fa-solid fa-pause"></i> ${esc(t("Pause"))}`;
  button.dataset.tooltip = paused ? t("ResumeHint") : t("PauseHint");
}

/* -------------------------------------------- */
/*  Buttons in the Playlists (Music) tab        */
/* -------------------------------------------- */

function addPlaylistButton(app, html) {
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root) return;
  root.querySelector(".radio-stations-buttons")?.remove();

  const wrap = document.createElement("div");
  wrap.className = "radio-stations-buttons";

  const open = document.createElement("button");
  open.type = "button";
  open.className = "radio-stations-open";
  open.innerHTML = `<i class="${ICON}"></i> ${esc(t("OpenRadio"))}`;
  open.addEventListener("click", event => {
    event.preventDefault();
    activateRadioTab();
  });
  wrap.append(open);

  if (game.user.isGM) {
    const pause = document.createElement("button");
    pause.type = "button";
    pause.className = "radio-stations-pause";
    updatePauseButton(pause);
    pause.addEventListener("click", event => {
      event.preventDefault();
      togglePause();
    });
    wrap.append(pause);
  }

  const actions = root.querySelector(".directory-header .header-actions") ?? root.querySelector(".header-actions");
  if (actions) actions.after(wrap);
  else (root.querySelector(".directory-header") ?? root).prepend(wrap);
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "stations", {
    scope: "world",
    config: false,
    type: Array,
    default: [],
    onChange: () => {
      orderCache.clear();
      player.sync();
      renderRadio();
    }
  });

  game.settings.register(MODULE_ID, "pause", {
    scope: "world",
    config: false,
    type: Object,
    default: { paused: false, since: 0 },
    onChange: () => {
      player.currentKey = null;
      player.sync();
      renderRadio();
      updatePauseIndicators();
    }
  });

  game.settings.register(MODULE_ID, "volume", {
    scope: "client",
    config: false,
    type: Number,
    default: 0.5,
    onChange: value => player.applyVolume(Number(value))
  });

  if (isV13()) registerV13Tab();
  else {
    Hooks.on("renderSidebar", (app, html) => injectV12Tab(html));
    Hooks.on("changeSidebarTab", onV12ChangeTab);
  }
});

Hooks.once("setup", () => {
  if (!isV13()) ui[TAB] = V12Tab;
});

Hooks.once("ready", () => {
  try {
    const master = Number(game.settings.get("core", "globalPlaylistVolume"));
    player.master = Number.isFinite(master) ? master : 1;
  } catch(err) {
    player.master = 1;
  }

  // v12: the sidebar may already have been rendered before our hook could act
  if (!isV13() && !document.getElementById(TAB)) injectV12Tab(document.getElementById("sidebar"));

  // Resume the station this user was listening to
  const saved = game.user.getFlag(MODULE_ID, "station");
  if (saved && getStation(saved)) player.tune(saved, { persist: false });
  else if (saved) game.user.unsetFlag(MODULE_ID, "station");

  // Make sure track lists match the current playlists (picks up changes made while nobody was online)
  if (isPrimaryGM()) refreshStations();

  setInterval(tick, 1000);
  renderRadio();
  updatePauseIndicators();
});

Hooks.on("globalPlaylistVolumeChanged", volume => {
  player.master = Number(volume) || 0;
  player.applyVolume();
});

Hooks.on("renderPlaylistDirectory", addPlaylistButton);
Hooks.on("renderSidebar", () => setTimeout(updatePauseIndicators, 0));

// Who listens to what
Hooks.on("updateUser", (user, changes) => {
  if (foundry.utils.hasProperty(changes, `flags.${MODULE_ID}`) || foundry.utils.hasProperty(changes, `flags.-=${MODULE_ID}`)
    || ("flags" in changes)) renderRadio();
});
Hooks.on("userConnected", () => renderRadio());

// Keep station track lists in sync with the Music tab (primary GM only)
Hooks.on("createPlaylistSound", sound => queueRefresh(sound.parent?.id));
Hooks.on("deletePlaylistSound", sound => queueRefresh(sound.parent?.id));
Hooks.on("updatePlaylistSound", (sound, changes) => {
  if (["path", "name", "sort"].some(k => k in changes)) queueRefresh(sound.parent?.id);
});
Hooks.on("updatePlaylist", (playlist, changes) => {
  if (["sorting", "name"].some(k => k in changes)) queueRefresh(playlist.id);
});
Hooks.on("deletePlaylist", playlist => queueRefresh(playlist.id));

// Small public API for macros
Hooks.once("ready", () => {
  const module = game.modules.get(MODULE_ID);
  if (module) module.api = {
    stations: () => foundry.utils.deepClone(getStations()),
    tune: id => player.tune(id),
    tuneFrequency: freq => {
      const st = visibleStations().find(s => fmtFreq(s.frequency) === fmtFreq(freq));
      return st ? player.tune(st.id) : null;
    },
    off: () => player.tune(null),
    nowPlaying: id => {
      const st = getStation(id ?? player.stationId);
      return st ? nowPlaying(st) : null;
    },
    refresh: () => refreshStations({ notify: true }),
    open: activateRadioTab,
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    togglePause,
    isPaused,
    player
  };
});
