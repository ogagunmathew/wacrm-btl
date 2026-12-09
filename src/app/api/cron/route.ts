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
// ============================================================

import { NextResponse } from 'next/server'

import { GET as automationsCron } from '@/app/api/automations/cron/route'
import { GET as flowsCron } from '@/app/api/flows/cron/route'
import { GET as broadcastsCron } from '@/app/api/broadcasts/cron/route'
import { GET as webhookEventsCron } from '@/app/api/webhook-events/cron/route'
import { refuseUnlessCron } from '@/lib/cron-auth'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { runCronJobs } from '@/lib/ops/cron-runner'

// Must cover the slowest job (broadcast delivery, 300s).
export const maxDuration = 300

export async function GET(request: Request) {
  const refused = refuseUnlessCron(request)
  if (refused) return refused

  // Each job checks the same secret header, so hand it the request.
  const results = await runCronJobs(supabaseAdmin(), [
    { name: 'automations', run: () => automationsCron(request) },
    { name: 'flows', run: () => flowsCron(request) },
    { name: 'broadcasts', run: () => broadcastsCron(request) },
    { name: 'webhook-events', run: () => webhookEventsCron(request) },
  ])

  const ok = results.every((r) => r.ok)
  return NextResponse.json({ ok, jobs: results }, { status: ok ? 200 : 500 })
}
