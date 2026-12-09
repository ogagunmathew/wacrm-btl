// ============================================================
// Combined scheduler entry point (fork, migration 904).
//
// GET /api/cron runs every scheduled job in parallel and records a
// heartbeat per job, so a deployment needs ONE scheduler entry instead
// of four, and /api/health/ops can tell when jobs stop running.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

export type CronJob = {
  name: string
  run: () => Promise<Response>
}

export interface JobResult {
  job: string
  ok: boolean
  status: number | null
  durationMs: number
  body?: unknown
  error?: string
}

async function runOne(job: CronJob): Promise<JobResult> {
  const started = Date.now()
  try {
    const res = await job.run()
    const body = await res.json().catch(() => undefined)
    return {
      job: job.name,
      ok: res.ok,
      status: res.status,
      durationMs: Date.now() - started,
      body,
      ...(res.ok ? {} : { error: describeError(body, res.status) }),
    }
  } catch (err) {
    return {
      job: job.name,
      ok: false,
      status: null,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

function describeError(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'error' in body) {
    return String((body as { error: unknown }).error)
  }
  return `HTTP ${status}`
}

/** Run every job in parallel, record heartbeats, return the results. */
export async function runCronJobs(
  db: SupabaseClient,
  jobs: CronJob[],
  now: () => Date = () => new Date()
): Promise<JobResult[]> {
  const results = await Promise.all(jobs.map(runOne))
  await recordHeartbeats(db, results, now())
  return results
}

export async function recordHeartbeats(
  db: SupabaseClient,
  results: JobResult[],
  at: Date
): Promise<void> {
  const iso = at.toISOString()
  // Two upserts so last_ok_at is only advanced by successful runs.
  const rows = results.map((r) => ({
    job: r.job,
    last_run_at: iso,
    last_ok: r.ok,
    last_status: r.status,
    last_duration_ms: r.durationMs,
    last_error: r.error ? r.error.slice(0, 1000) : null,
    ...(r.ok ? { last_ok_at: iso } : {}),
  }))
  const ok = rows.filter((r) => 'last_ok_at' in r)
  const failed = rows.filter((r) => !('last_ok_at' in r))
  for (const batch of [ok, failed]) {
    if (batch.length === 0) continue
    const { error } = await db.from('cron_heartbeats').upsert(batch, { onConflict: 'job' })
    if (error) console.error('[cron] could not record heartbeats:', error.message)
  }
}
