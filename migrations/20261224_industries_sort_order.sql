ALTER TABLE public.industries
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

WITH ordered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC, id ASC) AS rn
  FROM public.industries
)
UPDATE public.industries i
SET sort_order = o.rn
FROM ordered o
WHERE i.id = o.id AND (i.sort_order IS NULL OR i.sort_order = 0);

ALTER TABLE public.industries
  DROP COLUMN IF EXISTS type;
