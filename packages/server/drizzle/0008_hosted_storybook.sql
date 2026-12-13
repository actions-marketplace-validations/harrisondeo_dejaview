CREATE TABLE "build_storybook_file" (
	"build_id" uuid NOT NULL,
	"path" text NOT NULL,
	"hash" text NOT NULL,
	CONSTRAINT "build_storybook_file_build_id_path_pk" PRIMARY KEY("build_id","path")
);
--> statement-breakpoint
CREATE TABLE "storybook_file" (
	"hash" text PRIMARY KEY NOT NULL,
	"bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "build" ADD COLUMN "storybook_hosted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "usage" ADD COLUMN "storybook_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "build_storybook_file" ADD CONSTRAINT "build_storybook_file_build_id_build_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."build"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "build_storybook_file" ADD CONSTRAINT "build_storybook_file_hash_storybook_file_hash_fk" FOREIGN KEY ("hash") REFERENCES "public"."storybook_file"("hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "build_storybook_file_hash" ON "build_storybook_file" USING btree ("hash");