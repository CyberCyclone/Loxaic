CREATE TABLE "retired_model_ref_slugs" (
	"slug" text PRIMARY KEY NOT NULL,
	"retired_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Retire every prefix a stored reference already uses, so no device can take
-- the slug of a provider deleted before this table existed and inherit the
-- references still naming it. Live providers' slugs land here too, which is
-- harmless: a device can never take those anyway.
INSERT INTO "retired_model_ref_slugs" ("slug")
SELECT DISTINCT split_part(ref, '::', 1) FROM (
  SELECT model_pref->>'model' AS ref FROM "conversations" WHERE jsonb_typeof(model_pref->'model') = 'string'
  UNION ALL SELECT jsonb_array_elements_text(subagent_models) FROM "conversations" WHERE jsonb_typeof(subagent_models) = 'array'
  UNION ALL SELECT model FROM "routines" WHERE model IS NOT NULL
  UNION ALL SELECT subagent_model FROM "user_prefs" WHERE subagent_model IS NOT NULL
  UNION ALL SELECT jsonb_array_elements_text(recent_models) FROM "user_prefs" WHERE jsonb_typeof(recent_models) = 'array'
) refs
WHERE position('::' in ref) > 1
ON CONFLICT DO NOTHING;
