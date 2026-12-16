# Web polling overload prevention

The October 7 incident overloaded the synchronous web event loop with repeated full decision hydration. Build #632 reduced that work; build #635 adds regression coverage, bounded polling and independent observation.

The question desk and server background loop already prevent overlapping passes. Call polling now allows one request at a time, aborts after 15 seconds and aborts on unmount. The Bots screen shares one in-flight overview/detail read within the same component and exact filter/business/focus/decision scope, pauses periodic reads while hidden, and cancels old reads for explicit refreshes after edits. Completed results and execution authority are never cached.

`server/test/decisionPollingLoad.test.ts` seeds 540 historical decisions, 18 waiting questions, three viewers, six bots and discussion/answer history. It limits SQL preparation and reads, verifies history growth does not increase detailed question hydration, and checks access revocation, stale evidence, answers and fair rotation. Timing is measured separately to avoid flaky wall-clock test gates. Call polling continues in hidden tabs so incoming call behavior is preserved:

```sh
node --import tsx scripts/decision-polling-benchmark.mjs
```

A post-suite run measured median 8.1 ms, p95 16.7 ms and full overview 98.5 ms; 30 snapshots plus the overview used 390 ms CPU over 359 ms wall time. The benchmark uses only synthetic in-memory data and prints median/p95 snapshot latency plus total CPU and wall time. On this Mac, healthy-load acceptance is median below 25 ms, p95 below 100 ms and full overview below 150 ms. Deterministic query-count limits remain the release gates; concurrent test workloads can distort time measurements.

## Independent monitoring

`com.veneer.web-watchdog` is a separate Node 24 launchd process. It does not depend on the web event loop, credentials or the runner’s availability to collect evidence. It probes loopback health every 30 seconds with a three-second deadline, records attributable process CPU and event-loop p99 delay from a small atomic diagnostic file, and retains 120 sanitized observations in SQLite. CPU attribution requires the advisory PID to own the loopback listening socket, with unchanged process start time between samples. Missing or stale telemetry stays unknown. It stores no response bodies, browser data, process arguments or credentials.

A bad observation is failed health, latency at least 1.5 seconds, CPU at least 85%, or event-loop delay at least 250 ms. Three consecutive bad observations trigger a durable native wake in the enrolled repair chat. Recovery requires three consecutive good observations with independently attributed PID, finite CPU and fresh loop telemetry. Missing, stale, malformed or unattributed measurements reset the recovery streak and leave an open incident unresolved; a known bad measurement still counts even when another metric is unknown. HTTP-reported PID and loop values cannot substitute for the collector's independent attribution. Alert state and wake creation commit together; there is one alert per incident and a ten-minute cooldown between incident alerts. Duplicate observations within 20 seconds and gaps over 90 seconds cannot build a false consecutive streak. No services are automatically restarted and no bots are canceled.

Sample persistence and repair-chat binding reserve SQLite's write lock before reading state, with a one-second busy timeout in the collector and installer. This avoids the deferred read-to-write upgrade race in WAL mode. A failed sample write rolls back the sample, state and notification together; there is no immediate retry or replay. The next scheduled pass collects a new observation. Sample failures log only the fixed categories `busy`, `locked` or `other`, never exception messages, SQL or private values. Tests use two independent connections to an isolated WAL database to exercise lock contention and rollback at notification creation.

## Bounded phase diagnostics (build #642, prepared source)

The recurring incident `cd5eaa2c-4298-4b6c-ad1c-6b2beb8ee0a3` began at 19:02:04Z on a stable web PID. The triggering observations included health latency of 2.91 and 1.98 seconds and loop delays of 1.04 and 0.90 seconds, while process CPU remained below 37%. Three complete healthy observations produced recovery at 19:04:05Z, but later samples again showed loop delay above 250 ms. The cause remains unproved; neither the new custom-direction ledger commit nor SQLite lock waits are established as the cause.

Prepared diagnostics measure six fixed phases: routines, stale-question withdrawals, question rechecks, call polling, notifications and search. `sync` measures execution until that phase returns; `elapsed` includes asynchronous waits and other event-loop work and is not proof that the named phase blocked the loop. These durations overlap and must not be added. They cannot separate SQLite wait from CPU work within a synchronous phase, and they do not cover arbitrary API requests, runner-health fetch waits, calendar reminder worker activity or every web callback. The server entry point remains unchanged because it is part of the pinned customer-email native artifact; this diagnostics work does not change that artifact or its acceptance pin.

Only phases taking at least 100 ms, or phases that throw/reject, are retained. An in-memory ring holds at most 32 entries for five minutes and coalesces repeated phase/kind evidence within 30 seconds. Each entry contains timestamp, a fixed phase/kind, duration capped at 60 seconds and one of `none`, `busy`, `locked`, `timeout` or `other`. No SQL, URLs, request parameters, identities, bodies, results or exception text enter the artifact. The existing atomic `ops/web-event-loop.json` publication includes the ring at its unchanged 30-second interval; there are no per-operation writes or new timers. Missing or stale artifacts remain unavailable, and instrumentation never retries the underlying operation.

The independent observer reads only publications matching its verified listener PID and younger than 90 seconds, refuses files over 32 KiB, reconstructs allowed fields, and includes at most six recent entries in each existing incident/recovery wake. It adds no wakes and leaves alert/recovery thresholds, deduplication, cooldown, sample retention and business authority unchanged. Empty phase evidence means unavailable or no retained slow/error phase; it does not prove the web is healthy or the source of a stall.

Activation needs the new built web producer and the independent observer. This build stages and tests both sides without restarting web, runner or the observer. Reloading only the observer cannot activate a producer that the running web process has not loaded. Existing monitoring remains active; full/restricted employee guidance and resumed-agent instructions are updated in source for the next separately authorized activation. No live overload test, business replay, automatic restart or timing-policy change is part of this work.

The supported narrow activation, after separate authorization and successful checks/build, is `npm run restart -- veneer-pro` for the web service alone, followed by the existing `--web-watchdog-only` installer with this maintenance chat's unchanged exact binding. Runner, app-runner, terminal and browser-manager do not need a restart for the collector/observer. Runner reload would be needed separately to refresh its in-memory agent-guide copy. Recheck runtime PIDs, health, new telemetry and fresh observer samples afterwards; do not replay any interrupted or uncertain request.

Final validation passed on Node 24: root typecheck, all 30 installer tests, 3,787 server tests (15 skipped), 1,013 web tests, 51 browser-manager tests and the root production build. Deterministic collector tests cover sync versus elapsed timing, unchanged result/error identity, no retry, coalescing, retention/expiry, field reconstruction, stale/unattributed rejection and the unchanged atomic publication cadence. Incident-wake tests enforce the six-entry evidence cap and sanitization. Employee and resumed-agent checks pass in both instruction modes. The first full-suite run caught entry-point hash drift in the native customer-email artifact; the entry-point instrumentation was removed rather than rewriting the pin or weakening its test. The final full suite includes the passing original artifact integrity check. No service restart, activation or business operation was performed for build #642.

Platform Dev installs or rebinds it after typecheck, scoped/full tests and build:

```sh
node installer/install-darwin.mjs --web-watchdog-only \
  --data-dir /absolute/path/to/data --port 3100 \
  --watchdog-chat EXACT_PLATFORM_DEV_CHAT_ID --watchdog-owner EXACT_OWNER_ID
```

Add `--dry-run` to validate ownership and print only the nonsecret watchdog plist. The targeted path reloads only the watchdog, with no provider provisioning or runner/web/browser/terminal restarts. Full Mac installs also provision the observer; its repair recipient still needs explicit binding. Rebinding an open incident to another owner/chat is refused.

The dedicated maintenance chat must remain unarchived and its owner active. The incident/build chat can be archived independently. If the maintenance chat is archived or ownership becomes invalid, samples remain but wakes are blocked. A stopped runner delays native wake delivery. Recovery confirms measured health, not completion of a customer action. Logs are in `~/Library/Logs/veneer-pro/veneer-web-watchdog.log`.

Simulation tests use an isolated database and the actual native wake scheduler with a fixture receiver. They verify durable incident deduplication, recovery, bounded retention and inaccessible-owner failure. They never overload the live Mac or dispatch business actions. The feature guide is available to ordinary and focused employees; resumed agents receive the same capability and safety limits.

## October 7 recovery hardening (build #639)

Incident `58f0db86-c7be-4320-a3ea-ffa540c88848` opened at 17:02:14Z after loop delay of 315.1 ms, a 3.07-second health timeout during a web PID transition, and loop delay of 422.1 ms. The last-120 query initially returned only 15 observations because monitoring had just started. It recovered at 17:04:15Z after three complete healthy samples on the same web PID; the final sample measured 120.9 ms latency, 32.5% CPU and 124.5 ms loop delay. This was valid measured recovery. The root cause of the transient distress remains unproved, and it does not establish the outcome of any business action.

The observer also missed a sample and logged a generic persistence failure. No exception category was retained, so that historical failure cannot be conclusively attributed. A later watchdog-only installation encountered `SQLITE_BUSY` during repair-chat binding and stopped before any reload. Build #639 therefore reserves the write lock for both binding and sample persistence, and adds fixed sample-failure categories for future diagnosis. It also prevents future missing metrics from counting toward recovery. No customer effects, active-turn cancellation or broad service restart are part of this repair.

Validation passed on Node 24: root typecheck, all 30 installer tests, 3,763 server tests (15 skipped), 1,013 web tests, 51 browser-manager tests and the root production build. The seven watchdog tests include independent WAL writers, atomic rollback at notification creation, unknown recovery metrics and stale telemetry. Employee and resumed-agent guide checks passed in both instruction modes.

At 18:08:18Z the scoped installer successfully reloaded only the independent watchdog with the unchanged maintenance binding. Before/after web, runner, app-runner, terminal and browser-manager PIDs were identical (82720, 81930, 82007, 82021 and 82024). Its next retained sample at 18:08:48Z measured healthy HTTP, 4.5 ms latency, 36.0% CPU and 124.3 ms loop delay, with no open incident. The [watchdog plist](/Users/archerclawdington/Library/LaunchAgents/com.veneer.web-watchdog.plist) points to this checkout's built observer. The updated employee/resumed-agent catalog is built and tested but remains pending the next separately authorized web/runner restart; this repair does not restart those services to activate guide copy.

## Implementation files

- [Mac installer](/Users/archerclawdington/veneer-os/installer/install-darwin.mjs), [targeted watchdog installer](/Users/archerclawdington/veneer-os/installer/web-watchdog.mjs), [installer tests](/Users/archerclawdington/veneer-os/installer/web-watchdog.test.mjs), [launchd template](/Users/archerclawdington/veneer-os/deploy/launchd/com.veneer.web-watchdog.plist).
- [Watchdog policy and durable notifications](/Users/archerclawdington/veneer-os/server/src/ops/webWatchdog.ts), [independent process](/Users/archerclawdington/veneer-os/server/src/ops/webWatchdogMain.ts), [storage migration](/Users/archerclawdington/veneer-os/server/src/db/migrations/0158_web_watchdog.sql), [loop telemetry](/Users/archerclawdington/veneer-os/server/src/ops/webLoopMetrics.ts), [background registration](/Users/archerclawdington/veneer-os/server/src/botWorkflows/background.ts), [feature guide](/Users/archerclawdington/veneer-os/server/src/featureGuide/catalog.ts).
- [Watchdog tests](/Users/archerclawdington/veneer-os/server/test/webWatchdog.test.ts), [decision-load regression tests](/Users/archerclawdington/veneer-os/server/test/decisionPollingLoad.test.ts), [synthetic history fixture](/Users/archerclawdington/veneer-os/server/test/fixtures/decisionLoad.ts), [load benchmark](/Users/archerclawdington/veneer-os/scripts/decision-polling-benchmark.mjs).
- [Employee and resumed-agent watchdog guide checks](/Users/archerclawdington/veneer-os/server/test/botFeatureGuide.test.ts).
- [Bounded phase collector and sanitizer](/Users/archerclawdington/veneer-os/server/src/ops/webOperationMetrics.ts), [phase and atomic-publication tests](/Users/archerclawdington/veneer-os/server/test/webOperationMetrics.test.ts).
- [Bounded reads](/Users/archerclawdington/veneer-os/web/src/lib/boundedRead.ts), [bounded-read tests](/Users/archerclawdington/veneer-os/web/src/lib/boundedRead.test.ts), [Bots screen](/Users/archerclawdington/veneer-os/web/src/screens/Bots.tsx), [read API](/Users/archerclawdington/veneer-os/web/src/lib/bots.ts), [call polling](/Users/archerclawdington/veneer-os/web/src/components/BotCalls.tsx).

## December 16 bounded reads (build #1287, deployment pending)

Sampled replacement-web evidence reported bots_list synchronous time 18,279 ms,
search 8,163 ms, routines 6,594 ms and maximum loop delay 22,833 ms, with direct
runner health available. The exact timer responsible remains unknown. This repair
changes only decision-list and workspace-search work; routines and disk monitoring
remain diagnostic follow-through.

The normal HTTP bot list reads 16 rows at a time in the original created_at DESC,
id order and yields after each validated/hydrated row. No list read cache or SQL
cursor survives a yield. Before returning it re-reads authorization, evidence and
current views cooperatively, preserving response fields and revocation checks.
Other synchronous service callers retain their existing contract. Concurrent
updates have the same live-read limitations as other multi-step request reads;
this is not a transaction-wide snapshot or execution authority.

The normal HTTP workspace search serializes FTS ranking in read-only disposable
workers per database. The original rank/rowid tie ordering and 1,500-candidate cap
remain intact; access filtering, body reads, pagination and indexing counts stay
on the owning connection after ranking. Admission is capped at eight active-or-waiting searches per database. Workers have a 30-second deadline and
hold no credentials or business authority. In-memory fixtures retain the existing
synchronous search API. Index maintenance limits changed decision/huddle reads
to 32 per pass and conversation writes to eight events per transaction, yielding
between slices. Empty documents record progress to avoid starving later rows.

No restart, activation, runner change, recovery replay or live overload test is
part of this build. Validation and build outputs use a disposable isolated copy,
so they cannot be loaded by a live checkout service on respawn.

Changed implementation: [decision service](/Users/archerclawdington/veneer-os/server/src/bots/service.ts),
[decision HTTP route](/Users/archerclawdington/veneer-os/server/src/bots/routes.ts),
[search implementation](/Users/archerclawdington/veneer-os/server/src/botWorkflows/search.ts),
[search HTTP route](/Users/archerclawdington/veneer-os/server/src/botWorkflows/routes.ts),
[regression tests](/Users/archerclawdington/veneer-os/server/test/cooperativeWebWork.test.ts),
[guide](/Users/archerclawdington/veneer-os/server/src/featureGuide/catalog.ts).

The shutdown fixture is [cooperativeWebChild.ts](/Users/archerclawdington/veneer-os/server/test/fixtures/cooperativeWebChild.ts); it runs only a synthetic isolated HTTP server and receives SIGTERM only from its test.

Validation includes synthetic histories of 1,200–3,000 decisions with discussion
history, a 20,000-document search index, concurrent HTTP list/search requests,
20 repeated health requests (each under a one-second offline ceiling), revocation
while list work yields, ranking/page parity, and an isolated child web process
that drains an in-flight list request and exits zero on SIGTERM. These are fixture
acceptance checks, not proof of live stability or identification of the sampled
timer. The [existing performance test](/Users/archerclawdington/veneer-os/server/test/performanceRepair.test.ts)
now asserts the tighter transaction bound. The full suite also exposed a dated
[Brock test fixture](/Users/archerclawdington/veneer-os/server/test/brockRelay.test.ts)
that mixed a Dec 8–10 injected clock with SQLite's real Dec 16 creation timestamp;
only that fixture timestamp was aligned. No Brock product behavior changed.

Final isolated validation passed on Node 24: root typecheck; 119 installer tests;
3,471 server tests (20 skipped); 1,063 web tests; 67 browser-manager tests; and the
root production build. The build emitted the existing large-bundle warning.
No live checkout build output, runtime activation, runner changes, restart or
business replay was performed. Deployment remains pending explicit maintenance
authority. The disposable source/build/test copy was removed after completion.
