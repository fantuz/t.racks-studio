import { describe, expect, it } from 'vitest';
import { CMD, cmd, REPLY_PAGE } from '../src/commands.ts';
import { encodeFrame, FrameParser, type Frame } from '../src/frame.ts';
import { serializeConfig } from '../src/config.ts';
import { describeSource, validateSource } from '../src/devices.ts';
import { decodeMeters } from '../src/meters.ts';
import { MODELS, modelFromVersion } from '../src/models.ts';
import { DeviceProxy } from '../src/proxy.ts';
import { DeviceSession, type Transport } from '../src/session.ts';
import { VirtualDsp } from '../src/sim.ts';

describe('DSP204 guarded first-stage support', () => {
  it('describes only the measured 2 x 4, 724-byte, 15-page shape', () => {
    const m = MODELS.dsp204;
    expect(m).toMatchObject({
      inputs: 2, outputs: 4, configSize: 724, pageSize: 50, pages: 15,
      userPresets: 20, control: 'read-only', safeEepromRead: false, fileMagic: null,
    });
    expect(modelFromVersion('DSP204 V0104P')?.id).toBe('dsp204');
    expect(modelFromVersion('DSP204 V0104')?.id).toBe('dsp204');
  });

  it('can be rehearsed as a bounded read-only demo device', () => {
    const source = validateSource({ kind: 'demo', model: 'dsp204', deviceId: 2 });
    expect(source).toEqual({ kind: 'demo', model: 'dsp204', deviceId: 2 });
    expect(describeSource(source)).toBe('Démo DSP 204 · ID 2');
    expect(MODELS.dsp204.control).toBe('read-only');
    expect(() => validateSource({ kind: 'demo', model: 'dsp205' })).toThrow(/modèle inconnu/);
  });

  it('connects, reads the live configuration and meters, and never reads EEPROM', async () => {
    const sim = new VirtualDsp({ model: 'dsp204', latencyMs: 0 });
    const s = new DeviceSession(sim.transport(), { timeoutMs: 100, retries: 0, meterIntervalMs: 10_000 });
    const sent: number[] = [];
    s.on('frame', (f) => { if (f.dir === 'tx') sent.push(Number.parseInt(f.hex.slice(0, 2), 16)); });

    await s.connect();
    s.stopMeters();
    expect(s.snap.status).toBe('ready');
    expect(s.snap.model).toBe('dsp204');
    expect(s.snap.version).toBe('DSP204 V0104P');
    expect(s.snap.versionExt).toBe('');
    expect(s.snap.presets).toHaveLength(20);
    expect(s.snap.system).toBeNull();
    expect(s.snap.scan).toBeNull();
    expect(serializeConfig(s.config!)).toEqual(sim.image());
    expect(sent).not.toContain(CMD.EEPROM_READ);
    expect(sent.filter((x) => x === CMD.READ_PAGE)).toHaveLength(15);

    const meter = await s.request(cmd.meters(), [CMD.METERS]);
    expect(decodeMeters(meter.data, 2, 4).levels).toHaveLength(6);
    expect(await s.scan()).toBeNull();
    await s.close();
  });

  it('rejects every unvalidated or state-changing command before it reaches the transport', async () => {
    const sim = new VirtualDsp({ model: 'dsp204', latencyMs: 0 });
    const s = new DeviceSession(sim.transport(), { timeoutMs: 100, retries: 0, meterIntervalMs: 10_000 });
    await s.connect();
    s.stopMeters();
    const before = serializeConfig(s.config!);
    await expect(s.apply({ t: 'gain', ch: 2, raw: 260 })).rejects.toThrow(/lecture seule/);
    await expect(s.loadPreset(1)).rejects.toThrow(/lecture seule/);
    await expect(s.factoryReset()).rejects.toThrow(/lecture seule/);
    await expect(s.request(cmd.eepromRead(0, 1), [CMD.EEPROM_READ])).rejects.toThrow(/non validée/);
    await expect(s.request({ cmd: CMD.READ_PAGE_ALT, data: [0] }, [CMD.READ_PAGE_ALT])).rejects.toThrow(/non validée/);
    await expect(s.request(cmd.readPage(15), [CMD.READ_PAGE])).rejects.toThrow(/hors limites/);
    await expect(s.request(cmd.presetName(21), [CMD.GET_PRESET_NAME])).rejects.toThrow(/hors limites/);
    await expect(s.request({ cmd: CMD.METERS, data: [0] }, [CMD.METERS])).rejects.toThrow(/hors limites/);
    expect(serializeConfig(s.config!)).toEqual(before);
    expect(serializeConfig(sim.config)).toEqual(before);
    await s.close();
  });

  it('allows only the identification handshake until the model is known', async () => {
    const sim = new VirtualDsp({ model: 'dsp204', latencyMs: 2 });
    const s = new DeviceSession(sim.transport(), { timeoutMs: 100, retries: 0, meterIntervalMs: 10_000 });
    const sent: number[] = [];
    s.on('frame', (f) => { if (f.dir === 'tx') sent.push(Number.parseInt(f.hex.slice(0, 2), 16)); });

    const connecting = s.connect();
    await expect(s.lock('1234')).rejects.toThrow(/identification/);
    await connecting;
    s.stopMeters();
    expect(sent).not.toContain(CMD.LOCK);
    expect(s.snap.status).toBe('ready');
    await s.close();
  });

  it.each(['short', 'long'] as const)('rejects a %s final configuration page', async (kind) => {
    const sim = new VirtualDsp({ model: 'dsp204', latencyMs: 0 });
    const base = sim.transport();
    const parser = new FrameParser();
    const transport: Transport = {
      kind: 'corrupt-page',
      send: (bytes) => base.send(bytes),
      onClose: (cb) => base.onClose(cb),
      close: () => base.close(),
      onData: (cb) => base.onData((chunk) => {
        for (const f of parser.push(chunk)) {
          let frame: Frame = f;
          if (f.cmd === REPLY_PAGE && f.data[0] === 14) {
            const data = kind === 'short'
              ? f.data.subarray(0, f.data.length - 1)
              : Uint8Array.from([...f.data, 0]);
            frame = { ...f, data };
          }
          cb(encodeFrame(frame.cmd, frame.data, frame.src, frame.dst));
        }
      }),
    };
    const s = new DeviceSession(transport, { timeoutMs: 100, retries: 0, meterIntervalMs: 10_000 });
    await expect(s.connect()).rejects.toThrow(/page 14/);
    await s.close();
  });

  it('turns off proxy scanning when the detected model has no validated EEPROM layout', async () => {
    const sim = new VirtualDsp({ model: 'dsp204', latencyMs: 0 });
    const s = new DeviceSession(sim.transport(), { timeoutMs: 100, retries: 0, meterIntervalMs: 10_000 });
    let persisted = 0;
    const proxy = new DeviceProxy({
      on: true,
      reference: null,
      label: () => 'DSP 204',
      host: {
        save: async () => ({ id: 'unused', name: 'unused', savedAt: 'unused' }),
        load: async () => null,
        persist: () => { persisted++; },
      },
    });
    proxy.attach(s);
    await s.connect();
    s.stopMeters();
    expect(proxy.on).toBe(false);
    expect(s.watchMs).toBe(0);
    expect(persisted).toBeGreaterThan(0);
    expect(() => proxy.set(true)).toThrow(/lecture seule/);
    await s.close();
  });
});
