// Browser-side stand-in for the bridge's jukeboxControl: same actions, same reply shapes,
// playing through <audio> elements instead of the WiiM.

export const STORAGE_KEY = "remote.localQueue";
export const SAVE_EVERY_MS = 5000;
export const MAX_QUEUE = 1000;
export const MAX_IDS_PER_CALL = 500;
export const LOOKUP_CONCURRENCY = 6;
export const MAX_FAILURES = 3;
export const SCROBBLE_CAP_S = 240;
export const REPEAT_MODES = ["off", "all", "one"];

class ControlError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const missing = (name) => new ControlError(10, `Required parameter is missing: ${name}`);

function toBool(value, name) {
  if (value === undefined || value === null) throw missing(name);
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const text = String(value).trim().toLowerCase();
  if (text === "true" || text === "1") return true;
  if (text === "false" || text === "0") return false;
  throw new ControlError(10, `Invalid parameter: ${name}`);
}

function toInt(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new ControlError(10, `Invalid parameter: ${name}`);
  return n;
}

const clearSrc = (audio) => {
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
};

export function createLocalJukebox(deps) {
  const { createAudio, streamUrl, getSong, scrobble, storage, now, random, onChange } = deps;
  const notify = deps.notify || (() => {});
  const leveller = deps.leveller || null;
  const levelling = () => leveller !== null && leveller.available !== false;

  let ids = [];
  let keys = [];
  let nextKey = 0;
  let current = 0;
  let gain = 1;
  let muted = false;
  let shuffle = false;
  let repeat = "off";
  let version = 0;
  const boot = Math.floor(random() * 0xffffffff).toString(16).padStart(8, "0");

  const makeAudio = () => {
    const audio = createAudio();
    if (leveller) leveller.attach(audio);
    return audio;
  };
  let active = makeAudio();
  let standby = makeAudio();
  let levelId = null;
  let standbyKey = null;
  let loaded = false;
  let playing = false;
  let starting = false;
  let started = false;
  let pendingSeek = 0;
  let restPosition = 0;
  let failures = 0;
  let playedS = 0;
  let lastTime = null;
  let submitted = false;
  let lastSaveAt = -Infinity;
  let destroyed = false;
  const cache = new Map();
  const listeners = [];

  const bump = () => { version += 1; };
  const newKeys = (count) => Array.from({ length: count }, () => nextKey++);

  function endLevel() {
    if (levelId === null) return;
    const id = levelId;
    levelId = null;
    if (levelling()) leveller.trackEnded(id);
  }

  function resumeLevel() {
    if (levelling()) leveller.resume();
  }

  function applyOutput() {
    if (levelling()) {
      for (const audio of [active, standby]) {
        audio.volume = 1;
        audio.muted = false;
      }
      leveller.setVolume(gain);
      leveller.setMuted(muted);
      return;
    }
    for (const audio of [active, standby]) {
      audio.volume = gain;
      audio.muted = muted;
    }
  }

  function position() {
    if (!loaded || pendingSeek > 0) return restPosition;
    const t = Number(active.currentTime);
    return Number.isFinite(t) && t > 0 ? t : 0;
  }

  function status() {
    const seconds = position();
    return {
      currentIndex: current,
      playing,
      gain,
      position: Math.floor(seconds),
      positionMs: Math.round(seconds * 1000),
      starting,
      muted,
      shuffle,
      repeat,
      queueVersion: `${boot}:${version}`,
    };
  }

  function save() {
    if (destroyed) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify({
        ids, index: current, position: Math.floor(position()), gain, muted, shuffle, repeat,
      }));
    } catch {
      // storage full or blocked
    }
    lastSaveAt = now();
  }

  function restore() {
    let data;
    try {
      data = JSON.parse(storage.getItem(STORAGE_KEY));
    } catch {
      return;
    }
    if (!data || !Array.isArray(data.ids)) return;
    ids = data.ids.filter((id) => typeof id === "string").slice(0, MAX_QUEUE);
    keys = newKeys(ids.length);
    current = Math.min(Math.max(Number(data.index) || 0, 0), Math.max(ids.length - 1, 0));
    restPosition = Math.max(Number(data.position) || 0, 0);
    const g = Number(data.gain);
    gain = Number.isFinite(g) ? Math.min(Math.max(g, 0), 1) : 1;
    muted = data.muted === true;
    shuffle = data.shuffle === true;
    repeat = REPEAT_MODES.includes(data.repeat) ? data.repeat : "off";
  }

  function nextIndex(forError = false) {
    if (!ids.length) return null;
    if (repeat === "one" && !forError) return current;
    if (current + 1 < ids.length) return current + 1;
    return repeat !== "off" ? 0 : null;
  }

  function dropStandby() {
    if (standbyKey !== null || standby.src) clearSrc(standby);
    standbyKey = null;
  }

  function evaluatePreload() {
    if (destroyed) return;
    const next = loaded && started ? nextIndex() : null;
    const wanted = next === null ? null : keys[next];
    if (wanted === standbyKey) return;
    dropStandby();
    if (wanted === null) return;
    standby.preload = "auto";
    standby.src = streamUrl(ids[next]);
    standbyKey = wanted;
  }

  function resetTrack() {
    started = false;
    playedS = 0;
    lastTime = null;
    submitted = false;
  }

  function unload() {
    endLevel();
    clearSrc(active);
    dropStandby();
    loaded = false;
    playing = false;
    starting = false;
    resetTrack();
    pendingSeek = 0;
    restPosition = 0;
  }

  function attempt(audio) {
    let result;
    try {
      result = audio.play();
    } catch {
      return;
    }
    if (result && typeof result.catch === "function") {
      result.catch((err) => {
        if (destroyed || audio !== active) return;
        if (err && err.name === "AbortError") return;
        if (err && err.name === "NotAllowedError") {
          playing = false;
          starting = false;
          notify("Tap play to start");
          onChange();
        }
      });
    }
  }

  function seekWhenReady() {
    if (pendingSeek <= 0) return;
    if ((active.readyState || 0) >= 1) {
      active.currentTime = pendingSeek;
      restPosition = pendingSeek;
      pendingSeek = 0;
    }
  }

  // Loads track `index` on the active element (or promotes the preloaded standby) and plays it.
  function begin(index, seconds = 0) {
    endLevel();
    const preloaded = standbyKey !== null && standbyKey === keys[index];
    if (preloaded) {
      const old = active;
      active = standby;
      standby = old;
      clearSrc(standby);
      standbyKey = null;
    } else {
      dropStandby();
      clearSrc(active);
      active.src = streamUrl(ids[index]);
    }
    current = index;
    resetTrack();
    loaded = true;
    playing = true;
    starting = true;
    pendingSeek = seconds > 0 ? seconds : 0;
    restPosition = pendingSeek;
    applyOutput();
    seekWhenReady();
    attempt(active);
  }

  function advance(forError) {
    const next = nextIndex(forError);
    if (next === null) {
      unload();
      return;
    }
    begin(next);
  }

  function songDuration() {
    const d = Number(active.duration);
    if (Number.isFinite(d) && d > 0) return d;
    const song = cache.get(ids[current]);
    const fromSong = song ? Number(song.duration) : 0;
    return fromSong > 0 ? fromSong : 0;
  }

  const bind = (audio, type, fn) => {
    audio.addEventListener(type, fn);
    listeners.push([audio, type, fn]);
  };

  function wire(audio) {
    bind(audio, "playing", () => {
      if (destroyed || audio !== active) return;
      starting = false;
      failures = 0;
      if (!started) {
        started = true;
        playing = true;
        if (levelling()) {
          levelId = ids[current];
          leveller.trackStarted(levelId);
        }
        lastTime = Number(audio.currentTime) || 0;
        try {
          scrobble(ids[current], false);
        } catch {
          // best effort
        }
        evaluatePreload();
      }
      onChange();
    });
    bind(audio, "loadedmetadata", () => {
      if (destroyed || audio !== active) return;
      seekWhenReady();
    });
    bind(audio, "timeupdate", () => {
      if (destroyed || audio !== active || !loaded) return;
      const t = Number(audio.currentTime) || 0;
      if (lastTime !== null) {
        const delta = t - lastTime;
        if (delta > 0 && delta <= 2.5 && playing && !starting) playedS += delta;
      }
      lastTime = t;
      if (!submitted && started) {
        const duration = songDuration();
        const need = Math.min(duration > 0 ? duration / 2 : SCROBBLE_CAP_S, SCROBBLE_CAP_S);
        if (playedS >= need) {
          submitted = true;
          try {
            scrobble(ids[current], true);
          } catch {
            // best effort
          }
        }
      }
      if (now() - lastSaveAt >= SAVE_EVERY_MS) save();
    });
    bind(audio, "ended", () => {
      if (destroyed || audio !== active || !loaded) return;
      advance(false);
      save();
      onChange();
    });
    bind(audio, "error", () => {
      if (destroyed || audio !== active || !loaded || !audio.src) return;
      failures += 1;
      if (failures >= MAX_FAILURES) {
        failures = 0;
        unload();
        notify("Playback failed");
      } else {
        advance(true);
      }
      onChange();
    });
  }

  function requireIndex(index) {
    if (index === null) throw missing("index");
    if (index < 0 || index >= ids.length) throw new ControlError(0, "index out of range");
    return index;
  }

  function checkRoom(kept, incoming) {
    if (kept + incoming > MAX_QUEUE) throw new ControlError(0, `queue is full (max ${MAX_QUEUE} tracks)`);
  }

  function requireIds(list) {
    if (!list || !list.length) throw missing("id");
    if (list.length > MAX_IDS_PER_CALL) {
      throw new ControlError(0, `too many ids in one call (max ${MAX_IDS_PER_CALL})`);
    }
    return list.map(String);
  }

  function queueChanged() {
    bump();
    evaluatePreload();
    save();
  }

  const actions = {
    get() {},
    status() {},
    set(p, list) {
      const added = requireIds(list);
      checkRoom(0, added.length);
      unload();
      ids = added;
      nextKey = 0;
      keys = newKeys(added.length);
      shuffle = false;
      current = 0;
      queueChanged();
    },
    add(p, list) {
      const added = requireIds(list);
      checkRoom(ids.length, added.length);
      ids.push(...added);
      keys.push(...newKeys(added.length));
      queueChanged();
    },
    insert(p, list) {
      const added = requireIds(list);
      checkRoom(ids.length, added.length);
      if (!ids.length) {
        ids.push(...added);
        keys.push(...newKeys(added.length));
      } else {
        const after = current + 1;
        ids.splice(after, 0, ...added);
        keys.splice(after, 0, ...newKeys(added.length));
      }
      queueChanged();
    },
    start() {
      if (!ids.length) return;
      resumeLevel();
      if (loaded) {
        playing = true;
        applyOutput();
        attempt(active);
        return;
      }
      begin(current, restPosition > 3 ? restPosition : 0);
    },
    stop() {
      playing = false;
      starting = false;
      if (loaded) active.pause();
      save();
    },
    skip(p) {
      const target = requireIndex(toInt(p.index, "index"));
      const seconds = Math.max(toInt(p.offset, "offset") || 0, 0);
      if (!loaded) {
        current = target;
        restPosition = seconds;
        evaluatePreload();
        save();
        return;
      }
      if (target === current) {
        active.currentTime = seconds;
        pendingSeek = 0;
        restPosition = seconds;
        lastTime = null;
        save();
        return;
      }
      if (playing) {
        resumeLevel();
        begin(target, seconds);
      } else {
        unload();
        current = target;
        restPosition = seconds;
      }
      evaluatePreload();
      save();
    },
    remove(p) {
      const target = requireIndex(toInt(p.index, "index"));
      if (loaded && target === current) unload();
      ids.splice(target, 1);
      keys.splice(target, 1);
      if (target < current) current -= 1;
      current = Math.min(current, Math.max(ids.length - 1, 0));
      queueChanged();
    },
    clear() {
      unload();
      ids = [];
      keys = [];
      nextKey = 0;
      shuffle = false;
      current = 0;
      queueChanged();
    },
    move(p) {
      const index = toInt(p.index, "index");
      const toIndex = toInt(p.toIndex, "toIndex");
      if (index === null) throw missing("index");
      if (toIndex === null) throw missing("toIndex");
      const source = requireIndex(index);
      const target = requireIndex(toIndex);
      if (source === target) return;
      if (source === current) throw new ControlError(0, "cannot move the playing track");
      const playingKey = keys[current];
      ids.splice(target, 0, ...ids.splice(source, 1));
      keys.splice(target, 0, ...keys.splice(source, 1));
      current = keys.indexOf(playingKey);
      queueChanged();
    },
    setShuffle(p) {
      const enabled = toBool(p.shuffle, "shuffle");
      if (!enabled && !shuffle) return;
      const first = current + 1;
      const upcoming = [];
      for (let i = first; i < ids.length; i += 1) upcoming.push(i);
      const order = [...upcoming];
      if (enabled) {
        for (let i = order.length - 1; i > 0; i -= 1) {
          const j = Math.floor(random() * (i + 1));
          [order[i], order[j]] = [order[j], order[i]];
        }
      } else {
        order.sort((a, b) => keys[a] - keys[b]);
      }
      const same = order.every((value, i) => value === upcoming[i]);
      shuffle = enabled;
      if (same) {
        save();
        return;
      }
      const nextIds = order.map((i) => ids[i]);
      const nextKeys = order.map((i) => keys[i]);
      ids.splice(first, nextIds.length, ...nextIds);
      keys.splice(first, nextKeys.length, ...nextKeys);
      queueChanged();
    },
    setRepeat(p) {
      if (p.repeat === undefined || p.repeat === null) throw missing("repeat");
      const value = String(p.repeat).trim().toLowerCase();
      if (!REPEAT_MODES.includes(value)) throw new ControlError(10, "Invalid parameter: repeat");
      repeat = value;
      evaluatePreload();
      save();
    },
    setGain(p) {
      if (p.gain === undefined || p.gain === null) throw missing("gain");
      const value = Number(p.gain);
      if (!Number.isFinite(value)) throw new ControlError(10, "Invalid parameter: gain");
      gain = Math.min(Math.max(value, 0), 1);
      applyOutput();
      save();
    },
    setMute(p) {
      muted = toBool(p.mute, "mute");
      applyOutput();
      save();
    },
  };

  async function entries() {
    const wanted = [...new Set(ids)].filter((id) => !cache.has(id));
    const pending = wanted[Symbol.iterator]();
    const failed = new Set();
    const work = async () => {
      for (const id of pending) {
        try {
          const song = await getSong(id);
          if (song && song.id !== undefined) cache.set(id, song);
          else failed.add(id);
        } catch {
          failed.add(id);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(LOOKUP_CONCURRENCY, wanted.length) }, work),
    );
    return ids.map((id) => cache.get(id) || { id, title: "Unknown track" });
  }

  async function control(params = {}, list = []) {
    const action = params.action;
    if (!action) throw missing("action");
    if (!Object.hasOwn(actions, action)) throw new ControlError(0, "unknown action");
    actions[action](params, list);
    if (action === "get") return { jukeboxPlaylist: { ...status(), entry: await entries() } };
    return { jukeboxStatus: status() };
  }

  function destroy() {
    if (destroyed) return;
    save();
    destroyed = true;
    for (const [audio, type, fn] of listeners) {
      if (audio.removeEventListener) audio.removeEventListener(type, fn);
    }
    endLevel();
    clearSrc(active);
    clearSrc(standby);
    playing = false;
  }

  restore();
  wire(active);
  wire(standby);
  applyOutput();

  return { control, destroy };
}
