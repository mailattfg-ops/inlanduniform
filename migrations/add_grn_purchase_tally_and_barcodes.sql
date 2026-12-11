-- Migration: 3-Stage GRN (Warehouse -> Purchase Tally -> Accounts Approval), Stock Barcodes & Display QR Lookup

-- 1. Add Purchase Tally tracking columns to grns
ALTER TABLE public.grns
    ADD COLUMN IF NOT EXISTS purchase_tallied BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS purchase_tallied_by TEXT,
    ADD COLUMN IF NOT EXISTS purchase_tallied_by_name TEXT,
    ADD COLUMN IF NOT EXISTS purchase_tallied_at TIMESTAMPTZ;

-- 2. Allow item_id to be NULL during Stage 1 (Warehouse GRN Entry before Purchase matches internal catalog item)
ALTER TABLE public.grn_items
    ALTER COLUMN item_id DROP NOT NULL,
    ALTER COLUMN item_name DROP NOT NULL;

-- 3. Index unit_batch_code on branch_stock_batches for instant 1D barcode scanner lookup
CREATE INDEX IF NOT EXISTS idx_bsb_unit_batch_code
    ON public.branch_stock_batches(unit_batch_code);

NOTIFY pgrst, 'reload schema';
