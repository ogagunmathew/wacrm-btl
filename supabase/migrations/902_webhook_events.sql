-- ============================================================
-- 902_webhook_events.sql  (fork-only migration)
--
-- Durable store for inbound WhatsApp webhook payloads. The webhook
-- route records each verified payload here before acknowledging Meta,
-- processes it, checks that every inbound message was stored, and
-- marks the row processed — or failed with a retry time. The cron
-- (GET /api/webhook-events/cron) re-runs failed and stuck rows with
-- backoff and gives up after 5 attempts ('dead', kept for inspection).
--
-- Payloads contain customer message text: processed rows are purged
-- after 7 days, dead rows after 30. Server-side only — RLS on with no
-- policies, and the default API grants revoked.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'processed', 'failed', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ
);

-- Retry scan: failed rows by due time, stuck rows by lock age.
CREATE INDEX IF NOT EXISTS idx_webhook_events_failed_due
  ON public.webhook_events (next_attempt_at)
  WHERE status = 'failed';
CREATE INDEX IF NOT EXISTS idx_webhook_events_processing_lock
  ON public.webhook_events (locked_at)
  WHERE status = 'processing';
-- Purge scan.
CREATE INDEX IF NOT EXISTS idx_webhook_events_status_received
  ON public.webhook_events (status, received_at);

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.webhook_events FROM anon, authenticated;

-- The stored-message check looks messages up by Meta id; that index
-- (idx_messages_message_id) already exists from migration 001.
