# Web stalls of 3 to 6 seconds: cause and fix (December 22, 2026)

Requested by Nick. The investigation was read-only; the fix below followed as build #1367.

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

## Fix (build #1367, approved by Nick December 22)

Migration `0209_conversation_hot_indexes.sql` adds two indexes and changes no rows:

1. `idx_conversations_open_list` holds the columns the chat list filters on, for open chats only. It
   replaces the project-only index first proposed: that one left the unfiled list, also polled every
   5 seconds, reading 2.7 to 3.3 s from disk. One index now serves every open list.
2. `idx_conversations_activity` covers search indexing.

The list route writes `archived = 0` as a literal, which SQLite needs before it will use the first
index. The chat list, archived list and recent chats also report their timing now.

Final timings on fresh clones, from disk. The rows returned were identical for all three users.

| Query | Before | After |
| --- | --- | --- |
| Project chat list | 3,832 ms | 63 ms |
| Unfiled chat list | 3,272 ms | 34 ms |
| All open chats | 2,572 ms | 61 ms |
| Search indexing | 4,064 ms | 310 ms |

With 2,741 finished automation runs reopened on the clone, the open lists took 37 to 149 ms, so they
stay fast if runs build up again. The archived list is unchanged at about 3 s from disk. It loads
only when someone opens it.

## What is not proven

- The live process does not name its queries. The match rests on the clone timings, the 5-second
  schedule and the access patterns in the samples (table scans, row lookups, overflow reads).
- The samples also show other row lookups. Expect far fewer long stalls, not zero.
- Stalls came before the 9:56 AM restart: one spell was open at 9:33 AM. Heavy testing on this Mac
  that morning may have added disk load.
