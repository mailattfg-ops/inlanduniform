ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS google_maps_link TEXT DEFAULT NULL;
