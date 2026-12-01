-- Add display_order column to public.art_items for drag-and-drop ordering in Art No Hub
ALTER TABLE public.art_items
ADD COLUMN IF NOT EXISTS display_order INT DEFAULT 0;

-- Backfill existing rows sequentially by code, id where display_order is not yet set
WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY code ASC, id ASC) AS rn
  FROM public.art_items
)
UPDATE public.art_items ai
SET display_order = ranked.rn
FROM ranked
WHERE ai.id = ranked.id
  AND (ai.display_order IS NULL OR ai.display_order = 0);
