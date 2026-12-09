-- ============================================================
-- 904_cron_heartbeats.sql  (fork-only migration)
--
-- One row per scheduled job, written by GET /api/cron after each job
-- runs. GET /api/health/ops reads it to tell an uptime monitor when
-- the scheduler has stopped calling us or a job keeps failing.
-- Server-side only.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.cron_heartbeats (
  job TEXT PRIMARY KEY,
  last_run_at TIMESTAMPTZ NOT NULL,
  last_ok BOOLEAN NOT NULL,
  last_status INTEGER,
  last_duration_ms INTEGER,
  last_error TEXT,
  last_ok_at TIMESTAMPTZ
);

ALTER TABLE public.cron_heartbeats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cron_heartbeats FROM anon, authenticated;
