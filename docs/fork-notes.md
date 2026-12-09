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

Automation waits, scheduled steps and flow timeouts only run when
something calls these endpoints every minute:

```
GET /api/automations/cron
GET /api/flows/cron
Header: x-cron-secret: <AUTOMATION_CRON_SECRET>
```

Both return `503` until `AUTOMATION_CRON_SECRET` is set in the
environment, and `401` if the header doesn't match.

Options, depending on where the app runs:

- **Hostinger / any server with cron**: a crontab entry per endpoint,
  e.g.
  `* * * * * curl -fsS -H "x-cron-secret: $SECRET" https://YOUR_DOMAIN/api/automations/cron`
- **Vercel**: Vercel Cron cannot send custom headers, so use an
  external pinger instead.
- **External pinger** (cron-job.org, Upstash QStash, EasyCron): a
  one-minute GET job with the custom header.
