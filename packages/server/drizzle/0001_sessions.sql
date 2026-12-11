CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"user_login" text NOT NULL,
	"user_name" text,
	"avatar_url" text,
	"github_token" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "session_expires" ON "session" USING btree ("expires_at");