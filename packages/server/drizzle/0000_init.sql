CREATE TYPE "public"."build_status" AS ENUM('uploading', 'diffing', 'passed', 'changes', 'approved', 'rejected', 'failed');--> statement-breakpoint
CREATE TYPE "public"."decision" AS ENUM('pending', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."diff_kind" AS ENUM('changed', 'new', 'removed');--> statement-breakpoint
CREATE TABLE "build" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"build_key" text NOT NULL,
	"commit_sha" text NOT NULL,
	"branch" text NOT NULL,
	"pr_number" integer,
	"ancestors" text[] DEFAULT '{}'::text[] NOT NULL,
	"base_build_id" uuid,
	"status" "build_status" DEFAULT 'uploading' NOT NULL,
	"shard_total" integer DEFAULT 1 NOT NULL,
	"shards_completed" integer[] DEFAULT '{}'::int[] NOT NULL,
	"storybook_url" text,
	"check_run_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "diff" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"build_id" uuid NOT NULL,
	"story_id" text NOT NULL,
	"title" text NOT NULL,
	"name" text NOT NULL,
	"viewport" text NOT NULL,
	"kind" "diff_kind" NOT NULL,
	"base_hash" text,
	"head_hash" text,
	"compared" boolean DEFAULT false NOT NULL,
	"changed_percent" real DEFAULT 0 NOT NULL,
	"regions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"width" integer,
	"height" integer,
	"decision" "decision" DEFAULT 'pending' NOT NULL,
	"auto_approved" boolean DEFAULT false NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "image" (
	"hash" text PRIMARY KEY NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"repo" text,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"token_hash" text NOT NULL,
	"threshold" real DEFAULT 0.1 NOT NULL,
	"min_changed_percent" real DEFAULT 0 NOT NULL,
	"github_installation_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_name_unique" UNIQUE("name"),
	CONSTRAINT "project_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "review" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"diff_id" uuid NOT NULL,
	"decision" "decision" NOT NULL,
	"user_login" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"build_id" uuid NOT NULL,
	"story_id" text NOT NULL,
	"title" text NOT NULL,
	"name" text NOT NULL,
	"viewport" text NOT NULL,
	"image_hash" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"flaky" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "build" ADD CONSTRAINT "build_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "diff" ADD CONSTRAINT "diff_build_id_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."build"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_diff_id_diff_id_fk" FOREIGN KEY ("diff_id") REFERENCES "public"."diff"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot" ADD CONSTRAINT "snapshot_build_id_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."build"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot" ADD CONSTRAINT "snapshot_image_hash_image_hash_fk" FOREIGN KEY ("image_hash") REFERENCES "public"."image"("hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "build_project_key" ON "build" USING btree ("project_id","build_key");--> statement-breakpoint
CREATE UNIQUE INDEX "build_project_number" ON "build" USING btree ("project_id","number");--> statement-breakpoint
CREATE INDEX "build_project_commit" ON "build" USING btree ("project_id","commit_sha");--> statement-breakpoint
CREATE INDEX "build_project_pr" ON "build" USING btree ("project_id","pr_number");--> statement-breakpoint
CREATE UNIQUE INDEX "diff_build_story_viewport" ON "diff" USING btree ("build_id","story_id","viewport");--> statement-breakpoint
CREATE INDEX "diff_story_head" ON "diff" USING btree ("story_id","viewport","head_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "snapshot_build_story_viewport" ON "snapshot" USING btree ("build_id","story_id","viewport");