/**
 * @fileoverview Axis jog pad (Creator 5 series).
 *
 * The arrow buttons move one axis by the selected step; the server sends the move
 * to the printer's Moonraker. Buttons are enabled only while the printer is idle.
 * Server side: POST /api/printer/control/move (printer-control-routes.ts).
 */

import type { PrinterStatus } from '../app.js';
import { state } from '../core/AppState.js';
import { apiRequestWithMetadata, onStatusUpdate } from '../core/Transport.js';
import { showToast } from '../shared/dom.js';

const BUSY_STATES = ['printing', 'paused', 'pausing', 'calibrating', 'heating', 'busy', 'error'];

let stepMm = 1;
let moving = false;

function jogButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.jog-btn[data-jog]'));
}

function applyStatus(status: PrinterStatus): void {
  const supported = Boolean(state.printerFeatures?.hasMultiTool);
  const idle = !BUSY_STATES.includes((status.printerState || '').toLowerCase());
  const enabled = supported && idle && !moving;
  for (const button of jogButtons()) {
    button.disabled = !enabled;
    button.title = enabled ? '' : 'Available when the printer is idle';
  }
}

async function sendMove(direction: string): Promise<void> {
  const axis = direction[0];
  const distance = (direction[1] === '-' ? -1 : 1) * stepMm;
  moving = true;
  for (const button of jogButtons()) button.disabled = true;
  try {
    const result = await apiRequestWithMetadata<{ success: boolean; error?: string }>(
      '/api/printer/control/move',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ axis, distance }),
      }
    );
    if (!result.data.success) {
      showToast(result.data.error || 'The move was refused', 'error');
    }
  } catch (error) {
    console.error('Jog failed:', error);
    showToast('Could not move the axis', 'error');
  } finally {
    moving = false;
    for (const button of jogButtons()) button.disabled = false;
  }
}

export function setupJog(): void {
  onStatusUpdate(applyStatus);

  // Panels are re-created when the layout changes, so listen on the document.
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const stepButton = target?.closest<HTMLButtonElement>('[data-jog-step]');
    if (stepButton) {
      stepMm = Number(stepButton.dataset.jogStep);
      for (const button of Array.from(
        document.querySelectorAll<HTMLButtonElement>('[data-jog-step]')
      )) {
        button.setAttribute('aria-pressed', String(button === stepButton));
      }
      return;
    }
    const jogButton = target?.closest<HTMLButtonElement>('.jog-btn[data-jog]');
    if (jogButton && !jogButton.disabled && !moving && jogButton.dataset.jog) {
      void sendMove(jogButton.dataset.jog);
    }
  });
}
