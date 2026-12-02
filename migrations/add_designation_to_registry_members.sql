ALTER TABLE public.registry_members
  ADD COLUMN IF NOT EXISTS designation TEXT DEFAULT NULL;
