-- Nothing ever wrote to "devices" before this migration; clear any stray row so
-- the NOT NULL columns below can be added.
DELETE FROM "devices";--> statement-breakpoint
ALTER TABLE "devices" DROP CONSTRAINT "devices_user_id_user_id_fk";
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "subagent_model_labels" jsonb;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "instance_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "slug" text NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "admin_disabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "last_models" jsonb;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_user_instance_idx" ON "devices" USING btree ("user_id","instance_id");--> statement-breakpoint
CREATE UNIQUE INDEX "devices_slug_idx" ON "devices" USING btree ("slug");