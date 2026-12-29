// End-to-end tests of the bridge: real HTTP / WebSocket server, demo devices, several clients.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { access, chmod, copyFile, link, mkdtemp, mkdir, readFile, readdir, rename, symlink, unlink, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { CMD, GAIN_RAW_0DB, PROXY_TAG, PROXY_WATCH_MS, SESSION_FRAME_FORMAT, type ProxyState, type SourceSpec } from '@dsp-studio/protocol';
import { Hub, type DeviceInfo } from '../src/hub.ts';
import { Library } from '../src/library.ts';
import { Levelers } from '../src/leveler.ts';
import { guardedHttpHandler, hostAllowed, isLoopbackHost, originAllowed, publicSandboxCapability, sameOriginHost, sandboxOf, startServer, WebSocketAdmission, WS_RESOURCE_LIMITS } from '../src/server.ts';
import {
  consumePublicSandbox, listenerFailureMessage, loadSaved, parseArgs, PUBLIC_SANDBOX_MARKER,
} from '../src/main.ts';
import { bridgeChildEnv, createPublicSandboxGrant, sanitizedChildEnv } from '../../../deploy/demo/demo.ts';

type Msg = Record<string, unknown> & { t: string };

class TestClient {
  ws: WebSocket;
  msgs: Msg[] = [];
  private rid = 0;
  private waiters: { f: (m: Msg) => boolean; res: (m: Msg) => void }[] = [];
  constructor(url: string, origin?: string, host?: string, localAddress?: string) {
    this.ws = new WebSocket(url, {
      ...(origin ? { origin } : {}),
      ...(host ? { headers: { Host: host } } : {}),
      ...(localAddress ? { localAddress } : {}),
    });
    this.ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as Msg;
      this.msgs.push(m);
      for (const w of [...this.waiters]) if (w.f(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res(m); }
    });
  }
  open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); });
  }
  wait(f: (m: Msg) => boolean, ms = 3000): Promise<Msg> {
    const found = this.msgs.find(f);
    if (found) return Promise.resolve(found);
    return new Promise((res, rej) => {
      const w = { f, res: (m: Msg) => { clearTimeout(t); res(m); } };
      const t = setTimeout(() => { this.waiters.splice(this.waiters.indexOf(w), 1); rej(new Error('timeout')); }, ms);
      this.waiters.push(w);
    });
  }
  async req(msg: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    const rid = ++this.rid;
    const p = new Promise<Msg>((res) => this.waiters.push({ f: (m) => m.t === 'result' && m.rid === rid, res }));
    this.ws.send(JSON.stringify({ ...msg, rid }));
    return (await p) as unknown as { ok: boolean; value?: unknown; error?: string };
  }
  close(): void { this.ws.close(); }
}

async function waitOnline(hub: Hub, key: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (hub.get(key)?.state === 'online') return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('device not online');
}

async function tree(dir: string, root = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    const relative = path.slice(root.length + 1).replace(/\\/g, '/');
    if (entry.isDirectory()) Object.assign(out, await tree(path, root));
    else out[relative] = (await readFile(path)).toString('base64');
  }
  return out;
}

describe('bridge server (open access)', () => {
  let dir: string;
  let hub: Hub;
  let url: string;
  let base: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const KEY = 'demo:dsp206:1';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-'));
    const web = join(dir, 'web');
    await mkdir(join(web, 'assets'), { recursive: true });
    await writeFile(join(web, 'index.html'), '<!doctype html><title>t.racks Studio</title>');
    await writeFile(join(web, 'assets', 'app.js'), 'console.log(1)');
    const library = new Library(join(dir, 'lib'));
    await library.init();
    hub = new Hub();
    hub.add({ kind: 'demo', model: 'dsp206' });
    server = await startServer({ port: 0, host: '127.0.0.1', webDir: web, library, hub, log: () => {} });
    const port = (server.address() as AddressInfo).port;
    url = `ws://127.0.0.1:${port}/ws`;
    base = `http://127.0.0.1:${port}`;
    await waitOnline(hub, KEY);
  });
  afterAll(async () => {
    server.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the web app with an SPA fallback and the health endpoint', async () => {
    const h = await (await fetch(`${base}/api/health`)).json();
    expect(h).toMatchObject({ ok: true, version: '0.1.0', readOnly: false, clients: 0 });
    expect(h).not.toHaveProperty('devices');
    const idx = await fetch(`${base}/`);
    expect(await idx.text()).toContain('t.racks Studio');
    const js = await fetch(`${base}/assets/app.js`);
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(js.headers.get('cache-control')).toContain('immutable');
    const deep = await fetch(`${base}/presets/1`);
    expect(await deep.text()).toContain('t.racks Studio');
    const trav = await fetch(`${base}/..%2f..%2fpackage.json`);
    expect(await trav.text()).not.toContain('"name"');
    const malformed = await fetch(`${base}/%E0%A4%A`);
    expect(malformed.status).toBe(400);
    expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true });
  });

  it('greets, lists devices and gives the admin role without PIN', async () => {
    const c = new TestClient(url);
    await c.open();
    const w = await c.wait((m) => m.t === 'welcome');
    expect(w.pinRequired).toBe(false);
    const r = await c.req({ t: 'hello', name: 'test' });
    expect(r.ok).toBe(true);
    expect((r.value as { role: string }).role).toBe('admin');
    c.close();
  });

  it('keeps every client in sync and tags actions with their origin', async () => {
    const a = new TestClient(url), b = new TestClient(url);
    await Promise.all([a.open(), b.open()]);
    const wa = await a.wait((m) => m.t === 'welcome');
    await a.req({ t: 'hello' }); await b.req({ t: 'hello' });
    const sub = await a.req({ t: 'subscribe', key: KEY });
    expect(sub.ok).toBe(true);
    const snap = (sub.value as { snap: { config: { inputs: { gain: number }[] } } }).snap;
    expect(snap.config.inputs[0].gain).toBe(GAIN_RAW_0DB);
    await b.req({ t: 'subscribe', key: KEY });

    const r = await a.req({ t: 'action', key: KEY, seq: 7, action: { t: 'gain', ch: 0, raw: 250 } });
    expect(r).toMatchObject({ ok: true });
    const echoA = await a.wait((m) => m.t === 'action' && (m.action as { t: string }).t === 'gain');
    const echoB = await b.wait((m) => m.t === 'action' && (m.action as { t: string }).t === 'gain');
    expect(echoA).toMatchObject({ key: hub.get(KEY)!.publicId, origin: wa.id, seq: 7, action: { t: 'gain', ch: 0, raw: 250 } });
    expect(echoB).toMatchObject({ key: hub.get(KEY)!.publicId, origin: wa.id, seq: 7 });
    expect(hub.get(KEY)!.session!.config!.inputs[0].gain).toBe(250);
    expect(hub.get(KEY)!.sim!.config.inputs[0].gain).toBe(250);

    // meters stream to subscribers
    const meters = await b.wait((m) => m.t === 'meters');
    expect((meters.db as number[]).length).toBe(8);
    a.close(); b.close();
  });

  it('validates actions and calls', async () => {
    const c = new TestClient(url);
    await c.open();
    await c.req({ t: 'hello' });
    expect(await c.req({ t: 'action', key: KEY, action: { t: 'gain', ch: 0, raw: 9999 } })).toMatchObject({ ok: false, error: 'gain invalide' });
    expect(await c.req({ t: 'action', key: KEY, action: { t: 'geq', ch: 3, band: 0, raw: 120 } })).toMatchObject({ ok: false, error: 'entrée invalide' });
    expect(await c.req({ t: 'action', key: KEY, action: { t: 'boom' } })).toMatchObject({ ok: false, error: 'action inconnue' });
    expect(await c.req({ t: 'call', key: KEY, method: 'constructor' })).toMatchObject({ ok: false, error: 'méthode inconnue' });
    expect(await c.req({ t: 'call', key: KEY, method: 'loadPreset', args: [99] })).toMatchObject({ ok: false, error: 'preset invalide' });
    expect(await c.req({ t: 'call', key: KEY, method: 'pushConfig', args: [{ model: 'dsp408' }] })).toMatchObject({ ok: false });
    expect(await c.req({ t: 'action', key: 'nope', action: { t: 'mute', ch: 0, on: true } })).toMatchObject({ ok: false, error: 'appareil inconnu' });
    c.close();
  });

  it('stores and recalls presets through calls', async () => {
    const c = new TestClient(url);
    await c.open();
    await c.req({ t: 'hello' });
    await c.req({ t: 'action', key: KEY, action: { t: 'mute', ch: 2, on: true } });
    expect(await c.req({ t: 'call', key: KEY, method: 'storePreset', args: [3, 'Concert'] })).toMatchObject({ ok: true });
    expect(await c.req({ t: 'call', key: KEY, method: 'loadPreset', args: [0] })).toMatchObject({ ok: true });
    expect(hub.get(KEY)!.session!.config!.outputs[0].mute).toBe(false);
    expect(await c.req({ t: 'call', key: KEY, method: 'loadPreset', args: [3] })).toMatchObject({ ok: true });
    const s = hub.get(KEY)!.session!;
    expect(s.config!.outputs[0].mute).toBe(true);
    expect(s.config!.presetName).toBe('Concert');
    expect(s.snap.presets[2]).toMatchObject({ slot: 3, name: 'Concert', user: true });
    c.close();
  });

  it('shares a library between clients', async () => {
    const c = new TestClient(url);
    await c.open();
    await c.req({ t: 'hello' });
    const saved = await c.req({ t: 'library.save', entry: { kind: 'preset', model: 'dsp206', name: 'Salle A', data: { x: 1 }, tags: ['salle'] } });
    expect(saved.ok).toBe(true);
    const id = (saved.value as { id: string }).id;
    const list = await c.req({ t: 'library.list' });
    expect((list.value as { id: string; name: string }[]).find((e) => e.id === id)?.name).toBe('Salle A');
    const got = await c.req({ t: 'library.get', id });
    expect((got.value as { data: unknown }).data).toEqual({ x: 1 });
    expect(await c.req({ t: 'library.get', id: '../../etc/passwd' })).toMatchObject({ ok: false, error: 'identifiant invalide' });
    expect(await c.req({ t: 'library.remove', id })).toMatchObject({ ok: true });
    c.close();
  });

  it('refuses web pages from other origins', async () => {
    const c = new TestClient(url, 'https://evil.example');
    await expect(c.open()).rejects.toThrow();
    const badHost = new TestClient(url, undefined, 'evil.example');
    await expect(badHost.open()).rejects.toThrow();
    expect(originAllowed(undefined, ['http://127.0.0.1:8080'])).toBe(false);
    expect(originAllowed(undefined, ['http://127.0.0.1:8080'], [], true)).toBe(true);
    expect(originAllowed('http://192.168.1.5:8080', ['http://192.168.1.5:8080'])).toBe(true);
    expect(originAllowed('http://localhost:5173', ['http://192.168.1.5:8080'])).toBe(false);
    expect(originAllowed('https://evil.example', ['http://192.168.1.5:8080'])).toBe(false);
    expect(originAllowed('https://ad.github.io', ['http://192.168.1.5:8080'], ['https://ad.github.io'])).toBe(true);
    expect(originAllowed('https://evil.example', ['http://192.168.1.5:8080'], ['*'])).toBe(false);
    expect(hostAllowed('192.168.1.5:8080', ['192.168.1.5:8080'])).toBe(true);
    expect(hostAllowed('evil.example', ['192.168.1.5:8080'])).toBe(false);
    expect(hostAllowed(undefined, ['192.168.1.5:8080'])).toBe(false);
    expect(sameOriginHost('demo.example:8080', 'http://demo.example:8080', 'http:')).toBe(true);
    expect(sameOriginHost('demo.example:8080', 'https://demo.example:8080', 'http:')).toBe(true);
    expect(sameOriginHost('demo.example', 'http://demo.example:80', 'http:')).toBe(true);
    expect(sameOriginHost('DEMO.example:443', 'https://demo.EXAMPLE', 'http:')).toBe(true);
    expect(sameOriginHost('demo.example', 'https://demo.example:443', 'https:')).toBe(true);
    expect(sameOriginHost('demo.example', 'http://demo.example', 'https:')).toBe(false);
    expect(sameOriginHost('demo.example:8080', 'ftp://demo.example:8080', 'http:')).toBe(false);
    expect(sameOriginHost('demo.example:8080', 'https://user@demo.example:8080', 'http:')).toBe(false);
    expect(sameOriginHost('demo.example:8080', ' https://demo.example:8080', 'http:')).toBe(false);
    expect(sameOriginHost('demo.example:8080', 'https://demo.example:8080 ', 'http:')).toBe(false);
    expect(sameOriginHost(' demo.example:8080', 'https://demo.example:8080', 'http:')).toBe(false);
    expect(sameOriginHost('192.0.2.10:8080', 'http://evil.example:8080', 'http:')).toBe(false);
    expect(sameOriginHost('demo.example:8080', undefined, 'http:')).toBe(false);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('127.255.255.255')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('127.999.999.999')).toBe(false);
    expect(isLoopbackHost('127.01.1.1')).toBe(false);
    expect(isLoopbackHost('localhost.example')).toBe(false);
    expect(isLoopbackHost(' localhost ')).toBe(false);
    expect(isLoopbackHost('[::1]')).toBe(false);
  });

  it('survives non-object, malformed and oversized WebSocket input', async () => {
    const c = new TestClient(url);
    await c.open();
    for (const value of ['null', 'true', '42', '"text"', '[]', '{']) c.ws.send(value);
    c.ws.send('{"t":"hello",', { fin: false });
    c.ws.send('"rid":77}', { fin: true });
    expect(await c.wait((m) => m.t === 'result' && m.rid === 77)).toMatchObject({ ok: true });
    expect(await c.req({ t: 'hello' })).toMatchObject({ ok: true });
    c.ws.send(Buffer.alloc(4 * 1024 * 1024 + 1));
    await new Promise<void>((resolve) => c.ws.once('close', () => resolve()));
    const health = await (await fetch(`${base}/api/health`)).json();
    expect(health).toMatchObject({ ok: true });

    const aborted = new WebSocket(url);
    await new Promise<void>((resolveOpen, reject) => {
      aborted.once('open', resolveOpen);
      aborted.once('error', reject);
    });
    aborted.terminate();
    await new Promise<void>((resolveClose) => aborted.once('close', () => resolveClose()));
    expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true });
  });

  it('bounds queued WebSocket work, cancels its probe and recovers cleanly', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const stalled = createNetServer((socket) => {
      sockets.add(socket);
      socket.resume();
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolveListen) => stalled.listen(0, '127.0.0.1', resolveListen));
    const probePort = (stalled.address() as AddressInfo).port;
    const c = new TestClient(url);
    try {
      await c.open();
      await c.req({ t: 'hello' });
      for (const max of [0, 251, Infinity, '16']) {
        expect(await c.req({ t: 'probe', spec: { kind: 'tcp', host: '127.0.0.1', port: probePort }, max })).toMatchObject({ ok: false, error: expect.stringContaining('invalide') });
      }
      expect(sockets.size).toBe(0); // invalid limits are rejected before opening a transport

      c.ws.send(JSON.stringify({ t: 'probe', rid: 9_001, spec: { kind: 'tcp', host: '127.0.0.1', port: probePort }, max: 16 }));
      await vi.waitFor(() => expect(sockets.size).toBe(1));
      const almost = JSON.stringify({ t: 'unknown', padding: 'x'.repeat(3 * 1024 * 1024) });
      c.ws.send(almost); c.ws.send(almost); c.ws.send(almost);
      await new Promise<void>((resolveClose) => c.ws.once('close', () => resolveClose()));
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 5_000 });
      expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true });
      const recovered = new TestClient(url);
      await recovered.open();
      expect(await recovered.req({ t: 'hello' })).toMatchObject({ ok: true });
      recovered.close();
    } finally {
      c.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolveClose) => stalled.close(() => resolveClose()));
    }
  }, 15_000);

  it('limits live connections and handshake bursts independently per address', () => {
    const limits = { ...WS_RESOURCE_LIMITS, totalConnections: 2, connectionsPerIp: 1, handshakesPerMinute: 2 };
    const admission = new WebSocketAdmission(limits);
    expect(admission.allow('192.0.2.1', 1_000)).toBe(true);
    admission.opened('192.0.2.1');
    expect(admission.allow('192.0.2.1', 1_001)).toBe(false); // per-IP live limit
    expect(admission.allow('192.0.2.2', 1_001)).toBe(true); // a separate address remains available
    admission.opened('192.0.2.2');
    expect(admission.allow('192.0.2.3', 1_002)).toBe(false); // global live limit
    admission.closed('192.0.2.1');
    expect(admission.allow('192.0.2.1', 1_003)).toBe(false); // third handshake in the minute
    expect(admission.allow('192.0.2.1', 61_004)).toBe(true); // rate window expires
  });

  it('keeps denied handshake bursts and fresh-source floods in fixed retained space', () => {
    const limits = {
      ...WS_RESOURCE_LIMITS, totalConnections: 100, connectionsPerIp: 100,
      handshakesPerMinute: 3, handshakeSourceStates: 8,
    };
    const admission = new WebSocketAdmission(limits);
    let allowed = 0;
    for (let i = 0; i < 10_000; i++) if (admission.allow('192.0.2.10', 1_000)) allowed++;
    expect(allowed).toBe(3);
    expect(admission.retainedHandshakeState()).toEqual({ sources: 1, maximumCount: 3 });

    for (let i = 0; i < 2_000; i++) expect(admission.allow(`198.51.${Math.floor(i / 256)}.${i % 256}`, 2_000)).toBe(true);
    expect(admission.retainedHandshakeState()).toEqual({ sources: 8, maximumCount: 1 });
    expect(admission.allow('198.51.7.207', 2_001)).toBe(true);
    expect(admission.allow('198.51.7.207', 2_002)).toBe(true);
    expect(admission.allow('198.51.7.207', 2_003)).toBe(false);
    expect(admission.retainedHandshakeState()).toEqual({ sources: 8, maximumCount: 3 });
    expect(admission.allow('198.51.7.207', 62_004)).toBe(true);
  });

  it('enforces the per-address live-connection limit and releases a closed slot', async () => {
    const peers: TestClient[] = [];
    try {
      for (let i = 0; i < WS_RESOURCE_LIMITS.connectionsPerIp; i++) {
        const peer = new TestClient(url);
        await peer.open();
        peers.push(peer);
      }
      const excess = new TestClient(url);
      await expect(excess.open()).rejects.toThrow();
      peers.pop()!.close();
      await vi.waitFor(async () => expect((await (await fetch(`${base}/api/health`)).json() as { clients: number }).clients).toBe(WS_RESOURCE_LIMITS.connectionsPerIp - 1));
      const replacement = new TestClient(url);
      await replacement.open();
      peers.push(replacement);
    } finally {
      for (const peer of peers) peer.close();
      await vi.waitFor(async () => expect((await (await fetch(`${base}/api/health`)).json() as { clients: number }).clients).toBe(0));
    }
  });

  it('coalesces replaceable telemetry but preserves ordered audit frames under backpressure', async () => {
    const c = new TestClient(url);
    try {
      await c.open();
      await c.req({ t: 'hello' });
      await c.req({ t: 'subscribe', key: KEY, debug: true });
      const socket = (c.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
      socket.pause();
      const dense = Array.from({ length: 160_000 }, () => -20);
      hub.emit('meters', KEY, { db: dense, status: 1 });
      hub.emit('meters', KEY, { db: dense, status: 2 });
      // Synthetic large records cross the soft backpressure boundary. The earlier forbidden opcode
      // is intentionally conspicuous: it must arrive before the later meter frame or the audit fails.
      const padding = 'aa '.repeat(200 * 1024);
      hub.emit('frame', KEY, { dir: 'rx', format: SESSION_FRAME_FORMAT, cmd: 0x20, hex: `20 ${padding}01`, t: 1 });
      hub.emit('frame', KEY, { dir: 'rx', format: SESSION_FRAME_FORMAT, cmd: CMD.METERS, hex: `40 ${padding}02`, t: 2 });
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      socket.resume();
      const first = await c.wait((m) => m.t === 'frame' && m.cmd === 0x20);
      const second = await c.wait((m) => m.t === 'frame' && m.cmd === CMD.METERS);
      expect(first).toMatchObject({ cmd: 0x20, at: 1 });
      expect(second).toMatchObject({ cmd: CMD.METERS, at: 2 });
      expect(c.msgs.indexOf(first)).toBeLessThan(c.msgs.indexOf(second));
      await expect(c.wait((m) => m.t === 'meters' && m.status === 2)).resolves.toMatchObject({ status: 2 });
      expect(c.msgs.some((m) => m.t === 'meters' && m.status === 1)).toBe(false);
      expect(await c.req({ t: 'devices' })).toMatchObject({ ok: true });
    } finally { c.close(); }
  }, 15_000);

  it('terminates a slow consumer rather than silently dropping large RPC results', async () => {
    const c = new TestClient(url);
    let id = '';
    try {
      await c.open();
      await c.req({ t: 'hello' });
      const saved = await c.req({
        t: 'library.save', entry: { kind: 'scene', model: 'dsp206', name: 'Backpressure', data: { blob: 'x'.repeat(1_700_000) } },
      });
      id = String((saved.value as { id: string }).id);
      const socket = (c.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
      const closed = new Promise<void>((resolveClose) => c.ws.once('close', () => resolveClose()));
      socket.pause();
      for (let rid = 20_000; rid < 20_010; rid++) c.ws.send(JSON.stringify({ t: 'library.get', id, rid }));
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      socket.resume();
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('slow consumer remained connected')), 5_000)),
      ]);
      expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true });
      const recovered = new TestClient(url);
      await recovered.open();
      expect(await recovered.req({ t: 'hello' })).toMatchObject({ ok: true });
      if (id) await recovered.req({ t: 'library.remove', id });
      id = '';
      recovered.close();
    } finally {
      c.close();
    }
  }, 15_000);

  it('turns unexpected async HTTP failures into one 500 and never rewrites a completed response', async () => {
    const log = vi.fn();
    const response = {
      writableEnded: false, destroyed: false, headersSent: false,
      writeHead: vi.fn(function (this: { headersSent: boolean }) { this.headersSent = true; return this; }),
      end: vi.fn(function (this: { writableEnded: boolean }) { this.writableEnded = true; return this; }),
      destroy: vi.fn(),
    };
    guardedHttpHandler(async () => { throw new Error('synthetic handler failure'); }, log)({} as never, response as never);
    await vi.waitFor(() => expect(response.end).toHaveBeenCalledTimes(1));
    expect(response.writeHead).toHaveBeenCalledWith(500, expect.any(Object));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('synthetic handler failure'));

    const ended = {
      writableEnded: true, destroyed: false, headersSent: true,
      writeHead: vi.fn(), end: vi.fn(), destroy: vi.fn(),
    };
    guardedHttpHandler(async () => { throw new Error('late failure'); }, log)({} as never, ended as never);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('late failure')));
    expect(ended.writeHead).not.toHaveBeenCalled();
    expect(ended.end).not.toHaveBeenCalled();
  });

  it('survives malformed raw HTTP request targets', async () => {
    const port = (server.address() as AddressInfo).port;
    const response = await new Promise<string>((resolveResponse, reject) => {
      const socket = netConnect(port, '127.0.0.1');
      let text = '';
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write('GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
      socket.on('data', (chunk) => { text += chunk; });
      socket.on('end', () => resolveResponse(text));
      socket.on('error', reject);
    });
    expect(response).toMatch(/400|adresse invalide/i);
    expect(await (await fetch(`${base}/api/health`)).json()).toMatchObject({ ok: true });
  });
});

describe('bridge server (PIN roles)', () => {
  let dir: string;
  let hub: Hub;
  let url: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const KEY = 'demo:dsp408:1';
  let PUBLIC_KEY = '';
  const USB_PATH = '\\\\?\\hid#secret';
  const SERIAL_PATH = 'COM99';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    hub = new Hub();
    const d = hub.add({ kind: 'demo', model: 'dsp408' });
    PUBLIC_KEY = d.publicId;
    d.proxy.reference = { id: 'secret-library-id', name: 'Secret reference', savedAt: new Date(0).toISOString() };
    const usb = hub.add({ kind: 'usb', path: USB_PATH }, `Rack ${USB_PATH} main`, false);
    const serial = hub.add({ kind: 'serial', path: SERIAL_PATH, baud: 115200 }, `Legacy ${SERIAL_PATH} adapter`, false);
    usb.error = `failed at ${USB_PATH}`;
    serial.error = `failed at ${SERIAL_PATH}`;
    const pins = { admin: '4321', operator: '1111' };
    const options = { port: 0, host: '127.0.0.1', webDir: null, library, hub, pins, log: () => {} };
    server = await startServer(options);
    expect(options.pins).toBeUndefined();
    pins.admin = 'discarded'; pins.operator = 'discarded'; // verification uses the salted derivations
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
    await waitOnline(hub, KEY);
    await d.session!.readSystem();
    Object.assign(d.session!.snap.system!, { lockPassword: 'lock-secret', ptsPassword: 'pts-secret' });
  });
  afterAll(async () => {
    server.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('viewer, operator and admin rights', async () => {
    const v = new TestClient(url);
    await v.open();
    expect((await v.wait((m) => m.t === 'welcome')).pinRequired).toBe(true);
    const viewerHello = (await v.req({ t: 'hello' })).value as { role: string; devices: DeviceInfo[] };
    expect(viewerHello).toMatchObject({ role: 'viewer' });
    expect(viewerHello.devices.find((d) => d.spec.kind === 'usb')).toMatchObject({ label: 'USB', error: 'liaison indisponible' });
    expect(viewerHello.devices.find((d) => d.spec.kind === 'usb')?.spec).not.toHaveProperty('path');
    expect(viewerHello.devices.find((d) => d.spec.kind === 'serial')).toMatchObject({ label: 'Série', error: 'liaison indisponible', spec: { path: '[redacted]' } });
    const viewerWire = JSON.stringify(viewerHello);
    expect(viewerWire).not.toContain(USB_PATH);
    expect(viewerWire).not.toContain(SERIAL_PATH);
    expect(viewerWire).not.toContain(KEY);
    expect(viewerHello.devices.every((d) => /^device_[A-Za-z0-9_-]{22}$/.test(d.key))).toBe(true);
    expect(await v.req({ t: 'subscribe', key: KEY })).toMatchObject({ ok: false, error: 'appareil inconnu' });
    const viewerSub = await v.req({ t: 'subscribe', key: PUBLIC_KEY });
    expect(viewerSub).toMatchObject({ ok: true, value: { info: { key: PUBLIC_KEY }, proxy: { reference: null }, snap: { system: { deviceId: 1 } } } });
    expect((viewerSub.value as { snap: { system: unknown } }).snap.system).not.toHaveProperty('raw');
    expect((viewerSub.value as { snap: { system: unknown } }).snap.system).not.toHaveProperty('lockPassword');
    expect((viewerSub.value as { snap: { system: unknown } }).snap.system).not.toHaveProperty('ptsPassword');
    expect(await v.req({ t: 'subscribe', key: PUBLIC_KEY, debug: true })).toMatchObject({ ok: false, error: 'action réservée à l’administrateur' });
    expect(await v.req({ t: 'ports' })).toMatchObject({ ok: false, error: 'action réservée à l’administrateur' });
    expect(await v.req({ t: 'library.list' })).toMatchObject({ ok: false, error: 'action réservée à l’administrateur' });
    expect(await v.req({ t: 'action', key: PUBLIC_KEY, action: { t: 'mute', ch: 0, on: true } })).toMatchObject({ ok: false, error: 'action non autorisée pour ce rôle' });

    const o = new TestClient(url);
    await o.open();
    const operatorHello = (await o.req({ t: 'hello', pin: '1111' })).value as { role: string; devices: DeviceInfo[] };
    expect(operatorHello).toMatchObject({ role: 'operator' });
    expect(JSON.stringify(operatorHello)).not.toContain(USB_PATH);
    expect(JSON.stringify(operatorHello)).not.toContain(SERIAL_PATH);
    expect(JSON.stringify(operatorHello)).not.toContain(KEY);
    expect(await o.req({ t: 'subscribe', key: KEY })).toMatchObject({ ok: false, error: 'appareil inconnu' });
    const operatorSub = await o.req({ t: 'subscribe', key: PUBLIC_KEY });
    expect(operatorSub).toMatchObject({ ok: true, value: { info: { key: PUBLIC_KEY }, proxy: { reference: null } } });
    expect((operatorSub.value as { snap: { system: unknown } }).snap.system).not.toHaveProperty('raw');
    expect((operatorSub.value as { snap: { system: unknown } }).snap.system).not.toHaveProperty('lockPassword');
    expect(await o.req({ t: 'action', key: PUBLIC_KEY, action: { t: 'gain', ch: 4, raw: 200 } })).toMatchObject({ ok: true });
    expect(await o.req({ t: 'action', key: PUBLIC_KEY, action: { t: 'phase', ch: 4, inv: true } })).toMatchObject({ ok: false });
    expect(await o.req({ t: 'call', key: PUBLIC_KEY, method: 'loadPreset', args: [0] })).toMatchObject({ ok: true });
    expect(await o.req({ t: 'call', key: PUBLIC_KEY, method: 'factoryReset' })).toMatchObject({ ok: false });
    expect(await o.req({ t: 'add', spec: { kind: 'demo', model: 'dsp206' } })).toMatchObject({ ok: false });

    const a = new TestClient(url);
    await a.open();
    const adminHello = (await a.req({ t: 'hello', pin: '4321' })).value as { role: string; devices: DeviceInfo[] };
    expect(adminHello).toMatchObject({ role: 'admin' });
    expect(adminHello.devices.find((d) => d.spec.kind === 'usb')).toMatchObject({ label: `Rack ${USB_PATH} main`, error: `failed at ${USB_PATH}`, spec: { path: USB_PATH } });
    expect(adminHello.devices.find((d) => d.spec.kind === 'serial')).toMatchObject({ label: `Legacy ${SERIAL_PATH} adapter`, error: `failed at ${SERIAL_PATH}`, spec: { path: SERIAL_PATH } });
    expect(adminHello.devices.every((d) => /^device_[A-Za-z0-9_-]{22}$/.test(d.key))).toBe(true);
    const adminSub = await a.req({ t: 'subscribe', key: KEY, debug: true });
    expect(adminSub).toMatchObject({
      ok: true, value: { proxy: { reference: { id: 'secret-library-id' } } },
    });
    expect((adminSub.value as { snap: { system: unknown } }).snap.system).toHaveProperty('raw');
    expect((adminSub.value as { snap: { system: unknown } }).snap.system).toHaveProperty('lockPassword', 'lock-secret');
    expect(await a.req({ t: 'library.list' })).toMatchObject({ ok: true });
    hub.emit('snapshot', KEY, hub.get(KEY)!.snapshot()!);
    const redacted = (m: Msg): boolean => {
      const system = (m.snap as { system?: Record<string, unknown> } | undefined)?.system;
      return m.t === 'snapshot' && !!system && !Object.hasOwn(system, 'raw') && !Object.hasOwn(system, 'lockPassword');
    };
    await expect(v.wait(redacted)).resolves.toMatchObject({ t: 'snapshot', key: PUBLIC_KEY });
    await expect(o.wait(redacted)).resolves.toMatchObject({ t: 'snapshot', key: PUBLIC_KEY });
    await expect(a.wait((m) => m.t === 'snapshot' && Object.hasOwn((m.snap as { system: object }).system, 'raw'))).resolves.toMatchObject({ t: 'snapshot', key: PUBLIC_KEY });
    hub.emit('meters', KEY, { db: [-20, -21], status: 0 });
    await expect(v.wait((m) => m.t === 'meters' && m.status === 0)).resolves.toMatchObject({ key: PUBLIC_KEY });
    hub.emit('proxy', KEY, hub.get(KEY)!.proxy.state());
    await expect(o.wait((m) => m.t === 'proxy')).resolves.toMatchObject({ key: PUBLIC_KEY, state: { reference: null } });
    hub.emit('external', KEY, { changes: 1 });
    await expect(v.wait((m) => m.t === 'external')).resolves.toMatchObject({ key: PUBLIC_KEY });
    hub.emit('frame', KEY, { dir: 'rx', format: SESSION_FRAME_FORMAT, cmd: 0xaa, hex: 'aa', t: 1 });
    await expect(a.wait((m) => m.t === 'frame' && m.hex === 'aa')).resolves.toMatchObject({
      key: PUBLIC_KEY, dir: 'rx', format: SESSION_FRAME_FORMAT, cmd: 0xaa, hex: 'aa', at: 1,
    });
    expect((await a.req({ t: 'hello' })).value).toMatchObject({ role: 'viewer' });
    await expect(a.wait(redacted)).resolves.toMatchObject({ t: 'snapshot' });
    expect(await a.req({ t: 'subscribe', key: KEY })).toMatchObject({ ok: false, error: 'appareil inconnu' });
    hub.emit('frame', KEY, { dir: 'rx', format: SESSION_FRAME_FORMAT, cmd: 0xbb, hex: 'bb', t: 2 });
    await expect(a.wait((m) => m.t === 'frame' && m.hex === 'bb', 100)).rejects.toThrow('timeout');
    expect((await a.req({ t: 'hello', pin: '4321' })).value).toMatchObject({ role: 'admin' });
    expect(await a.req({ t: 'action', key: KEY, action: { t: 'phase', ch: 4, inv: true } })).toMatchObject({ ok: true });
    expect(JSON.stringify(v.msgs)).not.toContain(USB_PATH);
    expect(JSON.stringify(v.msgs)).not.toContain(SERIAL_PATH);
    expect(JSON.stringify(v.msgs)).not.toContain(KEY);
    expect(JSON.stringify(o.msgs)).not.toContain(USB_PATH);
    expect(JSON.stringify(o.msgs)).not.toContain(SERIAL_PATH);
    expect(JSON.stringify(o.msgs)).not.toContain(KEY);
    v.close(); o.close(); a.close();
  });

  it('locks an address out after repeated wrong PINs', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const c = new TestClient(url);
    try {
      await c.open();
      expect(await c.req({ t: 'hello', pin: '0000' })).toMatchObject({ ok: false, error: 'code incorrect' });
      expect(await c.req({ t: 'hello' })).toMatchObject({ ok: true, value: { role: 'viewer' } });
      expect(await c.req({ t: 'hello', pin: '1111' })).toMatchObject({ ok: true, value: { role: 'operator' } });
      for (let i = 0; i < 5; i++) {
        expect(await c.req({ t: 'hello', pin: '0000' })).toMatchObject({ ok: false, error: 'code incorrect' });
        if (i < 4) expect(await c.req({ t: 'hello' })).toMatchObject({ ok: true, value: { role: 'viewer' } });
      }
      expect(await c.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: false, error: 'trop de codes erronés, réessayez dans une minute' });
      now.mockReturnValue(1_800_000_060_001);
      expect(await c.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: true, value: { role: 'admin' } });
    } finally { c.close(); now.mockRestore(); }
  });

  it('serializes concurrent guesses and never lets an in-flight valid PIN bypass lockout', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    const a = new TestClient(url);
    const b = new TestClient(url);
    try {
      await Promise.all([a.open(), b.open()]);
      const attempts = [
        a.req({ t: 'hello', pin: 'bad-1' }), b.req({ t: 'hello', pin: 'bad-2' }),
        a.req({ t: 'hello', pin: 'bad-3' }), b.req({ t: 'hello', pin: 'bad-4' }),
        a.req({ t: 'hello', pin: '\n' }), b.req({ t: 'hello', pin: '4321' }),
      ];
      const results = await Promise.all(attempts);
      expect(results.slice(0, 5).every((r) => !r.ok)).toBe(true);
      expect(results[5]).toMatchObject({ ok: false, error: 'trop de codes erronés, réessayez dans une minute' });
      expect(await a.req({ t: 'hello' })).toMatchObject({ ok: true, value: { role: 'viewer' } });
      now.mockReturnValue(1_900_000_060_001);
      expect(await b.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: true, value: { role: 'admin' } });
    } finally { a.close(); b.close(); now.mockRestore(); }
  });

  it('counts malformed supplied PINs, keeps empty viewer hello free, and isolates addresses', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
    const first = new TestClient(url, undefined, undefined, '127.0.0.1');
    const other = new TestClient(url, undefined, undefined, '127.0.0.2');
    try {
      await Promise.all([first.open(), other.open()]);
      for (let i = 0; i < 8; i++) {
        expect(await first.req({ t: 'hello' })).toMatchObject({ ok: true, value: { role: 'viewer' } });
        expect(await first.req({ t: 'hello', pin: '' })).toMatchObject({ ok: true, value: { role: 'viewer' } });
      }
      for (const pin of ['\n', 'x'.repeat(129), [], {}, 17]) {
        expect(await first.req({ t: 'hello', pin })).toMatchObject({ ok: false, error: 'code incorrect' });
      }
      expect(await first.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: false, error: 'trop de codes erronés, réessayez dans une minute' });
      expect(await other.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: true, value: { role: 'admin' } });
      now.mockReturnValue(2_000_000_060_001);
      expect(await first.req({ t: 'hello', pin: '4321' })).toMatchObject({ ok: true, value: { role: 'admin' } });
    } finally { first.close(); other.close(); now.mockRestore(); }
  });
});

describe('bridge server (read-only boundary)', () => {
  it('preflights invalid HTTPS material before installing read-only state or listeners', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-bad-tls-'));
    const hub = new Hub();
    const device = hub.add({ kind: 'demo', model: 'dsp206' }, 'TLS', false, { proxy: true });
    const levelers = new Levelers(hub, null);
    await levelers.init();
    const before = hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const);
    try {
      expect(() => startServer({
        port: 0, host: '127.0.0.1', webDir: null, library: new Library(dir), hub, levelers,
        tls: { cert: 'not a certificate', key: 'not a key' }, readOnly: true, log: () => {},
      })).toThrow();
      expect(hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const)).toEqual(before);
      expect(device.proxy.isSuspended).toBe(false);
      expect(levelers.isReadOnly).toBe(false);
    } finally {
      levelers.close();
      await hub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid port before read-only state and listeners, then retries cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-bad-port-'));
    const hub = new Hub();
    const device = hub.add({ kind: 'demo', model: 'dsp206' }, 'Port', false, { proxy: true });
    const levelers = new Levelers(hub, null);
    await levelers.init();
    const before = hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const);
    try {
      for (const port of [-1, 65_536, Infinity, '8080' as unknown as number]) {
        expect(() => startServer({
          port, host: '127.0.0.1', webDir: null, library: new Library(dir), hub, levelers,
          readOnly: true, log: () => {},
        })).toThrow('port invalide');
        expect(hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const)).toEqual(before);
        expect(device.proxy.isSuspended).toBe(false);
        expect(levelers.isReadOnly).toBe(false);
      }
      const retry = await startServer({
        port: 0, host: '127.0.0.1', webDir: null, library: new Library(dir), hub, levelers,
        readOnly: true, log: () => {},
      });
      retry.close();
      await new Promise<void>((resolveClose) => retry.once('close', resolveClose));
      expect(device.proxy.isSuspended).toBe(false);
      expect(levelers.isReadOnly).toBe(false);
      expect(hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const)).toEqual(before);
    } finally {
      levelers.close(); await hub.close(); await rm(dir, { recursive: true, force: true });
    }
  });

  it('rolls back the same state when server.listen throws synchronously', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-listen-throw-'));
    const hub = new Hub();
    const device = hub.add({ kind: 'demo', model: 'dsp206' }, 'Throw', false, { proxy: true });
    const levelers = new Levelers(hub, null);
    await levelers.init();
    const before = hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const);
    const listen = vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(() => {
      throw Object.assign(new Error('synthetic listen failure'), { code: 'ERR_INVALID_ARG_VALUE' });
    });
    try {
      await expect(startServer({
        port: 0, host: '127.0.0.1', webDir: null, library: new Library(dir), hub, levelers,
        readOnly: true, log: () => {},
      })).rejects.toThrow('synthetic listen failure');
      expect(hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const)).toEqual(before);
      expect(device.proxy.isSuspended).toBe(false);
      expect(levelers.isReadOnly).toBe(false);
      listen.mockRestore();
      const retry = await startServer({
        port: 0, host: '127.0.0.1', webDir: null, library: new Library(dir), hub, levelers,
        readOnly: true, log: () => {},
      });
      retry.close();
      await new Promise<void>((resolveClose) => retry.once('close', resolveClose));
      expect(hub.eventNames().map((name) => [name, hub.listenerCount(name)] as const)).toEqual(before);
    } finally {
      listen.mockRestore(); levelers.close(); await hub.close(); await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not replace an existing listener when the port is busy', async () => {
    const firstDir = await mkdtemp(join(tmpdir(), 'dsp-bridge-busy-a-'));
    const secondDir = await mkdtemp(join(tmpdir(), 'dsp-bridge-busy-b-'));
    const firstHub = new Hub();
    const secondHub = new Hub();
    const secondDevice = secondHub.add({ kind: 'demo', model: 'dsp206' }, 'Second', false, { proxy: true });
    const levelers = new Levelers(secondHub, null);
    await levelers.init();
    const first = await startServer({
      port: 0, host: '127.0.0.1', webDir: null, library: new Library(firstDir), hub: firstHub, log: () => {},
    });
    const port = (first.address() as AddressInfo).port;
    const before = secondHub.eventNames().map((name) => [name, secondHub.listenerCount(name)] as const);
    try {
      await expect(startServer({
        port, host: '127.0.0.1', webDir: null, library: new Library(secondDir), hub: secondHub, levelers, readOnly: true, log: () => {},
      })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(secondHub.eventNames().map((name) => [name, secondHub.listenerCount(name)] as const)).toEqual(before);
      expect(secondDevice.proxy.isSuspended).toBe(false);
      expect(levelers.isReadOnly).toBe(false);
      const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
      expect(health).toMatchObject({ ok: true });
      const retry = await startServer({
        port: 0, host: '127.0.0.1', webDir: null, library: new Library(secondDir), hub: secondHub, levelers, readOnly: true, log: () => {},
      });
      expect(secondDevice.proxy.isSuspended).toBe(true);
      expect(levelers.isReadOnly).toBe(true);
      retry.close();
      await new Promise<void>((resolve) => retry.once('close', resolve));
      expect(secondHub.eventNames().map((name) => [name, secondHub.listenerCount(name)] as const)).toEqual(before);
      expect(secondDevice.proxy.isSuspended).toBe(false);
      expect(levelers.isReadOnly).toBe(false);
    } finally {
      first.close();
      await firstHub.close();
      await secondHub.close();
      levelers.close();
      await rm(firstDir, { recursive: true, force: true });
      await rm(secondDir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe direct listener options before binding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-preflight-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub();
    const options = { port: 0, webDir: null, library, hub, log: () => {} };
    try {
      expect(() => startServer({ ...options, host: '0.0.0.0' })).toThrow('adresse d’écoute générique interdite');
      expect(() => startServer({ ...options, host: '0.0.0.0', sandbox: sandboxOf([]) })).toThrow('adresse d’écoute générique interdite');
      expect(() => startServer({ ...options, host: '0:0:0:0:0:0:0:0' })).toThrow('adresse d’écoute générique interdite');
      expect(() => startServer({ ...options, host: '127.0.0.1', allowOrigins: ['*'] })).toThrow(/origine autorisée invalide|invalid allowed origin/);
      expect(() => startServer({ ...options, host: '127.0.0.1', publicSandbox: publicSandboxCapability() })).toThrow('capacité de démonstration publique invalide');
      expect(() => startServer({ ...options, host: '127.999.999.999' })).toThrow('TLS requis');
      expect(() => startServer({ ...options, host: '192.0.2.10' })).toThrow('TLS requis');
      expect(() => startServer({ ...options, host: '192.0.2.10', sandbox: sandboxOf([]) })).toThrow('TLS requis');
    } finally {
      await hub.close(); await rm(dir, { recursive: true, force: true });
    }
  });

  it('accepts an HTTPS same-host Origin when an HTTP public backend is behind TLS termination', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-proxy-origin-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub();
    const server = await startServer({
      port: 0, host: '0.0.0.0', webDir: null, library, hub, sandbox: sandboxOf([]),
      publicSandbox: publicSandboxCapability(), log: () => {},
    });
    const port = (server.address() as AddressInfo).port;
    const accepted = new TestClient(`ws://127.0.0.1:${port}/ws`, `https://demo.example:${port}`, `demo.example:${port}`);
    let rejected: TestClient | null = null;
    try {
      await accepted.open();
      expect(await accepted.req({ t: 'hello' })).toMatchObject({ ok: true });
      rejected = new TestClient(`ws://127.0.0.1:${port}/ws`, `https://evil.example:${port}`, `demo.example:${port}`);
      await expect(rejected.open()).rejects.toThrow();
    } finally {
      accepted.close(); rejected?.close(); server.close(); await hub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks every persistent or device write even for an administrator', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-ro-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub();
    const d = hub.add({ kind: 'demo', model: 'dsp408' });
    d.proxy.on = true; // a remembered relay must not keep its autonomous writer in this mode
    const server = await startServer({
      port: 0, host: '127.0.0.1', webDir: null, library, hub, readOnly: true, log: () => {},
    });
    const c = new TestClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    let offFrames = (): void => {};
    try {
      await waitOnline(hub, d.key);
      const loadPresetFrames: string[] = [];
      offFrames = d.session!.on('frame', (f) => {
        if (f.dir === 'tx' && Number.parseInt(f.hex.slice(0, 2), 16) === CMD.LOAD_PRESET) loadPresetFrames.push(f.hex);
      });
      await c.open();
      expect((await c.req({ t: 'hello' })).value).toMatchObject({ role: 'admin', readOnly: true });
      expect(d.proxy.on).toBe(true);
      expect(d.session!.watchMs).toBe(0);
      const before = d.session!.config!.inputs[0].gain;
      const denied = { ok: false, error: 'mode lecture seule : modification interdite' };
      expect(await c.req({ t: 'action', key: d.key, action: { t: 'gain', ch: 0, raw: 250 } })).toMatchObject(denied);
      expect(await c.req({ t: 'call', key: d.key, method: 'loadPreset', args: [0] })).toMatchObject(denied);
      expect(await c.req({ t: 'call', key: d.key, method: 'readAllPresets' })).toMatchObject(denied);
      expect(await c.req({ t: 'call', key: d.key, method: 'downloadUnit' })).toMatchObject(denied);
      expect(await c.req({ t: 'rename', key: d.key, label: 'changed' })).toMatchObject(denied);
      expect(await c.req({ t: 'library.save', entry: { kind: 'preset', model: 'dsp408', name: 'x', data: {} } })).toMatchObject(denied);
      expect(await c.req({ t: 'subscribe', key: d.key })).toMatchObject({ ok: true });
      expect(d.session!.config!.inputs[0].gain).toBe(before);
      expect(loadPresetFrames).toEqual([]);
      const health = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/health`)).json();
      expect(health).toMatchObject({ ok: true, version: '0.1.0', readOnly: true, clients: 1 });
      expect(health).not.toHaveProperty('devices');
    } finally {
      offFrames(); c.close(); server.close(); await hub.close(); await rm(dir, { recursive: true, force: true });
    }
  });

  it('starts and stops the real bridge read-only without changing its data tree', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-ro-tree-'));
    await writeFile(join(dir, 'bridge.json'), JSON.stringify({
      devices: [{ spec: { kind: 'demo', model: 'dsp206' }, publicId: 'legacy-invalid-id', label: 'Legacy' }],
    }, null, 1));
    await writeFile(join(dir, 'leveler.json'), JSON.stringify({ devices: {} }, null, 1));
    const before = await tree(dir);
    const probe = createNetServer();
    await new Promise<void>((resolveListen) => probe.listen(0, '127.0.0.1', resolveListen));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
    const child = spawn(process.execPath, [
      resolve('apps/bridge/src/main.ts'), '--read-only', '--quiet', '--data', dir, '--port', String(port),
    ], { cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    try {
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) {
        try { ready = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok; } catch { /* starting */ }
        if (!ready) await new Promise((resolveWait) => setTimeout(resolveWait, 30));
      }
      expect(ready, stderr).toBe(true);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) resolveExit(); else child.once('exit', () => resolveExit());
      });
    }
    expect(await tree(dir)).toEqual(before);
    await expect(access(join(dir, 'library'))).rejects.toThrow();
    await expect(access(join(dir, 'leveler-history'))).rejects.toThrow();
    await rm(dir, { recursive: true, force: true });
  }, 15_000);

  it('inherits the DSP204 model capability even when the server is otherwise writable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-204-ro-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub();
    const d = hub.add({ kind: 'demo', model: 'dsp204' });
    const server = await startServer({ port: 0, host: '127.0.0.1', webDir: null, library, hub, log: () => {} });
    const c = new TestClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    let offFrames = (): void => {};
    try {
      await waitOnline(hub, d.key);
      const loadPresetFrames: string[] = [];
      offFrames = d.session!.on('frame', (f) => {
        if (f.dir === 'tx' && Number.parseInt(f.hex.slice(0, 2), 16) === CMD.LOAD_PRESET) loadPresetFrames.push(f.hex);
      });
      await c.open(); await c.req({ t: 'hello' });
      expect(await c.req({ t: 'action', key: d.key, action: { t: 'gain', ch: 0, raw: 250 } })).toMatchObject({
        ok: false, error: 'mode lecture seule : modification interdite',
      });
      expect(await c.req({ t: 'call', key: d.key, method: 'loadPreset', args: [0] })).toMatchObject({
        ok: false, error: 'mode lecture seule : modification interdite',
      });
      expect(await c.req({ t: 'call', key: d.key, method: 'readAllPresets' })).toMatchObject({
        ok: false, error: 'mode lecture seule : modification interdite',
      });
      expect(await c.req({ t: 'call', key: d.key, method: 'downloadUnit' })).toMatchObject({
        ok: false, error: 'mode lecture seule : modification interdite',
      });
      expect(loadPresetFrames).toEqual([]);
      expect(await c.req({ t: 'subscribe', key: d.key })).toMatchObject({ ok: true });
    } finally {
      offFrames(); c.close(); server.close(); await hub.close(); await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('bridge server (demo instance open to anyone)', () => {
  let dir: string;
  let hub: Hub;
  let url: string;
  let base: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const EMULATED = { kind: 'tcp', host: '127.0.0.1', port: 19761 } as const;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    hub = new Hub();
    hub.add(EMULATED, 'DSP 206 émulé', false);
    hub.add({ kind: 'demo', model: 'dsp408' }, undefined, false);
    const sandbox = { ...sandboxOf([{ spec: EMULATED, label: 'DSP 206 émulé' }, { spec: { kind: 'demo', model: 'dsp408' } }]), maxDevices: 3, maxLibrary: 2, idleDisconnectMs: 300 };
    server = await startServer({ port: 0, host: '127.0.0.1', webDir: null, library, hub, sandbox, log: () => {} });
    const port = (server.address() as AddressInfo).port;
    url = `ws://127.0.0.1:${port}/ws`;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    server.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('takes its emulated DSPs from the remembered devices', () => {
    expect(sandboxOf([
      { spec: { kind: 'tcp', host: '127.0.0.1', port: 9761 }, label: 'DSP 206 émulé' },
      { spec: { kind: 'tcp', host: '127.0.0.1' } },
      { spec: { kind: 'tcp', host: '192.168.1.101' }, label: 'physical DSP' },
      { spec: { kind: 'demo', model: 'dsp206' } },
    ])).toEqual({
      endpoints: [{ host: '127.0.0.1', port: 9761, name: 'DSP 206 émulé' }, { host: '127.0.0.1', port: 9761, name: 'Module Ethernet' }],
      maxDevices: 8, maxLibrary: 50, idleDisconnectMs: 120_000,
    });
    expect(sandboxOf(Array.from({ length: 20 }, (_, i) => ({
      spec: { kind: 'tcp' as const, host: `192.168.1.${i + 1}` }, label: `stale physical ${i}`,
    }))).maxDevices).toBe(8);
  });

  it('says so, and searches the network without touching it', async () => {
    const c = new TestClient(url);
    await c.open();
    expect((await c.req({ t: 'hello' })).value).toMatchObject({ role: 'admin', sandbox: true });
    expect((await c.req({ t: 'discover', sweep: true })).value).toEqual([{ host: '127.0.0.1', port: 19761, name: 'DSP 206 émulé', mac: '', via: 'tcp' }]);
    expect((await c.req({ t: 'ports' })).value).toEqual({ usb: [], serial: [] });
    c.close();
  });

  it('reaches its emulated DSPs and demo DSPs, nothing else', async () => {
    const c = new TestClient(url);
    await c.open();
    await c.req({ t: 'hello' });
    const lan = 'instance de démonstration : seuls ses DSP émulés sont accessibles (Rechercher sur le réseau les affiche)';
    expect(await c.req({ t: 'add', spec: { kind: 'tcp', host: '192.168.1.101' } })).toMatchObject({ ok: false, error: lan });
    expect(await c.req({ t: 'add', spec: { kind: 'tcp', host: '127.0.0.1', port: 8080 } })).toMatchObject({ ok: false, error: lan });
    expect(await c.req({ t: 'probe', spec: { kind: 'tcp', host: '10.0.0.1' } })).toMatchObject({ ok: false, error: lan });
    const local = 'instance de démonstration : seuls ses DSP émulés et les DSP de démonstration sont accessibles';
    expect(await c.req({ t: 'add', spec: { kind: 'serial', path: '/dev/ttyUSB0' } })).toMatchObject({ ok: false, error: local });
    expect(await c.req({ t: 'probe', spec: { kind: 'usb', path: '/dev/hidraw0' } })).toMatchObject({ ok: false, error: local });
    // the emulator takes one connection at a time: no second device on its address
    const taken = 'cet appareil est déjà dans la liste des appareils mémorisés';
    expect(await c.req({ t: 'add', spec: { ...EMULATED, deviceId: 2 } })).toMatchObject({ ok: false, error: taken });
    expect(await c.req({ t: 'probe', spec: EMULATED })).toMatchObject({ ok: false, error: taken });
    // demo DSPs, up to the limit of the instance
    expect(await c.req({ t: 'add', spec: { kind: 'demo', model: 'dsp206' } })).toMatchObject({ ok: true });
    expect(await c.req({ t: 'add', spec: { kind: 'demo', model: 'dsp206', deviceId: 2 } })).toMatchObject({ ok: false, error: 'instance de démonstration : 3 appareils au plus' });
    // removed, the emulated DSP comes back through the network search
    const key = hub.list().find((d) => d.spec.kind === 'tcp')!.key;
    expect(await c.req({ t: 'remove', key })).toMatchObject({ ok: true });
    expect(await c.req({ t: 'add', spec: EMULATED, label: 'DSP 206 émulé' })).toMatchObject({ ok: true });
    c.close();
  });

  it('hides and refuses preloaded physical LAN, USB and serial devices', async () => {
    const isolatedDir = await mkdtemp(join(tmpdir(), 'dsp-bridge-sandbox-stale-'));
    const isolatedLibrary = new Library(join(isolatedDir, 'lib'));
    await isolatedLibrary.init();
    const isolatedHub = new Hub();
    const sources: SourceSpec[] = [
      { kind: 'tcp', host: '192.168.1.101' },
      { kind: 'usb', path: '\\\\?\\hid#physical' },
      { kind: 'serial', path: 'COM99', baud: 115200 },
    ];
    const physical = sources.map((spec, i) => isolatedHub.add(spec, `physical ${i}`, false));
    const isolatedSandbox = {
      ...sandboxOf(sources.map((spec, i) => ({ spec, label: `physical ${i}` }))),
      maxDevices: 1,
    };
    expect(isolatedSandbox.endpoints).toEqual([]);
    const isolatedServer = await startServer({
      port: 0, host: '127.0.0.1', webDir: null, library: isolatedLibrary, hub: isolatedHub,
      sandbox: isolatedSandbox, log: () => {},
    });
    const c = new TestClient(`ws://127.0.0.1:${(isolatedServer.address() as AddressInfo).port}/ws`);
    try {
      await c.open();
      const hello = (await c.req({ t: 'hello' })).value as { devices: DeviceInfo[] };
      expect(hello.devices).toEqual([]);
      for (let i = 0; i < sources.length; i++) {
        expect(await c.req({ t: 'connect', key: physical[i].key })).toMatchObject({
          ok: false, error: 'instance de démonstration : appareil physique indisponible',
        });
        expect(await c.req({ t: 'remove', key: physical[i].key })).toMatchObject({
          ok: false, error: 'instance de démonstration : appareil physique indisponible',
        });
        expect((await c.req({ t: 'probe', spec: sources[i] })).ok).toBe(false);
        expect((await c.req({ t: 'add', spec: sources[i] })).ok).toBe(false);
      }
      // Filtered stale records do not consume the public demo device quota.
      expect(await c.req({ t: 'add', spec: { kind: 'demo', model: 'dsp206' } })).toMatchObject({ ok: true });
      expect(await c.req({ t: 'add', spec: { kind: 'demo', model: 'dsp408' } })).toMatchObject({
        ok: false, error: 'instance de démonstration : 1 appareils au plus',
      });
    } finally {
      c.close(); isolatedServer.close(); await isolatedHub.close();
      await rm(isolatedDir, { recursive: true, force: true });
    }
  });

  it('keeps the library small', async () => {
    const c = new TestClient(url);
    await c.open();
    await c.req({ t: 'hello' });
    const entry = { kind: 'preset', model: 'dsp206', name: 'Salle', data: { x: 1 } };
    const first = await c.req({ t: 'library.save', entry });
    expect(await c.req({ t: 'library.save', entry })).toMatchObject({ ok: true });
    expect(await c.req({ t: 'library.save', entry })).toMatchObject({ ok: false, error: 'bibliothèque pleine sur cette instance de démonstration' });
    // an entry already there can still be saved again
    const id = (first.value as { id: string }).id;
    expect(await c.req({ t: 'library.save', entry: { ...entry, id, name: 'Salle B' } })).toMatchObject({ ok: true });
    c.close();
  });

  it('keeps unauthenticated health free of device details while counting screens', async () => {
    const health = async (): Promise<Record<string, unknown>> => (await (await fetch(`${base}/api/health`)).json()) as Record<string, unknown>;
    const before = await health();
    const connections = Number(before.connections);
    expect(before).not.toHaveProperty('devices');
    const c = new TestClient(url);
    await c.open();
    await c.wait((m) => m.t === 'welcome');
    expect(await health()).toMatchObject({ clients: 1, connections: connections + 1 });
    c.close();
    await vi.waitFor(async () => expect(await health()).toMatchObject({ clients: 0, connections: connections + 1 }));
  });

  it('disconnects the DSPs once nobody is left, so the emulators rest', async () => {
    const KEY = 'demo:dsp408:1';
    const a = new TestClient(url);
    await a.open();
    await a.req({ t: 'hello' });
    expect(await a.req({ t: 'connect', key: KEY })).toMatchObject({ ok: true });
    await waitOnline(hub, KEY);
    // a screen comes and goes: the others keep their DSPs
    const b = new TestClient(url);
    await b.open();
    b.close();
    await new Promise((res) => setTimeout(res, 500));
    expect(hub.get(KEY)!.state).toBe('online');
    a.close();
    await vi.waitFor(() => expect(hub.get(KEY)!.state).toBe('idle'), { timeout: 3000 });
  });
});

describe('bridge server (heartbeat)', () => {
  it('drops a screen that no longer answers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-'));
    const library = new Library(join(dir, 'lib'));
    const hub = new Hub();
    const server = await startServer({ port: 0, host: '127.0.0.1', webDir: null, library, hub, log: () => {} });
    try {
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
      const live = new TestClient(url);
      const gone = new WebSocket(url, { autoPong: false });
      await Promise.all([live.open(), new Promise((res) => gone.once('open', res))]);
      const dropped = new Promise((res) => gone.once('close', res));
      vi.advanceTimersByTime(30_000); // ping
      await new Promise((res) => setTimeout(res, 200)); // the answers come back
      vi.advanceTimersByTime(30_000); // no answer since the last ping: dropped
      await dropped;
      expect(live.ws.readyState).toBe(WebSocket.OPEN);
      live.close();
    } finally {
      vi.useRealTimers();
      server.close();
      await hub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('command line', () => {
  it('reports that a busy listener was not started or replaced', () => {
    const busy = listenerFailureMessage(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }), 8766);
    expect(busy).toMatch(/n’a pas démarré|not started/);
    expect(busy).toContain('8766');
    expect(busy).toMatch(/aucun remplacement|not replaced/);
    expect(listenerFailureMessage(Object.assign(new Error('denied'), { code: 'EACCES' }), 443)).toContain('443');
    expect(listenerFailureMessage(new Error('other'), 8080)).toBeNull();
  });

  it('parses the server options, PINs also from the environment', () => {
    const a = parseArgs(['--port', '9090', '--pin', '1234', '--operator-pin', '5678', '--data', '/tmp/tracks-test', '--quiet']);
    expect(a).toMatchObject({ port: 9090, pin: '1234', operatorPin: '5678', data: resolve('/tmp/tracks-test'), quiet: true });
    process.env.DSP_STUDIO_PIN = '9999';
    try { expect(parseArgs([]).pin).toBe('9999'); } finally { delete process.env.DSP_STUDIO_PIN; }
    expect(parseArgs([]).host).toBe('127.0.0.1');
    expect(parseArgs(['--read-only']).readOnly).toBe(true);
  });

  it('opens a demo instance to anyone with --sandbox or DSP_STUDIO_SANDBOX', () => {
    expect(parseArgs([]).sandbox).toBe(false);
    expect(parseArgs(['--sandbox']).sandbox).toBe(true);
    expect(parseArgs(['--sandbox', '--host', '0.0.0.0'], true)).toMatchObject({ sandbox: true, host: '0.0.0.0' });
    process.env.DSP_STUDIO_SANDBOX = '1';
    try { expect(parseArgs([]).sandbox).toBe(true); } finally { delete process.env.DSP_STUDIO_SANDBOX; }
  });

  it('refuses devices on the command line: they are connected from the interface', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const opt of ['--demo', '--tcp', '--usb', '--serial']) expect(() => parseArgs([opt, 'x'])).toThrow('exit 2');
      expect(String(err.mock.calls[0][0])).toContain('--demo');
    } finally { exit.mockRestore(); err.mockRestore(); }
  });

  it('fails closed before exposing a LAN listener', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => parseArgs(['--host', '0.0.0.0'])).toThrow('exit 2');
      expect(() => parseArgs(['--sandbox', '--host', '0.0.0.0'])).toThrow('exit 2');
      expect(() => parseArgs(['--host', '0.0.0.0'], true)).toThrow('exit 2');
      expect(() => parseArgs(['--host', '0:0:0:0:0:0:0:0'])).toThrow('exit 2');
      expect(() => parseArgs(['--host', '192.0.2.10'])).toThrow('exit 2');
      expect(() => parseArgs(['--host', '192.0.2.10', '--cert', 'c', '--key', 'k', '--pin', 'short', '--operator-pin', 'also-short'])).toThrow('exit 2');
      expect(() => parseArgs([
        '--host', '192.0.2.10', '--cert', 'c', '--key', 'k',
        '--pin', 'admin-secret-123', '--operator-pin', 'operator-secret-456',
      ])).toThrow('exit 2');
      expect(() => parseArgs(['--allow-origin', '*'])).toThrow('exit 2');
      expect(() => parseArgs(['--allow-origin', 'https://example.test/path'])).toThrow('exit 2');
      process.env.DSP_STUDIO_PIN = 'admin-secret-123';
      process.env.DSP_STUDIO_OPERATOR_PIN = 'operator-secret-456';
      expect(parseArgs([
        '--host', '192.0.2.10', '--cert', 'c', '--key', 'k', '--allow-origin', 'https://studio.example.test',
      ])).toMatchObject({ host: '192.0.2.10', pin: 'admin-secret-123', operatorPin: 'operator-secret-456' });
      expect(parseArgs([
        '--sandbox', '--host', '192.0.2.10', '--cert', 'c', '--key', 'k',
      ])).toMatchObject({ sandbox: true, host: '192.0.2.10', pin: 'admin-secret-123', operatorPin: 'operator-secret-456' });
    } finally {
      delete process.env.DSP_STUDIO_PIN;
      delete process.env.DSP_STUDIO_OPERATOR_PIN;
      exit.mockRestore(); err.mockRestore();
    }
  });

  it('consumes a private public-demo marker once and binds it to its exact data directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsp-public-sandbox-'));
    const first = join(root, 'first');
    const other = join(root, 'other');
    await mkdir(first); await mkdir(other);
    try {
      const grant = createPublicSandboxGrant(first);
      expect(grant.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await readFile(grant.marker, 'utf8')).not.toContain(grant.token);
      expect(await consumePublicSandbox(first, true, grant.token)).toBeDefined();
      await expect(access(grant.marker)).rejects.toThrow();
      await expect(consumePublicSandbox(first, true, grant.token)).rejects.toThrow('absent');

      const misplaced = createPublicSandboxGrant(first);
      expect(misplaced.token).not.toBe(grant.token);
      await chmod(other, 0o700);
      await copyFile(misplaced.marker, join(other, PUBLIC_SANDBOX_MARKER));
      await expect(consumePublicSandbox(other, true, misplaced.token)).rejects.toThrow('invalide');
      await expect(access(join(other, PUBLIC_SANDBOX_MARKER))).rejects.toThrow();

      await expect(consumePublicSandbox(other, true, 'A'.repeat(43))).rejects.toThrow('absent');
      const wrongMode = createPublicSandboxGrant(first);
      await expect(consumePublicSandbox(first, false, wrongMode.token)).rejects.toThrow('invalide');

      const concurrent = createPublicSandboxGrant(first);
      const raced = await Promise.allSettled([
        consumePublicSandbox(first, true, concurrent.token),
        consumePublicSandbox(first, true, concurrent.token),
      ]);
      expect(raced.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(raced.filter((result) => result.status === 'rejected')).toHaveLength(1);
      await expect(consumePublicSandbox(first, true, concurrent.token)).rejects.toThrow('absent');

      const hardlinked = createPublicSandboxGrant(first);
      const alias = hardlinked.marker + '.alias';
      try {
        try {
          await link(hardlinked.marker, alias);
          await expect(consumePublicSandbox(first, true, hardlinked.token)).rejects.toThrow('non privé');
        } catch (error) {
          if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      } finally { await rm(alias, { force: true }); }

      const deleted = createPublicSandboxGrant(first);
      await rm(deleted.marker);
      await expect(consumePublicSandbox(first, true, deleted.token)).rejects.toThrow('absent');

      const moved = createPublicSandboxGrant(first);
      const movedAside = moved.marker + '.moved';
      await rename(moved.marker, movedAside);
      await expect(consumePublicSandbox(first, true, moved.token)).rejects.toThrow('absent');
      await rm(movedAside);

      // Replacing the marker with an ordinary file never mints a capability,
      // and the invalid replacement is consumed so it cannot be replayed.
      const replaced = createPublicSandboxGrant(first);
      await rm(replaced.marker);
      await writeFile(replaced.marker, '{}', { mode: 0o600 });
      await expect(consumePublicSandbox(first, true, replaced.token)).rejects.toThrow('invalide');
      await expect(access(replaced.marker)).rejects.toThrow();

      // A path through a symlink/junction is not the canonical data directory.
      // Rejection happens before the genuine marker is renamed or deleted.
      const canonical = createPublicSandboxGrant(first);
      const dataAlias = join(root, 'first-alias');
      try {
        await symlink(first, dataAlias, process.platform === 'win32' ? 'junction' : 'dir');
        expect(() => createPublicSandboxGrant(dataAlias)).toThrow('canonical');
        await expect(consumePublicSandbox(dataAlias, true, canonical.token)).rejects.toThrow();
        expect(await readFile(canonical.marker, 'utf8')).toContain('tokenHash');
      } catch (error) {
        if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      } finally { await unlink(dataAlias).catch(() => {}); }
      expect(await consumePublicSandbox(first, true, canonical.token)).toBeDefined();

      // Marker symlinks are rejected by both creation and consumption. File
      // symlink creation is not granted to every Windows test account.
      const external = join(root, 'external-marker');
      await writeFile(external, '{}', { mode: 0o600 });
      try {
        await symlink(external, join(first, PUBLIC_SANDBOX_MARKER), 'file');
        expect(() => createPublicSandboxGrant(first)).toThrow('private regular file');
        await expect(consumePublicSandbox(first, true, 'A'.repeat(43))).rejects.toThrow('non privé');
      } catch (error) {
        if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      } finally { await rm(join(first, PUBLIC_SANDBOX_MARKER), { force: true }); }

      // Every failed form above can recover only through a newly created grant.
      const recovery = createPublicSandboxGrant(first);
      expect(await consumePublicSandbox(first, true, recovery.token)).toBeDefined();
      if (process.platform !== 'win32') {
        const publicMarker = createPublicSandboxGrant(first);
        await chmod(publicMarker.marker, 0o644);
        await expect(consumePublicSandbox(first, true, publicMarker.token)).rejects.toThrow('non privé');
      }

      // Replacing the data-directory path after the marker has been securely
      // claimed still cannot mint authority. On Windows the open directory
      // handle may prevent the rename itself, which is also a safe failure.
      const swapDir = join(root, 'swap');
      const swapOld = join(root, 'swap-old');
      await mkdir(swapDir);
      const swapGrant = createPublicSandboxGrant(swapDir);
      await expect(consumePublicSandbox(swapDir, true, swapGrant.token, {
        beforeMint: async () => {
          await rename(swapDir, swapOld);
          await mkdir(swapDir);
          if (process.platform !== 'win32') await chmod(swapDir, 0o700);
        },
      })).rejects.toThrow();
      const swapRecovery = createPublicSandboxGrant(swapDir);
      expect(await consumePublicSandbox(swapDir, true, swapRecovery.token)).toBeDefined();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('keeps bridge secrets and capability out of emulator and firmware child environments', () => {
    const clean = sanitizedChildEnv({
      PATH: 'safe', DSP_STUDIO_PIN: 'admin-secret', DSP_STUDIO_OPERATOR_PIN: 'operator-secret',
      DSP_STUDIO_PUBLIC_SANDBOX_TOKEN: 'capability', GITHUB_TOKEN: 'runner-secret',
      AWS_SECRET_ACCESS_KEY: 'cloud-secret', RANDOM_PRIVATE_VALUE: 'private', LANG: 'en_US.UTF-8',
    });
    expect(clean).toEqual({ PATH: 'safe', LANG: 'en_US.UTF-8' });
    expect(JSON.stringify(clean)).not.toMatch(/runner-secret|cloud-secret|private|capability|admin-secret|operator-secret/);
  });

  it('issues credentials and a fresh capability only to each bridge child environment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-bridge-child-env-'));
    try {
      const secrets = { DSP_STUDIO_PIN: 'admin-secret', DSP_STUDIO_OPERATOR_PIN: 'operator-secret' };
      const first = bridgeChildEnv(dir, { PATH: 'safe', ...secrets }, secrets);
      const firstToken = first.DSP_STUDIO_PUBLIC_SANDBOX_TOKEN;
      expect(first).toMatchObject({ PATH: 'safe', ...secrets });
      expect(firstToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const second = bridgeChildEnv(dir, { PATH: 'safe', ...secrets }, secrets);
      expect(second.DSP_STUDIO_PUBLIC_SANDBOX_TOKEN).not.toBe(firstToken);
      expect(sanitizedChildEnv(first)).toEqual({ PATH: 'safe' });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('remembered devices', () => {
  it('are listed without being connected, then connected and disconnected on request', async () => {
    const hub = new Hub();
    const d = hub.add({ kind: 'demo', model: 'dsp206' }, 'Façade', false);
    expect(d.info()).toMatchObject({ label: 'Façade', state: 'idle' });
    hub.connect(d.key);
    await vi.waitFor(() => expect(d.state).toBe('online'), { timeout: 5000 });
    hub.connect(d.key); // already connected: nothing happens
    expect(d.state).toBe('online');
    await hub.disconnect(d.key);
    expect(d.info()).toMatchObject({ state: 'idle', error: null });
    expect(d.session).toBeNull();
    await hub.close();
  });

  it('migrates stable unique opaque public IDs and regenerates malformed or duplicate values', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-public-ids-'));
    const file = join(dir, 'bridge.json');
    try {
      const first = new Hub();
      const a = first.add({ kind: 'usb', path: '\\\\?\\hid#private-a' }, undefined, false);
      expect(a.publicId).toMatch(/^device_[A-Za-z0-9_-]{22}$/);
      await writeFile(file, JSON.stringify({ devices: first.saved() }));
      const loaded = await loadSaved(file);
      const restarted = new Hub();
      const stable = restarted.add(loaded.devices[0].spec, loaded.devices[0].label, false, loaded.devices[0]);
      expect(stable.publicId).toBe(a.publicId);

      const malformed = restarted.add(
        { kind: 'serial', path: 'COM88' }, undefined, false,
        { publicId: 'device_invalid', proxy: false, wanted: false, reference: null },
      );
      expect(malformed.publicId).toMatch(/^device_[A-Za-z0-9_-]{22}$/);
      expect(malformed.publicId).not.toBe('device_invalid');
      const duplicate = restarted.add(
        { kind: 'serial', path: 'COM89' }, undefined, false,
        { publicId: stable.publicId, proxy: false, wanted: false, reference: null },
      );
      expect(duplicate.publicId).not.toBe(stable.publicId);
      expect(new Set(restarted.saved().map((d) => d.publicId)).size).toBe(restarted.saved().length);

      await writeFile(file, JSON.stringify({ devices: [{ spec: { kind: 'usb', path: 'secret' }, publicId: 'bad' }] }));
      expect((await loadSaved(file)).devices[0].publicId).toBeUndefined();
      await first.close(); await restarted.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('shared library boundaries', () => {
  it('serializes concurrent sandbox saves and allows an in-place replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-library-quota-'));
    const library = new Library(dir);
    await library.init();
    library.setQuota(2, 4_000_000);
    try {
      const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => library.save({
        kind: 'preset', model: 'dsp206', name: `Concurrent ${i}`, data: { i },
      })));
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
      expect(await library.list()).toHaveLength(2);
      const first = (await library.list())[0];
      await expect(library.save({ kind: 'preset', model: 'dsp206', id: first.id, name: 'Replacement', data: {} })).resolves.toMatchObject({ id: first.id, name: 'Replacement' });
      expect(await library.list()).toHaveLength(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('never creates a directory or writes when constructed read-only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsp-library-readonly-'));
    const dir = join(root, 'missing-library');
    const library = new Library(dir, { readOnly: true });
    try {
      await library.init();
      expect(await library.list()).toEqual([]);
      await expect(library.save({ kind: 'preset', model: 'dsp206', name: 'No', data: {} })).rejects.toThrow('lecture seule');
      await expect(access(dir)).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('serializes byte quotas and preserves the previous entry when a replacement is too large', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-library-byte-quota-'));
    const library = new Library(dir);
    await library.init();
    library.setQuota(10, 1_000);
    try {
      const writes = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => library.save({
        kind: 'preset', model: 'dsp206', name: `Bytes ${i}`, data: { blob: 'x'.repeat(400) },
      })));
      expect(writes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const [entry] = await library.list();
      const before = await library.get(entry.id);
      await expect(library.save({
        kind: 'preset', model: 'dsp206', id: entry.id, name: 'Too large', data: { blob: 'x'.repeat(900) },
      })).rejects.toThrow('pleine');
      expect(await library.get(entry.id)).toEqual(before);
      expect((await readdir(dir)).some((name) => name.endsWith('.tmp'))).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('does not let an old server cleanup clear a newer sandbox quota lease', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-library-quota-lease-'));
    const library = new Library(dir);
    await library.init();
    try {
      const old = library.setQuota(1);
      library.clearQuota(old);
      library.setQuota(2);
      const saved = await Promise.all([
        library.save({ kind: 'preset', model: 'dsp206', name: 'One', data: {} }),
        library.save({ kind: 'preset', model: 'dsp206', name: 'Two', data: {} }),
      ]);
      expect(saved).toHaveLength(2);
      await expect(library.save({ kind: 'preset', model: 'dsp206', name: 'Three', data: {} })).rejects.toThrow('pleine');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('proxy mode (relay of an installed DSP)', () => {
  it('keeps the state found, follows changes made elsewhere, goes back, and is remembered', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-proxy-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub({ library });
    const server = await startServer({ port: 0, host: '127.0.0.1', webDir: null, library, hub, log: () => {} });
    const c = new TestClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    try {
      await c.open();
      const hello = await c.req({ t: 'hello' });
      expect(Array.isArray((hello.value as { urls?: unknown }).urls)).toBe(true);
      // an installed DSP, with a preset of its user
      const d = hub.add({ kind: 'demo', model: 'dsp408' }, 'Salle', false);
      hub.connect(d.key);
      await waitOnline(hub, d.key);
      const sim = d.sim!;
      sim.config.inputs[0].gain = GAIN_RAW_0DB - 40;
      sim.request(CMD.PRESET_NAME, [...'Soiree'].map((x) => x.charCodeAt(0)));
      sim.request(CMD.STORE_PRESET, [4]);
      await d.session!.sync();
      await d.session!.scan();
      expect(d.proxy.reference).toBeNull(); // mode off: nothing kept
      // the mode on: the reference is made from the full read
      const on = await c.req({ t: 'proxy', key: d.key, op: 'set', value: true });
      expect((on.value as ProxyState).on).toBe(true);
      await vi.waitFor(() => expect(d.proxy.reference).not.toBeNull(), { timeout: 5000 });
      expect(d.session!.watchMs).toBe(PROXY_WATCH_MS);
      const list = await library.list();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ kind: 'unit', model: 'dsp408', tags: [PROXY_TAG] });
      expect(list[0].name).toMatch(/^Salle · \d{4}-\d\d-\d\d \d\d:\d\d$/);
      expect(d.saved()).toMatchObject({ proxy: true, wanted: true, reference: { id: list[0].id } });
      expect(d.info().proxy).toBe(true);

      const sub = await c.req({ t: 'subscribe', key: d.key });
      const st = (sub.value as { proxy: ProxyState }).proxy;
      expect(st).toMatchObject({ on: true, online: true, scan: { state: 'done' }, found: { activePreset: 4, presetsRead: true, presets: [{ slot: 4, name: 'Soiree' }] } });

      // a gain changed with another editor: seen, shown to every screen
      sim.request(CMD.GAIN, [1, 100, 0]);
      expect((await d.session!.verify())?.changes).toBe(1);
      expect((await c.wait((m) => m.t === 'external')).change).toMatchObject({ changes: 1 });
      await c.wait((m) => m.t === 'proxy' && (m.state as ProxyState).log.length === 1);

      // back to the state found
      const r = await c.req({ t: 'proxy', key: d.key, op: 'restore' });
      expect(r.ok).toBe(true);
      expect(sim.config.inputs[1].gain).not.toBe(100);
      expect(sim.config.inputs[0].gain).toBe(GAIN_RAW_0DB - 40);

      // a new reference on demand; the mode off
      const again = await c.req({ t: 'proxy', key: d.key, op: 'reference' });
      expect((again.value as ProxyState).reference?.id).not.toBe(list[0].id);
      expect(await library.list()).toHaveLength(2);
      const off = await c.req({ t: 'proxy', key: d.key, op: 'set', value: false });
      expect((off.value as ProxyState).on).toBe(false);
      expect(d.saved().proxy).toBeUndefined();
      expect(d.session!.watchMs).toBe(0);
      expect((await c.req({ t: 'proxy', key: d.key, op: 'nope' })).ok).toBe(false);

      // remembered: the bridge starts again with the device connected
      d.proxy.set(true);
      const file = join(dir, 'bridge.json');
      await writeFile(file, JSON.stringify({ devices: hub.saved() }));
      const back = (await loadSaved(file)).devices[0];
      expect(back).toMatchObject({ proxy: true, wanted: true, reference: d.proxy.reference });
      await hub.close(); // stopping the bridge does not forget that it was connected
      expect(d.saved().wanted).toBe(true);
      await hub.disconnect(d.key); // the user disconnecting it does
      expect(d.saved().wanted).toBeUndefined();
    } finally {
      c.close();
      await hub.close();
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('is refused on a demo instance, where a reference still fits in the library', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsp-proxy-sb-'));
    const library = new Library(join(dir, 'lib'));
    await library.init();
    const hub = new Hub({ library });
    const server = await startServer({ port: 0, host: '127.0.0.1', webDir: null, library, hub, sandbox: sandboxOf([]), log: () => {} });
    const c = new TestClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`);
    try {
      await c.open();
      const hello = await c.req({ t: 'hello' });
      expect((hello.value as { urls: string[] }).urls).toEqual([]);
      const d = hub.add({ kind: 'demo', model: 'dsp206' });
      await waitOnline(hub, d.key);
      expect((await c.req({ t: 'proxy', key: d.key, op: 'set', value: true })).error).toContain('démonstration');
      const r = await c.req({ t: 'proxy', key: d.key, op: 'reference' });
      expect(r.ok).toBe(true);
      expect(await library.list()).toHaveLength(1);
    } finally {
      c.close();
      await hub.close();
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
