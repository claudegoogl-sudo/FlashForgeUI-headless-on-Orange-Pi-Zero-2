/**
 * @fileoverview Report failure: the button in the job panel and its dialog (CONTRACT.md section 2).
 *
 * The button shows while the server holds a print capture (a running print, or one that ended
 * less than 24 h ago). The dialog takes quick picks, free text, an optional "it started around
 * here" photo chosen with a scrubber over the captured photos, and what to do with the print.
 * Photos load one at a time (plus the two neighbours); nothing is preloaded.
 */

import type { PrinterStatus } from '../app.js';
import { state } from '../core/AppState.js';
import { apiRequest, apiRequestWithMetadata, onStatusUpdate } from '../core/Transport.js';
import { $, confirmAction } from '../shared/dom.js';
import {
  type CaptureFrame,
  type CaptureInfo,
  fetchCurrentCapture,
  formatClock,
  frameKindLabel,
  loadFrameImage,
} from '../shared/print-capture.js';

type PrintAction = 'none' | 'pause' | 'cancel';

interface ReportResponse {
  success?: boolean;
  error?: string;
  reportId?: string;
  dispatch?: 'at-print-end' | 'now';
  /** Outcome of the pause or cancel, when one was asked for. */
  actionResult?: { success: boolean; error?: string };
}

const REFRESH_MS = 5 * 60_000;
const IMAGE_DELAY_MS = 60;

let capture: CaptureInfo | null = null;
let frames: CaptureFrame[] = [];
let printerState = '';
let index = 0;
let startedTouched = false;
let imageTimer: number | null = null;
let shownFile = '';
let opener: HTMLElement | null = null;

function isOpen(): boolean {
  return !$('report-modal')?.classList.contains('hidden');
}

function canSend(): boolean {
  return !(state.authRequired && !state.authToken);
}

async function refreshCapture(): Promise<void> {
  if (!canSend()) return;
  try {
    const current = await fetchCurrentCapture();
    capture = current.capture;
    if (!isOpen()) frames = current.frames;
  } catch {
    capture = null;
  }
  renderButton();
}

function renderButton(): void {
  const button = $('btn-report-failure') as HTMLButtonElement | null;
  const label = $('report-btn-label');
  if (!button || !label) return;
  button.hidden = capture === null;
  const reported = capture?.reported === true;
  button.disabled = reported;
  label.textContent = reported ? 'Reported' : 'Report failure';
  button.title = reported ? 'A report for this print is saved' : '';
}

function printerIsRunningJob(): boolean {
  return printerState === 'Printing' || printerState === 'Paused' || printerState === 'Pausing';
}

function describeCapture(info: CaptureInfo): string {
  if (info.active) {
    const word = printerState === 'Paused' ? 'Paused' : 'Printing';
    return `${word}, started ${formatClock(info.startedAt)}`;
  }
  const end = info.endedAt ? `Ended ${formatClock(info.endedAt)}` : 'Ended';
  return info.endState ? `${end} (${info.endState})` : end;
}

// ---------------------------------------------------------------------------
// Scrubber
// ---------------------------------------------------------------------------

function renderScores(): void {
  const svg = $('report-scores');
  const path = svg?.querySelector('path');
  if (!svg || !path) return;
  const last = Math.max(1, frames.length - 1);
  let d = '';
  let drawing = false;
  frames.forEach((frame, i) => {
    if (typeof frame.score !== 'number') {
      drawing = false;
      return;
    }
    const x = ((i / last) * 1000).toFixed(1);
    const y = (19 - Math.min(1, Math.max(0, frame.score)) * 18).toFixed(1);
    d += `${drawing ? 'L' : 'M'}${x} ${y}`;
    drawing = true;
  });
  path.setAttribute('d', d);
  svg.toggleAttribute('hidden', d === '');
  $('report-scores-label')?.toggleAttribute('hidden', d === '');
}

function frameSummary(frame: CaptureFrame): string {
  const parts = [`Photo ${index + 1} of ${frames.length}`, formatClock(frame.t)];
  if (frame.layer !== null) parts.push(`layer ${frame.layer} of ${frame.totalLayers ?? '?'}`);
  return parts.join(', ');
}

function showFrame(next: number): void {
  const slider = $('report-slider') as HTMLInputElement | null;
  if (!capture || frames.length === 0 || !slider) return;
  index = Math.min(frames.length - 1, Math.max(0, next));
  slider.value = String(index);
  const frame = frames[index];
  slider.setAttribute('aria-valuetext', frameSummary(frame));

  const set = (id: string, text: string) => {
    const el = $(id);
    if (el) el.textContent = text;
  };
  set('report-r-time', formatClock(frame.t));
  set(
    'report-r-layer',
    frame.layer === null ? '--' : `${frame.layer} / ${frame.totalLayers ?? '--'}`
  );
  set('report-r-z', frame.z === null ? '--' : `${frame.z.toFixed(2)} mm`);
  set('report-r-kind', frameKindLabel(frame.kind));
  ($('report-prev') as HTMLButtonElement | null)?.toggleAttribute('disabled', index === 0);
  ($('report-next') as HTMLButtonElement | null)?.toggleAttribute(
    'disabled',
    index === frames.length - 1
  );

  if (imageTimer !== null) window.clearTimeout(imageTimer);
  imageTimer = window.setTimeout(() => void loadShownImage(), IMAGE_DELAY_MS);
}

async function loadShownImage(): Promise<void> {
  imageTimer = null;
  const img = $('report-frame-img') as HTMLImageElement | null;
  const stage = $('report-stage');
  if (!capture || !img || !stage) return;
  const captureId = capture.id;
  const frame = frames[index];
  if (frame.file === shownFile) return;
  stage.dataset.loading = 'true';
  try {
    const url = await loadFrameImage(captureId, frame.file);
    if (frames[index] !== frame) return;
    img.src = url;
    img.alt = frameSummary(frame);
    shownFile = frame.file;
    stage.dataset.loading = 'false';
    for (const near of [frames[index - 1], frames[index + 1]]) {
      if (near) void loadFrameImage(captureId, near.file).catch(() => undefined);
    }
  } catch {
    if (frames[index] === frame) stage.dataset.loading = 'error';
  }
}

function onUserScrub(next: number): void {
  showFrame(next);
  if (!startedTouched) {
    startedTouched = true;
    const started = $('report-started') as HTMLInputElement | null;
    if (started) started.checked = true;
  }
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------

function selectedAction(): PrintAction {
  const checked = document.querySelector<HTMLInputElement>('input[name="report-action"]:checked');
  return (checked?.value as PrintAction | undefined) ?? 'none';
}

function renderSubmitLabel(): void {
  const submit = $('report-submit');
  if (!submit) return;
  const action = selectedAction();
  submit.textContent =
    action === 'pause'
      ? 'Save and pause'
      : action === 'cancel'
        ? 'Save and cancel print'
        : 'Save report';
  submit.classList.toggle('danger', action === 'cancel');
}

function setStatus(text: string): void {
  const status = $('report-status');
  if (status) status.textContent = text;
}

function resetForm(): void {
  document.querySelectorAll<HTMLButtonElement>('.report-chip').forEach((chip) => {
    chip.setAttribute('aria-pressed', 'false');
  });
  const text = $('report-text') as HTMLTextAreaElement | null;
  if (text) text.value = '';
  const started = $('report-started') as HTMLInputElement | null;
  if (started) started.checked = false;
  const none = document.querySelector<HTMLInputElement>(
    'input[name="report-action"][value="none"]'
  );
  if (none) none.checked = true;
  startedTouched = false;
  shownFile = '';
  setStatus('');
  $('report-form')?.removeAttribute('hidden');
  $('report-footer')?.removeAttribute('hidden');
  $('report-done')?.setAttribute('hidden', '');
  const submit = $('report-submit') as HTMLButtonElement | null;
  if (submit) submit.disabled = false;
  renderSubmitLabel();
}

function renderDialog(): void {
  if (!capture) return;
  const job = $('report-job');
  if (job) job.textContent = `${capture.jobName}. ${describeCapture(capture)}`;

  const hasFrames = frames.length > 0;
  $('report-frame-empty')?.toggleAttribute('hidden', hasFrames);
  $('report-frame-img')?.toggleAttribute('hidden', !hasFrames);
  for (const id of ['report-readout', 'report-scrub']) $(id)?.toggleAttribute('hidden', !hasFrames);
  $('report-started')?.closest('label')?.toggleAttribute('hidden', !hasFrames);
  const slider = $('report-slider') as HTMLInputElement | null;
  if (slider) slider.max = String(Math.max(0, frames.length - 1));
  renderScores();

  const running = capture.active && printerIsRunningJob();
  $('report-action')?.toggleAttribute('hidden', !running);
  const paused = printerState !== 'Printing';
  $('report-action-pause-wrap')?.toggleAttribute('hidden', paused);
  const none = $('report-action-none');
  if (none) none.textContent = paused ? 'Leave paused' : 'Keep printing';
}

export async function openReportDialog(seq?: number): Promise<void> {
  const modal = $('report-modal');
  if (!modal || !canSend()) return;
  opener = document.activeElement as HTMLElement | null;
  resetForm();
  modal.classList.remove('hidden');
  ($('report-close') as HTMLButtonElement | null)?.focus();

  if (capture?.active) {
    // The server takes one photo now, so the moment of the report is in the set.
    await apiRequest('/api/print-capture/current/report-opened', { method: 'POST' }).catch(
      () => undefined
    );
  }
  try {
    const current = await fetchCurrentCapture();
    capture = current.capture;
    frames = current.frames;
  } catch {
    // Keep what the button was shown for.
  }
  if (!capture) {
    closeReportDialog();
    renderButton();
    return;
  }
  renderDialog();
  const wanted = seq === undefined ? -1 : frames.findIndex((f) => f.seq >= seq);
  showFrame(wanted >= 0 ? wanted : frames.length - 1);
}

function hasEntries(): boolean {
  const text = ($('report-text') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  return text !== '' || document.querySelector('.report-chip[aria-pressed="true"]') !== null;
}

/** Close from Close, the X or Escape: ask first when the report would be lost. */
async function dismissReportDialog(): Promise<void> {
  const saved = !$('report-done')?.hasAttribute('hidden');
  if (
    !saved &&
    hasEntries() &&
    !(await confirmAction({
      title: 'Discard this report?',
      message: 'What you entered is not saved.',
      confirmLabel: 'Discard',
      cancelLabel: 'Keep editing',
      danger: true,
    }))
  ) {
    return;
  }
  closeReportDialog();
}

function closeReportDialog(): void {
  $('report-modal')?.classList.add('hidden');
  if (imageTimer !== null) window.clearTimeout(imageTimer);
  opener?.focus();
  opener = null;
}

async function submitReport(): Promise<void> {
  if (!capture) return;
  const categories = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.report-chip[aria-pressed="true"]')
  ).map((chip) => chip.dataset.category ?? '');
  const text = (($('report-text') as HTMLTextAreaElement | null)?.value ?? '').trim();
  if (categories.length === 0 && text === '') {
    setStatus('Pick what went wrong or describe it.');
    return;
  }
  const started = ($('report-started') as HTMLInputElement | null)?.checked === true;
  const action = $('report-action')?.hasAttribute('hidden') ? 'none' : selectedAction();

  if (
    action === 'cancel' &&
    !(await confirmAction({
      title: 'Cancel this print?',
      message: `${capture.jobName} stops now and cannot be resumed. The report is saved.`,
      confirmLabel: 'Cancel print',
      cancelLabel: 'Keep printing',
      danger: true,
    }))
  ) {
    return;
  }

  const submit = $('report-submit') as HTMLButtonElement | null;
  if (submit) {
    submit.disabled = true;
    submit.textContent = 'Saving…';
  }
  setStatus('');
  try {
    const result = await apiRequestWithMetadata<ReportResponse>('/api/failure-reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        captureId: capture.id,
        categories,
        text,
        startedAtSeq: started && frames[index] ? frames[index].seq : null,
        action,
      }),
    });
    if (!result.ok || result.data.success === false || !result.data.reportId) {
      throw new Error(result.data.error || `the server answered ${result.status}`);
    }
    showDone(result.data, action);
    void refreshCapture();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    setStatus(`Could not save the report: ${reason}. Your entries are kept; try again.`);
    if (submit) submit.disabled = false;
    renderSubmitLabel();
  }
}

function showDone(result: ReportResponse, action: PrintAction): void {
  const where =
    result.dispatch === 'now'
      ? 'It goes to the laptop when it is online.'
      : 'It goes to the laptop after the print ends.';
  let printNote = '';
  if (result.actionResult && !result.actionResult.success) {
    const verb = action === 'cancel' ? 'cancel' : 'pause';
    printNote = ` The printer did not ${verb}: ${result.actionResult.error ?? 'no reason given'}. Use the job panel.`;
  } else if (action === 'pause') {
    printNote = ' The print is paused.';
  } else if (action === 'cancel') {
    printNote = ' The print is cancelled.';
  }
  const text = $('report-done-text');
  if (text) text.textContent = `${where}${printNote}`;
  $('report-form')?.setAttribute('hidden', '');
  $('report-footer')?.setAttribute('hidden', '');
  $('report-done')?.removeAttribute('hidden');
  $('report-done-title')?.focus();
}

export function setupFailureReport(): void {
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('#btn-report-failure')) {
      void openReportDialog();
      return;
    }
    const chip = target?.closest<HTMLButtonElement>('.report-chip');
    if (chip) {
      chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
      setStatus('');
    }
  });

  $('report-close')?.addEventListener('click', () => void dismissReportDialog());
  $('report-cancel')?.addEventListener('click', () => void dismissReportDialog());
  $('report-done-btn')?.addEventListener('click', closeReportDialog);
  $('report-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitReport();
  });
  $('report-form')?.addEventListener('change', (event) => {
    const target = event.target as HTMLInputElement;
    if (target.name === 'report-action') renderSubmitLabel();
    if (target.id === 'report-started') startedTouched = true;
  });
  $('report-slider')?.addEventListener('input', (event) => {
    onUserScrub(Number((event.target as HTMLInputElement).value));
  });
  $('report-prev')?.addEventListener('click', () => onUserScrub(index - 1));
  $('report-next')?.addEventListener('click', () => onUserScrub(index + 1));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) void dismissReportDialog();
  });

  onStatusUpdate((status: PrinterStatus) => {
    const next = status.printerState ?? '';
    if (next !== printerState) {
      printerState = next;
      void refreshCapture();
    }
  });
  window.setInterval(() => void refreshCapture(), REFRESH_MS);
}
