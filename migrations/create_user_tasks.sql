CREATE TABLE IF NOT EXISTS public.user_tasks (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'personal',
  priority TEXT NOT NULL DEFAULT 'normal',
  due_date DATE,
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_key TEXT,
  link TEXT,
  is_completed BOOLEAN NOT NULL DEFAULT false,
  completed_at TIMESTAMPTZ,
  assigned_by_id TEXT,
  assigned_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.user_tasks ADD COLUMN IF NOT EXISTS assigned_by_id TEXT;
ALTER TABLE public.user_tasks ADD COLUMN IF NOT EXISTS assigned_by_name TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_tasks_user_source_key
  ON public.user_tasks (user_id, source_key)
  WHERE source_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_tasks_user_active
  ON public.user_tasks (user_id, is_completed, due_date, completed_at DESC);
