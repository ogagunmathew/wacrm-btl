// ============================================================
// Server instrumentation (fork): Sentry error tracking.
//
// Off unless SENTRY_DSN is set. See docs/fork-notes.md → Monitoring.
// ============================================================

import * as Sentry from '@sentry/nextjs'

import { SENTRY_DATA_COLLECTION, sentrySampleRate } from '@/lib/ops/sentry-options'

export function register() {
  const dsn = process.env.SENTRY_DSN
  if (!dsn) return
  if (process.env.NEXT_RUNTIME !== 'nodejs' && process.env.NEXT_RUNTIME !== 'edge') return

  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
    // Errors only by default; performance tracing is opt-in because it
    // adds overhead and Sentry quota usage on every request.
    tracesSampleRate: sentrySampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE),
    // Customer messages, phone numbers and secrets must not leave the
    // install — see sentry-options.ts.
    dataCollection: SENTRY_DATA_COLLECTION,
  })
}

// Next.js calls this for errors thrown while rendering, in route
// handlers, server actions and the proxy.
export const onRequestError = Sentry.captureRequestError
