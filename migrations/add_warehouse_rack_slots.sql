-- Migration: Warehouse Rack Storage (Rack > Section > Layer, e.g. 1A1, 3B2) & Move Rack Audit Logs

-- 1. Add rack slot columns to branch_stock_batches
ALTER TABLE public.branch_stock_batches
    ADD COLUMN IF NOT EXISTS rack_no INTEGER,
    ADD COLUMN IF NOT EXISTS rack_section TEXT,
    ADD COLUMN IF NOT EXISTS rack_layer INTEGER,
    ADD COLUMN IF NOT EXISTS rack_slot TEXT;

CREATE INDEX IF NOT EXISTS idx_bsb_rack_slot
    ON public.branch_stock_batches (branch_id, rack_slot);

-- 2. Create rack_movement_logs table
CREATE TABLE IF NOT EXISTS public.rack_movement_logs (
    id BIGSERIAL PRIMARY KEY,
    branch_id BIGINT NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    batch_id BIGINT REFERENCES public.branch_stock_batches(id) ON DELETE SET NULL,
    item_type TEXT NOT NULL,
    item_id TEXT,
    item_name TEXT NOT NULL,
    batch_no TEXT,
    lump_no TEXT,
    quantity NUMERIC(12, 3) NOT NULL DEFAULT 0.000,
    uom TEXT DEFAULT 'units',
    from_slot TEXT,
    to_slot TEXT NOT NULL,
    to_rack_no INTEGER,
    to_rack_section TEXT,
    to_rack_layer INTEGER,
    notes TEXT,
    moved_by TEXT,
    moved_by_name TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rack_moves_branch ON public.rack_movement_logs(branch_id);
CREATE INDEX IF NOT EXISTS idx_rack_moves_created ON public.rack_movement_logs(created_at DESC);

ALTER TABLE public.rack_movement_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow all operations on rack_movement_logs" ON public.rack_movement_logs;
CREATE POLICY "Allow all operations on rack_movement_logs" ON public.rack_movement_logs FOR ALL USING (true) WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
