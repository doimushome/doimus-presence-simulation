"use strict";

// Doimus Presence Simulation — a clean-room processor plugin.
//
// It owns no hardware. The hub's device mirror supplies observations; this
// plugin keeps its OWN history file under DOIMUS_DATA because the hub prunes
// device_state_timeline after 24 h and device_state_samples after 48 h. A
// several-day replay cannot be built from those tables.
//
// One virtual switch starts/stops a single replay session. Turning it on
// means "I am away": a day of recorded light/switch changes is shifted by a
// random offset and issued over the real clock. A hand change pauses the
// device. Cross-plugin writes are limited to capabilities the target declares.

const nodeFs = require("node:fs");
const nodePath = require("node:path");
const os = require("node:os");

const STATUS_ID = "doimus-presence-simulation";
const PRESENCE_ID = "people-at-home";
const PRESENCE_KEY = "people_home";
const KEYS = ["on", "brightness"];
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;

let fsOverride = null;
let historyFileOverride = null;
let state = null;

function log(level, message) {
  if (state && typeof state.api.log === "function") {
    state.api.log(level, `[Presence Simulation] ${message}`);
  }
}

function notify(s, body) {
  if (!s || !s.cfg.notify) return;
  if (typeof s.api.notify !== "function") return;
  s.api.notify("Presence Simulation", body, { deviceId: STATUS_ID });
}

function list(value) {
  return (Array.isArray(value) ? value : []).map((v) => String(v).trim()).filter(Boolean);
}

function int(value, fallback, min, max) {
  if (value === "" || value == null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    devices: list(cfg.device_ids),
    rooms: list(cfg.rooms).map((r) => r.toLowerCase()),
    historyDays: int(cfg.history_days, 5, 2, 30),
    intervalMs: int(cfg.replay_interval_seconds, 300, 10, 86400) * 1000,
    randomOffsetSeconds: int(cfg.random_offset_seconds, 300, 0, 86400),
    overrideMinutes: int(cfg.override_minutes, 30, 0, 1440),
    restoreOnStop: cfg.restore_on_stop === true || cfg.restore_on_stop === "true",
    pauseWhenPeopleHome: !(cfg.pause_when_people_home === false || cfg.pause_when_people_home === "false"),
    notify: !(cfg.notify === false || cfg.notify === "false"),
  };
}

// ── Local time helpers ───────────────────────────────────────────────────────

function dayKey(ts) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function msOfDay(ts) {
  return ts - new Date(ts).setHours(0, 0, 0, 0);
}

function defaultHistoryFile() {
  const dir = process.env.DOIMUS_DATA || nodePath.join(os.homedir(), ".doimus");
  return nodePath.join(dir, "presence-simulation-history.json");
}

// ── Plugin-owned history (fs, no storage API) ────────────────────────────────

function loadHistory(s) {
  const history = { entries: [] };
  try {
    const text = s.fs.readFileSync(s.historyFile, "utf8");
    if (!text) return history;
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.entries)) {
      history.entries = parsed.entries.filter(
        (e) => e && typeof e.deviceId === "string" && typeof e.day === "string" &&
          KEYS.includes(e.key) && Number.isFinite(e.ms),
      );
    }
  } catch (err) {
    if (err && err.code === "ENOENT") return history;
    log("warn", `Could not read history: ${err.message}`);
    return history;
  }
  // Seed the dedupe map so a restart does not re-record an unchanged state.
  history.entries.sort((a, b) => a.day.localeCompare(b.day) || a.ms - b.ms);
  for (const entry of history.entries) {
    s.observed.set(`${entry.deviceId}:${entry.key}`, entry.value);
  }
  return history;
}

// Atomic tmp + rename, mode 0600. The whole write path is injectable via
// __setFs() so unit tests use a fake instead of the hub's data directory.
function persist(s) {
  try {
    s.fs.mkdirSync(nodePath.dirname(s.historyFile), { recursive: true });
    // Prune on every write, not only at startup: a long-running hub must not
    // keep older days on disk until the next restart.
    const cutoff = dayKey(s.now().getTime() - (s.cfg.historyDays - 1) * DAY_MS);
    s.history.entries = s.history.entries.filter((e) => e.day >= cutoff);
    const tmp = `${s.historyFile}.tmp`;
    s.fs.writeFileSync(tmp, JSON.stringify(s.history), { mode: 0o600 });
    s.fs.chmodSync(tmp, 0o600);
    s.fs.renameSync(tmp, s.historyFile);
  } catch (err) {
    log("warn", `Could not save history: ${err.message}`);
  }
}

function record(s, entry, key, value) {
  const id = `${entry.id}:${key}`;
  if (s.observed.get(id) === value) return;
  s.observed.set(id, value);
  const now = s.now();
  s.history.entries.push({
    deviceId: entry.id,
    day: dayKey(now.getTime()),
    ms: msOfDay(now.getTime()),
    key,
    value,
  });
  if (s.history.entries.length > MAX_ENTRIES) {
    s.history.entries.splice(0, s.history.entries.length - MAX_ENTRIES);
  }
  persist(s);
}

// ── Device mirror ────────────────────────────────────────────────────────────

function noteMirror(s, device) {
  const id = device && (device.id || device.deviceId);
  if (!id) return null;
  let entry = s.mirror.get(id);
  if (!entry) {
    entry = {
      id, name: "", type: "", room: "", capabilities: [], virtual: false,
      values: {}, lastIssued: {}, pausedUntil: 0,
    };
    s.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (device.room !== undefined) entry.room = String(device.room);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.metadata && typeof device.metadata === "object") {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (device.state && typeof device.state === "object") {
    entry.values = { ...entry.values, ...device.state };
  }
  return entry;
}

function isSelected(s, entry) {
  if (!recordable(entry)) return false;
  if (s.cfg.devices.length) return s.cfg.devices.includes(entry.id);
  if (s.cfg.rooms.length) return s.cfg.rooms.includes(String(entry.room || "").toLowerCase());
  return false;
}

// The hub owns `people-at-home` with a `people_home` count. Unknown means
// "allow replay": an absent or unreadable count is not evidence of occupancy.
function peopleHome(s) {
  if (!s.cfg.pauseWhenPeopleHome) return false;
  const entry = s.mirror.get(PRESENCE_ID);
  const value = entry && entry.values[PRESENCE_KEY];
  if (value === undefined || value === null) return false;
  const count = Number(value);
  return Number.isFinite(count) && count > 0;
}

// recordable is the history predicate, deliberately wider than isSelected: a
// device added to the config today must already have a day of history to
// replay, so every light/switch is recorded (the entry cap bounds the file)
// and only the replay itself is limited to the selection.
function recordable(entry) {
  return entry.type === "light" || entry.type === "switch";
}

function observe(s, entry, patch) {
  if (!entry || !recordable(entry) || !patch) return;
  for (const key of KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (typeof value !== "boolean" && typeof value !== "number") continue;
    record(s, entry, key, value);
  }
}

function detectOverride(s, entry, patch) {
  if (!s.replaying || !entry || !patch) return;
  const now = s.now().getTime();
  for (const key of KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const issued = entry.lastIssued[key];
    if (issued === undefined || patch[key] === issued) continue;
    entry.pausedUntil = now + s.cfg.overrideMinutes * 60000;
    entry.lastIssued = {};
    log("info", `${entry.name || entry.id} changed by hand — pausing replay for ${s.cfg.overrideMinutes} min`);
    return;
  }
}

// ── Replay session ───────────────────────────────────────────────────────────

function startReplay(s) {
  if (peopleHome(s)) {
    log("info", "Someone is home — replay stays off");
    return false;
  }
  if (s.replaying) {
    log("warn", "A replay is already running");
    return false;
  }
  const now = s.now().getTime();
  const today = dayKey(now);
  const cutoff = dayKey(now - (s.cfg.historyDays - 1) * DAY_MS);
  const recent = s.history.entries.filter(
    (e) => e.day >= cutoff && e.day < today,
  );
  const days = [...new Set(recent.map((e) => e.day))].sort();
  if (!days.length) {
    log("warn", "No recorded day to replay yet — keep the switch off and let the devices learn for a day");
    return false;
  }

  const day = days[Math.min(days.length - 1, Math.floor(s.random() * days.length))];
  const offsetMs = Math.round((s.random() * 2 - 1) * s.cfg.randomOffsetSeconds * 1000);
  const events = recent
    .filter((e) => e.day === day)
    .map((e) => ({ ...e, at: Math.min(DAY_MS - 1, Math.max(0, e.ms + offsetMs)) }))
    .sort((a, b) => a.at - b.at || String(a.key).localeCompare(String(b.key)));

  // Remember what the devices were doing before we touched them, for the
  // optional restore-on-stop. Only keys the target can actually write.
  const originals = new Map();
  for (const entry of s.mirror.values()) {
    if (!isSelected(s, entry)) continue;
    const values = {};
    for (const key of KEYS) {
      if (entry.values[key] !== undefined && entry.capabilities.includes(key)) {
        values[key] = entry.values[key];
      }
    }
    if (Object.keys(values).length) originals.set(entry.id, values);
  }

  s.replaying = true;
  s.session = {
    startedAt: now, sourceDay: day, events,
    next: 0, applied: 0, originals,
  };
  log("info", `Replaying ${day} (offset ${Math.round(offsetMs / 1000)}s, ${events.length} recorded changes)`);
  notify(s, `Replay started for ${day}`);
  return true;
}

function applyDue(s) {
  if (!s.replaying) return;
  const now = s.now().getTime();
  const elapsed = Math.max(0, now - s.session.startedAt);
  while (s.session.next < s.session.events.length &&
         s.session.events[s.session.next].at <= elapsed) {
    const ev = s.session.events[s.session.next++];
    const entry = s.mirror.get(ev.deviceId);
    if (!entry || !isSelected(s, entry)) continue;
    // Capabilities are the hub's write allowlist. A recorded key the target
    // does not declare is skipped, never sent and never counted as applied.
    if (!entry.capabilities.includes(ev.key)) {
      log("debug", `Skipping undeclared ${ev.key} on ${entry.id}`);
      continue;
    }
    if (entry.pausedUntil > now || entry.values[ev.key] === ev.value) continue;
    s.api.setDeviceValue(ev.deviceId, ev.key, ev.value);
    entry.lastIssued[ev.key] = ev.value;
    entry.values[ev.key] = ev.value; // optimistic; the mirror echo confirms
    s.session.applied++;
  }
}

function stopReplay(s) {
  if (!s.replaying) return;
  const session = s.session;
  let restored = 0;
  if (s.cfg.restoreOnStop) {
    for (const [id, values] of session.originals) {
      const entry = s.mirror.get(id);
      if (!entry) continue;
      for (const key of KEYS) {
        if (!Object.hasOwn(values, key) ||
            !entry.capabilities.includes(key) ||
            entry.values[key] === values[key]) continue;
        s.api.setDeviceValue(id, key, values[key]);
        entry.values[key] = values[key];
        restored++;
      }
    }
    if (restored) log("info", `Restored ${restored} state value(s)`);
  }
  s.replaying = false;
  s.session = null;
  for (const entry of s.mirror.values()) entry.lastIssued = {};
}

// ── The one published virtual device ─────────────────────────────────────────

function publish(s) {
  const elapsed = s.replaying ? Math.max(0, s.now().getTime() - s.session.startedAt) : 0;
  let active = 0;
  if (s.replaying) {
    for (const entry of s.mirror.values()) {
      if (isSelected(s, entry) && entry.values.on === true) active++;
    }
  }
  const patch = {
    on: s.replaying,
    running: s.replaying,
    elapsed_minutes: Math.floor(elapsed / 60000),
    events_applied: s.replaying ? s.session.applied : 0,
    source_day: s.replaying ? s.session.sourceDay : "",
    devices_active: active,
    paused_by_presence: peopleHome(s),
  };
  s.api.updateDeviceState(STATUS_ID, patch);

  // metadata.subtitle is metadata, not state: re-register only when it changes.
  const subtitle = peopleHome(s)
    ? "Paused — someone is home"
    : !s.replaying
      ? "Paused — replay is off"
      : active === 0
        ? `Replaying ${s.session.sourceDay} — no lights active`
        : `Replaying ${s.session.sourceDay} — ${active} light${active === 1 ? "" : "s"} active`;
  if (subtitle !== s.subtitle) {
    s.subtitle = subtitle;
    s.api.registerDevice({
      id: STATUS_ID,
      name: "Presence Simulation",
      type: "switch",
      capabilities: ["on"],
      state: patch,
      metadata: { virtual: true, kind: "intelligence", subtitle, icon: "light" },
    });
  }
}

function evaluate(s) {
  const occupied = peopleHome(s);
  if (occupied && s.replaying) {
    log("info", "Someone came home — stopping replay");
    stopReplay(s);
    notify(s, "Replay stopped — someone came home");
  }
  if (!occupied) applyDue(s);
  publish(s);
}

function tick(s) {
  if (s.stopped) return;
  try {
    evaluate(s);
  } catch (err) {
    log("warn", `Replay tick failed: ${err.message}`);
  }
  s.timer = setTimeout(() => tick(s), s.cfg.intervalMs);
  s.timer.unref();
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  if (state) stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  state = {
    api, cfg,
    fs: fsOverride || nodeFs,
    historyFile: historyFileOverride || defaultHistoryFile(),
    mirror: new Map(), observed: new Map(),
    replaying: false, session: null, subtitle: "", timer: null,
    disposers: [], stopped: false,
    now: () => new Date(),
    random: Math.random,
  };
  state.history = loadHistory(state);

  if (!cfg.devices.length && !cfg.rooms.length) {
    log("warn", "Choose device IDs or rooms in the config before enabling replay");
  }

  publish(state);

  state.disposers.push(api.onCommand((id, key, value) => {
    const current = state;
    if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
    if (value === true) {
      startReplay(current);
    } else if (value === false) {
      const wasReplaying = current.replaying;
      stopReplay(current);
      if (wasReplaying) notify(current, "Replay stopped");
    } else {
      return;
    }
    evaluate(current);
  }));

  state.disposers.push(api.onDeviceSnapshot((devices) => {
    const current = state;
    if (!current || current.stopped) return;
    current.mirror.clear();
    for (const device of Array.isArray(devices) ? devices : []) {
      const entry = noteMirror(current, device);
      if (entry) observe(current, entry, entry.values);
    }
    log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
    evaluate(current);
  }));

  state.disposers.push(api.onDeviceEvent((event) => {
    const current = state;
    if (!current || current.stopped || !event || !event.deviceId) return;
    const entry = noteMirror(current, event);
    const patch = event.state || {};
    detectOverride(current, entry, patch);
    observe(current, entry, patch);
    if (event.deviceId === PRESENCE_ID) evaluate(current);
  }));

  state.disposers.push(api.onAction((action) => {
    const current = state;
    if (action === "discover") {
      const candidates = [...current.mirror.values()]
        .filter((entry) => !entry.virtual && entry.id !== STATUS_ID && recordable(entry))
        .map((entry) => ({
          value: entry.id,
          label: [entry.room, entry.name || entry.id].filter(Boolean).join(" · "),
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
      return candidates.length
        ? { candidates }
        : { candidates: [], message: "No lights or switches on the hub yet." };
    }
    if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
    const days = new Set(current.history.entries.map((entry) => entry.day)).size;
    return {
      ok: true,
      message: days
        ? `Ready — ${current.history.entries.length} recorded changes across ${days} day(s).`
        : "No history yet — leave the selected devices in use to record a day to replay.",
    };
  }));

  api.subscribeDeviceEvents();
  tick(state);
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  stopReplay(current); // restore happens while the api is still usable
  if (current.timer) clearTimeout(current.timer);
  current.timer = null;
  while (current.disposers.length) {
    try {
      current.disposers.pop()();
    } catch (err) {
      log("warn", `Handler disposal failed: ${err.message}`);
    }
  }
  if (state === current) state = null;
}

// Test seams, __-prefixed as the plugin guide allows. Never used by the hub.
function __setFs(fake) { fsOverride = fake || null; }
function __setHistoryFile(file) { historyFileOverride = file || null; }
function __setNow(fn) { if (state) state.now = fn; }
function __setRandom(fn) { if (state) state.random = fn; }
function __tick() {
  if (state && !state.stopped) {
    try { evaluate(state); } catch (err) { log("warn", `Tick failed: ${err.message}`); }
  }
}
function __dayKey(ts) { return dayKey(ts); }
function __history() { return state && state.history; }

module.exports = {
  start, setConfig, stop,
  __setFs, __setHistoryFile, __setNow, __setRandom, __tick, __dayKey, __history,
};
