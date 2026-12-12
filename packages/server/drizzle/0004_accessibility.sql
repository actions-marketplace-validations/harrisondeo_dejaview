CREATE TYPE "public"."a11y_mode" AS ENUM('off', 'warn', 'fail');--> statement-breakpoint
CREATE TABLE "a11y_issue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"build_id" uuid NOT NULL,
	"story_id" text NOT NULL,
	"title" text NOT NULL,
	"name" text NOT NULL,
	"viewport" text NOT NULL,
	"rule" text NOT NULL,
	"impact" text,
	"help" text NOT NULL,
	"help_url" text NOT NULL,
	"target" text NOT NULL,
	"html" text NOT NULL,
	"box" jsonb,
	"blocking" boolean NOT NULL,
	"decision" "decision" DEFAULT 'pending' NOT NULL,
	"auto_approved" boolean DEFAULT false NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "build" ADD COLUMN "a11y_mode" "a11y_mode";--> statement-breakpoint
ALTER TABLE "project" ADD COLUMN "a11y_mode" "a11y_mode" DEFAULT 'warn' NOT NULL;--> statement-breakpoint
ALTER TABLE "snapshot" ADD COLUMN "a11y" jsonb;--> statement-breakpoint
ALTER TABLE "a11y_issue" ADD CONSTRAINT "a11y_issue_build_id_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."build"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "a11y_issue_key" ON "a11y_issue" USING btree ("build_id","story_id","viewport","rule","target");--> statement-breakpoint
CREATE INDEX "a11y_issue_story" ON "a11y_issue" USING btree ("story_id","viewport","rule");