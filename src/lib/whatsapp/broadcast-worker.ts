// ============================================================
// Server-side broadcast worker (fork, migration 901).
//
// Delivery used to run in the browser tab that created the campaign,
// so closing the tab stopped it. Now the server owns it:
//
//   runBroadcastPass()       — claim one broadcast, send a capped,
//                              deadline-bounded slice of its pending
//                              recipients, release the claim.
//   drainServerBroadcasts()  — what the cron calls: run passes over
//                              every in-flight server-delivered
//                              broadcast until the deadline.
//
// Both reuse the resume machinery (claim / plan / deliver / finalize)
// rather than adding another fan-out loop, so the per-recipient
// stamping, phone-variant retry and trigger-owned counts stay in one
// place.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  BroadcastError,
  deliverBroadcast,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import {
  claimBroadcastDelivery,
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';
import { reportError } from '@/lib/ops/report-error';

/**
 * A server-delivered broadcast untouched for this long is left alone
 * by the cron. Each pass bumps `updated_at`, so an active campaign of
 * any size stays inside the window; one stalled longer than this (cron
 * down for a day, WhatsApp disconnected) waits for a manual Resume
 * instead of suddenly messaging people a day late.
 */
export const AUTO_DRAIN_MAX_IDLE_MS = 24 * 60 * 60 * 1000;

/** Broadcasts considered per cron run. */
export const DRAIN_MAX_BROADCASTS = 20;

export type PassOutcome =
  /** Another pass (or a legacy browser tab) holds the claim. */
  | { status: 'busy' }
  /** Nothing pending; the broadcast was settled to its final status. */
  | { status: 'done' }
  | { status: 'delivered'; attempted: number; remaining: number }
  /** Planning failed for a reason a retry won't fix by itself. */
  | { status: 'error'; code: string; message: string };

export interface PassOptions {
  /** Epoch ms; no new recipient is started after it. */
  deadline?: number;
}

/**
 * Run one delivery pass for a broadcast. Safe to call concurrently
 * from anywhere — the claim is one conditional UPDATE, so exactly one
 * caller sends and the rest get `busy`.
 */
export async function runBroadcastPass(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string,
  options: PassOptions = {}
): Promise<PassOutcome> {
  if (!(await claimBroadcastDelivery(db, accountId, broadcastId))) {
    return { status: 'busy' };
  }

  try {
    let resume;
    try {
      resume = await planBroadcastResume(db, accountId, broadcastId, 'pending');
    } catch (err) {
      if (err instanceof BroadcastError) {
        if (err.code === 'nothing_to_resume') {
          await finalizeBroadcastStatus(db, broadcastId);
          return { status: 'done' };
        }
        return { status: 'error', code: err.code, message: err.message };
      }
      throw err;
    }

    await markBroadcastSending(db, broadcastId);
    const result = await deliverBroadcast(db, resume.plan, {
      deadline: options.deadline,
    });

    return {
      status: 'delivered',
      attempted: result.attempted,
      remaining:
        resume.remaining + (resume.plan.planned.length - result.attempted),
    };
  } finally {
    await releaseBroadcastDelivery(db, broadcastId);
  }
}

export interface DrainSummary {
  considered: number;
  delivered: number;
  attempted: number;
  busy: number;
  done: number;
  errors: number;
}

/**
 * Drain in-flight server-delivered broadcasts, oldest-touched first.
 * Each pass bumps `updated_at`, so several large campaigns take turns
 * across cron runs instead of the first one starving the rest.
 */
export async function drainServerBroadcasts(
  db: SupabaseClient,
  options: { deadline: number; now?: Date }
): Promise<DrainSummary> {
  const now = options.now ?? new Date();
  const idleCutoff = new Date(now.getTime() - AUTO_DRAIN_MAX_IDLE_MS).toISOString();

  const summary: DrainSummary = {
    considered: 0,
    delivered: 0,
    attempted: 0,
    busy: 0,
    done: 0,
    errors: 0,
  };

  const { data, error } = await db
    .from('broadcasts')
    .select('id, account_id')
    .eq('status', 'sending')
    .eq('server_delivery', true)
    .gt('updated_at', idleCutoff)
    .order('updated_at', { ascending: true })
    .limit(DRAIN_MAX_BROADCASTS);

  if (error) {
    console.error('[broadcast-worker] scan failed:', error.message);
    throw new Error(error.message);
  }

  for (const row of (data ?? []) as { id: string; account_id: string }[]) {
    if (Date.now() >= options.deadline) break;
    summary.considered++;
    try {
      const outcome = await runBroadcastPass(db, row.account_id, row.id, {
        deadline: options.deadline,
      });
      if (outcome.status === 'busy') summary.busy++;
      else if (outcome.status === 'done') summary.done++;
      else if (outcome.status === 'error') {
        summary.errors++;
        reportError(`[broadcast-worker] broadcast ${row.id} not sendable:`, `${outcome.code} — ${outcome.message}`, {
          area: 'broadcast.not-sendable',
          tags: { broadcast_id: row.id, account_id: row.account_id, code: outcome.code },
        });
      } else {
        summary.delivered++;
        summary.attempted += outcome.attempted;
      }
    } catch (err) {
      summary.errors++;
      reportError(`[broadcast-worker] pass for ${row.id} threw:`, err, {
        area: 'broadcast.pass-threw',
        tags: { broadcast_id: row.id, account_id: row.account_id },
      });
    }
  }

  return summary;
}
