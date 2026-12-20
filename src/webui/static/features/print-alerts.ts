/**
 * @fileoverview Print alert banner on the Print screen and the auto-pause setting (CONTRACT.md 6, 6b).
 *
 * While a job runs the browser reads the alerts of the current capture every 10 s and shows the
 * newest unanswered one: level, text (a c5-print-ops review replaces the detector text), the
 * photo, the recommendation, and Pause / Looks fine / Cancel print. With auto-pause on, the
 * banner counts down to the pause the server will make. The setting lives in Settings.
 */

import type { PrinterStatus } from '../app.js';
import { state } from '../core/AppState.js';
import { apiRequestWithMetadata, onStatusUpdate } from '../core/Transport.js';
import { $, confirmAction } from '../shared/dom.js';
import {
  type AlertResponse,
  type AlertThread,
  autoPauseMinutesLeft,
  newestOpenThread,
  type PrintAlert,
} from '../shared/print-alerts-logic.js';
import {
  type CaptureFrame,
  fetchCurrentCapture,
  formatClock,
  loadFrameImage,
} from '../shared/print-capture.js';
import { openReportDialog } from './failure-report.js';
import { sendPrinterCommand } from './job-control.js';

interface AlertsResponse {
  success?: boolean;
  captureId?: string | null;
  alerts?: PrintAlert[];
}

interface AlertSettings {
  autoPause: boolean;
  autoPauseAfterMin: number;
}

const POLL_MS = 10_000;
const LEVEL_WORDS = { watch: 'Watch', warning: 'Possible problem', failure: 'Likely failure' };
const RECOMMEND_WORDS = {
  none: 'Recommendation: keep printing and watch.',
  pause: 'Recommendation: pause.',
  cancel: 'Recommendation: cancel the print.',
};

let printerState = '';
let alerts: PrintAlert[] = [];
let captureId: string | null = null;
let frames: CaptureFrame[] = [];
let settings: AlertSettings = { autoPause: false, autoPauseAfterMin: 10 };
let pollTimer: number | null = null;
let thread: AlertThread | null = null;
let busy = false;

function canSend(): boolean {
  return !(state.authRequired && !state.authToken);
}

function jobRunning(): boolean {
  return printerState === 'Printing' || printerState === 'Paused' || printerState === 'Pausing';
}

async function poll(): Promise<void> {
  if (!canSend() || !jobRunning()) return;
  try {
    const result = await apiRequestWithMetadata<AlertsResponse>('/api/print-alerts?since=0');
    if (!result.ok) return;
    alerts = result.data.alerts ?? [];
    if (result.data.captureId !== captureId) {
      captureId = result.data.captureId ?? null;
      frames = [];
    }
  } catch {
    return;
  }
  await render();
}

async function frameFor(seq: number | null): Promise<CaptureFrame | null> {
  if (seq === null || captureId === null) return null;
  let frame = frames.find((f) => f.seq === seq);
  if (!frame) {
    const current = await fetchCurrentCapture().catch(() => null);
    frames = current?.capture?.id === captureId ? current.frames : [];
    frame = frames.find((f) => f.seq === seq);
  }
  return frame ?? null;
}

function sourceLine(alert: PrintAlert): string {
  const who =
    alert.source === 'c5-print-ops'
      ? 'Print-ops review'
      : alert.source === 'auto-pause'
        ? 'WebUI server'
        : 'Detector';
  const score = alert.score === null ? '' : `, score ${alert.score.toFixed(2)}`;
  return `${who} at ${formatClock(alert.t)}${score}`;
}

async function render(): Promise<void> {
  const panel = $('print-alert-panel');
  if (!panel) return;
  thread = jobRunning() ? newestOpenThread(alerts) : null;
  panel.hidden = thread === null;
  if (!thread) return;

  const shown = thread.shown;
  panel.dataset.level = thread.level;
  const set = (id: string, text: string) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  set('print-alert-level', LEVEL_WORDS[thread.level]);
  set('print-alert-source', sourceLine(shown));
  set('print-alert-text', shown.text || 'The detector sees something unusual in the camera photo.');
  set('print-alert-recommend', thread.autoPaused ? '' : RECOMMEND_WORDS[shown.recommend]);
  renderCountdown();

  const pause = $('print-alert-pause') as HTMLButtonElement | null;
  if (pause) pause.hidden = printerState !== 'Printing';

  const button = $('print-alert-frame');
  const img = button?.querySelector('img');
  const frame = await frameFor(thread.seq);
  if (!button || !img) return;
  if (!frame || captureId === null) {
    button.hidden = true;
    return;
  }
  try {
    img.src = await loadFrameImage(captureId, frame.file);
    img.alt = `Camera photo at ${formatClock(frame.t)}`;
    button.dataset.seq = String(frame.seq);
    button.hidden = false;
  } catch {
    button.hidden = true;
  }
}

function renderCountdown(): void {
  const line = $('print-alert-countdown');
  if (!line) return;
  const minutes =
    thread && printerState === 'Printing' ? autoPauseMinutesLeft(thread, Date.now()) : null;
  line.hidden = minutes === null;
  if (minutes !== null) {
    line.textContent =
      minutes > 0 ? `Pausing in ${minutes} min unless you answer.` : 'Pausing now.';
  }
}

async function respond(response: AlertResponse): Promise<void> {
  const current = thread;
  if (!current || busy) return;
  busy = true;
  try {
    if (response === 'cancelled') {
      const ok = await confirmAction({
        title: 'Cancel this print?',
        message: `${$('current-job')?.textContent || 'The current job'} stops now and cannot be resumed.`,
        confirmLabel: 'Cancel print',
        cancelLabel: 'Keep printing',
        danger: true,
      });
      if (!ok) return;
      await sendPrinterCommand('control/cancel');
    } else if (response === 'paused') {
      await sendPrinterCommand('control/pause');
    }
    await apiRequestWithMetadata(`/api/print-alerts/${current.root.alertId}/response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response }),
    }).catch(() => undefined);
    current.root.response = { response, t: new Date().toISOString() };
    await render();
  } finally {
    busy = false;
  }
}

function schedulePolling(): void {
  if (jobRunning() && pollTimer === null) {
    void poll();
    pollTimer = window.setInterval(() => void poll(), POLL_MS);
  } else if (!jobRunning() && pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  void render();
}

// ---------------------------------------------------------------------------
// Auto-pause setting (Settings > Failure alerts)
// ---------------------------------------------------------------------------

function renderSettings(): void {
  const toggle = $('alert-autopause') as HTMLInputElement | null;
  const minutes = $('alert-autopause-min') as HTMLInputElement | null;
  if (toggle) toggle.checked = settings.autoPause;
  if (minutes && document.activeElement !== minutes) {
    minutes.value = String(settings.autoPauseAfterMin);
  }
  if (minutes) minutes.disabled = !settings.autoPause;
}

function readSettings(data: unknown): AlertSettings | null {
  const raw = (data as { settings?: unknown })?.settings ?? data;
  const value = raw as Partial<AlertSettings> | null;
  if (typeof value?.autoPause !== 'boolean' || typeof value.autoPauseAfterMin !== 'number') {
    return null;
  }
  return { autoPause: value.autoPause, autoPauseAfterMin: value.autoPauseAfterMin };
}

async function loadSettings(): Promise<void> {
  if (!canSend()) return;
  try {
    const result = await apiRequestWithMetadata<unknown>('/api/print-alerts/settings');
    const loaded = result.ok ? readSettings(result.data) : null;
    if (loaded) settings = loaded;
  } catch {
    // Keep the defaults; the section says so when saving fails.
  }
  renderSettings();
  renderCountdown();
}

async function saveSettings(): Promise<void> {
  const toggle = $('alert-autopause') as HTMLInputElement | null;
  const minutes = $('alert-autopause-min') as HTMLInputElement | null;
  const status = $('alert-settings-status');
  if (!toggle || !minutes || !status) return;
  const after = Math.round(Number(minutes.value));
  if (!Number.isFinite(after) || after < 1 || after > 60) {
    status.textContent = 'Enter 1 to 60 minutes.';
    return;
  }
  const next = { autoPause: toggle.checked, autoPauseAfterMin: after };
  try {
    const result = await apiRequestWithMetadata<unknown>('/api/print-alerts/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    if (!result.ok) throw new Error(`the server answered ${result.status}`);
    settings = readSettings(result.data) ?? next;
    status.textContent = settings.autoPause
      ? `Saved. The server pauses ${settings.autoPauseAfterMin} min after a failure alert nobody answered. It never cancels.`
      : 'Saved. Alerts only warn. The server never cancels a print on its own.';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    status.textContent = `Not saved: ${reason}.`;
  }
  renderSettings();
  renderCountdown();
}

export function setupPrintAlerts(): void {
  document.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement | null)?.closest('button');
    if (!target) return;
    switch (target.id) {
      case 'print-alert-pause':
        void respond('paused');
        break;
      case 'print-alert-cancel':
        void respond('cancelled');
        break;
      case 'print-alert-ok':
        void respond('dismissed-ok');
        break;
      case 'print-alert-frame':
        void openReportDialog(Number(target.dataset.seq));
        break;
      case 'settings-button':
        void loadSettings();
        break;
    }
  });
  $('alert-autopause')?.addEventListener('change', () => void saveSettings());
  $('alert-autopause-min')?.addEventListener('change', () => void saveSettings());

  onStatusUpdate((status: PrinterStatus) => {
    const next = status.printerState ?? '';
    if (next === printerState) return;
    const first = printerState === '';
    printerState = next;
    if (first) void loadSettings();
    schedulePolling();
  });
  window.setInterval(renderCountdown, 30_000);
}
