# Restart outcomes and the one-shot restart job

On December 22, 2026 a hand-written waiter reported a restart as done while its health check had
failed, and it could have repeated a partial restart. This is the replacement.

## `npm run restart` outcomes

`scripts/restart.mjs` ends with one overall outcome, an exit code and a `RESULT {...}` line. The same
JSON is saved to `DATA_DIR/run/restart-last.json` (or `--result=<file>`).

| Exit | Outcome | Meaning | Try again? |
| --- | --- | --- | --- |
| 0 | `ready` | Every target was replaced and answered, and the overall health check passed | Not needed |
| 10 | `gated` | Refused before anything was signaled or any release pointer moved | Safe |
| 11 | `readiness_pending` | Signaled. The replacement is alive but health is not verified | **No.** Probe only |
| 12 | `partial_unknown` | Some targets were not restarted, or an effect is uncertain | **No.** Investigate |
| 1, 2, signal | none | Preflight failure, crash or bad arguments | **No.** Read the log |

- `effect_at` is saved before the first signal, so a run that dies halfway reads as unfinished.
- Each service has its own state. If one is not ready, the script stops there: restarting the runner
  behind a web that will not start only widens an outage. Later services are `not_attempted` and keep
  running their previous build until a person approves another restart.
- A replacement is found by its process as well as its pid file. A service writes its pid file only
  when it is about to listen, so a slow start has none yet. A live replacement gets 3 minutes.
- `--health-check` is read-only and keeps its exit codes: 0 healthy, 1 not.

## `scripts/restart-once.mjs`: use this instead of writing a waiter

```sh
node scripts/restart-once.mjs --id=build1400 --chat=<chat id> \
  --approval="Nick, 2026-12-22 9:40 AM ET, in chat: restart when idle" \
  --delay-seconds=45 --wait-minutes=10 --detach veneer-pro veneer-pro-runner
```

- It retries only a `gated` result. After any effect it never restarts again; it probes health for up
  to `--recovery-minutes` (default 15).
- When the wait ends without an idle moment, it stops. It never turns into a forced restart.
  `--allow-active-turns` applies from the first try and needs explicit human approval to interrupt.
- `--delay-seconds` lets the chat turn that started the job finish first.
- Files are in `DATA_DIR/run/restart-jobs/<id>/`:
  - `status.json`: `waiting`, `restarting`, `readiness_pending`, `recovered`, `failed` or `unknown`.
  - `attempted`: blocks any further restart under this id, including after a crash. Running the same
    command again then only checks health and finishes the report.
  - `done`: written only after every target was replaced and health was verified.
- Only one job runs at a time. Do not run it from launchd with `KeepAlive`.

## What people see

The chat given with `--chat` gets one line when the restart begins, one if Veneer does not come back
healthy, and one on verified recovery with the start, end and length. Notices are files in
`DATA_DIR/run/restart-notices/` first, because web may be what is down. Web posts them within about 2
seconds, just before it shuts down, or when it returns. Each is posted once, and an outdated one is
dropped when the outcome is already known. While web itself is down, no chat message can appear.
This does not use or re-enable the watchdog's alerts.

## Slow starts after a migration

Services run pending migrations before they listen. The foreign key check that follows reads every
table with a foreign key: 88 to 97 seconds per check on a clone of the live database. It used to run
after every migration file and now runs once per service after its last one. A boot that applies any
migration still pays for one check; a boot with none pays nothing.
