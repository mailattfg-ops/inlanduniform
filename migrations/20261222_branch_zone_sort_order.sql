-- Add persistent sort_order for branches and zones dropdown ordering
ALTER TABLE branches ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;
ALTER TABLE zones ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;
