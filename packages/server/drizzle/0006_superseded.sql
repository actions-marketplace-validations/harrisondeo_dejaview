ALTER TYPE "public"."build_status" ADD VALUE 'superseded';--> statement-breakpoint
ALTER TABLE "build" ADD COLUMN "superseded_by" uuid;