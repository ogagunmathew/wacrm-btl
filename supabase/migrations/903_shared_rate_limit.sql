-- ============================================================
-- 903_shared_rate_limit.sql  (fork-only migration)
--
-- Shared fixed-window rate-limit counters, used when the app runs on
-- more than one instance (serverless, several Node processes), where
-- the in-memory limiter in src/lib/rate-limit.ts only sees its own
-- slice of traffic. Opt in with RATE_LIMIT_BACKEND=postgres; see
-- src/lib/rate-limit-shared.ts.
--
-- UNLOGGED: counters are disposable, so skip the WAL — faster writes,
-- and a crash simply resets every window.
-- ============================================================

CREATE UNLOGGED TABLE IF NOT EXISTS public.rate_limit_buckets (
  key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  reset_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_limit_buckets FROM anon, authenticated;

-- Count one hit against `p_key` and return the window's running total.
-- One upsert, so concurrent callers on different instances serialise
-- on the row and every hit is counted exactly once.
CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_key TEXT, p_window_ms INTEGER)
RETURNS TABLE (hits INTEGER, reset_at TIMESTAMPTZ)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Opportunistic cleanup of long-expired windows (~1 call in 1000),
  -- so the table never needs a scheduled job.
  IF random() < 0.001 THEN
    DELETE FROM public.rate_limit_buckets b
    WHERE b.reset_at < NOW() - INTERVAL '1 hour';
  END IF;

  RETURN QUERY
  INSERT INTO public.rate_limit_buckets AS b (key, hits, reset_at)
  VALUES (p_key, 1, NOW() + make_interval(secs => p_window_ms / 1000.0))
  ON CONFLICT (key) DO UPDATE SET
    hits = CASE WHEN b.reset_at <= NOW() THEN 1 ELSE b.hits + 1 END,
    reset_at = CASE WHEN b.reset_at <= NOW() THEN EXCLUDED.reset_at ELSE b.reset_at END
  RETURNING b.hits, b.reset_at;
END;
$$;

ALTER FUNCTION public.rate_limit_hit(TEXT, INTEGER) OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public.rate_limit_hit(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(TEXT, INTEGER) TO service_role;
