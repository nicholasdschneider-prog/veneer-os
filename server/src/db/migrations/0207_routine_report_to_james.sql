-- Build #1351 (James for Nick, 2026-12-21): a routine the owner (or James
-- relaying the owner) asked to report to James may call report_to_james during
-- its own runs. Off by default.
ALTER TABLE bot_routines ADD COLUMN report_to_james INTEGER NOT NULL DEFAULT 0;
