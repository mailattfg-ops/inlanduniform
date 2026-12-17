-- Migration: Franchise Accounting Isolation, 3-Tier Stock & Stock Transfer Invoicing
-- Idempotent SQL safe to run multiple times

-- 1. Extend branches with HQ / Franchise / Factory / Warehouse / GSTIN metadata
ALTER TABLE IF EXISTS public.branches
  ADD COLUMN IF NOT EXISTS is_hq BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_franchise BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_factory BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS has_warehouse BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS gstin TEXT,
  ADD COLUMN IF NOT EXISTS billing_address TEXT,
  ADD COLUMN IF NOT EXISTS franchise_code TEXT;

-- Mark Central Factory units as non-warehouse production units
UPDATE public.branches
SET is_factory = TRUE, has_warehouse = FALSE, is_franchise = FALSE, is_hq = FALSE
WHERE LOWER(COALESCE(tier, '')) = 'factory'
   OR LOWER(COALESCE(name, '')) LIKE '%factory%';

-- Mark HQ / Corporate branch as Central Warehouse
UPDATE public.branches
SET is_hq = TRUE, has_warehouse = TRUE, is_franchise = FALSE, is_factory = FALSE
WHERE (LOWER(COALESCE(tier, '')) = 'corporate' OR LOWER(COALESCE(name, '')) LIKE '%hq%' OR LOWER(COALESCE(name, '')) LIKE '%head office%' OR LOWER(COALESCE(code, '')) = 'hq')
  AND is_factory IS NOT TRUE;

-- 2. Per-branch opening balances for shared Chart of Accounts heads
CREATE TABLE IF NOT EXISTS public.account_head_branch_balances (
  id BIGSERIAL PRIMARY KEY,
  account_head_id BIGINT NOT NULL REFERENCES public.account_heads(id) ON DELETE CASCADE,
  branch_id BIGINT NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  opening_balance NUMERIC(14, 2) NOT NULL DEFAULT 0,
  opening_balance_type TEXT NOT NULL DEFAULT 'DEBIT',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(account_head_id, branch_id)
);

-- 3. Three-Tier Stock Balances (Open / Reserved / Committed per branch)
CREATE TABLE IF NOT EXISTS public.inventory_balances (
  id BIGSERIAL PRIMARY KEY,
  branch_id BIGINT REFERENCES public.branches(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL DEFAULT 'product', -- 'product' | 'fabric' | 'trim'
  product_id BIGINT,
  fabric_id BIGINT,
  trim_id BIGINT,
  item_name TEXT,
  size TEXT DEFAULT '',
  open_qty NUMERIC(14, 2) NOT NULL DEFAULT 0,
  reserved_qty NUMERIC(14, 2) NOT NULL DEFAULT 0,
  committed_qty NUMERIC(14, 2) NOT NULL DEFAULT 0,
  unit_price NUMERIC(14, 2) DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_inv_bal_branch ON public.inventory_balances(branch_id);
CREATE INDEX IF NOT EXISTS idx_inv_bal_item ON public.inventory_balances(item_type, product_id, fabric_id, trim_id);

-- 4. Stock Allocations Ledger (Reserved against Deal / Committed against Order->Proforma)
CREATE TABLE IF NOT EXISTS public.stock_allocations (
  id BIGSERIAL PRIMARY KEY,
  branch_id BIGINT REFERENCES public.branches(id) ON DELETE CASCADE,
  inventory_balance_id BIGINT REFERENCES public.inventory_balances(id) ON DELETE SET NULL,
  item_type TEXT NOT NULL DEFAULT 'product',
  item_id BIGINT,
  item_name TEXT,
  size TEXT DEFAULT '',
  allocation_type TEXT NOT NULL, -- 'RESERVED' | 'COMMITTED'
  source_type TEXT NOT NULL,     -- 'DEAL' | 'PROFORMA_FROM_ORDER'
  source_id BIGINT NOT NULL,
  source_no TEXT,
  customer_name TEXT,
  qty NUMERIC(14, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- 'ACTIVE' | 'RELEASED' | 'CONSUMED'
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_alloc_branch_type ON public.stock_allocations(branch_id, allocation_type, status);

-- 5. Inter-Branch / HQ-to-Branch Stock Transfers + Invoicing
CREATE TABLE IF NOT EXISTS public.stock_transfers (
  id BIGSERIAL PRIMARY KEY,
  transfer_no TEXT UNIQUE NOT NULL,
  invoice_id BIGINT,
  from_branch_id BIGINT NOT NULL REFERENCES public.branches(id),
  to_branch_id BIGINT NOT NULL REFERENCES public.branches(id),
  status TEXT NOT NULL DEFAULT 'Draft', -- 'Draft' | 'Dispatched' | 'Received' | 'Cancelled'
  subtotal NUMERIC(14, 2) NOT NULL DEFAULT 0,
  tax_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  notes TEXT,
  dispatched_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.stock_transfer_items (
  id BIGSERIAL PRIMARY KEY,
  transfer_id BIGINT NOT NULL REFERENCES public.stock_transfers(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL DEFAULT 'product', -- 'product' | 'fabric' | 'trim'
  product_id BIGINT,
  fabric_id BIGINT,
  trim_id BIGINT,
  item_name TEXT NOT NULL,
  size TEXT DEFAULT '',
  quantity NUMERIC(14, 2) NOT NULL DEFAULT 0,
  hq_base_rate NUMERIC(14, 2) DEFAULT 0,
  unit_rate NUMERIC(14, 2) NOT NULL DEFAULT 0, -- Defaults to +12% branch price
  tax_rate NUMERIC(6, 2) NOT NULL DEFAULT 5,
  total_amount NUMERIC(14, 2) NOT NULL DEFAULT 0
);

ALTER TABLE IF EXISTS public.invoices
  ADD COLUMN IF NOT EXISTS transfer_id BIGINT,
  ADD COLUMN IF NOT EXISTS is_stock_transfer BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS from_branch_id BIGINT,
  ADD COLUMN IF NOT EXISTS to_branch_id BIGINT;
