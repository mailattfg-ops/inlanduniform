-- ==============================================================================
-- Migration: Add HSN Masters & Product/Fabric Tax Integration
-- Creates dedicated hsn_masters table and links hsn_code to products, fabrics,
-- and purchase order items.
-- ==============================================================================

-- 1. Create HSN Masters table under Accounts
CREATE TABLE IF NOT EXISTS public.hsn_masters (
    id BIGSERIAL PRIMARY KEY,
    hsn_code VARCHAR(20) NOT NULL UNIQUE,
    tax_percentage NUMERIC(5, 2) NOT NULL DEFAULT 5.00,
    description TEXT NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index for instant search
CREATE INDEX IF NOT EXISTS idx_hsn_masters_code ON public.hsn_masters(hsn_code);
CREATE INDEX IF NOT EXISTS idx_hsn_masters_active ON public.hsn_masters(is_active);

-- 2. Seed common Apparel, Fabric & Accessories HSN codes
INSERT INTO public.hsn_masters (hsn_code, tax_percentage, description)
VALUES 
    ('6203', 5.00, 'Men''s or boys'' trousers, suits, jackets, blazers, and shorts'),
    ('6204', 5.00, 'Women''s or girls'' suits, jackets, dresses, skirts, trousers'),
    ('6205', 5.00, 'Men''s or boys'' shirts of cotton or blended fabrics'),
    ('6206', 5.00, 'Women''s or girls'' blouses, shirts and shirt-blouses'),
    ('5208', 5.00, 'Woven fabrics of cotton (containing 85% or more cotton)'),
    ('5407', 5.00, 'Woven fabrics of synthetic filament yarn'),
    ('5512', 5.00, 'Woven fabrics of synthetic staple fibres'),
    ('6217', 12.00, 'Clothing accessories: ties, bow ties, cravats, epaulettes, badges'),
    ('5401', 12.00, 'Sewing thread of man-made filaments or staple fibres'),
    ('9606', 18.00, 'Buttons, press-fasteners, snap-fasteners and button moulds'),
    ('9988', 18.00, 'Manufacturing & tailoring job work services')
ON CONFLICT (hsn_code) DO NOTHING;

-- 3. Extend products table with hsn_code
ALTER TABLE public.products
    ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(20);

-- 4. Extend fabrics table with hsn_code
ALTER TABLE public.fabrics
    ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(20);

-- 5. Extend purchase_order_items table with hsn_code
ALTER TABLE public.purchase_order_items
    ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(20);

-- 6. Enable RLS and setup policies
ALTER TABLE public.hsn_masters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow read access to authenticated users on hsn_masters" ON public.hsn_masters;
CREATE POLICY "Allow read access to authenticated users on hsn_masters" 
    ON public.hsn_masters FOR SELECT USING (true);

DROP POLICY IF EXISTS "Allow write access to authorized users on hsn_masters" ON public.hsn_masters;
CREATE POLICY "Allow write access to authorized users on hsn_masters" 
    ON public.hsn_masters FOR ALL USING (true);
