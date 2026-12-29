import { describe, expect, it, vi } from 'vitest';
import { CMD } from '../src/commands.ts';
import { encodeFrame } from '../src/frame.ts';
import { probeIds, validateProbeMax } from '../src/probe.ts';
import type { Transport } from '../src/session.ts';

class ProbeTransport implements Transport {
  readonly kind = 'test';
  sent = 0;
  closed = false;
  private data: (chunk: Uint8Array) => void = () => {};
  private gone: (error?: Error) => void = () => {};
  private readonly answer: boolean;
  constructor(answer = false) { this.answer = answer; }
  send(bytes: Uint8Array): void {
    this.sent++;
    if (!this.answer) return;
    const id = bytes[3], cmd = bytes[5];
    if (id !== 1) return;
    const data = cmd === CMD.VERSION ? [...'DSP204 V0104P'].map((c) => c.charCodeAt(0)) : [];
    queueMicrotask(() => this.data(encodeFrame(cmd, data, id, 0)));
  }
  onData(cb: (chunk: Uint8Array) => void): void { this.data = cb; }
  onClose(cb: (error?: Error) => void): void { this.gone = cb; }
  close(): void { this.closed = true; this.gone(); }
}

describe('bounded device-id probing', () => {
  it('rejects non-numeric and out-of-range limits before using a transport', async () => {
    for (const value of [0, 251, Infinity, '16', null]) expect(() => validateProbeMax(value)).toThrow('invalide');
    const tr = new ProbeTransport();
    await expect(probeIds(tr, '1', { perIdMs: 1 })).rejects.toThrow('invalide');
    expect(tr.sent).toBe(0);
  });

  it('finds a device normally and applies one overall deadline', async () => {
    const tr = new ProbeTransport(true);
    await expect(probeIds(tr, 2, { perIdMs: 2, deadlineMs: 100 })).resolves.toEqual([
      { id: 1, version: 'DSP204 V0104P' },
    ]);
    expect(tr.sent).toBe(3);

    const stalled = new ProbeTransport();
    await expect(probeIds(stalled, 250, { perIdMs: 1_000, deadlineMs: 10 })).rejects.toMatchObject({ name: 'AbortError' });
    expect(stalled.sent).toBe(1);
  });

  it('cancels the active request and never advances after its client leaves', async () => {
    vi.useFakeTimers();
    try {
      const tr = new ProbeTransport();
      const abort = new AbortController();
      const pending = probeIds(tr, 16, { perIdMs: 1_000, deadlineMs: 10_000, signal: abort.signal });
      expect(tr.sent).toBe(1);
      abort.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(tr.sent).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('contains a synchronous transport failure without leaving a probe timer behind', async () => {
    class BrokenTransport extends ProbeTransport {
      override send(): void { throw new Error('synthetic send failure'); }
    }
    await expect(probeIds(new BrokenTransport(), 1, { perIdMs: 10_000 })).rejects.toThrow('synthetic send failure');
    const recovered = new ProbeTransport(true);
    await expect(probeIds(recovered, 1, { perIdMs: 5 })).resolves.toEqual([{ id: 1, version: 'DSP204 V0104P' }]);
  });
});
