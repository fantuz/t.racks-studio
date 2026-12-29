// Bounded, typed diagnostic history. DeviceSession publishes command + data bytes (not the
// transport envelope); this module is the only browser-side ingress for those records.

import { CMD, parseSessionFramePayload, SESSION_FRAME_FORMAT, type SessionFramePayload } from '@dsp-studio/protocol';

export const FRAME_HISTORY_LIMIT = 800;
export const FRAME_METER_LIMIT = 200;
export const FRAME_DISPLAY_LIMIT = 400;

export interface FrameLine extends SessionFramePayload {
  dir: 'tx' | 'rx';
  at: number;
}

export interface FrameAuditContext {
  deviceKey: string;
  session: number;
  startedAt: number;
  model: string;
  version: string;
}

export interface FrameAuditSnapshot {
  context: FrameAuditContext;
  lines: FrameLine[];
}

/** Converts an untrusted local/bridge event into the canonical audit record, or rejects it. */
export function normalizeFrameLine(value: unknown): FrameLine | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<FrameLine>;
  const payload = parseSessionFramePayload(v);
  if (!payload || (v.dir !== 'tx' && v.dir !== 'rx') || !Number.isFinite(v.at) || (v.at as number) < 0) return null;
  return { ...payload, dir: v.dir, at: v.at as number };
}

/**
 * Adds one record while keeping the history bounded. Meter polls have their own smaller budget and
 * are evicted before configuration/identity/lock records, so polling cannot erase a checkpoint.
 */
export function appendFrameLine(history: FrameLine[], line: FrameLine): void {
  if (line.cmd === CMD.METERS) {
    let meterCount = 0;
    let oldestMeter = -1;
    for (let i = 0; i < history.length; i++) {
      if (history[i].cmd !== CMD.METERS) continue;
      if (oldestMeter < 0) oldestMeter = i;
      meterCount++;
    }
    if (meterCount >= FRAME_METER_LIMIT && oldestMeter >= 0) history.splice(oldestMeter, 1);
  }
  history.push(line);
  while (history.length > FRAME_HISTORY_LIMIT) {
    const oldestMeter = history.findIndex((frame) => frame.cmd === CMD.METERS);
    history.splice(oldestMeter >= 0 ? oldestMeter : 0, 1);
  }
}

/** A stable phase checkpoint; subsequent live traffic cannot mutate or displace this snapshot. */
export function snapshotFrameLines(history: readonly FrameLine[]): FrameLine[] {
  return history.map((line) => ({ ...line }));
}

/** Tags a pause checkpoint with an immutable device/session identity. */
export function snapshotFrameAudit(history: readonly FrameLine[], context: FrameAuditContext): FrameAuditSnapshot {
  return { context: { ...context }, lines: snapshotFrameLines(history) };
}

const safeHeader = (value: string): string => value.replace(/[^\x20-\x7e]/g, '?');

export function frameAuditHeader(context: FrameAuditContext): string[] {
  const started = Number.isFinite(context.startedAt) && context.startedAt >= 0
    ? new Date(context.startedAt).toISOString()
    : 'unknown';
  return [
    '# t.racks-studio frame-audit v1',
    `# device=${safeHeader(context.deviceKey)}; session=${context.session}; started=${started}; model=${safeHeader(context.model)}; version=${safeHeader(context.version)}`,
    `# payload=${SESSION_FRAME_FORMAT}; bytes=command data...; retained<=${FRAME_HISTORY_LIMIT}; meter-polls<=${FRAME_METER_LIMIT}`,
  ];
}

/** The complete retained/filtered evidence set used by copy and download (up to 800 records). */
export function exportFrameLines(history: readonly FrameLine[], hideMeters: boolean): FrameLine[] {
  return hideMeters ? history.filter((line) => line.cmd !== CMD.METERS) : history.slice();
}

/** The DOM renders only the tail; exportFrameLines deliberately keeps the complete retained set. */
export function visibleFrameLines(history: readonly FrameLine[], hideMeters: boolean, limit = FRAME_DISPLAY_LIMIT): FrameLine[] {
  return exportFrameLines(history, hideMeters).slice(-Math.max(0, limit));
}
