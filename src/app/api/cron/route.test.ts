import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const captureCheckIn = vi.fn<(...a: unknown[]) => string>(() => 'check-in-1')
const captureException = vi.fn()
const flush = vi.fn(async () => true)
vi.mock('@sentry/nextjs', () => ({
  captureCheckIn: (...a: unknown[]) => captureCheckIn(...a),
  captureException: (...a: unknown[]) => captureException(...a),
  flush: () => flush(),
}))

const runCronJobs = vi.fn()
vi.mock('@/lib/ops/cron-runner', () => ({ runCronJobs: (...a: unknown[]) => runCronJobs(...a) }))
vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => ({}) }))
vi.mock('@/lib/cron-auth', () => ({ refuseUnlessCron: () => null }))
vi.mock('@/app/api/automations/cron/route', () => ({ GET: vi.fn() }))
vi.mock('@/app/api/flows/cron/route', () => ({ GET: vi.fn() }))
vi.mock('@/app/api/broadcasts/cron/route', () => ({ GET: vi.fn() }))
vi.mock('@/app/api/webhook-events/cron/route', () => ({ GET: vi.fn() }))

import { GET } from './route'

const okJob = (job: string) => ({ job, ok: true, status: 200, durationMs: 5 })
const req = () => new Request('http://localhost/api/cron')

describe('GET /api/cron Sentry monitoring', () => {
  const env = { ...process.env }
  beforeEach(() => {
    captureCheckIn.mockClear()
    captureException.mockClear()
    flush.mockClear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    process.env = { ...env }
    vi.restoreAllMocks()
  })

  it('does not touch Sentry without a DSN', async () => {
    delete process.env.SENTRY_DSN
    delete process.env.NEXT_PUBLIC_SENTRY_DSN
    runCronJobs.mockResolvedValue([okJob('automations')])
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(captureCheckIn).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('checks in progress then ok when every job succeeds', async () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    runCronJobs.mockResolvedValue([okJob('automations'), okJob('flows')])
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(captureCheckIn).toHaveBeenNthCalledWith(
      1,
      { monitorSlug: 'wacrm-cron', status: 'in_progress' },
      expect.objectContaining({ schedule: { type: 'crontab', value: '* * * * *' } })
    )
    expect(captureCheckIn.mock.calls[1][0]).toMatchObject({
      checkInId: 'check-in-1',
      monitorSlug: 'wacrm-cron',
      status: 'ok',
    })
    expect(captureException).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalled()
  })

  it('reports a failing job and checks in as error', async () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    runCronJobs.mockResolvedValue([
      okJob('automations'),
      { job: 'broadcasts', ok: false, status: 500, durationMs: 9, error: 'db down' },
    ])
    const res = await GET(req())
    expect(res.status).toBe(500)
    expect(captureException).toHaveBeenCalledTimes(1)
    expect(captureException.mock.calls[0][1]).toMatchObject({
      tags: { area: 'cron.broadcasts', job: 'broadcasts', status: '500' },
    })
    expect(captureCheckIn.mock.calls[1][0]).toMatchObject({ status: 'error' })
  })

  it('checks in as error when the run throws', async () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    runCronJobs.mockRejectedValue(new Error('crash'))
    await expect(GET(req())).rejects.toThrow('crash')
    expect(captureCheckIn.mock.calls[1][0]).toMatchObject({ status: 'error' })
  })
})
