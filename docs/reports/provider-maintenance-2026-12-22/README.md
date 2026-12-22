# Provider maintenance — December 22, 2026 (Claude Opus 5.6 and Sonnet 5.6)

Build #1357, requested by Nick after Anthropic's December 21 launch of Claude Opus 5.6 and Claude Sonnet 5.6: "Bake them in to veneer and retire the old versions if we need to based on efficiency."

| Runtime | Previous | Installed and pinned |
| --- | --- | --- |
| Claude Code | 2.1.322 | 2.1.355 |
| Codex CLI (unchanged) | 0.177.4 | 0.177.4 |
| Grok (unchanged) | 1.0.5 | 1.0.5 |

## Evidence

- The authenticated Models API with the service's Claude account lists `claude-opus-5-6` and `claude-sonnet-5-6` (created 2026-12-21) first.
- Anthropic's docs require Claude Code 2.1.354 or later for both models. Pricing is the same as 5.5: Opus $4/$20 and Sonnet $2/$10 per MTok, both with 1M context and 128K output.
- Anthropic says Opus 5.6 beats Opus 5.5 at similar or lower cost per task. Sonnet 5.6 is stronger but costs about 10% more in Claude Code.
- Claude 2.1.355, run with the service home and token, answered `OK` on `claude-opus-5-6`, `claude-sonnet-5-6` and `claude-haiku-5-5`.
- A raw OAuth `/v1/messages` call on `claude-haiku-5-5` returned 429 with no unified rate-limit headers. Haiku 4.5 still returns them, so the usage probe stays on Haiku 4.5.

## Source changes

- **Picker catalog:** Opus 5.6, Opus 5.5 (refusal fallback), Fable 5.2, Sonnet 5.6, Sonnet 5.5 (kept at the owner's request) and Haiku 5.5. Fable 5.1, Opus 5, Opus 4.8, Sonnet 5 and Haiku 4.5 are retired.
- **Migration `0208_claude_opus_5_6.sql`:**
  - Saved selections on Opus 5.5, Opus 5 and Opus 4.8 move to Opus 5.6.
  - Fable 5.1 moves to Fable 5.2, and Sonnet 5 moves to Sonnet 5.6.
  - The Claude provider default becomes Opus 5.6, and Opus 5.5 is hidden from the picker.
  - Sonnet 5.5 is untouched.
  - Messages and audit payloads are not changed.
- **Background turns:** the memory curator and the token check run on Haiku 5.5 (about a tenth of Haiku 4.5's price).

## Validation and deployment

- **Typecheck and tests:** typecheck passed. Full `npm test` passed: server 3,523 (20 skipped), web 1,063, browser-manager 67, installer 119.
- **Build:** `npm run build` passed with only the existing large-chunk warning.
- **Migration dry run:** on a slim copy of the live tables it moved 997 open chats to Opus 5.6 and 3 to Fable 5.2, left Sonnet 5.5 alone, and left 13 schedules on Opus 5.6 and 2 on Fable 5.2.
- **Deployment:** the runtime symlink switch takes effect on each newly spawned Claude turn. The catalog and the migration ship with the next web and runner restart, which needs an approved window.

## Rollback

Claude 2.1.322 remains installed at `~/veneer-pro-home/.local/lib/veneer-provider-runtimes/claude-2.1.322`. Under a build slot, revert this change and run `installer/provider-runtimes.mjs --service-home /Users/archerclawdington/veneer-pro-home --provider claude`. Opus 5.5 stays selectable (unhide it in the picker) if Opus 5.6 refusals get in the way.

## Deployment correction (December 22, 2026)

The forced web and runner restart began at 14:56:37 UTC (9:56 AM Eastern) and caused downtime, followed by recovery. The restart log recorded two 30-second replacement timeouts and a failed local health check, yet the wrapper wrote its completion marker. That marker was not evidence of a healthy deployment.

- **Downtime:** the last healthy watchdog sample was 14:56:13 UTC. Samples from 14:56:43 to 14:58:43 failed. The first healthy sample was 14:59:14 UTC.
- **Recovery:** the original replacements, web PID 28855 and runner PID 29389, became healthy without a second restart.
- **Migrations:** 0206, 0207 and 0208 were recorded at 14:56:40, 14:57:12 and 14:58:01 UTC.
- **Exit code:** the logged "exit 0" was the status of `date`, not of the restart. The real code was not captured.
- **Follow-up:** build #1362 corrects readiness reporting. The slow startup query is not yet confirmed.
