-- Migration: Department Set Fabric Drafts (with Gender Separation & Quotation Conversion)

CREATE TABLE IF NOT EXISTS public.department_set_fabric_drafts (
    id BIGSERIAL PRIMARY KEY,
    organization_id BIGINT NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    department_id BIGINT REFERENCES public.departments(id) ON DELETE SET NULL,
    department_name TEXT NOT NULL,
    gender TEXT NOT NULL DEFAULT 'All', -- 'All' | 'Male' | 'Female'
    draft_name TEXT NOT NULL,
    fabric_id UUID NOT NULL REFERENCES public.fabrics(id) ON DELETE RESTRICT,
    members_count INTEGER NOT NULL DEFAULT 1,
    sets_per_member INTEGER NOT NULL DEFAULT 1,
    components JSONB NOT NULL DEFAULT '[]'::jsonb,
    meters_per_set NUMERIC(10,3) NOT NULL DEFAULT 0,
    total_meters NUMERIC(12,2) NOT NULL DEFAULT 0,
    rate_per_meter NUMERIC(12,2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Draft', -- 'Draft' | 'Converted'
    quotation_id BIGINT REFERENCES public.quotations(id) ON DELETE SET NULL,
    created_by BIGINT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dept_set_fabric_drafts_org ON public.department_set_fabric_drafts(organization_id);
CREATE INDEX IF NOT EXISTS idx_dept_set_fabric_drafts_dept ON public.department_set_fabric_drafts(department_id);
CREATE INDEX IF NOT EXISTS idx_dept_set_fabric_drafts_status ON public.department_set_fabric_drafts(status);

ALTER TABLE public.department_set_fabric_drafts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all for authenticated on department_set_fabric_drafts" ON public.department_set_fabric_drafts;
CREATE POLICY "Allow all for authenticated on department_set_fabric_drafts"
  ON public.department_set_fabric_drafts FOR ALL USING (true) WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
