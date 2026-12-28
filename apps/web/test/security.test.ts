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
});
