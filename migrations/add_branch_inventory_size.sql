-- branch_inventory was created without the size column; GRN approval writes size for accessories.
ALTER TABLE public.branch_inventory ADD COLUMN IF NOT EXISTS size TEXT;
NOTIFY pgrst, 'reload schema';
