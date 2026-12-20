/**
 * @fileoverview Print capture client: the photos the server takes during a print (CONTRACT.md section 2).
 *
 * Loads the current capture (running, or finished less than 24 h ago) and its frame list, and
 * fetches frame images with the auth header into object URLs. Only a few images are kept; the
 * rest are revoked, so scrubbing through thousands of frames never holds them in memory.
 */

import { apiRequest, buildAuthHeaders } from '../core/Transport.js';

export type FrameKind = 'layer' | 'time' | 'event';

export interface CaptureFrame {
  seq: number;
  t: string;
  kind: FrameKind;
  layer: number | null;
  totalLayers: number | null;
  progress: number | null;
  z: number | null;
  file: string;
  /** Latest detector score 0..1 (CONTRACT.md section 6), null or absent when not scored. */
  score?: number | null;
}

export interface CaptureInfo {
  id: string;
  jobName: string;
  active: boolean;
  startedAt: string;
  endedAt: string | null;
  endState: string | null;
  reported: boolean;
}

export interface CurrentCapture {
  capture: CaptureInfo | null;
  frames: CaptureFrame[];
}

export async function fetchCurrentCapture(): Promise<CurrentCapture> {
  const data = await apiRequest<Partial<CurrentCapture>>('/api/print-capture/current');
  return { capture: data.capture ?? null, frames: data.frames ?? [] };
}

const KEEP_IMAGES = 6;
const images = new Map<string, Promise<string>>();

function frameKey(captureId: string, file: string): string {
  return `${captureId}/${file}`;
}

/** Object URL of a frame image. Keeps the last few; older ones are revoked. */
export function loadFrameImage(captureId: string, file: string): Promise<string> {
  const key = frameKey(captureId, file);
  const cached = images.get(key);
  if (cached) {
    images.delete(key);
    images.set(key, cached);
    return cached;
  }
  const url = `/api/print-capture/${encodeURIComponent(captureId)}/frames/${encodeURIComponent(file)}`;
  const pending = fetch(url, { headers: buildAuthHeaders() }).then(async (response) => {
    if (!response.ok) throw new Error(`Photo not available (${response.status})`);
    return URL.createObjectURL(await response.blob());
  });
  pending.catch(() => images.delete(key));
  images.set(key, pending);
  while (images.size > KEEP_IMAGES) {
    const [oldest, oldUrl] = images.entries().next().value as [string, Promise<string>];
    images.delete(oldest);
    void oldUrl.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  return pending;
}

const KIND_LABELS: Record<FrameKind, string> = {
  layer: 'New layer',
  time: 'Timed',
  event: 'Event',
};

export function frameKindLabel(kind: FrameKind): string {
  return KIND_LABELS[kind] ?? kind;
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
