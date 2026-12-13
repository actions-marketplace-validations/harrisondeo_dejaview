CREATE TABLE "usage" (
	"project_id" uuid NOT NULL,
	"day" date NOT NULL,
	"branch" text NOT NULL,
	"builds" integer DEFAULT 0 NOT NULL,
	"snapshots" integer DEFAULT 0 NOT NULL,
	"image_bytes" bigint DEFAULT 0 NOT NULL,
	"diff_bytes" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_project_id_day_branch_pk" PRIMARY KEY("project_id","day","branch")
);
--> statement-breakpoint
ALTER TABLE "diff" ADD COLUMN "bytes" bigint;--> statement-breakpoint
ALTER TABLE "image" ADD COLUMN "bytes" bigint;--> statement-breakpoint
ALTER TABLE "usage" ADD CONSTRAINT "usage_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "usage" ("project_id", "day", "branch", "builds", "snapshots")
SELECT b."project_id", (b."created_at" AT TIME ZONE 'UTC')::date, b."branch", count(*), coalesce(sum(s.n), 0)
FROM "build" b
LEFT JOIN (SELECT "build_id", count(*) AS n FROM "snapshot" GROUP BY "build_id") s ON s."build_id" = b."id"
WHERE b."status" <> 'uploading'
GROUP BY 1, 2, 3;
