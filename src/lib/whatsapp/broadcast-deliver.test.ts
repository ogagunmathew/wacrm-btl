import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const sendTemplateMessage = vi.fn();
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: (...args: unknown[]) => sendTemplateMessage(...args),
}));
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }));
vi.mock('@/lib/api/v1/contacts', () => ({ findOrCreateContact: vi.fn() }));

import { deliverBroadcast, type BroadcastPlan } from './broadcast-core';

interface Write {
  table: string;
  update?: Record<string, unknown>;
}

/**
 * Records updates; every count query answers with `pending`. The first
 * `failUpdates` recipient-row updates come back with an error.
 */
function fakeDb(writes: Write[], pending = 0, failUpdates = 0): SupabaseClient {
  let failuresLeft = failUpdates;
  return {
    from(table: string) {
      const w: Write = { table };
      const b: Record<string, unknown> = {
        update: (row: Record<string, unknown>) => {
          w.update = row;
          writes.push(w);
          return b;
        },
        select: () => b,
        eq: () => b,
        in: () => b,
        then: (resolve: (r: unknown) => unknown) => {
          if (w.update && table === 'broadcast_recipients' && failuresLeft > 0) {
            failuresLeft--;
            return resolve({ data: null, error: { message: 'connection reset' } });
          }
          return resolve({ data: null, error: null, count: pending });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

function plan(n: number, extra: Partial<BroadcastPlan> = {}): BroadcastPlan {
  return {
    broadcastId: 'bc-1',
    accountId: 'acct-1',
    templateName: 'promo',
    templateLanguage: 'en_US',
    phoneNumberId: 'pn-1',
    accessToken: 'tok',
    templateRow: null,
    planned: Array.from({ length: n }, (_, i) => ({
      recipientRowId: `r${i}`,
      phone: `+1415555010${i}`,
      params: [],
    })),
    rejected: 0,
    ...extra,
  };
}

describe('deliverBroadcast', () => {
  beforeEach(() => {
    sendTemplateMessage.mockReset();
    sendTemplateMessage.mockResolvedValue({ messageId: 'wamid.1' });
  });

  it('attempts every recipient and finalises when there is no deadline', async () => {
    const writes: Write[] = [];
    const result = await deliverBroadcast(fakeDb(writes), plan(3));

    expect(result).toEqual({ attempted: 3, stoppedEarly: false });
    expect(sendTemplateMessage).toHaveBeenCalledTimes(3);
    // 3 recipient stamps + the terminal status write.
    expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(1);
  });

  it('stops between recipients at the deadline and leaves the broadcast sending', async () => {
    const writes: Write[] = [];
    let now = 1_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    sendTemplateMessage.mockImplementation(async () => {
      now += 600; // each send takes 600ms
      return { messageId: 'wamid.x' };
    });

    try {
      const result = await deliverBroadcast(fakeDb(writes), plan(5), {
        deadline: 2_000,
      });
      // Starts at 1000 and 1600; 2200 is past the deadline.
      expect(result).toEqual({ attempted: 2, stoppedEarly: true });
      expect(sendTemplateMessage).toHaveBeenCalledTimes(2);
      expect(writes.filter((w) => w.table === 'broadcasts')).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('sends the persisted header media URL with every message', async () => {
    await deliverBroadcast(
      fakeDb([]),
      plan(2, { headerMediaUrl: 'https://cdn.example/promo.jpg' }),
    );
    for (const call of sendTemplateMessage.mock.calls) {
      expect(call[0].messageParams).toEqual({
        headerMediaUrl: 'https://cdn.example/promo.jpg',
      });
    }
  });

  it('omits messageParams when no header media was chosen', async () => {
    await deliverBroadcast(fakeDb([]), plan(1, { headerMediaUrl: null }));
    expect(sendTemplateMessage.mock.calls[0][0]).not.toHaveProperty('messageParams');
  });

  it('retries a failed stamp so a sent message is not left pending', async () => {
    const writes: Write[] = [];
    const waits: number[] = [];
    await deliverBroadcast(fakeDb(writes, 0, 2), plan(1), {
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    const stamps = writes.filter((w) => w.table === 'broadcast_recipients');
    expect(stamps).toHaveLength(3);
    expect(stamps.every((w) => w.update?.status === 'sent')).toBe(true);
    expect(waits).toEqual([250, 1000]);
  });

  it('gives up after the last retry and keeps going', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writes: Write[] = [];
    const result = await deliverBroadcast(fakeDb(writes, 0, 4), plan(2), {
      sleep: async () => {},
    });
    expect(result.attempted).toBe(2);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('may be sent again'));
    errors.mockRestore();
  });
});
