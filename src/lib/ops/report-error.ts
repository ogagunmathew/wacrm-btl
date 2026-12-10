// ============================================================
// Error reporting (fork).
//
// reportError() logs to the console exactly as before and, when Sentry
// is configured (SENTRY_DSN), also sends the error to Sentry. Without a
// DSN the Sentry calls are no-ops, so this is safe to call anywhere on
// the server.
//
// `area` groups related failures into one Sentry issue (via the
// fingerprint) instead of one issue per message text — webhook failure
// messages include event ids, which would otherwise split them.
// ============================================================

import * as Sentry from '@sentry/nextjs'

export type ReportLevel = 'error' | 'warning'

export interface ReportOptions {
  /** Stable grouping key, e.g. 'webhook-event.dead'. */
  area: string
  level?: ReportLevel
  /** Searchable tags (short values: ids, job names, statuses). */
  tags?: Record<string, string | number | boolean | null | undefined>
  /** Extra context shown on the Sentry event. Never put message bodies
   *  or customer details here. */
  extra?: Record<string, unknown>
}

export function sentryEnabled(): boolean {
  return Boolean(process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN)
}

export function reportError(message: string, error: unknown, options: ReportOptions): void {
  const level = options.level ?? 'error'
  const detail = error instanceof Error ? error.message : error
  if (level === 'warning') console.warn(message, detail ?? '')
  else console.error(message, detail ?? '')

  if (!sentryEnabled()) return
  try {
    const exception =
      error instanceof Error ? error : new Error(error ? `${message} ${String(error)}` : message)
    const tags: Record<string, string> = { area: options.area }
    for (const [k, v] of Object.entries(options.tags ?? {})) {
      if (v !== undefined && v !== null) tags[k] = String(v)
    }
    Sentry.captureException(exception, {
      level,
      tags,
      extra: { message, ...options.extra },
      fingerprint: [options.area],
    })
  } catch {
    // Reporting must never break the caller.
  }
}
