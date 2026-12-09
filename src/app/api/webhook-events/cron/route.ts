// ============================================================
// GET /api/webhook-events/cron   (fork, migration 902)
//
// Re-runs WhatsApp webhook events whose processing failed (on a
// backoff) or got stuck mid-run, and purges old processed/dead rows.
// Call it every minute with the `x-cron-secret` header, like the other
// crons. Outside /api/whatsapp/ because the middleware refuses
// signed-out requests there.
// ============================================================

import { NextResponse } from 'next/server'

import { refuseUnlessCron } from '@/lib/cron-auth'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { retryWebhookEvents } from '@/lib/whatsapp/webhook-events'
import { processWebhook } from '@/lib/whatsapp/webhook-processor'

export const maxDuration = 120

/** Stop starting new events this long before maxDuration. */
const SAFETY_MARGIN_MS = 30_000

export async function GET(request: Request) {
  const refused = refuseUnlessCron(request)
  if (refused) return refused

  const deadline = Date.now() + maxDuration * 1000 - SAFETY_MARGIN_MS
  try {
    const summary = await retryWebhookEvents(supabaseAdmin(), processWebhook, { deadline })
    return NextResponse.json(summary)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'retry failed' },
      { status: 500 }
    )
  }
}
