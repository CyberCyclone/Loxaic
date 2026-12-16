-- The context length setting (`loadSettings.ctxSize`) and each YaRN stage's
-- `ctxSize` used to be llama.cpp's `ctx-size`, the whole load's context,
-- which llama-server splits between separate slots. They are now per
-- conversation, and the server gives llama.cpp that once for each separate
-- slot (load-settings.ts `loadContext`). Divide the stored totals by the slot
-- count wherever slots are separate (`parallel` above 1 and the KV cache not
-- unified, `kvSequences`), so every model loads with the `ctx-size` it had.
-- A unified cache, or `parallel` unset or 1, already meant the same thing.
--
-- A row is converted only when what it would become is still valid: each
-- stored context at least 512 a slot (the setting's floor; a row below it
-- would render the preset with defaults), and the stages still growing from
-- the standard context (the trained length shared out, when that is blank).
-- Any other row is left as it was, to load at its value once for each slot,
-- rather than changed into something the server refuses.
UPDATE "local_models"
SET
  "load_settings" = CASE
    WHEN jsonb_typeof("load_settings" -> 'ctxSize') = 'number' THEN jsonb_set(
      "load_settings",
      '{ctxSize}',
      to_jsonb(floor(("load_settings" ->> 'ctxSize')::numeric / ("load_settings" ->> 'parallel')::numeric)::int)
    )
    ELSE "load_settings"
  END,
  "context_stages" = CASE
    WHEN jsonb_typeof("context_stages" -> 'stages') = 'array' THEN jsonb_set(
      "context_stages",
      '{stages}',
      (
        SELECT COALESCE(
          jsonb_agg(
            CASE
              WHEN jsonb_typeof(e.stage -> 'ctxSize') = 'number' THEN jsonb_set(
                e.stage,
                '{ctxSize}',
                to_jsonb(floor((e.stage ->> 'ctxSize')::numeric / ("load_settings" ->> 'parallel')::numeric)::int)
              )
              ELSE e.stage
            END
            ORDER BY e.n
          ),
          '[]'::jsonb
        )
        FROM jsonb_array_elements("context_stages" -> 'stages') WITH ORDINALITY AS e(stage, n)
      )
    )
    ELSE "context_stages"
  END
WHERE jsonb_typeof("load_settings" -> 'parallel') = 'number'
  AND ("load_settings" ->> 'parallel')::numeric > 1
  AND COALESCE("load_settings" -> 'kvUnified', 'false'::jsonb) <> 'true'::jsonb
  AND NOT EXISTS (
    SELECT 1
    FROM (
      SELECT c.per_slot, c.stored, lag(c.per_slot) OVER (ORDER BY c.n) AS previous
      FROM (
        -- The standard context (n = 0), then each stage, a slot's share.
        SELECT
          0::bigint AS n,
          CASE
            WHEN jsonb_typeof("local_models"."load_settings" -> 'ctxSize') = 'number'
              THEN floor(("local_models"."load_settings" ->> 'ctxSize')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric)
            WHEN jsonb_typeof("local_models"."meta" -> 'nCtxTrain') = 'number'
              THEN floor(("local_models"."meta" ->> 'nCtxTrain')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric)
          END AS per_slot,
          jsonb_typeof("local_models"."load_settings" -> 'ctxSize') = 'number' AS stored
        UNION ALL
        SELECT
          s.n,
          floor((s.stage ->> 'ctxSize')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric),
          true
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof("local_models"."context_stages" -> 'stages') = 'array' THEN "local_models"."context_stages" -> 'stages' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS s(stage, n)
        WHERE jsonb_typeof(s.stage -> 'ctxSize') = 'number'
      ) c
    ) o
    WHERE (o.stored AND o.per_slot < 512) OR o.per_slot <= o.previous
  );
