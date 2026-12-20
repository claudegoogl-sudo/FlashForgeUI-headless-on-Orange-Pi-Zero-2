/**
 * @fileoverview PrintCaptureService tests: capture lifecycle against a fake go2rtc frame server,
 * bundle creation, restart during a print, camera failures and auto-pause.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type { PollingData } from '../types/polling';
import { type CaptureEnvironment, PrintCaptureService, sha256File } from './PrintCaptureService';
import { CAPTURE_SETTINGS } from './print-capture-retention';
import { pollingData, startFrameServer } from './print-capture-test-helpers';

const SETTINGS = { ...CAPTURE_SETTINGS, eventBurstGapMs: 0, minFreeDiskBytes: 0 };

describe('PrintCaptureService', () => {
  let dir: string;
  let frames: Awaited<ReturnType<typeof startFrameServer>>;
  let clock: number;
  let pauses: string[];
  let frameUrl: string | null;
  let env: CaptureEnvironment;
  const services: PrintCaptureService[] = [];

  const create = async () => {
    const service = new PrintCaptureService(dir, env, SETTINGS, () => clock);
    services.push(service);
    await service.start(false);
    service.watchContext('ctx');
    return service;
  };
  const feed = async (service: PrintCaptureService, data: PollingData, advanceMs = 2500) => {
    clock += advanceMs;
    service.handlePollingData('ctx', data);
    await service.settled();
  };
  const captureDirs = () => fsp.readdir(path.join(dir, 'print-captures'));
  const reportDirs = () => fsp.readdir(path.join(dir, 'failure-reports'));
  const readLines = async (file: string) =>
    (await fsp.readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ffui-capture-'));
    await fsp.mkdir(path.join(dir, 'library'));
    await fsp.writeFile(path.join(dir, 'library', 'cube.gcode'), 'G28\nG1 Z0.2\n');
    frames = await startFrameServer();
    clock = Date.UTC(2026, 11, 21, 10, 0, 0);
    pauses = [];
    frameUrl = frames.url;
    env = {
      frameUrl: () => frameUrl,
      readZ: async () => 1.2,
      printer: () => ({ serial: 'SN1', model: 'creator-5' }),
      libraryFile: (name) => path.join(dir, 'library', path.basename(name)),
      pause: async (contextId) => {
        pauses.push(contextId);
        return { success: true };
      },
    };
  });

  afterEach(async () => {
    for (const s of services.splice(0)) s.stop();
    await frames.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('captures a print and bundles the report at print end', async () => {
    const service = await create();
    await feed(service, pollingData('Heating', { file: 'cube.gcode' }));
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }));
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 2 }));
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 2 }), 11_000);
    const [id] = await captureDirs();
    expect(id).toMatch(/^\d{8}-\d{6}_cube$/);

    const current = await service.getCurrent('ctx');
    expect(current.capture).toMatchObject({
      id,
      active: true,
      reported: false,
      jobName: 'cube.gcode',
    });
    expect(current.frames.map((f) => f.kind)).toEqual(['time', 'layer', 'layer', 'time']);
    expect(current.frames[1]).toMatchObject({
      seq: 2,
      layer: 1,
      z: 1.2,
      file: '000002_layer_L1.jpg',
    });

    const report = await service.report({
      captureId: id,
      categories: ['spaghetti'],
      text: 'mess at the tower',
      startedAtSeq: 2,
      action: 'none',
    });
    expect(report).toEqual({ reportId: id, dispatch: 'at-print-end', contextId: 'ctx' });

    await feed(service, pollingData('Completed', { file: 'cube.gcode', pct: 100 }));
    expect(await captureDirs()).toEqual([]);
    const bundle = path.join(dir, 'failure-reports', id);
    const manifest = JSON.parse(await fsp.readFile(path.join(bundle, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({
      schema: 1,
      id,
      endState: 'completed',
      job: {
        fileName: 'cube.gcode',
        gcodeFile: 'job.gcode',
        gcodeSha256: await sha256File(path.join(dir, 'library', 'cube.gcode')),
        totalLayers: 100,
      },
      printer: { model: 'creator-5', serial: 'SN1' },
      report: { source: 'user', categories: ['spaghetti'], startedAtSeq: 2 },
      timeline: 'timeline.jsonl',
    });
    expect(manifest.materialStation.atStart.activeSlot).toBe(2);
    // 4 frames + 3 completion event frames, all files present
    expect(manifest.frames.map((f: { kind: string }) => f.kind)).toEqual([
      'time',
      'layer',
      'layer',
      'time',
      'event',
      'event',
      'event',
    ]);
    const jpgs = await fsp.readdir(path.join(bundle, 'frames'));
    expect(jpgs.sort()).toEqual(manifest.frames.map((f: { file: string }) => f.file).sort());
    // hard link, not a copy
    const [a, b] = await Promise.all([
      fsp.stat(path.join(bundle, 'job.gcode')),
      fsp.stat(path.join(dir, 'library', 'cube.gcode')),
    ]);
    expect(a.ino).toBe(b.ino);
    const state = JSON.parse(await fsp.readFile(path.join(bundle, 'state.json'), 'utf8'));
    expect(state.state).toBe('pending');
    expect((await readLines(path.join(bundle, 'timeline.jsonl'))).length).toBeGreaterThanOrEqual(2);
  });

  it('skips frames without throwing when go2rtc fails or is not ready', async () => {
    const service = await create();
    frames.state.status = 500;
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }));
    frameUrl = null;
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 2 }));
    const [id] = await captureDirs();
    expect(await fsp.readdir(path.join(dir, 'print-captures', id, 'frames'))).toEqual([]);
    expect((await service.getCurrent('ctx')).frames).toEqual([]);
    frames.state.status = 200;
    frameUrl = frames.url;
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 3 }));
    expect((await service.getCurrent('ctx')).frames.map((f) => f.seq)).toEqual([1]);
  });

  it('continues the same capture after a restart, and closes it for another job', async () => {
    const first = await create();
    await feed(first, pollingData('Printing', { file: 'cube.gcode', layer: 1, elapsed: 60 }));
    await feed(first, pollingData('Printing', { file: 'cube.gcode', layer: 2, elapsed: 63 }));
    first.stop();
    const [id] = await captureDirs();

    const second = await create();
    await feed(
      second,
      pollingData('Printing', { file: 'cube.gcode', layer: 3, elapsed: 70 }),
      5000
    );
    expect(await captureDirs()).toEqual([id]);
    const current = await second.getCurrent('ctx');
    expect(current.capture?.id).toBe(id);
    expect(current.frames.map((f) => f.seq)).toEqual([1, 2, 3]);

    second.stop();
    const third = await create();
    await feed(third, pollingData('Printing', { file: 'other.gcode', layer: 1 }), 60_000);
    const dirs = await captureDirs();
    expect(dirs).toHaveLength(2);
    const old = JSON.parse(
      await fsp.readFile(path.join(dir, 'print-captures', id, 'capture.json'), 'utf8')
    );
    expect(old.endState).toBe('unknown');
    expect(old.endedAt).not.toBeNull();
  });

  it('bundles automatically on a printer error', async () => {
    const service = await create();
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }));
    await feed(service, pollingData('Error', { file: 'cube.gcode' }));
    const [id] = await reportDirs();
    const manifest = JSON.parse(
      await fsp.readFile(path.join(dir, 'failure-reports', id, 'manifest.json'), 'utf8')
    );
    expect(manifest.report.source).toBe('auto-error');
    expect(manifest.endState).toBe('error');
  });

  it('pauses once for an unanswered failure alert when auto-pause is on', async () => {
    const service = await create();
    await service.setAlertSettings({ autoPause: true, autoPauseAfterMin: 1 });
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }));
    const [id] = await captureDirs();
    const alert = await service.addAlert({
      captureId: id,
      source: 'detector',
      level: 'failure',
      seq: 1,
      score: 0.9,
      text: 'spaghetti',
      recommend: 'pause',
      replyTo: null,
    });
    const listed = await service.listAlerts(0, 'ctx');
    expect(listed.alerts[0].autoPauseAt).toBe(new Date(Date.parse(alert.t) + 60_000).toISOString());

    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }), 30_000);
    expect(pauses).toEqual([]);
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }), 31_000);
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }), 5_000);
    expect(pauses).toEqual(['ctx']);
    const after = await service.listAlerts(alert.alertId, 'ctx');
    expect(after.alerts).toHaveLength(1);
    expect(after.alerts[0]).toMatchObject({ source: 'auto-pause', replyTo: alert.alertId });
    expect(after.alerts[0].text).toMatch(/^Paused automatically: /);

    // "Looks fine" stops it for a later alert
    const second = await service.addAlert({ ...alert, captureId: id, replyTo: null });
    await service.respond(second.alertId, 'dismissed-ok');
    await feed(service, pollingData('Printing', { file: 'cube.gcode', layer: 1 }), 120_000);
    expect(pauses).toEqual(['ctx']);
  });
});
