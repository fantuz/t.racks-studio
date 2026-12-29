import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

describe('web access-code storage', () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', { languages: ['en'], language: 'en', platform: 'test' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('erases a credential saved by an older version and never writes it back', async () => {
    storage.setItem('dsp-studio.prefs', JSON.stringify({ theme: 'dark', pin: 'legacy-secret' }));
    const store = await import('../src/state/store.ts');
    expect(store.getState().prefs).not.toHaveProperty('pin');
    expect(storage.getItem('dsp-studio.prefs')).not.toContain('legacy-secret');
    expect(JSON.parse(storage.getItem('dsp-studio.prefs') ?? '{}')).not.toHaveProperty('pin');

    store.setPrefs({ clientName: 'desk' });
    expect(storage.getItem('dsp-studio.prefs')).not.toContain('legacy-secret');
    expect(JSON.parse(storage.getItem('dsp-studio.prefs') ?? '{}')).not.toHaveProperty('pin');
  });

  it('keeps a successful login credential only inside the live backend', async () => {
    const store = await import('../src/state/store.ts');
    const login = vi.fn(async () => 'admin' as const);
    store.setState({ backend: { login } as never });

    await expect(store.login('memory-only-secret')).resolves.toBe(true);
    expect(login).toHaveBeenCalledWith('memory-only-secret');
    expect(storage.getItem('dsp-studio.prefs') ?? '').not.toContain('memory-only-secret');
  });

  it('migrates transport-derived lastDevice keys and persists only opaque bridge IDs', async () => {
    const raw = 'usb:\\\\?\\hid#private-path:1';
    storage.setItem('dsp-studio.prefs', JSON.stringify({ lastDevice: raw }));
    const store = await import('../src/state/store.ts');
    expect(store.getState().prefs.lastDevice).toBe('');
    expect(storage.getItem('dsp-studio.prefs') ?? '').not.toContain('private-path');

    const opaque = 'device_AbCdEfGhIjKlMnOpQrStUv';
    store.setPrefs({ lastDevice: opaque });
    expect(store.getState().prefs.lastDevice).toBe(opaque);
    expect(JSON.parse(storage.getItem('dsp-studio.prefs') ?? '{}')).toMatchObject({ lastDevice: opaque });

    store.setPrefs({ lastDevice: 'serial:COM99:1' });
    expect(store.getState().prefs.lastDevice).toBe('');
    expect(storage.getItem('dsp-studio.prefs') ?? '').not.toContain('COM99');
  });

  it('migrates local devices to stable unique opaque IDs', async () => {
    const duplicate = 'device_AbCdEfGhIjKlMnOpQrStUv';
    storage.setItem('dsp-studio.local-devices', JSON.stringify([
      { spec: { kind: 'demo', model: 'dsp206', deviceId: 1 }, publicId: duplicate, label: 'One' },
      { spec: { kind: 'demo', model: 'dsp206', deviceId: 2 }, publicId: duplicate, label: 'Two' },
      { spec: { kind: 'demo', model: 'dsp408', deviceId: 3 }, publicId: 'demo:dsp408:3', label: 'Three' },
    ]));
    const { LocalBackend } = await import('../src/client/local.ts');
    const backend = new LocalBackend();
    await backend.start();
    const keys = backend.devices.map((device) => device.key);
    expect(keys).toHaveLength(3);
    expect(keys.every((key) => /^device_[A-Za-z0-9_-]{22}$/.test(key))).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    const persisted = storage.getItem('dsp-studio.local-devices') ?? '';
    expect(persisted).not.toContain('demo:dsp');
    const again = new LocalBackend();
    await again.start();
    expect(again.devices.map((device) => device.key)).toEqual(keys);
    backend.close(); again.close();
  });

  it('keeps WebHID and Web Serial transport handles behind stable opaque saved IDs', async () => {
    const hidId = 'device_HidHidHidHidHidHidHid1';
    const serialId = 'device_SerSerSerSerSerSerSerS';
    storage.setItem('dsp-studio.local-devices', JSON.stringify([
      { spec: { kind: 'webhid', name: 'DSP 204', deviceId: 1 }, publicId: hidId, label: 'USB rack' },
      { spec: { kind: 'webserial', name: 'USB 1234:5678', baud: 115200, deviceId: 1 }, publicId: serialId, label: 'Serial rack' },
    ]));
    const hid = { vendorId: 0x0168, productId: 0x0821, productName: 'DSP 204' } as HIDDevice;
    const port = { getInfo: () => ({ usbVendorId: 0x1234, usbProductId: 0x5678 }) } as SerialPort;
    vi.stubGlobal('window', { isSecureContext: true });
    vi.stubGlobal('navigator', {
      languages: ['en'], language: 'en', platform: 'test',
      hid: { getDevices: async () => [hid], addEventListener: vi.fn(), removeEventListener: vi.fn() },
      serial: { getPorts: async () => [port] },
    });
    const { LocalBackend } = await import('../src/client/local.ts');
    const first = new LocalBackend();
    await first.start();
    expect(first.devices.map((device) => device.key)).toEqual([hidId, serialId]);
    const saved = storage.getItem('dsp-studio.local-devices') ?? '';
    expect(saved).not.toMatch(/hid#|COM\d|\\\\\?\\/i);

    const second = new LocalBackend();
    await second.start();
    expect(second.devices.map((device) => device.key)).toEqual([hidId, serialId]);
    first.close(); second.close();
  });

  it('enforces a bridge-wide read-only capability before sending client mutations', async () => {
    const { BridgeBackend } = await import('../src/client/bridge.ts');
    const bridge = new BridgeBackend('ws://127.0.0.1/ws');
    bridge.readOnly = true;
    expect(() => bridge.library.save({ kind: 'preset', model: 'dsp206', name: 'No', data: {} })).toThrow('lecture seule');
    await expect(bridge.action('device_AbCdEfGhIjKlMnOpQrStUv', { t: 'mute', ch: 0, on: true }, 1)).rejects.toThrow('lecture seule');

    const { DeviceMirror } = await import('../src/client/mirror.ts');
    const fake = {
      readOnly: true, role: 'admin', devices: [], status: 'online', clientId: 1,
    } as never;
    const mirror = new DeviceMirror(fake, 'device_AbCdEfGhIjKlMnOpQrStUv', () => {});
    expect(mirror.readOnly).toBe(true);

    const { remoteAccessUi, topAccessUi } = await import('../src/ui/access.ts');
    expect(topAccessUi(true, false)).toEqual({ badge: 'bridge', allowRoleChange: false });
    expect(topAccessUi(false, true)).toEqual({ badge: 'device', allowRoleChange: true });
    expect(remoteAccessUi(true, false, true)).toEqual({ showRoleButton: false, message: 'immutable' });
    expect(remoteAccessUi(false, false, true)).toEqual({ showRoleButton: true, message: 'pin' });
  });
});
