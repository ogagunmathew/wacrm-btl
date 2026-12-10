# Fork notes (wacrm-btl)

This repo is a fork of [ArnasDon/wacrm](https://github.com/ArnasDon/wacrm).
This file records what the fork changes and how to operate it. Keep
fork changes in separate files where possible so upstream merges stay
clean.

## Staying in sync with upstream

`upstream` points at the original repo, with push disabled.

```bash
git fetch upstream
git merge upstream/main          # resolve conflicts, run tests
npx supabase db push --remote --include-all
```

## Migrations

Fork-only migrations are numbered from **900** (`900_*.sql`, `901_*.sql`, …)
so they never collide with upstream's `0xx` files.

Because the fork's 9xx files sort after upstream's, a new upstream
migration (say `070_*.sql`) will be "older" than the latest applied
one. Push with `--include-all` so the CLI applies it anyway.

Always pass `--remote`. Without it the CLI targets a local Docker
database.

To test migrations without touching production:

```bash
npx supabase db start    # local Postgres with every migration applied
npx supabase db stop     # when done
```

## Invite-only signup (migration 900)

New accounts need an invite link. The first user on an empty install
is always allowed, so a fresh deploy can still create its owner.

Enforced by a trigger on `auth.users`, not just the signup page. To
open signup temporarily (for example to add a user from the Supabase
dashboard, which goes through the same check), run in the SQL editor:

```sql
UPDATE public.app_settings SET signup_mode = 'open';
-- ... add the user ...
UPDATE public.app_settings SET signup_mode = 'invite_only';
```

## Scheduled jobs (required)

Automation waits, flow timeouts, broadcast delivery and webhook retries
only run when something calls the scheduler every minute. Use the
single combined endpoint:

```
GET /api/cron
Header: x-cron-secret: <AUTOMATION_CRON_SECRET>
```

It runs all four jobs in parallel (automations, flows, broadcasts,
webhook-events) and records a heartbeat for each, which
`/api/health/ops` checks. It returns `503` until
`AUTOMATION_CRON_SECRET` is set and `401` if the header doesn't match.
The individual endpoints (`/api/automations/cron`, `/api/flows/cron`,
`/api/broadcasts/cron`, `/api/webhook-events/cron`) still work, but
don't record heartbeats.

Options, depending on where the app runs:

- **Hostinger / any server with cron**:
  `* * * * * curl -fsS -H "x-cron-secret: $SECRET" https://YOUR_DOMAIN/api/cron`
- **Vercel**: Vercel Cron cannot send custom headers, so use an
  external pinger instead.
- **External pinger** (cron-job.org, Upstash QStash, EasyCron): a
  one-minute GET job with the custom header.

## Monitoring (migration 904)

`GET /api/health/ops?token=<OPS_HEALTH_TOKEN>` returns `200` when all
is well and `503` with a list of problems when:

- the scheduler hasn't called `/api/cron` for 5 minutes (or ever),
- a job hasn't succeeded for 15 minutes,
- any webhook event gave up after retries in the last 24 hours, or 10+
  are waiting to retry,
- a broadcast has been stuck in "sending" for 15 minutes.

It returns counts only, never customer data. Point a free uptime
monitor (UptimeRobot, Better Stack, Healthchecks.io) at it with a
1–5 minute interval to get email/SMS alerts. The token may also be
sent as an `x-health-token` header. Generate one with
`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.

### Error tracking with Sentry (optional)

Sentry is built in and stays off until you set `SENTRY_DSN`. Create a
free project at sentry.io (platform: Next.js), copy its DSN, and set:

| Variable | Where | Purpose |
|---|---|---|
| `SENTRY_DSN` | runtime | Server errors, background-job failures, cron monitor |
| `NEXT_PUBLIC_SENTRY_DSN` | build time | Browser errors (same DSN is fine) |
| `SENTRY_ENVIRONMENT` | runtime | Optional label, defaults to `NODE_ENV` |
| `SENTRY_TRACES_SAMPLE_RATE` | runtime | Optional performance tracing, 0–1, default 0 |
| `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | build time | Optional: upload source maps for readable stack traces |

What gets reported:

- any error thrown while rendering a page, in a route handler, server
  action or the proxy (`src/instrumentation.ts`), and crashes in the
  browser (`src/instrumentation-client.ts`, plus the
  `(dashboard)/error.tsx` and `global-error.tsx` boundaries);
- webhook events that fail (warning) or give up after retries (error),
  and events that could not be recorded;
- broadcast passes that fail in the cron;
- each scheduled job that fails in `/api/cron`;
- a **cron monitor** named `wacrm-cron`: `/api/cron` checks in on every
  run, so Sentry alerts when the scheduler stops calling it or three
  runs in a row fail. Sentry creates the monitor on the first check-in.

Failures are grouped by area (`webhook-event.dead`, `cron.broadcasts`,
…), not by message text, so one problem is one Sentry issue.

**Privacy:** request bodies, headers, cookies, query strings, database
query data, AI prompts/outputs, local variables and user details are
all switched off (`src/lib/ops/sentry-options.ts`). Customer messages
and phone numbers stay on your install; only stack traces, error
messages and ids are sent. Session replay is not enabled because it
would record customer chats. Keep it that way unless your privacy
policy covers it.

Server code reports through `reportError()` in
`src/lib/ops/report-error.ts`, which logs to the console as before and
forwards to Sentry when configured.

## Server-side broadcasts (migration 901)

Broadcasts are sent by the server, not the browser tab, so closing the
page no longer stops a campaign.

1. The wizard saves the broadcast as `draft`, inserts every recipient
   with its resolved template variables, then flips it to `sending`.
2. It asks the server to start right away
   (`POST /api/whatsapp/broadcast/{id}/resume`). Each pass sends up to
   1,000 recipients and stops a minute before the host's time limit.
3. `GET /api/broadcasts/cron` finishes whatever is left: large
   audiences, a pass cut short, a server restart.

Every pass takes the same delivery lock, so the wizard, the cron, the
public API and the Resume button can never send the same broadcast
twice at once.

Safety limits:

- Broadcasts created before migration 901 have `server_delivery =
  false` and are never sent automatically; use Resume.
- A broadcast untouched for 24 hours is skipped by the cron (for
  example if the cron was down); use Resume.
- The header image/video/document chosen in the wizard is now stored
  on the broadcast (`header_media_url`), so resumed sends use it too.

## Durable webhook events (migration 902)

Every verified WhatsApp webhook payload is saved to `webhook_events`
before Meta gets its 200, then processed. After processing, each
inbound message in the payload is checked against the `messages`
table; if any is missing, or processing threw, the event is marked
`failed` and `GET /api/webhook-events/cron` retries it after 1, 5, 15
and 60 minutes. After 5 attempts it becomes `dead` and stays in the
table (30 days) for inspection. Processed rows are deleted after 7
days, because payloads contain message text.

Re-processing is safe: an existing message is skipped, and status
updates are deduplicated.

To see problems:

```sql
SELECT received_at, status, attempts, last_error
FROM webhook_events WHERE status IN ('failed', 'dead')
ORDER BY received_at DESC;
```

**Upstream merges:** the webhook processing code moved from
`src/app/api/whatsapp/webhook/route.ts` to
`src/lib/whatsapp/webhook-processor.ts` (a route file can only export
HTTP handlers, and the retry cron needs to call it). Git won't follow
this as a rename, so when upstream changes the webhook route, port the
processing changes by hand and keep the fork's `route.ts`. The
processor is split by concern: `webhook-types.ts` (payload shapes),
`webhook-status.ts` (delivery statuses), `webhook-message-content.ts`
(content and media parsing), `webhook-contacts.ts` (contact and
conversation lookup), with the dispatch loop, reactions and
`processMessage` left in `webhook-processor.ts`.

## Shared rate limits (migration 903)

The built-in limiter counts in memory, per process. That's correct on
one server (Hostinger, a single VPS or Docker container), but on
serverless or several processes each instance only sees part of the
traffic, so limits are effectively multiplied.

Set `RATE_LIMIT_BACKEND=postgres` to count in a shared Postgres table
instead. It applies to the limits where an overrun costs something:
public API keys, invitation token lookups, message and broadcast
sends, and AI drafts / auto-replies. Other limits stay in memory. If
the database call fails, it falls back to in-memory limits and logs
once.

Leave it unset on a single-instance deploy; it adds one database call
to each of those requests.
