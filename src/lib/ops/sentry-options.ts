// ============================================================
// Shared Sentry data-collection settings (fork).
//
// SDK 11's defaults collect request/response bodies, DB query data, AI
// prompts and outputs, local variables, headers, cookies and query
// strings. In this app those carry customer WhatsApp messages, phone
// numbers, AI conversations and secrets (the ops health token travels
// as ?token=), so everything is off. Stack traces, error messages and
// the tags reportError() adds are still sent.
// ============================================================

import type * as Sentry from '@sentry/nextjs'

// Not re-exported by @sentry/nextjs; derive it from init()'s options.
type DataCollection = NonNullable<NonNullable<Parameters<typeof Sentry.init>[0]>['dataCollection']>

export const SENTRY_DATA_COLLECTION: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
}

export function sentrySampleRate(raw: string | undefined): number {
  const n = Number(raw ?? 0)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0
}
