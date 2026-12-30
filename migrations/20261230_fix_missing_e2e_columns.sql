-- Idempotent migration for missing columns discovered during E2E testing
-- 1. invoices (needed for SO/auto Proforma creation & stock commitment)
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS customer_name TEXT,
  ADD COLUMN IF NOT EXISTS is_tax_inclusive BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS is_auto BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS subtotal NUMERIC(12,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_amount NUMERIC(12,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS invoice_date DATE,
  ADD COLUMN IF NOT EXISTS due_date DATE;

-- 2. delivery_challans (needed for Delivery Challan generation)
ALTER TABLE public.delivery_challans
  ADD COLUMN IF NOT EXISTS dc_no TEXT,
  ADD COLUMN IF NOT EXISTS order_id INTEGER,
  ADD COLUMN IF NOT EXISTS branch_id INTEGER,
  ADD COLUMN IF NOT EXISTS dispatch_date DATE,
  ADD COLUMN IF NOT EXISTS vehicle_no TEXT,
  ADD COLUMN IF NOT EXISTS transporter_name TEXT,
  ADD COLUMN IF NOT EXISTS total_packages INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS created_by TEXT;

DO $$ BEGIN
  ALTER TABLE public.delivery_challans ALTER COLUMN dc_number DROP NOT NULL;
EXCEPTION WHEN undefined_column THEN NULL;
END $$;

-- 3. sub_job_cards (needed for Production Queue sub-card batching)
ALTER TABLE public.sub_job_cards
  ADD COLUMN IF NOT EXISTS sub_card_no TEXT,
  ADD COLUMN IF NOT EXISTS batch_size INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS size_distribution JSONB,
  ADD COLUMN IF NOT EXISTS stage TEXT DEFAULT 'Cutting',
  ADD COLUMN IF NOT EXISTS assigned_to TEXT,
  ADD COLUMN IF NOT EXISTS target_date DATE;

DO $$ BEGIN
  ALTER TABLE public.sub_job_cards ALTER COLUMN sub_job_card_no DROP NOT NULL;
EXCEPTION WHEN undefined_column THEN NULL;
END $$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
