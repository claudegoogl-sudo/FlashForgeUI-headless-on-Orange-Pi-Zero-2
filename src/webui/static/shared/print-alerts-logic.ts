/**
 * @fileoverview Print alert threads (CONTRACT.md section 6): which alert the banner shows.
 *
 * A thread is a root alert (replyTo null) plus the alerts that reply to it: a c5-print-ops
 * review replaces the detector text, an auto-pause alert reports that the server paused.
 * A thread is open until any of its alerts has a user response. Pure, so it is unit tested.
 */

export type AlertLevel = 'watch' | 'warning' | 'failure';
export type AlertSource = 'detector' | 'c5-print-ops' | 'auto-pause';
export type AlertResponse = 'paused' | 'cancelled' | 'dismissed-ok';

export interface PrintAlert {
  alertId: number;
  t: string;
  captureId: string;
  source: AlertSource;
  level: AlertLevel;
  seq: number | null;
  score: number | null;
  text: string;
  recommend: 'none' | 'pause' | 'cancel';
  replyTo: number | null;
  response: { response: AlertResponse; t: string } | null;
  /** When the server will pause on its own if nobody answers (CONTRACT.md 6b), else null. */
  autoPauseAt?: string | null;
}

export interface AlertThread {
  root: PrintAlert;
  /** The alert whose text and recommendation are shown: the newest review, else the root. */
  shown: PrintAlert;
  level: AlertLevel;
  /** The newest frame any alert of the thread points at. */
  seq: number | null;
  autoPaused: boolean;
  /** Earliest auto-pause time (ms) of the thread, if the server plans one. */
  autoPauseAt: number | null;
}

const LEVEL_RANK: Record<AlertLevel, number> = { watch: 0, warning: 1, failure: 2 };

/** The newest thread that nobody has answered yet, or null. */
export function newestOpenThread(alerts: readonly PrintAlert[]): AlertThread | null {
  const threads = new Map<number, PrintAlert[]>();
  for (const alert of alerts) {
    const rootId = alert.replyTo ?? alert.alertId;
    const list = threads.get(rootId) ?? [];
    list.push(alert);
    threads.set(rootId, list);
  }

  let best: { thread: AlertThread; newest: number } | null = null;
  for (const [rootId, list] of threads) {
    const root = list.find((a) => a.alertId === rootId);
    if (!root || list.some((a) => a.response !== null)) continue;
    const sorted = [...list].sort((a, b) => a.alertId - b.alertId);
    const reviews = sorted.filter((a) => a !== root && a.source !== 'detector');
    const shown = reviews[reviews.length - 1] ?? root;
    const level = sorted.reduce<AlertLevel>(
      (max, a) => (LEVEL_RANK[a.level] > LEVEL_RANK[max] ? a.level : max),
      'watch'
    );
    const seqs = sorted.map((a) => a.seq).filter((s): s is number => s !== null);
    const pauseTimes = sorted
      .map((a) => (a.autoPauseAt ? Date.parse(a.autoPauseAt) : Number.NaN))
      .filter((t) => !Number.isNaN(t));
    const thread: AlertThread = {
      root,
      shown,
      level,
      seq: seqs.length > 0 ? Math.max(...seqs) : null,
      autoPaused: sorted.some((a) => a.source === 'auto-pause'),
      autoPauseAt: pauseTimes.length > 0 ? Math.min(...pauseTimes) : null,
    };
    const newest = sorted[sorted.length - 1].alertId;
    if (!best || newest > best.newest) best = { thread, newest };
  }
  return best?.thread ?? null;
}

/** Whole minutes left before the server pauses on its own, or null when it will not. */
export function autoPauseMinutesLeft(thread: AlertThread, now: number): number | null {
  if (thread.autoPaused || thread.autoPauseAt === null) return null;
  return Math.max(0, Math.ceil((thread.autoPauseAt - now) / 60_000));
}
