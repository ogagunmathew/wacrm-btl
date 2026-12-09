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

Automation waits, scheduled steps, flow timeouts and broadcast
delivery only run reliably when something calls these endpoints every
minute:

```
GET /api/automations/cron
GET /api/flows/cron
GET /api/broadcasts/cron
Header: x-cron-secret: <AUTOMATION_CRON_SECRET>
```

Both return `503` until `AUTOMATION_CRON_SECRET` is set in the
environment, and `401` if the header doesn't match.

Options, depending on where the app runs:

- **Hostinger / any server with cron**: a crontab entry per endpoint,
  e.g.
  `* * * * * curl -fsS -H "x-cron-secret: $SECRET" https://YOUR_DOMAIN/api/automations/cron`
  (repeat for the other two)
- **Vercel**: Vercel Cron cannot send custom headers, so use an
  external pinger instead.
- **External pinger** (cron-job.org, Upstash QStash, EasyCron): a
  one-minute GET job with the custom header.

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
