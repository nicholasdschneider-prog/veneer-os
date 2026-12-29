# Nick's Personal Live Stage

One big-screen page that shows the project James and Nick are talking about: status, open decision, pictures,
supplier table, open items and the spec. James puts a project up with one call and the open page updates by itself.
It is separate from the Live Call HUD. Code: `server/src/stage/`, contract `contract.ts` (mirrored in
`web/src/lib/stageTypes.ts`), migration `0215_james_stage.sql`, tests `server/test/liveStage.test.ts`.

## Pages

Both are for the owner's login only and have no navigation (`web/src/screens/LiveStage.tsx`).

- `https://nicksworld.dev/#/stage`: the project James has up now.
- `https://nicksworld.dev/#/brief/<thread_id>`: one project, permanently.

## Routes

| Route | Who | Effect |
|---|---|---|
| `POST /api/james/stage` | James (bearer key) | put a project up, or change what it shows; returns the stage, documents by name only |
| `GET /api/james/stage` | James | what the stage shows |
| `GET /api/james/brief/:thread_id` | James | one thread's brief, on the stage or not |
| `GET /api/stage` | Nick, signed in | `StageView` |
| `GET /api/stage/brief/:thread_id` | Nick | `BriefView`; reading saves nothing |
| `GET /api/stage/asset/:thread_id?path=&from=` | Nick | one picture; `from` is the document it is relative to |

`/ws` sends the owner's sockets `{kind: 'stage_updated', revision, thread_id}`. It carries no content; the page reads
`GET /api/stage` again. It is sent after every update, and when the thread on the stage finishes a turn while
`auto_load_from_thread` is on. The second case does not raise `revision`, so reload on the frame, not on a new number.

## How an update works

- `thread_id` (full id or unique prefix of 8+ characters) is needed the first time and to switch projects. Without it
  the update applies to the project on the stage.
- Omitted field: keeps its value. `null`: forgets what James set, so the thread's own data shows again. Empty string or
  list: shows nothing there. An empty `title` shows the chat title. An empty `spec_markdown` removes only the Spec tab.
- What James set is saved per thread (`stage_briefs`), so a project comes back as he left it. `live_activity` belongs
  to the screen (`stage_state`): it clears on a switch unless the same call sends it.
- `revision` rises on every update.
- A `table` row is a list in column order or an object keyed by column. Short rows are padded; a row that is too long or
  names an unknown column is 400.

## Focused card

For a client in the room: the screen shows only what James sent, in the largest type that fits. `StageView.focus` is set
and `brief` is null, so nothing from the thread reaches the browser: no table, catches, documents, workspace, chat title
or supplier names. The thread, its files and its cards are not even read. `#/brief/<thread_id>` stays the full page.

- **Fields:** `title`, `section_label` ("2 of 6", 60 characters), `status` (1,000), `open_decision` (1,000), `body`
  (markdown, 20,000), `images`, plus `live_activity`.
- **What makes a card:** `body` or `section_label`; or `title` or `open_decision` together with `images: []`; or
  `view: "focus"`. While a card is up, any of its fields keeps the screen focused, also for another thread.
- **What brings the full page back:** a `thread_id` alone, `view: "full"`, or a `table`, `catches` or `spec_markdown` with
  content. Empty ones are ignored on a card. Mixing card-only fields with full-page ones is 400.
- A call with a `title` starts a new card and nothing of the last one stays. A call without one changes the card that is
  up; `null` or an empty value removes a field.
- It is saved as `focus` inside `stage_briefs.brief_json`, apart from the full page's fields.
- About 2,000 characters fit a 1920x1080 screen, in two columns when long; more than that scrolls.
- On `#/stage` the first click or key press goes full screen (browsers allow it only then). After Esc, F brings it back.

## What the thread provides

With `auto_load_from_thread` (the default) every field James has not set is read from the thread on each request:

- **Documents:** markdown files named in the last 20 ledger messages, then in the last 12 indexed replies. At most 4,
  200 KB each, a file with "spec" in its name first.
- **Pictures:** those the documents show, then other pictures in the same folders (3 levels down, 60 in total). A
  document lying directly in `out` adds no folder pictures.
- **Table:** the table in the newest reply or the documents whose headers best match supplier, factory, price, FOB, MOQ,
  material, certification, notes, model, fit (at least two).
- **Catches:** list items under a heading or bold line such as "Open items", "Findings", "Risks", "Gaps", "Catches" or
  "Change the pitch". Checked boxes are skipped.
- **Status** from the thread registry; **open decision** from the newest live card in the chat.

With it off, gaps stay empty. Title, workspace and folder always come from the chat when not set. `generated_files` is
not a source: it never lists markdown files.

## Security

- Nick's routes refuse members, consultants, bots and spare runs with 403. The socket frame is sent only after reading
  again that the user is an active owner, and never to a bot's socket.
- Another person's private chat is 404 here, because Nick cannot open it in Veneer either.
- Files: only inside the `out` folder of the thread's own project (first or second level below the project folder, for
  shared folders such as `~/Projects`). The given path and the real path behind every link must both pass. ERVP outputs
  moved to `/Volumes/VeneerData/Veneer/ervp-out` are allowed. **A link in `out` to a folder outside it is refused**, so
  keep the files in `out`.
- Pictures: png, jpg, webp, gif, avif up to 40 MB, checked by their first bytes. No svg. Every refusal is the same 404.
- James's view leaves out documents and pictures `fileAccess.ts` would refuse him, and everything taken from them. Nick's
  view keeps them.
- `/api/james/ui/stage/...` is not available; James uses his own calls.

## Payload

```ts
{
  thread_id?: string, title?: string | null, status?: string | null, open_decision?: string | null,
  live_activity?: string | null,
  view?: 'focus' | 'full', body?: string | null, section_label?: string | null,   // focused card
  images?: { url: string, caption?: string | null, supplier?: string | null, price?: string | null }[] | null,  // 60
  table?: { columns: string[], rows: (cell[] | Record<string, cell>)[] } | null,                                // 12 x 100
  catches?: string[] | null,        // 40, inline markdown
  spec_markdown?: string | null,    // 200,000 characters
  auto_load_from_thread?: boolean,
}
```

A picture `url` is https, an absolute path, or a path from the project folder (`out/sweeper/front view.png`). In the
answer, `src` is null when the picture is missing or not allowed. The whole body may be 512 KB. Errors: 400
`invalid_body` (with `field` and `detail`) or `thread_id_required`, 404 `thread_not_found`, 413 `body_too_large`.

```sh
curl -X POST https://nicksworld.dev/api/james/stage \
  -H "Authorization: Bearer $VENEER_JAMES_API_KEY" -H 'Content-Type: application/json' -H 'Idempotency-Key: stage-0001' \
  -d '{"thread_id": "1a2b3c4d", "live_activity": "Comparing the two sweeper quotes",
       "table": {"columns": ["Supplier", "FOB"], "rows": [["Haoda", "$49.50"], {"Supplier": "Kingclean", "FOB": "$44"}]}}'
```
