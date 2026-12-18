import test from "node:test";
import assert from "node:assert/strict";
import { createLocalJukebox, STORAGE_KEY } from "../../bridge/remote/localplayer.js";

function fakeAudio(name) {
  const handlers = {};
  let src = "";
  const audio = {
    name,
    preload: "",
    volume: 1,
    muted: false,
    currentTime: 0,
    duration: NaN,
    readyState: 0,
    plays: 0,
    pauses: 0,
    srcSets: [],
    rejectWith: null,
    get src() { return src; },
    set src(value) { src = value; this.srcSets.push(value); },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    removeEventListener(type, fn) { handlers[type] = (handlers[type] || []).filter((f) => f !== fn); },
    removeAttribute(attr) { if (attr === "src") src = ""; },
    load() {},
    pause() { this.pauses += 1; },
    play() {
      this.plays += 1;
      if (this.rejectWith) {
        const err = new Error("blocked");
        err.name = this.rejectWith;
        return Promise.reject(err);
      }
      return Promise.resolve();
    },
    fire(type) { for (const fn of [...(handlers[type] || [])]) fn({ type }); },
  };
  return audio;
}

function lcg(seed = 7) {
  let x = seed;
  return () => {
    x = (x * 1664525 + 1013904223) % 4294967296;
    return x / 4294967296;
  };
}

function harness(options = {}) {
  const audios = [];
  const scrobbles = [];
  const notices = [];
  const store = new Map(options.stored ? [[STORAGE_KEY, options.stored]] : []);
  const clock = { t: 0 };
  const lookups = { open: 0, peak: 0, calls: [] };
  const h = {
    audios, scrobbles, notices, store, clock, lookups, changes: 0,
    storage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, v); },
    },
  };
  const jukebox = createLocalJukebox({
    leveller: options.leveller,
    createAudio: () => {
      const audio = fakeAudio(`a${audios.length}`);
      audios.push(audio);
      return audio;
    },
    streamUrl: (id) => `/s/${id}`,
    getSong: options.getSong || (async (id) => {
      lookups.calls.push(id);
      lookups.open += 1;
      lookups.peak = Math.max(lookups.peak, lookups.open);
      await new Promise((resolve) => setImmediate(resolve));
      lookups.open -= 1;
      if (options.failIds && options.failIds.includes(id)) throw new Error("nope");
      return { id, title: `Title ${id}`, duration: options.duration ?? 200 };
    }),
    scrobble: (id, submission) => { scrobbles.push([id, submission]); },
    storage: h.storage,
    now: () => clock.t,
    random: options.random || lcg(),
    onChange: () => { h.changes += 1; },
    notify: (message) => { notices.push(message); },
  });
  h.jukebox = jukebox;
  h.run = async (action, params = {}, ids = []) => {
    const reply = await jukebox.control({ action, ...params }, ids);
    return reply.jukeboxStatus || reply.jukeboxPlaylist;
  };
  h.status = () => h.run("status");
  h.queue = async (n) => {
    await h.run("set", {}, Array.from({ length: n }, (_, i) => `id${i}`));
  };
  h.ids = async () => (await h.run("get")).entry.map((e) => e.id);
  h.first = audios[0];
  h.second = audios[1];
  h.live = () => audios.filter((a) => a.src);
  h.playTrack = (audio) => { audio.fire("playing"); };
  return h;
}

const idsOf = (n) => Array.from({ length: n }, (_, i) => `id${i}`);

test("reply shapes", async () => {
  const h = harness();
  const status = await h.run("status");
  assert.deepEqual(Object.keys(status).sort(), [
    "currentIndex", "gain", "muted", "playing", "position", "positionMs", "queueVersion",
    "repeat", "shuffle", "starting",
  ]);
  assert.equal(typeof status.queueVersion, "string");
  assert.equal(status.currentIndex, 0);
  assert.equal(status.playing, false);
  assert.equal(status.repeat, "off");
  const reply = await h.jukebox.control({ action: "set" }, ["id0", "id1"]);
  assert.ok(reply.jukeboxStatus);
  const list = await h.jukebox.control({ action: "get" }, []);
  assert.ok(list.jukeboxPlaylist);
  assert.deepEqual(list.jukeboxPlaylist.entry.map((e) => e.id), ["id0", "id1"]);
  assert.equal(list.jukeboxPlaylist.entry[0].title, "Title id0");
  assert.equal(list.jukeboxPlaylist.queueVersion, reply.jukeboxStatus.queueVersion);
  for (const action of ["add", "insert", "start", "stop", "clear"]) {
    const r = await h.jukebox.control({ action }, action === "add" || action === "insert" ? ["id9"] : []);
    assert.ok(r.jukeboxStatus, action);
  }
  await assert.rejects(() => h.jukebox.control({ action: "bogus" }, []), /unknown action/);
  await assert.rejects(() => h.jukebox.control({ action: "set" }, []), (e) => e.code === 10);
  await h.queue(3);
  await assert.rejects(() => h.jukebox.control({ action: "skip", index: 9 }, []), /out of range/);
  await assert.rejects(() => h.jukebox.control({ action: "setRepeat", repeat: "x" }, []), (e) => e.code === 10);
  const m = await h.jukebox.control({ action: "setMute", mute: "true" }, []);
  assert.equal(m.jukeboxStatus.muted, true);
  const g = await h.jukebox.control({ action: "setGain", gain: 0.25 }, []);
  assert.equal(g.jukeboxStatus.gain, 0.25);
});

test("set then start plays index 0 and starting lasts until playing", async () => {
  const h = harness();
  await h.queue(3);
  assert.equal(h.live().length, 0);
  const idle = await h.run("start");
  assert.equal(idle.playing, true);
  assert.equal(idle.starting, true);
  const [a] = h.live();
  assert.equal(a.src, "/s/id0");
  assert.equal(a.plays, 1);
  assert.equal((await h.status()).starting, true);
  h.playTrack(a);
  const s = await h.status();
  assert.equal(s.starting, false);
  assert.equal(s.playing, true);
  assert.ok(h.changes >= 1);
  await h.run("stop");
  assert.equal((await h.status()).playing, false);
  const resumed = await h.run("start");
  assert.equal(resumed.starting, false);
  assert.equal(a.plays, 2);
});

test("preload fills the standby only after playing", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("start");
  assert.equal(h.live().length, 1);
  const [a] = h.live();
  h.playTrack(a);
  const live = h.live();
  assert.equal(live.length, 2);
  const standby = live.find((x) => x !== a);
  assert.equal(standby.src, "/s/id1");
  assert.equal(standby.preload, "auto");
  assert.equal(standby.plays, 0);
});

test("ended starts the preloaded standby and prepares the following track", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const b = h.audios.find((x) => x !== a);
  a.fire("ended");
  assert.equal(b.plays, 1);
  assert.equal(b.srcSets.filter(Boolean).length, 1);
  let s = await h.status();
  assert.equal(s.currentIndex, 1);
  assert.equal(s.starting, true);
  assert.equal(a.src, "");
  h.playTrack(b);
  assert.equal(a.src, "/s/id2");
  assert.equal(h.scrobbles.filter(([, done]) => !done).map(([id]) => id).join(), "id0,id1");
  s = await h.status();
  assert.equal(s.starting, false);
});

test("skip to the preloaded track reuses the standby, elsewhere replaces it", async () => {
  const h = harness();
  await h.queue(5);
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const b = h.audios.find((x) => x !== a);
  await h.run("skip", { index: 1, offset: 0 });
  assert.equal(b.plays, 1);
  assert.equal(b.srcSets.filter(Boolean).length, 1);
  assert.equal(a.src, "");
  h.playTrack(b);
  assert.equal(a.src, "/s/id2");
  await h.run("skip", { index: 4, offset: 0 });
  assert.equal(a.plays, 1);
  assert.equal(h.live().length, 1);
  assert.equal(h.live()[0].src, "/s/id4");
  h.playTrack(h.live()[0]);
  assert.equal(h.live().length, 1);
  assert.equal((await h.status()).currentIndex, 4);
});

test("skip with an offset seeks once metadata is available", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const s = await h.run("skip", { index: 2, offset: 42 });
  const target = h.live().find((x) => x.src === "/s/id2");
  assert.equal(target.currentTime, 0);
  assert.equal(s.position, 42);
  target.readyState = 1;
  target.fire("loadedmetadata");
  assert.equal(target.currentTime, 42);
  target.currentTime = 43;
  assert.equal((await h.status()).position, 43);
  await h.run("skip", { index: 2, offset: 10 });
  assert.equal(target.currentTime, 10);
});

test("skip while stopped sets the track and start plays from there", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("skip", { index: 2, offset: 30 });
  assert.equal(h.live().length, 0);
  const s = await h.status();
  assert.equal(s.currentIndex, 2);
  assert.equal(s.position, 30);
  await h.run("start");
  const [a] = h.live();
  assert.equal(a.src, "/s/id2");
  a.readyState = 1;
  a.fire("loadedmetadata");
  assert.equal(a.currentTime, 30);
});

test("insert, remove and move around the current index", async () => {
  const h = harness();
  await h.queue(5);
  await h.run("skip", { index: 2, offset: 0 });
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const standby = () => h.live().find((x) => x !== a);
  assert.equal(standby().src, "/s/id3");

  await h.run("insert", {}, ["x1", "x2"]);
  assert.deepEqual(await h.ids(), ["id0", "id1", "id2", "x1", "x2", "id3", "id4"]);
  assert.equal(standby().src, "/s/x1");

  await h.run("remove", { index: 0 });
  assert.equal((await h.status()).currentIndex, 1);
  assert.equal(a.src, "/s/id2");
  assert.equal(standby().src, "/s/x1");

  await h.run("remove", { index: 2 });
  assert.equal(standby().src, "/s/x2");

  await h.run("move", { index: 4, toIndex: 2 });
  assert.deepEqual(await h.ids(), ["id1", "id2", "id4", "x2", "id3"]);
  assert.equal(standby().src, "/s/id4");

  await h.run("move", { index: 0, toIndex: 4 });
  assert.equal((await h.status()).currentIndex, 0);
  assert.equal((await h.ids())[0], "id2");
  await assert.rejects(() => h.run("move", { index: 0, toIndex: 2 }), /cannot move the playing track/);

  const removed = await h.run("remove", { index: 0 });
  assert.equal(removed.playing, false);
  assert.equal(removed.currentIndex, 0);
  assert.equal(h.live().length, 0);
  assert.equal((await h.ids())[0], "id4");
});

test("remove after the current track keeps playing and fixes the preload", async () => {
  const h = harness();
  await h.queue(4);
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  await h.run("remove", { index: 1 });
  const standby = h.live().find((x) => x !== a);
  assert.equal(standby.src, "/s/id2");
  assert.equal((await h.status()).playing, true);
  await h.run("remove", { index: 1 });
  assert.equal(h.live().find((x) => x !== a).src, "/s/id3");
  await h.run("remove", { index: 1 });
  assert.equal(h.live().length, 1);
});

test("repeat off stops after the last track and start replays it", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("start");
  let [a] = h.live();
  h.playTrack(a);
  a.fire("ended");
  const b = h.audios.find((x) => x !== a);
  h.playTrack(b);
  assert.equal(a.src, "");
  assert.equal(h.live().length, 1);
  b.fire("ended");
  const s = await h.status();
  assert.equal(s.playing, false);
  assert.equal(s.currentIndex, 1);
  assert.equal(h.live().length, 0);
  await h.run("start");
  assert.equal(h.live()[0].src, "/s/id1");
});

test("repeat all wraps to the first track", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("setRepeat", { repeat: "all" });
  await h.run("skip", { index: 1, offset: 0 });
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const standby = h.live().find((x) => x !== a);
  assert.equal(standby.src, "/s/id0");
  a.fire("ended");
  assert.equal(standby.plays, 1);
  assert.equal((await h.status()).currentIndex, 0);
});

test("repeat one preloads and replays the same track", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("setRepeat", { repeat: "one" });
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const b = h.audios.find((x) => x !== a);
  assert.equal(b.src, "/s/id0");
  a.fire("ended");
  assert.equal(b.plays, 1);
  assert.equal((await h.status()).currentIndex, 0);
  h.playTrack(b);
  assert.equal(h.scrobbles.filter(([id, done]) => id === "id0" && !done).length, 2);
  await h.run("setRepeat", { repeat: "off" });
  assert.equal(a.src, "/s/id1");
});

test("changing repeat re-evaluates the preload at the end of the queue", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("skip", { index: 1, offset: 0 });
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  assert.equal(h.live().length, 1);
  await h.run("setRepeat", { repeat: "all" });
  assert.equal(h.live().length, 2);
  await h.run("setRepeat", { repeat: "off" });
  assert.equal(h.live().length, 1);
});

test("shuffle reorders only the upcoming tracks and plays each once", async () => {
  const h = harness();
  await h.queue(8);
  await h.run("skip", { index: 2, offset: 0 });
  await h.run("start");
  const [a] = h.live();
  h.playTrack(a);
  const before = await h.run("status");
  const on = await h.run("setShuffle", { shuffle: "true" });
  assert.equal(on.shuffle, true);
  assert.notEqual(on.queueVersion, before.queueVersion);
  const order = await h.ids();
  assert.deepEqual(order.slice(0, 3), ["id0", "id1", "id2"]);
  assert.deepEqual([...order.slice(3)].sort(), ["id3", "id4", "id5", "id6", "id7"]);
  assert.notDeepEqual(order.slice(3), ["id3", "id4", "id5", "id6", "id7"]);
  const standby = h.live().find((x) => x !== a);
  assert.equal(standby.src, `/s/${order[3]}`);

  const played = [];
  let element = a;
  for (let i = 0; i < 5; i += 1) {
    const other = h.audios.find((x) => x !== element);
    element.fire("ended");
    h.playTrack(other);
    played.push(h.live().find((x) => x === other).src.slice(3));
    element = other;
  }
  assert.deepEqual(played, order.slice(3));
  assert.equal(new Set(played).size, 5);

  const off = await h.run("setShuffle", { shuffle: "false" });
  assert.equal(off.shuffle, false);
});

test("turning shuffle off restores the original order of the upcoming tracks", async () => {
  const h = harness();
  await h.queue(6);
  await h.run("setShuffle", { shuffle: "true" });
  assert.notDeepEqual(await h.ids(), idsOf(6));
  await h.run("setShuffle", { shuffle: "false" });
  assert.deepEqual(await h.ids(), idsOf(6));
  const version = (await h.status()).queueVersion;
  await h.run("setShuffle", { shuffle: "false" });
  assert.equal((await h.status()).queueVersion, version);
  await h.run("setShuffle", { shuffle: "true" });
  await h.run("set", {}, ["a", "b"]);
  assert.equal((await h.status()).shuffle, false);
});

test("an error advances once, three in a row stop playback", async () => {
  const h = harness();
  await h.queue(6);
  await h.run("start");
  const [a] = h.live();
  a.fire("error");
  let s = await h.status();
  assert.equal(s.currentIndex, 1);
  assert.equal(s.playing, true);
  h.live()[0].fire("error");
  s = await h.status();
  assert.equal(s.currentIndex, 2);
  assert.equal(s.playing, true);
  const active = h.live()[0];
  active.fire("error");
  s = await h.status();
  assert.equal(s.playing, false);
  assert.equal(s.starting, false);
  assert.equal(h.live().length, 0);
  assert.deepEqual(h.notices, ["Playback failed"]);
});

test("a successful track resets the failure count", async () => {
  const h = harness();
  await h.queue(8);
  await h.run("start");
  let element = h.live()[0];
  for (let round = 0; round < 3; round += 1) {
    element.fire("error");
    element = h.live()[0];
    element.fire("error");
    element = h.live()[0];
    element.fire("playing");
  }
  assert.equal((await h.status()).playing, true);
});

test("an error on the last track stops without wrapping", async () => {
  const h = harness();
  await h.queue(1);
  await h.run("start");
  h.live()[0].fire("error");
  assert.equal((await h.status()).playing, false);
});

test("scrobbles now playing at start and the submission once at half the duration", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("start");
  const [a] = h.live();
  a.duration = 100;
  a.fire("playing");
  assert.deepEqual(h.scrobbles, [["id0", false]]);
  a.fire("playing");
  assert.equal(h.scrobbles.length, 1);
  for (let t = 1; t <= 49; t += 1) {
    a.currentTime = t;
    a.fire("timeupdate");
  }
  assert.equal(h.scrobbles.length, 1);
  a.currentTime = 50;
  a.fire("timeupdate");
  assert.deepEqual(h.scrobbles[1], ["id0", true]);
  for (let t = 51; t <= 90; t += 1) {
    a.currentTime = t;
    a.fire("timeupdate");
  }
  assert.equal(h.scrobbles.filter(([, done]) => done).length, 1);
});

test("the submission is capped at 240 seconds and seeking does not count as playing", async () => {
  const h = harness();
  await h.queue(1);
  await h.run("start");
  const [a] = h.live();
  a.duration = 1200;
  a.fire("playing");
  a.currentTime = 500;
  a.fire("timeupdate");
  a.currentTime = 501;
  a.fire("timeupdate");
  assert.equal(h.scrobbles.filter(([, done]) => done).length, 0);
  for (let t = 502; t <= 739; t += 1) {
    a.currentTime = t;
    a.fire("timeupdate");
  }
  assert.equal(h.scrobbles.filter(([, done]) => done).length, 0);
  a.currentTime = 740;
  a.fire("timeupdate");
  assert.equal(h.scrobbles.filter(([, done]) => done).length, 1);
});

test("persistence saves queue changes and restores paused", async () => {
  const h = harness();
  await h.queue(4);
  await h.run("skip", { index: 2, offset: 15 });
  await h.run("setGain", { gain: 0.4 });
  await h.run("setMute", { mute: "true" });
  await h.run("setRepeat", { repeat: "all" });
  const saved = JSON.parse(h.store.get(STORAGE_KEY));
  assert.deepEqual(saved, {
    ids: idsOf(4), index: 2, position: 15, gain: 0.4, muted: true, shuffle: false, repeat: "all",
  });

  const h2 = harness({ stored: h.store.get(STORAGE_KEY) });
  const s = await h2.status();
  assert.equal(s.playing, false);
  assert.equal(s.currentIndex, 2);
  assert.equal(s.position, 15);
  assert.equal(s.gain, 0.4);
  assert.equal(s.muted, true);
  assert.equal(s.repeat, "all");
  assert.deepEqual(await h2.ids(), idsOf(4));
  assert.equal(h2.live().length, 0);
  assert.equal(h2.audios.every((x) => x.plays === 0), true);
  assert.equal(h2.audios[0].volume, 0.4);
  assert.equal(h2.audios[0].muted, true);
});

test("playback saves at most every five seconds", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("start");
  const [a] = h.live();
  a.fire("playing");
  let writes = 0;
  const original = h.storage.setItem;
  h.storage.setItem = (k, v) => { writes += 1; original(k, v); };
  h.jukebox.destroy();
  writes = 0;
  const h2 = harness();
  await h2.queue(2);
  await h2.run("start");
  const [b] = h2.live();
  b.fire("playing");
  let count = 0;
  const base = h2.storage.setItem;
  h2.storage.setItem = (k, v) => { count += 1; base(k, v); };
  h2.clock.t = 10_000;
  b.currentTime = 1;
  b.fire("timeupdate");
  assert.equal(count, 1);
  h2.clock.t = 12_000;
  b.currentTime = 2;
  b.fire("timeupdate");
  assert.equal(count, 1);
  h2.clock.t = 15_500;
  b.currentTime = 3;
  b.fire("timeupdate");
  assert.equal(count, 2);
  assert.equal(JSON.parse(h2.store.get(STORAGE_KEY)).position, 3);
});

test("a corrupt stored queue is ignored", async () => {
  const h = harness({ stored: "{nope" });
  assert.deepEqual(await h.ids(), []);
  const h2 = harness({ stored: JSON.stringify({ ids: ["a", "b"], index: 9, gain: 7, repeat: "zzz" }) });
  const s = await h2.status();
  assert.equal(s.currentIndex, 1);
  assert.equal(s.gain, 1);
  assert.equal(s.repeat, "off");
});

test("gain maps to volume on both elements and mute follows", async () => {
  const h = harness();
  await h.queue(2);
  const s = await h.run("setGain", { gain: 0.3 });
  assert.equal(s.gain, 0.3);
  assert.deepEqual(h.audios.map((x) => x.volume), [0.3, 0.3]);
  assert.equal((await h.run("setGain", { gain: 5 })).gain, 1);
  assert.equal((await h.run("setGain", { gain: -1 })).gain, 0);
  await h.run("setMute", { mute: "true" });
  assert.deepEqual(h.audios.map((x) => x.muted), [true, true]);
  await h.run("setMute", { mute: "false" });
  assert.deepEqual(h.audios.map((x) => x.muted), [false, false]);
  await h.run("setGain", { gain: 0.6 });
  await h.run("start");
  assert.equal(h.live()[0].volume, 0.6);
  assert.equal(h.audios[1].volume, 0.6);
});

test("the queue version changes with queue edits only", async () => {
  const h = harness();
  const versions = [];
  const version = async () => (await h.status()).queueVersion;
  await h.queue(4);
  versions.push(await version());
  await h.run("start");
  h.live()[0].fire("playing");
  await h.run("stop");
  await h.run("start");
  await h.run("skip", { index: 2, offset: 0 });
  await h.run("setGain", { gain: 0.2 });
  await h.run("setMute", { mute: "true" });
  await h.run("setRepeat", { repeat: "all" });
  await h.run("setShuffle", { shuffle: "false" });
  assert.equal(await version(), versions[0]);
  const edits = [
    ["add", {}, ["z"]],
    ["insert", {}, ["y"]],
    ["move", { index: 3, toIndex: 4 }],
    ["remove", { index: 4 }],
    ["setShuffle", { shuffle: "true" }],
    ["clear"],
  ];
  await h.run("skip", { index: 0, offset: 0 });
  let last = versions[0];
  for (const [action, params = {}, ids = []] of edits) {
    await h.run(action, params, ids);
    const now = await version();
    assert.notEqual(now, last, action);
    last = now;
  }
  await h.queue(2);
  assert.notEqual(await version(), last);
});

test("get caches songs, limits concurrency to six and tolerates failures", async () => {
  const h = harness({ failIds: ["id3"] });
  await h.queue(20);
  const list = (await h.run("get")).entry;
  assert.equal(list.length, 20);
  assert.deepEqual(list[3], { id: "id3", title: "Unknown track" });
  assert.equal(list[4].title, "Title id4");
  assert.equal(h.lookups.peak, 6);
  const before = h.lookups.calls.length;
  await h.run("get");
  assert.equal(h.lookups.calls.length, before + 1);
  assert.equal(h.lookups.calls.at(-1), "id3");
});

test("a blocked play reports not playing and tells the page", async () => {
  const h = harness();
  await h.queue(2);
  h.audios[0].rejectWith = "NotAllowedError";
  const s = await h.run("start");
  assert.equal(s.playing, true);
  await new Promise((resolve) => setImmediate(resolve));
  const after = await h.status();
  assert.equal(after.playing, false);
  assert.equal(after.starting, false);
  assert.deepEqual(h.notices, ["Tap play to start"]);
  h.audios[0].rejectWith = null;
  const again = await h.run("start");
  assert.equal(again.playing, true);
  assert.equal(h.audios[0].plays, 2);
});

test("clear and set stop playback and drop the preload", async () => {
  const h = harness();
  await h.queue(3);
  await h.run("start");
  h.live()[0].fire("playing");
  assert.equal(h.live().length, 2);
  const s = await h.run("clear");
  assert.equal(s.playing, false);
  assert.equal(h.live().length, 0);
  await h.queue(2);
  await h.run("start");
  assert.equal(h.live().length, 1);
  await h.run("set", {}, ["q"]);
  assert.equal(h.live().length, 0);
});

test("destroy pauses and silences the audio", async () => {
  const h = harness();
  await h.queue(2);
  await h.run("start");
  const [a] = h.live();
  a.fire("playing");
  h.jukebox.destroy();
  assert.equal(h.live().length, 0);
  const changes = h.changes;
  a.fire("ended");
  assert.equal(h.changes, changes);
});

function fakeLeveller(available = true) {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    available,
    calls,
    attach: rec("attach"),
    trackStarted: rec("trackStarted"),
    trackEnded: rec("trackEnded"),
    setVolume: rec("setVolume"),
    setMuted: rec("setMuted"),
    resume: rec("resume"),
  };
}

const names = (leveller, ...wanted) => leveller.calls.filter((c) => wanted.includes(c[0]));

test("leveller: elements attached once, volume goes to the leveller", async () => {
  const leveller = fakeLeveller();
  const h = harness({ leveller });
  assert.deepEqual(names(leveller, "attach").map((c) => c[1]), h.audios);
  assert.equal(h.audios.length, 2);
  await h.queue(2);
  await h.run("setGain", { gain: 0.3 });
  await h.run("setMute", { mute: true });
  for (const audio of h.audios) {
    assert.equal(audio.volume, 1);
    assert.equal(audio.muted, false);
  }
  assert.deepEqual(names(leveller, "setVolume").at(-1), ["setVolume", 0.3]);
  assert.deepEqual(names(leveller, "setMuted").at(-1), ["setMuted", true]);
  await h.run("start");
  assert.equal(names(leveller, "attach").length, 2);
});

test("leveller: resume on start and on a playing skip", async () => {
  const leveller = fakeLeveller();
  const h = harness({ leveller });
  await h.queue(3);
  await h.run("start");
  assert.equal(names(leveller, "resume").length, 1);
  await h.run("skip", { index: 2 });
  assert.equal(names(leveller, "resume").length, 2);
});

test("leveller: trackStarted and trackEnded across natural change and skip", async () => {
  const leveller = fakeLeveller();
  const h = harness({ leveller });
  await h.queue(3);
  await h.run("start");
  const seq = () => names(leveller, "trackStarted", "trackEnded").map((c) => c.join(":"));
  assert.deepEqual(seq(), []);
  const first = h.audios.find((a) => a.src);
  first.fire("playing");
  assert.deepEqual(seq(), ["trackStarted:id0"]);
  first.fire("playing");
  assert.deepEqual(seq(), ["trackStarted:id0"]);
  first.fire("ended");
  const second = h.audios.find((a) => a.src && a !== first);
  assert.deepEqual(seq(), ["trackStarted:id0", "trackEnded:id0"]);
  second.fire("playing");
  await h.run("skip", { index: 0 });
  assert.deepEqual(seq(), [
    "trackStarted:id0", "trackEnded:id0", "trackStarted:id1", "trackEnded:id1",
  ]);
  h.audios.find((a) => a.src).fire("playing");
  await h.run("stop");
  await h.run("clear");
  assert.deepEqual(seq().slice(-2), ["trackStarted:id0", "trackEnded:id0"]);
});

test("leveller: errors end the track", async () => {
  const leveller = fakeLeveller();
  const h = harness({ leveller });
  await h.queue(3);
  await h.run("start");
  const a = h.audios.find((x) => x.src);
  a.fire("playing");
  a.fire("error");
  assert.deepEqual(names(leveller, "trackEnded"), [["trackEnded", "id0"]]);
});

test("unavailable leveller keeps the old volume behaviour", async () => {
  for (const leveller of [undefined, fakeLeveller(false)]) {
    const h = harness({ leveller });
    await h.queue(2);
    await h.run("setGain", { gain: 0.3 });
    await h.run("setMute", { mute: true });
    for (const audio of h.audios) {
      assert.equal(audio.volume, 0.3);
      assert.equal(audio.muted, true);
    }
    await h.run("start");
    h.audios.find((a) => a.src).fire("playing");
    if (leveller) {
      assert.deepEqual(names(leveller, "setVolume", "setMuted", "trackStarted", "resume"), []);
    }
  }
});
