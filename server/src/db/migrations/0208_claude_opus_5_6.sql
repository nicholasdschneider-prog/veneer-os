-- Build #1357 (2026-12-22): Claude Opus 5.6 and Sonnet 5.6 shipped 2026-12-21.
-- Opus 5.6 replaces Opus 5.5 at the same price as the Claude default; superseded
-- Claude models leave the picker. Selections only: messages, frozen
-- instructions and audit payloads keep the model they recorded.
-- Claude Sonnet 5.5 stays selectable and its chats keep it (owner preference).

UPDATE assistants SET default_model = 'claude-opus-5-6'
WHERE default_provider = 'claude' AND default_model IN ('claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8');
UPDATE assistants SET default_model = 'claude-fable-5-2'
WHERE default_provider = 'claude' AND default_model = 'claude-fable-5-1';
UPDATE assistants SET default_model = 'claude-sonnet-5-6'
WHERE default_provider = 'claude' AND default_model = 'claude-sonnet-5';

UPDATE conversations SET model = 'claude-opus-5-6'
WHERE provider = 'claude' AND model IN ('claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8');
UPDATE conversations SET model = 'claude-fable-5-2'
WHERE provider = 'claude' AND model = 'claude-fable-5-1';
UPDATE conversations SET model = 'claude-sonnet-5-6'
WHERE provider = 'claude' AND model = 'claude-sonnet-5';

UPDATE scheduled_tasks SET model = 'claude-opus-5-6'
WHERE provider = 'claude' AND model IN ('claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8');
UPDATE scheduled_tasks SET model = 'claude-fable-5-2'
WHERE provider = 'claude' AND model = 'claude-fable-5-1';
UPDATE scheduled_tasks SET model = 'claude-sonnet-5-6'
WHERE provider = 'claude' AND model = 'claude-sonnet-5';

-- The Claude provider default moves to Opus 5.6.
UPDATE settings SET value_json = json_set(value_json, '$.providerDefaults.claude', 'claude-opus-5-6')
WHERE key = 'model_prefs'
  AND json_extract(value_json, '$.providerDefaults.claude') IN ('claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8');
UPDATE settings SET value_json = json_set(value_json, '$.providerDefaults.claude', 'claude-fable-5-2')
WHERE key = 'model_prefs' AND json_extract(value_json, '$.providerDefaults.claude') = 'claude-fable-5-1';
UPDATE settings SET value_json = json_set(value_json, '$.providerDefaults.claude', 'claude-sonnet-5-6')
WHERE key = 'model_prefs' AND json_extract(value_json, '$.providerDefaults.claude') = 'claude-sonnet-5';

-- The new models are never hidden.
UPDATE settings SET value_json = json_set(value_json, '$.hiddenModels', json((
  SELECT json_group_array(value) FROM json_each(settings.value_json, '$.hiddenModels')
  WHERE value NOT IN ('claude:claude-opus-5-6', 'claude:claude-sonnet-5-6')
)))
WHERE key = 'model_prefs' AND json_type(value_json, '$.hiddenModels') = 'array';

-- Where Opus 5.6 is now the Claude default, Opus 5.5 stays in the catalog as
-- the refusal fallback but leaves the picker list; the owner can unhide it.
UPDATE settings SET value_json = json_insert(value_json, '$.hiddenModels[#]', 'claude:claude-opus-5-5')
WHERE key = 'model_prefs'
  AND json_type(value_json, '$.hiddenModels') = 'array'
  AND json_extract(value_json, '$.providerDefaults.claude') = 'claude-opus-5-6'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(settings.value_json, '$.hiddenModels') WHERE value = 'claude:claude-opus-5-5'
  );

-- A saved Claude picker order may name retired ids; swap them for successors
-- and keep the first occurrence of each.
UPDATE settings SET value_json = json_set(value_json, '$.modelOrder.claude', json((
  SELECT json_group_array(id) FROM (
    SELECT id FROM (
      SELECT CAST(key AS INTEGER) AS pos, CASE value
        WHEN 'claude-opus-5-5' THEN 'claude-opus-5-6'
        WHEN 'claude-opus-5' THEN 'claude-opus-5-6'
        WHEN 'claude-opus-4-8' THEN 'claude-opus-5-6'
        WHEN 'claude-fable-5-1' THEN 'claude-fable-5-2'
        WHEN 'claude-sonnet-5' THEN 'claude-sonnet-5-6'
        ELSE value END AS id
      FROM json_each(settings.value_json, '$.modelOrder.claude')
    ) GROUP BY id ORDER BY min(pos)
  )
)))
WHERE key = 'model_prefs' AND json_type(value_json, '$.modelOrder.claude') = 'array';
