-- Migration: Chart of Accounts (Account Heads), Ledger Extensions & Client's Exact P&L / Balance Sheet Groups

-- 1. Create account_heads table
CREATE TABLE IF NOT EXISTS public.account_heads (
    id BIGSERIAL PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    statement_type TEXT NOT NULL,       -- 'PL' (Profit & Loss A/c) | 'BS' (Balance Sheet)
    primary_category TEXT NOT NULL,     -- 'Income' | 'Expense' | 'Asset' | 'Liability'
    account_group TEXT NOT NULL,        -- Exact client group name
    zoho_account_type TEXT NOT NULL,    -- Zoho Books equivalent Account Type
    normal_balance TEXT NOT NULL,       -- 'DEBIT' | 'CREDIT'
    parent_id BIGINT REFERENCES public.account_heads(id) ON DELETE RESTRICT,
    is_group BOOLEAN NOT NULL DEFAULT false,
    is_system BOOLEAN NOT NULL DEFAULT false,
    is_active BOOLEAN NOT NULL DEFAULT true,
    opening_balance NUMERIC(14, 2) NOT NULL DEFAULT 0.00,
    opening_balance_type TEXT NOT NULL DEFAULT 'DEBIT',
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_heads_group ON public.account_heads(account_group);
CREATE INDEX IF NOT EXISTS idx_account_heads_parent ON public.account_heads(parent_id);

ALTER TABLE public.account_heads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow all operations on account_heads" ON public.account_heads;
CREATE POLICY "Allow all operations on account_heads" ON public.account_heads FOR ALL USING (true) WITH CHECK (true);

-- 2. Extend journal_entries and journal_entry_lines for company-wide, branch-aware, idempotent posting
ALTER TABLE public.journal_entries
    ALTER COLUMN organization_id DROP NOT NULL;

ALTER TABLE public.journal_entries
    ADD COLUMN IF NOT EXISTS branch_id BIGINT REFERENCES public.branches(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS source_type TEXT DEFAULT 'Manual',
    ADD COLUMN IF NOT EXISTS source_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_source_unique
    ON public.journal_entries(source_type, source_id)
    WHERE source_id IS NOT NULL;

ALTER TABLE public.journal_entry_lines
    ADD COLUMN IF NOT EXISTS account_head_id BIGINT REFERENCES public.account_heads(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS branch_id BIGINT REFERENCES public.branches(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_journal_lines_account_head ON public.journal_entry_lines(account_head_id);

-- 3. Seed Client's Exact 16 Account Groups (idempotent)
INSERT INTO public.account_heads (code, name, statement_type, primary_category, account_group, zoho_account_type, normal_balance, is_group, is_system, opening_balance_type, description)
VALUES
    -- PROFIT & LOSS A/C
    ('4000', 'Sales', 'PL', 'Income', 'Sales', 'Income', 'CREDIT', true, true, 'CREDIT', 'Primary sales revenue'),
    ('4100', 'Direct Income', 'PL', 'Income', 'Direct Income', 'Income', 'CREDIT', true, true, 'CREDIT', 'Direct operational income'),
    ('5000', 'Purchase', 'PL', 'Expense', 'Purchase', 'Cost of Goods Sold', 'DEBIT', true, true, 'DEBIT', 'Raw material & goods purchases'),
    ('5100', 'Direct Expense', 'PL', 'Expense', 'Direct Expense', 'Cost of Goods Sold', 'DEBIT', true, true, 'DEBIT', 'Direct manufacturing & inward expenses'),
    ('5200', 'Indirect Expense', 'PL', 'Expense', 'Indirect Expense', 'Expense', 'DEBIT', true, true, 'DEBIT', 'Administrative, office & overhead expenses'),

    -- BALANCE SHEET - ASSET
    ('1000', 'Fixed Asset', 'BS', 'Asset', 'Fixed Asset', 'Fixed Asset', 'DEBIT', true, true, 'DEBIT', 'Long-term machinery, furniture & equipment'),
    ('1100', 'Closing Stock', 'BS', 'Asset', 'Closing Stock', 'Stock', 'DEBIT', true, true, 'DEBIT', 'Inventory asset (Current Asset)'),
    ('1200', 'Deposit (Asset)', 'BS', 'Asset', 'Deposit (Asset)', 'Other Current Asset', 'DEBIT', true, true, 'DEBIT', 'Security & rent deposits (Current Asset)'),
    ('1300', 'Loans & Advance (Asset)', 'BS', 'Asset', 'Loans & Advance (Asset)', 'Other Current Asset', 'DEBIT', true, true, 'DEBIT', 'Staff & vendor advances (Current Asset)'),
    ('1400', 'Sundry Debtor', 'BS', 'Asset', 'Sundry Debtor', 'Accounts Receivable', 'DEBIT', true, true, 'DEBIT', 'Customer receivables (Current Asset)'),
    ('1500', 'Cash in Hand', 'BS', 'Asset', 'Cash in Hand', 'Cash', 'DEBIT', true, true, 'DEBIT', 'Physical cash balances (Current Asset)'),
    ('1600', 'Bank Accounts', 'BS', 'Asset', 'Bank Accounts', 'Bank', 'DEBIT', true, true, 'DEBIT', 'Company bank & UPI accounts (Current Asset)'),

    -- BALANCE SHEET - LIABILITY
    ('3000', 'Capital Account', 'BS', 'Liability', 'Capital Account', 'Equity', 'CREDIT', true, true, 'CREDIT', 'Owner capital & retained earnings'),
    ('2000', 'Loan (Liability)', 'BS', 'Liability', 'Loan (Liability)', 'Long Term Liability', 'CREDIT', true, true, 'CREDIT', 'Term loans & overdraft facilities'),
    ('2100', 'Duties and Taxes', 'BS', 'Liability', 'Duties and Taxes', 'Other Current Liability', 'CREDIT', true, true, 'CREDIT', 'GST input/output & TDS (Current Liability)'),
    ('2200', 'Sundry Creditors', 'BS', 'Liability', 'Sundry Creditors', 'Accounts Payable', 'CREDIT', true, true, 'CREDIT', 'Vendor payables (Current Liability)')
ON CONFLICT (code) DO NOTHING;

-- 4. Seed Default Sub-Ledgers under the 16 Groups
INSERT INTO public.account_heads (code, name, statement_type, primary_category, account_group, zoho_account_type, normal_balance, parent_id, is_group, is_system, opening_balance_type)
SELECT v.code, v.name, p.statement_type, p.primary_category, p.account_group, p.zoho_account_type, p.normal_balance, p.id, false, v.is_system, p.normal_balance
FROM (VALUES
    ('4001', 'Uniform Sales', '4000', true),
    ('4002', 'Fabric Sales', '4000', false),
    ('4101', 'Stitching & Job Work Income', '4100', false),
    ('5001', 'Fabric Purchases', '5000', true),
    ('5002', 'Trims Purchases', '5000', true),
    ('5003', 'Accessories Purchases', '5000', true),
    ('5004', 'Readymade Purchases', '5000', false),
    ('5101', 'Inward Freight & Cartage', '5100', true),
    ('5102', 'Tailoring & Production Wages', '5100', false),
    ('5201', 'Showroom & Office Rent', '5200', false),
    ('5202', 'Electricity & Utilities', '5200', false),
    ('5203', 'Staff Salaries', '5200', false),
    ('1001', 'Machinery & Sewing Equipment', '1000', false),
    ('1401', 'Accounts Receivable (Customers)', '1400', true),
    ('1501', 'HQ Cash in Hand', '1500', true),
    ('1601', 'Primary Company Bank A/c', '1600', true),
    ('3001', 'Owner''s Capital', '3000', true),
    ('2101', 'Input GST (Tax Credit)', '2100', true),
    ('2102', 'Output GST Payable', '2100', true),
    ('2103', 'TDS Payable', '2100', false),
    ('2201', 'Accounts Payable (Vendors)', '2200', true)
) AS v(code, name, parent_code, is_system)
JOIN public.account_heads p ON p.code = v.parent_code
ON CONFLICT (code) DO NOTHING;

NOTIFY pgrst, 'reload schema';
