/**
 * @fileoverview Backend implementation for Creator 5 / Creator 5 Pro printers.
 *
 * The Creator 5 series is a material-station printer like the AD5X, but differs in
 * several wire-level ways, so it extends {@link AD5XBackend} and overrides only the
 * Creator 5 specifics:
 *
 * - **HTTP-only**: no legacy TCP server (port 8899). The FiveMClient runs in
 *   `httpOnly` mode and is the entire connection; there is no secondary client and
 *   no raw G-code / M-code passthrough.
 * - **Two-step material workflow**: unlike the AD5X (which maps materials at upload
 *   time), the Creator 5 uploads the file with `useMatlStation` / `gcodeToolCnt`
 *   flags and then maps per-tool materials at print-start via `POST /printGcode`.
 * - **Per-tool temperatures**: a 4-nozzle tool changer plus a heated chamber.
 * - **Camera** on both Creator 5 and Creator 5 Pro; **filtration / door sensor** on
 *   the Pro only (though its filtration controls are not exposed — only a TVOC read).
 *
 * Key exports:
 * - Creator5Backend class: Backend for Creator 5 / Creator 5 Pro printers
 */

import {
  Commands,
  type Creator5MaterialMapping,
  type FFMachineInfo,
  FiveMClient,
} from '@ghosttypes/ff-api';
import * as path from 'path';
import type {
  CommandResult,
  JobOperationParams,
  JobStartResult,
  MaterialStationStatus,
  PrinterFeatureSet,
} from '../types/printer-backend';
import { AD5XBackend } from './AD5XBackend';

/** `printerCtl_cmd` value meaning "leave this setting unchanged". */
const PRINTER_CTL_NO_CHANGE = -200;
/** Moonraker on the printer (enabled by the patched firmware package). */
const MOONRAKER_PORT = 7125;
const HOME_TIMEOUT_MS = 180_000;
const JOG_TIMEOUT_MS = 30_000;
/** Largest single jog, mm. Feed rates in mm/min; Z is slow on purpose. */
export const JOG_MAX_MM = 50;
const JOG_FEED_XY = 6000;
const JOG_FEED_Z = 600;
export type JogAxis = 'x' | 'y' | 'z';
/** Print speed override range offered by the WebUI (percent). */
export const PRINT_SPEED_MIN = 50;
export const PRINT_SPEED_MAX = 200;

/**
 * Backend implementation for the Creator 5 / Creator 5 Pro. Extends the AD5X
 * material-station backend, overriding the Creator 5's HTTP-only transport, its
 * two-step material-mapping print flow, per-tool temperatures, and Pro hardware.
 */
export class Creator5Backend extends AD5XBackend {
  /**
   * HTTP-only client initialization. The Creator 5 has no TCP channel, so we
   * validate only the primary FiveMClient and leave the legacy client unset (the
   * base {@link DualAPIBackend.initializeClients} would require a secondary client).
   */
  protected initializeClients(): void {
    if (!(this.primaryClient instanceof FiveMClient)) {
      throw new Error('Creator5Backend requires FiveMClient as primary client');
    }
    this.fiveMClient = this.primaryClient;
    // No secondaryClient / legacyClient: the Creator 5 series is HTTP-only.
  }

  /** Whether this specific printer is a Creator 5 Pro (vs a plain Creator 5). */
  private isCreator5Pro(): boolean {
    return this.modelType === 'creator-5-pro';
  }

  /**
   * Creator 5 base features: the AD5X material-station set, but HTTP-only — no raw
   * G-code passthrough and no legacy status path. The Creator 5 Pro ships with
   * filtration hardware, but its filtration controls are not exposed (only a
   * read-only TVOC value), so filtration stays non-controllable here.
   */
  protected getChildBaseFeatures(): PrinterFeatureSet {
    const features = super.getChildBaseFeatures();

    return {
      ...features,
      camera: {
        ...features.camera,
      },
      ledControl: {
        ...features.ledControl,
        // Creator 5 has a built-in LED; no legacy TCP path.
        builtin: true,
        usesLegacyAPI: false,
      },
      filtration: {
        available: false,
        controllable: false,
        reason: 'Filtration control is not available on the Creator 5 series',
      },
      // The Creator 5 series is HTTP-only and exposes NO raw G-code / M-code
      // passthrough: the firmware's only command surface is the HTTP /control set.
      gcodeCommands: {
        available: false,
        usesLegacyAPI: false,
        supportedCommands: [],
      },
      statusMonitoring: {
        ...features.statusMonitoring,
        usesNewAPI: true,
        usesLegacyAPI: false,
      },
      jobManagement: {
        ...features.jobManagement,
        usesNewAPI: true,
      },
    };
  }

  /**
   * Surface Creator 5-specific status fields (per-tool temps, chamber, air quality,
   * door capability) on top of the AD5X status.
   */
  protected getAdditionalStatusFields(machineInfo: unknown): Record<string, unknown> {
    const base = super.getAdditionalStatusFields(machineInfo);
    const info = machineInfo as Partial<FFMachineInfo> | null;

    return {
      ...base,
      // Per-tool current/target temperatures (4 entries on the Creator 5 series).
      toolTemps: info?.ToolTemps ?? [],
      // Chamber temperature (both Creator 5 and 5 Pro have a heated chamber).
      chamberTemp: info?.Chamber?.current ?? 0,
      chamberTargetTemp: info?.Chamber?.set ?? 0,
      // Air-quality reading (Creator 5 Pro).
      tvoc: info?.Tvoc ?? 0,
      // Capability flags for the renderer to gate UI.
      isCreator5Pro: this.isCreator5Pro(),
      hasChamberControl: true, // Creator 5 / 5 Pro always have a heated chamber
      hasDoorSensor: info?.HasDoorSensor ?? this.isCreator5Pro(),
    };
  }

  /**
   * Material-station status, tagged with the printer model so the renderer picks
   * the Creator 5 palette (rather than the default AD5X palette).
   */
  public getMaterialStationStatus(): MaterialStationStatus | null {
    const status = super.getMaterialStationStatus();
    return status ? { ...status, printerModelType: this.modelType } : null;
  }

  /**
   * Set the print speed override (percent) of the running job.
   *
   * Sends `printerCtl_cmd` as a partial update: the Creator 5 firmware ignores any
   * field sent as -200, so the Z offset and both fan speeds are left exactly as the
   * user set them. Sending 0 (or the library's defaults of 0 / 100 / 100) would
   * reset them mid-print, which is why this does not use `Control.setSpeedOverride`.
   * Field semantics: flashforge-api-docs endpoints_creator5_1.9.2.yaml (PrinterCtlCmd).
   */
  public async setPrintSpeed(percent: number): Promise<CommandResult> {
    if (!Number.isInteger(percent) || percent < PRINT_SPEED_MIN || percent > PRINT_SPEED_MAX) {
      return {
        success: false,
        error: `Print speed must be a whole number from ${PRINT_SPEED_MIN} to ${PRINT_SPEED_MAX} %`,
        timestamp: new Date(),
      };
    }
    try {
      const success = await this.fiveMClient.control.sendControlCommand(
        Commands.PrinterControlCmd,
        {
          zAxisCompensation: PRINTER_CTL_NO_CHANGE,
          speed: percent,
          chamberFan: PRINTER_CTL_NO_CHANGE,
          coolingFan: PRINTER_CTL_NO_CHANGE,
        }
      );
      return {
        success,
        error: success ? undefined : 'The printer rejected the speed command',
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        timestamp: new Date(),
      };
    }
  }

  /**
   * Run G-code on the printer's own Klipper through Moonraker (port 7125).
   *
   * The stock HTTP API has no move or home command, so movement goes to Moonraker,
   * which the community-patched start script enables on the printer. Moonraker
   * answers only after the script has finished, so homing takes a while.
   */
  private async runMoonrakerScript(script: string, timeoutMs: number): Promise<CommandResult> {
    try {
      const response = await fetch(
        `http://${this.ipAddress}:${MOONRAKER_PORT}/printer/gcode/script`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ script }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      );
      if (response.ok) {
        return { success: true, timestamp: new Date() };
      }
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      return {
        success: false,
        error: body?.error?.message ?? `Moonraker returned HTTP ${response.status}`,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: `Moonraker is not reachable on the printer: ${error instanceof Error ? error.message : String(error)}`,
        timestamp: new Date(),
      };
    }
  }

  /** Toolhead Z (mm) from Moonraker, null when Moonraker does not answer in time. */
  public async getToolheadZ(timeoutMs = 1500): Promise<number | null> {
    try {
      const response = await fetch(
        `http://${this.ipAddress}:${MOONRAKER_PORT}/printer/objects/query?toolhead=position`,
        { signal: AbortSignal.timeout(timeoutMs) }
      );
      if (!response.ok) return null;
      const body = (await response.json()) as {
        result?: { status?: { toolhead?: { position?: number[] } } };
      };
      const z = body.result?.status?.toolhead?.position?.[2];
      return typeof z === 'number' && Number.isFinite(z) ? z : null;
    } catch {
      return null;
    }
  }

  /** Home all axes (`G28`). */
  public async homeAxes(): Promise<CommandResult> {
    return this.runMoonrakerScript('G28', HOME_TIMEOUT_MS);
  }

  /** Move one axis by a relative distance in mm. Klipper refuses it if the axis is not homed. */
  public async jog(axis: JogAxis, distanceMm: number): Promise<CommandResult> {
    if (!Number.isFinite(distanceMm) || Math.abs(distanceMm) > JOG_MAX_MM || distanceMm === 0) {
      return {
        success: false,
        error: `Distance must be a non-zero number up to ${JOG_MAX_MM} mm`,
        timestamp: new Date(),
      };
    }
    const feed = axis === 'z' ? JOG_FEED_Z : JOG_FEED_XY;
    const result = await this.runMoonrakerScript(
      `G91\nG1 ${axis.toUpperCase()}${distanceMm} F${feed}`,
      JOG_TIMEOUT_MS
    );
    // A failed move leaves Klipper in relative mode, so always switch back.
    await this.runMoonrakerScript('G90', JOG_TIMEOUT_MS);
    return result;
  }

  /**
   * Start a job on the Creator 5 / Creator 5 Pro.
   *
   * A fresh file upload goes through the two-step material flow
   * ({@link uploadCreator5File}); an already-resident file goes straight to the
   * native print-start command (`POST /printGcode`) with the per-tool mappings.
   */
  public async startJob(params: JobOperationParams): Promise<JobStartResult> {
    try {
      const materialMappings = params.additionalParams?.materialMappings as
        | Creator5MaterialMapping[]
        | undefined;

      // Fresh file upload: upload (with the material-station flags), then start.
      if (params.filePath) {
        return await this.uploadCreator5File(
          params.filePath,
          params.startNow,
          params.leveling,
          materialMappings,
          params.fileName
        );
      }

      if (!params.fileName) {
        throw new Error('fileName or filePath is required');
      }

      // Upload-only request (start handled separately by the caller).
      if (!params.startNow) {
        return {
          success: true,
          fileName: params.fileName,
          started: false,
          timestamp: new Date(),
        };
      }

      const started = await this.startCreator5Print(
        params.fileName,
        params.leveling,
        materialMappings
      );
      if (!started) {
        throw new Error('Failed to start Creator 5 job');
      }

      return {
        success: true,
        fileName: params.fileName,
        started: true,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        fileName: params.fileName || '',
        started: false,
        timestamp: new Date(),
      };
    }
  }

  /**
   * Material-station file upload for the Creator 5. Overrides the AD5X method name
   * but runs the Creator 5 two-step flow. Material matching is always used on the
   * Creator 5, so `useMatlStation` is always true here.
   */
  public async uploadFileAD5X(
    filePath: string,
    startPrint: boolean,
    levelingBeforePrint: boolean,
    materialMappings?: Creator5MaterialMapping[]
  ): Promise<JobStartResult> {
    return this.uploadCreator5File(filePath, startPrint, levelingBeforePrint, materialMappings);
  }

  /**
   * The Creator 5 two-step upload: upload the file (never auto-start via `printNow`,
   * since the material mapping is applied by the follow-up `/printGcode`), then —
   * when requested — start the print with the mappings.
   */
  private async uploadCreator5File(
    filePath: string,
    startPrint: boolean,
    levelingBeforePrint: boolean,
    materialMappings?: Creator5MaterialMapping[],
    fileNameOverride?: string
  ): Promise<JobStartResult> {
    const fileName = fileNameOverride || path.basename(filePath);
    const toolCount = materialMappings && materialMappings.length > 0 ? materialMappings.length : 1;

    try {
      const uploaded = await this.fiveMClient.jobControl.uploadFileCreator5({
        filePath,
        startPrint: false,
        levelingBeforePrint,
        useMatlStation: true,
        gcodeToolCnt: toolCount,
      });
      if (!uploaded) {
        throw new Error('Failed to upload job to Creator 5');
      }

      if (startPrint) {
        const started = await this.startCreator5Print(
          fileName,
          levelingBeforePrint,
          materialMappings
        );
        if (!started) {
          throw new Error('Failed to start Creator 5 job after upload');
        }
      }

      return {
        success: true,
        fileName,
        started: startPrint,
        timestamp: new Date(),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        fileName,
        started: false,
        timestamp: new Date(),
      };
    }
  }

  /**
   * Issue the Creator 5 native print-start (`POST /printGcode`) for a file already
   * on the printer, with optional per-tool material mappings.
   */
  private async startCreator5Print(
    fileName: string,
    levelingBeforePrint: boolean,
    materialMappings?: Creator5MaterialMapping[]
  ): Promise<boolean> {
    return await this.fiveMClient.jobControl.startCreator5Job({
      fileName,
      levelingBeforePrint,
      materialMappings:
        materialMappings && materialMappings.length > 0 ? materialMappings : undefined,
    });
  }
}
