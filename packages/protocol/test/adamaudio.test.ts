import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as adapter from '../src/adamaudio.ts';
import { MODELS } from '../src/models.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, 'fixtures', 'adamaudio-external-dsp-v1-transparent.json');
const raw = readFileSync(fixturePath);
const fixture = JSON.parse(raw.toString('utf8')) as unknown;
const consumerSource = readFileSync(join(here, '..', 'src', 'adamaudio.ts'), 'utf8');

describe('ADAM Controller schema-1 preview boundary', () => {
  it('shares the byte-stable transparent golden fixture', () => {
    expect(raw.at(-1)).toBe(0x0a);
    expect(createHash('sha256').update(raw).digest('hex'))
      .toBe('f741a9d7e46afbf658779b19bcc75212200eca4db63e5d36f886412b68b92020');
  });

  it('reproduces both digests as a display-only golden-fixture preview', async () => {
    const preview = await adapter.previewAdamGoldenFixtureObject(fixture);
    expect(preview).toMatchObject({
      schema: 1,
      topology: 'transparent-front-end',
      processor: 'dsp204',
      apply: false,
      subLowPassHz: 100,
      satelliteHighPassHz: 85,
      checksum: 'b992e672423fbe96f065c7d5b1df889ded7432c9c327b43c58a21e846f9650ed',
    });
    expect(preview.routes).toEqual([
      { input: 'left', output: 1, role: 'shared-left' },
      { input: 'right', output: 2, role: 'shared-right' },
    ]);
    expect(MODELS[preview.processor].control).toBe('read-only');
  });

  it('exports no raw parser and rejects text or byte input', async () => {
    expect(Object.keys(adapter).sort()).toEqual([
      'AdamExternalDspError', 'previewAdamGoldenFixtureObject',
    ]);
    await expect(adapter.previewAdamGoldenFixtureObject(raw.toString('utf8')))
      .rejects.toThrow(/invalid ADAM/);
    await expect(adapter.previewAdamGoldenFixtureObject(new Uint8Array(raw)))
      .rejects.toThrow(/invalid ADAM/);
  });

  it('has no device, session, transport, command, RPC, proxy or network dependency', () => {
    expect(consumerSource).not.toMatch(/^\s*import\b/m);
    expect(consumerSource).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
    expect(consumerSource).not.toMatch(/\b(DeviceSession|Transport|CMD|callSession)\b/);
    expect(consumerSource).not.toMatch(
      /\b(fetch|WebSocket|XMLHttpRequest|HIDDevice|SerialPort)\b|navigator\.(hid|serial)|globalThis\.fetch/,
    );
  });

  it.each([
    ['apply flag', (doc: Record<string, unknown>) => { doc.apply = true; }],
    ['crossfeed', (doc: Record<string, unknown>) => {
      (doc.routes as Record<string, unknown>[])[0].input = 'right';
    }],
    ['output gain', (doc: Record<string, unknown>) => {
      (doc.outputs as Record<string, unknown>[])[0].gain_db = 0.5;
    }],
    ['private producer text', (doc: Record<string, unknown>) => {
      (doc.producer as Record<string, unknown>).version = 'C:\\private';
    }],
    ['forged digest', (doc: Record<string, unknown>) => { doc.sha256 = '0'.repeat(64); }],
    ['active topology', (doc: Record<string, unknown>) => { doc.topology = 'active-2x4'; }],
  ])('rejects %s at the semantic-fixture boundary', async (_name, mutate) => {
    const changed = structuredClone(fixture) as Record<string, unknown>;
    mutate(changed);
    await expect(adapter.previewAdamGoldenFixtureObject(changed)).rejects.toThrow(/invalid ADAM/);
  });
});
