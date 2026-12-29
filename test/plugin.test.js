"use strict";

const { test, describe, afterEach } = require("node:test");
const assert = require("node:assert");

const plugin = require("../index.js");

afterEach(() => {
  plugin.__setFs(null);
  plugin.__setHistoryFile(null);
  plugin.__setScriptFile(null);
  plugin.__setNow(null);
  plugin.__setRandom(null);
  plugin.stop();
});

const STATUS_ID = "doimus-presence-simulation";
const HISTORY_FILE = "history.json";
const SCRIPT_FILE = "script.json";
const DAY_MS = 24 * 60 * 60 * 1000;
// Local noon, so clock-anchored replay has clear before/after windows.
const BASE = new Date(2026, 11, 20, 12, 0, 0).getTime();
const DAY_START = new Date(BASE).setHours(0, 0, 0, 0);
const YESTERDAY = plugin.__dayKey(BASE - DAY_MS);

function day(offset) {
  return plugin.__dayKey(DAY_START + offset * DAY_MS);
}

function msOf(hh, mm = 0) {
  return (hh * 60 + mm) * 60000;
}

function clockAt(hh, mm = 0, dayOffset = 0) {
  return () => new Date(DAY_START + dayOffset * DAY_MS + msOf(hh, mm));
}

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
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.for = (id) => h.commands.filter((c) => c.id === id);
  return h;
}

function makeFs(initial = {}) {
  const files = new Map(Object.entries(initial));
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
    entries: entries.map(({ deviceId, h = 18, m = 0, key, value, dayOffset = -1 }) => ({
      deviceId, day: day(dayOffset), ms: msOf(h, m), key, value,
    })),
  });
}

function scriptEntry(deviceId, name, { hOn, mOn = 0, hOff = null, mOff = 0, brightness = null, daysSeen = 3 }) {
  return {
    deviceId,
    name,
    onMs: msOf(hOn, mOn),
    offMs: hOff == null ? null : msOf(hOff, mOff),
    brightness,
    daysSeen,
  };
}

function scriptFile({ learning = true, proposal = null, accepted = null } = {}) {
  return JSON.stringify({
    learning,
    proposal: proposal && { createdAt: BASE - 2 * DAY_MS, devices: proposal },
    accepted: accepted && { createdAt: BASE - 2 * DAY_MS, acceptedAt: BASE - DAY_MS, devices: accepted },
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
  const initial = {};
  if (opts.history !== undefined) initial[HISTORY_FILE] = opts.history;
  if (opts.script !== undefined) initial[SCRIPT_FILE] = opts.script;
  const fs = opts.fs || makeFs(initial);
  plugin.__setFs(fs);
  plugin.__setHistoryFile(HISTORY_FILE);
  plugin.__setScriptFile(SCRIPT_FILE);
  const h = makeHarness(config, opts);
  plugin.__setNow(() => new Date(BASE));
  plugin.__setRandom(opts.random || (() => 0.5));
  plugin.start(config, h.api);
  h.fs = fs;
  return h;
}

function at(hh, mm = 0, dayOffset = 0) {
  plugin.__setNow(clockAt(hh, mm, dayOffset));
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
    assert.ok(fs.writes.some((w) => w.mode === 0o600));
    assert.ok(fs.chmods.every((c) => c.path === `${HISTORY_FILE}.tmp` && c.mode === 0o600));
    assert.ok(fs.renames.every((r) => r.from === `${HISTORY_FILE}.tmp` && r.to === HISTORY_FILE));
  });

  test("learning off stops recording and the toggle persists", () => {
    const h = boot(BASE_CONFIG, {
      script: scriptFile({ learning: false }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    assert.strictEqual(h.status().learning, false);
    assert.strictEqual(h.card().metadata.subtitle, "Learning off");

    h.emit({ deviceId: "light-1", state: { on: true } });
    assert.strictEqual((plugin.__history().entries || []).length, 0, "nothing recorded while learning is off");

    h.command(STATUS_ID, "learning", true);
    assert.strictEqual(h.status().learning, true);
    assert.strictEqual(JSON.parse(h.fs.files.get(SCRIPT_FILE)).learning, true);
    h.emit({ deviceId: "light-1", state: { on: true } });
    assert.strictEqual(plugin.__history().entries.length, 1);
  });

  test("old days are pruned on every write, not only at startup", () => {
    const oldDay = day(-3);
    const saved = JSON.stringify({
      entries: [{ deviceId: "light-1", day: oldDay, ms: 60000, key: "on", value: false }],
    });
    const h = boot({ ...BASE_CONFIG, history_days: 2 }, {
      history: saved,
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.emit({ deviceId: "light-1", state: { on: true } });
    const after = JSON.parse(h.fs.files.get(HISTORY_FILE));
    assert.ok(after.entries.every((e) => e.day >= day(-1)), "no stale day remains on disk");
  });

  test("history survives a restart through the injected read path", () => {
    const saved = history([{ deviceId: "light-1", h: 14, key: "on", value: true }]);
    boot(BASE_CONFIG, { history: saved });
    assert.strictEqual(plugin.__history().entries.length, 1);
    assert.strictEqual(plugin.__history().entries[0].value, true);
  });
});

describe("learning into a per-device script", () => {
  const sampleHistory = history([
    // three past days: on ~18:00-18:10 (median 18:05), off ~23:00-23:20 (median 23:10)
    { deviceId: "light-1", h: 18, m: 0, key: "on", value: true, dayOffset: -3 },
    { deviceId: "light-1", h: 18, m: 0, key: "brightness", value: 60, dayOffset: -3 },
    { deviceId: "light-1", h: 23, m: 0, key: "on", value: false, dayOffset: -3 },
    { deviceId: "light-1", h: 18, m: 5, key: "on", value: true, dayOffset: -2 },
    { deviceId: "light-1", h: 18, m: 5, key: "brightness", value: 70, dayOffset: -2 },
    { deviceId: "light-1", h: 23, m: 10, key: "on", value: false, dayOffset: -2 },
    { deviceId: "light-1", h: 18, m: 10, key: "on", value: true, dayOffset: -1 },
    { deviceId: "light-1", h: 18, m: 10, key: "brightness", value: 80, dayOffset: -1 },
    { deviceId: "light-1", h: 23, m: 20, key: "on", value: false, dayOffset: -1 },
    // an unselected device and today's partial day must be ignored
    { deviceId: "light-2", h: 19, key: "on", value: true, dayOffset: -1 },
    { deviceId: "light-1", h: 9, key: "on", value: true, dayOffset: 0 },
  ]);

  test("start_learning builds one median entry per selected device and waits for acceptance", () => {
    const h = boot(BASE_CONFIG, {
      history: sampleHistory,
      devices: [
        device("light-1", "Living room", ["on", "brightness"], { on: false }),
        device("light-2", "Kitchen", ["on"], { on: false }),
      ],
    });

    const result = h.actionHandler("start_learning");
    assert.strictEqual(result.ok, true);

    const script = plugin.__script();
    assert.strictEqual(script.proposal.devices.length, 1);
    const entry = script.proposal.devices[0];
    assert.strictEqual(entry.deviceId, "light-1");
    assert.strictEqual(entry.name, "Living room · light-1");
    assert.strictEqual(entry.onMs, msOf(18, 5));
    assert.strictEqual(entry.offMs, msOf(23, 10));
    assert.strictEqual(entry.brightness, 70);
    assert.strictEqual(entry.daysSeen, 3);
    assert.strictEqual(script.accepted, null, "nothing is accepted without review");

    assert.strictEqual(h.status().script_status, "proposed");
    assert.strictEqual(h.status().can_replay, false);
    assert.strictEqual(h.card().metadata.subtitle, "Script ready to review — 1 device");
    const sections = h.card().metadata.ui.sections;
    const review = sections.find((s) => s.title.startsWith("Script ready to review"));
    assert.ok(review, "descriptor exposes the review section");
    assert.deepStrictEqual(review.rows.map((r) => r.key), [
      "proposal_row_0", "accept_script", "discard_script",
    ]);
    const accept = review.rows.find((r) => r.key === "accept_script");
    assert.strictEqual(accept.invoke, "action");
    assert.strictEqual(accept.primary, true);
    assert.strictEqual(h.card().metadata.ui.primary_toggle_gate.hint, "Accept the script to enable replay");
    assert.strictEqual(h.status().proposal_row_0, "18:05 → 23:10 · 70% · 3 days");
    assert.ok(!("start_learning" in h.status()), "momentary keys never enter device state");

    const accepted = h.actionHandler("accept_script");
    assert.strictEqual(accepted.ok, true);
    assert.strictEqual(script.proposal, null);
    assert.ok(script.accepted);
    assert.strictEqual(script.accepted.devices.length, 1);
    assert.strictEqual(h.status().script_status, "accepted");
    assert.strictEqual(h.status().can_replay, true);
    assert.strictEqual(h.card().metadata.subtitle, "Replay off — script accepted");
    assert.ok(h.card().metadata.ui.sections.some((s) => s.title === "Accepted script"));
    assert.strictEqual(JSON.parse(h.fs.files.get(SCRIPT_FILE)).accepted.devices.length, 1);
  });

  test("discard clears the proposal without touching an accepted script", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 14, hOff: 15 })];
    const proposal = [scriptEntry("light-1", "Living room · light-1", { hOn: 18, hOff: 23 })];
    const h = boot(BASE_CONFIG, {
      script: scriptFile({ learning: true, proposal, accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.actionHandler("discard_script");
    assert.strictEqual(plugin.__script().proposal, null);
    assert.ok(plugin.__script().accepted, "accepted script kept");
    assert.strictEqual(h.status().script_status, "accepted");
  });

  test("start_learning refuses with a visible reason when learning is off or history is empty", () => {
    const off = boot(BASE_CONFIG, {
      script: scriptFile({ learning: false }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    const offResult = off.actionHandler("start_learning");
    assert.strictEqual(offResult.ok, false);
    assert.strictEqual(offResult.message, "Turn learning on first");
    assert.strictEqual(off.status().learning_status, "Turn learning on first");
    assert.ok(
      !off.card().metadata.ui.sections.some((s) =>
        s.rows.some((r) => r.key === "start_learning")),
      "Start is hidden while learning is off",
    );

    plugin.stop();
    const empty = boot(BASE_CONFIG, {
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    const emptyResult = empty.actionHandler("start_learning");
    assert.strictEqual(emptyResult.ok, false);
    assert.match(empty.status().learning_status, /Not enough history/);
    assert.strictEqual(empty.status().script_status, "none");
    assert.strictEqual(empty.card().metadata.ui.primary_toggle_gate.hint,
      "Start learning and accept a script to enable replay");
  });
});

describe("replay runs the accepted script", () => {
  test("applies learned ON/OFF/brightness at their clock times and skips undeclared keys", () => {
    const accepted = [
      scriptEntry("light-1", "Living room · light-1", { hOn: 14, hOff: 15, brightness: 70 }),
      scriptEntry("switch-1", "Hall · switch-1", { hOn: 14, hOff: 15, brightness: 40 }),
    ];
    const h = boot({ ...BASE_CONFIG, device_ids: ["light-1", "switch-1"] }, {
      script: scriptFile({ accepted }),
      devices: [
        device("light-1", "Living room", ["on", "brightness"], { on: false, brightness: 20 }),
        { ...device("switch-1", "Hall", ["on"], { on: false }), type: "switch" },
      ],
    });

    h.command(STATUS_ID, "on", true);
    assert.strictEqual(h.status().running, true);
    assert.strictEqual(h.status().events_applied, 0);

    at(14, 1);
    assert.deepStrictEqual(h.for("light-1").map((c) => [c.key, c.value]), [
      ["on", true], ["brightness", 70],
    ]);
    assert.deepStrictEqual(h.for("switch-1").map((c) => [c.key, c.value]), [["on", true]]);
    assert.strictEqual(h.status().events_applied, 3);
    assert.strictEqual(h.status().devices_active, 2);
    assert.strictEqual(h.card().metadata.subtitle, "Replaying — 2 lights active");

    at(15, 1);
    assert.deepStrictEqual(h.for("light-1").map((c) => [c.key, c.value]), [
      ["on", true], ["brightness", 70], ["on", false],
    ]);
    assert.strictEqual(h.status().devices_active, 0);
    assert.strictEqual(h.card().metadata.subtitle, "Replaying — no lights active");
    assert.ok(h.status().elapsed_minutes > 0);
  });

  test("starting midway through an ON window switches the device on immediately", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 11, hOff: 13 })];
    const h = boot(BASE_CONFIG, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);
    assert.deepStrictEqual(h.for("light-1"), [{ id: "light-1", key: "on", value: true }]);
    at(13, 1);
    assert.deepStrictEqual(h.for("light-1").pop(), { id: "light-1", key: "on", value: false });
  });

  test("a window that already ended today is not replayed late", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 9, hOff: 10 })];
    const h = boot(BASE_CONFIG, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);
    at(12, 30);
    assert.strictEqual(h.for("light-1").length, 0);
  });

  test("refuses to replay when no script is accepted yet", () => {
    const h = boot(BASE_CONFIG, {
      history: history([{ deviceId: "light-1", h: 14, key: "on", value: true }]),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(h.status().running, false);
    assert.strictEqual(h.status().on, false, "switch snaps back off");
    assert.ok(h.logs.some((l) => /No accepted script/.test(l.msg)));
    const gate = h.card().metadata.ui.primary_toggle_gate;
    assert.strictEqual(gate.state_key, "can_replay");
    assert.strictEqual(gate.equals, true);
    assert.strictEqual(gate.hint, "Start learning and accept a script to enable replay");
  });

  test("human change pauses that device until the override window expires", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 14, hOff: 14, mOff: 20 })];
    const h = boot({ ...BASE_CONFIG, override_minutes: 30 }, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(14, 1);
    assert.strictEqual(h.for("light-1").length, 1);

    plugin.__setNow(clockAt(14, 2)); // past the command grace window
    h.emit({ deviceId: "light-1", state: { on: false } }); // a person switched it off
    at(14, 21);
    assert.strictEqual(h.for("light-1").length, 1, "scheduled off skipped while paused");
    assert.ok(h.logs.some((l) => /changed by hand/.test(l.msg)));
  });

  test("a stale replay echo does not pause replay", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 14, hOff: 14, mOff: 20 })];
    const h = boot({ ...BASE_CONFIG, override_minutes: 30 }, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(14, 1);
    assert.strictEqual(h.for("light-1").length, 1);
    plugin.__setNow(clockAt(14, 1, 0)); // same tick window, inside the grace
    h.emit({ deviceId: "light-1", state: { on: false } }); // stale echo of the previous state
    at(14, 21);
    assert.strictEqual(h.for("light-1").length, 2, "scheduled off still fires");
    assert.ok(!h.logs.some((l) => /changed by hand/.test(l.msg)));
  });

  test("room filter limits replay to matching rooms", () => {
    const accepted = [
      scriptEntry("light-k", "Kitchen · light-k", { hOn: 14, hOff: 15 }),
      scriptEntry("light-h", "Hallway · light-h", { hOn: 14, hOff: 15 }),
    ];
    const h = boot({ ...BASE_CONFIG, device_ids: [], rooms: ["kitchen"] }, {
      script: scriptFile({ accepted }),
      devices: [
        device("light-k", "Kitchen", ["on"], { on: false }),
        device("light-h", "Hallway", ["on"], { on: false }),
      ],
    });
    h.command(STATUS_ID, "on", true);
    at(14, 1);
    assert.strictEqual(h.for("light-k").length, 1);
    assert.strictEqual(h.for("light-h").length, 0);
  });
});

describe("presence gating", () => {
  const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 11, hOff: 13 })];

  test("refuses to start while someone is home", () => {
    const h = boot(BASE_CONFIG, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(1)],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);

    assert.strictEqual(h.for("light-1").length, 0);
    assert.strictEqual(h.status().running, false);
    assert.strictEqual(h.status().paused_by_presence, true);
    assert.strictEqual(h.card().metadata.subtitle, "Paused — someone is home");
  });

  test("someone returning stops an active replay and restores the devices", () => {
    const h = boot({ ...BASE_CONFIG, restore_on_stop: true }, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(0)],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);
    assert.deepStrictEqual(h.for("light-1"), [{ id: "light-1", key: "on", value: true }]);

    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.strictEqual(h.status().running, false);
    assert.strictEqual(h.for("light-1").pop().value, false, "restored without waiting for the next tick");

    at(12, 30);
    assert.strictEqual(h.for("light-1").length, 2, "no further replay while occupied");
    assert.ok(h.logs.some((l) => /Someone came home/.test(l.msg)));
  });

  test("an explicit opt-out allows replay while occupied", () => {
    const h = boot({ ...BASE_CONFIG, pause_when_people_home: false }, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false }), presence(2)],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);
    assert.strictEqual(h.for("light-1").length, 1);
    assert.strictEqual(h.status().paused_by_presence, false);
  });
});

describe("lifecycle and status device", () => {
  test("publishes one virtual switch with capabilities, descriptor and learning subtitle", () => {
    const h = boot(BASE_CONFIG, {
      history: history([{ deviceId: "light-1", h: 14, key: "on", value: true }]),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    const card = h.card();
    assert.ok(card, "status device registered");
    assert.strictEqual(card.metadata.virtual, true);
    assert.deepStrictEqual(card.capabilities, ["on", "learning"]);
    assert.strictEqual(card.metadata.subtitle, "Learning — 1 day recorded");
    const sections = card.metadata.ui.sections;
    const learning = sections.find((s) => s.title === "Learning");
    assert.ok(learning, "descriptor exposes the Learning section");
    assert.deepStrictEqual(learning.rows.map((r) => `${r.type}:${r.key}`), [
      "toggle:learning", "value:learning_status", "button:start_learning",
    ]);
    assert.strictEqual(learning.rows[1].label, "Progress");
    assert.strictEqual(learning.rows[2].invoke, "action");
    assert.strictEqual(learning.rows[2].primary, true);
    assert.strictEqual(h.status().learning, true);
    assert.strictEqual(h.status().learning_status, "1 day recorded · 1 device");
    assert.strictEqual(h.status().can_replay, false);
    assert.strictEqual(new Set(h.registered.map((d) => d.id)).size, 1);
  });

  test("restore-on-stop writes original values and disposes every handler", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 11, hOff: 15 })];
    const h = boot({ ...BASE_CONFIG, restore_on_stop: true }, {
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    h.command(STATUS_ID, "on", true);
    at(12, 0);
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

  test("testConfig reports the recorded history and accepted devices", () => {
    const accepted = [scriptEntry("light-1", "Living room · light-1", { hOn: 14, hOff: 15 })];
    const h = boot(BASE_CONFIG, {
      history: history([{ deviceId: "light-1", h: 14, key: "on", value: true }]),
      script: scriptFile({ accepted }),
      devices: [device("light-1", "Living room", ["on"], { on: false })],
    });
    const result = h.actionHandler("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /recorded changes across \d+ day\(s\)/);
    assert.match(result.message, /1 device accepted/);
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
