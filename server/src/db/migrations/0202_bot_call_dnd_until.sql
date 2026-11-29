-- Timed do not disturb: no bot rings or phones this person until this time. NULL means no timer.
ALTER TABLE bot_call_settings ADD COLUMN dnd_until_ms INTEGER;
