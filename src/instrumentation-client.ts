// ============================================================
// Browser instrumentation (fork): Sentry error tracking.
//
// Off unless NEXT_PUBLIC_SENTRY_DSN is set at build time.
// ============================================================

import * as Sentry from '@sentry/nextjs'

import { SENTRY_DATA_COLLECTION, sentrySampleRate } from '@/lib/ops/sentry-options'

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
    tracesSampleRate: sentrySampleRate(process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE),
    dataCollection: SENTRY_DATA_COLLECTION,
    // Session replay is not enabled: it would record customer chats.
  })
}

export function onRouterTransitionStart(url: string, navigationType: string) {
  if (dsn) Sentry.captureRouterTransitionStart(url, navigationType)
}
