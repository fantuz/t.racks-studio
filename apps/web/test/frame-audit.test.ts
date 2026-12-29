import { describe, expect, it, vi } from 'vitest';
import { CMD, SESSION_FRAME_FORMAT } from '@dsp-studio/protocol';
import { DeviceMirror } from '../src/client/mirror.ts';
import {
  appendFrameLine, exportFrameLines, FRAME_DISPLAY_LIMIT, FRAME_HISTORY_LIMIT, FRAME_METER_LIMIT, frameAuditHeader, normalizeFrameLine,
  snapshotFrameAudit, snapshotFrameLines, visibleFrameLines, type FrameAuditContext, type FrameLine,
} from '../src/client/frame-audit.ts';

const line = (cmd: number, at: number, dir: 'tx' | 'rx' = 'rx'): FrameLine => ({
  format: SESSION_FRAME_FORMAT,
  cmd,
  hex: cmd.toString(16).padStart(2, '0'),
  dir,
  at,
});

describe('frame audit records', () => {
  it('accepts only the named command-data payload and fails closed on malformed/full-wire input', () => {
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), hex: '40 00 ff' })).toEqual({ ...line(CMD.METERS, 12), hex: '40 00 ff' });
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), hex: '' })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), hex: '40 0' })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), cmd: CMD.VERSION })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), format: 'wire-v1' })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), hex: '10 02 01 00 01 40 10 03 41' })).toBeNull();
    expect(normalizeFrameLine({ ...line(0x10, 12), hex: '10 02 00 01 01 40 10 03 42' })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), dir: 'sideways' })).toBeNull();
    expect(normalizeFrameLine({ ...line(CMD.METERS, 12), at: Number.NaN })).toBeNull();
  });

  it('keeps polling bounded without allowing meters to displace the phase checkpoint', () => {
    const history: FrameLine[] = [line(CMD.VERSION, 1), line(CMD.READ_PAGE, 2), line(CMD.LOCK_STATUS, 3)];
    for (let i = 0; i < 10_000; i++) appendFrameLine(history, line(CMD.METERS, 10 + i));
    expect(history.length).toBeLessThanOrEqual(FRAME_HISTORY_LIMIT);
    expect(history.filter((frame) => frame.cmd === CMD.METERS)).toHaveLength(FRAME_METER_LIMIT);
    expect(history.slice(0, 3).map((frame) => frame.cmd)).toEqual([CMD.VERSION, CMD.READ_PAGE, CMD.LOCK_STATUS]);
    expect(visibleFrameLines(history, true).map((frame) => frame.cmd)).toEqual([CMD.VERSION, CMD.READ_PAGE, CMD.LOCK_STATUS]);
    expect(visibleFrameLines(history, false)).toHaveLength(FRAME_METER_LIMIT + 3);
  });

  it('caps non-meter history and makes an immutable pause snapshot', () => {
    const history: FrameLine[] = [];
    for (let i = 0; i < FRAME_HISTORY_LIMIT + 20; i++) appendFrameLine(history, line(CMD.PING, i, i % 2 ? 'tx' : 'rx'));
    expect(history).toHaveLength(FRAME_HISTORY_LIMIT);
    expect(history[0].at).toBe(20);
    const paused = snapshotFrameLines(history);
    appendFrameLine(history, line(CMD.VERSION, 20_000));
    history[0].hex = 'ff';
    expect(paused).toHaveLength(FRAME_HISTORY_LIMIT);
    expect(paused[0]).toMatchObject({ at: 20, hex: CMD.PING.toString(16).padStart(2, '0') });
    expect(paused.some((frame) => frame.cmd === CMD.VERSION)).toBe(false);
  });

  it('immutably attributes a pause to its device/session and identifies the export', () => {
    const context: FrameAuditContext = {
      deviceKey: 'device_First', session: 7, startedAt: Date.UTC(2026, 0, 2, 3, 4, 5), model: 'dsp204', version: 'DSP204 V0104P',
    };
    const paused = snapshotFrameAudit([line(CMD.VERSION, 1)], context);
    context.deviceKey = 'device_Second';
    context.session = 8;
    expect(paused.context).toMatchObject({ deviceKey: 'device_First', session: 7, model: 'dsp204', version: 'DSP204 V0104P' });
    expect(frameAuditHeader(paused.context)).toEqual([
      '# t.racks-studio frame-audit v1',
      '# device=device_First; session=7; started=2026-01-02T03:04:05.000Z; model=dsp204; version=DSP204 V0104P',
      `# payload=${SESSION_FRAME_FORMAT}; bytes=command data...; retained<=${FRAME_HISTORY_LIMIT}; meter-polls<=${FRAME_METER_LIMIT}`,
    ]);
  });

  it('starts a fresh attributed audit session and clears live evidence on resubscribe', async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const unsubscribe = vi.fn();
    const backend = {
      devices: [], status: 'online', clientId: 1, readOnly: false, role: 'admin',
      on: (event: string, listener: (value: unknown) => void) => { listeners.set(event, listener); return () => listeners.delete(event); },
      subscribe: vi.fn(async () => ({ info: null, snap: null })), unsubscribe,
    } as never;
    const mirror = new DeviceMirror(backend, 'device_First', () => {});
    await mirror.start();
    expect(mirror.frameAuditContext()).toMatchObject({ deviceKey: 'device_First', session: 1 });
    listeners.get('frame')?.({ key: 'device_First', ...line(CMD.VERSION, 1) });
    expect(mirror.frames).toHaveLength(1);
    const paused = snapshotFrameAudit(mirror.frames, mirror.frameAuditContext());

    await mirror.resubscribe();
    expect(mirror.frames).toHaveLength(0);
    expect(mirror.frameAuditContext()).toMatchObject({ deviceKey: 'device_First', session: 2 });
    expect(paused).toMatchObject({ context: { deviceKey: 'device_First', session: 1 }, lines: [{ cmd: CMD.VERSION }] });
    mirror.stop();
    expect(unsubscribe).toHaveBeenCalledWith('device_First');
  });

  it('exports the complete retained filter while limiting only the DOM tail', () => {
    const history = Array.from({ length: 650 }, (_, i) => line(CMD.PING, i));
    expect(visibleFrameLines(history, false)).toHaveLength(FRAME_DISPLAY_LIMIT);
    expect(visibleFrameLines(history, false)[0].at).toBe(250);
    expect(exportFrameLines(history, false)).toHaveLength(650);
    expect(exportFrameLines(history, false)[0].at).toBe(0);
  });
});
