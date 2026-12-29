import { describe, expect, it } from 'vitest';
import { CMD, SESSION_FRAME_FORMAT } from '@dsp-studio/protocol';
import {
  appendFrameLine, FRAME_HISTORY_LIMIT, FRAME_METER_LIMIT, normalizeFrameLine, snapshotFrameLines, visibleFrameLines, type FrameLine,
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
});
