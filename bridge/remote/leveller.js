// Slow automatic volume levelling for the browser output: a gain stage driven by the measured
// loudness of the playing audio, followed by a limiter and the user's volume.

export const DEFAULT_PARAMS = {
  targetDb: -18,
  gateDb: -50,
  windowSeconds: 8,
  minGainDb: -12,
  maxGainDb: 12,
  downDbPerSecond: 6,
  upDbPerSecond: 2,
};

export const MEMORY_KEY = "remote.levelGains";
export const MIN_MEASURED_S = 20;
const TICK_MS = 250;
const MAX_DT_S = 1;
const FFT_SIZE = 2048;

export const dbToLinear = (db) => 10 ** (db / 20);
export const linearToDb = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

export function rmsDb(samples) {
  const n = samples ? samples.length : 0;
  if (!n) return -Infinity;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += samples[i] * samples[i];
  return linearToDb(Math.sqrt(sum / n));
}

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

export function nextGainDb(state, measuredDb, dtSeconds, params = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const { gainDb } = state;
  const estimate = Number.isFinite(state.estimateDb) ? state.estimateDb : null;
  if (!Number.isFinite(measuredDb) || measuredDb < p.gateDb) {
    return { gainDb, estimateDb: estimate };
  }
  const dt = Math.max(dtSeconds, 0);
  const estimateDb = estimate === null
    ? measuredDb
    : estimate + (measuredDb - estimate) * (1 - Math.exp(-dt / p.windowSeconds));
  const wanted = clamp(p.targetDb - estimateDb, p.minGainDb, p.maxGainDb);
  const delta = wanted - gainDb;
  const next = delta >= 0
    ? gainDb + Math.min(delta, p.upDbPerSecond * dt)
    : gainDb - Math.min(-delta, p.downDbPerSecond * dt);
  return { gainDb: next, estimateDb };
}

export function createGainMemory(storage, key = MEMORY_KEY, max = 2000) {
  let entries = new Map();
  try {
    const data = JSON.parse(storage.getItem(key));
    if (Array.isArray(data)) {
      for (const pair of data) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && Number.isFinite(pair[1])) {
          entries.set(pair[0], pair[1]);
        }
      }
    }
  } catch {
    entries = new Map();
  }
  while (entries.size > max) entries.delete(entries.keys().next().value);

  return {
    get(id) {
      const value = entries.get(String(id));
      return value === undefined ? null : value;
    },
    set(id, gainDb) {
      if (!Number.isFinite(gainDb)) return;
      const k = String(id);
      entries.delete(k);
      entries.set(k, Math.round(gainDb * 10) / 10);
      while (entries.size > max) entries.delete(entries.keys().next().value);
      try {
        storage.setItem(key, JSON.stringify([...entries]));
      } catch {
        // storage full or blocked
      }
    },
  };
}

const NOOP_LEVELLER = {
  available: false,
  attach() {},
  trackStarted() {},
  trackEnded() {},
  setVolume() {},
  setMuted() {},
  setEnabled() {},
  resume() {},
  destroy() {},
};

export function createLeveller({
  AudioContextClass, storage, now = () => Date.now(),
  setInterval: setTimer = globalThis.setInterval, clearInterval: clearTimer = globalThis.clearInterval,
  params = {},
} = {}) {
  if (typeof AudioContextClass !== "function") return { ...NOOP_LEVELLER };
  const p = { ...DEFAULT_PARAMS, ...params };
  const memory = createGainMemory(storage || { getItem: () => null, setItem() {} });

  let available = true;
  let context = null;
  let analyser = null;
  let levelGain = null;
  let outputGain = null;
  let buffer = null;
  const attached = new WeakSet();

  let enabled = true;
  let volume = 1;
  let muted = false;
  let state = { gainDb: 0, estimateDb: null };
  let trackId = null;
  let playing = false;
  let measuredS = 0;
  let lastTick = 0;
  let timer = null;

  function ensureContext() {
    if (context) return true;
    try {
      const ctx = new AudioContextClass();
      const bus = ctx.createAnalyser();
      bus.fftSize = FFT_SIZE;
      const level = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -1.5;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.25;
      const out = ctx.createGain();
      out.gain.value = muted ? 0 : volume;
      level.connect(limiter);
      limiter.connect(out);
      out.connect(ctx.destination);
      context = ctx;
      analyser = bus;
      levelGain = level;
      outputGain = out;
      buffer = new Float32Array(FFT_SIZE);
      return true;
    } catch {
      available = false;
      return false;
    }
  }

  function applyLevel(immediate) {
    if (!levelGain) return;
    const target = dbToLinear(state.gainDb);
    const param = levelGain.gain;
    if (immediate) {
      param.cancelScheduledValues(context.currentTime);
      param.setValueAtTime(target, context.currentTime);
    } else {
      param.setTargetAtTime(target, context.currentTime, 0.1);
    }
  }

  function tick() {
    if (!analyser || !enabled || !playing) return;
    const t = now();
    const dt = clamp((t - lastTick) / 1000, 0, MAX_DT_S);
    lastTick = t;
    analyser.getFloatTimeDomainData(buffer);
    const measured = rmsDb(buffer);
    if (Number.isFinite(measured) && measured >= p.gateDb) measuredS += dt;
    state = nextGainDb(state, measured, dt, p);
    applyLevel(false);
  }

  function startTimer() {
    if (timer !== null || !enabled || !playing || !available) return;
    lastTick = now();
    timer = setTimer(tick, TICK_MS);
  }

  function stopTimer() {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  }

  function remember() {
    if (trackId !== null && enabled && measuredS >= MIN_MEASURED_S) memory.set(trackId, state.gainDb);
  }

  function safe(fn) {
    return (...args) => {
      if (!available) return undefined;
      try {
        return fn(...args);
      } catch {
        return undefined;
      }
    };
  }

  const api = {
    get available() { return available; },
    attach: (audio) => {
      if (!available || !audio || attached.has(audio)) return;
      if (!ensureContext()) return;
      try {
        const source = context.createMediaElementSource(audio);
        source.connect(analyser);
        source.connect(levelGain);
        attached.add(audio);
      } catch {
        available = false;
      }
    },
    trackStarted: safe((id) => {
      remember();
      trackId = id;
      measuredS = 0;
      playing = true;
      state = { gainDb: state.gainDb, estimateDb: null };
      if (enabled) {
        const remembered = memory.get(id);
        if (remembered !== null) {
          state = { gainDb: clamp(remembered, p.minGainDb, p.maxGainDb), estimateDb: null };
          applyLevel(true);
        }
      }
      startTimer();
    }),
    trackEnded: safe((id) => {
      if (id !== trackId) return;
      remember();
      trackId = null;
      measuredS = 0;
      playing = false;
      stopTimer();
    }),
    setVolume: safe((linear) => {
      volume = clamp(Number(linear) || 0, 0, 1);
      if (outputGain) outputGain.gain.setTargetAtTime(muted ? 0 : volume, context.currentTime, 0.02);
    }),
    setMuted: safe((value) => {
      muted = Boolean(value);
      if (outputGain) outputGain.gain.setTargetAtTime(muted ? 0 : volume, context.currentTime, 0.02);
    }),
    setEnabled: safe((value) => {
      enabled = Boolean(value);
      if (!enabled) {
        stopTimer();
        measuredS = 0;
        state = { gainDb: 0, estimateDb: null };
        applyLevel(true);
      } else {
        startTimer();
      }
    }),
    resume: safe(() => {
      if (context && context.state === "suspended") {
        const result = context.resume();
        if (result && typeof result.catch === "function") result.catch(() => {});
      }
    }),
    destroy: () => {
      stopTimer();
      playing = false;
      if (context) {
        const closing = context.close();
        if (closing && typeof closing.catch === "function") closing.catch(() => {});
        context = null;
        analyser = null;
        levelGain = null;
        outputGain = null;
      }
      available = false;
    },
  };
  return api;
}
