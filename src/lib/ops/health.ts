// ============================================================
// Operational health (fork). Backs GET /api/health/ops, which an
// uptime monitor polls: 200 when everything is fine, 503 with a short
// list of problems otherwise. Counts only — never message content.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

/** Jobs /api/cron runs; each should report in. */
export const EXPECTED_JOBS = ['automations', 'flows', 'broadcasts', 'webhook-events']

/** The scheduler runs every minute; allow for a few missed runs. */
export const SCHEDULER_STALE_MS = 5 * 60_000
/** A job that hasn't succeeded for this long is failing. */
export const JOB_FAILING_MS = 15 * 60_000
/** A server-delivered broadcast with no pass for this long is stuck. */
export const BROADCAST_STUCK_MS = 15 * 60_000
/** Failed (still retrying) webhook events before it's worth an alert. */
export const WEBHOOK_FAILED_ALERT = 10

export interface OpsHealth {
  ok: boolean
  problems: string[]
  checks: {
    scheduler: { lastRunAt: string | null; jobs: Record<string, { ok: boolean; lastOkAt: string | null }> }
    webhookEvents: { failed: number; deadLast24h: number }
    broadcasts: { stuck: number }
  }
}

interface Heartbeat {
  job: string
  last_run_at: string
  last_ok: boolean
  last_ok_at: string | null
  last_error: string | null
}

export async function collectOpsHealth(
  db: SupabaseClient,
  now: Date = new Date()
): Promise<OpsHealth> {
  const problems: string[] = []
  const t = now.getTime()
  const ago = (ms: number) => new Date(t - ms).toISOString()

  // ── Scheduler ────────────────────────────────────────────────
  const { data: beats, error: beatError } = await db
    .from('cron_heartbeats')
    .select('job, last_run_at, last_ok, last_ok_at, last_error')
  if (beatError) throw new Error(`heartbeats: ${beatError.message}`)

  const byJob = new Map(((beats ?? []) as Heartbeat[]).map((b) => [b.job, b]))
  const lastRunAt = [...byJob.values()]
    .map((b) => b.last_run_at)
    .sort()
    .at(-1) ?? null

  if (!lastRunAt) {
    problems.push('Scheduler has never called /api/cron')
  } else if (t - Date.parse(lastRunAt) > SCHEDULER_STALE_MS) {
    problems.push(`Scheduler stopped: /api/cron last ran at ${lastRunAt}`)
  }

  const jobs: OpsHealth['checks']['scheduler']['jobs'] = {}
  for (const name of EXPECTED_JOBS) {
    const beat = byJob.get(name)
    jobs[name] = { ok: beat?.last_ok ?? false, lastOkAt: beat?.last_ok_at ?? null }
    if (!beat || !lastRunAt) continue
    const lastOk = beat.last_ok_at ? Date.parse(beat.last_ok_at) : null
    if (lastOk === null || t - lastOk > JOB_FAILING_MS) {
      problems.push(
        `Job "${name}" failing${beat.last_error ? `: ${beat.last_error.slice(0, 200)}` : ''}`
      )
    }
  }

  // ── Webhook events ───────────────────────────────────────────
  const count = async (q: PromiseLike<{ count: number | null; error: { message: string } | null }>) => {
    const { count: n, error } = await q
    if (error) throw new Error(error.message)
    return n ?? 0
  }
  const failed = await count(
    db.from('webhook_events').select('id', { count: 'exact', head: true }).eq('status', 'failed')
  )
  const deadLast24h = await count(
    db
      .from('webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'dead')
      .gt('received_at', ago(24 * 60 * 60_000))
  )
  if (deadLast24h > 0) {
    problems.push(`${deadLast24h} WhatsApp webhook event(s) gave up after retries in the last 24h`)
  }
  if (failed >= WEBHOOK_FAILED_ALERT) {
    problems.push(`${failed} WhatsApp webhook events are failing and waiting to retry`)
  }

  // ── Broadcasts ───────────────────────────────────────────────
  const stuck = await count(
    db
      .from('broadcasts')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'sending')
      .eq('server_delivery', true)
      .lt('updated_at', ago(BROADCAST_STUCK_MS))
  )
  if (stuck > 0) {
    problems.push(`${stuck} broadcast(s) stuck in "sending" for over 15 minutes`)
  }

  return {
    ok: problems.length === 0,
    problems,
    checks: {
      scheduler: { lastRunAt, jobs },
      webhookEvents: { failed, deadLast24h },
      broadcasts: { stuck },
    },
  }
}
