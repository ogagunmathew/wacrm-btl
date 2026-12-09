-- ============================================================
-- 900_invite_only_signup.sql  (fork-only migration)
--
-- Fork migrations are numbered from 900 so they never collide with
-- upstream's 0xx files. See docs/fork-notes.md.
--
-- Closes public signup. The signup page calls Supabase Auth directly
-- with the public anon key, so hiding the form is not enough — the
-- check has to run in the database. A BEFORE INSERT trigger on
-- auth.users refuses a new user unless one of these holds:
--
--   1. app_settings.signup_mode = 'open'
--   2. no user exists yet (a fresh install can still create its owner)
--   3. the signup carries a valid invite token in its user metadata
--      (`invite_token`): an account_invitations row whose token_hash
--      matches, not yet accepted, not expired
--
-- Refused signups abort the insert; Supabase Auth reports it to the
-- client as "Database error saving new user", which the signup page
-- maps to an invite-only message.
--
-- To reopen signup (or to add a user from the Supabase dashboard,
-- which goes through the same trigger):
--   UPDATE public.app_settings SET signup_mode = 'open';
-- and set it back to 'invite_only' afterwards.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.app_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  signup_mode TEXT NOT NULL DEFAULT 'invite_only'
    CHECK (signup_mode IN ('open', 'invite_only')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.app_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

-- Install-wide setting: only the service role and SQL editor touch it.
-- RLS on with no policies, and the default grants from 064 revoked.
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_settings FROM anon, authenticated;

-- ------------------------------------------------------------
-- signup_allowed(invite_token) — the single rule, used by the trigger.
-- Internal: not callable through the API.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.signup_allowed(p_invite_token TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode TEXT;
BEGIN
  SELECT signup_mode INTO v_mode FROM public.app_settings WHERE id;
  IF v_mode IS NULL OR v_mode = 'open' THEN
    RETURN TRUE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM auth.users) THEN
    RETURN TRUE;
  END IF;

  IF p_invite_token IS NULL OR p_invite_token = '' THEN
    RETURN FALSE;
  END IF;

  -- Same hash as hashInviteToken() in src/lib/auth/invitations.ts:
  -- hex-encoded SHA-256 of the UTF-8 token.
  RETURN EXISTS (
    SELECT 1
    FROM public.account_invitations
    WHERE token_hash = encode(sha256(convert_to(p_invite_token, 'UTF8')), 'hex')
      AND accepted_at IS NULL
      AND expires_at > NOW()
  );
END;
$$;

ALTER FUNCTION public.signup_allowed(TEXT) OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public.signup_allowed(TEXT) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- public_signup_open() — lets the signup page say "invite only" up
-- front instead of failing after the form is filled in. Reveals only
-- what a failed signup would reveal anyway.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.public_signup_open()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.signup_allowed(NULL);
$$;

ALTER FUNCTION public.public_signup_open() OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public.public_signup_open() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.public_signup_open() TO anon, authenticated;

-- ------------------------------------------------------------
-- The gate itself. BEFORE INSERT, so a refusal aborts the user row —
-- unlike handle_new_user (AFTER INSERT), which swallows its errors.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_signup_mode()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.signup_allowed(NEW.raw_user_meta_data->>'invite_token') THEN
    RAISE EXCEPTION 'signup is invite-only on this install'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_signup_mode() OWNER TO postgres;
REVOKE EXECUTE ON FUNCTION public.enforce_signup_mode() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS enforce_signup_mode ON auth.users;
CREATE TRIGGER enforce_signup_mode
  BEFORE INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.enforce_signup_mode();
