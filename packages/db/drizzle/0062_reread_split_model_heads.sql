-- A split model keeps its MTP head's tensors in a later part (GLM-5.3-Flash's
-- sixth of six), and the header reader used to look only in the first, so a
-- split model with a head of its own stored `mtp: null`. The boot backfill
-- never re-reads a stored fact, null included; dropping the null makes it read
-- the files again, every part this time.
UPDATE "local_models"
SET "meta" = "meta" - 'mtp'
WHERE "meta" -> 'mtp' = 'null'::jsonb
  AND jsonb_typeof("files") = 'array'
  AND jsonb_array_length("files") > 1;
