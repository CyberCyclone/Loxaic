-- Every routine before this one ran Manual: it keeps doing so. Only a routine made from here on starts in Auto.
ALTER TABLE "routines" ADD COLUMN "permission_mode" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "routines" ALTER COLUMN "permission_mode" SET DEFAULT 'auto';
