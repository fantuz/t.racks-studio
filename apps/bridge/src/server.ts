// HTTP + WebSocket server of the bridge. Serves the web app and exposes the devices of the hub to
// any number of browsers, which all stay in sync (an edit made on a phone shows up at once on the
// laptop). Optional PIN codes give an "admin" or an "operator" role.

import http from 'node:http';
import https from 'node:https';
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { createSecureContext } from 'node:tls';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { t } from '@dsp-studio/i18n';
import {
  callSession, canApply, canCall, describeSource, DSP_TCP_PORT, sourceKey, validateAction, validateProbeMax, validateSource, type Action, type FoundModule, type Role, type SessionFrameEvent, type SessionSnapshot, type SourceSpec,
} from '@dsp-studio/protocol';
import { discover, probeIds } from './discovery.ts';
import { Hub, type DeviceInfo } from './hub.ts';
import type { Levelers } from './leveler.ts';
import { Library } from './library.ts';
import { lanUrls } from './net.ts';
import { listSerial, listUsb, serialTransport, tcpTransport, usbTransport } from './transports.ts';

export const BRIDGE_VERSION = '0.1.0';
export type { Role };
const HEARTBEAT_MS = 30_000;
export interface WebSocketResourceLimits {
  maxPayloadBytes: number;
  queuedMessages: number;
  queuedBytes: number;
  outboundSoftBytes: number;
  outboundHardBytes: number;
  totalConnections: number;
  connectionsPerIp: number;
  handshakesPerMinute: number;
  handshakeSourceStates: number;
}
export const WS_RESOURCE_LIMITS: Readonly<WebSocketResourceLimits> = Object.freeze({
  maxPayloadBytes: 4 * 1024 * 1024,
  queuedMessages: 24,
  queuedBytes: 8 * 1024 * 1024,
  outboundSoftBytes: 512 * 1024,
  outboundHardBytes: 8 * 1024 * 1024,
  totalConnections: 128,
  connectionsPerIp: 16,
  handshakesPerMinute: 120,
  handshakeSourceStates: 1_024,
});

/** Small state machine shared by the live handshake and deterministic resource-limit tests. */
export class WebSocketAdmission {
  private readonly attempts = new Map<string, { startedAt: number; count: number }>();
  private readonly live = new Map<string, number>();
  private total = 0;
  private readonly limits: Readonly<WebSocketResourceLimits>;

  constructor(limits = WS_RESOURCE_LIMITS) { this.limits = limits; }

  allow(ip: string, now = Date.now()): boolean {
    let window = this.attempts.get(ip);
    if (!window) {
      const sourceLimit = Math.max(1, Math.floor(this.limits.handshakeSourceStates));
      if (this.attempts.size >= sourceLimit) {
        // Map iteration order is least-recently-used first because every hit is
        // moved to the end below. One fixed-size entry is evicted in O(1).
        const oldest = this.attempts.keys().next().value as string | undefined;
        if (oldest !== undefined) this.attempts.delete(oldest);
      }
      window = { startedAt: now, count: 0 };
    } else {
      this.attempts.delete(ip);
      if (now < window.startedAt || now - window.startedAt >= 60_000) {
        window = { startedAt: now, count: 0 };
      }
    }
    const rateLimit = Math.max(1, Math.floor(this.limits.handshakesPerMinute));
    const admittedByRate = window.count < rateLimit;
    // Denied bursts saturate one integer; they never append timestamps.
    if (admittedByRate) window.count++;
    this.attempts.set(ip, window);
    return admittedByRate
      && this.total < this.limits.totalConnections
      && (this.live.get(ip) ?? 0) < this.limits.connectionsPerIp;
  }

  /** Non-sensitive retained-state counts for deterministic resource-bound tests. */
  retainedHandshakeState(): { sources: number; maximumCount: number } {
    let maximumCount = 0;
    for (const state of this.attempts.values()) maximumCount = Math.max(maximumCount, state.count);
    return { sources: this.attempts.size, maximumCount };
  }

  opened(ip: string): void {
    this.total++;
    this.live.set(ip, (this.live.get(ip) ?? 0) + 1);
  }

  closed(ip: string): void {
    const count = this.live.get(ip) ?? 0;
    if (count <= 0) return;
    this.total = Math.max(0, this.total - 1);
    if (count === 1) this.live.delete(ip); else this.live.set(ip, count - 1);
  }
}

/**
 * Demo instance open to anyone (--sandbox): visitors may only use the Ethernet devices remembered
 * when the bridge started (the emulated DSPs of the demo) and demo DSPs. Nothing else of the
 * server's network is reachable: no other address, no network search, no USB or serial port.
 */
export interface Sandbox {
  /** Ethernet devices the visitors may use (the network search lists them) */
  endpoints: { host: string; port: number; name: string }[];
  /** devices in the list at most (each demo DSP takes processor time) */
  maxDevices: number;
  /** library entries at most (2 MB each at most: 100 MB) */
  maxLibrary: number;
  /** devices are disconnected once no screen has been open for this long, so the emulators rest */
  idleDisconnectMs: number;
}

const PUBLIC_SANDBOX = Symbol('public sandbox capability');
export interface PublicSandboxCapability { readonly [PUBLIC_SANDBOX]: true }
/** Issued only after main.ts consumes a valid one-use demo marker. */
export function publicSandboxCapability(): PublicSandboxCapability {
  return Object.freeze({ [PUBLIC_SANDBOX]: true }) as PublicSandboxCapability;
}
const isPublicSandbox = (value: unknown): value is PublicSandboxCapability => (
  !!value && typeof value === 'object' && (value as { [PUBLIC_SANDBOX]?: unknown })[PUBLIC_SANDBOX] === true
);

/** The sandbox of a bridge whose remembered devices are `devices`. */
export function sandboxOf(devices: { spec: SourceSpec; label?: string }[]): Sandbox {
  const endpoints: Sandbox['endpoints'] = [];
  let allowedDevices = 0;
  for (const d of devices) {
    // A public sandbox may inherit a stale bridge.json. Never turn an old physical-LAN entry into
    // an allowed endpoint: only the loopback firmware emulators seeded by demo.ts are reachable.
    if (d.spec.kind === 'tcp' && isLoopbackHost(d.spec.host)) {
      endpoints.push({ host: d.spec.host, port: d.spec.port ?? DSP_TCP_PORT, name: d.label ?? 'Module Ethernet' });
      allowedDevices++;
    }
    if (d.spec.kind === 'demo') allowedDevices++;
  }
  return { endpoints, maxDevices: Math.max(8, allowedDevices + 2), maxLibrary: 50, idleDisconnectMs: 2 * 60_000 };
}

export interface ServerOptions {
  port: number;
  host: string;
  webDir: string | null;
  library: Library;
  hub: Hub;
  /** automatic gain of each device */
  levelers?: Levelers;
  pins?: { admin?: string; operator?: string };
  /** HTTPS (needed by browsers for the microphone / WebHID when not on localhost) */
  tls?: { cert: Buffer | string; key: Buffer | string };
  /** exact extra web origins allowed to connect (e.g. the app hosted on GitHub Pages) */
  allowOrigins?: string[];
  /** demo instance open to anyone: see Sandbox */
  sandbox?: Sandbox;
  /** one-use capability validated against the demo run directory by main.ts */
  publicSandbox?: PublicSandboxCapability;
  /** reject every persistent or device-changing operation, even for administrators */
  readOnly?: boolean;
  onDevicesChanged?: () => void;
  log?: (msg: string) => void;
}

interface Client {
  id: number;
  ip: string;
  ws: WebSocket;
  role: Role;
  name: string;
  subs: Set<string>;
  debug: Set<string>;
  queuedMessages: number;
  queuedBytes: number;
  closed: boolean;
  operations: Set<AbortController>;
  telemetry: Map<string, string>;
  telemetryBytes: number;
  telemetryTimer: ReturnType<typeof setTimeout> | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
};

export function isLoopbackHost(host: string): boolean {
  if (host !== host.trim()) return false;
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (isIP(h) !== 4) return false;
  return h.split('.', 1)[0] === '127';
}

export function isWildcardHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '' || h === '*' || h === '0.0.0.0' || h === '::' || h === '0:0:0:0:0:0:0:0';
}

/**
 * Browsers let any web page open a WebSocket to any address, so a page from the internet could try
 * to drive the DSP through the bridge. Only the app served by the bridge itself, a dev server on
 * this computer and the origins given with --allow-origin may connect. Missing Origin headers are
 * accepted only on a loopback listener; the Host header must always name the configured listener.
 */
export function originAllowed(
  origin: string | undefined,
  ownOrigins: readonly string[],
  allowed: readonly string[] = [],
  allowMissing = false,
): boolean {
  if (!origin) return allowMissing;
  const u = exactHttpOrigin(origin);
  if (!u) return false;
  return ownOrigins.includes(u.origin) || allowed.includes(u.origin);
}

/** The handshake Host must name the exact configured listener, independently of Origin. */
export function hostAllowed(host: string | undefined, expected: readonly string[]): boolean {
  if (!host || host.trim() !== host || /[\s,@/\\?#]/.test(host)) return false;
  return expected.some((candidate) => candidate.toLowerCase() === host.toLowerCase());
}

/** A public sandbox accepts a browser only when its exact Origin names its Host. */
export function sameOriginHost(
  host: string | undefined,
  origin: string | undefined,
  backendProtocol: 'http:' | 'https:',
): boolean {
  if (!origin || !host || !hostAllowed(host, [host])) return false;
  const parsed = exactHttpOrigin(origin);
  if (!parsed) return false;
  // An HTTPS listener must never be downgraded. A public HTTP listener may be
  // reached directly or behind the documented same-host TLS terminator.
  if (backendProtocol === 'https:' && parsed.protocol !== 'https:') return false;
  if (backendProtocol === 'http:' && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  try {
    const authority = new URL(`${parsed.protocol}//${host}`);
    return authority.hostname.toLowerCase() === parsed.hostname.toLowerCase()
      && effectivePort(authority) === effectivePort(parsed);
  } catch { return false; }
}

/**
 * Keep the Node request-listener boundary synchronous while containing every
 * asynchronous handler failure. Exported so the failure and already-ended
 * response branches can be exercised without a special production route.
 */
export function guardedHttpHandler(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
  log: (message: string) => void,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res): void => {
    void Promise.resolve().then(() => handler(req, res)).catch((error: unknown) => {
      try { log(t('HTTP : {0}', error instanceof Error ? error.message : String(error))); } catch { /* diagnostic only */ }
      if (res.writableEnded || res.destroyed) return;
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        if (!res.writableEnded) res.end('erreur interne');
      } catch { try { res.destroy(); } catch { /* already gone */ } }
    });
  };
}

const effectivePort = (url: URL): string => url.port || (url.protocol === 'https:' ? '443' : '80');

function exactHttpOrigin(origin: string): URL | null {
  try {
    if (origin !== origin.trim() || !/^https?:\/\/[^/?#]+$/i.test(origin)) return null;
    const u = new URL(origin);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u : null;
  } catch { return null; }
}

interface StoredCredential { salt: Buffer; digest: Buffer }
const credential = (secret: string | undefined): StoredCredential | null => {
  if (!secret) return null;
  const salt = randomBytes(16);
  return { salt, digest: scryptSync(secret, salt, 32) };
};
const credentialMatches = (value: unknown, stored: StoredCredential | null): Promise<boolean> => {
  if (!stored) return Promise.resolve(false);
  const valid = typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
  return new Promise((resolve, reject) => {
    scrypt(valid ? value : '\0', stored.salt, stored.digest.length, (error, derived) => {
      if (error) reject(error);
      else resolve(valid && timingSafeEqual(derived, stored.digest));
    });
  });
};

export function startServer(o: ServerOptions): Promise<http.Server | https.Server> {
  if (typeof o.port !== 'number' || !Number.isInteger(o.port) || o.port < 0 || o.port > 65_535) {
    throw new Error('port invalide');
  }
  const publicSandbox = isPublicSandbox(o.publicSandbox) && !!o.sandbox;
  if (o.publicSandbox && !publicSandbox) throw new Error('capacité de démonstration publique invalide');
  if (isWildcardHost(o.host) && !publicSandbox) throw new Error('adresse d’écoute générique interdite');
  for (const origin of o.allowOrigins ?? []) {
    const parsed = exactHttpOrigin(origin);
    if (!parsed) throw new Error(t('origine autorisée invalide : {0}', origin));
    if (!isLoopbackHost(o.host) && !publicSandbox && parsed.protocol !== 'https:') {
      throw new Error(t('une écoute réseau HTTPS n’accepte que des origines HTTPS'));
    }
  }
  if (!isLoopbackHost(o.host) && !publicSandbox) {
    const strong = (p: string | undefined): boolean => !!p && /^[\x21-\x7e]{12,128}$/.test(p);
    if (!o.tls) throw new Error('TLS requis pour une écoute réseau');
    if (!strong(o.pins?.admin) || !strong(o.pins?.operator) || o.pins?.admin === o.pins?.operator) {
      throw new Error('deux codes réseau forts et distincts sont requis');
    }
  }
  // Validate key material before installing listeners, quotas or read-only
  // suspensions, so a synchronous HTTPS setup failure has no side effects.
  if (o.tls) createSecureContext({ cert: o.tls.cert, key: o.tls.key });
  const credentials = { admin: credential(o.pins?.admin), operator: credential(o.pins?.operator) };
  const pinRequired = !!(credentials.admin || credentials.operator);
  const sb = o.sandbox;
  const sandboxQuota = sb ? o.library.setQuota(sb.maxLibrary) : null;
  const listenerCleanup: (() => void)[] = [];
  const listen = (
    source: { on(event: string, listener: (...args: any[]) => void): unknown; off(event: string, listener: (...args: any[]) => void): unknown },
    event: string,
    listener: (...args: any[]) => void,
  ): void => {
    source.on(event, listener);
    listenerCleanup.push(() => source.off(event, listener));
  };
  // Keep only the per-start salted derivations in the long-lived server closure.
  o.pins = undefined;
  const suspendedProxies = new Map<NonNullable<ReturnType<Hub['get']>>['proxy'], boolean>();
  const levelersWereReadOnly = o.levelers?.isReadOnly ?? false;
  if (o.readOnly) {
    const suspendAutomaticWrites = (): void => {
      for (const d of o.hub.devices.values()) {
        if (!suspendedProxies.has(d.proxy)) suspendedProxies.set(d.proxy, d.proxy.isSuspended);
        d.proxy.setSuspended(true);
      }
    };
    suspendAutomaticWrites();
    listen(o.hub, 'devices', suspendAutomaticWrites);
    o.levelers?.setReadOnly(true);
  }
  const log = o.log ?? ((m: string) => console.log(m));
  const clients = new Map<number, Client>();
  let nextId = 1;
  /** Connection counters are safe operational health; device identities remain private. */
  let connections = 0;
  // device key -> client (and its sequence number) whose action is being applied right now
  const origin = new Map<string, { client: number; seq: number }>();

  const stopClient = (c: Client): void => {
    if (c.closed) return;
    c.closed = true;
    for (const operation of c.operations) operation.abort();
    c.operations.clear();
    c.telemetry.clear();
    c.telemetryBytes = 0;
    if (c.telemetryTimer) { clearTimeout(c.telemetryTimer); c.telemetryTimer = null; }
    try { c.ws.terminate(); } catch { /* already closed */ }
  };
  const telemetryKey = (msg: unknown): string | null => {
    if (!msg || typeof msg !== 'object') return null;
    const value = msg as { t?: unknown; key?: unknown };
    // Frame audit is evidence, not disposable telemetry: it must retain order or the connection
    // must fail loudly at the hard bound. Only replaceable current-state events may coalesce.
    return ['meters', 'snapshot'].includes(String(value.t)) ? `${String(value.t)}:${String(value.key ?? '')}` : null;
  };
  const rememberTelemetry = (c: Client, key: string, payload: string): void => {
    const old = c.telemetry.get(key);
    const next = c.telemetryBytes - (old ? Buffer.byteLength(old) : 0) + Buffer.byteLength(payload);
    if (next >= WS_RESOURCE_LIMITS.outboundHardBytes) { stopClient(c); return; }
    c.telemetry.set(key, payload);
    c.telemetryBytes = next;
  };
  const writeSocket = (c: Client, payload: string): void => {
    try { c.ws.send(payload, (error) => { if (error) stopClient(c); }); } catch { stopClient(c); }
  };
  const flushTelemetry = (c: Client): void => {
    c.telemetryTimer = null;
    if (c.closed || c.ws.readyState !== c.ws.OPEN) { c.telemetry.clear(); c.telemetryBytes = 0; return; }
    if (c.ws.bufferedAmount >= WS_RESOURCE_LIMITS.outboundHardBytes) { stopClient(c); return; }
    if (c.ws.bufferedAmount >= WS_RESOURCE_LIMITS.outboundSoftBytes) {
      c.telemetryTimer = setTimeout(() => flushTelemetry(c), 25);
      c.telemetryTimer.unref?.();
      return;
    }
    const pending = [...c.telemetry.entries()];
    c.telemetry.clear();
    c.telemetryBytes = 0;
    for (const [pendingKey, payload] of pending) {
      if (c.ws.bufferedAmount > 0 && c.ws.bufferedAmount + Buffer.byteLength(payload) >= WS_RESOURCE_LIMITS.outboundSoftBytes) {
        rememberTelemetry(c, pendingKey, payload);
        if (c.closed) return;
        continue;
      }
      writeSocket(c, payload);
    }
    if (c.telemetry.size) {
      c.telemetryTimer = setTimeout(() => flushTelemetry(c), 25);
      c.telemetryTimer.unref?.();
    }
  };
  const send = (c: Client, msg: unknown): void => {
    if (c.closed || c.ws.readyState !== c.ws.OPEN) return;
    let payload: string;
    try { payload = JSON.stringify(msg); } catch { stopClient(c); return; }
    const size = Buffer.byteLength(payload);
    const key = telemetryKey(msg);
    if (key && c.ws.bufferedAmount + size >= WS_RESOURCE_LIMITS.outboundSoftBytes) {
      rememberTelemetry(c, key, payload);
      if (c.closed) return;
      if (!c.telemetryTimer) {
        c.telemetryTimer = setTimeout(() => flushTelemetry(c), 25);
        c.telemetryTimer.unref?.();
      }
      return;
    }
    // Reliable replies, state changes and diagnostic frames are never silently discarded. A peer
    // that cannot receive them is disconnected so pending RPCs and the audit session fail loudly.
    if (c.ws.bufferedAmount + size >= WS_RESOURCE_LIMITS.outboundHardBytes) { stopClient(c); return; }
    writeSocket(c, payload);
  };
  const infoFor = (c: Client, info: DeviceInfo): DeviceInfo => {
    const device = o.hub.get(info.key);
    const key = device?.publicId ?? 'device_unavailable';
    if (c.role === 'admin') return { ...info, key };
    const safeTransportLabel = (fallback: string, path: string | undefined): string => {
      if (!path) return info.label === describeSource(info.spec) ? fallback : info.label;
      const normalized = path.replace(/\\/g, '/');
      const basename = normalized.split('/').filter(Boolean).at(-1) ?? '';
      const label = info.label.toLowerCase();
      const leaks = [path, normalized, basename]
        .filter((part) => part.length >= 2)
        .some((part) => label.includes(part.toLowerCase()));
      return info.label === describeSource(info.spec) || leaks ? fallback : info.label;
    };
    if (info.spec.kind === 'usb') {
      const { path: _path, ...spec } = info.spec;
      return { ...info, key, label: safeTransportLabel('USB', info.spec.path), error: info.error ? 'liaison indisponible' : null, spec };
    }
    if (info.spec.kind === 'serial') {
      return {
        ...info, key, label: safeTransportLabel('Série', info.spec.path), error: info.error ? 'liaison indisponible' : null,
        spec: { ...info.spec, path: '[redacted]' },
      };
    }
    return { ...info, key, error: info.error ? 'liaison indisponible' : null };
  };
  const allowedInSandbox = (spec: SourceSpec): boolean => {
    if (!sb || spec.kind === 'demo') return true;
    if (spec.kind !== 'tcp') return false;
    const port = spec.port ?? DSP_TCP_PORT;
    return sb.endpoints.some((e) => e.host === spec.host && e.port === port);
  };
  const devicesFor = (c: Client, list = o.hub.list()): DeviceInfo[] => list
    .filter((d) => allowedInSandbox(d.spec))
    .map((d) => infoFor(c, d));
  const proxyFor = (c: Client, state: unknown): unknown => {
    if (c.role === 'admin' || !state || typeof state !== 'object') return state;
    return { ...(state as Record<string, unknown>), reference: null };
  };
  const snapshotFor = (c: Client, snap: SessionSnapshot | null): unknown => {
    if (c.role === 'admin' || !snap?.system) return snap;
    const { deviceId, ip } = snap.system;
    // Explicit allowlist: raw contains both four-character passwords and any future system secrets.
    return { ...snap, system: { deviceId, ip: [...ip] } };
  };
  const publicKey = (key: string): string => o.hub.get(key)?.publicId ?? 'device_unavailable';
  const toSubs = (key: string, msg: Record<string, unknown>, filter?: (c: Client) => boolean): void => {
    for (const c of clients.values()) if (c.subs.has(key) && (!filter || filter(c))) {
      send(c, { ...msg, key: publicKey(key) });
    }
  };

  // ----------------------------------------------------------------- hub events -> clients
  const snapTimers = new Map<string, { timer: ReturnType<typeof setTimeout> | null; last: number; pending: SessionSnapshot | null }>();
  const pushSnapshot = (key: string, snap: SessionSnapshot): void => {
    const st = snapTimers.get(key) ?? { timer: null, last: 0, pending: null };
    snapTimers.set(key, st);
    st.pending = snap;
    const flush = (): void => {
      st.timer = null; st.last = Date.now();
      if (st.pending) {
        for (const c of clients.values()) if (c.subs.has(key)) {
          send(c, { t: 'snapshot', key: publicKey(key), snap: snapshotFor(c, st.pending) });
        }
      }
      st.pending = null;
    };
    const wait = 100 - (Date.now() - st.last);
    if (wait <= 0) flush();
    else st.timer ??= setTimeout(flush, wait);
  };
  listen(o.hub, 'snapshot', (key: string, snap: SessionSnapshot) => pushSnapshot(key, snap));
  listen(o.hub, 'action', (key: string, a: { action: Action; channels: number[] }) => {
    const from = origin.get(key);
    toSubs(key, { t: 'action', action: a.action, origin: from?.client ?? 0, seq: from?.seq ?? 0 });
  });
  listen(o.hub, 'meters', (key: string, m: { db: number[]; status: number }) => toSubs(key, { t: 'meters', db: m.db.map((v) => Math.round(v * 10) / 10), status: m.status }));
  listen(o.hub, 'frame', (key: string, f: SessionFrameEvent) => toSubs(
    key,
    { t: 'frame', dir: f.dir, format: f.format, cmd: f.cmd, hex: f.hex, at: f.t },
    (c) => c.role === 'admin' && c.debug.has(key),
  ));
  if (o.levelers) listen(o.levelers, 'state', (key: string, state: unknown) => toSubs(key, { t: 'leveler', state }));
  listen(o.hub, 'proxy', (key: string, state: unknown) => {
    for (const c of clients.values()) if (c.subs.has(key)) send(c, { t: 'proxy', key: publicKey(key), state: proxyFor(c, state) });
  });
  listen(o.hub, 'external', (key: string, change: unknown) => toSubs(key, { t: 'external', change }));
  listen(o.hub, 'devices', (list: DeviceInfo[]) => {
    for (const c of clients.values()) send(c, { t: 'devices', list: devicesFor(c, list) });
    if (!o.readOnly) o.onDevicesChanged?.();
  });

  // ----------------------------------------------------------------- requests
  // a few wrong PINs from one address lock that address out for a while (4-digit PINs are short)
  const failures = new Map<string, { count: number; until: number }>();
  const pinQueues = new Map<string, Promise<void>>();
  const serializedPin = <T>(ip: string, operation: () => Promise<T>): Promise<T> => {
    const previous = pinQueues.get(ip) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(() => undefined, () => undefined);
    pinQueues.set(ip, tail);
    void tail.finally(() => { if (pinQueues.get(ip) === tail) pinQueues.delete(ip); });
    return result;
  };
  const checkPin = (c: Client, ip: string, pin: unknown): Promise<Role> => serializedPin(ip, async () => {
    const supplied = pin !== undefined && pin !== null && pin !== '';
    if (!pinRequired) { c.role = 'admin'; return c.role; }
    // Anonymous viewers cost no KDF, remain available during a PIN lockout,
    // and never reset or otherwise change its failure record.
    if (!supplied) { c.role = 'viewer'; return c.role; }
    const now = Date.now();
    const f = failures.get(ip);
    if (f && f.until > now) throw new Error('trop de codes erronés, réessayez dans une minute');
    if (f && f.until > 0) failures.delete(ip);
    const validShape = typeof pin === 'string' && /^[\x21-\x7e]{1,128}$/.test(pin);
    const role = validShape ? await roleOf(pin) : 'viewer';
    if (role === 'viewer') {
      const n = (failures.get(ip)?.count ?? 0) + 1;
      failures.set(ip, { count: n, until: n >= 5 ? Date.now() + 60_000 : 0 });
      if (n >= 5) log(`trop de codes erronés depuis ${ip}`);
      throw new Error('code incorrect');
    }
    failures.delete(ip);
    c.role = role;
    return role;
  });
  const roleOf = async (pin: unknown): Promise<Role> => {
    if (!pinRequired) return 'admin';
    // Evaluate both roles so a valid administrator code does not take a shorter comparison path.
    const [admin, operator] = await Promise.all([
      credentialMatches(pin, credentials.admin), credentialMatches(pin, credentials.operator),
    ]);
    if (admin) return 'admin';
    if (operator) return 'operator';
    return 'viewer';
  };
  const deviceOf = (c: Client, key: unknown) => {
    const value = String(key);
    const d = [...o.hub.devices.values()].find((candidate) => candidate.publicId === value)
      ?? (c.role === 'admin' ? o.hub.get(value) : undefined);
    if (!d) throw new Error('appareil inconnu');
    if (!allowedInSandbox(d.spec)) {
      throw new Error('instance de démonstration : appareil physique indisponible');
    }
    return d;
  };
  const sessionOf = (c: Client, key: unknown) => {
    const s = deviceOf(c, key).session;
    if (!s) throw new Error("l'appareil n'est pas connecté");
    return s;
  };
  const needAdmin = (c: Client): void => { if (c.role !== 'admin') throw new Error('action réservée à l’administrateur'); };
  const needOperator = (c: Client): void => { if (c.role === 'viewer') throw new Error('action non autorisée pour ce rôle'); };
  const immutable = (): never => { throw new Error('mode lecture seule : modification interdite'); };
  const requireWritable = (session?: ReturnType<typeof sessionOf>): void => {
    if (o.readOnly || session?.model?.control === 'read-only') immutable();
  };
  const readOnlyCalls = new Set(['sync', 'readConfig', 'refreshLock', 'readSystem']);

  // ----------------------------------------------------------------- demo instance (sandbox)
  /** Refuses, on a demo instance, any device but its emulated DSPs and demo DSPs. */
  const sandboxed = (spec: SourceSpec, use: 'add' | 'probe'): void => {
    if (!sb) return;
    if (spec.kind === 'tcp') {
      const port = spec.port ?? DSP_TCP_PORT;
      if (!sb.endpoints.some((e) => e.host === spec.host && e.port === port)) throw new Error('instance de démonstration : seuls ses DSP émulés sont accessibles (Rechercher sur le réseau les affiche)');
      // an Ethernet module (and the emulator) takes one connection at a time: one device per address
      const key = sourceKey(spec);
      const busy = [...o.hub.devices.values()].some((d) => d.spec.kind === 'tcp' && d.spec.host === spec.host && (d.spec.port ?? DSP_TCP_PORT) === port && (use === 'probe' || d.key !== key));
      if (busy) throw new Error('cet appareil est déjà dans la liste des appareils mémorisés');
    } else if (spec.kind !== 'demo') {
      throw new Error('instance de démonstration : seuls ses DSP émulés et les DSP de démonstration sont accessibles');
    }
    const allowedDeviceCount = [...o.hub.devices.values()].filter((d) => allowedInSandbox(d.spec)).length;
    if (use === 'add' && !o.hub.get(sourceKey(spec)) && allowedDeviceCount >= sb.maxDevices) {
      throw new Error(`instance de démonstration : ${sb.maxDevices} appareils au plus`);
    }
  };
  /** On a demo instance, the devices are disconnected once nobody has had a screen open for a while. */
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const nobodyLeft = (): void => {
    if (!sb) return;
    if (clients.size > 0) {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      return;
    }
    if (idleTimer) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (clients.size > 0) return;
      for (const d of o.hub.devices.values()) if (d.state !== 'idle') void o.hub.disconnect(d.key).catch(() => {});
    }, sb.idleDisconnectMs);
    idleTimer.unref();
  };
  /** The "network search" of a demo instance: its emulated DSPs, without touching the network. */
  const sandboxFound = (): FoundModule[] => (sb?.endpoints ?? []).map((e) => ({
    host: e.host, port: e.port === DSP_TCP_PORT ? undefined : e.port, name: e.name, mac: '', via: 'tcp',
  }));

  async function handle(c: Client, m: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw Object.assign(new Error('requête annulée'), { name: 'AbortError' });
    switch (m.t) {
      case 'hello': {
        const oldRole = c.role;
        await checkPin(c, c.ip, m.pin);
        if (c.role !== 'admin') c.debug.clear();
        if (oldRole === 'admin' && c.role !== 'admin') {
          for (const key of c.subs) {
            const snap = o.hub.get(key)?.snapshot() ?? null;
            if (snap) send(c, { t: 'snapshot', key: publicKey(key), snap: snapshotFor(c, snap) });
          }
      }
        c.name = String(m.name ?? '').slice(0, 40);
        // `urls`: where the other screens of the network open the app (QR code); none on a demo instance
        return {
          version: BRIDGE_VERSION, role: c.role, devices: devicesFor(c), pinRequired, sandbox: !!sb,
          readOnly: o.readOnly === true, urls: sb ? [] : lanUrls(o.port, o.host, !!o.tls, false),
        };
        }
      case 'devices': return devicesFor(c);
      case 'add': {
        needAdmin(c);
        if (o.readOnly) immutable();
        const spec = validateSource(m.spec);
        sandboxed(spec, 'add');
        const d = o.hub.add(spec, typeof m.label === 'string' ? m.label.slice(0, 60) : undefined);
        // proxy mode asked for a real DSP (not on a demo instance)
        if (m.proxy === true && !sb && spec.kind !== 'demo' && !d.proxy.on) d.proxy.set(true);
        return infoFor(c, d.info());
      }
      case 'remove': {
        needAdmin(c);
        if (o.readOnly) immutable();
        const d = deviceOf(c, m.key);
        await o.hub.remove(d.key);
        return true;
      }
      case 'rename': {
        needAdmin(c);
        if (o.readOnly) immutable();
        const d = deviceOf(c, m.key); d.label = String(m.label).slice(0, 60) || d.label;
        o.hub.emit('devices', o.hub.list());
        return true;
      }
      case 'connect': needOperator(c); o.hub.connect(deviceOf(c, m.key).key); return true;
      case 'disconnect': needOperator(c); await o.hub.disconnect(deviceOf(c, m.key).key); return true;
      case 'subscribe': {
        const d = deviceOf(c, m.key);
        const key = d.key;
        if (m.debug) needAdmin(c);
        c.subs.add(key);
        if (m.debug) c.debug.add(key); else c.debug.delete(key);
        return {
          info: infoFor(c, d.info()), snap: snapshotFor(c, d.snapshot()), leveler: o.levelers?.find(key)?.state() ?? null,
          proxy: proxyFor(c, d.proxy.state()),
        };
      }
      case 'unsubscribe': {
        const key = deviceOf(c, m.key).key;
        c.subs.delete(key); c.debug.delete(key); return true;
      }
      case 'action': {
        const d = deviceOf(c, m.key);
        const s = d.session;
        if (!s) throw new Error("l'appareil n'est pas connecté");
        requireWritable(s);
        if (!s.snap.model) throw new Error("l'appareil n'est pas prêt");
        const a = validateAction(s.snap.model, m.action);
        if (!canApply(c.role, a)) throw new Error('action non autorisée pour ce rôle');
        if (s.snap.status === 'locked') throw new Error("l'appareil est verrouillé");
        origin.set(d.key, { client: c.id, seq: Number(m.seq) || 0 });
        let p: Promise<void>;
        try { p = s.apply(a); } finally { origin.delete(d.key); }
        await p;
        return true;
      }
      case 'call': {
        const method = String(m.method);
        const s = sessionOf(c, m.key);
        if ((o.readOnly || s.model?.control === 'read-only') && !readOnlyCalls.has(method)) immutable();
        if (!canCall(c.role, method)) throw new Error('action non autorisée pour ce rôle');
        return await callSession(s, method, Array.isArray(m.args) ? m.args : []);
      }
      case 'leveler': {
        // automatic gain: anyone sees it, an operator switches it on and off or pauses it, the admin sets it up
        const d = deviceOf(c, m.key);
        const lv = o.levelers?.get(String(d.key));
        if (!lv) throw new Error('requête inconnue');
        if (o.readOnly && m.op !== 'state' && m.op !== 'history') immutable();
        if (m.op !== 'state' && m.op !== 'history' && d.session?.model?.control === 'read-only') {
          throw new Error('fonction indisponible pour cet appareil en lecture seule');
        }
        switch (m.op) {
          case 'state': return lv.state();
          case 'history': return lv.history(typeof m.value === 'number' ? m.value : undefined);
          case 'enable': needOperator(c); return lv.enable(m.value === true);
          case 'pause': needOperator(c); return lv.pause(m.value);
          case 'set': needAdmin(c); return lv.update(m.value);
          case 'target': needAdmin(c); return lv.takeTarget();
          case 'check': needAdmin(c); return await lv.checkMeter();
          default: throw new Error('requête inconnue');
        }
      }
      case 'proxy': {
        // proxy mode: anyone sees it, an operator reads the device again, the admin sets it up and goes back
        const d = deviceOf(c, m.key);
        switch (m.op) {
          case 'state': return d.proxy.state();
          case 'set':
            needAdmin(c);
            requireWritable(d.session ?? undefined);
            if (sb && m.value === true) throw new Error('instance de démonstration : mode proxy indisponible');
            return d.proxy.set(m.value === true);
          case 'rescan': needOperator(c); return await d.proxy.rescan();
          case 'reference': {
            needAdmin(c);
            requireWritable(d.session ?? undefined);
            return await d.proxy.takeReference();
          }
          case 'restore': needAdmin(c); requireWritable(d.session ?? undefined); return await d.proxy.restore();
          default: throw new Error('requête inconnue');
        }
      }
      case 'discover': needAdmin(c); return sb ? sandboxFound() : discover({ sweep: !!m.sweep });
      case 'ports': needAdmin(c); return sb ? { usb: [], serial: [] } : { usb: await listUsb(), serial: await listSerial() };
      case 'probe': {
        needAdmin(c);
        const max = validateProbeMax(m.max);
        const spec = validateSource(m.spec);
        sandboxed(spec, 'probe');
        const t = spec.kind === 'tcp' ? await tcpTransport(spec.host, spec.port) : spec.kind === 'usb' ? await usbTransport(spec.path) : spec.kind === 'serial' ? await serialTransport(spec.path, spec.baud) : null;
        if (!t) return [];
        try { return await probeIds(t, max, { signal }); } finally { await t.close(); }
      }
      case 'library.list': needAdmin(c); return o.library.list();
      case 'library.get': needAdmin(c); return o.library.get(String(m.id));
      case 'library.save': {
        needAdmin(c);
        if (o.readOnly) immutable();
        return o.library.save(m.entry as Parameters<Library['save']>[0]);
      }
      case 'library.remove': needAdmin(c); if (o.readOnly) immutable(); await o.library.remove(String(m.id)); return true;
      default: throw new Error('requête inconnue');
    }
  }

  // ----------------------------------------------------------------- HTTP
  const webRoot = o.webDir ? resolve(o.webDir) : null;
  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://x'); }
    catch { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('adresse invalide'); return; }
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, version: BRIDGE_VERSION, readOnly: o.readOnly === true,
        clients: clients.size, connections,
      }));
      return;
    }
    if (!webRoot) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end(t('interface web non compilée (npm run build)')); return; }
    let p: string;
    try { p = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ''); }
    catch { res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }); res.end('adresse invalide'); return; }
    let file = join(webRoot, p);
    if (!file.startsWith(webRoot + sep) && file !== webRoot) { res.writeHead(403); res.end(); return; }
    try {
      const st = await stat(file);
      if (st.isDirectory()) file = join(file, 'index.html');
    } catch { p = 'index.html'; file = join(webRoot, p); } // SPA fallback
    try {
      const body = await readFile(file);
      const type = MIME[extname(file)] ?? 'application/octet-stream';
      const cache = file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
      res.writeHead(200, { 'content-type': type, 'cache-control': cache });
      res.end(body);
    } catch { res.writeHead(404); res.end('introuvable'); }
  };
  const onRequest = guardedHttpHandler(handleRequest, log);
  const server = o.tls ? https.createServer({ cert: o.tls.cert, key: o.tls.key }, onRequest) : http.createServer(onRequest);

  const ownOrigins = (): string[] => {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : o.port;
    const host = o.host.includes(':') && !o.host.startsWith('[') ? `[${o.host}]` : o.host;
    const url = new URL(`${o.tls ? 'https' : 'http'}://${host}`);
    url.port = String(port);
    return [url.origin];
  };
  const ownHosts = (): string[] => ownOrigins().map((origin) => new URL(origin).host);

  const admission = new WebSocketAdmission();
  const wss = new WebSocketServer({
    server, path: '/ws', maxPayload: WS_RESOURCE_LIMITS.maxPayloadBytes,
    verifyClient: (info: { origin: string; req: http.IncomingMessage }) => {
      const ip = info.req.socket.remoteAddress ?? '?';
      const admitted = admission.allow(ip);
      const networkSandbox = publicSandbox && !isLoopbackHost(o.host);
      const ok = networkSandbox
        ? sameOriginHost(info.req.headers.host, info.origin || undefined, o.tls ? 'https:' : 'http:')
        : hostAllowed(info.req.headers.host, ownHosts()) && originAllowed(
          info.origin || undefined,
          ownOrigins(),
          o.allowOrigins,
          isLoopbackHost(o.host),
        );
      if (!ok) log(`connexion refusée depuis l'origine ${info.origin}`);
      if (!admitted) log(`connexion WebSocket limitée depuis ${ip}`);
      return ok && admitted;
    },
  });
  // ws mirrors HTTP-listener errors on the WebSocketServer. Handle that mirror so it cannot throw
  // before the startup promise receives EADDRINUSE/EACCES from the underlying server.
  wss.on('error', (error) => log(t('WebSocket : {0}', (error as Error).message)));
  // A ping every 30 s: a screen gone without closing its connection (a phone out of reach) is
  // dropped after a minute, and reverse proxies that close quiet connections keep this one open.
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) { ws.terminate(); continue; }
      alive.delete(ws);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(heartbeat);
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    for (const state of snapTimers.values()) if (state.timer) clearTimeout(state.timer);
    snapTimers.clear();
    for (const remove of listenerCleanup.splice(0)) remove();
    if (sandboxQuota) o.library.clearQuota(sandboxQuota);
    if (o.readOnly) {
      for (const [proxy, wasSuspended] of suspendedProxies) proxy.setSuspended(wasSuspended);
      if (!levelersWereReadOnly) o.levelers?.setReadOnly(false);
    }
  };
  server.on('close', cleanup);

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress ?? '?';
    const c: Client = {
      id: nextId++, ip, ws, role: pinRequired ? 'viewer' : 'admin',
      name: '', subs: new Set(), debug: new Set(), queuedMessages: 0, queuedBytes: 0, closed: false,
      operations: new Set(), telemetry: new Map(), telemetryBytes: 0, telemetryTimer: null,
    };
    admission.opened(ip);
    clients.set(c.id, c);
    connections++;
    nobodyLeft();
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('error', (error) => {
      log(t('WebSocket client : {0}', (error as Error).message));
      try { ws.terminate(); } catch { /* already closed */ }
    });
    log(`client ${c.id} connecté (${req.socket.remoteAddress})`);
    let messages: Promise<void> = Promise.resolve();
    ws.on('message', (raw: RawData) => {
      const bytes = Array.isArray(raw) ? raw.reduce((sum, part) => sum + part.byteLength, 0) : raw.byteLength;
      if (c.closed || c.queuedMessages + 1 > WS_RESOURCE_LIMITS.queuedMessages || c.queuedBytes + bytes > WS_RESOURCE_LIMITS.queuedBytes) {
        stopClient(c);
        return;
      }
      c.queuedMessages++;
      c.queuedBytes += bytes;
      const processMessage = async (): Promise<void> => {
        try {
          if (c.closed) return;
          let parsed: unknown;
          try { parsed = JSON.parse(String(raw)); } catch { return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          const m = parsed as Record<string, unknown>;
          const rid = m.rid;
          const operation = new AbortController();
          c.operations.add(operation);
          try {
            const value = await handle(c, m, operation.signal);
            if (rid !== undefined) send(c, { t: 'result', rid, ok: true, value });
          } catch (error) {
            if (rid !== undefined) send(c, { t: 'result', rid, ok: false, error: (error as Error).message });
          } finally { c.operations.delete(operation); }
        } finally {
          c.queuedMessages = Math.max(0, c.queuedMessages - 1);
          c.queuedBytes = Math.max(0, c.queuedBytes - bytes);
        }
      };
      messages = messages.then(processMessage, processMessage);
    });
    ws.on('close', () => {
      const wasOpen = clients.delete(c.id);
      if (wasOpen) admission.closed(c.ip);
      c.closed = true;
      for (const operation of c.operations) operation.abort();
      c.operations.clear();
      c.telemetry.clear();
      c.telemetryBytes = 0;
      if (c.telemetryTimer) clearTimeout(c.telemetryTimer);
      c.telemetryTimer = null;
      log(`client ${c.id} parti`);
      nobodyLeft();
    });
    send(c, {
      t: 'welcome', id: c.id, version: BRIDGE_VERSION,
      pinRequired, readOnly: o.readOnly === true,
    });
  });

  return new Promise((res, rej) => {
    const failed = (error: Error): void => {
      cleanup();
      // The WebSocket server is already attached, even though the TCP listener never opened.
      // Close it explicitly so a busy port cannot leave a heartbeat or server handle behind.
      try { wss.close(() => {}); } catch { /* the TCP server never reached listening */ }
      rej(error);
    };
    server.once('error', failed);
    try {
      server.listen(o.port, o.host, () => {
        server.off('error', failed);
        res(server);
      });
    } catch (error) {
      server.off('error', failed);
      failed(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
