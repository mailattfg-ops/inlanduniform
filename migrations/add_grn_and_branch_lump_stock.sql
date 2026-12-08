-- Migration: GRN Entry, Accounts Verification & Branch Lump/Packet/Roll-Wise Stock
-- Covers Fabrics, Trims (Packets/Rolls/Units), and Accessories.

-- 1. GRN Header Table
CREATE TABLE IF NOT EXISTS public.grns (
    id BIGSERIAL PRIMARY KEY,
    grn_number TEXT UNIQUE NOT NULL,
    branch_id BIGINT REFERENCES public.branches(id) ON DELETE RESTRICT,
    vendor_id BIGINT REFERENCES public.vendors(id) ON DELETE SET NULL,
    vendor_name TEXT NOT NULL,
    vendor_invoice_no TEXT NOT NULL,
    vendor_invoice_date DATE,
    received_date DATE DEFAULT CURRENT_DATE,
    purchase_order_id BIGINT REFERENCES public.purchase_orders(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'Draft', -- Draft, Pending Accounts Approval, Approved, Rejected
    stock_posted BOOLEAN NOT NULL DEFAULT false,
    subtotal_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    freight_charges NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    other_charges NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    vendor_bill_amount NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    purchase_notes TEXT,
    accounts_remarks TEXT,
    created_by TEXT,
    created_by_name TEXT,
    submitted_at TIMESTAMPTZ,
    approved_by TEXT,
    approved_by_name TEXT,
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_grns_status ON public.grns(status);
CREATE INDEX IF NOT EXISTS idx_grns_branch ON public.grns(branch_id);
CREATE INDEX IF NOT EXISTS idx_grns_invoice_no ON public.grns(vendor_invoice_no);

-- 2. GRN Line Items Table
CREATE TABLE IF NOT EXISTS public.grn_items (
    id BIGSERIAL PRIMARY KEY,
    grn_id BIGINT NOT NULL REFERENCES public.grns(id) ON DELETE CASCADE,
    item_type TEXT NOT NULL, -- fabric, trim, accessory
    item_id TEXT NOT NULL, -- UUID (fabrics/trims) or BIGINT string (products/accessories)
    item_code TEXT,
    item_name TEXT NOT NULL,
    invoice_alias TEXT,
    batch_no TEXT NOT NULL,
    size TEXT,
    pack_mode TEXT NOT NULL DEFAULT 'lump', -- lump, packet, roll, unit
    uom TEXT NOT NULL DEFAULT 'Meters',
    unit_count INTEGER NOT NULL DEFAULT 1,
    default_unit_qty NUMERIC(12, 3) NOT NULL DEFAULT 0.000,
    total_qty NUMERIC(12, 3) NOT NULL DEFAULT 0.000,
    unit_price NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    hsn_code TEXT,
    gst_percent NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    line_total NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    lump_details JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_grn_items_grn_id ON public.grn_items(grn_id);
CREATE INDEX IF NOT EXISTS idx_grn_items_item ON public.grn_items(item_type, item_id);

-- 3. Branch Lump/Packet/Roll-Wise Stock Batches Table
CREATE TABLE IF NOT EXISTS public.branch_stock_batches (
    id BIGSERIAL PRIMARY KEY,
    branch_id BIGINT NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    grn_id BIGINT REFERENCES public.grns(id) ON DELETE SET NULL,
    grn_item_id BIGINT REFERENCES public.grn_items(id) ON DELETE SET NULL,
    item_type TEXT NOT NULL, -- fabric, trim, accessory
    item_id TEXT NOT NULL,
    item_code TEXT,
    item_name TEXT NOT NULL,
    invoice_alias TEXT,
    batch_no TEXT NOT NULL, -- Vendor Invoice No = Company Batch No
    lump_no TEXT NOT NULL,  -- L1, PKT-1, ROLL-1, UNIT-1
    unit_batch_code TEXT UNIQUE NOT NULL,
    pack_mode TEXT NOT NULL DEFAULT 'lump',
    uom TEXT NOT NULL DEFAULT 'Meters',
    initial_qty NUMERIC(12, 3) NOT NULL DEFAULT 0.000,
    remaining_qty NUMERIC(12, 3) NOT NULL DEFAULT 0.000,
    unit_price NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    status TEXT NOT NULL DEFAULT 'Available', -- Available, Partial, Depleted
    received_date DATE DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bsb_branch ON public.branch_stock_batches(branch_id);
CREATE INDEX IF NOT EXISTS idx_bsb_item ON public.branch_stock_batches(item_type, item_id);
CREATE INDEX IF NOT EXISTS idx_bsb_batch_no ON public.branch_stock_batches(batch_no);

-- 4. Align branch_inventory so it supports TEXT item_id alongside item_name/item_code
ALTER TABLE public.branch_inventory
    ADD COLUMN IF NOT EXISTS item_id TEXT,
    ADD COLUMN IF NOT EXISTS item_name TEXT,
    ADD COLUMN IF NOT EXISTS item_code TEXT,
    ADD COLUMN IF NOT EXISTS unit TEXT DEFAULT 'units',
    ADD COLUMN IF NOT EXISTS size TEXT; -- accessories are tracked per size

-- 5. Enable RLS & Permissive Policies
ALTER TABLE public.grns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.grn_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.branch_stock_batches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all operations on grns" ON public.grns;
CREATE POLICY "Allow all operations on grns" ON public.grns FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all operations on grn_items" ON public.grn_items;
CREATE POLICY "Allow all operations on grn_items" ON public.grn_items FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Allow all operations on branch_stock_batches" ON public.branch_stock_batches;
CREATE POLICY "Allow all operations on branch_stock_batches" ON public.branch_stock_batches FOR ALL USING (true) WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
