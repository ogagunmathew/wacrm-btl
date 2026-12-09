import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/whatsapp/webhook-processor', () => ({}))

import {
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  expectedInboundIds,
  findMissingMessages,
  nextAttemptAt,
  recordWebhookEvent,
  retryWebhookEvents,
  runWebhookEvent,
} from './webhook-events'
import type { WhatsAppWebhookPayload } from './webhook-processor'

// ------------------------------------------------------------
// A small fake: records every webhook_events write, answers the
// messages lookup from `stored`, and the retry scan from `due`.
// ------------------------------------------------------------
interface Op {
  table: string
  kind: 'insert' | 'update' | 'delete' | 'select'
  row?: Record<string, unknown>
  filters: Record<string, unknown>
  or?: string
}

function fakeDb(opts: {
  stored?: string[]
  due?: { id: string; attempts: number; payload: unknown }[]
  insertError?: boolean
  messagesError?: boolean
  claimMatches?: (id: string) => boolean
}) {
  const ops: Op[] = []
  const db = {
    from(table: string) {
      const op: Op = { table, kind: 'select', filters: {} }
      ops.push(op)
      const result = () => {
        if (table === 'messages') {
          if (opts.messagesError) return { data: null, error: { message: 'db down' } }
          const wanted = (op.filters.message_id as string[]) ?? []
          return {
            data: wanted
              .filter((id) => (opts.stored ?? []).includes(id))
              .map((message_id) => ({ message_id })),
            error: null,
          }
        }
        if (op.kind === 'insert') {
          return opts.insertError
            ? { data: null, error: { message: 'no table' } }
            : { data: { id: 'evt-1' }, error: null }
        }
        if (op.kind === 'update' && op.filters.attempts !== undefined) {
          const ok = (opts.claimMatches ?? (() => true))(op.filters.id as string)
          return { data: ok ? [{ id: op.filters.id }] : [], error: null }
        }
        if (op.kind === 'delete') return { data: [{ id: 'old' }], error: null }
        if (op.kind === 'select') return { data: opts.due ?? [], error: null }
        return { data: null, error: null }
      }
      const b: Record<string, unknown> = {
        insert: (row: Record<string, unknown>) => ((op.kind = 'insert'), (op.row = row), b),
        update: (row: Record<string, unknown>) => ((op.kind = 'update'), (op.row = row), b),
        delete: () => ((op.kind = 'delete'), b),
        select: () => b,
        single: () => b,
        order: () => b,
        or: (expr: string) => ((op.or = expr), b),
        eq: (c: string, v: unknown) => ((op.filters[c] = v), b),
        lt: (c: string, v: unknown) => ((op.filters[`${c}<`] = v), b),
        in: (c: string, v: unknown) => ((op.filters[c] = v), b),
        limit: () => b,
        then: (resolve: (r: unknown) => unknown) => resolve(result()),
      }
      return b
    },
  } as unknown as SupabaseClient
  return { db, ops }
}

function payload(
  messages: { id: string; type: string }[],
  withContacts = true,
): WhatsAppWebhookPayload {
  return {
    entry: [
      {
        id: 'waba',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '1', phone_number_id: 'pn' },
              ...(withContacts ? { contacts: [{ profile: {}, wa_id: '1' }] } : {}),
              messages: messages.map((m) => ({ ...m, from: '1', timestamp: '0' })),
            },
          },
        ],
      },
    ],
  } as unknown as WhatsAppWebhookPayload
}

const updates = (ops: Op[]) =>
  ops.filter((o) => o.table === 'webhook_events' && o.kind === 'update')

describe('expectedInboundIds', () => {
  it('lists inbound message ids but not reactions', () => {
    const p = payload([
      { id: 'm1', type: 'text' },
      { id: 'm2', type: 'reaction' },
      { id: 'm3', type: 'image' },
    ])
    expect(expectedInboundIds(p)).toEqual(['m1', 'm3'])
  })

  it('ignores changes processing skips (no contacts, statuses only)', () => {
    expect(expectedInboundIds(payload([{ id: 'm1', type: 'text' }], false))).toEqual([])
    expect(expectedInboundIds({ entry: [] })).toEqual([])
    expect(expectedInboundIds({})).toEqual([])
  })
})

describe('findMissingMessages', () => {
  it('returns the ids with no stored row', async () => {
    const { db } = fakeDb({ stored: ['m1'] })
    expect(await findMissingMessages(db, ['m1', 'm2'])).toEqual(['m2'])
  })

  it('skips the query when nothing is expected', async () => {
    const { db, ops } = fakeDb({})
    expect(await findMissingMessages(db, [])).toEqual([])
    expect(ops).toHaveLength(0)
  })

  it('throws when the lookup fails, so the event is retried', async () => {
    const { db } = fakeDb({ messagesError: true })
    await expect(findMissingMessages(db, ['m1'])).rejects.toThrow('db down')
  })
})

describe('nextAttemptAt', () => {
  const now = new Date('2026-12-09T12:00:00Z')
  it('backs off by attempt and gives up at the cap', () => {
    expect(nextAttemptAt(1, now)?.getTime()).toBe(now.getTime() + RETRY_DELAYS_MS[0])
    expect(nextAttemptAt(4, now)?.getTime()).toBe(now.getTime() + RETRY_DELAYS_MS[3])
    expect(nextAttemptAt(MAX_ATTEMPTS, now)).toBeNull()
  })
})

describe('recordWebhookEvent', () => {
  it('stores the payload already claimed for the inline run', async () => {
    const { db, ops } = fakeDb({})
    const p = payload([{ id: 'm1', type: 'text' }])
    expect(await recordWebhookEvent(db, p)).toBe('evt-1')
    expect(ops[0].row).toMatchObject({ payload: p, status: 'processing', attempts: 1 })
  })

  it('returns null instead of throwing when the table is unavailable', async () => {
    expect(await recordWebhookEvent(fakeDb({ insertError: true }).db, {})).toBeNull()
    const throwing = {
      from() {
        throw new Error('unexpected table')
      },
    } as unknown as SupabaseClient
    expect(await recordWebhookEvent(throwing, {})).toBeNull()
  })
})

describe('runWebhookEvent', () => {
  const now = () => new Date('2026-12-09T12:00:00Z')
  const p = payload([{ id: 'm1', type: 'text' }])

  it('marks the event processed when every message was stored', async () => {
    const { db, ops } = fakeDb({ stored: ['m1'] })
    const process = vi.fn(async () => {})
    expect(await runWebhookEvent(db, 'evt-1', 1, p, process, now)).toBe('processed')
    expect(process).toHaveBeenCalledWith(p)
    expect(updates(ops)[0].row).toMatchObject({ status: 'processed', locked_at: null })
  })

  it('schedules a retry when a message is missing even though nothing threw', async () => {
    const { db, ops } = fakeDb({ stored: [] })
    expect(await runWebhookEvent(db, 'evt-1', 1, p, async () => {}, now)).toBe('failed')
    expect(updates(ops)[0].row).toMatchObject({
      status: 'failed',
      next_attempt_at: new Date(now().getTime() + RETRY_DELAYS_MS[0]).toISOString(),
    })
    expect(String(updates(ops)[0].row?.last_error)).toContain('m1')
  })

  it('schedules a retry when processing throws', async () => {
    const { db, ops } = fakeDb({ stored: ['m1'] })
    const out = await runWebhookEvent(
      db,
      'evt-1',
      2,
      p,
      async () => {
        throw new Error('connection reset')
      },
      now,
    )
    expect(out).toBe('failed')
    expect(updates(ops)[0].row?.last_error).toBe('connection reset')
  })

  it('gives up after the last attempt', async () => {
    const { db, ops } = fakeDb({ stored: [] })
    expect(await runWebhookEvent(db, 'evt-1', MAX_ATTEMPTS, p, async () => {}, now)).toBe('dead')
    expect(updates(ops)[0].row).toMatchObject({ status: 'dead', next_attempt_at: null })
  })

  it('just processes, untracked, when the event could not be recorded', async () => {
    const { db, ops } = fakeDb({})
    const process = vi.fn(async () => {
      throw new Error('boom')
    })
    expect(await runWebhookEvent(db, null, 1, p, process)).toBe('untracked')
    expect(process).toHaveBeenCalled()
    expect(ops).toHaveLength(0)
  })
})

describe('retryWebhookEvents', () => {
  const now = new Date('2026-12-09T12:00:00Z')

  it('scans failed-and-due and stuck events', async () => {
    const { db, ops } = fakeDb({ due: [] })
    await retryWebhookEvents(db, async () => {}, { deadline: Date.now() + 60_000, now })
    const scan = ops.find((o) => o.kind === 'select' && o.table === 'webhook_events')!
    expect(scan.or).toContain('and(status.eq.failed,next_attempt_at.lte.2026-12-09T12:00:00.000Z)')
    expect(scan.or).toContain('and(status.eq.processing,locked_at.lt.2026-12-09T11:50:00.000Z)')
  })

  it('claims with an optimistic attempts check and re-runs the payload', async () => {
    const p = payload([{ id: 'm1', type: 'text' }])
    const { db, ops } = fakeDb({
      stored: ['m1'],
      due: [
        { id: 'e1', attempts: 1, payload: p },
        { id: 'e2', attempts: 3, payload: p },
      ],
      claimMatches: (id) => id === 'e1', // another run took e2
    })
    const process = vi.fn(async () => {})
    const summary = await retryWebhookEvents(db, process, {
      deadline: Date.now() + 60_000,
      now,
    })

    const claims = updates(ops).filter((o) => o.filters.attempts !== undefined)
    expect(claims[0]).toMatchObject({ filters: { id: 'e1', attempts: 1 } })
    expect(claims[0].row).toMatchObject({ status: 'processing', attempts: 2 })
    expect(process).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ claimed: 1, processed: 1, purged: 2 })
  })

  it('stops claiming at the deadline', async () => {
    const { db } = fakeDb({ due: [{ id: 'e1', attempts: 1, payload: {} }] })
    const process = vi.fn(async () => {})
    const summary = await retryWebhookEvents(db, process, { deadline: Date.now() - 1, now })
    expect(summary.claimed).toBe(0)
    expect(process).not.toHaveBeenCalled()
  })

  it('purges old processed and dead events', async () => {
    const { db, ops } = fakeDb({ due: [] })
    await retryWebhookEvents(db, async () => {}, { deadline: Date.now() + 60_000, now })
    const deletes = ops.filter((o) => o.kind === 'delete')
    expect(deletes.map((d) => d.filters.status)).toEqual(['processed', 'dead'])
  })
})
