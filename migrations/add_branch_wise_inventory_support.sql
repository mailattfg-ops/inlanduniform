-- Migration: Branch-Wise Inventory Support for Fabrics, Readymades, Trims & Accessories
-- Adds size & reserved_quantity support to branch_inventory and lookup indexing.

ALTER TABLE public.branch_inventory
    ADD COLUMN IF NOT EXISTS size TEXT,
    ADD COLUMN IF NOT EXISTS reserved_quantity NUMERIC(12, 2) NOT NULL DEFAULT 0.00;

CREATE INDEX IF NOT EXISTS idx_branch_inv_lookup
    ON public.branch_inventory (branch_id, item_type, item_id, COALESCE(size, ''));

NOTIFY pgrst, 'reload schema';
