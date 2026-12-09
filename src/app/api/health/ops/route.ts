// ============================================================
// GET /api/health/ops?token=<OPS_HEALTH_TOKEN>   (fork)
//
// For an uptime monitor (UptimeRobot, Better Stack, …): 200 when the
// scheduler, webhook processing and broadcast delivery are healthy,
// 503 with a list of problems otherwise. The token may also be sent
// as the `x-health-token` header. Counts only, no customer data.
//
// Uses its own token rather than the cron secret: monitors often only
// take a URL, and URLs end up in logs.
// ============================================================

import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { collectOpsHealth } from '@/lib/ops/health'

export const dynamic = 'force-dynamic'

function tokenMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function GET(request: Request) {
  const expected = process.env.OPS_HEALTH_TOKEN
  if (!expected) {
    return NextResponse.json({ error: 'OPS_HEALTH_TOKEN not configured' }, { status: 503 })
  }
  const supplied =
    request.headers.get('x-health-token') ?? new URL(request.url).searchParams.get('token') ?? ''
  if (!tokenMatches(supplied, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const health = await collectOpsHealth(supabaseAdmin())
    return NextResponse.json(health, {
      status: health.ok ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        problems: [`Health check could not read the database: ${err instanceof Error ? err.message : err}`],
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } }
    )
  }
}
