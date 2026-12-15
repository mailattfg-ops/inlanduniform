-- Migration: Add sort_order to departments for drag-and-drop reordering

ALTER TABLE public.departments
    ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_departments_org_sort
    ON public.departments(organization_id, sort_order, created_at);

NOTIFY pgrst, 'reload schema';
