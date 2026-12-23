ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS is_auto BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE public.invoices
SET is_auto = TRUE
WHERE sale_type = 'proforma'
  AND order_id IS NOT NULL
  AND invoice_number LIKE 'PR-%';
