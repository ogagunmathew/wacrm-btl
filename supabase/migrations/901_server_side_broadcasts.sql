-- ============================================================
-- 901_server_side_broadcasts.sql  (fork-only migration)
--
-- Broadcast delivery moves from the browser tab to the server: the
-- wizard (and the public API) persist the broadcast + recipients, and
-- the server sends them — first in the request's after() block, then
-- from GET /api/broadcasts/cron, which drains whatever is left
-- (a closed tab, a restarted server, a pass that hit its time limit).
--
-- 1. server_delivery — opt-in flag for the cron drain. Existing rows
--    are backfilled FALSE so a campaign abandoned before this change
--    can never start sending on its own; it still needs a manual
--    Resume. New rows default TRUE.
--
-- 2. header_media_url — the header image/video/document URL chosen in
--    the wizard. It used to live only in the browser's send loop, so a
--    resumed media-header broadcast fell back to the template's stored
--    URL (or failed). Persisting it lets every pass send the same media.
-- ============================================================

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS server_delivery BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.broadcasts
  ALTER COLUMN server_delivery SET DEFAULT TRUE;

COMMENT ON COLUMN public.broadcasts.server_delivery IS
  'TRUE when the server owns delivery: the broadcast cron may send its pending recipients. FALSE on rows created before migration 901.';

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS header_media_url TEXT;

COMMENT ON COLUMN public.broadcasts.header_media_url IS
  'Header media link chosen at send time for IMAGE/VIDEO/DOCUMENT templates. NULL means use the template''s stored URL.';

-- The cron scans for in-flight server-delivered broadcasts every minute.
CREATE INDEX IF NOT EXISTS idx_broadcasts_server_sending
  ON public.broadcasts (updated_at)
  WHERE status = 'sending' AND server_delivery;
