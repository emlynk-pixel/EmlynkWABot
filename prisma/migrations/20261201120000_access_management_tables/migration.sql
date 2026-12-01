-- Access & Notification Management, Phase 2 (access-notification-audit.md section 5).
-- Additive only: seven NEW tables, their indexes, two foreign keys between the new tables, RLS and
-- revokes on the new tables. No existing table, column, row, enum, trigger or default is changed,
-- nothing is backfilled, and no row is written: the baseline is inserted separately and only on
-- request by scripts/seedAccessBaseline.js (insert-only). audit_logs is not touched and
-- public."user".role stays TEXT. Nothing in the running application reads these tables yet.
--
-- No foreign key to public."user" or auth.users: user ids are plain TEXT (public."user".admin_id),
-- so this migration takes no lock on, and adds no constraint to, any existing table.
--
-- Safe to run twice (IF NOT EXISTS everywhere; constraints are declared inside CREATE TABLE).
-- Runs on Supabase and on plain PostgreSQL / PGlite: the Supabase API roles are revoked only
-- where they exist.
--
--   access_role                  one row per role; key = public."user".role
--   access_role_permission       (role, permission key, granted): granted AND denied pairs stored
--   user_permission_override     per-user GRANT / REVOKE of one key
--   notification_type_setting    per notification type: enabled, mandatory (not seeded yet)
--   notification_recipient_rule  ROLE / USER / DYNAMIC, INCLUDE / EXCLUDE (not seeded yet)
--   access_config_revision       JSON snapshot written before every save (rollback by restore)
--   access_settings_version      single row (id = 1), bumped on every change

-- CreateTable
CREATE TABLE IF NOT EXISTS "access_role" (
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "is_protected" BOOLEAN NOT NULL DEFAULT false,
    "candidate_scope" TEXT NOT NULL DEFAULT 'allocated',
    "allocation_target" BOOLEAN NOT NULL DEFAULT false,
    "unallocates_on_role_change" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_role_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "access_role_key_check" CHECK ("key" <> '' AND "key" = btrim("key")),
    CONSTRAINT "access_role_candidate_scope_check" CHECK ("candidate_scope" IN ('all', 'allocated'))
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "access_role_permission" (
    "role_key" TEXT NOT NULL,
    "permission_key" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_role_permission_pkey" PRIMARY KEY ("role_key", "permission_key"),
    CONSTRAINT "access_role_permission_role_key_fkey" FOREIGN KEY ("role_key") REFERENCES "access_role"("key") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "user_permission_override" (
    "user_id" TEXT NOT NULL,
    "permission_key" TEXT NOT NULL,
    "effect" TEXT NOT NULL,
    "set_by" TEXT NOT NULL,
    "set_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_permission_override_pkey" PRIMARY KEY ("user_id", "permission_key"),
    CONSTRAINT "user_permission_override_effect_check" CHECK ("effect" IN ('GRANT', 'REVOKE'))
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "notification_type_setting" (
    "type_code" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "mandatory" BOOLEAN NOT NULL DEFAULT false,
    "updated_by" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_type_setting_pkey" PRIMARY KEY ("type_code")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "notification_recipient_rule" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type_code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "effect" TEXT NOT NULL,
    "created_by" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_recipient_rule_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_recipient_rule_type_code_fkey" FOREIGN KEY ("type_code") REFERENCES "notification_type_setting"("type_code") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "notification_recipient_rule_kind_check" CHECK ("kind" IN ('ROLE', 'USER', 'DYNAMIC')),
    CONSTRAINT "notification_recipient_rule_effect_check" CHECK ("effect" IN ('INCLUDE', 'EXCLUDE'))
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "access_config_revision" (
    "id" BIGSERIAL NOT NULL,
    "settings_version" BIGINT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "reason" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_config_revision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "access_settings_version" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "version" BIGINT NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_settings_version_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "access_settings_version_single_row_check" CHECK ("id" = 1),
    CONSTRAINT "access_settings_version_version_check" CHECK ("version" >= 0)
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "access_role_permission_permission_key_idx" ON "access_role_permission"("permission_key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "notification_recipient_rule_type_kind_subject_key" ON "notification_recipient_rule"("type_code", "kind", "subject");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "access_config_revision_settings_version_idx" ON "access_config_revision"("settings_version");

-- SEC-001 (migration 20260924140000): not readable or writable by Supabase's public API roles (the
-- backend connects as the table owner, which bypasses RLS). No policies on purpose: with RLS on and
-- no policies, roles that do not bypass RLS see no rows. Enabling RLS twice is a no-op.
ALTER TABLE "access_role" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "access_role_permission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_permission_override" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notification_type_setting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "notification_recipient_rule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "access_config_revision" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "access_settings_version" ENABLE ROW LEVEL SECURITY;

-- Revoke only from the Supabase API roles that exist (plain PostgreSQL has neither). The sequence
-- behind access_config_revision.id is revoked too.
DO $$
DECLARE
    api_role TEXT;
    new_table TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
            FOREACH new_table IN ARRAY ARRAY[
                'access_role',
                'access_role_permission',
                'user_permission_override',
                'notification_type_setting',
                'notification_recipient_rule',
                'access_config_revision',
                'access_settings_version'
            ] LOOP
                EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM %I', new_table, api_role);
            END LOOP;
            EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %I FROM %I', 'access_config_revision_id_seq', api_role);
        END IF;
    END LOOP;
END
$$;
