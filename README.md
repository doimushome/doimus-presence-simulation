# doimus-presence-simulation

A local Doimus processor that makes a home look lived-in while you are away.
No account, no cloud, no hardware of its own.

## What it does

- Watches the lights and switches you select through the hub's device mirror
  (`subscribeDeviceEvents()` → snapshot + live events) and records observed
  on/off and brightness changes in its **own** history file.
- When you switch the **Presence Simulation** device on (that switch means
  "I am away"), it picks one of the last few recorded days, shifts the whole
  pattern by a random offset, and replays those changes over the real clock
  with `api.setDeviceValue()`.
- Only keys a target declares in `capabilities` are written. If someone changes
  a device by hand, that device is paused for a configurable while.
- Publishes one virtual switch with a plain-language subtitle such as
  "Replaying yesterday — 3 lights active", plus `running`, `elapsed_minutes`
  and `events_applied` state for automations.
- Turning the switch off (or stopping the plugin) ends the single replay
  session; optionally the pre-replay state is restored.
- It watches the hub's own `people-at-home` virtual device. If anyone is home,
  replay stays off; if someone returns mid-replay, it stops on the next event
  and restores the devices when that option is on. The card reads
  "Paused — someone is home". If the hub has no presence reading, replay is
  allowed — unknown is not treated as occupied.

## Why its own history file

The hub prunes `device_state_timeline` after **24 hours** and
`device_state_samples` after **48 hours**. A replay of 5–10 days of activity
cannot be built from those tables. This plugin therefore maintains a private
JSON history file under `DOIMUS_DATA` (default `~/.doimus`):
`presence-simulation-history.json`, written mode 0600 via atomic tmp + rename.
The hub's timeline is **not** treated as sufficient. The file is pruned to the
configured number of history days.

## Setup

1. Install the plugin. It needs `devices:read`, `devices:write`,
   `devices:virtual` and `notifications`.
2. Tap **Scan** under **Devices to record** and add the lights/switches to
   learn, or use **Rooms to record** instead. With neither set, nothing is
   recorded — the card stays paused until you choose one.
3. Set **Days of history to keep** (5 by default), **Replay interval** and
   **Random offset**. **Restore state when stopped** puts devices back as they
   were when replay began. **Pause when someone is home** is on by default and
   needs no setup — the hub's `people-at-home` device supplies the reading.
   **Send notifications** (on by default) pushes when replay starts and stops.
   The manual-change pause is under Advanced.
4. Leave the switch off for at least a day while the devices are used normally.
5. When you go away, turn **Presence Simulation** on; turn it off when you
   return. Only one replay runs at a time.

## v1 limits — please read

- The virtual switch **is** the away signal. The hub's `people-at-home` count
  can stop a replay, but it does not start one automatically; geofencing and
  calendar-based absence are not implemented.
- Replay uses one recorded day, one random whole-day offset and a fixed tick
  interval. It does not blend days, learn sunrise/sunset, or start itself from
  presence. A replay started at midday replays that day's events from its
  beginning, not from the current time of day.
- Only `on` and `brightness` are recorded and replayed; no colour, temperature,
  covers, scenes or plug power data. A recorded key that the target does not
  declare is skipped.
- Manual-change pauses are held in memory and reset on a hub/plugin restart.
  History survives restarts; the current replay session does not.
- Restoring writes the state captured at replay start, not an older snapshot.
  It is best-effort and only touches declared keys.
- Home-away detection, multiple profiles, per-room schedules, fade transitions,
  conflict arbitration with other processors and an in-app history viewer are
  v2 candidates.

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
