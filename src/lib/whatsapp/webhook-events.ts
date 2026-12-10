// ============================================================
// Durable WhatsApp webhook events (fork, migration 902).
//
// The webhook acknowledges Meta immediately and processes afterwards.
// Before this, a failure during processing (a database blip, a crash,
// a timeout) lost the event: Meta had its 200 and would not resend.
//
// Now the route records the raw payload first, then processes it:
//
//   recordWebhookEvent()  — insert the payload, already claimed for
//                           the inline run ('processing', attempt 1).
//   runWebhookEvent()     — process, check every inbound message was
//                           stored, then mark processed / failed.
//   retryWebhookEvents()  — the cron: re-run failed events on a
//                           backoff, plus any stuck mid-run.
//
// Re-processing is safe: an inbound message that already exists is a
// no-op (unique conversation_id + message_id, issue #367), and status
// updates are deduplicated per (account, wamid, status) (migration 054).
//
// Processing swallows many errors internally (it logs and moves on),
// so "it didn't throw" is not proof of success. The check that matters
// is whether each inbound message actually landed in `messages`.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

import type { WhatsAppWebhookPayload } from '@/lib/whatsapp/webhook-processor'
import { reportError } from '@/lib/ops/report-error'

/** Attempts, including the first inline run, before an event is dead. */
export const MAX_ATTEMPTS = 5

/** Wait before retry n+1 after attempt n failed (index = n - 1). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000]

/**
 * A 'processing' row locked this long is treated as crashed — covers an
 * inline run whose process died before it could record the outcome.
 */
export const STUCK_AFTER_MS = 10 * 60_000

/** Events retried per cron run. */
export const RETRY_BATCH = 50

/** Processed payloads hold message text; keep them only briefly. */
export const KEEP_PROCESSED_MS = 7 * 24 * 60 * 60_000
export const KEEP_DEAD_MS = 30 * 24 * 60 * 60_000

type Processor = (payload: WhatsAppWebhookPayload) => Promise<void>

/**
 * Store the raw payload, claimed for the inline run. Returns the event
 * id, or null when it could not be stored — the caller then processes
 * untracked, exactly as before this table existed.
 */
export async function recordWebhookEvent(
  db: SupabaseClient,
  payload: WhatsAppWebhookPayload,
  now: Date = new Date()
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from('webhook_events')
      .insert({
        payload,
        status: 'processing',
        attempts: 1,
        locked_at: now.toISOString(),
      })
      .select('id')
      .single()
    if (error || !data) {
      reportError('[webhook-events] could not record event:', error?.message, {
        area: 'webhook-event.record',
      })
      return null
    }
    return (data as { id: string }).id
  } catch (err) {
    reportError('[webhook-events] could not record event:', err, {
      area: 'webhook-event.record',
    })
    return null
  }
}

/**
 * Inbound message ids that processing is expected to store. Mirrors
 * processWebhook's own skips: template-lifecycle changes and changes
 * without both `messages` and `contacts` are not message deliveries,
 * and a reaction updates an existing message rather than adding one.
 */
export function expectedInboundIds(payload: WhatsAppWebhookPayload): string[] {
  const ids: string[] = []
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value
      if (!value?.messages || !value.contacts) continue
      for (const message of value.messages) {
        if (message.type === 'reaction' || !message.id) continue
        ids.push(message.id)
      }
    }
  }
  return ids
}

/** Ids from `expected` with no row in `messages`. Throws on a query error. */
export async function findMissingMessages(
  db: SupabaseClient,
  expected: string[]
): Promise<string[]> {
  if (expected.length === 0) return []
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .in('message_id', expected)
  if (error) throw new Error(`could not verify stored messages: ${error.message}`)
  const found = new Set(
    ((data ?? []) as { message_id: string }[]).map((r) => r.message_id)
  )
  return expected.filter((id) => !found.has(id))
}

export function nextAttemptAt(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_ATTEMPTS) return null
  const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1]
  return new Date(now.getTime() + delay)
}

export type EventOutcome = 'processed' | 'failed' | 'dead' | 'untracked'

/**
 * Process one event and record the result. With a null id (recording
 * failed) it just processes, logging any error — the old behaviour.
 */
export async function runWebhookEvent(
  db: SupabaseClient,
  eventId: string | null,
  attempts: number,
  payload: WhatsAppWebhookPayload,
  process: Processor,
  now: () => Date = () => new Date()
): Promise<EventOutcome> {
  if (!eventId) {
    try {
      await process(payload)
    } catch (error) {
      reportError('Error processing webhook:', error, { area: 'webhook-event.untracked' })
    }
    return 'untracked'
  }

  let failure: string | null = null
  try {
    await process(payload)
    const missing = await findMissingMessages(db, expectedInboundIds(payload))
    if (missing.length > 0) {
      failure = `${missing.length} inbound message(s) not stored: ${missing.join(', ')}`
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }

  const at = now()
  if (!failure) {
    await settle(db, eventId, {
      status: 'processed',
      processed_at: at.toISOString(),
      last_error: null,
      next_attempt_at: null,
    })
    return 'processed'
  }

  const retryAt = nextAttemptAt(attempts, at)
  // A failed attempt that will be retried is a warning; giving up is an
  // error — that message is lost unless someone replays the event.
  reportError(
    `[webhook-events] event ${eventId} attempt ${attempts} failed${retryAt ? '' : ' (giving up)'}:`,
    failure,
    {
      area: retryAt ? 'webhook-event.failed' : 'webhook-event.dead',
      level: retryAt ? 'warning' : 'error',
      tags: { webhook_event_id: eventId, attempt: attempts },
    }
  )
  await settle(db, eventId, {
    status: retryAt ? 'failed' : 'dead',
    last_error: failure.slice(0, 2000),
    next_attempt_at: retryAt ? retryAt.toISOString() : null,
  })
  return retryAt ? 'failed' : 'dead'
}

async function settle(
  db: SupabaseClient,
  eventId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const { error } = await db
    .from('webhook_events')
    .update({ ...patch, locked_at: null })
    .eq('id', eventId)
  if (error) {
    console.error(`[webhook-events] could not update event ${eventId}:`, error.message)
  }
}

interface EventRow {
  id: string
  attempts: number
  payload: WhatsAppWebhookPayload
}

export interface RetrySummary {
  claimed: number
  processed: number
  failed: number
  dead: number
  purged: number
}

/**
 * Re-run due events until the deadline. Claims are optimistic: the
 * UPDATE only matches if `attempts` is unchanged, so two overlapping
 * cron runs can't both take the same event.
 */
export async function retryWebhookEvents(
  db: SupabaseClient,
  process: Processor,
  options: { deadline: number; now?: Date }
): Promise<RetrySummary> {
  const now = options.now ?? new Date()
  const iso = now.toISOString()
  const stuck = new Date(now.getTime() - STUCK_AFTER_MS).toISOString()
  const summary: RetrySummary = { claimed: 0, processed: 0, failed: 0, dead: 0, purged: 0 }

  const { data, error } = await db
    .from('webhook_events')
    .select('id, attempts, payload')
    .or(
      `and(status.eq.failed,next_attempt_at.lte.${iso}),` +
        `and(status.eq.processing,locked_at.lt.${stuck})`
    )
    .order('received_at', { ascending: true })
    .limit(RETRY_BATCH)
  if (error) throw new Error(`could not load webhook events: ${error.message}`)

  for (const row of (data ?? []) as EventRow[]) {
    if (Date.now() >= options.deadline) break
    const attempts = row.attempts + 1
    const { data: claimed, error: claimError } = await db
      .from('webhook_events')
      .update({ status: 'processing', attempts, locked_at: new Date().toISOString() })
      .eq('id', row.id)
      .eq('attempts', row.attempts)
      .select('id')
    if (claimError || !claimed || claimed.length === 0) continue

    summary.claimed++
    const outcome = await runWebhookEvent(db, row.id, attempts, row.payload, process)
    if (outcome === 'processed') summary.processed++
    else if (outcome === 'failed') summary.failed++
    else if (outcome === 'dead') summary.dead++
  }

  summary.purged = await purgeOldEvents(db, now)
  return summary
}

/** Drop old processed and dead events. Best-effort. */
export async function purgeOldEvents(db: SupabaseClient, now: Date): Promise<number> {
  let purged = 0
  const rules: [string, number][] = [
    ['processed', KEEP_PROCESSED_MS],
    ['dead', KEEP_DEAD_MS],
  ]
  for (const [status, keep] of rules) {
    const { data, error } = await db
      .from('webhook_events')
      .delete()
      .eq('status', status)
      .lt('received_at', new Date(now.getTime() - keep).toISOString())
      .select('id')
    if (error) console.error(`[webhook-events] purge of ${status} failed:`, error.message)
    else purged += data?.length ?? 0
  }
  return purged
}
