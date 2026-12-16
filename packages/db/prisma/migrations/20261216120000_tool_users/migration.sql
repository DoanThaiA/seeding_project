-- Tool users: username/password sign-in, tool permissions, usage quotas, B-account owners, scheduled group posts.
CREATE TYPE "ToolUserRole" AS ENUM ('ADMIN', 'USER');

CREATE TABLE "tool_users" (
    "id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "ToolUserRole" NOT NULL DEFAULT 'USER',
    "tools" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "disabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "last_login_at" TIMESTAMPTZ(3),
    CONSTRAINT "tool_users_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tool_users_username_key" ON "tool_users"("username");

CREATE TABLE "tool_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "tool_sessions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tool_sessions_token_hash_key" ON "tool_sessions"("token_hash");
CREATE INDEX "tool_sessions_user_id_idx" ON "tool_sessions"("user_id");

CREATE TABLE "tool_quotas" (
    "user_id" UUID NOT NULL,
    "meter" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "limit" INTEGER NOT NULL,
    CONSTRAINT "tool_quotas_pkey" PRIMARY KEY ("user_id","meter")
);

CREATE TABLE "tool_usages" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "meter" TEXT NOT NULL,
    "ref" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "tool_usages_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "tool_usages_user_id_meter_at_idx" ON "tool_usages"("user_id", "meter", "at");
CREATE INDEX "tool_usages_ref_idx" ON "tool_usages"("ref");

ALTER TABLE "target_accounts" ADD COLUMN "owner_id" UUID;
ALTER TABLE "target_browser_runs" ADD COLUMN "scheduled_at" TIMESTAMPTZ(3), ADD COLUMN "user_id" UUID;
ALTER TABLE "comment_scripts" ADD COLUMN "user_id" UUID;
CREATE INDEX "target_browser_runs_user_id_kind_created_at_idx" ON "target_browser_runs"("user_id", "kind", "created_at");

ALTER TABLE "tool_sessions" ADD CONSTRAINT "tool_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tool_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_quotas" ADD CONSTRAINT "tool_quotas_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tool_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_usages" ADD CONSTRAINT "tool_usages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tool_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "target_accounts" ADD CONSTRAINT "target_accounts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "tool_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "target_browser_runs" ADD CONSTRAINT "target_browser_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tool_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "comment_scripts" ADD CONSTRAINT "comment_scripts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tool_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- extra constraints
ALTER TABLE "tool_quotas" ADD CONSTRAINT "tool_quotas_period_check" CHECK ("period" IN ('DAY', 'MONTH', 'TOTAL'));
ALTER TABLE "tool_quotas" ADD CONSTRAINT "tool_quotas_limit_check" CHECK ("limit" >= 0);
