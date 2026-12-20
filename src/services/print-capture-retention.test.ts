/**
 * @fileoverview Tests for the print capture retention rules (pure functions).
 */
import { describe, expect, it } from '@jest/globals';
import {
  CAPTURE_SETTINGS,
  type CaptureSummary,
  capturesToDelete,
  type FrameRef,
  framesToThin,
} from './print-capture-retention';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

/** One `time` frame every 10 s for `minutes`, ending at NOW. */
function timeFrames(minutes: number, bytes = 50_000): FrameRef[] {
  const count = (minutes * MIN) / 10_000;
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    tMs: NOW - (count - i) * 10_000,
    kind: 'time' as const,
    bytes,
  }));
}

describe('framesToThin', () => {
  it('keeps the last 45 min dense and thins older time frames to 1 per 2 min', () => {
    const frames = timeFrames(90);
    const remove = framesToThin(frames, NOW);
    const kept = frames.filter((f) => !remove.has(f.seq));
    const recent = kept.filter((f) => f.tMs >= NOW - 45 * MIN);
    const old = kept.filter((f) => f.tMs < NOW - 45 * MIN);
    expect(recent).toHaveLength(45 * 6);
    expect(old.length).toBeGreaterThanOrEqual(22);
    expect(old.length).toBeLessThanOrEqual(24);
    for (let i = 1; i < old.length; i++) {
      expect(Math.floor(old[i].tMs / (2 * MIN))).not.toBe(Math.floor(old[i - 1].tMs / (2 * MIN)));
    }
  });

  it('never removes layer or event frames while under the cap, and is stable', () => {
    const extra: FrameRef[] = [
      { seq: 10_001, tMs: NOW - 100 * MIN, kind: 'layer', bytes: 1 },
      { seq: 10_002, tMs: NOW - 100 * MIN, kind: 'event', bytes: 1 },
    ];
    const frames = [...timeFrames(120), ...extra];
    const first = framesToThin(frames, NOW);
    expect(first.has(10_001)).toBe(false);
    expect(first.has(10_002)).toBe(false);
    const kept = frames.filter((f) => !first.has(f.seq));
    expect(framesToThin(kept, NOW).size).toBe(0);
  });

  it('over the cap: old time frames to 1 per 5 min, then every 2nd layer frame from the oldest end', () => {
    const settings = { ...CAPTURE_SETTINGS, maxCaptureFrames: 370 };
    const time = timeFrames(60);
    const layers: FrameRef[] = Array.from({ length: 100 }, (_, i) => ({
      seq: 1000 + i,
      tMs: NOW - 60 * MIN + i * 30_000,
      kind: 'layer',
      bytes: 50_000,
    }));
    const frames = [...time, ...layers];
    const remove = framesToThin(frames, NOW, settings);
    const kept = frames.filter((f) => !remove.has(f.seq));
    expect(kept.length).toBe(370);
    const oldTime = kept.filter((f) => f.kind === 'time' && f.tMs < NOW - 45 * MIN);
    expect(oldTime.length).toBeLessThanOrEqual(4);
    const removedLayers = layers.filter((f) => remove.has(f.seq)).map((f) => f.seq);
    expect(removedLayers.length).toBeGreaterThan(0);
    // every 2nd layer frame from the oldest end, only as many as needed
    expect(removedLayers).toEqual(
      Array.from({ length: removedLayers.length }, (_, i) => 1001 + 2 * i)
    );
    expect(kept.some((f) => f.seq === 1000)).toBe(true);
  });

  it('respects the byte cap too', () => {
    const settings = { ...CAPTURE_SETTINGS, maxCaptureBytes: 10_000_000 };
    const frames = timeFrames(45, 50_000); // 270 recent frames, 13.5 MB, no old ones
    const layers: FrameRef[] = Array.from({ length: 50 }, (_, i) => ({
      seq: 5000 + i,
      tMs: NOW - MIN,
      kind: 'layer',
      bytes: 50_000,
    }));
    const all = [...frames, ...layers];
    const remove = framesToThin(all, NOW, settings);
    // recent time frames stay; only layer frames can go, and it stops when none are left to halve
    expect(frames.every((f) => !remove.has(f.seq))).toBe(true);
    expect(layers.filter((f) => !remove.has(f.seq)).length).toBe(1);
  });
});

describe('capturesToDelete', () => {
  const HOUR = 60 * MIN;
  const c = (
    id: string,
    startH: number,
    endH: number | null,
    extra: Partial<CaptureSummary> = {}
  ) => ({
    id,
    startedAt: NOW - startH * HOUR,
    endedAt: endH === null ? null : NOW - endH * HOUR,
    endState: 'cancelled',
    reported: false,
    bytes: 100,
    ...extra,
  });

  it('deletes finished unreported captures after 24 h', () => {
    expect(
      capturesToDelete([c('a', 30, 25), c('b', 30, 23), c('r', 30, 25, { reported: true })], NOW)
    ).toEqual(['a']);
  });

  it('deletes a completed print when the capture after the next one starts', () => {
    const done = c('done', 5, 4, { endState: 'completed' });
    expect(capturesToDelete([done, c('next', 3, 2)], NOW)).toEqual([]);
    expect(capturesToDelete([done, c('next', 3, 2), c('after', 1, null)], NOW)).toEqual(['done']);
  });

  it('deletes the oldest finished unreported capture first when over the total cap', () => {
    const settings = { ...CAPTURE_SETTINGS, maxTotalCaptureBytes: 250 };
    const list = [
      c('reported', 9, 8, { reported: true }),
      c('old', 7, 6),
      c('mid', 5, 4),
      c('open', 1, null),
    ];
    expect(capturesToDelete(list, NOW, settings)).toEqual(['old', 'mid']);
  });
});
