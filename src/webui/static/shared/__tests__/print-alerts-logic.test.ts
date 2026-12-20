/**
 * @fileoverview Tests for the print alert thread logic behind the alert banner.
 */

import { describe, expect, it } from '@jest/globals';
import { autoPauseMinutesLeft, newestOpenThread, type PrintAlert } from '../print-alerts-logic';

function alert(partial: Partial<PrintAlert> & { alertId: number }): PrintAlert {
  return {
    t: '2026-12-21T10:00:00.000Z',
    captureId: 'c1',
    source: 'detector',
    level: 'warning',
    seq: null,
    score: null,
    text: '',
    recommend: 'none',
    replyTo: null,
    response: null,
    ...partial,
  };
}

describe('newestOpenThread', () => {
  it('shows the c5-print-ops review instead of the detector text', () => {
    const thread = newestOpenThread([
      alert({ alertId: 1, level: 'failure', seq: 40, text: 'spaghetti 0.8' }),
      alert({
        alertId: 2,
        source: 'c5-print-ops',
        replyTo: 1,
        text: 'Tower fell',
        recommend: 'cancel',
        seq: 41,
      }),
    ]);
    expect(thread?.root.alertId).toBe(1);
    expect(thread?.shown.text).toBe('Tower fell');
    expect(thread?.level).toBe('failure');
    expect(thread?.seq).toBe(41);
  });

  it('skips answered threads and picks the newest open one', () => {
    const answered = { response: 'dismissed-ok' as const, t: '2026-12-21T10:01:00.000Z' };
    expect(newestOpenThread([alert({ alertId: 1, response: answered })])).toBeNull();
    const thread = newestOpenThread([
      alert({ alertId: 1 }),
      alert({ alertId: 2, level: 'watch' }),
      alert({ alertId: 3, replyTo: 2, source: 'c5-print-ops', response: answered }),
    ]);
    expect(thread?.root.alertId).toBe(1);
  });
});

describe('autoPauseMinutesLeft', () => {
  const start = Date.parse('2026-12-21T10:00:00.000Z');
  const at = '2026-12-21T10:10:00.000Z';

  it('counts down to the earliest auto-pause time of the thread', () => {
    const thread = newestOpenThread([alert({ alertId: 1, level: 'failure', autoPauseAt: at })]);
    expect(thread && autoPauseMinutesLeft(thread, start + 3 * 60_000 + 1)).toBe(7);
    expect(thread && autoPauseMinutesLeft(thread, start + 11 * 60_000)).toBe(0);
  });

  it('has no countdown without a planned pause or after the server paused', () => {
    const warning = newestOpenThread([alert({ alertId: 1 })]);
    expect(warning && autoPauseMinutesLeft(warning, start)).toBeNull();
    const paused = newestOpenThread([
      alert({ alertId: 1, level: 'failure', autoPauseAt: at }),
      alert({ alertId: 2, source: 'auto-pause', level: 'failure', replyTo: 1 }),
    ]);
    expect(paused && autoPauseMinutesLeft(paused, start)).toBeNull();
  });
});
