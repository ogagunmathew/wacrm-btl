/**
 * Recognises the error Supabase Auth returns when the
 * `enforce_signup_mode` trigger (migration 900) refuses a signup.
 *
 * GoTrue does not pass the trigger's message through — any exception
 * raised while inserting into auth.users surfaces to the client as the
 * generic "Database error saving new user". On an invite-only install
 * that is by far the likeliest cause, so the signup page shows the
 * invite-only explanation instead of the raw text.
 */
export function isInviteOnlyRefusal(message: string | null | undefined): boolean {
  if (!message) return false;
  return /database error saving new user/i.test(message);
}
