-- Store fabric / trim ids as TEXT in the 3-tier stock tables.
--
-- Why: fabrics.id and trims.id are UUIDs, but inventory_balances.fabric_id / trim_id
-- (and stock_transfer_items.fabric_id / trim_id) were BIGINT, so a UUID could never be
-- stored. Rows were matched by item name instead, which breaks if an item is renamed.
--
-- What this does:
--   1. Changes fabric_id / trim_id to TEXT in inventory_balances and stock_transfer_items
--      (existing numeric values are kept as text; today they are all NULL).
--   2. Fills inventory_balances.fabric_id / trim_id / product_id from branch_inventory
--      (same branch, same item type, same item name, same size), which holds the real ids.
--   product_id stays BIGINT (products.id is numeric).
--
-- Safe to run more than once. Run it in the Supabase SQL Editor.

BEGIN;

ALTER TABLE public.inventory_balances
    ALTER COLUMN fabric_id TYPE TEXT USING fabric_id::text,
    ALTER COLUMN trim_id   TYPE TEXT USING trim_id::text;

ALTER TABLE public.stock_transfer_items
    ALTER COLUMN fabric_id TYPE TEXT USING fabric_id::text,
    ALTER COLUMN trim_id   TYPE TEXT USING trim_id::text;

-- Backfill ids from branch_inventory (accessories are stored as item_type 'product' here)
UPDATE public.inventory_balances ib
SET fabric_id = bi.item_id::text
FROM public.branch_inventory bi
WHERE ib.item_type = 'fabric'
  AND ib.fabric_id IS NULL
  AND bi.item_type = 'fabric'
  AND bi.branch_id = ib.branch_id
  AND lower(trim(bi.item_name)) = lower(trim(ib.item_name))
  AND COALESCE(bi.size, '') = COALESCE(ib.size, '');

UPDATE public.inventory_balances ib
SET trim_id = bi.item_id::text
FROM public.branch_inventory bi
WHERE ib.item_type = 'trim'
  AND ib.trim_id IS NULL
  AND bi.item_type = 'trim'
  AND bi.branch_id = ib.branch_id
  AND lower(trim(bi.item_name)) = lower(trim(ib.item_name))
  AND COALESCE(bi.size, '') = COALESCE(ib.size, '');

UPDATE public.inventory_balances ib
SET product_id = bi.item_id::bigint
FROM public.branch_inventory bi
WHERE ib.item_type = 'product'
  AND ib.product_id IS NULL
  AND bi.item_type IN ('accessory', 'product')
  AND bi.item_id ~ '^\d+$'
  AND bi.branch_id = ib.branch_id
  AND lower(trim(bi.item_name)) = lower(trim(ib.item_name))
  AND COALESCE(bi.size, '') = COALESCE(ib.size, '');

COMMIT;

NOTIFY pgrst, 'reload schema';
