# Nick's Personal Live Stage

The TV shows a presentation composed by James. Project research stays on the separate brief page.
It is separate from the Live Call HUD. Code: `server/src/stage/`, contract `contract.ts` (mirrored in
`web/src/lib/stageTypes.ts`), migration `0215_james_stage.sql`, tests `server/test/liveStage.test.ts`.

## Pages

Both are for the owner's login only and have no navigation (`web/src/screens/LiveStage.tsx`).

- `https://nicksworld.dev/#/stage`: the project James has up now.
- `https://nicksworld.dev/#/brief/<thread_id>`: one project, permanently.

## Routes

| Route | Who | Effect |
|---|---|---|
| `POST /api/james/stage` | James (bearer key) | put up or change a presentation and return the stage |
| `GET /api/james/stage` | James | what the stage shows |
| `GET /api/james/stage/screenshot` | James | a PNG of it, see Screenshots |
| `POST /api/james/stage/preview` | James | a PNG of what an update would show; changes nothing |
| `GET /api/james/brief/:thread_id` | James | one thread's brief, on the stage or not |
| `GET /api/stage` | Nick, signed in | `StageView` |
| `POST /api/stage/shown` | Nick's page | which page it is on, and the size of the screen |
| `GET /api/stage/brief/:thread_id` | Nick | `BriefView`; reading saves nothing |
| `GET /api/stage/asset/:thread_id?path=&from=` | Nick | one picture; `from` is the document it is relative to |

`/ws` sends the owner's sockets `{kind: 'stage_updated', revision, thread_id}`. It carries no content; the page reads
`GET /api/stage` again. Every write increments the revision. The page also checks on visibility changes and every 30 seconds.
Repeating a read keeps the current page. A new revision opens on page one.

## Compose a screen

POST to `/api/james/stage`. Send the thread ID or a unique prefix of at least eight characters the first time
and to switch projects. Omit it to change the current screen. Send a nonempty title to start fresh, including
clearing activity. Without a title, omitted fields keep their values and null or empty fields clear them.
Activity also clears when you switch projects.

```json
{
  "thread_id": "3c2e2c85",
  "title": "Docked vacuum",
  "open_decision": "Nick Rost wants pricing on both.",
  "layout": "side-by-side",
  "body": "Cordless in a dock\n---\nBuilt into a cabinet, like Intervac",
  "status": "Lot check-in already covers theft."
}
```

- Use `body` for Markdown or `html` for an HTML fragment (also `body` with `format: "html"`). Each takes
  up to 20,000 characters. Choose one. Markdown supports headings, lists, emphasis, quotes, paragraphs,
  horizontal rules and pipe tables. Use a standalone `---` with blank lines around it for a page break.
  Line breaks (also `<br>`), numbers and nested points are kept. Links show their words only.
- HTML is parsed on the server into inert presentation text. Use headings, paragraphs, lists, emphasis,
  blockquotes, breaks and simple tables. Attributes, actions, styles and embedded resources are discarded.
  The TV renders only fixed React elements and text. Supply pictures separately in `images`.
- `layout` defaults to `auto`. Use `bullets` for one point per line, `quote` for a quotation,
  `side-by-side` for two options separated by a line containing `---` (or two lines; up to 900 characters each,
  with bold and bullets),
  `image` to lead with pictures, and `table` for an explicit table. The table field or Markdown table
  supplies its own structure. Tables stay columns, also with sentences in the cells and with other text on
  the slide. Only when the words of so many columns cannot stand side by side at the smallest size do rows become
  a heading with labeled lines. Short array rows are padded. Unknown keys and excess cells return 400.
- `open_decision` leads the body and `status` follows it (1,000 characters each). Use `section_label` for
  a short topic or progress indicator (60 characters). Each picture gets a screen with its caption and price.
- Everything goes on one slide, at the largest size that fits (76 down to 28 pixels of a 1080p screen). Only what
  does not fit at 28 continues on further pages; `---` always starts one. Tap the arrows or use
  left/right, Page Up/Down or Space. No automatic advance. The first click or ordinary key requests
  fullscreen where supported. After Esc, press F. Reduced motion disables the transition.

## Screenshots

So that James sees the slide himself instead of asking Nick for a photo (build #1472). Parameters, headers, the JSON form
and warning codes are in `GET /api/james/docs`.

- `capture.ts` opens the built app at `#/stage` in a private headless Chrome with an empty temporary profile. **It does not
  sign in and there is no bypass:** every request is answered in the process. `/api/stage` is the view the route
  computed for James, files come from `web/dist`, the card's own pictures go through the same checks as the asset route, and
  only https pictures named on the card are fetched, with the address checked and pinned at every redirect. Everything
  else fails; the browser itself has no network.
- The page tells the capture where it is through `data-page`, `data-pages` and `data-size` on `.talk`
  (`FocusView.tsx`). Keep them when changing the page.
- `/stage` reports its page, revision and size on change and every minute while visible (`useShownReport.ts`,
  `screens.ts`; memory only). The biggest display counts as the TV. After 2.5 minutes without a report, or for a new
  revision, page 1 is assumed and the answer says so.
- One Chrome at a time, three waiting, 40 seconds at most. Chrome, its crash handler and the profile
  (`/tmp/veneer-stage-shots`) are removed after every picture, and leftovers on the first one after a restart. A picture is
  reused for 30 seconds.
- The picture is what the page should look like. It cannot show the TV's picture settings, zoom or a frozen browser.

## Privacy and saved projects

`brief` is always null on the stage. Only the presentation in `focus` and explicit activity reach the TV.
A thread ID alone resumes the saved presentation or shows the waiting screen. Legacy records without a
presentation can supply only the title, status and decision James entered. No inferred fields, old tables,
documents, workspace, supplier research or conversation text are included. Only send audience-safe text,
pictures and tables. Saved presentations live in `stage_briefs.brief_json.focus` with no migration.

The full page remains at `#/brief/<thread_id>`. Legacy `view: "full"` also writes the project fields,
as does sending `catches` or `spec_markdown`. These never open the research page on the TV.
Keep those writes separate from presentation body, layout and section label. The optional
`auto_load_from_thread` setting applies only to the brief.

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
  view?: 'focus' | 'full', body?: string | null, section_label?: string | null,
  html?: string | null, format?: 'markdown' | 'html',
  layout?: 'auto' | 'bullets' | 'side-by-side' | 'image' | 'quote' | 'table' | null,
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
