/**
 * @fileoverview Test helpers for the print capture: fake polling data and a fake go2rtc frame server.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PollingData } from '../types/polling';

const JPEG = Buffer.from('\xff\xd8 fake jpeg \xff\xd9', 'latin1');

export function pollingData(
  state: string,
  job: { file?: string; layer?: number; pct?: number; elapsed?: number } = {}
): PollingData {
  const t = (current: number, target: number) => ({ current, target, isHeating: false });
  return {
    isConnected: true,
    isInitializing: false,
    lastPolled: new Date(),
    thumbnailData: null,
    materialStation: {
      connected: true,
      activeSlot: 2,
      errorMessage: null,
      lastUpdate: new Date(),
      slots: [
        {
          slotId: 2,
          isEmpty: false,
          materialType: 'PETG',
          materialColor: '#ff8800',
          isActive: true,
        },
      ],
    },
    printerStatus: {
      state,
      temperatures: { bed: t(80, 80), extruder: t(250, 250), chamber: t(30, 0) },
      toolTemps: [t(250, 250), t(0, 0)],
      fans: { coolingFan: 0, chamberFan: 0 },
      filtration: { mode: 'none', tvocLevel: 0, available: false },
      settings: { speedOffset: 100 },
      connectionStatus: 'connected',
      lastUpdate: new Date(),
      currentJob: job.file
        ? {
            fileName: job.file,
            displayName: job.file,
            startTime: new Date(),
            isActive: true,
            progress: {
              percentage: job.pct ?? 10,
              currentLayer: job.layer ?? null,
              totalLayers: 100,
              timeRemaining: 60,
              elapsedTime: 0,
              elapsedTimeSeconds: job.elapsed ?? 0,
              weightUsed: 0,
              lengthUsed: 0,
            },
          }
        : null,
    },
  } as unknown as PollingData;
}

export async function startFrameServer() {
  const state = { status: 200, requests: 0 };
  const server = http.createServer((_req, res) => {
    state.requests++;
    res.writeHead(state.status, { 'Content-Type': 'image/jpeg' });
    res.end(state.status === 200 ? JPEG : undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/frame.jpeg?src=c`;
  return { state, url, close: () => new Promise((r) => server.close(r)) };
}
