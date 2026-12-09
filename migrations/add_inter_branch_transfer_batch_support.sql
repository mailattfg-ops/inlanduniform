-- Migration: Inter-Branch Stock Transfer Batch, Size & Idempotency Support

ALTER TABLE public.inter_branch_transfers
    ADD COLUMN IF NOT EXISTS item_id TEXT,
    ADD COLUMN IF NOT EXISTS size TEXT,
    ADD COLUMN IF NOT EXISTS uom TEXT DEFAULT 'units',
    ADD COLUMN IF NOT EXISTS batch_details JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS stock_moved BOOLEAN NOT NULL DEFAULT false;

NOTIFY pgrst, 'reload schema';
