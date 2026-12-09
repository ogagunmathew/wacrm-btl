import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { collectOpsHealth, EXPECTED_JOBS } from './health'

interface State {
  beats: { job: string; last_run_at: string; last_ok: boolean; last_ok_at: string | null; last_error: string | null }[]
  failed?: number
  dead?: number
  stuck?: number
}

function fakeDb(s: State): SupabaseClient {
  return {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => ((filters[c] = v), b),
        gt: () => b,
        lt: () => b,
        then: (resolve: (r: unknown) => unknown) => {
          if (table === 'cron_heartbeats') return resolve({ data: s.beats, error: null })
          if (table === 'webhook_events') {
            const n = filters.status === 'dead' ? s.dead ?? 0 : s.failed ?? 0
            return resolve({ count: n, error: null })
          }
          return resolve({ count: s.stuck ?? 0, error: null })
        },
      }
      return b
    },
  } as unknown as SupabaseClient
}

const now = new Date('2026-12-10T08:00:00Z')
const minsAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString()
const healthyBeats = EXPECTED_JOBS.map((job) => ({
  job,
  last_run_at: minsAgo(1),
  last_ok: true,
  last_ok_at: minsAgo(1),
  last_error: null,
}))

describe('collectOpsHealth', () => {
  it('is ok when the scheduler is current and nothing is failing', async () => {
    const h = await collectOpsHealth(fakeDb({ beats: healthyBeats }), now)
    expect(h.ok).toBe(true)
    expect(h.problems).toEqual([])
    expect(h.checks.scheduler.lastRunAt).toBe(minsAgo(1))
  })

  it('flags a scheduler that never ran', async () => {
    const h = await collectOpsHealth(fakeDb({ beats: [] }), now)
    expect(h.ok).toBe(false)
    expect(h.problems).toEqual(['Scheduler has never called /api/cron'])
  })

  it('flags a scheduler that stopped', async () => {
    const beats = healthyBeats.map((b) => ({ ...b, last_run_at: minsAgo(30), last_ok_at: minsAgo(30) }))
    const h = await collectOpsHealth(fakeDb({ beats }), now)
    expect(h.problems[0]).toContain('Scheduler stopped')
  })

  it('names a job that keeps failing, with its error', async () => {
    const beats = healthyBeats.map((b) =>
      b.job === 'broadcasts'
        ? { ...b, last_ok: false, last_ok_at: minsAgo(40), last_error: 'cron not configured' }
        : b,
    )
    const h = await collectOpsHealth(fakeDb({ beats }), now)
    expect(h.problems).toEqual(['Job "broadcasts" failing: cron not configured'])
    expect(h.checks.scheduler.jobs.broadcasts.ok).toBe(false)
  })

  it('flags dead and piling-up webhook events, and stuck broadcasts', async () => {
    const h = await collectOpsHealth(
      fakeDb({ beats: healthyBeats, failed: 12, dead: 2, stuck: 1 }),
      now,
    )
    expect(h.problems).toEqual([
      '2 WhatsApp webhook event(s) gave up after retries in the last 24h',
      '12 WhatsApp webhook events are failing and waiting to retry',
      '1 broadcast(s) stuck in "sending" for over 15 minutes',
    ])
  })

  it('does not alert on a few events that are still retrying', async () => {
    const h = await collectOpsHealth(fakeDb({ beats: healthyBeats, failed: 3 }), now)
    expect(h.ok).toBe(true)
    expect(h.checks.webhookEvents.failed).toBe(3)
  })
})
