-- Migration: Add configurable messaging rules to employees and branch_users
-- Supports scope presets and custom allowlists for direct staff messaging

ALTER TABLE IF EXISTS public.employees
  ADD COLUMN IF NOT EXISTS messaging_scope TEXT NOT NULL DEFAULT 'all',
  ADD COLUMN IF NOT EXISTS messaging_allowed_roles JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS messaging_allowed_branches JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS messaging_allowed_users JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS public.branch_users
  ADD COLUMN IF NOT EXISTS messaging_scope TEXT NOT NULL DEFAULT 'all',
  ADD COLUMN IF NOT EXISTS messaging_allowed_roles JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS messaging_allowed_branches JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS messaging_allowed_users JSONB NOT NULL DEFAULT '[]'::jsonb;

NOTIFY pgrst, 'reload schema';
