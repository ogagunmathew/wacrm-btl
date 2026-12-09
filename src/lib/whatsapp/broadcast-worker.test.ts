import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const claim = vi.fn();
const release = vi.fn();
const planResume = vi.fn();
const markSending = vi.fn();
const deliver = vi.fn();
const finalize = vi.fn();

vi.mock('@/lib/whatsapp/broadcast-resume', () => ({
  claimBroadcastDelivery: (...a: unknown[]) => claim(...a),
  releaseBroadcastDelivery: (...a: unknown[]) => release(...a),
  planBroadcastResume: (...a: unknown[]) => planResume(...a),
  markBroadcastSending: (...a: unknown[]) => markSending(...a),
}));

vi.mock('@/lib/whatsapp/broadcast-core', async () => {
  class BroadcastError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return {
    BroadcastError,
    deliverBroadcast: (...a: unknown[]) => deliver(...a),
    finalizeBroadcastStatus: (...a: unknown[]) => finalize(...a),
  };
});

import { BroadcastError } from './broadcast-core';
import {
  AUTO_DRAIN_MAX_IDLE_MS,
  drainServerBroadcasts,
  runBroadcastPass,
} from './broadcast-worker';

const db = {} as SupabaseClient;

function planned(n: number) {
  return { plan: { planned: Array.from({ length: n }) }, remaining: 0, unsendable: 0 };
}

beforeEach(() => {
  for (const f of [claim, release, planResume, markSending, deliver, finalize]) f.mockReset();
  claim.mockResolvedValue(true);
});

describe('runBroadcastPass', () => {
  it('backs off when another pass holds the claim', async () => {
    claim.mockResolvedValue(false);
    expect(await runBroadcastPass(db, 'a', 'b')).toEqual({ status: 'busy' });
    expect(planResume).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('plans pending recipients only and passes the deadline through', async () => {
    planResume.mockResolvedValue(planned(3));
    deliver.mockResolvedValue({ attempted: 3, stoppedEarly: false });

    const out = await runBroadcastPass(db, 'acct', 'bc', { deadline: 123 });

    expect(planResume).toHaveBeenCalledWith(db, 'acct', 'bc', 'pending');
    expect(deliver.mock.calls[0][2]).toEqual({ deadline: 123 });
    expect(out).toEqual({ status: 'delivered', attempted: 3, remaining: 0 });
    expect(release).toHaveBeenCalledWith(db, 'bc');
  });

  it('counts recipients the deadline skipped as remaining', async () => {
    planResume.mockResolvedValue({ ...planned(10), remaining: 40 });
    deliver.mockResolvedValue({ attempted: 4, stoppedEarly: true });

    const out = await runBroadcastPass(db, 'acct', 'bc');
    expect(out).toEqual({ status: 'delivered', attempted: 4, remaining: 46 });
  });

  it('settles a broadcast with nothing left to send', async () => {
    planResume.mockRejectedValue(
      new BroadcastError('nothing_to_resume', 'nothing', 400),
    );
    expect(await runBroadcastPass(db, 'acct', 'bc')).toEqual({ status: 'done' });
    expect(finalize).toHaveBeenCalledWith(db, 'bc');
    expect(release).toHaveBeenCalled();
  });

  it('reports a configuration problem without sending', async () => {
    planResume.mockRejectedValue(
      new BroadcastError('whatsapp_not_configured', 'not configured', 400),
    );
    const out = await runBroadcastPass(db, 'acct', 'bc');
    expect(out).toMatchObject({ status: 'error', code: 'whatsapp_not_configured' });
    expect(deliver).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it('releases the claim even when delivery throws', async () => {
    planResume.mockResolvedValue(planned(1));
    deliver.mockRejectedValue(new Error('boom'));
    await expect(runBroadcastPass(db, 'acct', 'bc')).rejects.toThrow('boom');
    expect(release).toHaveBeenCalledWith(db, 'bc');
  });
});

interface Query {
  table?: string;
  eq: Record<string, unknown>;
  gt: Record<string, unknown>;
  limit?: number;
}

function scanDb(rows: { id: string; account_id: string }[], q: Query): SupabaseClient {
  return {
    from(table: string) {
      q.table = table;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (c: string, v: unknown) => ((q.eq[c] = v), b),
        gt: (c: string, v: unknown) => ((q.gt[c] = v), b),
        order: () => b,
        limit: async (n: number) => {
          q.limit = n;
          return { data: rows, error: null };
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('drainServerBroadcasts', () => {
  const now = new Date('2026-12-09T12:00:00Z');

  it('only scans recent, in-flight, server-delivered broadcasts', async () => {
    const q: Query = { eq: {}, gt: {} };
    await drainServerBroadcasts(scanDb([], q), {
      deadline: Date.now() + 60_000,
      now,
    });
    expect(q.table).toBe('broadcasts');
    expect(q.eq).toEqual({ status: 'sending', server_delivery: true });
    expect(q.gt.updated_at).toBe(
      new Date(now.getTime() - AUTO_DRAIN_MAX_IDLE_MS).toISOString(),
    );
  });

  it('runs a pass per broadcast and tallies the outcomes', async () => {
    planResume
      .mockResolvedValueOnce(planned(2))
      .mockRejectedValueOnce(new BroadcastError('nothing_to_resume', 'x', 400))
      .mockRejectedValueOnce(new BroadcastError('template_malformed', 'x', 500));
    deliver.mockResolvedValue({ attempted: 2, stoppedEarly: false });
    claim
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const rows = ['b1', 'b2', 'b3', 'b4'].map((id) => ({ id, account_id: 'acct' }));
    const summary = await drainServerBroadcasts(scanDb(rows, { eq: {}, gt: {} }), {
      deadline: Date.now() + 60_000,
      now,
    });

    expect(summary).toEqual({
      considered: 4,
      delivered: 1,
      attempted: 2,
      busy: 1,
      done: 1,
      errors: 1,
    });
  });

  it('starts no pass once the deadline has passed', async () => {
    const rows = [{ id: 'b1', account_id: 'acct' }];
    const summary = await drainServerBroadcasts(scanDb(rows, { eq: {}, gt: {} }), {
      deadline: Date.now() - 1,
      now,
    });
    expect(summary.considered).toBe(0);
    expect(claim).not.toHaveBeenCalled();
  });

  it('keeps going when one pass throws', async () => {
    planResume.mockResolvedValue(planned(1));
    deliver
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ attempted: 1, stoppedEarly: false });
    const rows = ['b1', 'b2'].map((id) => ({ id, account_id: 'acct' }));
    const summary = await drainServerBroadcasts(scanDb(rows, { eq: {}, gt: {} }), {
      deadline: Date.now() + 60_000,
      now,
    });
    expect(summary).toMatchObject({ errors: 1, delivered: 1 });
  });
});
