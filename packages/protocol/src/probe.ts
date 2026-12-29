// Finding which device ids answer on a link (several units can share one RS-485 bus or one
// Ethernet module): like the editor's connect dialog, ids are tried one after the other.

import { CMD } from './commands.ts';
import { encodeFrame, FrameParser } from './frame.ts';
import type { Transport } from './session.ts';

export const MAX_PROBE_IDS = 250;
export const DEFAULT_PROBE_DEADLINE_MS = 30_000;

export interface ProbeOptions {
  /** maximum wait for one answer */
  perIdMs?: number;
  /** maximum wall-clock time for the complete probe */
  deadlineMs?: number;
  /** cancels the current request and prevents the next id from being tried */
  signal?: AbortSignal;
  onProgress?: (id: number, max: number) => void;
}

/** Runtime validation is deliberately shared by every transport boundary. */
export function validateProbeMax(value: unknown, fallback = 16): number {
  const max = value === undefined ? fallback : value;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > MAX_PROBE_IDS) {
    throw new Error(`nombre d’appareils invalide (1–${MAX_PROBE_IDS})`);
  }
  return max;
}

const abortError = (message: string): Error => Object.assign(new Error(message), { name: 'AbortError' });

/**
 * Asks which device ids answer on a transport (login + version). Returns the ids and versions.
 * The transport is left open; ids 1..max are tried one after the other like the editor does.
 */
export async function probeIds(
  t: Transport, requestedMax: unknown = 16, options: ProbeOptions = {},
): Promise<{ id: number; version: string }[]> {
  const max = validateProbeMax(requestedMax);
  const perIdMs = options.perIdMs ?? 250;
  const deadlineMs = options.deadlineMs ?? DEFAULT_PROBE_DEADLINE_MS;
  if (!Number.isFinite(perIdMs) || perIdMs <= 0 || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new Error('délai de sondage invalide');
  }
  const parser = new FrameParser();
  let waiting: ((f: { src: number; cmd: number; data: Uint8Array }) => void) | null = null;
  let rejectWaiting: ((error: Error) => void) | null = null;
  let stopped: Error | null = null;
  const cancel = (error: Error): void => {
    if (stopped) return;
    stopped = error;
    waiting = null;
    rejectWaiting?.(error);
    rejectWaiting = null;
  };
  const externalAbort = (): void => cancel(abortError('sondage annulé'));
  if (options.signal?.aborted) externalAbort();
  else options.signal?.addEventListener('abort', externalAbort, { once: true });
  const deadline = setTimeout(() => cancel(abortError('délai global du sondage dépassé')), deadlineMs);
  t.onData((c) => { for (const f of parser.push(c)) waiting?.(f); });
  t.onClose((error) => cancel(error ?? new Error('transport fermé pendant le sondage')));
  const ask = (id: number, cmd: number): Promise<Uint8Array | null> => new Promise((resolve, reject) => {
    if (stopped) { reject(stopped); return; }
    let settled = false;
    const finish = (value: Uint8Array | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiting = null;
      rejectWaiting = null;
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(null), perIdMs);
    rejectWaiting = (error) => finish(null, error);
    waiting = (f) => { if (f.src === id && f.cmd === cmd) finish(f.data); };
    try {
      Promise.resolve(t.send(encodeFrame(cmd, [], 0, id))).catch((error: unknown) => {
        finish(null, error instanceof Error ? error : new Error(String(error)));
      });
    } catch (error) {
      finish(null, error instanceof Error ? error : new Error(String(error)));
    }
  });
  try {
    const out: { id: number; version: string }[] = [];
    for (let id = 1; id <= max; id++) {
      if (stopped) throw stopped;
      options.onProgress?.(id, max);
      if (!(await ask(id, CMD.LOGIN))) continue;
      const v = await ask(id, CMD.VERSION);
      out.push({ id, version: v ? String.fromCharCode(...v).trim() : '?' });
    }
    return out;
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', externalAbort);
    waiting = null;
    rejectWaiting = null;
  }
}
