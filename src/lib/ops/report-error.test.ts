import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const captureException = vi.fn()
vi.mock('@sentry/nextjs', () => ({ captureException: (...a: unknown[]) => captureException(...a) }))

import { reportError } from './report-error'

describe('reportError', () => {
  const env = { ...process.env }
  beforeEach(() => {
    captureException.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env.SENTRY_DSN
    delete process.env.NEXT_PUBLIC_SENTRY_DSN
  })
  afterEach(() => {
    process.env = { ...env }
    vi.restoreAllMocks()
  })

  it('only logs when Sentry is not configured', () => {
    reportError('[x] failed:', new Error('boom'), { area: 'x' })
    expect(console.error).toHaveBeenCalledWith('[x] failed:', 'boom')
    expect(captureException).not.toHaveBeenCalled()
  })

  it('sends the error grouped by area, with string tags', () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    const err = new Error('boom')
    reportError('[x] failed:', err, { area: 'webhook-event.dead', tags: { attempt: 5, skip: undefined, none: null } })
    expect(captureException).toHaveBeenCalledWith(err, {
      level: 'error',
      tags: { area: 'webhook-event.dead', attempt: '5' },
      extra: { message: '[x] failed:' },
      fingerprint: ['webhook-event.dead'],
    })
  })

  it('wraps non-Error values and honours the warning level', () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    reportError('[x] attempt failed:', '2 messages not stored', { area: 'a', level: 'warning' })
    expect(console.warn).toHaveBeenCalledWith('[x] attempt failed:', '2 messages not stored')
    const [exception, hint] = captureException.mock.calls[0]
    expect(exception).toBeInstanceOf(Error)
    expect((exception as Error).message).toBe('[x] attempt failed: 2 messages not stored')
    expect(hint.level).toBe('warning')
  })

  it('never throws when Sentry does', () => {
    process.env.SENTRY_DSN = 'https://k@o0.ingest.sentry.io/1'
    captureException.mockImplementation(() => {
      throw new Error('sentry down')
    })
    expect(() => reportError('m', new Error('e'), { area: 'a' })).not.toThrow()
  })
})
