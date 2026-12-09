/**
 * Rate limiting that holds across instances (fork, migration 903).
 *
 * The in-memory limiter in `@/lib/rate-limit` is per process: on
 * serverless or with several Node processes each one counts only its
 * own share of traffic, so the real limit is N times the configured
 * one. With `RATE_LIMIT_BACKEND=postgres` this counts hits in a shared
 * Postgres table instead (one atomic upsert per call).
 *
 * Used only where an overrun costs something: public API keys,
 * invitation tokens (brute force), WhatsApp sends (number quality
 * rating) and AI calls (the owner's provider bill). The other limits
 * stay in memory.
 *
 * If the database call fails it falls back to the in-memory limiter —
 * a degraded limit beats refusing every request, or none.
 */
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  checkRateLimit,
  type RateLimitOptions,
  type RateLimitResult,
} from '@/lib/rate-limit';

export function sharedRateLimitEnabled(): boolean {
  return process.env.RATE_LIMIT_BACKEND === 'postgres';
}

let warnedFallback = false;

export async function checkRateLimitShared(
  key: string,
  options: RateLimitOptions,
): Promise<RateLimitResult> {
  if (!sharedRateLimitEnabled()) return checkRateLimit(key, options);

  try {
    const { data, error } = await supabaseAdmin().rpc('rate_limit_hit', {
      p_key: key,
      p_window_ms: options.windowMs,
    });
    if (error) throw new Error(error.message);
    const row = (Array.isArray(data) ? data[0] : data) as
      | { hits: number; reset_at: string }
      | undefined;
    if (!row) throw new Error('rate_limit_hit returned no row');

    const hits = Number(row.hits);
    return {
      success: hits <= options.limit,
      remaining: Math.max(0, options.limit - hits),
      reset: new Date(row.reset_at).getTime(),
      limit: options.limit,
    };
  } catch (err) {
    if (!warnedFallback) {
      warnedFallback = true;
      console.error(
        '[rate-limit] shared backend unavailable, using in-memory limits:',
        err instanceof Error ? err.message : err,
      );
    }
    return checkRateLimit(key, options);
  }
}

/** Test hook. */
export function __resetSharedRateLimitWarningForTests() {
  warnedFallback = false;
}
