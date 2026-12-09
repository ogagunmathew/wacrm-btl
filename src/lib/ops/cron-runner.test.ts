import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import { runCronJobs } from './cron-runner'

function fakeDb() {
  const upserts: Record<string, unknown>[][] = []
  const db = {
    from: () => ({
      upsert: async (rows: Record<string, unknown>[]) => {
        upserts.push(rows)
        return { error: null }
      },
    }),
  } as unknown as SupabaseClient
  return { db, upserts }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('runCronJobs', () => {
  const at = new Date('2026-12-10T08:00:00Z')

  it('runs every job and reports each outcome', async () => {
    const { db } = fakeDb()
    const results = await runCronJobs(
      db,
      [
        { name: 'a', run: async () => json({ processed: 2 }) },
        { name: 'b', run: async () => json({ error: 'cron not configured' }, 503) },
        {
          name: 'c',
          run: async () => {
            throw new Error('boom')
          },
        },
      ],
      () => at,
    )
    expect(results.map((r) => [r.job, r.ok, r.status, r.error])).toEqual([
      ['a', true, 200, undefined],
      ['b', false, 503, 'cron not configured'],
      ['c', false, null, 'boom'],
    ])
    expect(results[0].body).toEqual({ processed: 2 })
  })

  it('records heartbeats, advancing last_ok_at only on success', async () => {
    const { db, upserts } = fakeDb()
    await runCronJobs(
      db,
      [
        { name: 'good', run: async () => json({}) },
        { name: 'bad', run: async () => json({ error: 'nope' }, 500) },
      ],
      () => at,
    )
    const rows = upserts.flat()
    const good = rows.find((r) => r.job === 'good')!
    const bad = rows.find((r) => r.job === 'bad')!
    expect(good).toMatchObject({ last_ok: true, last_ok_at: at.toISOString(), last_error: null })
    expect(bad).toMatchObject({ last_ok: false, last_status: 500, last_error: 'nope' })
    expect(bad).not.toHaveProperty('last_ok_at')
  })
})
