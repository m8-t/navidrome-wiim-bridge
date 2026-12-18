import test from "node:test";
import assert from "node:assert/strict";
import {
  rmsDb, nextGainDb, dbToLinear, linearToDb, createGainMemory, createLeveller, DEFAULT_PARAMS,
} from "../../bridge/remote/leveller.js";

const near = (a, b, eps = 0.05) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

function sine(amplitude, n = 2048) {
  return Float32Array.from({ length: n }, (_, i) => amplitude * Math.sin((2 * Math.PI * 8 * i) / n));
}

test("rmsDb", () => {
  near(rmsDb(sine(1)), -3.01);
  near(rmsDb(sine(0.5)), -9.03);
  assert.equal(rmsDb(new Float32Array(16)), -Infinity);
  assert.equal(rmsDb(new Float32Array(0)), -Infinity);
});

test("db conversions", () => {
  near(dbToLinear(-6.0206), 0.5, 1e-4);
  near(linearToDb(0.5), -6.0206, 1e-3);
  assert.equal(linearToDb(0), -Infinity);
});

function run(measured, seconds, params, start = { gainDb: 0, estimateDb: null }, dt = 0.25) {
  let state = start;
  const trace = [state.gainDb];
  for (let t = 0; t < seconds; t += dt) {
    state = nextGainDb(state, measured, dt, params);
    trace.push(state.gainDb);
  }
  return { state, trace };
}

test("quiet source rises toward target, rate limited", () => {
  const { state, trace } = run(-26, 60);
  near(state.gainDb, 8, 0.01);
  for (let i = 1; i < trace.length; i += 1) {
    assert.ok(trace[i] - trace[i - 1] <= DEFAULT_PARAMS.upDbPerSecond * 0.25 + 1e-9);
  }
});

test("very quiet source clamps at max gain", () => {
  near(run(-45, 60).state.gainDb, 12, 1e-9);
});

test("loud source falls, rate limited, clamps at min", () => {
  const { state, trace } = run(-10, 30);
  near(state.gainDb, -8, 0.01);
  for (let i = 1; i < trace.length; i += 1) {
    assert.ok(trace[i - 1] - trace[i] <= DEFAULT_PARAMS.downDbPerSecond * 0.25 + 1e-9);
  }
  near(run(0, 30).state.gainDb, -12, 1e-9);
});

test("gated input holds gain and estimate", () => {
  const start = { gainDb: 5, estimateDb: -23 };
  assert.deepEqual(nextGainDb(start, -60, 0.25), start);
  assert.deepEqual(nextGainDb(start, -Infinity, 0.25), start);
});

test("estimate is seeded by the first measurement then smoothed", () => {
  const first = nextGainDb({ gainDb: 0, estimateDb: null }, -30, 0.25);
  assert.equal(first.estimateDb, -30);
  const second = nextGainDb(first, -20, 8);
  near(second.estimateDb, -30 + 10 * (1 - Math.exp(-1)), 1e-9);
});

function memStorage(initial) {
  const store = new Map(initial === undefined ? [] : [["k", initial]]);
  return { store, getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) };
}

test("gain memory get, set, rounding, persistence", () => {
  const storage = memStorage();
  const mem = createGainMemory(storage, "k");
  assert.equal(mem.get("a"), null);
  mem.set("a", 3.14159);
  assert.equal(mem.get("a"), 3.1);
  assert.equal(createGainMemory(storage, "k").get("a"), 3.1);
  mem.set("b", -2.26);
  assert.equal(createGainMemory(storage, "k").get("b"), -2.3);
});

test("gain memory evicts oldest beyond max", () => {
  const storage = memStorage();
  const mem = createGainMemory(storage, "k", 3);
  for (const id of ["1", "2", "3", "4"]) mem.set(id, 1);
  assert.equal(mem.get("1"), null);
  mem.set("2", 2);
  mem.set("5", 1);
  assert.equal(mem.get("3"), null);
  assert.equal(mem.get("2"), 2);
  assert.equal(createGainMemory(storage, "k", 3).get("5"), 1);
});

test("gain memory tolerates corrupt json and throwing storage", () => {
  for (const bad of ["{oops", "42", "null", '[["a","x"],5]']) {
    const mem = createGainMemory(memStorage(bad), "k");
    assert.equal(mem.get("a"), null);
    mem.set("a", 1);
    assert.equal(mem.get("a"), 1);
  }
  const throwing = { getItem() { throw new Error("no"); }, setItem() { throw new Error("full"); } };
  const mem = createGainMemory(throwing, "k");
  mem.set("a", 2);
  assert.equal(mem.get("a"), 2);
});

function fakeContext() {
  const created = [];
  const node = (type, extra = {}) => {
    const n = {
      type, connections: [], ...extra,
      connect(target) { this.connections.push(target); return target; },
    };
    created.push(n);
    return n;
  };
  const param = (value = 1) => ({
    value, calls: [],
    setTargetAtTime(v, t, c) { this.calls.push(["target", v, t, c]); this.value = v; },
    setValueAtTime(v, t) { this.calls.push(["set", v, t]); this.value = v; },
    cancelScheduledValues(t) { this.calls.push(["cancel", t]); },
  });
  class Ctx {
    constructor() {
      this.currentTime = 0;
      this.state = "suspended";
      this.destination = { type: "destination" };
      this.resumed = 0;
      this.closed = 0;
      Ctx.last = this;
    }
    createAnalyser() {
      const a = node("analyser", { level: -Infinity, fftSize: 0 });
      a.getFloatTimeDomainData = (buf) => {
        buf.fill(a.level === -Infinity ? 0 : dbToLinear(a.level) * Math.SQRT2);
        for (let i = 1; i < buf.length; i += 2) buf[i] = -buf[i];
      };
      this.analyser = a;
      return a;
    }
    createGain() { const g = node("gain", { gain: param() }); (this.gains ||= []).push(g); return g; }
    createDynamicsCompressor() {
      return node("compressor", {
        threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
      });
    }
    createMediaElementSource(audio) {
      if (this.sources?.some((s) => s.audio === audio)) throw new Error("already connected");
      const s = node("source", { audio });
      (this.sources ||= []).push(s);
      return s;
    }
    resume() { this.resumed += 1; this.state = "running"; return Promise.resolve(); }
    close() { this.closed += 1; return Promise.resolve(); }
  }
  return { Ctx, created };
}

function levellerHarness(options = {}) {
  const { Ctx } = fakeContext();
  const clock = { t: 0 };
  const timers = { fn: null, started: 0, cleared: 0 };
  const storage = memStorage();
  const leveller = createLeveller({
    AudioContextClass: options.noContext ? undefined : Ctx,
    storage,
    now: () => clock.t,
    setInterval: (fn) => { timers.fn = fn; timers.started += 1; return 1; },
    clearInterval: () => { timers.fn = null; timers.cleared += 1; },
  });
  const tick = (ms = 250) => { clock.t += ms; timers.fn(); };
  return { leveller, Ctx, clock, timers, storage, tick, ctx: () => Ctx.last };
}

test("graph order and idempotent attach", () => {
  const h = levellerHarness();
  const a = {};
  const b = {};
  h.leveller.attach(a);
  h.leveller.attach(a);
  h.leveller.attach(b);
  const ctx = h.ctx();
  assert.equal(ctx.sources.length, 2);
  const [level, out] = ctx.gains;
  const analyser = ctx.analyser;
  assert.equal(analyser.fftSize, 2048);
  for (const s of ctx.sources) assert.deepEqual(s.connections, [analyser, level]);
  assert.equal(level.connections[0].type, "compressor");
  const limiter = level.connections[0];
  assert.equal(limiter.threshold.value, -1.5);
  assert.equal(limiter.knee.value, 0);
  assert.equal(limiter.ratio.value, 20);
  assert.equal(limiter.attack.value, 0.003);
  assert.equal(limiter.release.value, 0.25);
  assert.deepEqual(limiter.connections, [out]);
  assert.deepEqual(out.connections, [ctx.destination]);
  assert.deepEqual(analyser.connections, []);
  assert.equal(h.leveller.available, true);
});

test("control loop raises a quiet track and applies the gain", () => {
  const h = levellerHarness();
  h.leveller.attach({});
  const ctx = h.ctx();
  ctx.analyser.level = -28;
  h.leveller.trackStarted("t1");
  assert.equal(h.timers.started, 1);
  for (let i = 0; i < 8; i += 1) h.tick();
  const level = ctx.gains[0].gain;
  const last = level.calls.at(-1);
  assert.equal(last[0], "target");
  near(linearToDb(last[1]), 4, 0.01);
  assert.equal(last[3], 0.1);
});

test("trackStarted uses the remembered gain, trackEnded stores after 20 s", () => {
  const h = levellerHarness();
  h.leveller.attach({});
  const ctx = h.ctx();
  const level = ctx.gains[0].gain;
  ctx.analyser.level = -28;
  h.leveller.trackStarted("short");
  for (let i = 0; i < 40; i += 1) h.tick();
  h.leveller.trackEnded("short");
  assert.equal(h.storage.store.get("remote.levelGains"), undefined);

  h.leveller.trackStarted("long");
  for (let i = 0; i < 100; i += 1) h.tick();
  h.leveller.trackEnded("long");
  const stored = JSON.parse(h.storage.store.get("remote.levelGains"));
  assert.equal(stored[0][0], "long");
  assert.ok(stored[0][1] > 5);

  h.leveller.trackStarted("other");
  const gainBefore = level.calls.at(-1);
  assert.equal(gainBefore[0], "target");
  h.leveller.trackEnded("other");

  const second = levellerHarness();
  second.storage.store.set("remote.levelGains", JSON.stringify([["known", 6.5]]));
  const again = createLeveller({
    AudioContextClass: second.Ctx, storage: second.storage,
    setInterval: () => 1, clearInterval() {},
  });
  again.attach({});
  again.trackStarted("known");
  const set = second.ctx().gains[0].gain.calls.at(-1);
  assert.equal(set[0], "set");
  near(linearToDb(set[1]), 6.5, 1e-6);
});

test("gain carries over between tracks without a stored value", () => {
  const h = levellerHarness();
  h.leveller.attach({});
  const ctx = h.ctx();
  const level = ctx.gains[0].gain;
  ctx.analyser.level = -28;
  h.leveller.trackStarted("a");
  for (let i = 0; i < 20; i += 1) h.tick();
  const callsBefore = level.calls.length;
  const before = linearToDb(level.calls.at(-1)[1]);
  h.leveller.trackStarted("b");
  assert.equal(level.calls.length, callsBefore);
  ctx.analyser.level = -28;
  h.tick();
  assert.ok(linearToDb(level.calls.at(-1)[1]) >= before - 1e-9);
});

test("setEnabled(false) resets to unity and stops the timer", () => {
  const h = levellerHarness();
  h.leveller.attach({});
  const level = h.ctx().gains[0].gain;
  h.ctx().analyser.level = -28;
  h.leveller.trackStarted("a");
  for (let i = 0; i < 8; i += 1) h.tick();
  h.leveller.setEnabled(false);
  assert.equal(h.timers.fn, null);
  assert.equal(level.value, 1);
  h.leveller.trackStarted("b");
  assert.equal(h.timers.fn, null);
  assert.equal(level.value, 1);
  h.leveller.setEnabled(true);
  assert.equal(h.timers.started, 2);
});

test("volume and mute go to the output gain", () => {
  const h = levellerHarness();
  h.leveller.setVolume(0.4);
  h.leveller.attach({});
  const out = h.ctx().gains[1].gain;
  assert.equal(out.value, 0.4);
  h.leveller.setVolume(0.7);
  assert.equal(out.calls.at(-1)[0], "target");
  assert.equal(out.calls.at(-1)[1], 0.7);
  h.leveller.setMuted(true);
  assert.equal(out.calls.at(-1)[1], 0);
  h.leveller.setMuted(false);
  assert.equal(out.calls.at(-1)[1], 0.7);
});

test("resume and destroy", () => {
  const h = levellerHarness();
  h.leveller.attach({});
  h.leveller.resume();
  assert.equal(h.ctx().resumed, 1);
  h.leveller.resume();
  assert.equal(h.ctx().resumed, 1);
  h.leveller.trackStarted("a");
  const ctx = h.ctx();
  h.leveller.destroy();
  assert.equal(ctx.closed, 1);
  assert.equal(h.timers.fn, null);
});

test("unavailable AudioContext is a safe no-op", () => {
  const h = levellerHarness({ noContext: true });
  assert.equal(h.leveller.available, false);
  for (const [name, args] of [["attach", [{}]], ["trackStarted", ["a"]], ["trackEnded", ["a"]],
    ["setVolume", [0.5]], ["setMuted", [true]], ["setEnabled", [false]], ["resume", []], ["destroy", []]]) {
    assert.doesNotThrow(() => h.leveller[name](...args), name);
  }
  class Broken { constructor() { throw new Error("blocked"); } }
  const broken = createLeveller({ AudioContextClass: Broken, storage: memStorage() });
  broken.attach({});
  assert.equal(broken.available, false);
  assert.doesNotThrow(() => broken.trackStarted("a"));
  class NoSource {
    constructor() { return Object.assign(new (fakeContext().Ctx)(), { createMediaElementSource() { throw new Error("x"); } }); }
  }
  const failing = createLeveller({ AudioContextClass: NoSource, storage: memStorage() });
  failing.attach({});
  assert.equal(failing.available, false);
});
