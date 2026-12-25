-- Atomic document number counter.
-- One row per series: prefix + branch number + financial year + month (e.g. 'QT|01|26|12').
-- next_document_seq() takes the highest serial already found in the table (p_floor)
-- and returns the next one in a single atomic statement, so two users creating a
-- document at the same moment can never receive the same number.

CREATE TABLE IF NOT EXISTS public.document_series (
    series_key  TEXT PRIMARY KEY,
    last_seq    INTEGER NOT NULL DEFAULT 0,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.document_series ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.next_document_seq(p_key TEXT, p_floor INTEGER DEFAULT 0)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_seq INTEGER;
BEGIN
    INSERT INTO public.document_series AS ds (series_key, last_seq, updated_at)
    VALUES (p_key, GREATEST(COALESCE(p_floor, 0), 0) + 1, NOW())
    ON CONFLICT (series_key) DO UPDATE
        SET last_seq   = GREATEST(ds.last_seq, COALESCE(p_floor, 0)) + 1,
            updated_at = NOW()
    RETURNING last_seq INTO v_seq;
    RETURN v_seq;
END;
$$;

NOTIFY pgrst, 'reload schema';
