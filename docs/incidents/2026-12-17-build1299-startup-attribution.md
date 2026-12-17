# Build #1299 startup attribution — December 17, 2026

The web PID change **604 → 35682** and watchdog samples **199479 and 199480** belong to build **#1299's deployment restart**, not an organic web failure or incident **65c5413d-c036-492a-9792-4a14af21ebc6**. Keep the original measured samples intact; this record supplies their causal attribution.

## Evidence and timeline

All times below are UTC on December 17, 2026.

| Time | Event |
| --- | --- |
| 17:36:52 | Incident 65c5413d recovery reported in the watchdog owner's conversation. |
| 17:37:52 | Sample 199478: healthy, web PID 604. Deployment then sent SIGTERM to 604; it exited 0 (deployment owner's account). |
| 17:37:57 | launchd respawned web as PID 35682 (deployment owner's account). |
| 17:38:01 | Migration 0204_wake_chains applied (deployment owner's account). |
| 17:38:22 | Sample 199479: unreachable, no observed web PID. Attributed to #1299 restart. |
| 17:38:52 | Sample 199480: unreachable, no observed web PID. Attributed to #1299 restart. |
| 17:39:22 | Sample 199481: first healthy observation on web PID 35682. |
| 17:40:38 | Deployment marker records partial retirement: waiter killed while stopped, never resumed; runner 586 not restarted. |

Read-only database verification confirmed the four sample IDs, timestamps, PIDs, health flags, and codes above. The watchdog owner's conversation recorded recovery before this restart.

`out/build1299/deploy-waiter.sh` identifies the deployment waiter (PID 21815 per deployment owner) and invokes `scripts/restart.mjs --maintenance-approved veneer-pro veneer-pro-runner`. Its approval comment cites James for Nick, thread d037e31f turn 72, build pass 417f2ee9. This records historical authority only, not permission for another restart.

`out/build1299/restart-attempt.log` confirms draining PID 604, a 30-second replacement timeout, and refusal to restart the runner because one turn was active. The timeout does not establish an organic crash. `out/build1299/deploy.done` records the retired partial deployment and unchanged runner PID 586.

Per the deployment owner, web 35682 runs the dist built at 11:58 ET from 5c49e30, including cfc3b24 (decision-list yield and search bounds). The runner remains the older process; do not describe #1299 as fully deployed.

Nick has declined a second restart. No restart, waiter resumption, or service change was performed for this attribution correction.
