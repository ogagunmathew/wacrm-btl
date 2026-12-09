// ============================================================
// GET /api/broadcasts/cron   (fork, migration 901)
//
// Drains in-flight server-delivered broadcasts. Call it every minute
// from a scheduler with the `x-cron-secret` header, like the
// automations and flows crons. Each run sends until shortly before
// this route's time limit, then stops between recipients; the next
// run picks up where it left off.
//
// Lives outside /api/whatsapp/ on purpose: the middleware refuses
// signed-out requests to that prefix, and a scheduler has no session.
// ============================================================

import { NextResponse } from 'next/server';

import { refuseUnlessCron } from '@/lib/cron-auth';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { drainServerBroadcasts } from '@/lib/whatsapp/broadcast-worker';

export const maxDuration = 300;

/** Stop starting new sends this long before maxDuration. */
const SAFETY_MARGIN_MS = 60_000;

export async function GET(request: Request) {
  const refused = refuseUnlessCron(request);
  if (refused) return refused;

  const deadline = Date.now() + maxDuration * 1000 - SAFETY_MARGIN_MS;
  try {
    const summary = await drainServerBroadcasts(supabaseAdmin(), { deadline });
    return NextResponse.json(summary);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'drain failed' },
      { status: 500 }
    );
  }
}
