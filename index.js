"use strict";

// Doimus Presence Simulation — a clean-room processor plugin.
//
// It owns no hardware. The hub's device mirror supplies observations; this
// plugin keeps its OWN history file under DOIMUS_DATA because the hub prunes
// device_state_timeline after 24 h and device_state_samples after 48 h. A
// several-day replay cannot be built from those tables.
//
// Learning distils that history into a minimal per-device script (typical ON
// time, OFF time and brightness). The user reviews and accepts a proposal; an
// accepted script is what replay runs, shifted by a random offset and anchored
// to the real clock. One virtual switch starts/stops replay — nothing else.

const nodeFs = require("node:fs");
const nodePath = require("node:path");
const os = require("node:os");

const STATUS_ID = "doimus-presence-simulation";
const PRESENCE_ID = "people-at-home";
const PRESENCE_KEY = "people_home";
const KEYS = ["on", "brightness"];
const CAPABILITIES = ["on", "learning", "start_learning", "accept_script", "discard_script"];
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20000;

let fsOverride = null;
let historyFileOverride = null;
let scriptFileOverride = null;
let nowOverride = null;
let randomOverride = null;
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

function startOfDay(ts) {
  return new Date(ts).setHours(0, 0, 0, 0);
}

function clampMsOfDay(ms) {
  return Math.max(0, Math.min(DAY_MS - 1, Math.round(ms)));
}

function formatClock(ms) {
  const minutes = Math.max(0, Math.min(23 * 60 + 59, Math.round(ms / 60000)));
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
  const mm = String(minutes % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function defaultHistoryFile() {
  const dir = process.env.DOIMUS_DATA || nodePath.join(os.homedir(), ".doimus");
  return nodePath.join(dir, "presence-simulation-history.json");
}

function defaultScriptFile() {
  const dir = process.env.DOIMUS_DATA || nodePath.join(os.homedir(), ".doimus");
  return nodePath.join(dir, "presence-simulation-script.json");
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
    writeAtomic(s, s.historyFile, JSON.stringify(s.history));
  } catch (err) {
    log("warn", `Could not save history: ${err.message}`);
  }
}

function writeAtomic(s, file, payload) {
  s.fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  s.fs.writeFileSync(tmp, payload, { mode: 0o600 });
  s.fs.chmodSync(tmp, 0o600);
  s.fs.renameSync(tmp, file);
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

// ── Learning state and the accepted script (own JSON file, mode 0600) ────────

function sanitizeDevice(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.deviceId !== "string" || !raw.deviceId) {
    return null;
  }
  const onMs = Number(raw.onMs);
  if (!Number.isFinite(onMs)) return null;
  const offMs = raw.offMs == null ? null : Number(raw.offMs);
  const brightness = raw.brightness == null ? null : Number(raw.brightness);
  return {
    deviceId: raw.deviceId,
    name: typeof raw.name === "string" && raw.name ? raw.name : raw.deviceId,
    onMs: clampMsOfDay(onMs),
    offMs: offMs != null && Number.isFinite(offMs) ? clampMsOfDay(offMs) : null,
    brightness: brightness != null && Number.isFinite(brightness) ? Math.round(brightness) : null,
    daysSeen: Number.isFinite(Number(raw.daysSeen)) ? Math.max(1, Math.round(Number(raw.daysSeen))) : 1,
  };
}

function sanitizeScript(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.devices)) return null;
  const devices = raw.devices.map(sanitizeDevice).filter(Boolean);
  if (!devices.length) return null;
  const out = {
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
    devices,
  };
  if (Number.isFinite(Number(raw.acceptedAt))) out.acceptedAt = Number(raw.acceptedAt);
  return out;
}

function loadScript(s) {
  const script = { learning: true, proposal: null, accepted: null };
  try {
    const text = s.fs.readFileSync(s.scriptFile, "utf8");
    if (!text) return script;
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.learning === "boolean") script.learning = parsed.learning;
      script.proposal = sanitizeScript(parsed.proposal);
      script.accepted = sanitizeScript(parsed.accepted);
    }
  } catch (err) {
    if (err && err.code === "ENOENT") return script;
    log("warn", `Could not read script: ${err.message}`);
  }
  return script;
}

function persistScript(s) {
  try {
    writeAtomic(s, s.scriptFile, JSON.stringify(s.script));
  } catch (err) {
    log("warn", `Could not save script: ${err.message}`);
  }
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

function selectedEntries(s) {
  const selected = [];
  for (const entry of s.mirror.values()) {
    if (isSelected(s, entry)) selected.push(entry);
  }
  return selected;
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
// learn from. Every light/switch is recorded (the entry cap bounds the file).
function recordable(entry) {
  return entry.type === "light" || entry.type === "switch";
}

function observe(s, entry, patch) {
  if (!entry || !recordable(entry) || !patch) return;
  if (!s.script || !s.script.learning) return;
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

// ── Learning: distil recorded history into one entry per device ──────────────

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function deviceLabel(s, deviceId) {
  const entry = s.mirror.get(deviceId);
  if (!entry) return deviceId;
  const name = entry.name || deviceId;
  return entry.room ? `${entry.room} · ${name}` : name;
}

function learnDevice(s, deviceId, entries) {
  const byDay = new Map();
  for (const e of entries) {
    let list = byDay.get(e.day);
    if (!list) {
      list = [];
      byDay.set(e.day, list);
    }
    list.push(e);
  }
  const onSamples = [];
  const offSamples = [];
  const brightSamples = [];
  for (const list of byDay.values()) {
    list.sort((a, b) => a.ms - b.ms);
    let onMs = null;
    let offMs = null;
    let brightness = null;
    let isOn = false;
    for (const ev of list) {
      if (ev.key === "on") {
        if (ev.value === true && onMs === null) {
          onMs = ev.ms;
          isOn = true;
        } else if (ev.value === false && onMs !== null) {
          offMs = ev.ms;
          isOn = false;
        }
      } else if (ev.key === "brightness" && isOn && typeof ev.value === "number") {
        brightness = ev.value;
      }
    }
    if (onMs === null) continue;
    onSamples.push(onMs);
    if (offMs !== null && offMs > onMs) offSamples.push(offMs);
    if (brightness !== null) brightSamples.push(brightness);
  }
  if (!onSamples.length) return null;
  return {
    deviceId,
    name: deviceLabel(s, deviceId),
    onMs: clampMsOfDay(median(onSamples)),
    offMs: offSamples.length ? clampMsOfDay(median(offSamples)) : null,
    brightness: brightSamples.length ? Math.round(median(brightSamples)) : null,
    daysSeen: onSamples.length,
  };
}

function learnScript(s) {
  const now = s.now().getTime();
  const today = dayKey(now);
  const selectedIds = new Set(selectedEntries(s).map((entry) => entry.id));
  const byDevice = new Map();
  for (const e of s.history.entries) {
    if (!selectedIds.has(e.deviceId) || e.day >= today) continue;
    let list = byDevice.get(e.deviceId);
    if (!list) {
      list = [];
      byDevice.set(e.deviceId, list);
    }
    list.push(e);
  }
  const devices = [];
  for (const [deviceId, entries] of byDevice) {
    const learned = learnDevice(s, deviceId, entries);
    if (learned) devices.push(learned);
  }
  if (!devices.length) return null;
  devices.sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
  return { createdAt: now, devices };
}

function countPastDays(s) {
  const today = dayKey(s.now().getTime());
  const days = new Set();
  for (const e of s.history.entries) {
    if (e.day < today) days.add(e.day);
  }
  return days.size;
}

function startLearning(s) {
  if (!s.script.learning) {
    s.notice = "Turn learning on first";
    return false;
  }
  if (!s.cfg.devices.length && !s.cfg.rooms.length) {
    s.notice = "Select devices or rooms to learn";
    return false;
  }
  const proposal = learnScript(s);
  if (!proposal) {
    s.notice = "Not enough history yet — keep learning for a day";
    log("info", "No completed day of history to learn from yet");
    return false;
  }
  s.notice = "";
  s.script.proposal = proposal;
  persistScript(s);
  const n = proposal.devices.length;
  log("info", `Prepared a script from ${n} device${n === 1 ? "" : "s"} — awaiting review`);
  notify(s, `Script ready to review — ${n} device${n === 1 ? "" : "s"}`);
  return true;
}

function acceptProposal(s) {
  if (!s.script.proposal) {
    s.notice = "Nothing to accept";
    return false;
  }
  const accepted = { ...s.script.proposal, acceptedAt: s.now().getTime() };
  s.script.accepted = accepted;
  s.script.proposal = null;
  s.notice = "";
  persistScript(s);
  const n = accepted.devices.length;
  log("info", `Accepted script — ${n} device${n === 1 ? "" : "s"}`);
  notify(s, "Script accepted — replay is ready");
  return true;
}

function discardProposal(s) {
  if (!s.script.proposal) {
    s.notice = "Nothing to discard";
    return false;
  }
  s.script.proposal = null;
  s.notice = "";
  persistScript(s);
  log("info", "Discarded the proposed script");
  return true;
}

// ── Replay session (runs the accepted script) ────────────────────────────────

function countActive(s) {
  let active = 0;
  for (const entry of s.mirror.values()) {
    if (isSelected(s, entry) && entry.values.on === true) active++;
  }
  return active;
}

// Builds one local day of events from the accepted script. Events are anchored
// to the real clock: past events are skipped, except a device whose learned
// window currently spans "now" is switched on immediately so the day stays
// coherent when replay starts midway through an on-period.
function buildScriptEvents(s, dayStart, nowMs) {
  const accepted = s.script.accepted;
  if (!accepted) return [];
  const offset = s.session ? s.session.offsetMs : 0;
  const events = [];
  for (const d of accepted.devices) {
    const entry = s.mirror.get(d.deviceId);
    if (!entry || !isSelected(s, entry)) continue;
    const onAt = dayStart + clampMsOfDay(d.onMs + offset);
    const offAt = d.offMs != null ? dayStart + clampMsOfDay(d.offMs + offset) : null;
    if (offAt != null && offAt <= onAt) continue;
    const push = (key, value, at) => {
      if (at < nowMs) return;
      events.push({ deviceId: d.deviceId, key, value, at });
    };
    if (onAt >= nowMs) {
      push("on", true, onAt);
      if (d.brightness != null) push("brightness", d.brightness, onAt);
      if (offAt != null) push("on", false, offAt);
    } else if (offAt == null || offAt > nowMs) {
      push("on", true, nowMs);
      if (d.brightness != null) push("brightness", d.brightness, nowMs);
      if (offAt != null && offAt >= nowMs) push("on", false, offAt);
    }
  }
  const order = { on: 0, brightness: 1 };
  events.sort((a, b) =>
    a.at - b.at ||
    a.deviceId.localeCompare(b.deviceId) ||
    (order[a.key] ?? 9) - (order[b.key] ?? 9));
  return events;
}

function startReplay(s) {
  if (peopleHome(s)) {
    log("info", "Someone is home — replay stays off");
    return false;
  }
  if (s.replaying) {
    log("warn", "A replay is already running");
    return false;
  }
  const accepted = s.script.accepted;
  if (!accepted || !accepted.devices.length) {
    s.notice = "Accept a learned script first";
    log("info", "No accepted script — review and accept one before replay");
    return false;
  }
  const now = s.now().getTime();
  const offsetMs = Math.round((s.random() * 2 - 1) * s.cfg.randomOffsetSeconds * 1000);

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

  const dayStart = startOfDay(now);
  s.replaying = true;
  s.session = {
    startedAt: now,
    offsetMs,
    dayStart,
    dayEnd: dayStart + DAY_MS,
    sourceDay: dayKey(now),
    events: [],
    next: 0,
    applied: 0,
    originals,
  };
  s.session.events = buildScriptEvents(s, dayStart, now);
  log("info", `Replaying learned script (offset ${Math.round(offsetMs / 1000)}s, ${accepted.devices.length} device${accepted.devices.length === 1 ? "" : "s"})`);
  notify(s, "Replay started");
  return true;
}

function applyDue(s) {
  if (!s.replaying) return;
  const now = s.now().getTime();
  if (now >= s.session.dayEnd) {
    const dayStart = startOfDay(now);
    s.session.dayStart = dayStart;
    s.session.dayEnd = dayStart + DAY_MS;
    s.session.sourceDay = dayKey(now);
    s.session.events = buildScriptEvents(s, dayStart, now);
    s.session.next = 0;
  }
  while (s.session.next < s.session.events.length &&
         s.session.events[s.session.next].at <= now) {
    const ev = s.session.events[s.session.next++];
    const entry = s.mirror.get(ev.deviceId);
    if (!entry || !isSelected(s, entry)) continue;
    // Capabilities are the hub's write allowlist. A script key the target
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

function entryLine(d) {
  const span = d.offMs != null
    ? `${formatClock(d.onMs)} → ${formatClock(d.offMs)}`
    : `${formatClock(d.onMs)} on`;
  const parts = [span];
  if (d.brightness != null) parts.push(`${d.brightness}%`);
  parts.push(`${d.daysSeen} day${d.daysSeen === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

function scriptPatch(s) {
  const patch = {};
  const proposal = s.script.proposal;
  if (proposal) {
    proposal.devices.forEach((d, i) => { patch[`proposal_row_${i}`] = entryLine(d); });
  }
  const accepted = s.script.accepted;
  if (accepted) {
    accepted.devices.forEach((d, i) => { patch[`accepted_row_${i}`] = entryLine(d); });
  }
  return patch;
}

function learningStatusText(s) {
  if (s.notice) return s.notice;
  if (!s.script.learning) return "Off — turn on to learn your routine";
  const selected = selectedEntries(s).length;
  if (!s.cfg.devices.length && !s.cfg.rooms.length) {
    return "Select devices or rooms to learn";
  }
  const days = countPastDays(s);
  const noun = selected === 1 ? "device" : "devices";
  if (!days) return `Learning — no completed day yet · ${selected} ${noun}`;
  return `Learning — ${days} day${days === 1 ? "" : "s"} recorded · ${selected} ${noun}`;
}

function descriptorFor(s) {
  const sections = [];
  const learnRows = [
    { type: "toggle", key: "learning", label: "Learn my routine" },
    { type: "value", key: "learning_status", label: "Learning" },
  ];
  if (s.cfg.devices.length || s.cfg.rooms.length) {
    learnRows.push({ type: "button", key: "start_learning", label: "Start learning" });
  }
  sections.push({ title: "Learning", rows: learnRows });

  const proposal = s.script.proposal;
  if (proposal && proposal.devices.length) {
    const n = proposal.devices.length;
    const rows = proposal.devices.map((d, i) => ({
      type: "value", key: `proposal_row_${i}`, label: d.name,
    }));
    rows.push({ type: "button", key: "accept_script", label: "Accept script" });
    rows.push({ type: "button", key: "discard_script", label: "Discard" });
    sections.push({
      title: `Script ready to review — ${n} device${n === 1 ? "" : "s"}`,
      rows,
    });
  }

  const accepted = s.script.accepted;
  if (accepted && accepted.devices.length) {
    const rows = accepted.devices.map((d, i) => ({
      type: "value", key: `accepted_row_${i}`, label: d.name,
    }));
    sections.push({ title: "Accepted script", rows });
  }

  return {
    primary_toggle_gate: {
      state_key: "can_replay",
      equals: true,
      hint: "Accept a script to enable replay",
    },
    sections,
  };
}

function subtitleFor(s) {
  if (peopleHome(s)) return "Paused — someone is home";
  if (s.replaying) {
    const active = countActive(s);
    return active === 0
      ? "Replaying — no lights active"
      : `Replaying — ${active} light${active === 1 ? "" : "s"} active`;
  }
  const proposal = s.script.proposal;
  if (proposal && proposal.devices.length) {
    const n = proposal.devices.length;
    return `Script ready to review — ${n} device${n === 1 ? "" : "s"}`;
  }
  if (s.script.accepted) return "Replay off — script accepted";
  if (!s.script.learning) return "Learning off";
  const days = countPastDays(s);
  if (!days) return "Learning — keep your lights in use";
  return `Learning — ${days} day${days === 1 ? "" : "s"} recorded`;
}

function publish(s) {
  const elapsed = s.replaying ? Math.max(0, s.now().getTime() - s.session.startedAt) : 0;
  const active = s.replaying ? countActive(s) : 0;
  const scriptStatus = s.script.proposal
    ? "proposed"
    : s.script.accepted ? "accepted" : "none";
  const patch = {
    on: s.replaying,
    running: s.replaying,
    elapsed_minutes: Math.floor(elapsed / 60000),
    events_applied: s.replaying ? s.session.applied : 0,
    source_day: s.replaying && s.session.sourceDay ? s.session.sourceDay : "",
    devices_active: active,
    paused_by_presence: peopleHome(s),
    learning: s.script.learning,
    learning_status: learningStatusText(s),
    script_status: scriptStatus,
    script_devices: (s.script.proposal || s.script.accepted)?.devices.length || 0,
    can_replay: Boolean(s.script.accepted && s.script.accepted.devices.length),
    start_learning: false,
    accept_script: false,
    discard_script: false,
    ...scriptPatch(s),
  };
  s.api.updateDeviceState(STATUS_ID, patch);

  const ui = descriptorFor(s);
  const subtitle = subtitleFor(s);
  const cardsKey = JSON.stringify({ subtitle, ui });
  if (cardsKey !== s.cardsKey) {
    s.cardsKey = cardsKey;
    s.subtitle = subtitle;
    s.api.registerDevice({
      id: STATUS_ID,
      name: "Presence Simulation",
      type: "switch",
      capabilities: CAPABILITIES,
      state: patch,
      metadata: { virtual: true, kind: "intelligence", subtitle, icon: "light", ui },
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
    scriptFile: scriptFileOverride || defaultScriptFile(),
    mirror: new Map(), observed: new Map(),
    replaying: false, session: null, subtitle: "", cardsKey: "", timer: null,
    notice: "", script: null,
    disposers: [], stopped: false,
    now: nowOverride || (() => new Date()),
    random: randomOverride || Math.random,
  };
  state.history = loadHistory(state);
  state.script = loadScript(state);

  if (!cfg.devices.length && !cfg.rooms.length) {
    log("warn", "Choose device IDs or rooms in the config before enabling replay");
  }

  publish(state);

  state.disposers.push(api.onCommand((id, key, value) => {
    const current = state;
    if (!current || current.stopped || id !== STATUS_ID) return;
    current.notice = "";
    switch (key) {
      case "on": {
        if (value === true) {
          startReplay(current);
        } else if (value === false) {
          const wasReplaying = current.replaying;
          stopReplay(current);
          if (wasReplaying) notify(current, "Replay stopped");
        } else {
          return;
        }
        break;
      }
      case "learning": {
        if (typeof value !== "boolean") return;
        current.script.learning = value;
        persistScript(current);
        log("info", value ? "Learning on" : "Learning off");
        break;
      }
      case "start_learning": {
        if (value === false) return;
        startLearning(current);
        break;
      }
      case "accept_script": {
        if (value === false) return;
        acceptProposal(current);
        break;
      }
      case "discard_script": {
        if (value === false) return;
        discardProposal(current);
        break;
      }
      default:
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

  state.disposers.push(api.onAction((action, params = {}) => {
    const current = state;
    if (!current) throw new Error("Plugin is not running");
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
    if (action === "testConfig") {
      const days = countPastDays(current);
      const accepted = current.script.accepted;
      const ready = accepted ? ` ${accepted.devices.length} device${accepted.devices.length === 1 ? "" : "s"} accepted.` : "";
      return {
        ok: true,
        message: days
          ? `Ready — ${current.history.entries.length} recorded changes across ${days} day(s).${ready}`
          : "No history yet — leave the selected devices in use to record a day to learn from.",
      };
    }
    if (action === "learn" || action === "startLearning") {
      current.notice = "";
      const ok = startLearning(current);
      evaluate(current);
      return { ok, message: ok ? "Script ready to review." : current.notice };
    }
    if (action === "accept") {
      current.notice = "";
      const ok = acceptProposal(current);
      evaluate(current);
      return { ok, message: ok ? "Script accepted." : current.notice };
    }
    if (action === "discard") {
      current.notice = "";
      const ok = discardProposal(current);
      evaluate(current);
      return { ok, message: ok ? "Proposal discarded." : current.notice };
    }
    if (action === "status") {
      return {
        learning: current.script.learning,
        proposal: current.script.proposal,
        accepted: current.script.accepted,
        replaying: current.replaying,
        script_status: current.script.proposal ? "proposed" : current.script.accepted ? "accepted" : "none",
        can_replay: Boolean(current.script.accepted && current.script.accepted.devices.length),
      };
    }
    throw new Error(`unknown action: ${action}`);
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
function __setScriptFile(file) { scriptFileOverride = file || null; }
function __setNow(fn) {
  nowOverride = typeof fn === "function" ? fn : null;
  if (state) state.now = nowOverride || (() => new Date());
}
function __setRandom(fn) {
  randomOverride = typeof fn === "function" ? fn : null;
  if (state) state.random = randomOverride || Math.random;
}
function __tick() {
  if (state && !state.stopped) {
    try { evaluate(state); } catch (err) { log("warn", `Tick failed: ${err.message}`); }
  }
}
function __dayKey(ts) { return dayKey(ts); }
function __history() { return state && state.history; }
function __script() { return state && state.script; }

module.exports = {
  start, setConfig, stop,
  __setFs, __setHistoryFile, __setScriptFile, __setNow, __setRandom, __tick, __dayKey, __history, __script,
};
