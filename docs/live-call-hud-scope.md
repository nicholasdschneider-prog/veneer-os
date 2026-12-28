# Live Call HUD: scope and MVP design

Scoped and built 2026-12-28 at James's request (thread cacb0c91, build #1441), with Nick's approval.
The sign-offs at the end override the earlier sections where they differ.

## Running it

- Code: `server/src/callHud/` (`service/` is the `veneer-pro-call` process, `127.0.0.1:3104`) and
  `web/src/screens/CallHud*.tsx`. Contract: `server/src/callHud/contract.ts`.
- Install or reload only the call service: `node installer/install-darwin.mjs --call-service-only`.
  A reload needs `--maintenance-approved` and is refused during a live call.
- Public path: a tunnel rule sends `nicksworld.dev/api/callhud/media/<one segment>` to port 3104. The
  Cloudflare Access app "Veneer Live Call Audio (receive only)" (2d80795e) bypasses that path only. It
  serves the fixed notice text and the audio socket; everything else on it is 404.
- Nick is always rung first. The other party is dialed only after a person is detected on his side,
  or after he taps "I'm on, connect them".
- Card and summary model: `anthropic/claude-sonnet-5.6` through OpenRouter; set `HUD_MODEL` in Doppler
  to change it. Finished card batches are cached in `DATA_DIR/call-hud/batches` for 30 days.
- MP Health shares a folder with other projects, so its cards come only from `calls/mp-health/`,
  `hud-cards/mp-health/` and contact notes. No chats are read.

## What already exists

| Piece | State |
|---|---|
| Outbound calling | `server/src/voice/phone.ts` rings Nick's cell from the Veneer Twilio line. Bot calls only, 5 minute cap. |
| Twilio key | `TWILIO_VOICE_*` in Doppler main/prd. Can read calls (checked 2026-12-28). It cannot read caller IDs, numbers or balance. |
| Live transcription | `SONIOX_API_KEY` works for dictation today. Soniox accepts phone audio (mulaw) and vocabulary hints. |
| LiveKit, OpenAI, OpenRouter, xAI | Keys in Doppler main/prd. LiveKit is not needed for this path. |
| Search | Full-text search covers chats and decisions. It has no project filter and does not index project files. |
| Accounts and contacts | Not in Veneer. Projects have no account or contact layer. |
| Yaxo project | Not in Veneer. |

`server/src/channels/sonioxSpeechToText.ts` still sends its key in the first message. Soniox refuses
that from 2027-01-15, which breaks all Veneer dictation, so the fix belongs in the first release.

## Call path

Twilio carries the whole call and sends Veneer a copy of the audio.

1. Twilio rings Nick's cell from the Veneer line. He answers as a normal call, so AirPods work.
2. Twilio dials the other party, showing Nick's verified cell, and Nick hears ringing.
3. The other party hears the notice, then the two are connected.
4. `<Start><Stream track="both_tracks">` sends each side as a separate track, which gives the speaker labels.

The alternative, joining both sides in a LiveKit room, was rejected: the call would drop if LiveKit
failed, and Nick would hear no ringing. With this path a Veneer or Mac failure loses transcript, not the call.

- Only `TWILIO_VOICE_FROM_NUMBER` is used. The customer service line on the same account is never touched.
- An 18 second ring limit plus answering-machine detection keeps Nick's voicemail from being bridged.
- The audio socket is one new public path with its own Cloudflare Access bypass, like `/api/james`.
  It takes a single-use token that expires in 60 seconds, and checks the account and call ids. It is
  receive-only, so nobody can speak into a call through it.
- A small separate service (`veneer-pro-call`) holds the audio and transcription, so web deploys do not
  interrupt them. The Cloudflare tunnel needs a path rule to it.

## Notice and consent

- Default: a short recorded line to the other party before connection, for example "This call is
  transcribed for notes." No transcription starts until it has played.
- Per call: "I'll say it myself", or "Do not transcribe", which places a plain call with cards by
  manual search only. Stop during a call is one-way and offers to delete what was saved.
- No audio is kept, only text.
- Indiana is a one-party state, but several states, including California, Florida and Illinois,
  require everyone's consent, and the stricter rule can apply across state lines. A cell's area code
  does not show where the person is. This is not legal advice.

## Cards

- Before the call, a model reads the workspace's research files, chat titles and decisions and
  prepares cards: target cost, quotes, specs, open questions, links.
- Code keeps a figure only if its exact quote is in the source file. Conflicting figures are shown
  together with file and date.
- During the call, matching is plain word lookup with no model, so no price is generated live.
- Targets: words on screen within 0.7 s, card within 1 s of the word.

## Saved notes

- `<project folder>/calls/<date>-<contact>.md` holds the summary, decisions, action items and transcript.
- The same record goes into Veneer search through a per-project "Call notes" chat.
- New tables: `contacts`, `hud_calls`, `hud_call_segments`, `hud_packs`.

## Screens

- `#/calls`: workspace, contact, notice choice, Call.
- `#/calls/live`: the TV page, which follows the active call. The TV browser signs in to Veneer once.

## Releases

1. Call, notice, live two-speaker transcript on the TV, saved transcript and summary, Soniox key fix.
2. Prepared cards that surface on their own.
3. Ask box with cited answers, chat-history search, contact management.

Release 1 ends with one real call from Nick to a second phone he controls, checking the notice, caller
ID, AirPods, transcript and saved notes. Building waits on the sign-offs below. Going live also needs
an approved restart.

## Limits

- It covers calls started from the HUD. Incoming calls and in-person meetings are not covered, so
  Plaud is still needed for those.
- Verified-cell calls get mid-level carrier attestation (B), so some phones could show a spam label.

## Unverified until the build

- Whether Nick's cell is already verified with Twilio. The key cannot read this.
- Tunnel path routing to a second local port.
- How the notice behaves if its hosted file is unavailable.
- Transcription accuracy on phone audio for product names.

## Sign-offs (Nick, relayed by James, 2026-12-28)

1. Notice: Nick says it himself. No automated notice by default; it stays available per call.
   This replaces the default under "Notice and consent". The HUD reminds him at connection.
2. Caller ID: his cell, (574) 370-8714.
3. The receive-only public audio path is approved.
4. MP Health calls: business topics only, no patient information.
