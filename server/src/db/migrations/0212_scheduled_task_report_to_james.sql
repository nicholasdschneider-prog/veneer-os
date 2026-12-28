-- Build #1439 (James for Nick, 2026-12-28): a scheduled automation the owner (or
-- James relaying the owner) flagged may call report_to_james from its own run
-- chat, with an optional readable copy into one chat fixed on the task. Off by
-- default. The copy chat has no foreign key on purpose: a deleted chat must
-- show up as a failed copy, not silently turn the copy off.
ALTER TABLE scheduled_tasks ADD COLUMN report_to_james INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_tasks ADD COLUMN report_copy_thread_id TEXT;

-- The one approved automation: "GotFoam · Order care". No row, no effect elsewhere.
UPDATE scheduled_tasks
   SET report_to_james = 1, report_copy_thread_id = '261560a1-74fa-4d2b-a541-007f8e53fe9d'
 WHERE id = '0ebbf3ef-af95-4200-b70c-c1f7484c00b2';
