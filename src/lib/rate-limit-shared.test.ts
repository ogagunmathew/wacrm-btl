import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ rpc: (...a: unknown[]) => rpc(...a) }),
}));

import { __resetRateLimitForTests } from './rate-limit';
import {
  __resetSharedRateLimitWarningForTests,
  checkRateLimitShared,
} from './rate-limit-shared';

const OPTS = { limit: 2, windowMs: 60_000 };

beforeEach(() => {
  rpc.mockReset();
  __resetRateLimitForTests();
  __resetSharedRateLimitWarningForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe('checkRateLimitShared', () => {
  it('uses the in-memory limiter unless the postgres backend is selected', async () => {
    vi.stubEnv('RATE_LIMIT_BACKEND', '');
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(true);
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(true);
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('counts hits in Postgres when selected', async () => {
    vi.stubEnv('RATE_LIMIT_BACKEND', 'postgres');
    const reset = '2026-12-09T12:01:00.000Z';
    rpc
      .mockResolvedValueOnce({ data: [{ hits: 2, reset_at: reset }], error: null })
      .mockResolvedValueOnce({ data: [{ hits: 3, reset_at: reset }], error: null });

    const ok = await checkRateLimitShared('apikey:1', OPTS);
    expect(rpc).toHaveBeenCalledWith('rate_limit_hit', { p_key: 'apikey:1', p_window_ms: 60_000 });
    expect(ok).toEqual({ success: true, remaining: 0, reset: Date.parse(reset), limit: 2 });

    const over = await checkRateLimitShared('apikey:1', OPTS);
    expect(over).toMatchObject({ success: false, remaining: 0 });
  });

  it('falls back to in-memory limits when the database call fails', async () => {
    vi.stubEnv('RATE_LIMIT_BACKEND', 'postgres');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    rpc.mockResolvedValue({ data: null, error: { message: 'function does not exist' } });

    expect((await checkRateLimitShared('k', OPTS)).success).toBe(true);
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(true);
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(false);
    expect(errors).toHaveBeenCalledTimes(1); // warns once, not per request
    errors.mockRestore();
  });

  it('falls back when the client throws', async () => {
    vi.stubEnv('RATE_LIMIT_BACKEND', 'postgres');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rpc.mockRejectedValue(new Error('fetch failed'));
    expect((await checkRateLimitShared('k', OPTS)).success).toBe(true);
  });
});
