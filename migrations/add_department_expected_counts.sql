-- Migration: Add expected entity/student counts (total & gender-wise) to departments

ALTER TABLE public.departments
  ADD COLUMN IF NOT EXISTS expected_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS expected_gender_counts JSONB NOT NULL DEFAULT '{}'::jsonb;

NOTIFY pgrst, 'reload schema';
