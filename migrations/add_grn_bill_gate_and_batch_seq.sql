-- Migration: GRN Bill Gate, Purchase Approval Stage & Auto {GRN_NO}/B1 Batch Numbering

ALTER TABLE public.grns
    ADD COLUMN IF NOT EXISTS purchase_bill_added BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS purchase_bill_no TEXT,
    ADD COLUMN IF NOT EXISTS purchase_bill_date DATE,
    ADD COLUMN IF NOT EXISTS purchase_bill_added_by TEXT,
    ADD COLUMN IF NOT EXISTS purchase_bill_added_by_name TEXT,
    ADD COLUMN IF NOT EXISTS purchase_bill_added_at TIMESTAMPTZ;

-- Allow Warehouse Stage 1 GRN Entry to omit vendor_name and vendor_invoice_no (filled by Purchase & Accounts)
ALTER TABLE public.grns
    ALTER COLUMN vendor_name DROP NOT NULL,
    ALTER COLUMN vendor_invoice_no DROP NOT NULL;

NOTIFY pgrst, 'reload schema';
