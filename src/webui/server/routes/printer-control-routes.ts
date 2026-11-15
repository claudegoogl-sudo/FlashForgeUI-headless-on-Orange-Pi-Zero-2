/**
 * @fileoverview Printer control route registrations (movement, job control, LEDs, status operations).
 */

import { FiveMClient } from '@ghosttypes/ff-api';
import type { Response, Router } from 'express';
import {
  Creator5Backend,
  PRINT_SPEED_MAX,
  PRINT_SPEED_MIN,
} from '../../../printer-backends/Creator5Backend';
import { toAppError } from '../../../utils/error.utils';
import type { StandardAPIResponse } from '../../types/web-api.types';
import type { AuthenticatedRequest } from '../auth-middleware';
import { type RouteDependencies, resolveContext, sendErrorResponse } from './route-helpers';

type JobControlExecutor = (contextId: string) => Promise<{ success: boolean; error?: string }>;

interface JobControlRoute {
  readonly path: string;
  readonly executor: JobControlExecutor;
  readonly successMessage: string;
}

const MOTION_BLOCKED_STATES = ['printing', 'paused', 'pausing', 'calibrating', 'heating', 'busy'];

/** Why axes must not be moved right now, or undefined when the printer is idle. */
async function motionBlockedReason(
  deps: RouteDependencies,
  contextId: string
): Promise<string | undefined> {
  const statusResult = await deps.backendManager.getPrinterStatus(contextId);
  const printerState = statusResult.success
    ? statusResult.status?.printerState?.toLowerCase()
    : undefined;
  if (printerState && MOTION_BLOCKED_STATES.includes(printerState)) {
    return 'Axes can only be moved while the printer is idle';
  }
  return undefined;
}

export function registerPrinterControlRoutes(router: Router, deps: RouteDependencies): void {
  const controlRoutes: readonly JobControlRoute[] = [
    {
      path: '/printer/control/home',
      executor: async (contextId) => {
        const blocked = await motionBlockedReason(deps, contextId);
        if (blocked) return { success: false, error: blocked };
        const backend = deps.backendManager.getBackendForContext(contextId);
        return backend instanceof Creator5Backend
          ? backend.homeAxes()
          : deps.backendManager.executeGCodeCommand(contextId, '~G28');
      },
      successMessage: 'Axes homed',
    },
    {
      path: '/printer/control/pause',
      executor: async (contextId) => deps.backendManager.pauseJob(contextId),
      successMessage: 'Print paused',
    },
    {
      path: '/printer/control/resume',
      executor: async (contextId) => deps.backendManager.resumeJob(contextId),
      successMessage: 'Print resumed',
    },
    {
      path: '/printer/control/cancel',
      executor: async (contextId) => deps.backendManager.cancelJob(contextId),
      successMessage: 'Print cancelled',
    },
  ];

  controlRoutes.forEach((route) => {
    router.post(route.path, async (req: AuthenticatedRequest, res: Response) => {
      try {
        const contextResult = resolveContext(req, deps, { requireBackendReady: true });
        if (!contextResult.success) {
          return sendErrorResponse<StandardAPIResponse>(
            res,
            contextResult.statusCode,
            contextResult.error
          );
        }

        const result = await route.executor(contextResult.contextId);
        const response: StandardAPIResponse = {
          success: result.success,
          message: result.success ? route.successMessage : undefined,
          error: result.error,
        };
        return res.status(result.success ? 200 : 500).json(response);
      } catch (error) {
        const appError = toAppError(error);
        return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
      }
    });
  });

  router.post('/printer/control/led-on', async (req: AuthenticatedRequest, res: Response) => {
    await handleLedControl(req, res, deps, true);
  });

  router.post('/printer/control/led-off', async (req: AuthenticatedRequest, res: Response) => {
    await handleLedControl(req, res, deps, false);
  });

  router.post('/printer/control/speed', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, {
        requireBackendReady: true,
        requireBackendInstance: true,
      });
      if (!contextResult.success) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          contextResult.statusCode,
          contextResult.error
        );
      }

      const backend = contextResult.backend;
      if (!(backend instanceof Creator5Backend)) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Print speed control is only available on the Creator 5 series'
        );
      }

      const speed = (req.body as { speed?: unknown } | undefined)?.speed;
      if (
        typeof speed !== 'number' ||
        !Number.isInteger(speed) ||
        speed < PRINT_SPEED_MIN ||
        speed > PRINT_SPEED_MAX
      ) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          `speed must be a whole number from ${PRINT_SPEED_MIN} to ${PRINT_SPEED_MAX}`
        );
      }

      // The printer only applies the override to a running job.
      const statusResult = await deps.backendManager.getPrinterStatus(contextResult.contextId);
      const printerState = statusResult.success
        ? statusResult.status?.printerState?.toLowerCase()
        : undefined;
      if (printerState !== 'printing' && printerState !== 'paused') {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          409,
          'The print speed can only be changed while a job is printing or paused'
        );
      }

      const result = await backend.setPrintSpeed(speed);
      const response: StandardAPIResponse = {
        success: result.success,
        message: result.success ? `Print speed set to ${speed} %` : undefined,
        error: result.error,
      };
      return res.status(result.success ? 200 : 502).json(response);
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
    }
  });

  router.post('/printer/control/move', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, {
        requireBackendReady: true,
        requireBackendInstance: true,
      });
      if (!contextResult.success) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          contextResult.statusCode,
          contextResult.error
        );
      }

      const backend = contextResult.backend;
      if (!(backend instanceof Creator5Backend)) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Axis movement is only available on the Creator 5 series'
        );
      }

      const { axis, distance } = (req.body ?? {}) as { axis?: unknown; distance?: unknown };
      if ((axis !== 'x' && axis !== 'y' && axis !== 'z') || typeof distance !== 'number') {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'axis must be x, y or z and distance a number of mm'
        );
      }

      const blocked = await motionBlockedReason(deps, contextResult.contextId);
      if (blocked) {
        return sendErrorResponse<StandardAPIResponse>(res, 409, blocked);
      }

      const result = await backend.jog(axis, distance);
      const response: StandardAPIResponse = {
        success: result.success,
        error: result.error,
      };
      return res.status(result.success ? 200 : 502).json(response);
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
    }
  });

  router.post('/printer/control/clear-status', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const contextResult = resolveContext(req, deps, {
        requireBackendReady: true,
        requireBackendInstance: true,
      });
      if (!contextResult.success) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          contextResult.statusCode,
          contextResult.error
        );
      }

      const backend = contextResult.backend;
      if (!backend) {
        return sendErrorResponse<StandardAPIResponse>(res, 503, 'Backend not available');
      }

      const features = contextResult.backend.getBackendStatus().features;
      if (!features?.statusMonitoring.usesNewAPI) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Clear status not supported on legacy printers'
        );
      }

      const primaryClient = contextResult.backend.getPrimaryClient();
      if (!(primaryClient instanceof FiveMClient)) {
        return sendErrorResponse<StandardAPIResponse>(
          res,
          400,
          'Clear status requires new API client'
        );
      }

      const result = await primaryClient.jobControl.clearPlatform();
      const response: StandardAPIResponse = {
        success: result,
        message: result ? 'Status cleared' : 'Error clearing status',
      };
      return res.status(result ? 200 : 500).json(response);
    } catch (error) {
      const appError = toAppError(error);
      return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
    }
  });
}

async function handleLedControl(
  req: AuthenticatedRequest,
  res: Response,
  deps: RouteDependencies,
  enabled: boolean
): Promise<Response | undefined> {
  try {
    const contextResult = resolveContext(req, deps, {
      requireBackendReady: true,
      requireBackendInstance: true,
    });
    if (!contextResult.success) {
      return sendErrorResponse<StandardAPIResponse>(
        res,
        contextResult.statusCode,
        contextResult.error
      );
    }

    const { contextId, backend } = contextResult;
    if (!backend) {
      return sendErrorResponse<StandardAPIResponse>(res, 503, 'Backend not available');
    }
    if (!deps.backendManager.isFeatureAvailable(contextId, 'led-control')) {
      return sendErrorResponse<StandardAPIResponse>(
        res,
        400,
        'LED control not available on this printer'
      );
    }

    const result = await backend.setLedEnabled(enabled);
    const response: StandardAPIResponse = {
      success: result.success,
      message: result.success ? `LED turned ${enabled ? 'on' : 'off'}` : undefined,
      error: result.error,
    };
    return res.status(result.success ? 200 : 500).json(response);
  } catch (error) {
    const appError = toAppError(error);
    return sendErrorResponse<StandardAPIResponse>(res, 500, appError.message);
  }
}
