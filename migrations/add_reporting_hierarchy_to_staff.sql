-- Migration: Add explicit reporting hierarchy (reports_to_id) to employees and branch_users

ALTER TABLE IF EXISTS public.employees
  ADD COLUMN IF NOT EXISTS reports_to_id TEXT NULL;

ALTER TABLE IF EXISTS public.branch_users
  ADD COLUMN IF NOT EXISTS reports_to_id TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_employees_reports_to ON public.employees(reports_to_id);
CREATE INDEX IF NOT EXISTS idx_branch_users_reports_to ON public.branch_users(reports_to_id);

NOTIFY pgrst, 'reload schema';
