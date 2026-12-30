-- Add configurable branch markup percentage (default 12%) to company_settings
ALTER TABLE company_settings
ADD COLUMN IF NOT EXISTS branch_markup_percent NUMERIC(5,2) DEFAULT 12;

UPDATE company_settings
SET branch_markup_percent = 12
WHERE branch_markup_percent IS NULL;
