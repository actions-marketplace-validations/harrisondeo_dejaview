ALTER TYPE "public"."a11y_mode" RENAME TO "check_mode";--> statement-breakpoint
CREATE TYPE "public"."issue_kind" AS ENUM('a11y', 'errors');--> statement-breakpoint
ALTER TABLE "a11y_issue" RENAME TO "issue";--> statement-breakpoint
ALTER TABLE "issue" RENAME CONSTRAINT "a11y_issue_pkey" TO "issue_pkey";--> statement-breakpoint
ALTER TABLE "issue" RENAME CONSTRAINT "a11y_issue_build_id_build_id_fk" TO "issue_build_id_build_id_fk";--> statement-breakpoint
ALTER TABLE "issue" ADD COLUMN "kind" "issue_kind" DEFAULT 'a11y' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
DROP INDEX "a11y_issue_key";--> statement-breakpoint
CREATE UNIQUE INDEX "issue_key" ON "issue" USING btree ("build_id","kind","story_id","viewport","rule","target");--> statement-breakpoint
ALTER INDEX "a11y_issue_story" RENAME TO "issue_story";--> statement-breakpoint
ALTER TABLE "build" ADD COLUMN "errors_mode" "check_mode";--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "errors_mode" "check_mode" DEFAULT 'warn' NOT NULL;--> statement-breakpoint
ALTER TABLE "snapshot" ADD COLUMN "errors" jsonb;
