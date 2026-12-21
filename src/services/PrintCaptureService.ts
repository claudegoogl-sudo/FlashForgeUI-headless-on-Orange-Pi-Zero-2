/**
 * @fileoverview Print capture, failure reports and print alerts (CONTRACT.md sections 1-3, 6, 6b).
 *
 * While a job runs, frames from the printer camera (through the server's own go2rtc) are
 * streamed to `DATA_DIR/print-captures/<YYYYMMDD-HHMMSS>_<job>/frames/` and indexed in
 * `frames.jsonl` with the polled telemetry; a status sample goes to `timeline.jsonl` every 30 s.
 * Frame kinds: `layer` (polled layer changed), `time` (every 10 s), `event` (3 frames on pause,
 * cancel, error and completion; 1 when a report dialog opens). Retention rules are in
 * print-capture-retention.ts. Frames are never held in memory, only a small index per capture.
 *
 * A failure report stores the user's report in `capture.json`. It is dispatched when the print
 * ends (or at once for a finished capture): the capture dir is moved to
 * `DATA_DIR/failure-reports/<id>/`, the job file is hard-linked from the library, then
 * `manifest.json` and last `state.json` ({"state": "pending"}) are written. A printer error ends
 * the capture with an automatic report (source "auto-error").
 *
 * Alerts (live failure detection) and detector scores are appended to `alerts.jsonl` and
 * `detections.jsonl` in the capture dir and travel with the bundle. With auto-pause on, the
 * server pauses a printing job when a failure alert stays unanswered for N minutes.
 *
 * Polling data comes from {@link MultiContextPollingCoordinator} for each context registered
 * with {@link PrintCaptureService.watchContext}. After a server restart during a print the open
 * capture of the same printer and job is continued.
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { getPrinterBackendManager } from '../managers/PrinterBackendManager';
import { Creator5Backend } from '../printer-backends/Creator5Backend';
import type { PollingData } from '../types/polling';
import { getDataPath } from '../utils/setup';
import { getFileLibraryService } from './FileLibraryService';
import { getGo2rtcService } from './Go2rtcService';
import { getMultiContextPollingCoordinator } from './MultiContextPollingCoordinator';
import {
  CAPTURE_SETTINGS,
  type CaptureSettings,
  capturesToDelete,
  type FrameKind,
  framesToThin,
} from './print-capture-retention';

declare const __FFUI_COMMIT__: string | undefined;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const REPORT_CATEGORIES = [
  'detached',
  'spaghetti',
  'stringing',
  'under-extrusion',
  'layer-shift',
  'tower-fell',
  'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
export type ReportAction = 'none' | 'pause' | 'cancel';

export interface FailureReport {
  source: 'user' | 'auto-error';
  createdAt: string;
  categories: ReportCategory[];
  text: string;
  startedAtSeq: number | null;
  action: ReportAction;
  actionResult?: { success: boolean; error?: string };
}

export interface MaterialStationSnapshot {
  activeSlot: number | null;
  slots: {
    slotId: number;
    isEmpty: boolean;
    materialType: string | null;
    materialColor: string | null;
  }[];
}

export interface CaptureMeta {
  id: string;
  jobName: string;
  fileName: string;
  printerSerial: string | null;
  printerModel: string | null;
  startedAt: string;
  endedAt: string | null;
  endState: string | null;
  report: FailureReport | null;
  materialStationAtStart: MaterialStationSnapshot | null;
  materialStationAtEnd?: MaterialStationSnapshot | null;
  totalLayers?: number | null;
}

export interface FrameEntry {
  seq: number;
  t: string;
  kind: FrameKind;
  layer: number | null;
  totalLayers: number | null;
  progress: number | null;
  z: number | null;
  file: string;
  bytes: number;
}

export type AlertSource = 'detector' | 'c5-print-ops' | 'auto-pause';
export type AlertLevel = 'watch' | 'warning' | 'failure';
export type AlertRecommend = 'none' | 'pause' | 'cancel';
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
  recommend: AlertRecommend;
  replyTo: number | null;
  response: { responseId: number; response: AlertResponse; t: string } | null;
  /** When auto-pause will pause for this alert (ISO), null when it will not. */
  autoPauseAt: string | null;
}

export interface AlertSettings {
  autoPause: boolean;
  autoPauseAfterMin: number;
}

export interface ScoreInput {
  seq: number;
  score: number;
  boxes: number[][];
}

/** What the service needs from the rest of the server; injected so it can be tested. */
export interface CaptureEnvironment {
  /** go2rtc frame URL of the context's camera, null when go2rtc or the stream is not ready. */
  frameUrl(contextId: string): string | null;
  /** Toolhead Z in mm, null when unknown. Must not throw. */
  readZ(contextId: string): Promise<number | null>;
  printer(contextId: string): { serial: string | null; model: string | null };
  /** Absolute path of the job file in the library, or null. */
  libraryFile(fileName: string): string | null;
  pause(contextId: string): Promise<{ success: boolean; error?: string }>;
}

class CaptureError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
  ) {
    super(message);
  }
}
export { CaptureError };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CAPTURE_ID_RE = /^\d{8}-\d{6}_[A-Za-z0-9._-]{1,80}$/;
const FRAME_FILE_RE = /^\d{6}_(layer|time|event)_L(\d+|x)\.jpg$/;
const START_STATES = new Set(['Printing']);
const START_WITH_JOB_STATES = new Set(['Heating', 'Calibrating']);
const KEEP_STATES = new Set(['Printing', 'Heating', 'Calibrating', 'Paused', 'Pausing', 'Busy']);
const PAUSE_STATES = new Set(['Paused', 'Pausing']);
const FRAME_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const MAX_QUEUED_FRAMES = 3;
const Z_RETRY_MS = 60_000;
const SWEEP_MS = 30 * 60_000;
const DISK_CHECK_MS = 60_000;
const LOG_EVERY_MS = 60_000;

export function isValidCaptureId(id: unknown): id is string {
  return typeof id === 'string' && CAPTURE_ID_RE.test(id) && !id.includes('..');
}

export function isValidFrameFile(file: unknown): file is string {
  return typeof file === 'string' && FRAME_FILE_RE.test(file);
}

export function frameFileName(seq: number, kind: FrameKind, layer: number | null): string {
  return `${String(seq).padStart(6, '0')}_${kind}_L${layer ?? 'x'}.jpg`;
}

export function captureDirName(start: Date, jobName: string): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${start.getFullYear()}${p(start.getMonth() + 1)}${p(start.getDate())}-${p(start.getHours())}${p(start.getMinutes())}${p(start.getSeconds())}`;
  const base = path.basename(jobName).replace(/\.(gcode|gx|3mf)$/i, '');
  const safe =
    base
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/^[._]+/, '')
      .slice(0, 60) || 'job';
  return `${stamp}_${safe}`;
}

let tempCounter = 0;

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.${++tempCounter}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await fsp.rename(temporary, file);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function forEachJsonLine(file: string, fn: (value: Record<string, unknown>) => void) {
  let input: ReturnType<typeof createReadStream>;
  try {
    await fsp.access(file);
    input = createReadStream(file, { encoding: 'utf8' });
  } catch {
    return;
  }
  const lines = readline.createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      fn(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // a torn last line after a crash
    }
  }
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirBytes(full);
    else total += (await fsp.stat(full).catch(() => null))?.size ?? 0;
  }
  return total;
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function stationSnapshot(data: PollingData): MaterialStationSnapshot | null {
  const station = data.materialStation;
  if (!station) return null;
  return {
    activeSlot: station.activeSlot,
    slots: station.slots.map((s) => ({
      slotId: s.slotId,
      isEmpty: s.isEmpty,
      materialType: s.materialType,
      materialColor: s.materialColor,
    })),
  };
}

/** Status values written with every frame and timeline sample (copied, no references kept). */
function statusSample(data: PollingData) {
  const s = data.printerStatus;
  const job = s?.currentJob ?? null;
  const temp = (t: { current: number; target: number } | undefined) =>
    t ? { current: round(t.current, 1), target: round(t.target, 1) } : null;
  return {
    state: s?.state ?? null,
    jobName: job?.fileName ?? null,
    layer: job?.progress.currentLayer ?? null,
    totalLayers: job?.progress.totalLayers ?? null,
    progress: job ? round(job.progress.percentage, 2) : null,
    tools: s?.toolTemps?.length ? s.toolTemps.map(temp) : [temp(s?.temperatures.extruder)],
    bed: temp(s?.temperatures.bed),
    chamber: temp(s?.temperatures.chamber),
    activeSlot: data.materialStation?.activeSlot ?? null,
    speed: s?.settings.speedOffset ?? null,
  };
}

// ---------------------------------------------------------------------------
// Capture record
// ---------------------------------------------------------------------------

interface Capture {
  dir: string;
  meta: CaptureMeta;
  bytes: number;
  /** Index; loaded for open captures and the one last asked for. */
  frames: FrameEntry[] | null;
  scores: Map<number, number> | null;
  alerts: PrintAlert[] | null;
  live: LiveState | null;
}

interface LiveState {
  contextId: string;
  nextSeq: number;
  lastLayer: number | null;
  lastFrameAt: number;
  lastTimelineAt: number;
  lastState: string | null;
  /** Serial chain of frame captures; `queued` counts what waits in it. */
  frameChain: Promise<unknown>;
  queued: number;
  /** Serial chain of appends to the jsonl files. */
  writeChain: Promise<void>;
  /** Epoch ms of the last pause seen, for auto-pause. */
  lastPausedAt: number;
  closing: boolean;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PrintCaptureService {
  readonly capturesDir: string;
  readonly reportsDir: string;
  private readonly settingsFile: string;
  private readonly captures = new Map<string, Capture>();
  private readonly openByContext = new Map<string, Capture>();
  /** Captures left open by an earlier run, waiting for the first poll of their printer. */
  private readonly orphans = new Set<Capture>();
  private readonly watched = new Set<string>();
  private readonly lastLog = new Map<string, number>();
  private readonly zFailedAt = new Map<string, number>();
  private readonly autoPaused = new Set<number>();
  /** Newest polling data per context, for frames taken outside a poll. */
  private readonly lastData = new Map<string, PollingData>();
  private readonly pollChains = new Map<string, Promise<void>>();
  private alertSettings: AlertSettings = { autoPause: false, autoPauseAfterMin: 10 };
  private lastEventId = 0;
  private diskOk = true;
  private diskCheckedAt = 0;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping: Promise<void> = Promise.resolve();
  private started: Promise<void> | null = null;

  constructor(
    dataDir: string,
    private readonly env: CaptureEnvironment,
    private readonly settings: CaptureSettings = CAPTURE_SETTINGS,
    private readonly now: () => number = Date.now
  ) {
    this.capturesDir = path.join(dataDir, 'print-captures');
    this.reportsDir = path.join(dataDir, 'failure-reports');
    this.settingsFile = path.join(dataDir, 'print-alerts-settings.json');
  }

  /** Load state from disk (idempotent). Polling data is ignored until this finished. */
  start(withTimer = true): Promise<void> {
    if (!this.started) {
      this.started = this.load();
      if (withTimer) {
        this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_MS);
        this.sweepTimer.unref?.();
      }
    }
    return this.started;
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  watchContext(contextId: string): void {
    this.watched.add(contextId);
  }

  unwatchContext(contextId: string): void {
    this.watched.delete(contextId);
  }

  isWatching(contextId: string): boolean {
    return this.watched.has(contextId);
  }

  /** Wait for frames and writes in flight (tests and shutdown). */
  async idle(): Promise<void> {
    for (const capture of this.captures.values()) {
      if (capture.live) {
        await capture.live.frameChain;
        await capture.live.writeChain;
      }
    }
    await this.sweeping;
  }

  // -------------------------------------------------------------------------
  // Startup
  // -------------------------------------------------------------------------

  private async load(): Promise<void> {
    await fsp.mkdir(this.capturesDir, { recursive: true });
    await fsp.mkdir(this.reportsDir, { recursive: true });
    const stored = await readJson<Partial<AlertSettings>>(this.settingsFile);
    if (stored) this.alertSettings = normalizeAlertSettings(stored, this.alertSettings);

    for (const name of await fsp.readdir(this.capturesDir)) {
      if (!isValidCaptureId(name)) continue;
      const dir = path.join(this.capturesDir, name);
      const meta = await readJson<CaptureMeta>(path.join(dir, 'capture.json'));
      if (!meta || meta.id !== name) continue;
      await this.removeTempFiles(path.join(dir, 'frames'));
      const capture: Capture = {
        dir,
        meta,
        bytes: await dirBytes(dir),
        frames: null,
        scores: null,
        alerts: null,
        live: null,
      };
      this.captures.set(name, capture);
      if (meta.endedAt === null) this.orphans.add(capture);
    }
    // Finished but reported and not yet bundled: the previous run stopped in between.
    for (const capture of [...this.captures.values()]) {
      if (capture.meta.endedAt !== null && capture.meta.report) {
        await this.dispatch(capture).catch((error) => this.log('dispatch', error));
      }
    }
    await this.finishIncompleteBundles();
    await this.sweep();
  }

  private async removeTempFiles(dir: string): Promise<void> {
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    await Promise.all(
      names.filter((n) => n.endsWith('.tmp')).map((n) => fsp.rm(path.join(dir, n), { force: true }))
    );
  }

  /** A bundle without state.json was interrupted while it was written: write it again. */
  private async finishIncompleteBundles(): Promise<void> {
    for (const name of await fsp.readdir(this.reportsDir).catch(() => [] as string[])) {
      const dir = path.join(this.reportsDir, name);
      if (!isValidCaptureId(name)) continue;
      if (await readJson(path.join(dir, 'state.json'))) continue;
      const meta = await readJson<CaptureMeta>(path.join(dir, 'capture.json'));
      if (!meta) continue;
      await this.writeBundleFiles(dir, meta).catch((error) => this.log('bundle', error));
    }
  }

  // -------------------------------------------------------------------------
  // Polling
  // -------------------------------------------------------------------------

  /** Feed one polling result of a context. Polls of a context run one at a time. Never throws. */
  handlePollingData(contextId: string, data: PollingData): void {
    const started = this.started;
    if (!this.watched.has(contextId) || !started) return;
    if (data.isConnected && data.printerStatus) this.lastData.set(contextId, data);
    const previous = this.pollChains.get(contextId) ?? started;
    const next = previous
      .then(() => this.onPoll(contextId, data))
      .catch((error) => this.log(`poll:${contextId}`, error));
    this.pollChains.set(contextId, next);
  }

  /** Resolves when all polls handed in so far are processed (tests). */
  async settled(): Promise<void> {
    await Promise.all(this.pollChains.values());
    await this.idle();
  }

  private async onPoll(contextId: string, data: PollingData): Promise<void> {
    const status = data.printerStatus;
    if (!data.isConnected || !status) return;
    const state = status.state;
    const fileName = status.currentJob?.fileName || '';
    const now = this.now();

    if (this.orphans.size > 0) await this.adoptOrphans(contextId, data);

    let capture = this.openByContext.get(contextId);
    if (capture?.live?.closing) return;

    if (capture && fileName && capture.meta.fileName !== fileName && KEEP_STATES.has(state)) {
      await this.closeCapture(capture, 'unknown', data, false);
      capture = undefined;
    }

    if (capture?.live) {
      const live = capture.live;
      if (!KEEP_STATES.has(state)) {
        await this.closeCapture(capture, state.toLowerCase(), data, true);
        return;
      }
      if (!capture.meta.materialStationAtStart && data.materialStation) {
        // The first polls after a server start can come without the material station.
        capture.meta.materialStationAtStart = stationSnapshot(data);
        await writeJsonAtomic(path.join(capture.dir, 'capture.json'), capture.meta);
      }
      if (PAUSE_STATES.has(state)) {
        live.lastPausedAt = now;
        if (live.lastState && !PAUSE_STATES.has(live.lastState))
          this.eventBurst(capture, data, 'pause');
      }
      if (
        live.lastState !== state ||
        now - live.lastTimelineAt >= this.settings.timelineIntervalMs
      ) {
        live.lastTimelineAt = now;
        this.appendLine(capture, 'timeline.jsonl', {
          t: new Date(now).toISOString(),
          ...statusSample(data),
        });
      }
      live.lastState = state;
      const layer = status.currentJob?.progress.currentLayer ?? null;
      if (layer !== null && layer !== live.lastLayer) {
        live.lastLayer = layer;
        this.queueFrame(capture, data, 'layer');
      } else if (now - live.lastFrameAt >= this.settings.timeFrameIntervalMs) {
        this.queueFrame(capture, data, 'time');
      }
      await this.checkAutoPause(capture, state);
      return;
    }

    const starts =
      START_STATES.has(state) || (START_WITH_JOB_STATES.has(state) && fileName.length > 0);
    if (starts && fileName) await this.openCapture(contextId, data);
  }

  private async adoptOrphans(contextId: string, data: PollingData): Promise<void> {
    const serial = this.env.printer(contextId).serial;
    const status = data.printerStatus;
    if (!status) return;
    const fileName = status.currentJob?.fileName || '';
    const now = this.now();
    for (const capture of [...this.orphans]) {
      if (capture.meta.printerSerial !== serial) continue;
      this.orphans.delete(capture);
      await this.loadIndex(capture);
      const lastActivity = Math.max(
        Date.parse(capture.meta.startedAt),
        ...(capture.frames ?? []).map((f) => Date.parse(f.t))
      );
      const elapsed = (status.currentJob?.progress.elapsedTimeSeconds ?? 0) * 1000;
      const sameJob = KEEP_STATES.has(status.state) && capture.meta.fileName === fileName;
      const resume =
        sameJob &&
        !this.openByContext.has(contextId) &&
        (now - elapsed <= lastActivity + 60_000 ||
          (START_WITH_JOB_STATES.has(status.state) && now - lastActivity < 15 * 60_000));
      if (resume) {
        const frames = capture.frames ?? [];
        capture.live = this.newLiveState(contextId, status.state);
        capture.live.nextSeq = frames.reduce((max, f) => Math.max(max, f.seq), 0) + 1;
        capture.live.lastLayer = frames.length ? frames[frames.length - 1].layer : null;
        this.openByContext.set(contextId, capture);
        console.log(`[PrintCapture] Continuing capture ${capture.meta.id} after a restart`);
      } else {
        const endState =
          capture.meta.fileName === fileName && !KEEP_STATES.has(status.state)
            ? status.state.toLowerCase()
            : 'unknown';
        capture.meta.endedAt = new Date(lastActivity).toISOString();
        await this.finishCapture(capture, endState, data);
      }
    }
  }

  private newLiveState(contextId: string, state: string | null): LiveState {
    return {
      contextId,
      nextSeq: 1,
      lastLayer: null,
      lastFrameAt: 0,
      lastTimelineAt: 0,
      lastState: state,
      frameChain: Promise.resolve(),
      queued: 0,
      writeChain: Promise.resolve(),
      lastPausedAt: 0,
      closing: false,
    };
  }

  private async openCapture(contextId: string, data: PollingData): Promise<void> {
    const status = data.printerStatus;
    const job = status?.currentJob;
    if (!status || !job) return;
    const start = new Date(this.now());
    let id = captureDirName(start, job.fileName);
    for (let n = 2; this.captures.has(id); n++) id = `${captureDirName(start, job.fileName)}-${n}`;
    const dir = path.join(this.capturesDir, id);
    await fsp.mkdir(path.join(dir, 'frames'), { recursive: true });
    const printer = this.env.printer(contextId);
    const meta: CaptureMeta = {
      id,
      jobName: job.displayName || job.fileName,
      fileName: job.fileName,
      printerSerial: printer.serial,
      printerModel: printer.model,
      startedAt: start.toISOString(),
      endedAt: null,
      endState: null,
      report: null,
      materialStationAtStart: stationSnapshot(data),
      totalLayers: job.progress.totalLayers ?? null,
    };
    await writeJsonAtomic(path.join(dir, 'capture.json'), meta);
    const capture: Capture = {
      dir,
      meta,
      bytes: 0,
      frames: [],
      scores: new Map(),
      alerts: [],
      live: this.newLiveState(contextId, null),
    };
    this.captures.set(id, capture);
    this.openByContext.set(contextId, capture);
    console.log(`[PrintCapture] Capture ${id} started (${status.state})`);
    await this.onPoll(contextId, data);
    void this.sweep();
  }

  /** End an open capture: event frames, end metadata, then dispatch a report if there is one. */
  private async closeCapture(
    capture: Capture,
    endState: string,
    data: PollingData,
    withEventFrames: boolean
  ): Promise<void> {
    const live = capture.live;
    if (!live || live.closing) return;
    live.closing = true;
    if (withEventFrames) {
      const reason =
        endState === 'completed' ? 'completion' : endState === 'cancelled' ? 'cancel' : endState;
      this.eventBurst(capture, data, reason);
    }
    this.appendLine(capture, 'timeline.jsonl', {
      t: new Date(this.now()).toISOString(),
      ...statusSample(data),
    });
    await live.frameChain;
    await live.writeChain;
    capture.meta.endedAt = new Date(this.now()).toISOString();
    this.openByContext.delete(live.contextId);
    capture.live = null;
    await this.finishCapture(capture, endState, data);
  }

  private async finishCapture(capture: Capture, endState: string, data: PollingData) {
    capture.meta.endState = endState;
    capture.meta.materialStationAtEnd = stationSnapshot(data);
    if (endState === 'error' && !capture.meta.report) {
      const status = data.printerStatus;
      capture.meta.report = {
        source: 'auto-error',
        createdAt: new Date(this.now()).toISOString(),
        categories: [],
        text: `Printer error state at ${status?.currentJob?.progress.percentage ?? '?'} %`,
        startedAtSeq: null,
        action: 'none',
      };
    }
    await writeJsonAtomic(path.join(capture.dir, 'capture.json'), capture.meta);
    console.log(`[PrintCapture] Capture ${capture.meta.id} ended (${endState})`);
    if (capture.meta.report) {
      await this.dispatch(capture).catch((error) => this.log('dispatch', error));
    }
    if (capture.frames && capture.meta.id !== this.newestFinished()?.meta.id) {
      capture.frames = null;
      capture.scores = null;
      capture.alerts = null;
    }
    void this.sweep();
  }

  // -------------------------------------------------------------------------
  // Frames
  // -------------------------------------------------------------------------

  private eventBurst(capture: Capture, data: PollingData, reason: string): void {
    for (let i = 0; i < this.settings.eventBurstFrames; i++) {
      this.queueFrame(
        capture,
        data,
        'event',
        i === 0 ? 0 : this.settings.eventBurstGapMs,
        reason,
        true
      );
    }
  }

  private queueFrame(
    capture: Capture,
    data: PollingData,
    kind: FrameKind,
    delayMs = 0,
    reason?: string,
    force = false
  ): Promise<FrameEntry | null> {
    const live = capture.live;
    if (!live || (!force && live.queued >= MAX_QUEUED_FRAMES)) return Promise.resolve(null);
    const sample = statusSample(data);
    live.queued++;
    live.lastFrameAt = this.now();
    const run = async () => {
      try {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return await this.takeFrame(capture, live, kind, sample, reason);
      } finally {
        live.queued--;
      }
    };
    const result = live.frameChain.then(run, run);
    live.frameChain = result.catch(() => null);
    return result.catch(() => null);
  }

  private async takeFrame(
    capture: Capture,
    live: LiveState,
    kind: FrameKind,
    sample: ReturnType<typeof statusSample>,
    reason?: string
  ): Promise<FrameEntry | null> {
    const url = this.env.frameUrl(live.contextId);
    if (!url) {
      this.log('frame-url', 'camera stream not ready in go2rtc, frame skipped');
      return null;
    }
    if (!(await this.diskHasRoom())) {
      this.log('disk', 'less than the minimum free disk space, frame skipped');
      return null;
    }
    const startedAt = this.now();
    const zPromise = this.readZ(live.contextId);
    const seq = live.nextSeq;
    const file = frameFileName(seq, kind, sample.layer);
    const target = path.join(capture.dir, 'frames', file);
    let bytes: number;
    try {
      bytes = await this.download(url, target);
    } catch (error) {
      this.log(
        'frame',
        `frame fetch failed: ${error instanceof Error ? error.message : String(error)}`
      );
      await zPromise;
      return null;
    }
    live.nextSeq = seq + 1;
    const z = await zPromise;
    const entry: FrameEntry = {
      seq,
      t: new Date(startedAt).toISOString(),
      kind,
      layer: sample.layer,
      totalLayers: sample.totalLayers,
      progress: sample.progress,
      z,
      file,
      bytes,
    };
    capture.bytes += bytes;
    capture.frames?.push(entry);
    this.appendLine(capture, 'frames.jsonl', {
      ...entry,
      ...sample,
      ...(reason ? { reason } : {}),
    });
    this.thin(capture);
    return entry;
  }

  /** Stream the frame body to `<target>.tmp`, then rename. Returns the size. */
  private async download(url: string, target: string): Promise<number> {
    const response = await fetch(url, {
      headers: { Accept: 'image/jpeg' },
      signal: AbortSignal.timeout(FRAME_TIMEOUT_MS),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}`);
    }
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > MAX_FRAME_BYTES) {
      await response.body.cancel().catch(() => undefined);
      throw new Error(`frame too large (${length} bytes)`);
    }
    const temporary = `${target}.tmp`;
    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        createWriteStream(temporary)
      );
      const { size } = await fsp.stat(temporary);
      if (size === 0 || size > MAX_FRAME_BYTES) throw new Error(`bad frame size ${size}`);
      await fsp.rename(temporary, target);
      return size;
    } catch (error) {
      await fsp.rm(temporary, { force: true });
      throw error;
    }
  }

  private async readZ(contextId: string): Promise<number | null> {
    const failedAt = this.zFailedAt.get(contextId) ?? 0;
    if (this.now() - failedAt < Z_RETRY_MS) return null;
    const z = await this.env.readZ(contextId).catch(() => null);
    if (z === null) this.zFailedAt.set(contextId, this.now());
    return z === null ? null : round(z, 3);
  }

  private async diskHasRoom(): Promise<boolean> {
    const now = this.now();
    if (now - this.diskCheckedAt >= DISK_CHECK_MS) {
      this.diskCheckedAt = now;
      try {
        const stats = await fsp.statfs(this.capturesDir);
        this.diskOk = stats.bavail * stats.bsize >= this.settings.minFreeDiskBytes;
      } catch {
        this.diskOk = true;
      }
    }
    return this.diskOk;
  }

  /** Apply the per-capture retention after a new frame. */
  private thin(capture: Capture): void {
    const frames = capture.frames;
    if (!frames) return;
    const remove = framesToThin(
      frames.map((f) => ({ seq: f.seq, tMs: Date.parse(f.t), kind: f.kind, bytes: f.bytes })),
      this.now(),
      this.settings
    );
    if (remove.size === 0) return;
    const kept: FrameEntry[] = [];
    for (const f of frames) {
      if (!remove.has(f.seq)) {
        kept.push(f);
        continue;
      }
      capture.bytes -= f.bytes;
      this.appendLine(capture, 'frames.jsonl', { deleted: f.seq });
      void fsp.rm(path.join(capture.dir, 'frames', f.file), { force: true });
    }
    capture.frames = kept;
  }

  private appendLine(capture: Capture, file: string, value: unknown): void {
    const line = `${JSON.stringify(value)}\n`;
    const target = path.join(capture.dir, file);
    const write = () =>
      fsp.appendFile(target, line).catch((error) => this.log(`append:${file}`, error));
    if (capture.live) {
      capture.live.writeChain = capture.live.writeChain.then(write);
    } else {
      void write();
    }
  }

  /** Read frames.jsonl (and scores, alerts) of a capture into memory. */
  private async loadIndex(capture: Capture): Promise<void> {
    if (capture.frames) return;
    const frames = new Map<number, FrameEntry>();
    await forEachJsonLine(path.join(capture.dir, 'frames.jsonl'), (v) => {
      if (typeof v.deleted === 'number') frames.delete(v.deleted);
      else if (typeof v.seq === 'number' && typeof v.file === 'string') {
        frames.set(v.seq, {
          seq: v.seq,
          t: String(v.t),
          kind: v.kind as FrameKind,
          layer: (v.layer as number | null) ?? null,
          totalLayers: (v.totalLayers as number | null) ?? null,
          progress: (v.progress as number | null) ?? null,
          z: (v.z as number | null) ?? null,
          file: v.file,
          bytes: Number(v.bytes) || 0,
        });
      }
    });
    capture.frames = [...frames.values()].sort((a, b) => a.seq - b.seq);
    capture.scores = new Map();
    await forEachJsonLine(path.join(capture.dir, 'detections.jsonl'), (v) => {
      if (typeof v.seq === 'number' && typeof v.score === 'number') {
        capture.scores?.set(v.seq, v.score);
      }
    });
    capture.alerts = await readAlerts(path.join(capture.dir, 'alerts.jsonl'));
    for (const a of capture.alerts)
      this.lastEventId = Math.max(this.lastEventId, a.alertId, a.response?.responseId ?? 0);
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  private newestFinished(): Capture | undefined {
    const cutoff = this.now() - this.settings.keepFinishedMs;
    let best: Capture | undefined;
    for (const c of this.captures.values()) {
      if (c.live || c.meta.endedAt === null || this.orphans.has(c)) continue;
      const ended = Date.parse(c.meta.endedAt);
      if (ended < cutoff) continue;
      if (!best || ended > Date.parse(best.meta.endedAt as string)) best = c;
    }
    return best;
  }

  /** The running capture of the context, else the newest finished one under 24 h. */
  private async currentCapture(contextId: string | undefined): Promise<Capture | undefined> {
    const open = contextId ? this.openByContext.get(contextId) : undefined;
    const capture =
      open ??
      (contextId ? undefined : [...this.openByContext.values()][0]) ??
      this.newestFinished();
    if (!capture) return undefined;
    for (const other of this.captures.values()) {
      if (other !== capture && !other.live && other.frames) {
        other.frames = null;
        other.scores = null;
        other.alerts = null;
      }
    }
    await this.loadIndex(capture);
    return capture;
  }

  async getCurrent(contextId: string | undefined) {
    await this.start(false);
    const capture = await this.currentCapture(contextId);
    if (!capture) return { capture: null, frames: [] };
    const scores = capture.scores ?? new Map<number, number>();
    return {
      capture: {
        id: capture.meta.id,
        jobName: capture.meta.jobName,
        fileName: capture.meta.fileName,
        active: capture.live !== null,
        startedAt: capture.meta.startedAt,
        endedAt: capture.meta.endedAt,
        endState: capture.meta.endState,
        reported: capture.meta.report !== null,
        totalLayers: capture.meta.totalLayers ?? null,
      },
      frames: (capture.frames ?? []).map((f) => ({
        seq: f.seq,
        t: f.t,
        kind: f.kind,
        layer: f.layer,
        totalLayers: f.totalLayers,
        progress: f.progress,
        z: f.z,
        file: f.file,
        score: scores.get(f.seq) ?? null,
      })),
    };
  }

  /** Path of a frame of a capture or of a bundle on this host, or null. */
  async framePath(id: string, file: string): Promise<string | null> {
    if (!isValidCaptureId(id) || !isValidFrameFile(file)) return null;
    for (const root of [this.capturesDir, this.reportsDir]) {
      const candidate = path.join(root, id, 'frames', file);
      if (path.dirname(path.dirname(path.dirname(candidate))) !== root) return null;
      const stats = await fsp.stat(candidate).catch(() => null);
      if (stats?.isFile()) return candidate;
    }
    return null;
  }

  /** One event frame when the user opens the report dialog. */
  async reportOpened(contextId: string | undefined) {
    await this.start(false);
    const capture = contextId
      ? this.openByContext.get(contextId)
      : [...this.openByContext.values()][0];
    if (!capture?.live || capture.live.closing) return null;
    const data = this.lastData.get(capture.live.contextId);
    if (!data) return null;
    const entry = await this.queueFrame(capture, data, 'event', 0, 'report-opened', true);
    if (!entry) return null;
    const { bytes: _bytes, ...frame } = entry;
    return { ...frame, score: null };
  }

  // -------------------------------------------------------------------------
  // Reports and bundles
  // -------------------------------------------------------------------------

  /**
   * Store a user report. The caller performs pause / cancel afterwards and may record the
   * result with {@link recordActionResult}.
   */
  async report(input: {
    captureId: string;
    categories: ReportCategory[];
    text: string;
    startedAtSeq: number | null;
    action: ReportAction;
  }): Promise<{ reportId: string; dispatch: 'at-print-end' | 'now'; contextId: string | null }> {
    await this.start(false);
    const capture = isValidCaptureId(input.captureId)
      ? this.captures.get(input.captureId)
      : undefined;
    if (!capture || this.orphans.has(capture)) throw new CaptureError('Capture not found', 404);
    if (capture.meta.report && !capture.live)
      throw new CaptureError('Capture is already reported', 409);
    capture.meta.report = {
      source: 'user',
      createdAt: new Date(this.now()).toISOString(),
      categories: input.categories,
      text: input.text,
      startedAtSeq: input.startedAtSeq,
      action: input.action,
    };
    await writeJsonAtomic(path.join(capture.dir, 'capture.json'), capture.meta);
    if (capture.live) {
      return {
        reportId: capture.meta.id,
        dispatch: 'at-print-end',
        contextId: capture.live.contextId,
      };
    }
    await this.dispatch(capture);
    return { reportId: capture.meta.id, dispatch: 'now', contextId: null };
  }

  async recordActionResult(captureId: string, result: { success: boolean; error?: string }) {
    const capture = this.captures.get(captureId);
    if (!capture?.meta.report) return;
    capture.meta.report.actionResult = result;
    await writeJsonAtomic(path.join(capture.dir, 'capture.json'), capture.meta);
  }

  /** Move the capture into failure-reports and write the bundle files (state.json last). */
  private async dispatch(capture: Capture): Promise<void> {
    if (capture.live) return;
    const target = path.join(this.reportsDir, capture.meta.id);
    await fsp.mkdir(this.reportsDir, { recursive: true });
    await fsp.rename(capture.dir, target);
    this.captures.delete(capture.meta.id);
    capture.dir = target;
    await this.writeBundleFiles(target, capture.meta);
    console.log(`[PrintCapture] Failure report bundle ready: ${target}`);
  }

  private async writeBundleFiles(dir: string, meta: CaptureMeta): Promise<void> {
    let libraryPath: string | null = null;
    let gcodeSha256: string | null = null;
    let gcodeFile: string | null = null;
    const libraryFile = meta.fileName ? this.env.libraryFile(meta.fileName) : null;
    if (libraryFile && (await fsp.stat(libraryFile).catch(() => null))?.isFile()) {
      libraryPath = libraryFile;
      gcodeSha256 = await sha256File(libraryFile);
      const ext = path.extname(libraryFile).toLowerCase() === '.3mf' ? '.3mf' : '.gcode';
      const linkName = `job${ext}`;
      await fsp.rm(path.join(dir, linkName), { force: true });
      try {
        await fsp.link(libraryFile, path.join(dir, linkName));
        gcodeFile = linkName;
      } catch (error) {
        this.log('link', error);
      }
    }

    const frames = new Map<number, Record<string, unknown>>();
    await forEachJsonLine(path.join(dir, 'frames.jsonl'), (v) => {
      if (typeof v.deleted === 'number') frames.delete(v.deleted);
      else if (typeof v.seq === 'number') frames.set(v.seq, v);
    });
    const exists = async (name: string) =>
      (await fsp.stat(path.join(dir, name)).catch(() => null)) !== null;
    const manifest = {
      schema: 1,
      id: meta.id,
      job: {
        name: meta.jobName,
        fileName: meta.fileName,
        libraryPath,
        gcodeSha256,
        gcodeFile,
        totalLayers: meta.totalLayers ?? null,
      },
      printer: { model: meta.printerModel, serial: meta.printerSerial },
      materialStation: {
        atStart: meta.materialStationAtStart,
        atEnd: meta.materialStationAtEnd ?? null,
      },
      startedAt: meta.startedAt,
      endedAt: meta.endedAt,
      endState: meta.endState,
      report: meta.report,
      frames: [...frames.values()].sort((a, b) => (a.seq as number) - (b.seq as number)),
      timeline: 'timeline.jsonl',
      detections: (await exists('detections.jsonl')) ? 'detections.jsonl' : null,
      alerts: (await exists('alerts.jsonl')) ? 'alerts.jsonl' : null,
      captureSettings: this.settings,
      webuiCommit: typeof __FFUI_COMMIT__ === 'string' ? __FFUI_COMMIT__ : null,
    };
    await writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
    await writeJsonAtomic(path.join(dir, 'state.json'), {
      state: 'pending',
      since: new Date(this.now()).toISOString(),
    });
  }

  /** Bundles still on this host plus reported captures waiting for the print end. */
  async listReports() {
    await this.start(false);
    const reports: Record<string, unknown>[] = [];
    for (const c of this.captures.values()) {
      if (!c.meta.report) continue;
      reports.push({ id: c.meta.id, status: 'waiting-for-print-end', ...reportSummary(c.meta) });
    }
    for (const name of await fsp.readdir(this.reportsDir).catch(() => [] as string[])) {
      if (!isValidCaptureId(name)) continue;
      const dir = path.join(this.reportsDir, name);
      const state = await readJson<{ state: string; since: string }>(path.join(dir, 'state.json'));
      const meta = await readJson<CaptureMeta>(path.join(dir, 'capture.json'));
      if (!state || !meta) continue;
      reports.push({ id: name, status: state.state, since: state.since, ...reportSummary(meta) });
    }
    return reports;
  }

  // -------------------------------------------------------------------------
  // Detector scores and alerts
  // -------------------------------------------------------------------------

  async addScores(captureId: string, scores: ScoreInput[], model: string): Promise<number> {
    await this.start(false);
    const capture = isValidCaptureId(captureId) ? this.captures.get(captureId) : undefined;
    if (!capture) throw new CaptureError('Capture not found', 404);
    const t = new Date(this.now()).toISOString();
    for (const s of scores) {
      capture.scores?.set(s.seq, s.score);
      this.appendLine(capture, 'detections.jsonl', {
        seq: s.seq,
        score: s.score,
        boxes: s.boxes,
        model,
        t,
      });
    }
    return scores.length;
  }

  private nextEventId(): number {
    this.lastEventId = Math.max(this.now(), this.lastEventId + 1);
    return this.lastEventId;
  }

  async addAlert(input: {
    captureId: string;
    source: AlertSource;
    level: AlertLevel;
    seq: number | null;
    score: number | null;
    text: string;
    recommend: AlertRecommend;
    replyTo: number | null;
  }): Promise<PrintAlert> {
    await this.start(false);
    const capture = isValidCaptureId(input.captureId)
      ? this.captures.get(input.captureId)
      : undefined;
    if (!capture) throw new CaptureError('Capture not found', 404);
    await this.loadIndex(capture);
    if (input.replyTo !== null && !capture.alerts?.some((a) => a.alertId === input.replyTo)) {
      throw new CaptureError('replyTo alert not found in this capture', 400);
    }
    const alert: PrintAlert = {
      alertId: this.nextEventId(),
      t: new Date(this.now()).toISOString(),
      ...input,
      response: null,
      autoPauseAt: null,
    };
    capture.alerts?.push(alert);
    const { response: _r, autoPauseAt: _a, ...line } = alert;
    this.appendLine(capture, 'alerts.jsonl', { type: 'alert', ...line });
    return alert;
  }

  async listAlerts(since: number, contextId?: string) {
    await this.start(false);
    const capture = await this.currentCapture(contextId);
    if (!capture) return { captureId: null, latestId: since, alerts: [] as PrintAlert[] };
    const all = capture.alerts ?? [];
    const alerts = all
      .filter((a) => a.alertId > since || (a.response?.responseId ?? 0) > since)
      .map((a) => ({ ...a, autoPauseAt: this.autoPauseAt(capture, a) }));
    const latestId = all.reduce(
      (max, a) => Math.max(max, a.alertId, a.response?.responseId ?? 0),
      since
    );
    return { captureId: capture.meta.id, latestId, alerts };
  }

  async respond(alertId: number, response: AlertResponse): Promise<PrintAlert> {
    await this.start(false);
    for (const capture of this.captures.values()) {
      await this.loadIndexIfOpen(capture);
      const alert = capture.alerts?.find((a) => a.alertId === alertId);
      if (!alert) continue;
      alert.response = {
        responseId: this.nextEventId(),
        response,
        t: new Date(this.now()).toISOString(),
      };
      this.appendLine(capture, 'alerts.jsonl', { type: 'response', alertId, ...alert.response });
      return alert;
    }
    throw new CaptureError('Alert not found', 404);
  }

  private async loadIndexIfOpen(capture: Capture): Promise<void> {
    if (capture.live || capture === this.newestFinished()) await this.loadIndex(capture);
  }

  getAlertSettings(): AlertSettings {
    return { ...this.alertSettings };
  }

  async setAlertSettings(update: Partial<AlertSettings>): Promise<AlertSettings> {
    this.alertSettings = normalizeAlertSettings(update, this.alertSettings);
    await fsp.mkdir(path.dirname(this.settingsFile), { recursive: true });
    await writeJsonAtomic(this.settingsFile, this.alertSettings);
    return this.getAlertSettings();
  }

  /** When auto-pause would pause for this alert, or null. */
  private autoPauseAt(capture: Capture, alert: PrintAlert): string | null {
    if (!this.alertSettings.autoPause || !capture.live) return null;
    if (!this.autoPauseCandidate(capture, alert)) return null;
    return new Date(
      Date.parse(alert.t) + this.alertSettings.autoPauseAfterMin * 60_000
    ).toISOString();
  }

  private autoPauseCandidate(capture: Capture, alert: PrintAlert): boolean {
    const live = capture.live;
    if (!live || alert.response || this.autoPaused.has(alert.alertId)) return false;
    const triggers =
      (alert.source === 'detector' && alert.level === 'failure') ||
      (alert.source === 'c5-print-ops' &&
        (alert.recommend === 'pause' || alert.recommend === 'cancel'));
    if (!triggers) return false;
    // The user paused (and maybe resumed) since the alert: handled by hand.
    if (live.lastPausedAt >= Date.parse(alert.t)) return false;
    // Already auto-paused once (before a restart), or c5-print-ops answered "keep going".
    return !(capture.alerts ?? []).some(
      (a) =>
        a.replyTo === alert.alertId &&
        (a.source === 'auto-pause' || (a.source === 'c5-print-ops' && a.recommend === 'none'))
    );
  }

  private async checkAutoPause(capture: Capture, state: string): Promise<void> {
    const live = capture.live;
    if (!this.alertSettings.autoPause || !live || state !== 'Printing' || !capture.alerts) return;
    const due = capture.alerts.find(
      (a) =>
        this.autoPauseCandidate(capture, a) &&
        this.now() - Date.parse(a.t) >= this.alertSettings.autoPauseAfterMin * 60_000
    );
    if (!due) return;
    this.autoPaused.add(due.alertId);
    const result = await this.env.pause(live.contextId).catch((error) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    const reason = `${due.source} ${due.level} alert ${due.alertId}${due.text ? `: ${due.text}` : ''}`;
    await this.addAlert({
      captureId: capture.meta.id,
      source: 'auto-pause',
      level: 'failure',
      seq: due.seq,
      score: due.score,
      text: result.success
        ? `Paused automatically: ${reason}`
        : `Automatic pause failed (${result.error ?? 'unknown error'}): ${reason}`,
      recommend: 'none',
      replyTo: due.alertId,
    });
    console.log(
      `[PrintCapture] Auto-pause for alert ${due.alertId}: ${result.success ? 'paused' : result.error}`
    );
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  sweep(): Promise<void> {
    const run = async () => {
      const ids = capturesToDelete(
        [...this.captures.values()]
          .filter((c) => !this.orphans.has(c))
          .map((c) => ({
            id: c.meta.id,
            startedAt: Date.parse(c.meta.startedAt),
            endedAt: c.meta.endedAt === null ? null : Date.parse(c.meta.endedAt),
            endState: c.meta.endState,
            reported: c.meta.report !== null,
            bytes: c.bytes,
          })),
        this.now(),
        this.settings
      );
      for (const id of ids) {
        const capture = this.captures.get(id);
        if (!capture || capture.live) continue;
        this.captures.delete(id);
        await fsp.rm(capture.dir, { recursive: true, force: true });
        console.log(`[PrintCapture] Deleted capture ${id}`);
      }
    };
    this.sweeping = this.sweeping.then(run, run).catch((error) => this.log('sweep', error));
    return this.sweeping;
  }

  private log(key: string, message: unknown): void {
    const now = this.now();
    if (now - (this.lastLog.get(key) ?? 0) < LOG_EVERY_MS) return;
    this.lastLog.set(key, now);
    const text = message instanceof Error ? message.message : String(message);
    console.warn(`[PrintCapture] ${text}`);
  }
}

function reportSummary(meta: CaptureMeta) {
  return {
    jobName: meta.jobName,
    fileName: meta.fileName,
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    endState: meta.endState,
    source: meta.report?.source ?? null,
    createdAt: meta.report?.createdAt ?? null,
    categories: meta.report?.categories ?? [],
    text: meta.report?.text ?? '',
    action: meta.report?.action ?? 'none',
  };
}

async function readAlerts(file: string): Promise<PrintAlert[]> {
  const alerts = new Map<number, PrintAlert>();
  await forEachJsonLine(file, (v) => {
    if (v.type === 'alert' && typeof v.alertId === 'number') {
      const { type: _t, ...rest } = v;
      alerts.set(v.alertId, {
        ...(rest as unknown as PrintAlert),
        response: null,
        autoPauseAt: null,
      });
    } else if (v.type === 'response' && typeof v.alertId === 'number') {
      const alert = alerts.get(v.alertId);
      if (alert) {
        alert.response = {
          responseId: Number(v.responseId),
          response: v.response as AlertResponse,
          t: String(v.t),
        };
      }
    }
  });
  return [...alerts.values()];
}

export function normalizeAlertSettings(
  input: Partial<AlertSettings>,
  current: AlertSettings
): AlertSettings {
  const minutes = Number(input.autoPauseAfterMin ?? current.autoPauseAfterMin);
  return {
    autoPause: typeof input.autoPause === 'boolean' ? input.autoPause : current.autoPause,
    autoPauseAfterMin:
      Number.isInteger(minutes) && minutes >= 1 && minutes <= 60
        ? minutes
        : current.autoPauseAfterMin,
  };
}

// ---------------------------------------------------------------------------
// Real server
// ---------------------------------------------------------------------------

export function createServerCaptureEnvironment(): CaptureEnvironment {
  const backends = getPrinterBackendManager();
  const go2rtc = getGo2rtcService();
  return {
    frameUrl: (contextId) => (go2rtc.isRunning() ? go2rtc.getStreamMjpegUrl(contextId) : null),
    readZ: async (contextId) => {
      const backend = backends.getBackendForContext(contextId);
      return backend instanceof Creator5Backend ? backend.getToolheadZ() : null;
    },
    printer: (contextId) => {
      const details = backends.getPrinterDetailsForContext(contextId);
      return {
        serial: details?.SerialNumber || null,
        model: details?.modelType ?? details?.printerModel ?? null,
      };
    },
    libraryFile: (fileName) => {
      try {
        return getFileLibraryService().resolvePath(path.basename(fileName));
      } catch {
        return null;
      }
    },
    pause: async (contextId) => {
      const result = await backends.pauseJob(contextId);
      return { success: result.success, error: result.error };
    },
  };
}

let instance: PrintCaptureService | null = null;

/** The service for DATA_DIR, fed by the polling coordinator for every watched context. */
export function getPrintCaptureService(): PrintCaptureService {
  if (!instance) {
    const service = new PrintCaptureService(getDataPath(), createServerCaptureEnvironment());
    getMultiContextPollingCoordinator().on('polling-data', (contextId, data) =>
      service.handlePollingData(contextId, data)
    );
    instance = service;
  }
  return instance;
}
