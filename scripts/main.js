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
/**
 * Shared wall-clock time (ms since 1970) used for the broadcast schedule.
 * Note: game.time.serverTime is NOT usable here — in v13 it counts from server start-up, so schedules based on it
 * would break after every server restart. We use the local clock, corrected by the server's HTTP Date header.
 */
let clockOffset = 0;
const serverNow = () => Date.now() + clockOffset;

/** Anything below this cannot be a real timestamp (it is from the old, uptime-based clock). */
const MIN_VALID_TIMESTAMP = 1e12;

async function syncClock() {
  try {
    const started = Date.now();
    const response = await fetch("api/status", { cache: "no-store" });
    const serverDate = Date.parse(response.headers.get("date"));
    if (!Number.isFinite(serverDate)) return;
    // The Date header has 1 s resolution; only correct clocks that are clearly off
    const offset = serverDate + 500 - ((started + Date.now()) / 2);
    clockOffset = Math.abs(offset) > 2000 ? Math.round(offset) : 0;
  } catch(err) {
    clockOffset = 0;
  }
}

/** Fix data saved with the old uptime-based clock (primary GM only). */
async function migrateTimestamps() {
  if (!isPrimaryGM()) return;
  const now = serverNow();
  const stations = foundry.utils.deepClone(getStations());
  let changed = false;
  for (const st of stations) {
    if (!(st.epoch >= MIN_VALID_TIMESTAMP)) {
      st.epoch = now;
      changed = true;
    }
  }
  if (changed) await setStations(stations);
  const messages = foundry.utils.deepClone(getMessages());
  const staleMessages = messages.filter(m => m.expiresAt && (m.expiresAt < MIN_VALID_TIMESTAMP));
  if (staleMessages.length) {
    for (const m of staleMessages) m.expiresAt = expiryFor(m.minutes);
    await game.settings.set(MODULE_ID, "messages", messages);
  }
  const pause = pauseState();
  if (pause.paused && !(pause.since >= MIN_VALID_TIMESTAMP)) {
    await game.settings.set(MODULE_ID, "pause", { paused: true, since: now });
  }
}

/** Global GM override: while paused, every station is frozen and nobody hears the radio. */
function pauseState() {
  const value = game.settings.get(MODULE_ID, "pause");
  return (value && typeof value === "object") ? value : { paused: false, since: 0 };
}
const isPaused = () => !!pauseState().paused;

/* -------------------------------------------- */
/*  Look & feel, ticker messages                */
/* -------------------------------------------- */

const SKINS = ["neon", "car", "terminal", "classic"];
const DEFAULT_SKIN = "neon";

/** GM-wide radio configuration. */
function getConfig() {
  const value = game.settings.get(MODULE_ID, "config");
  const cfg = (value && typeof value === "object") ? value : {};
  const forceVolume = Number(cfg.forceVolume);
  return {
    skin: SKINS.includes(cfg.skin) ? cfg.skin : DEFAULT_SKIN,
    overlay: cfg.overlay !== false,
    queueAuto: cfg.queueAuto !== false,
    showList: cfg.showList !== false,
    forceVolume: Number.isFinite(forceVolume) ? Math.min(100, Math.max(0, forceVolume)) : 20
  };
}

/**
 * @typedef {object} RadioMessage
 * @property {string} id
 * @property {string} text
 * @property {string} station     Station id, or "" for every station
 * @property {number} minutes     How long the message stays in rotation (0 = no limit)
 * @property {number} expiresAt   Server timestamp (ms) when it leaves the rotation (0 = never)
 * @property {boolean} [queued]   Waiting in the queue (not on air yet)
 * @property {boolean} [fromQueue] Went on air from the queue (used to play the queue one after another)
 */

/** @returns {RadioMessage[]} */
function getMessages() {
  const value = game.settings.get(MODULE_ID, "messages");
  return Array.isArray(value) ? value : [];
}

function isMessageActive(message, now = serverNow()) {
  return !!message.text && !message.queued && (!message.expiresAt || (message.expiresAt > now));
}

/** Messages currently repeating in the info bars of a station. */
function activeMessages(stationId, now = serverNow()) {
  return getMessages().filter(m => isMessageActive(m, now) && (!m.station || (m.station === stationId)));
}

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

/** A safe CSS url("…") value for an image path. */
function cssUrl(path) {
  // Make it absolute: inside a CSS variable a relative url() would resolve against the module's stylesheet
  let href = String(path);
  try { href = new URL(href, window.location.href).href; } catch(err) { /* keep as is */ }
  return `url("${href.replace(/["\\\n\r]/g, c => encodeURIComponent(c))}")`;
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
    if (this.stationId) hud.flash();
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
    config: getConfig(),
    hudHidden: !!game.settings.get(MODULE_ID, "hudHidden"),
    messages: game.user.isGM ? getMessages() : [],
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

/**
 * The radio set: display (with info bar), dial with station dots and controls.
 * Used at the top of the Radio tab and in the large on-screen overlay.
 */
function renderRadioSet(ctx, { overlay = false } = {}) {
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

  const hudToggle = (ctx.config.overlay && !overlay) ? `
        <button type="button" class="radio-btn radio-hud-toggle ${ctx.hudHidden ? "" : "on"}" data-radio-action="toggle-hud"
          data-tooltip="${esc(t("ToggleHud"))}" aria-label="${esc(t("ToggleHud"))}"><i class="fa-solid fa-display"></i></button>` : "";

  return `
    <section class="radio-set" style="--radio-accent:${esc(accent)}">
      <div class="radio-display ${tuned ? "on" : "off"} ${ctx.paused ? "paused" : ""}">
        <div class="radio-display-top">
          ${tuned?.logo ? `<img class="radio-display-logo" src="${esc(tuned.logo)}" alt="">` : ""}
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
        <div class="radio-ticker" data-live="ticker"><div class="radio-ticker-track"></div></div>
      </div>
      <div class="radio-dial">
        <div class="radio-scale">${ticks}${markers}${needle}</div>
      </div>
      <div class="radio-controls">
        <button type="button" class="radio-btn" data-radio-action="seek-prev" data-tooltip="${esc(t("SeekPrev"))}" aria-label="${esc(t("SeekPrev"))}"><i class="fa-solid fa-backward-step"></i></button>
        <button type="button" class="radio-btn radio-power ${ctx.tunedId ? "on" : ""}" data-radio-action="off" data-tooltip="${esc(t("TurnOff"))}" aria-label="${esc(t("TurnOff"))}"><i class="fa-solid fa-power-off"></i></button>
        <button type="button" class="radio-btn" data-radio-action="seek-next" data-tooltip="${esc(t("SeekNext"))}" aria-label="${esc(t("SeekNext"))}"><i class="fa-solid fa-forward-step"></i></button>
        ${hudToggle}
        <label class="radio-volume" data-tooltip="${esc(t("Volume"))}">
          <i class="fa-solid fa-volume-high"></i>
          <input type="range" min="0" max="1" step="0.01" value="${ctx.volume}" data-radio-input="volume" aria-label="${esc(t("Volume"))}">
        </label>
      </div>
    </section>`;
}

function renderBody(ctx) {
  const showList = ctx.isGM || ctx.config.showList;
  const list = !showList
    ? `<li class="radio-empty radio-list-hidden"><i class="fa-solid fa-satellite-dish"></i> ${esc(t("ListHiddenHint"))}</li>`
    : ctx.stations.length ? ctx.stations.map(s => {
    const people = s.listeners.map(u => `
      <img class="radio-listener" src="${esc(u.avatar || "icons/svg/mystery-man.svg")}" style="border-color:${esc(userColor(u))}"
        data-tooltip="${esc(u.name)}" alt="${esc(u.name)}">`).join("");
    const gm = ctx.isGM ? `
      <div class="radio-item-gm">
        <a data-radio-action="force-tune" data-station-id="${s.id}" data-tooltip="${esc(t("ForceTuneStation"))}"><i class="fa-solid fa-tower-cell"></i></a>
        <a data-radio-action="toggle-hidden" data-station-id="${s.id}" data-tooltip="${esc(t("ToggleVisible"))}"><i class="fa-solid ${s.hidden ? "fa-eye-slash" : "fa-eye"}"></i></a>
        <a data-radio-action="refresh" data-station-id="${s.id}" data-tooltip="${esc(t("Refresh"))}"><i class="fa-solid fa-rotate"></i></a>
        <a data-radio-action="edit" data-station-id="${s.id}" data-tooltip="${esc(t("Edit"))}"><i class="fa-solid fa-pen-to-square"></i></a>
        <a data-radio-action="delete" data-station-id="${s.id}" data-tooltip="${esc(t("Delete"))}"><i class="fa-solid fa-trash"></i></a>
      </div>` : "";
    return `
    <li class="radio-item ${s.active ? "active" : ""} ${s.hidden ? "is-hidden" : ""} ${s.logo ? "has-logo" : ""}" data-radio-action="tune" data-station-id="${s.id}"
      style="--radio-accent:${esc(s.color)}${s.logo ? `; --radio-logo:${esc(cssUrl(s.logo))}` : ""}">
      <div class="radio-item-freq">${esc(s.freq)}<small>MHz</small></div>
      <div class="radio-item-body">
        <div class="radio-item-name">
          ${s.hidden ? `<i class="fa-solid fa-eye-slash" data-tooltip="${esc(t("Hidden"))}"></i>` : ""}
          <span class="radio-item-title">${esc(s.name)}</span>
        </div>
        <div class="radio-item-track"><i class="fa-solid fa-music"></i> <span data-live="item-track" data-station-id="${s.id}"></span></div>
        <div class="radio-item-meta">
          <span>${s.active ? `<span class="radio-live">${esc(t("TunedIn"))}</span> ` : ""}${ctx.isGM ? `${esc(t("Tracks", { count: s.trackCount }))} · ${esc(s.total)} · ` : ""}${esc(s.orderLabel)}</span>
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
  <div class="radio-stations-root radio-live-root radio-skin-${ctx.config.skin} ${ctx.paused ? "is-paused" : ""}">
    ${pauseBanner}
    ${renderRadioSet(ctx)}
    <ol class="radio-list">${list}</ol>
    ${ctx.isGM ? `
    <footer class="radio-footer">
      ${ctx.paused ? "" : `<button type="button" data-radio-action="toggle-pause"><i class="fa-solid fa-pause"></i> ${esc(t("Pause"))}</button>`}
      <button type="button" data-radio-action="create"><i class="fa-solid fa-tower-broadcast"></i> ${esc(t("Create"))}</button>
      <button type="button" class="radio-config-open" data-radio-action="open-config"><i class="fa-solid fa-sliders"></i> ${esc(t("Config"))}</button>
    </footer>` : ""}
  </div>`;
}

function stationOptions(stations, selected) {
  return [`<option value="" ${!selected ? "selected" : ""}>${esc(t("AllStations"))}</option>`]
    .concat(stations.map(s => `<option value="${s.id}" ${s.id === selected ? "selected" : ""}>${esc(fmtFreq(s.frequency))} ${esc(s.name)}</option>`))
    .join("");
}

/** One editable message row (on air, expired or queued). */
function messageRow(m, stations, { queued = false, index = 0, now = serverNow() } = {}) {
  const active = isMessageActive(m, now);
  const actions = queued ? `
      <a data-radio-action="msg-start" data-message-id="${m.id}" data-tooltip="${esc(t("QueueStart"))}"><i class="fa-solid fa-play"></i></a>
      <a data-radio-action="msg-up" data-message-id="${m.id}" data-tooltip="${esc(t("MoveUp"))}"><i class="fa-solid fa-arrow-up"></i></a>
      <a data-radio-action="msg-down" data-message-id="${m.id}" data-tooltip="${esc(t("MoveDown"))}"><i class="fa-solid fa-arrow-down"></i></a>` : `
      <span class="rc-remaining" data-live="msg-remaining" data-message-id="${m.id}"></span>
      <a data-radio-action="rearm-message" data-message-id="${m.id}" data-tooltip="${esc(t("Rearm"))}"><i class="fa-solid fa-rotate-right"></i></a>
      <a data-radio-action="msg-to-queue" data-message-id="${m.id}" data-tooltip="${esc(t("ToQueue"))}"><i class="fa-solid fa-list-ol"></i></a>`;
  return `
    <li class="radio-message rc-message ${queued ? "queued" : (active ? "on-air" : "expired")}" data-message-id="${m.id}">
      ${queued ? `<span class="rc-index">${index + 1}</span>` : `<span class="rc-dot" data-tooltip="${esc(t(active ? "OnAir" : "Expired"))}"></span>`}
      <input type="text" class="rc-text" data-message-field="text" value="${esc(m.text)}">
      <select class="rc-station" data-message-field="station" data-tooltip="${esc(t("MessageStation"))}">${stationOptions(stations, m.station)}</select>
      <span class="rc-minutes">
        <input type="number" min="0" step="1" data-message-field="minutes" value="${Number(m.minutes) || 0}" data-tooltip="${esc(t("MinutesHint"))}">
        <span>${esc(t("Minutes"))}</span>
      </span>
      <span class="rc-actions">
        ${actions}
        <a data-radio-action="delete-message" data-message-id="${m.id}" data-tooltip="${esc(t("DeleteMessage"))}"><i class="fa-solid fa-trash"></i></a>
      </span>
    </li>`;
}

/** Content of the "Radio configuration" window (GM). */
function renderConfigWindow() {
  const cfg = getConfig();
  const stations = getStations().slice().sort((a, b) => a.frequency - b.frequency);
  const now = serverNow();
  const messages = getMessages();
  const onAir = messages.filter(m => !m.queued);
  const queue = messages.filter(m => m.queued);
  const skins = SKINS.map(s => `<option value="${s}" ${s === cfg.skin ? "selected" : ""}>${esc(t(`Skin${s[0].toUpperCase()}${s.slice(1)}`))}</option>`).join("");
  const stationSelect = stations.length
    ? stations.map(s => `<option value="${s.id}" ${s.id === player.stationId ? "selected" : ""}>${esc(fmtFreq(s.frequency))} — ${esc(s.name)}${s.hidden ? ` (${esc(t("Hidden"))})` : ""}</option>`).join("")
    : `<option value="">${esc(t("NoStations"))}</option>`;
  const listening = game.users.filter(u => u.active && !u.isGM);
  const listeners = listening.map(u => {
    const st = getStation(u.getFlag(MODULE_ID, "station"));
    return `<span class="rc-user" style="--user-color:${esc(userColor(u))}">${esc(u.name)}: <b>${st ? `${esc(fmtFreq(st.frequency))} ${esc(st.name)}` : esc(t("Off"))}</b></span>`;
  }).join("") || `<span class="rc-muted">${esc(t("NoPlayersOnline"))}</span>`;
  const expiredCount = onAir.filter(m => !isMessageActive(m, now)).length;

  return `
  <div class="radio-config radio-live-root rc-root">
    <div class="rc-columns">
      <section class="rc-section">
        <h3><i class="fa-solid fa-palette"></i> ${esc(t("LookSection"))}</h3>
        <label class="rc-field">
          <span>${esc(t("Skin"))}</span>
          <select data-radio-config="skin">${skins}</select>
        </label>
        <label class="rc-field rc-check">
          <input type="checkbox" data-radio-config="overlay" ${cfg.overlay ? "checked" : ""}>
          <span>${esc(t("Overlay"))}</span>
        </label>
        <p class="rc-hint">${esc(t("OverlayHint"))}</p>
        <label class="rc-field rc-check">
          <input type="checkbox" data-radio-config="showList" ${cfg.showList ? "checked" : ""}>
          <span>${esc(t("ShowList"))}</span>
        </label>
        <p class="rc-hint">${esc(t("ShowListHint"))}</p>
      </section>

      <section class="rc-section">
        <h3><i class="fa-solid fa-users"></i> ${esc(t("PlayersSection"))}</h3>
        <p class="rc-hint">${esc(t("ForceHint"))}</p>
        <label class="rc-field">
          <span>${esc(t("Station"))}</span>
          <select data-force-station>${stationSelect}</select>
        </label>
        <label class="rc-field">
          <span>${esc(t("ForceVolume"))}</span>
          <span class="rc-inline"><input type="number" min="0" max="100" step="5" data-radio-config="forceVolume" value="${cfg.forceVolume}"> %</span>
        </label>
        <div class="rc-buttons">
          <button type="button" data-radio-action="force-tune" ${stations.length ? "" : "disabled"}><i class="fa-solid fa-tower-cell"></i> ${esc(t("ForceTune"))}</button>
          <button type="button" data-radio-action="force-off"><i class="fa-solid fa-power-off"></i> ${esc(t("ForceOff"))}</button>
        </div>
        <div class="rc-listeners">${listeners}</div>
      </section>
    </div>

    <section class="rc-section">
      <h3><i class="fa-solid fa-plus"></i> ${esc(t("AddSection"))}</h3>
      <textarea class="rc-new-text" data-new-messages rows="4" placeholder="${esc(t("BulkPlaceholder"))}"></textarea>
      <div class="rc-new-row">
        <label class="rc-inline">${esc(t("Station"))}
          <select data-new-message="station">${stationOptions(stations, "")}</select>
        </label>
        <label class="rc-inline" data-tooltip="${esc(t("MinutesHint"))}">
          <input type="number" min="0" step="1" data-new-message="minutes" value="10"> ${esc(t("Minutes"))}
        </label>
        <span class="rc-spacer"></span>
        <button type="button" data-radio-action="add-now"><i class="fa-solid fa-bullhorn"></i> ${esc(t("AddNow"))}</button>
        <button type="button" data-radio-action="add-queue"><i class="fa-solid fa-list-ol"></i> ${esc(t("AddToQueue"))}</button>
      </div>
      <p class="rc-hint">${esc(t("BulkHint"))}</p>
    </section>

    <section class="rc-section">
      <h3>
        <i class="fa-solid fa-bullhorn"></i> ${esc(t("OnAirSection"))} <span class="rc-count">${onAir.length - expiredCount}</span>
        <span class="rc-spacer"></span>
        ${expiredCount ? `<button type="button" class="rc-small" data-radio-action="clear-expired"><i class="fa-solid fa-broom"></i> ${esc(t("ClearExpired", { count: expiredCount }))}</button>` : ""}
      </h3>
      <ul class="rc-list">${onAir.length ? onAir.map(m => messageRow(m, stations, { now })).join("") : `<li class="rc-empty">${esc(t("NoMessages"))}</li>`}</ul>
    </section>

    <section class="rc-section">
      <h3>
        <i class="fa-solid fa-list-ol"></i> ${esc(t("QueueSection"))} <span class="rc-count">${queue.length}</span>
        <span class="rc-spacer"></span>
        <label class="rc-check rc-queue-mode">
          <input type="checkbox" data-radio-config="queueAuto" ${cfg.queueAuto ? "checked" : ""}>
          <span>${esc(t("QueueAuto"))}</span>
        </label>
      </h3>
      <p class="rc-hint">${esc(t(cfg.queueAuto ? "QueueAutoHint" : "QueueManualHint"))}</p>
      <ol class="rc-list">${queue.length ? queue.map((m, i) => messageRow(m, stations, { queued: true, index: i, now })).join("") : `<li class="rc-empty">${esc(t("QueueEmpty"))}</li>`}</ol>
    </section>
  </div>`;
}

/** The configuration window (ApplicationV2 — available in Foundry v12 and v13). */
let configApp = null;

function openConfigWindow() {
  if (!game.user.isGM) return;
  if (!configApp) {
    const { ApplicationV2 } = foundry.applications.api;
    class RadioConfigWindow extends ApplicationV2 {
      static DEFAULT_OPTIONS = {
        id: "radio-stations-config",
        classes: ["radio-stations-config"],
        window: { title: "RADIO.Config", icon: "fa-solid fa-sliders", resizable: true },
        position: { width: 720, height: 760 }
      };

      get title() {
        return t("Config");
      }

      async _renderHTML() {
        return renderConfigWindow();
      }

      _replaceHTML(result, content) {
        content.innerHTML = result;
        activateUI(content);
        tick();
      }

      _onClose(options) {
        super._onClose?.(options);
        configApp = null;
      }
    }
    configApp = new RadioConfigWindow();
  }
  configApp.render({ force: true });
  configApp.bringToFront?.();
}

/* -------------------------------------------- */
/*  Info bars (ticker)                          */
/* -------------------------------------------- */

/** Items shown in the scrolling info bar for the tuned station. */
function tickerItems(station, current) {
  const items = [];
  if (isPaused()) items.push({ text: `⏸ ${t("PausedByGM")}`, kind: "alert" });
  if (station) items.push({ text: `${fmtFreq(station.frequency)} FM — ${station.name}`, kind: "station" });
  else items.push({ text: player.stationId ? t("NoSignal") : t("Off"), kind: "station" });
  if (current && !isPaused()) items.push({ text: `♪ ${current.track.name}`, kind: "track" });
  for (const m of activeMessages(station?.id)) items.push({ text: m.text, kind: "message" });
  return items;
}

function setTicker(el, items) {
  if (!el) return;
  const key = items.map(i => `${i.kind}:${i.text}`).join("|");
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  const track = el.querySelector(".radio-ticker-track");
  if (!track) return;
  const run = items.map(i => `<span class="radio-ticker-item ${i.kind}">${esc(i.text)}</span>`).join(`<span class="radio-ticker-sep">◆</span>`);
  track.innerHTML = `<span class="radio-ticker-run">${run}<span class="radio-ticker-sep">◆</span></span>`
    + `<span class="radio-ticker-run" aria-hidden="true">${run}<span class="radio-ticker-sep">◆</span></span>`;
  const length = items.reduce((n, i) => n + i.text.length + 3, 0);
  track.style.setProperty("--ticker-duration", `${Math.max(8, length * 0.22).toFixed(1)}s`);
}

/* -------------------------------------------- */
/*  GM: config & message actions                */
/* -------------------------------------------- */

async function saveConfig(changes) {
  if (!game.user.isGM) return;
  await game.settings.set(MODULE_ID, "config", { ...getConfig(), ...changes });
}

async function saveMessages(messages) {
  if (!game.user.isGM) return;
  await game.settings.set(MODULE_ID, "messages", messages);
}

function expiryFor(minutes) {
  return minutes > 0 ? serverNow() + (minutes * 60000) : 0;
}

async function addMessage(text, minutes = 10, station = "") {
  text = String(text ?? "").trim();
  if (!text) return null;
  minutes = Math.max(0, Math.round(Number(minutes) || 0));
  const message = { id: foundry.utils.randomID(), text, station: station || "", minutes, expiresAt: expiryFor(minutes) };
  await saveMessages([...foundry.utils.deepClone(getMessages()), message]);
  return message;
}

/**
 * Add several messages at once — one per line.
 * @param {string|string[]} lines
 * @param {{minutes?: number, station?: string, queue?: boolean}} options  queue=true puts them in the queue instead
 */
async function addMessages(lines, { minutes = 10, station = "", queue = false } = {}) {
  const texts = (Array.isArray(lines) ? lines : String(lines ?? "").split(/\r?\n/)).map(l => String(l).trim()).filter(Boolean);
  if (!texts.length) return [];
  minutes = Math.max(0, Math.round(Number(minutes) || 0));
  const added = texts.map(text => ({
    id: foundry.utils.randomID(),
    text,
    station: station || "",
    minutes,
    expiresAt: queue ? 0 : expiryFor(minutes),
    queued: queue,
    fromQueue: false
  }));
  await saveMessages([...foundry.utils.deepClone(getMessages()), ...added]);
  return added;
}

async function updateMessage(id, field, value) {
  const messages = foundry.utils.deepClone(getMessages());
  const message = messages.find(m => m.id === id);
  if (!message) return;
  if (field === "text") message.text = String(value ?? "").trim();
  else if (field === "station") message.station = value || "";
  else if (field === "minutes") {
    message.minutes = Math.max(0, Math.round(Number(value) || 0));
    if (!message.queued) message.expiresAt = expiryFor(message.minutes);
  }
  await saveMessages(messages);
}

async function rearmMessage(id) {
  const messages = foundry.utils.deepClone(getMessages());
  const message = messages.find(m => m.id === id);
  if (!message) return;
  message.queued = false;
  message.expiresAt = expiryFor(message.minutes);
  await saveMessages(messages);
}

async function deleteMessage(id) {
  await saveMessages(getMessages().filter(m => m.id !== id));
}

/** Put a queued message on air now. */
async function startQueued(id) {
  const messages = foundry.utils.deepClone(getMessages());
  const index = messages.findIndex(m => m.id === id);
  if (index < 0) return;
  const [message] = messages.splice(index, 1);
  Object.assign(message, { queued: false, fromQueue: true, expiresAt: expiryFor(message.minutes) });
  messages.push(message);
  await saveMessages(messages);
}

/** Move a message (back) to the end of the queue. */
async function queueMessage(id) {
  const messages = foundry.utils.deepClone(getMessages());
  const index = messages.findIndex(m => m.id === id);
  if (index < 0) return;
  const [message] = messages.splice(index, 1);
  Object.assign(message, { queued: true, fromQueue: false, expiresAt: 0 });
  messages.push(message);
  await saveMessages(messages);
}

/** Move a queued message up or down within the queue. */
async function moveQueued(id, direction) {
  const messages = foundry.utils.deepClone(getMessages());
  const queuedIdx = messages.map((m, i) => m.queued ? i : -1).filter(i => i >= 0);
  const pos = queuedIdx.findIndex(i => messages[i].id === id);
  const target = pos + direction;
  if ((pos < 0) || (target < 0) || (target >= queuedIdx.length)) return;
  const a = queuedIdx[pos];
  const b = queuedIdx[target];
  [messages[a], messages[b]] = [messages[b], messages[a]];
  await saveMessages(messages);
}

async function clearExpired() {
  const now = serverNow();
  await saveMessages(getMessages().filter(m => m.queued || isMessageActive(m, now)));
}

/** Auto queue: when no queued message is on air any more, start the next one (primary GM only). */
let queueBusy = false;
function processQueue() {
  if (queueBusy || !isPrimaryGM() || !getConfig().queueAuto) return;
  const messages = getMessages();
  const next = messages.find(m => m.queued && m.text);
  if (!next) return;
  const now = serverNow();
  if (messages.some(m => m.fromQueue && isMessageActive(m, now))) return;
  queueBusy = true;
  startQueued(next.id).finally(() => { queueBusy = false; });
}

function addMessagesFromUI(container, queue) {
  const root = container.closest(".rc-section") ?? container;
  const textarea = root.querySelector("[data-new-messages]");
  const text = textarea?.value ?? "";
  if (!text.trim()) return;
  const minutes = root.querySelector('[data-new-message="minutes"]')?.value;
  const station = root.querySelector('[data-new-message="station"]')?.value;
  textarea.value = "";
  return addMessages(text, { minutes, station, queue });
}

/* -------------------------------------------- */
/*  GM: switch every player to a station        */
/* -------------------------------------------- */

const SOCKET = `module.${MODULE_ID}`;

/**
 * Tune every connected player in, even those with the radio off — like walking into a room where a radio plays.
 * Players who had the radio off get it at the configured volume; those listening keep theirs (but at least that much).
 */
async function forceTuneAll(stationId) {
  if (!game.user.isGM) return;
  const station = getStation(stationId);
  if (!station) return;
  if (station.hidden) {
    const DialogV2 = foundry.applications.api.DialogV2;
    let ok = false;
    try {
      ok = await DialogV2.confirm({
        window: { title: t("ForceTune") },
        content: `<p>${esc(t("ForceHiddenConfirm", { name: station.name }))}</p>`,
        rejectClose: false
      });
    } catch(err) { ok = false; }
    if (!ok) return;
    const stations = foundry.utils.deepClone(getStations());
    stations.find(s => s.id === stationId).hidden = false;
    await setStations(stations);
  }
  const volume = getConfig().forceVolume;
  game.socket.emit(SOCKET, { type: "force-tune", stationId, volume });
  // The GM goes along too (sockets do not reach the sender)
  await applyForcedTune(stationId, volume);
  const count = game.users.filter(u => u.active && !u.isGM).length;
  ui.notifications.info(t("ForcedAll", { count, freq: fmtFreq(station.frequency), name: station.name }));
}

async function forceOffAll() {
  if (!game.user.isGM) return;
  game.socket.emit(SOCKET, { type: "force-off" });
  if (player.stationId) await player.tune(null);
  ui.notifications.info(t("ForcedOffAll"));
}

/** Tune this client in: radio-off → at the given volume (%); already listening → keep volume, but at least that much. */
async function applyForcedTune(stationId, volumePercent) {
  const station = getStation(stationId);
  if (!station) return null;
  const minimum = Math.min(1, Math.max(0, (Number(volumePercent) || 0) / 100));
  const wasOff = !player.stationId;
  const current = player.inputVolume;
  if (wasOff || (current < minimum)) await game.settings.set(MODULE_ID, "volume", wasOff ? minimum : Math.max(current, minimum));
  await player.tune(station.id);
  return station;
}

async function onSocket(data) {
  if (!data || game.user.isGM) return;
  if (data.type === "force-tune") {
    const station = await applyForcedTune(data.stationId, data.volume);
    if (station) ui.notifications.info(t("ForcedNotice", { freq: fmtFreq(station.frequency), name: station.name }));
  }
  else if (data.type === "force-off") {
    if (player.stationId) await player.tune(null);
  }
}

function formatRemaining(message, now = serverNow()) {
  if (!message.expiresAt) return t("NoLimit");
  const left = (message.expiresAt - now) / 1000;
  return left > 0 ? fmtTime(left) : t("Expired");
}

/** Update the live parts (current track, progress) without a full re-render. */
function tick() {
  // A render postponed while the GM was typing: run it once the field lost focus (focusout may not always fire)
  if (renderDeferred && !configHasFocus()) {
    renderDeferred = false;
    renderRadio();
  }
  processQueue();
  const roots = document.querySelectorAll(".radio-live-root");
  if (!roots.length) return;
  const now = broadcastNow();
  const realNow = serverNow();
  const playing = !!player.audio && !player.audio.paused;
  const messagesById = new Map(getMessages().map(m => [m.id, m]));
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
    for (const el of root.querySelectorAll('[data-live="ticker"]')) setTicker(el, tickerItems(station, cur));
    for (const el of root.querySelectorAll('[data-live="msg-remaining"]')) {
      const message = messagesById.get(el.dataset.messageId);
      if (!message) continue;
      set(el, formatRemaining(message, realNow));
      el.closest(".radio-message")?.classList.toggle("expired", !isMessageActive(message, realNow));
    }
    root.classList.toggle("is-playing", playing);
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
      case "toggle-hud": return game.settings.set(MODULE_ID, "hudHidden", !game.settings.get(MODULE_ID, "hudHidden"));
      case "hud-hide":
        ui.notifications.info(t("HudHiddenNotice"));
        return game.settings.set(MODULE_ID, "hudHidden", true);
      case "hud-smaller":
      case "hud-bigger": {
        const index = HUD_SIZES.indexOf(hudSize()) + (target.dataset.radioAction === "hud-bigger" ? 1 : -1);
        if ((index < 0) || (index >= HUD_SIZES.length)) return;
        return game.settings.set(MODULE_ID, "hudSize", HUD_SIZES[index]);
      }
      case "open-config": return openConfigWindow();
      case "add-now": return addMessagesFromUI(target, false);
      case "add-queue": return addMessagesFromUI(target, true);
      case "msg-start": return startQueued(target.dataset.messageId);
      case "msg-up": return moveQueued(target.dataset.messageId, -1);
      case "msg-down": return moveQueued(target.dataset.messageId, 1);
      case "msg-to-queue": return queueMessage(target.dataset.messageId);
      case "clear-expired": return clearExpired();
      case "force-tune": {
        const select = root.querySelector("[data-force-station]");
        return forceTuneAll(id ?? select?.value);
      }
      case "force-off": return forceOffAll();
      case "rearm-message": return rearmMessage(target.dataset.messageId);
      case "delete-message": return deleteMessage(target.dataset.messageId);
    }
  });

  root.addEventListener("input", event => {
    if (event.target.dataset?.radioInput === "volume") player.applyVolume(Number(event.target.value));
  });
  root.addEventListener("change", event => {
    const el = event.target;
    const data = el.dataset ?? {};
    if (data.radioInput === "volume") return game.settings.set(MODULE_ID, "volume", Number(el.value));
    if (data.radioConfig) {
      el.blur();
      let value = el.value;
      if (el.type === "checkbox") value = el.checked;
      else if (el.type === "number") value = Number(el.value) || 0;
      return saveConfig({ [data.radioConfig]: value });
    }
    if (data.messageField) {
      const id = el.closest("[data-message-id]")?.dataset.messageId;
      if (el.tagName === "SELECT") el.blur();
      if (id) return updateMessage(id, data.messageField, el.value);
    }
  });
  root.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    const data = event.target.dataset ?? {};
    if (data.messageField || (data.radioConfig && event.target.tagName === "INPUT")) {
      event.preventDefault();
      event.target.blur();
    }
    // Ctrl+Enter in the bulk box = put the messages on air now
    else if (("newMessages" in data) && event.ctrlKey) {
      event.preventDefault();
      addMessagesFromUI(event.target, false);
    }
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

/* -------------------------------------------- */
/*  On-screen overlay (HUD)                     */
/* -------------------------------------------- */

/** Overlay sizes, smallest first: minimised bar, compact display, the full radio set with station dots. */
const HUD_SIZES = ["min", "normal", "large"];

function hudSize() {
  const value = game.settings.get(MODULE_ID, "hudSize");
  return HUD_SIZES.includes(value) ? value : "normal";
}

const hud = {
  /** @type {HTMLElement|null} */
  el: null,
  flashUntil: 0,
  flashTimer: null,

  get visible() {
    if (!game.ready) return false;
    return getConfig().overlay && !game.settings.get(MODULE_ID, "hudHidden") && !!player.stationId;
  },

  render() {
    if (!this.visible) {
      this.el?.remove();
      this.el = null;
      return;
    }
    if (!this.el) {
      this.el = document.createElement("div");
      this.el.id = "radio-stations-hud";
      document.body.append(this.el);
      activateUI(this.el);
      this._bindDrag(this.el);
    }
    const el = this.el;
    const cfg = getConfig();
    const station = canSee(player.station) ? player.station : null;
    const size = hudSize();
    const sizeIndex = HUD_SIZES.indexOf(size);
    const classes = ["radio-hud", "radio-live-root", `radio-skin-${cfg.skin}`, `size-${size}`];
    if (size === "min") classes.push("minimized");
    if (isPaused()) classes.push("is-paused");
    if (!station) classes.push("no-signal");
    if (Date.now() < this.flashUntil) classes.push("tuning");
    if (el.classList.contains("is-playing")) classes.push("is-playing");
    el.className = classes.join(" ");
    el.style.setProperty("--radio-accent", station?.color || DEFAULT_COLORS[0]);

    const freq = station ? fmtFreq(station.frequency) : "--.-";
    const name = station ? station.name : t("NoSignal");
    const eq = Array.from({ length: 7 }, () => "<i></i>").join("");
    const large = size === "large";
    const sizeButtons = `
            <a data-radio-action="hud-smaller" class="${sizeIndex === 0 ? "disabled" : ""}" data-tooltip="${esc(t("HudSmaller"))}"><i class="fa-solid fa-minus"></i></a>
            <a data-radio-action="hud-bigger" class="${sizeIndex === HUD_SIZES.length - 1 ? "disabled" : ""}" data-tooltip="${esc(t("HudBigger"))}"><i class="fa-solid fa-plus"></i></a>`;
    const head = large ? `
        <div class="radio-hud-head radio-hud-handle" data-tooltip="${esc(t("HudDrag"))}">
          <span class="radio-hud-title"><i class="${ICON}"></i> ${esc(t("Title"))}</span>
          <span class="radio-hud-eq">${isPaused() ? `<i class="fa-solid fa-pause radio-hud-pause"></i>` : eq}</span>
          <span class="radio-hud-buttons">
            ${sizeButtons}
            <a data-radio-action="hud-hide" data-tooltip="${esc(t("HudHide"))}"><i class="fa-solid fa-xmark"></i></a>
          </span>
        </div>` : `
        <div class="radio-hud-head radio-hud-handle" data-tooltip="${esc(t("HudDrag"))}">
          ${station?.logo ? `<img class="radio-hud-logo" src="${esc(station.logo)}" alt="">` : ""}
          <span class="radio-hud-freq">${freq}<small>FM</small></span>
          <span class="radio-hud-name">${esc(name)}</span>
          <span class="radio-hud-eq">${isPaused() ? `<i class="fa-solid fa-pause radio-hud-pause"></i>` : eq}</span>
          <span class="radio-hud-buttons">
            <a data-radio-action="seek-prev" data-tooltip="${esc(t("SeekPrev"))}"><i class="fa-solid fa-backward-step"></i></a>
            <a data-radio-action="seek-next" data-tooltip="${esc(t("SeekNext"))}"><i class="fa-solid fa-forward-step"></i></a>
            ${sizeButtons}
            <a data-radio-action="hud-hide" data-tooltip="${esc(t("HudHide"))}"><i class="fa-solid fa-xmark"></i></a>
          </span>
        </div>`;
    if (large) {
      el.innerHTML = `
      <div class="radio-hud-frame">
        ${head}
        <div class="radio-stations-root radio-hud-large radio-skin-${cfg.skin}">${renderRadioSet(getContext(), { overlay: true })}</div>
      </div>`;
      this._position();
      tick();
      return;
    }
    el.innerHTML = `
      <div class="radio-hud-frame">
        ${head}
        <div class="radio-hud-body">
          <div class="radio-hud-track"><i class="fa-solid fa-music"></i><span data-live="track"></span></div>
          <div class="radio-ticker" data-live="ticker"><div class="radio-ticker-track"></div></div>
          <div class="radio-hud-foot">
            <span data-live="elapsed"></span>
            <div class="radio-progress"><span class="radio-progress-bar" data-live="bar"></span></div>
            <span data-live="total"></span>
          </div>
        </div>
      </div>`;
    this._position();
    tick();
  },

  /** Short "tuning" glitch when the station changes. */
  flash() {
    this.flashUntil = Date.now() + 1200;
    this.el?.classList.add("tuning");
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.el?.classList.remove("tuning"), 1250);
  },

  _position() {
    const el = this.el;
    const pos = game.settings.get(MODULE_ID, "hudPosition") ?? {};
    if (Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
      const rect = el.getBoundingClientRect();
      el.style.left = `${Math.min(Math.max(0, pos.left), Math.max(0, window.innerWidth - rect.width))}px`;
      el.style.top = `${Math.min(Math.max(0, pos.top), Math.max(0, window.innerHeight - rect.height))}px`;
      el.style.bottom = "auto";
    }
    else {
      el.style.left = "";
      el.style.top = "";
      el.style.bottom = "";
    }
  },

  _bindDrag(el) {
    el.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      if (!event.target.closest(".radio-hud-handle") || event.target.closest("[data-radio-action]")) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const dx = event.clientX - rect.left;
      const dy = event.clientY - rect.top;
      el.classList.add("dragging");
      const move = e => {
        el.style.left = `${Math.min(Math.max(0, e.clientX - dx), window.innerWidth - rect.width)}px`;
        el.style.top = `${Math.min(Math.max(0, e.clientY - dy), window.innerHeight - rect.height)}px`;
        el.style.bottom = "auto";
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        el.classList.remove("dragging");
        game.settings.set(MODULE_ID, "hudPosition", { left: parseFloat(el.style.left), top: parseFloat(el.style.top) });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
  }
};

/* -------------------------------------------- */

/** True while the GM is typing in the configuration section — re-rendering would wipe the input. */
function configHasFocus() {
  const active = document.activeElement;
  return !!active?.closest?.(".radio-config") && active.matches("input, select, textarea");
}
let renderDeferred = false;

const renderRadio = debounce(() => {
  hud.render();
  if (configHasFocus()) {
    if (!renderDeferred) {
      renderDeferred = true;
      document.addEventListener("focusout", () => {
        setTimeout(() => {
          if (!renderDeferred || configHasFocus()) return;
          renderDeferred = false;
          renderRadio();
        }, 0);
      }, { once: true });
    }
    return;
  }
  if (configApp?.rendered) configApp.render();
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

function editorHTML(values, isEdit, fixedPlaylists = null) {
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
    <div class="form-group radio-logo-field">
      <label>${esc(t("Field.Logo"))}</label>
      <div class="form-fields">
        <img class="radio-logo-preview" src="${esc(values.logo || "")}" ${values.logo ? "" : "hidden"} alt="">
        <input type="text" name="logo" value="${esc(values.logo || "")}" placeholder="${esc(t("Field.LogoHint"))}">
        <button type="button" class="radio-pick-logo" data-radio-pick-logo data-tooltip="${esc(t("Field.LogoBrowse"))}"><i class="fa-solid fa-file-image"></i></button>
      </div>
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
    ${fixedPlaylists ? `
    <fieldset>
      <legend>${esc(t("Field.Playlists"))}</legend>
      <p class="hint">${esc(t("Field.ImportPlaylistsHint"))}</p>
      <ul class="radio-playlist-fixed">${fixedPlaylists.map(n => `<li><i class="fa-solid fa-list"></i> ${esc(n)}</li>`).join("")}</ul>
    </fieldset>` : `
    <fieldset>
      <legend>${esc(t("Field.Playlists"))}</legend>
      <p class="hint">${esc(t("Field.PlaylistsHint"))}</p>
      <div class="radio-playlist-list">${playlistList}</div>
    </fieldset>`}
  </div>`;
}

/** Logo picker in the station editor: opens Foundry's file browser (v12 global FilePicker, v13 namespaced). */
function bindLogoPicker() {
  const preview = field => {
    const img = field.closest(".radio-logo-field")?.querySelector(".radio-logo-preview");
    if (!img) return;
    img.src = field.value || "";
    img.hidden = !field.value;
  };
  document.addEventListener("click", event => {
    const button = event.target.closest("[data-radio-pick-logo]");
    if (!button) return;
    event.preventDefault();
    const input = button.closest(".form-fields")?.querySelector('input[name="logo"]');
    if (!input) return;
    const Picker = foundry.applications?.apps?.FilePicker?.implementation ?? globalThis.FilePicker;
    if (!Picker) return;
    const picker = new Picker({
      type: "image",
      current: input.value || "",
      callback: path => {
        input.value = path;
        preview(input);
      }
    });
    picker.render(true);
  });
  document.addEventListener("change", event => {
    if (event.target.matches?.('.radio-logo-field input[name="logo"]')) preview(event.target);
  });
}

function readEditor(form) {
  const el = name => form.elements.namedItem(name);
  return {
    name: String(el("stationName")?.value ?? "").trim(),
    frequency: Number.parseFloat(el("frequency")?.value),
    order: el("order")?.value === "shuffle" ? "shuffle" : "sequential",
    color: el("color")?.value || DEFAULT_COLORS[0],
    logo: String(el("logo")?.value ?? "").trim(),
    hidden: !!el("hidden")?.checked,
    restart: !!el("restart")?.checked,
    playlists: Array.from(form.querySelectorAll('input[name="playlists"]:checked')).map(i => i.value)
  };
}

function validateEditor(data, stationId, { needPlaylists = true } = {}) {
  if (!data.name) return t("Warn.Name");
  if (!Number.isFinite(data.frequency) || data.frequency <= 0) return t("Warn.Frequency");
  const taken = getStations().find(s => (s.id !== stationId) && (fmtFreq(s.frequency) === fmtFreq(data.frequency)));
  if (taken) return t("Warn.FrequencyTaken", { freq: fmtFreq(data.frequency), name: taken.name });
  if (needPlaylists && !data.playlists.length) return t("Warn.Playlists");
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
    logo: station.logo || "",
    hidden: !!station.hidden,
    restart: false,
    playlists: station.playlists.slice()
  } : {
    name: "",
    frequency: fmtFreq(nextFreeFrequency()),
    order: "sequential",
    color: DEFAULT_COLORS[getStations().length % DEFAULT_COLORS.length],
    logo: "",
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
    logo: data.logo || "",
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

/**
 * Station editor for playlists that do not exist yet (used by the Music Importer): the same form,
 * but instead of the playlist checklist it lists the names of the playlists the import will create.
 * Resolves to the station settings (without playlists), or null when cancelled.
 * @param {{name?: string, playlistNames?: string[]}} options
 */
async function promptStation({ name = "", playlistNames = [] } = {}) {
  if (!game.user.isGM) {
    ui.notifications.warn(t("NoGM"));
    return null;
  }
  const DialogV2 = foundry.applications.api.DialogV2;
  const names = (playlistNames ?? []).filter(Boolean);
  let values = {
    name: String(name ?? ""),
    frequency: fmtFreq(nextFreeFrequency()),
    order: "sequential",
    color: DEFAULT_COLORS[getStations().length % DEFAULT_COLORS.length],
    logo: "",
    hidden: false,
    restart: false,
    playlists: []
  };
  while (true) {
    let data;
    try {
      data = await DialogV2.wait({
        window: { title: t("Create"), icon: ICON },
        classes: ["radio-stations-dialog"],
        position: { width: 460 },
        content: editorHTML(values, false, names.length ? names : [t("Field.ImportNewPlaylist")]),
        buttons: [
          {
            action: "save",
            label: t("Field.ImportContinue"),
            icon: "fa-solid fa-tower-broadcast",
            default: true,
            callback: (event, button) => readEditor(button.form)
          },
          { action: "cancel", label: t("Cancel"), icon: "fa-solid fa-xmark" }
        ],
        rejectClose: false
      });
    } catch(err) {
      return null;
    }
    if (!data || (typeof data !== "object")) return null;
    const error = validateEditor(data, null, { needPlaylists: false });
    if (error) {
      ui.notifications.warn(error);
      values = { ...data, frequency: Number.isFinite(data.frequency) ? data.frequency : "" };
      continue;
    }
    delete data.playlists;
    delete data.restart;
    return data;
  }
}

/**
 * Create a station from settings returned by promptStation() and the given playlists.
 * If the frequency got taken in the meantime, the next free one is used.
 * @returns {Promise<object|null>} the saved station
 */
async function createStation(data, playlistIds) {
  if (!game.user.isGM) {
    ui.notifications.warn(t("NoGM"));
    return null;
  }
  const playlists = (playlistIds ?? []).filter(id => game.playlists.has(id));
  if (!playlists.length) {
    ui.notifications.warn(t("Warn.Playlists"));
    return null;
  }
  const input = {
    name: String(data?.name ?? "").trim() || game.playlists.get(playlists[0]).name,
    frequency: Number.parseFloat(data?.frequency),
    order: data?.order === "shuffle" ? "shuffle" : "sequential",
    color: data?.color || DEFAULT_COLORS[getStations().length % DEFAULT_COLORS.length],
    logo: String(data?.logo ?? "").trim(),
    hidden: !!data?.hidden,
    restart: false,
    playlists
  };
  if (validateEditor(input, null)) {
    const freq = nextFreeFrequency();
    if (Number.isFinite(input.frequency) && input.frequency > 0) {
      ui.notifications.warn(t("Warn.FrequencyMoved", { from: fmtFreq(input.frequency), to: fmtFreq(freq) }));
    }
    input.frequency = freq;
  }
  const before = new Set(getStations().map(s => s.id));
  await saveStation(null, input);
  return foundry.utils.deepClone(getStations().find(s => !before.has(s.id)) ?? null);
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
  bindLogoPicker();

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

  game.settings.register(MODULE_ID, "config", {
    scope: "world",
    config: false,
    type: Object,
    default: { skin: DEFAULT_SKIN, overlay: true },
    onChange: () => renderRadio()
  });

  game.settings.register(MODULE_ID, "messages", {
    scope: "world",
    config: false,
    type: Array,
    default: [],
    onChange: () => renderRadio()
  });

  game.settings.register(MODULE_ID, "hudHidden", {
    scope: "client",
    config: false,
    type: Boolean,
    default: false,
    onChange: () => renderRadio()
  });

  game.settings.register(MODULE_ID, "hudSize", {
    scope: "client",
    config: false,
    type: String,
    default: "normal",
    onChange: () => renderRadio()
  });

  game.settings.register(MODULE_ID, "hudPosition", {
    scope: "client",
    config: false,
    type: Object,
    default: {}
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

Hooks.once("ready", async () => {
  game.socket.on(SOCKET, onSocket);
  await syncClock();
  await migrateTimestamps();
  setInterval(syncClock, 10 * 60 * 1000);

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
    messages: () => foundry.utils.deepClone(getMessages()),
    addMessage: (text, minutes = 10, stationId = "") => addMessage(text, minutes, stationId),
    addMessages: (lines, options = {}) => addMessages(lines, options),
    queueMessages: (lines, options = {}) => addMessages(lines, { ...options, queue: true }),
    startNextInQueue: () => {
      const next = getMessages().find(m => m.queued);
      return next ? startQueued(next.id) : null;
    },
    switchAllPlayers: stationId => forceTuneAll(stationId),
    switchAllPlayersOff: () => forceOffAll(),
    openConfig: () => openConfigWindow(),
    openStationEditor: () => openStationEditor(),
    promptStation: (options = {}) => promptStation(options),
    createStation: (data, playlistIds) => createStation(data, playlistIds),
    removeMessage: id => deleteMessage(id),
    setSkin: skin => saveConfig({ skin }),
    skins: () => SKINS.slice(),
    player
  };
});
