ALTER TABLE "source_comments"
  ADD COLUMN "author_external_id" TEXT,
  ADD COLUMN "author_profile_url" TEXT,
  ADD COLUMN "is_post_author" BOOLEAN,
  ADD COLUMN "posted_at_exact" BOOLEAN;

CREATE TABLE "comment_role_plans" (
  "id" UUID NOT NULL PRIMARY KEY,
  "source_post_id" UUID NOT NULL REFERENCES "source_posts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "destination_id" UUID NOT NULL REFERENCES "target_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "source_hash" TEXT,
  "result" JSONB,
  "error" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "approved_at" TIMESTAMPTZ(3)
);
CREATE UNIQUE INDEX "comment_role_plans_source_post_id_destination_id_key"
  ON "comment_role_plans" ("source_post_id", "destination_id");

ALTER TABLE "publication_comments"
  ADD COLUMN "role_plan_id" UUID REFERENCES "comment_role_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "role_author_external_id" TEXT,
  ADD COLUMN "role_position" INTEGER,
  ADD COLUMN "scheduled_at" TIMESTAMPTZ(3);
CREATE INDEX "publication_comments_role_plan_id_role_position_idx"
  ON "publication_comments" ("role_plan_id", "role_position");
