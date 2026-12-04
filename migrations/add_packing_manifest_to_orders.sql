-- Add carton & per-person packet packing manifest support to orders and delivery_challans
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS packing_manifest JSONB,
  ADD COLUMN IF NOT EXISTS packing_status TEXT;

ALTER TABLE public.delivery_challans
  ADD COLUMN IF NOT EXISTS packing_manifest JSONB;

NOTIFY pgrst, 'reload schema';
