# Web stalls of 3 to 6 seconds: cause and proposed fix (December 22, 2026)

Read-only investigation, requested by Nick. Nothing in the product or live database was changed.

## What happens

Web runs its database queries on the same thread that answers every request. When a query has to read
from disk, everything waits. In a 40-second live sample (10:35 AM ET), about 35% of that thread's
time was disk reads, `/healthz` took up to 6.0 s, and the runner answered in milliseconds.

## Cause

Two frequent queries read far more of `conversations` than they need. Each row also carries a 4.4 KB
instruction snapshot, so the table is about 240 MB.

| Query | How often | Reads | Needs |
| --- | --- | --- | --- |
| ERVP chat list (`routes/api.ts`, `GET /conversations`) | every 5 s per open tab | about 6,200 open rows | 55 rows |
| Search indexing (`botWorkflows/search.ts`, `tickSearch`) | every 5 s, always | all 51,000 rows | usually 0 to 4 rows |

They are fast while macOS still has the pages in memory and take seconds when it does not. This Mac
has 16 GB, and the database is 7.8 GB. Only 83 of 6,478 open chats are ordinary ones: 3,568 are side
chats and 2,827 are automation runs, and about 450 more are added each day, so this keeps growing.

## Measured on isolated clones

Each figure is from a fresh clone, so nothing was cached. Two rounds agreed.

| Query | From disk today | With index | Cached today |
| --- | --- | --- | --- |
| Chat list | 3,264 / 3,227 ms | 10 / 10 ms | 11 to 13 ms |
| Search indexing | 3,929 / 3,830 ms | 238 / 241 ms | 22 to 25 ms |

## Proposed fix (not applied)

1. A partial index for ordinary open chats:
   `conversations(project_id, last_active_at DESC) WHERE archived=0 AND side_chat_of IS NULL AND channel<>'automation'`.
   The list route binds `archived` as a parameter, so it must use a literal for SQLite to pick this index.
2. A covering index for search indexing: `conversations(last_active_at DESC, id)`.
3. Timing labels for the chat list and other unlabeled routes.

Building both indexes took 3.2 s on the clone. They need a migration, so that restart also runs one
foreign key check (about 90 s per service that applies a migration).

## What is not proven

- The live process does not name its queries. The match rests on the clone timings, the 5-second
  schedule and the access patterns in the samples (table scans, row lookups, overflow reads).
- The samples also show other row lookups. Expect far fewer long stalls, not zero.
- Stalls came before the 9:56 AM restart: one spell was open at 9:33 AM. Heavy testing on this Mac
  that morning may have added disk load.
