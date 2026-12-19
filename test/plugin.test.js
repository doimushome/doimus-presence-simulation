"use strict";

const { test, describe, afterEach } = require("node:test");
const assert = require("node:assert");

const plugin = require("../index.js");

afterEach(() => plugin.stop());

const STATUS_ID = "doimus-presence-simulation";
const HISTORY_FILE = "history.json";
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE = Date.now();
const YESTERDAY = plugin.__dayKey(BASE - DAY_MS);

// Fake hub API with every cross-device member the orchestrator contract needs.
function makeHarness(config, opts = {}) {
  const h = {
    registered: [], updates: [], commands: [], logs: [],
    snapshotHandler: null, eventHandler: null, commandHandler: null, actionHandler: null,
  };
  h.api = {
    registerDevice: (d) => h.registered.push(d),
    updateDeviceState: (id, st) => h.updates.push({ id, st }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      if (opts.devices) h.snapshot(opts.devices);
    },
    onDeviceSnapshot: (fn) => {
      h.snapshotHandler = fn;
      return () => { if (h.snapshotHandler === fn) h.snapshotHandler = null; };
    },
    onDeviceEvent: (fn) => {
      h.eventHandler = fn;
      return () => { if (h.eventHandler === fn) h.eventHandler = null; };
    },
    onCommand: (fn) => {
      h.commandHandler = fn;
      return () => { if (h.commandHandler === fn) h.commandHandler = null; };
    },
    onAction: (fn) => {
      h.actionHandler = fn;
      return () => { if (h.actionHandler === fn) h.actionHandler = null; };
    },
    getConfig: () => config,
    log: (level, msg) => h.logs.push({ level, msg }),
  };
  h.snapshot = (devices) => h.snapshotHandler && h.snapshotHandler(devices);
  h.emit = (ev) => h.eventHandler && h.eventHandler(ev);
  h.command = (id, key, value) => h.commandHandler && h.commandHandler(id, key, value);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().st;
  h.for = (id) => h.commands.filter((c) => c.id === id);
  return h;
}

function makeFs(initial) {
  const files = new Map();
  if (initial !== undefined) files.set(HISTORY_FILE, initial);
  const writes = [];
  const renames = [];
  const chmods = [];
  return {
    files, writes, renames, chmods,
    readFileSync(p) {
      if (!files.has(p)) {
        const err = new Error("missing file");
        err.code = "ENOENT";
        throw err;
      }
      return files.get(p);
    },
    mkdirSync() {},
    writeFileSync(p, data, opts) {
      writes.push({ path: p, data, mode: opts && opts.mode });
      files.set(p, data);
    },
    renameSync(from, to) {
      renames.push({ from, to });
      files.set(to, files.get(from));
      files.delete(from);
    },
    chmodSync(p, mode) {
      chmods.push({ path: p, mode });
    },
  };
}

function history(entries) {
  return JSON.stringify({
    entries: entries.map(({ deviceId, ms, key, value }) => ({
      deviceId, day: YESTERDAY, ms, key, value,
    })),
  });
}

function device(id, room, capabilities, values) {
  return { id, name: id, type: "light", room, capabilities, state: values };
}

function presence(count) {
  return {
    id: "people-at-home", name: "People at home", type: "sensor", room: "",
    capabilities: ["people_home"], state: { people_home: count },
  };
}

function boot(config, opts = {}) {
  plugin.__setFs(opts.fs || makeFs(opts.history));
  plugin.__setHistoryFile(HISTORY_FILE);
  const h = makeHarness(config, opts);
  plugin.start(config, h.api);
  plugin.__setNow(() => new Date(BASE));
  plugin.__setRandom(opts.random || (() => 0.5));
  return h;
}

function at(ms) {
  plugin.__setNow(() => new Date(BASE + ms));
  plugin.__tick();
}

const BASE_CONFIG = {
  device_ids: ["light-1"],
  history_days: 5,
  replay_interval_seconds: 3600,
  random_offset_seconds: 0,
};

describe("plugin-owned history", () => {
  test("records observed on/off and brightness changes from the mirror atomically", () => {
    const fs = makeFs();
    const h = boot({ ...BASE_CONFIG }, {
      fs,
      devices: [device("light-1", "Living room", ["on", "brightness"], { on: false, brightness: 40 })],
    });

    h.emit({ deviceId: "light-1", state: { on: true } });
    h.emit({ deviceId: "light-1", state: { brightness: 70 } });
    h.emit({ deviceId: "light-1", state: { brightness: 70 } }); // duplicate: no new record
    h.emit({ deviceId: "light-1", state: { on: true } });      // duplicate: no new record

    const saved = JSON.parse(fs.files.get(HISTORY_FILE));
    const keys = saved.entries.map((e) => [e.key, e.value]);
    assert.deepStrictEqual(keys, [
      ["on", false], ["brightness", 40], ["on", true], ["brightness", 70],
    ]);
    assert.ok(saved.entries.every((e) => e.deviceId === "light-1" && e.day));
    assert.strictEqual(fs.writes.length, 4);
    assert.ok(fs.writes.every((w) => w.mode === 0o600));
    assert.ok(fs.chmods.every((c) => c.path === `${HISTORY_FILE}.tmp` && c.mode === 0o600));
    assert.ok(fs.renames.every((r) => r.from === `${HISTORY_FILE}.tmp` && r.to === HISTORY_FILE));
  });

  test("old days are pruned on every write, not only at startup", () => {
    const fs = makeFs();
    const oldDay = plugin.__dayKey(BASE - 2 * DAY_MS);
    const saved = JSON.stringify({
      entries: [{ deviceId: "light-1", day: oldDay, ms: 60000, key: "on", value: false }],
    });
    const h = boot({ ...BASE_CONFIG, history_days: 2 }, {
      fs, history: saved,
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.emit({ deviceId: "light-1", state: { on: true } });
    const after = JSON.parse(fs.files.get(HISTORY_FILE));
    assert.ok(after.entries.every((e) => e.day >= YESTERDAY), "no stale day remains on disk");
  });

  test("history survives a restart through the injected read path", () => {
    const saved = history([{ deviceId: "light-1", ms: 60000, key: "on", value: true }]);
    boot(BASE_CONFIG, { history: saved });
    assert.strictEqual(plugin.__history().entries.length, 1);
    assert.strictEqual(plugin.__history().entries[0].value, true);
  });
});

describe("replay", () => {
  test("skips keys the target does not declare in capabilities", () => {
    const h = boot({ ...BASE_CONFIG, device_ids: ["light-1", "switch-1"] }, {
      history: history([
        { deviceId: "light-1", ms: 60000, key: "on", value: true },
        { deviceId: "light-1", ms: 61000, key: "brightness", value: 80 },
        { deviceId: "switch-1", ms: 61000, key: "brightness", value: 40 },
      ]),
      devices: [
        device("light-1", "Living room", ["on", "brightness"], { on: false, brightness: 20 }),
        { ...device("switch-1", "Hall", ["on"], { on: false }), type: "switch" },
      ],
    });
    h.command(STATUS_ID, "on", true);
    at(61100);

    assert.deepStrictEqual(h.for("light-1").map((c) => [c.key, c.value]), [
      ["on", true], ["brightness", 80],
    ]);
    assert.strictEqual(h.for("switch-1").length, 0, "brightness was never declared by the switch");
    assert.strictEqual(h.status().events_applied, 2);
  });

  test("human change pauses that device until the override window expires", () => {
    const h = boot({ ...BASE_CONFIG, override_minutes: 30 }, {
      history: history([
        { deviceId: "light-1", ms: 60000, key: "on", value: true },
        { deviceId: "light-1", ms: 120000, key: "on", value: false },
      ]),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.strictEqual(h.for("light-1").length, 1);

    h.emit({ deviceId: "light-1", state: { on: false } }); // a person switched it off
    at(121000);
    assert.strictEqual(h.for("light-1").length, 1, "second event skipped while paused");
    assert.ok(h.logs.some((l) => /changed by hand/.test(l.msg)));
  });

  test("schedules events across the virtual day and publishes elapsed/applied state", () => {
    const h = boot(BASE_CONFIG, {
      history: history([
        { deviceId: "light-1", ms: 60000, key: "on", value: true },
        { deviceId: "light-1", ms: 300000, key: "brightness", value: 40 },
        { deviceId: "light-1", ms: 900000, key: "on", value: false },
      ]),
      devices: [device("light-1", "Living room", ["on", "brightness"], { on: false, brightness: 100 })],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.strictEqual(h.for("light-1").length, 1);
    assert.strictEqual(h.status().elapsed_minutes, 1);
    assert.strictEqual(h.status().events_applied, 1);
    assert.ok(h.status().running);
    assert.strictEqual(h.status().source_day, YESTERDAY);

    at(301000);
    assert.strictEqual(h.status().events_applied, 2);
    at(901000);
    assert.strictEqual(h.for("light-1").length, 3);
    assert.strictEqual(h.status().events_applied, 3);
    assert.strictEqual(h.status().elapsed_minutes, 15);
  });

  test("room filter limits replay to matching rooms", () => {
    const h = boot({ ...BASE_CONFIG, device_ids: [], rooms: ["kitchen"] }, {
      history: history([
        { deviceId: "light-k", ms: 60000, key: "on", value: true },
        { deviceId: "light-h", ms: 60000, key: "on", value: true },
      ]),
      devices: [
        device("light-k", "Kitchen", ["on"], { on: false }),
        device("light-h", "Hallway", ["on"], { on: false }),
      ],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.strictEqual(h.for("light-k").length, 1);
    assert.strictEqual(h.for("light-h").length, 0);
  });
});

describe("presence gating", () => {
  const recorded = [{ deviceId: "light-1", ms: 60000, key: "on", value: true }];

  test("refuses to start while someone is home", () => {
    const h = boot(BASE_CONFIG, {
      history: history(recorded),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(1)],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);

    assert.strictEqual(h.for("light-1").length, 0);
    assert.strictEqual(h.status().running, false);
    assert.strictEqual(h.status().paused_by_presence, true);
    const card = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(card.metadata.subtitle, "Paused — someone is home");
  });

  test("someone returning stops an active replay and restores the devices", () => {
    const h = boot({ ...BASE_CONFIG, restore_on_stop: true }, {
      history: history(recorded),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(0)],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.deepStrictEqual(h.for("light-1"), [{ id: "light-1", key: "on", value: true }]);

    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.strictEqual(h.status().running, false);
    assert.strictEqual(h.for("light-1").pop().value, false, "restored without waiting for the next tick");

    at(121000);
    assert.strictEqual(h.for("light-1").length, 2, "no further replay while occupied");
    assert.ok(h.logs.some((l) => /Someone came home/.test(l.msg)));
  });

  test("an explicit opt-out allows replay while occupied", () => {
    const h = boot({ ...BASE_CONFIG, pause_when_people_home: false }, {
      history: history(recorded),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(2)],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.strictEqual(h.for("light-1").length, 1);
    assert.strictEqual(h.status().paused_by_presence, false);
  });
});

describe("lifecycle and status device", () => {
  test("publishes one virtual switch with state keys and a plain-language subtitle", () => {
    const ids = ["light-1", "light-2", "light-3"];
    const h = boot({ ...BASE_CONFIG, device_ids: ids }, {
      history: history(ids.map((deviceId) => ({
        deviceId, ms: 60000, key: "on", value: true,
      }))),
      devices: ids.map((id) => device(id, "Living room", ["on"], { on: false })),
    });
    const status = h.registered.find((d) => d.id === STATUS_ID);
    assert.ok(status, "status device registered");
    assert.strictEqual(status.metadata.virtual, true);
    assert.ok(status.capabilities.includes("on"));
    assert.strictEqual(status.metadata.subtitle, "Paused — replay is off");
    for (const key of ["running", "elapsed_minutes", "events_applied"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(status.state, key), key);
    }
    assert.strictEqual(new Set(h.registered.map((d) => d.id)).size, 1);

    h.command(STATUS_ID, "on", true);
    at(61000);
    const live = h.registered.filter((d) => d.id === STATUS_ID).pop();
    assert.strictEqual(live.metadata.subtitle, `Replaying ${YESTERDAY} — 3 lights active`);
    assert.strictEqual(h.status().running, true);
  });

  test("restore-on-stop writes original values and disposes every handler", () => {
    const h = boot({ ...BASE_CONFIG, restore_on_stop: true }, {
      history: history([{ deviceId: "light-1", ms: 60000, key: "on", value: true }]),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(61000);
    assert.deepStrictEqual(h.for("light-1"), [{ id: "light-1", key: "on", value: true }]);

    plugin.stop();
    assert.deepStrictEqual(h.for("light-1").pop(), { id: "light-1", key: "on", value: false });
    assert.strictEqual(h.snapshotHandler, null);
    assert.strictEqual(h.eventHandler, null);
    assert.strictEqual(h.commandHandler, null);
    h.command(STATUS_ID, "on", true);
    h.emit({ deviceId: "light-1", state: { on: true } });
    assert.strictEqual(h.for("light-1").length, 2, "no commands after teardown");
  });

  test("testConfig reports the recorded history", () => {
    const h = boot(BASE_CONFIG, {
      history: history([{ deviceId: "light-1", ms: 60000, key: "on", value: true }]),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    const result = h.actionHandler("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /recorded changes across \d+ day\(s\)/);
  });

  test("discover action lists real lights and switches, not virtual cards", () => {
    const h = boot(BASE_CONFIG, {
      devices: [
        device("light-1", "Living room", ["on"], { on: false }),
        device("switch-1", "Kitchen", ["on"], { on: false }),
        {
          ...device("other-processor", "", ["on"], { on: false }),
          metadata: { virtual: true },
        },
        presence(0),
      ],
    });
    const result = h.actionHandler("discover");
    assert.deepStrictEqual(
      result.candidates.map((c) => c.value).sort(),
      ["light-1", "switch-1"],
    );
    assert.ok(result.candidates.some((c) => c.label === "Living room · light-1"));
  });

  test("setConfig tears down and re-applies settings with the same api", () => {
    const h = boot(BASE_CONFIG, { devices: [device("light-1", "Living room", ["on"], { on: false })] });
    assert.strictEqual(h.api.getConfig().device_ids[0], "light-1");
    plugin.setConfig({ ...BASE_CONFIG, device_ids: ["other"] });
    assert.ok(h.logs.some((l) => /Choose device IDs|Mirrored/.test(l.msg)));
    assert.strictEqual(h.snapshotHandler !== null, true, "handlers are wired again");
  });
});
