-- ==============================================================================
-- Migration: Add Dual-Measurement Composite Sizing for Readymade Products
-- Allows readymade garments to be sized by two dimensions:
--   - Shirts, T-Shirts, Blazers: Chest (Dim 1) × Length (Dim 2)  e.g. '38 × 28'
--   - Pants, Trousers, Skirts:   Waist (Dim 1) × Length (Dim 2)  e.g. '32 × 40'
-- ==============================================================================

-- 1. Extend art_items master table to configure primary & secondary size dimensions
ALTER TABLE public.art_items
  ADD COLUMN IF NOT EXISTS size_dim1_label VARCHAR(50) DEFAULT 'Chest',
  ADD COLUMN IF NOT EXISTS size_dim1_unit VARCHAR(20) DEFAULT 'Inches',
  ADD COLUMN IF NOT EXISTS size_dim1_options TEXT[] DEFAULT ARRAY['28','30','32','34','36','38','40','42','44','46','48','50'],
  ADD COLUMN IF NOT EXISTS size_dim2_label VARCHAR(50) DEFAULT 'Length',
  ADD COLUMN IF NOT EXISTS size_dim2_unit VARCHAR(20) DEFAULT 'Inches',
  ADD COLUMN IF NOT EXISTS size_dim2_options TEXT[] DEFAULT ARRAY['24','25','26','27','28','29','30','31','32','33','34'],
  ADD COLUMN IF NOT EXISTS size_format_template VARCHAR(50) DEFAULT '{dim1} × {dim2}';

-- Seed / update default dimensions for master garment items
UPDATE public.art_items
SET 
  size_dim1_label = 'Chest',
  size_dim1_unit = 'Inches',
  size_dim1_options = ARRAY['28','30','32','34','36','38','40','42','44','46','48','50'],
  size_dim2_label = 'Length',
  size_dim2_unit = 'Inches',
  size_dim2_options = ARRAY['24','25','26','27','28','29','30','31','32','33','34'],
  size_format_template = '{dim1} × {dim2}'
WHERE code IN ('1', '3', '4') OR UPPER(name) LIKE '%SHIRT%' OR UPPER(name) LIKE '%BLAZER%';

UPDATE public.art_items
SET 
  size_dim1_label = 'Waist',
  size_dim1_unit = 'Inches',
  size_dim1_options = ARRAY['24','26','28','30','32','34','36','38','40','42','44','46','48'],
  size_dim2_label = 'Length',
  size_dim2_unit = 'Inches',
  size_dim2_options = ARRAY['28','30','32','34','36','38','40','42','44'],
  size_format_template = '{dim1} × {dim2}'
WHERE code = '11' OR UPPER(name) LIKE '%PANT%' OR UPPER(name) LIKE '%TROUSER%';

UPDATE public.art_items
SET 
  size_dim1_label = 'Waist',
  size_dim1_unit = 'Inches',
  size_dim1_options = ARRAY['22','24','26','28','30','32','34','36','38'],
  size_dim2_label = 'Length',
  size_dim2_unit = 'Inches',
  size_dim2_options = ARRAY['18','20','22','24','26','28'],
  size_format_template = '{dim1} × {dim2}'
WHERE code = '5' OR UPPER(name) LIKE '%SKIRT%';

-- 2. Extend products table with dual-measurement metadata
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS is_dual_measurement BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS size_matrix JSONB DEFAULT '[]'::jsonb;

-- 3. Extend product_stocks table with optional dimension breakdown columns and fast index
ALTER TABLE public.product_stocks
  ADD COLUMN IF NOT EXISTS size_dim1 VARCHAR(30),
  ADD COLUMN IF NOT EXISTS size_dim2 VARCHAR(30);

CREATE INDEX IF NOT EXISTS idx_product_stocks_dual_size 
  ON public.product_stocks(product_id, size_dim1, size_dim2);

-- 4. Extend measurements table with suggested_sizes JSONB dictionary
ALTER TABLE public.measurements
  ADD COLUMN IF NOT EXISTS suggested_sizes JSONB DEFAULT '{}'::jsonb;
