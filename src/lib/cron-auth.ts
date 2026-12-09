import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * Shared-secret gate for scheduler-driven routes. Same contract as the
 * automations and flows crons: `x-cron-secret` must equal
 * `AUTOMATION_CRON_SECRET`. Returns a response to send back when the
 * request is refused, or null when it may proceed.
 */
export function refuseUnlessCron(request: Request): NextResponse | null {
  const expected = process.env.AUTOMATION_CRON_SECRET;
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '');
  const wanted = Buffer.from(expected);
  if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}
