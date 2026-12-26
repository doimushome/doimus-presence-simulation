# doimus-presence-simulation

A local Doimus processor that makes a home look lived-in while you are away.
No account, no cloud, no hardware of its own.

## What it does

- Watches the lights and switches you select through the hub's device mirror
  (`subscribeDeviceEvents()` → snapshot + live events) and records observed
  on/off and brightness changes in its **own** history file.
- **Learning** distils that history into a minimal per-device script: the
  typical ON time, OFF time and brightness for each device (medians across the
  completed days, with how many days it was seen). Learning is a toggle — off
  stops recording; turning it back on resumes. **Start learning** builds a
  proposal and waits for review; nothing is replayed until you **Accept** it
  (discarding leaves the accepted script untouched).
- When you switch the **Presence Simulation** device on (that switch means
  "I am away"), replay runs the **accepted script**: each device switches on
  at its learned time and off at its learned time, shifted by a random offset
  and anchored to the real clock. A device whose learned window currently
  spans "now" is switched on immediately. The switch is gated until a script
  is accepted.
- Only keys a target declares in `capabilities` are written. If someone changes
  a device by hand, that device is paused for a configurable while.
- Publishes one virtual switch with a plain-language subtitle such as
  "Script ready to review — 6 devices", "Replaying — 3 lights active" or
  "Paused — someone is home", plus `running`, `elapsed_minutes`,
  `events_applied`, `learning`, `script_status` and `can_replay` state.
- Turning the switch off (or stopping the plugin) ends the replay session;
  optionally the pre-replay state is restored.
- It watches the hub's own `people-at-home` virtual device. If anyone is home,
  replay stays off; if someone returns mid-replay, it stops on the next event
  and restores the devices when that option is on. If the hub has no presence
  reading, replay is allowed — unknown is not treated as occupied.

## Why its own history file

The hub prunes `device_state_timeline` after **24 hours** and
`device_state_samples` after **48 hours**. Learning from 5–10 days of activity
cannot be built from those tables. This plugin therefore maintains two private
JSON files under `DOIMUS_DATA` (default `~/.doimus`), written mode 0600 via
atomic tmp + rename:

- `presence-simulation-history.json` — observed changes, pruned to the
  configured number of history days.
- `presence-simulation-script.json` — the learning toggle, the pending
  proposal and the accepted script.

## Setup

1. Install the plugin. It needs `devices:read`, `devices:write`,
   `devices:virtual` and `notifications`.
2. Tap **Scan** under **Devices to record** and add the lights/switches to
   learn, or use **Rooms to record** instead. With neither set, nothing is
   learned.
3. Learning is on by default. Leave the switch off for at least a day while the
   devices are used normally, then tap **Start learning**. Review the per-device
   proposal and **Accept** it (or **Discard**).
4. Set **Days of history to keep**, **Replay interval** and **Random offset**.
   **Restore state when stopped** puts devices back as they were when replay
   began. **Pause when someone is home** is on by default and needs no setup —
   the hub's `people-at-home` device supplies the reading. **Send
   notifications** (on by default) pushes when a script is ready and when
   replay starts and stops. The manual-change pause is under Advanced.
5. When you go away, turn **Presence Simulation** on; turn it off when you
   return. Only one replay runs at a time. An automation rule triggered by
   `people_home` can flip this switch, but automation enable/disable stays a
   separate control from replay.

## v1 limits — please read

- The virtual switch **is** the away signal. The hub's `people-at-home` count
  can stop a replay, but it does not start one automatically; geofencing and
  calendar-based absence are not implemented.
- The learned script is one ON/OFF window per device per day (first ON to last
  OFF observed each day) with the median brightness — it does not model
  multiple cycles in a day, sunrise/sunset, colour, temperature, covers,
  scenes or plug power data. A script key the target does not declare is
  skipped.
- Manual-change pauses are held in memory and reset on a hub/plugin restart.
  History, the learning toggle and scripts survive restarts; the current replay
  session does not.
- Restoring writes the state captured at replay start, not an older snapshot.
  It is best-effort and only touches declared keys.
- Home-away automation start, multiple profiles, per-room schedules, fade
  transitions, conflict arbitration with other processors and an in-app history
  viewer are v2 candidates.

## Development

```bash
npm test             # node:test, fake hub API and fake fs
node --check index.js
```

## License

Inspired by the HACS *Presence Simulation* integration by [slashback100](https://github.com/slashback100/presence_simulation)
(MIT). This is an independent clean-room implementation for Doimus: no
upstream source, assets or code were copied. See [NOTICE](NOTICE).

MIT — see [LICENSE.md](LICENSE.md).
