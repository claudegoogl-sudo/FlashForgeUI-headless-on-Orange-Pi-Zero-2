/**
 * @fileoverview Retention rules of the print capture (CONTRACT.md section 1), as pure functions.
 *
 * - {@link framesToThin}: which frames of one capture to delete after a new frame arrived.
 * - {@link capturesToDelete}: which finished captures to delete (24 h, "after the next one", 3 GB total).
 */

export interface CaptureSettings {
  /** Poll-driven: one `time` frame when this long passed since the last frame. */
  readonly timeFrameIntervalMs: number;
  readonly timelineIntervalMs: number;
  readonly eventBurstFrames: number;
  readonly eventBurstGapMs: number;
  /** All `time` frames younger than this are kept. */
  readonly denseWindowMs: number;
  /** Older `time` frames: one per bucket of this size. */
  readonly sparseBucketMs: number;
  /** Bucket used for older `time` frames once the capture is over its cap. */
  readonly overCapBucketMs: number;
  readonly maxCaptureBytes: number;
  readonly maxCaptureFrames: number;
  /** All captures together (bundles not counted). */
  readonly maxTotalCaptureBytes: number;
  /** A finished capture without a report is deleted after this. */
  readonly keepFinishedMs: number;
  /** No frames are saved while the data disk has less free space than this. */
  readonly minFreeDiskBytes: number;
}

export const CAPTURE_SETTINGS: CaptureSettings = {
  timeFrameIntervalMs: 10_000,
  timelineIntervalMs: 30_000,
  eventBurstFrames: 3,
  eventBurstGapMs: 2_000,
  denseWindowMs: 45 * 60_000,
  sparseBucketMs: 2 * 60_000,
  overCapBucketMs: 5 * 60_000,
  maxCaptureBytes: 250 * 1024 * 1024,
  maxCaptureFrames: 4000,
  maxTotalCaptureBytes: 3 * 1024 * 1024 * 1024,
  keepFinishedMs: 24 * 60 * 60_000,
  minFreeDiskBytes: 1024 * 1024 * 1024,
};

export type FrameKind = 'layer' | 'time' | 'event';

export interface FrameRef {
  readonly seq: number;
  /** Epoch ms. */
  readonly tMs: number;
  readonly kind: FrameKind;
  readonly bytes: number;
}

/**
 * Seqs to delete so the capture follows the retention rules. Frames are in seq order.
 * `layer` and `event` frames are kept, except that `layer` frames go (every 2nd from the
 * oldest end) when thinning the old `time` frames to 1 per 5 min still leaves the capture
 * over its byte or frame cap.
 */
export function framesToThin(
  frames: readonly FrameRef[],
  now: number,
  settings: CaptureSettings = CAPTURE_SETTINGS
): Set<number> {
  const remove = new Set<number>();
  const cutoff = now - settings.denseWindowMs;
  const thinOldTime = (bucketMs: number) => {
    let lastBucket: number | null = null;
    for (const f of frames) {
      if (f.kind !== 'time' || f.tMs >= cutoff || remove.has(f.seq)) continue;
      const bucket = Math.floor(f.tMs / bucketMs);
      if (bucket === lastBucket) remove.add(f.seq);
      lastBucket = bucket;
    }
  };

  thinOldTime(settings.sparseBucketMs);

  let count = 0;
  let bytes = 0;
  for (const f of frames) {
    if (!remove.has(f.seq)) {
      count++;
      bytes += f.bytes;
    }
  }
  const over = () => count > settings.maxCaptureFrames || bytes > settings.maxCaptureBytes;
  const drop = (f: FrameRef) => {
    remove.add(f.seq);
    count--;
    bytes -= f.bytes;
  };
  if (!over()) return remove;

  const before = new Set(remove);
  thinOldTime(settings.overCapBucketMs);
  for (const f of frames) {
    if (remove.has(f.seq) && !before.has(f.seq)) {
      count--;
      bytes -= f.bytes;
    }
  }

  while (over()) {
    const layers = frames.filter((f) => f.kind === 'layer' && !remove.has(f.seq));
    if (layers.length < 2) break;
    for (let i = 1; i < layers.length && over(); i += 2) drop(layers[i]);
  }
  return remove;
}

export interface CaptureSummary {
  readonly id: string;
  /** Epoch ms. */
  readonly startedAt: number;
  /** Epoch ms, null while the capture is open. */
  readonly endedAt: number | null;
  readonly endState: string | null;
  readonly reported: boolean;
  readonly bytes: number;
}

/**
 * Ids of finished, unreported captures to delete, oldest first:
 * - older than 24 h after their end;
 * - a completed print once two newer captures exist ("when the capture after the next one starts");
 * - the oldest ones while all captures together are over the total cap.
 */
export function capturesToDelete(
  captures: readonly CaptureSummary[],
  now: number,
  settings: CaptureSettings = CAPTURE_SETTINGS
): string[] {
  const byStart = [...captures].sort((a, b) => a.startedAt - b.startedAt);
  const deletable = (c: CaptureSummary) => c.endedAt !== null && !c.reported;
  const remove = new Set<string>();
  byStart.forEach((c, index) => {
    if (!deletable(c)) return;
    const newer = byStart.length - 1 - index;
    if (
      now - (c.endedAt as number) >= settings.keepFinishedMs ||
      (c.endState === 'completed' && newer >= 2)
    ) {
      remove.add(c.id);
    }
  });
  let total = byStart.reduce((sum, c) => (remove.has(c.id) ? sum : sum + c.bytes), 0);
  for (const c of byStart) {
    if (total <= settings.maxTotalCaptureBytes) break;
    if (deletable(c) && !remove.has(c.id)) {
      remove.add(c.id);
      total -= c.bytes;
    }
  }
  return byStart.filter((c) => remove.has(c.id)).map((c) => c.id);
}
