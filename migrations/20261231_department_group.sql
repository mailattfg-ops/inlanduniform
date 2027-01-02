-- Add department_group column to departments for grouping departments in Set Fabric Drafts
ALTER TABLE public.departments
  ADD COLUMN IF NOT EXISTS department_group TEXT;

NOTIFY pgrst, 'reload schema';
