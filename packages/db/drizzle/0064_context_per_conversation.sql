-- The context length setting (`loadSettings.ctxSize`) and each YaRN stage's
-- `ctxSize` used to be llama.cpp's `ctx-size`, the whole load's context,
-- which llama-server splits between separate slots. They are now per
-- conversation, and the server gives llama.cpp that once for each separate
-- slot (load-settings.ts `loadContext`). Divide the stored totals by the slot
-- count wherever slots are separate (`parallel` above 1 and the KV cache not
-- unified, `kvSequences`), so every model loads with the `ctx-size` it had.
-- A unified cache, or `parallel` unset or 1, already meant the same thing.
--
-- Every such row is converted, since the new code reads every value per
-- conversation, and kept valid rather than exact where it must be:
-- - a context under the setting's floor of 512 a slot becomes 512;
-- - each stage stays at least one token above the one before it (the
--   standard context first: the trained length shared out, when blank);
-- - a stage that, once per slot, would pass llama.cpp's 32-bit context is
--   dropped, as it could never load.
-- An invalid row would otherwise render its preset with every setting
-- dropped (load-settings.ts `presetLines`).
--
-- Every host's rows, not this one's: the journal is the database's, so only
-- the first host to upgrade runs this. Hosts sharing a database upgrade
-- together; one still on an older build reads the divided values as totals.
UPDATE "local_models"
SET
  "load_settings" = CASE
    WHEN jsonb_typeof("load_settings" -> 'ctxSize') = 'number' THEN jsonb_set(
      "load_settings",
      '{ctxSize}',
      to_jsonb(GREATEST(512, floor(("load_settings" ->> 'ctxSize')::numeric / ("load_settings" ->> 'parallel')::numeric))::int)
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
            CASE WHEN g.share IS NULL THEN g.stage ELSE jsonb_set(g.stage, '{ctxSize}', to_jsonb(g.grown::int)) END
            ORDER BY g.n
          ) FILTER (WHERE g.n > 0 AND (g.share IS NULL OR g.grown <= floor(2147483647 / ("local_models"."load_settings" ->> 'parallel')::numeric))),
          '[]'::jsonb
        )
        FROM (
          -- Each context a slot's share, standard (n = 0) first; `grown` is
          -- the least that is at least that share and above every one before.
          SELECT c.n, c.stage, c.share, c.n + max(c.share - c.n) OVER (ORDER BY c.n ROWS UNBOUNDED PRECEDING) AS grown
          FROM (
            SELECT
              0::bigint AS n,
              NULL::jsonb AS stage,
              CASE
                WHEN jsonb_typeof("local_models"."load_settings" -> 'ctxSize') = 'number'
                  THEN GREATEST(512, floor(("local_models"."load_settings" ->> 'ctxSize')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric))
                WHEN jsonb_typeof("local_models"."meta" -> 'nCtxTrain') = 'number'
                  THEN floor(("local_models"."meta" ->> 'nCtxTrain')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric)
              END AS share
            UNION ALL
            SELECT
              e.n,
              e.stage,
              CASE
                WHEN jsonb_typeof(e.stage -> 'ctxSize') = 'number'
                  THEN floor((e.stage ->> 'ctxSize')::numeric / ("local_models"."load_settings" ->> 'parallel')::numeric)
              END
            FROM jsonb_array_elements("local_models"."context_stages" -> 'stages') WITH ORDINALITY AS e(stage, n)
          ) c
        ) g
      )
    )
    ELSE "context_stages"
  END
WHERE jsonb_typeof("load_settings" -> 'parallel') = 'number'
  AND ("load_settings" ->> 'parallel')::numeric > 1
  AND COALESCE("load_settings" -> 'kvUnified', 'false'::jsonb) <> 'true'::jsonb;
