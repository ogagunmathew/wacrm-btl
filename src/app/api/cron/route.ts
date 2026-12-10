// ============================================================
// GET /api/cron   (fork, migration 904)
//
// The single scheduler entry point: call it every minute with the
// `x-cron-secret` header. Runs, in parallel:
//
//   automations      — due automation steps and expired waits
//   flows            — flow timeouts and resumptions
//   broadcasts       — server-side broadcast delivery
//   webhook-events   — retries of failed WhatsApp webhook events
//
// and records a heartbeat per job for /api/health/ops. The individual
// cron endpoints still work on their own, but only this route records
// heartbeats.
//
// With Sentry configured it also checks in to the `wacrm-cron` cron
// monitor, so Sentry alerts when the scheduler stops calling or a run
// fails, and reports each failing job as an error.
// ============================================================

import { NextResponse } from 'next/server'
import * as Sentry from '@sentry/nextjs'

import { GET as automationsCron } from '@/app/api/automations/cron/route'
import { GET as flowsCron } from '@/app/api/flows/cron/route'
import { GET as broadcastsCron } from '@/app/api/broadcasts/cron/route'
import { GET as webhookEventsCron } from '@/app/api/webhook-events/cron/route'
import { refuseUnlessCron } from '@/lib/cron-auth'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { runCronJobs } from '@/lib/ops/cron-runner'
import { reportError, sentryEnabled } from '@/lib/ops/report-error'

const MONITOR_SLUG = 'wacrm-cron'
const MONITOR_CONFIG = {
  schedule: { type: 'crontab' as const, value: '* * * * *' },
  // Minutes late before Sentry counts a missed run.
  checkinMargin: 3,
  // Minutes a run may take (maxDuration is 5).
  maxRuntime: 6,
  timezone: 'UTC',
  // Alert after a few consecutive problems, not one blip.
  failureIssueThreshold: 3,
  recoveryThreshold: 1,
}

// Must cover the slowest job (broadcast delivery, 300s).
export const maxDuration = 300

export async function GET(request: Request) {
  const refused = refuseUnlessCron(request)
  if (refused) return refused

  const monitored = sentryEnabled()
  const checkInId = monitored
    ? Sentry.captureCheckIn({ monitorSlug: MONITOR_SLUG, status: 'in_progress' }, MONITOR_CONFIG)
    : null
  const started = Date.now()

  let ok = false
  try {
    // Each job checks the same secret header, so hand it the request.
    const results = await runCronJobs(supabaseAdmin(), [
      { name: 'automations', run: () => automationsCron(request) },
      { name: 'flows', run: () => flowsCron(request) },
      { name: 'broadcasts', run: () => broadcastsCron(request) },
      { name: 'webhook-events', run: () => webhookEventsCron(request) },
    ])

    for (const r of results) {
      if (!r.ok) {
        reportError(`[cron] job ${r.job} failed:`, r.error ?? `HTTP ${r.status}`, {
          area: `cron.${r.job}`,
          tags: { job: r.job, status: r.status },
        })
      }
    }

    ok = results.every((r) => r.ok)
    return NextResponse.json({ ok, jobs: results }, { status: ok ? 200 : 500 })
  } finally {
    if (checkInId) {
      Sentry.captureCheckIn({
        checkInId,
        monitorSlug: MONITOR_SLUG,
        status: ok ? 'ok' : 'error',
        duration: (Date.now() - started) / 1000,
      })
      // Send before the platform freezes or recycles the function.
      await Sentry.flush(2000)
    }
  }
}
