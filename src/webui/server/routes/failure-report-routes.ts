/**
 * @fileoverview Print capture, failure report and print alert routes (CONTRACT.md sections 2, 6, 6b).
 *
 * - GET  /print-capture/current                   running capture (else newest finished < 24 h) + frame index
 * - POST /print-capture/current/report-opened     one `event` frame when the report dialog opens
 * - GET  /print-capture/:id/frames/:file          frame JPEG (names validated, no path parts)
 * - POST /print-capture/:id/scores                detector scores -> detections.jsonl
 * - POST /failure-reports                         store a report, pause / cancel, dispatch now or at print end
 * - GET  /failure-reports                         bundles on this host + reports waiting for the print end
 * - GET|PUT /print-alerts/settings                auto-pause switch and minutes
 * - POST /print-alerts, GET /print-alerts?since=  alerts of the current capture
 * - POST /print-alerts/:id/response               user response (record only; the UI pauses / cancels itself)
 */

import type { Response, Router } from 'express';
import { getPrinterBackendManager } from '../../../managers/PrinterBackendManager';
import { getPrinterContextManager } from '../../../managers/PrinterContextManager';
import {
  type AlertLevel,
  type AlertRecommend,
  type AlertResponse,
  type AlertSource,
  CaptureError,
  getPrintCaptureService,
  type PrintCaptureService,
  REPORT_CATEGORIES,
  type ReportAction,
  type ReportCategory,
  type ScoreInput,
} from '../../../services/PrintCaptureService';
import { toAppError } from '../../../utils/error.utils';
import type { AuthenticatedRequest } from '../auth-middleware';
import { sendErrorResponse } from './route-helpers';

/** Printer control used by the routes; injected so it can be tested. */
export interface ReportPrinterActions {
  activeContext(): string | undefined;
  pause(contextId: string): Promise<{ success: boolean; error?: string }>;
  cancel(contextId: string): Promise<{ success: boolean; error?: string }>;
}

export function createReportPrinterActions(): ReportPrinterActions {
  const backends = getPrinterBackendManager();
  return {
    activeContext: () => getPrinterContextManager().getActiveContextId() ?? undefined,
    pause: async (contextId) => {
      const r = await backends.pauseJob(contextId);
      return { success: r.success, error: r.error };
    },
    cancel: async (contextId) => {
      const r = await backends.cancelJob(contextId);
      return { success: r.success, error: r.error };
    },
  };
}

const MAX_TEXT = 4000;
const MAX_SCORES = 500;
const MAX_BOXES = 100;
const ACTIONS: readonly ReportAction[] = ['none', 'pause', 'cancel'];
const SOURCES: readonly AlertSource[] = ['detector', 'c5-print-ops'];
const LEVELS: readonly AlertLevel[] = ['watch', 'warning', 'failure'];
const RECOMMENDS: readonly AlertRecommend[] = ['none', 'pause', 'cancel'];
const RESPONSES: readonly AlertResponse[] = ['paused', 'cancelled', 'dismissed-ok'];

class BadRequest extends Error {}

function requireOneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new BadRequest(`${name} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function optionalText(value: unknown, name: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > MAX_TEXT) {
    throw new BadRequest(`${name} must be text up to ${MAX_TEXT} characters`);
  }
  return value;
}

function nullableNumber(value: unknown, name: string, integer = false): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (integer && !Number.isInteger(value))
  ) {
    throw new BadRequest(`${name} must be a${integer ? 'n integer' : ' number'} or null`);
  }
  return value;
}

function parseScores(body: Record<string, unknown>): { scores: ScoreInput[]; model: string } {
  const raw = body.scores;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SCORES) {
    throw new BadRequest(`scores must be a list of 1 to ${MAX_SCORES} entries`);
  }
  const scores = raw.map((entry: unknown) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    const seq = nullableNumber(e.seq, 'seq', true);
    const score = nullableNumber(e.score, 'score');
    if (seq === null || seq < 1) throw new BadRequest('seq must be a frame number');
    if (score === null || score < 0 || score > 1) throw new BadRequest('score must be 0..1');
    const boxes = e.boxes ?? [];
    if (
      !Array.isArray(boxes) ||
      boxes.length > MAX_BOXES ||
      !boxes.every(
        (b) =>
          Array.isArray(b) &&
          b.length === 5 &&
          b.every((n) => typeof n === 'number' && Number.isFinite(n))
      )
    ) {
      throw new BadRequest(`boxes must be up to ${MAX_BOXES} [x, y, w, h, conf] lists`);
    }
    return { seq, score, boxes: boxes as number[][] };
  });
  const model = optionalText(body.model, 'model').slice(0, 200);
  return { scores, model };
}

export function registerFailureReportRoutes(
  router: Router,
  service: PrintCaptureService = getPrintCaptureService(),
  actions: ReportPrinterActions = createReportPrinterActions()
): void {
  const fail = (res: Response, error: unknown) => {
    if (error instanceof BadRequest) return sendErrorResponse(res, 400, error.message);
    if (error instanceof CaptureError)
      return sendErrorResponse(res, error.statusCode, error.message);
    return sendErrorResponse(res, 500, toAppError(error).message);
  };
  const body = (req: AuthenticatedRequest) => (req.body ?? {}) as Record<string, unknown>;

  router.get('/print-capture/current', async (_req: AuthenticatedRequest, res: Response) => {
    try {
      return res.json({ success: true, ...(await service.getCurrent(actions.activeContext())) });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post(
    '/print-capture/current/report-opened',
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        return res.json({
          success: true,
          frame: await service.reportOpened(actions.activeContext()),
        });
      } catch (error) {
        return fail(res, error);
      }
    }
  );

  router.get(
    '/print-capture/:id/frames/:file',
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const file = await service.framePath(String(req.params.id), String(req.params.file));
        if (!file) return sendErrorResponse(res, 404, 'Frame not found');
        res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
        return res.sendFile(file, { dotfiles: 'deny' });
      } catch (error) {
        return fail(res, error);
      }
    }
  );

  router.post('/print-capture/:id/scores', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { scores, model } = parseScores(body(req));
      const stored = await service.addScores(String(req.params.id), scores, model);
      return res.json({ success: true, stored });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post('/failure-reports', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const b = body(req);
      if (typeof b.captureId !== 'string') throw new BadRequest('captureId is required');
      const rawCategories = b.categories ?? [];
      if (!Array.isArray(rawCategories)) throw new BadRequest('categories must be a list');
      const categories = [
        ...new Set(rawCategories.map((c) => requireOneOf(c, REPORT_CATEGORIES, 'categories'))),
      ] as ReportCategory[];
      const text = optionalText(b.text, 'text');
      const startedAtSeq = nullableNumber(b.startedAtSeq, 'startedAtSeq', true);
      const action = requireOneOf(b.action ?? 'none', ACTIONS, 'action');
      if (categories.length === 0 && text.trim() === '') {
        throw new BadRequest('Pick a category or describe what failed');
      }

      const result = await service.report({
        captureId: b.captureId,
        categories,
        text,
        startedAtSeq,
        action,
      });
      let actionResult: { success: boolean; error?: string } | undefined;
      if (action !== 'none' && result.contextId) {
        actionResult = await (action === 'pause'
          ? actions.pause(result.contextId)
          : actions.cancel(result.contextId));
        await service.recordActionResult(result.reportId, actionResult);
      }
      return res.json({
        success: true,
        reportId: result.reportId,
        dispatch: result.dispatch,
        ...(actionResult ? { actionResult } : {}),
      });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.get('/failure-reports', async (_req: AuthenticatedRequest, res: Response) => {
    try {
      return res.json({ success: true, reports: await service.listReports() });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.get('/print-alerts/settings', (_req: AuthenticatedRequest, res: Response) => {
    return res.json({ success: true, settings: service.getAlertSettings() });
  });

  router.put('/print-alerts/settings', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const b = body(req);
      if (b.autoPause !== undefined && typeof b.autoPause !== 'boolean') {
        throw new BadRequest('autoPause must be true or false');
      }
      const minutes = b.autoPauseAfterMin;
      if (
        minutes !== undefined &&
        (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 60)
      ) {
        throw new BadRequest('autoPauseAfterMin must be a whole number from 1 to 60');
      }
      const settings = await service.setAlertSettings({
        autoPause: b.autoPause as boolean | undefined,
        autoPauseAfterMin: minutes as number | undefined,
      });
      return res.json({ success: true, settings });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post('/print-alerts', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const b = body(req);
      if (typeof b.captureId !== 'string') throw new BadRequest('captureId is required');
      const score = nullableNumber(b.score, 'score');
      // Alert scores are the detector's own scale (Obico EWMA, can exceed 1); frame scores are 0..1.
      if (score !== null && score < 0) throw new BadRequest('score must be 0 or more');
      const alert = await service.addAlert({
        captureId: b.captureId,
        source: requireOneOf(b.source, SOURCES, 'source'),
        level: requireOneOf(b.level, LEVELS, 'level'),
        seq: nullableNumber(b.seq, 'seq', true),
        score,
        text: optionalText(b.text, 'text'),
        recommend: requireOneOf(b.recommend ?? 'none', RECOMMENDS, 'recommend'),
        replyTo: nullableNumber(b.replyTo, 'replyTo', true),
      });
      return res.json({ success: true, alertId: alert.alertId });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.get('/print-alerts', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const since = Number(req.query.since ?? 0);
      if (!Number.isFinite(since) || since < 0)
        throw new BadRequest('since must be an alert id or 0');
      return res.json({
        success: true,
        ...(await service.listAlerts(since, actions.activeContext())),
      });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post('/print-alerts/:id/response', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) throw new BadRequest('Unknown alert id');
      const response = requireOneOf(body(req).response, RESPONSES, 'response');
      const alert = await service.respond(id, response);
      return res.json({ success: true, alert });
    } catch (error) {
      return fail(res, error);
    }
  });
}
