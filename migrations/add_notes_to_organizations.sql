-- Migration: Add persistent custom notes column to organizations for Customer Profile Edit Note card

ALTER TABLE IF EXISTS public.organizations
  ADD COLUMN IF NOT EXISTS notes TEXT;

NOTIFY pgrst, 'reload schema';
