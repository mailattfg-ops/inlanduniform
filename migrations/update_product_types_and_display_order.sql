ALTER TABLE public.product_types
  ADD COLUMN IF NOT EXISTS display_order INT DEFAULT 0;

-- Replace legacy garment type names in place to preserve existing product_type_id references
UPDATE public.product_types SET name = 'SHIRTING', display_order = 1 WHERE UPPER(name) = 'SHIRT';
UPDATE public.product_types SET name = 'BOTTOM', display_order = 2 WHERE UPPER(name) = 'PANTS';
UPDATE public.product_types SET name = 'SUITING', display_order = 3 WHERE UPPER(name) = 'BLAZER';

-- Ensure SHIRTING, BOTTOM, SUITING exist if table was empty
INSERT INTO public.product_types (name, display_order)
SELECT 'SHIRTING', 1
WHERE NOT EXISTS (SELECT 1 FROM public.product_types WHERE UPPER(name) = 'SHIRTING');

INSERT INTO public.product_types (name, display_order)
SELECT 'BOTTOM', 2
WHERE NOT EXISTS (SELECT 1 FROM public.product_types WHERE UPPER(name) = 'BOTTOM');

INSERT INTO public.product_types (name, display_order)
SELECT 'SUITING', 3
WHERE NOT EXISTS (SELECT 1 FROM public.product_types WHERE UPPER(name) = 'SUITING');

-- Backfill display_order for any remaining rows
WITH ordered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY COALESCE(NULLIF(display_order, 0), 999999) ASC, id ASC) AS rn
  FROM public.product_types
)
UPDATE public.product_types p
SET display_order = ordered.rn
FROM ordered
WHERE p.id = ordered.id;
