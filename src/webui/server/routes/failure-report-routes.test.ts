/**
 * @fileoverview Route tests for print capture, failure reports and print alerts.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import express from 'express';
import { PrintCaptureService } from '../../../services/PrintCaptureService';
import { CAPTURE_SETTINGS } from '../../../services/print-capture-retention';
import { pollingData, startFrameServer } from '../../../services/print-capture-test-helpers';
import { registerFailureReportRoutes } from './failure-report-routes';
import { startTestServer, type TestServerHandle } from './test-server';

describe('failure-report-routes', () => {
  let dir: string;
  let server: TestServerHandle;
  let frames: Awaited<ReturnType<typeof startFrameServer>>;
  let service: PrintCaptureService;
  let calls: string[];

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ffui-reportroutes-'));
    frames = await startFrameServer();
    calls = [];
    service = new PrintCaptureService(
      dir,
      {
        frameUrl: () => frames.url,
        readZ: async () => null,
        printer: () => ({ serial: 'SN1', model: 'creator-5' }),
        libraryFile: () => null,
        pause: async () => ({ success: true }),
      },
      { ...CAPTURE_SETTINGS, eventBurstGapMs: 0, minFreeDiskBytes: 0 }
    );
    await service.start(false);
    service.watchContext('ctx');
    server = await startTestServer((app: express.Application) => {
      const router = express.Router();
      registerFailureReportRoutes(router, service, {
        activeContext: () => 'ctx',
        pause: async (id) => {
          calls.push(`pause:${id}`);
          return { success: true };
        },
        cancel: async (id) => {
          calls.push(`cancel:${id}`);
          return { success: true };
        },
      });
      app.use('/api', router);
    });
  });

  afterEach(async () => {
    service.stop();
    await server.close();
    await frames.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const api = (url: string) => `${server.baseUrl}/api${url}`;
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON reads in assertions
  type Json = Record<string, any>;
  const getJson = async (url: string) => (await (await fetch(api(url))).json()) as Json;
  const post = (url: string, body: unknown) =>
    fetch(api(url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const printing = async (layer: number, state = 'Printing') => {
    service.handlePollingData('ctx', pollingData(state, { file: 'cube.gcode', layer }));
    await service.settled();
  };

  it('serves the current capture and its frames, and rejects bad frame paths', async () => {
    expect(await getJson('/print-capture/current')).toEqual({
      success: true,
      capture: null,
      frames: [],
    });
    await printing(1);
    const current = await getJson('/print-capture/current');
    expect(current.capture).toMatchObject({ active: true, reported: false });
    expect(current.frames).toHaveLength(1);
    const { id } = current.capture;
    const ok = await fetch(api(`/print-capture/${id}/frames/${current.frames[0].file}`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/jpeg');
    expect((await ok.arrayBuffer()).byteLength).toBeGreaterThan(0);

    for (const bad of [
      `/print-capture/${id}/frames/..%2Fcapture.json`,
      `/print-capture/${id}/frames/000001_layer_L1.jpg.tmp`,
      `/print-capture/..%2F..%2Fetc/frames/000001_layer_L1.jpg`,
      `/print-capture/${id}/frames/%2E%2E%2F%2E%2E%2Fcapture.json`,
    ]) {
      expect((await fetch(api(bad))).status).toBe(404);
    }

    const opened = (await (await post('/print-capture/current/report-opened', {})).json()) as Json;
    expect(opened.frame).toMatchObject({ seq: 2, kind: 'event' });
  });

  it('stores a report on a running print, pauses, and dispatches at print end', async () => {
    await printing(1);
    const { capture } = await getJson('/print-capture/current');
    expect(
      (await post('/failure-reports', { captureId: capture.id, categories: ['bogus'] })).status
    ).toBe(400);

    const res = await post('/failure-reports', {
      captureId: capture.id,
      categories: ['detached', 'other'],
      text: 'came loose',
      startedAtSeq: 1,
      action: 'pause',
    });
    expect(await res.json()).toMatchObject({
      success: true,
      reportId: capture.id,
      dispatch: 'at-print-end',
      actionResult: { success: true },
    });
    expect(calls).toEqual(['pause:ctx']);
    expect((await getJson('/failure-reports')).reports).toEqual([
      expect.objectContaining({
        id: capture.id,
        status: 'waiting-for-print-end',
        categories: ['detached', 'other'],
      }),
    ]);

    await printing(1, 'Cancelled');
    const reports = (await getJson('/failure-reports')).reports;
    expect(reports).toEqual([
      expect.objectContaining({ id: capture.id, status: 'pending', endState: 'cancelled' }),
    ]);
    // frames stay reachable from the bundle
    const frame = await fetch(api(`/print-capture/${capture.id}/frames/000001_layer_L1.jpg`));
    expect(frame.status).toBe(200);
  });

  it('dispatches at once for a finished capture', async () => {
    await printing(1);
    await printing(1, 'Completed');
    const { capture } = await getJson('/print-capture/current');
    expect(capture).toMatchObject({ active: false, endState: 'completed' });
    const res = await post('/failure-reports', {
      captureId: capture.id,
      categories: ['stringing'],
      action: 'cancel',
    });
    expect(await res.json()).toMatchObject({ reportId: capture.id, dispatch: 'now' });
    expect(calls).toEqual([]);
    const state = JSON.parse(
      await fsp.readFile(path.join(dir, 'failure-reports', capture.id, 'state.json'), 'utf8')
    );
    expect(state.state).toBe('pending');
    expect((await getJson('/print-capture/current')).capture).toBeNull();
  });

  it('takes detector scores and alerts with responses', async () => {
    await printing(1);
    const { capture } = await getJson('/print-capture/current');
    const scored = await post(`/print-capture/${capture.id}/scores`, {
      model: 'obico',
      scores: [{ seq: 1, score: 0.42, boxes: [[0.1, 0.2, 0.3, 0.4, 0.42]] }],
    });
    expect(await scored.json()).toEqual({ success: true, stored: 1 });
    expect(
      (await post(`/print-capture/${capture.id}/scores`, { scores: [{ seq: 1, score: 2 }] })).status
    ).toBe(400);
    expect((await getJson('/print-capture/current')).frames[0].score).toBe(0.42);

    const created = (await (
      await post('/print-alerts', {
        captureId: capture.id,
        source: 'detector',
        level: 'warning',
        seq: 1,
        score: 1.36,
        text: 'possible spaghetti',
      })
    ).json()) as Json;
    const list = await getJson('/print-alerts?since=0');
    expect(list).toMatchObject({ captureId: capture.id, latestId: created.alertId });
    expect(list.alerts[0]).toMatchObject({
      alertId: created.alertId,
      level: 'warning',
      recommend: 'none',
      response: null,
    });

    await post(`/print-alerts/${created.alertId}/response`, { response: 'dismissed-ok' });
    const after = await getJson(`/print-alerts?since=${created.alertId}`);
    expect(after.alerts[0].response.response).toBe('dismissed-ok');

    const lines = (
      await fsp.readFile(path.join(dir, 'print-captures', capture.id, 'detections.jsonl'), 'utf8')
    )
      .trim()
      .split('\n');
    expect(JSON.parse(lines[0])).toMatchObject({ seq: 1, score: 0.42, model: 'obico' });

    const put = await fetch(api('/print-alerts/settings'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoPause: true, autoPauseAfterMin: 61 }),
    });
    expect(put.status).toBe(400);
  });
});
