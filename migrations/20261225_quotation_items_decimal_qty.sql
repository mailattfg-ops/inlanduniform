ALTER TABLE public.quotation_items
  ALTER COLUMN quantity TYPE NUMERIC(12,2) USING quantity::NUMERIC(12,2);
