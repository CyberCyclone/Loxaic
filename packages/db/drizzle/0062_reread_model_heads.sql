-- The header reader used to miss two layouts of a model's own MTP head, so
-- these models stored `mtp: null`: a split model keeps the head's tensors in
-- a later part (GLM-5.3-Flash's sixth of six) and only the first was read,
-- and a head's tensors may be top-level `nextn.*` rather than
-- `blk.N.nextn.*`. The boot backfill never re-reads a stored fact, null
-- included; dropping the null makes it read every model's files again.
UPDATE "local_models"
SET "meta" = "meta" - 'mtp'
WHERE "meta" -> 'mtp' = 'null'::jsonb;
