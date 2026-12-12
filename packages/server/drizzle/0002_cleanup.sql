ALTER TABLE "image" ADD COLUMN "last_used_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "build_created" ON "build" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "diff_base_hash" ON "diff" USING btree ("base_hash");--> statement-breakpoint
CREATE INDEX "diff_head_hash" ON "diff" USING btree ("head_hash");--> statement-breakpoint
CREATE INDEX "snapshot_image" ON "snapshot" USING btree ("image_hash");