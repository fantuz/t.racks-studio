#!/usr/bin/env node
// t.racks Studio bridge: `node apps/bridge/src/main.ts [options]` (Node >= 22.18 runs the TypeScript
// sources directly). Serves the web app and drives the DSPs. Devices are added, connected and
// disconnected from the interface, never from the command line; the bridge remembers them in
// <data>/bridge.json and lists them, not connected, at the next start, except the devices in proxy
// mode that were connected when it stopped: those are connected again at once.

import { constants, existsSync } from 'node:fs';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, open, readFile, realpath, writeFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSource } from '@dsp-studio/protocol';
import { locale, pickLang, setLang, t, tm } from '@dsp-studio/i18n';
import { Hub, isPublicDeviceId, type SavedDevice } from './hub.ts';
import { Levelers } from './leveler.ts';
import { Library } from './library.ts';
import { lanUrls } from './net.ts';
import {
  BRIDGE_VERSION, isLoopbackHost, isWildcardHost, publicSandboxCapability, sandboxOf, startServer,
  type PublicSandboxCapability,
} from './server.ts';

export const PUBLIC_SANDBOX_ENV = 'DSP_STUDIO_PUBLIC_SANDBOX_TOKEN';
export const PUBLIC_SANDBOX_MARKER = '.public-sandbox-capability';

// messages in the language of the system (LANG=de_DE.UTF-8...), English by default
setLang(pickLang([process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG, Intl.DateTimeFormat().resolvedOptions().locale]));

const help = (): string => t(`t.racks Studio {0} : interface web pour les t.racks DSP 206 et DSP 408

Utilisation : npm start -- [options]   (ou node apps/bridge/src/main.ts [options])

Les DSP s’ajoutent et se connectent depuis l’interface ; le pont les mémorise.

Options :
  --port n                    port HTTP (8080 par défaut, ou variable PORT)
  --host adresse              adresse d’écoute (127.0.0.1 par défaut : cet ordinateur seulement)
  --pin code                  code administrateur local (sinon tout le monde est administrateur) ;
                              pour le réseau, utiliser DSP_STUDIO_PIN
  --operator-pin code         code opérateur local : volumes, mutes et rappel de presets ;
                              pour le réseau, utiliser DSP_STUDIO_OPERATOR_PIN
  --data dossier              appareils mémorisés et bibliothèque (~/.dsp-studio par défaut,
                              ou variable DSP_STUDIO_DATA)
  --web dossier               interface web compilée (apps/web/dist par défaut)
  --cert fichier --key fichier
                              HTTPS (application installable, USB et série du navigateur)
  --allow-origin url          autorise une origine HTTPS exacte hébergée ailleurs (répétable)
  --read-only                 bloque toute modification, même pour l’administrateur,
                              ou variable DSP_STUDIO_READ_ONLY=1
  --sandbox                   instance de démonstration ouverte à tous : seuls les appareils
                              mémorisés au démarrage et les DSP de démo sont accessibles,
                              ou variable DSP_STUDIO_SANDBOX=1
  --quiet                     moins de messages
  -h, --help                  cette aide`, BRIDGE_VERSION);

interface Args {
  port: number; host: string; web: string | null; data: string; pin?: string; operatorPin?: string;
  cert?: string; key?: string; allowOrigins: string[]; quiet: boolean;
  /** demo instance open to anyone (see Sandbox in server.ts) */
  sandbox: boolean;
  /** server-wide immutable mode; device and library writes are rejected */
  readOnly: boolean;
}

function fail(msg: string): never {
  console.error(t('Erreur : {0}\n(npm start -- --help pour l’aide)', msg));
  process.exit(2);
}

/** A startup failure is reported before the process exits; no existing listener is replaced. */
export function listenerFailureMessage(error: NodeJS.ErrnoException, port: number): string | null {
  if (error.code === 'EADDRINUSE') {
    return t("le pont n’a pas démarré : le port {0} est déjà utilisé ; aucun remplacement n’a été tenté (essayez --port 8081)", port);
  }
  if (error.code === 'EACCES') {
    return t('le port {0} demande des droits supplémentaires (voir docs/raspberry-pi.md)', port);
  }
  return null;
}

export function parseArgs(argv: string[], publicSandboxRequested = false): Args {
  const here = dirname(fileURLToPath(import.meta.url));
  const defWeb = resolve(here, '../../web/dist');
  const a: Args = {
    port: Number(process.env.PORT) || 8080, host: '127.0.0.1', web: existsSync(defWeb) ? defWeb : null,
    data: process.env.DSP_STUDIO_DATA || join(os.homedir(), '.dsp-studio'), allowOrigins: [], quiet: false,
    pin: process.env.DSP_STUDIO_PIN || undefined, operatorPin: process.env.DSP_STUDIO_OPERATOR_PIN || undefined,
    sandbox: /^(1|true|yes|on)$/i.test(process.env.DSP_STUDIO_SANDBOX ?? ''),
    readOnly: /^(1|true|yes|on)$/i.test(process.env.DSP_STUDIO_READ_ONLY ?? ''),
  };
  let pinInArgv = false;
  let operatorPinInArgv = false;
  const value = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) fail(t('{0} attend une valeur', name));
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    switch (k) {
      case '-h': case '--help': console.log(help()); process.exit(0);
      // falls through (process.exit never returns)
      case '--port': a.port = Number(value(i, k)); i++; if (!(Number.isInteger(a.port) && a.port > 0 && a.port < 65536)) fail(t('port invalide')); break;
      case '--host': a.host = value(i, k); i++; break;
      case '--web': a.web = resolve(value(i, k)); i++; break;
      case '--data': a.data = resolve(value(i, k)); i++; break;
      case '--pin': pinInArgv = true; a.pin = value(i, k); i++; break;
      case '--operator-pin': operatorPinInArgv = true; a.operatorPin = value(i, k); i++; break;
      case '--cert': a.cert = value(i, k); i++; break;
      case '--key': a.key = value(i, k); i++; break;
      case '--allow-origin': a.allowOrigins.push(value(i, k).replace(/\/+$/, '')); i++; break;
      case '--read-only': a.readOnly = true; break;
      case '--quiet': a.quiet = true; break;
      case '--sandbox': a.sandbox = true; break;
      case '--demo': case '--tcp': case '--usb': case '--serial':
        fail(t('{0} n’existe plus : les DSP s’ajoutent et se connectent depuis l’interface (Connexion).', k));
      // falls through
      default: fail(t('option inconnue « {0} »', k));
    }
  }
  if ((a.cert && !a.key) || (!a.cert && a.key)) fail(t('--cert et --key vont ensemble'));
  if (a.pin && a.operatorPin && a.pin === a.operatorPin) fail(t('les codes administrateur et opérateur doivent être différents'));
  for (const origin of a.allowOrigins) {
    if (origin === '*') fail(t('--allow-origin * est interdit'));
    try {
      const u = new URL(origin);
      if (!/^https?:$/.test(u.protocol) || u.origin !== origin || u.username || u.password) throw new Error();
    } catch { fail(t('origine autorisée invalide : {0}', origin)); }
  }
  const publicSandbox = a.sandbox && publicSandboxRequested;
  if (isWildcardHost(a.host) && !publicSandbox) fail(t('une adresse d’écoute générique est interdite ; choisissez une adresse précise'));
  if (!isLoopbackHost(a.host) && !publicSandbox) {
    const strong = (p: string | undefined): boolean => !!p && /^[\x21-\x7e]{12,128}$/.test(p);
    if (pinInArgv || operatorPinInArgv) {
      fail(t('les codes d’une écoute réseau doivent venir des variables d’environnement, pas de la ligne de commande'));
    }
    if (!a.cert || !a.key) fail(t('une écoute réseau exige --cert et --key'));
    if (!strong(a.pin) || !strong(a.operatorPin)) {
      fail(t('une écoute réseau exige deux codes distincts de 12 caractères ou plus'));
    }
    if (a.allowOrigins.some((origin) => !origin.startsWith('https://'))) {
      fail(t('une écoute réseau HTTPS n’accepte que des origines HTTPS'));
    }
  }
  return a;
}

interface PublicSandboxMarker { version: 1; data: string; tokenHash: string }
interface PrivateDirectory {
  exact: string;
  dev: number;
  ino: number;
  birthtimeMs: number;
  handle: Awaited<ReturnType<typeof open>> | null;
}

const comparablePath = (path: string): string => {
  const plain = path.replace(/^\\\\\?\\/, '');
  return process.platform === 'win32' ? plain.toLowerCase() : plain;
};

async function privateDataDirectory(data: string): Promise<PrivateDirectory> {
  const exact = resolve(data);
  const st = await lstat(exact);
  const wrongOwner = typeof process.getuid === 'function' && st.uid !== process.getuid();
  if (!st.isDirectory() || st.isSymbolicLink() || wrongOwner || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) {
    throw new Error('dossier de démonstration publique non privé');
  }
  const canonical = await realpath(exact);
  if (comparablePath(canonical) !== comparablePath(exact)) throw new Error('dossier de démonstration publique non canonique');
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(exact, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    const opened = await handle.stat();
    if (!opened.isDirectory() || opened.dev !== st.dev || opened.ino !== st.ino
        || (st.birthtimeMs > 0 && opened.birthtimeMs !== st.birthtimeMs)) {
      throw new Error('dossier de démonstration publique remplacé');
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    // Windows does not consistently allow a directory to be opened as a file
    // handle. The path is still checked before and immediately before minting.
    if (process.platform !== 'win32') throw error;
    handle = null;
  }
  return { exact, dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs, handle };
}

async function recheckPrivateDataDirectory(directory: PrivateDirectory): Promise<void> {
  const [pathStat, canonical] = await Promise.all([lstat(directory.exact), realpath(directory.exact)]);
  if (!pathStat.isDirectory() || pathStat.isSymbolicLink()
      || pathStat.dev !== directory.dev || pathStat.ino !== directory.ino
      || (directory.birthtimeMs > 0 && pathStat.birthtimeMs !== directory.birthtimeMs)
      || comparablePath(canonical) !== comparablePath(directory.exact)) {
    throw new Error('dossier de démonstration publique remplacé');
  }
  if (directory.handle) {
    const opened = await directory.handle.stat();
    if (!opened.isDirectory() || opened.dev !== pathStat.dev || opened.ino !== pathStat.ino
        || (pathStat.birthtimeMs > 0 && opened.birthtimeMs !== pathStat.birthtimeMs)) {
      throw new Error('dossier de démonstration publique remplacé');
    }
  }
}

/** Consume the one-use marker made by deploy/demo before any saved state is opened. */
export async function consumePublicSandbox(
  data: string,
  sandbox: boolean,
  token: string | undefined,
  hooks: { beforeMint?: () => Promise<void> } = {},
): Promise<PublicSandboxCapability | undefined> {
  if (!token) return undefined;
  const marker = join(resolve(data), PUBLIC_SANDBOX_MARKER);
  const claim = `${marker}.claim-${process.pid}-${randomUUID()}`;
  let claimed = false;
  let deleted = false;
  let directory: PrivateDirectory | null = null;
  try {
    if (!sandbox || !/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token, 'base64url').length !== 32) {
      throw new Error('capacité de démonstration publique invalide');
    }
    directory = await privateDataDirectory(data);
    const canonical = directory.exact;
    await recheckPrivateDataDirectory(directory);
    await rename(marker, claim);
    claimed = true;
    const pathStat = await lstat(claim);
    if (pathStat.isSymbolicLink()) throw new Error('marqueur de démonstration publique non privé');
    const handle = await open(claim, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      const contents = await handle.readFile('utf8');
      const wrongOwner = typeof process.getuid === 'function' && st.uid !== process.getuid();
      if (!st.isFile() || st.nlink !== 1 || st.dev !== pathStat.dev || st.ino !== pathStat.ino || st.size > 2048 || wrongOwner || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) {
        throw new Error('marqueur de démonstration publique non privé');
      }
      const parsed = JSON.parse(contents) as Partial<PublicSandboxMarker>;
      const digest = createHash('sha256').update(token).digest();
      const expected = typeof parsed.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(parsed.tokenHash)
        ? Buffer.from(parsed.tokenHash, 'hex') : Buffer.alloc(0);
      if (parsed.version !== 1 || parsed.data !== canonical || expected.length !== digest.length || !timingSafeEqual(expected, digest)) {
        throw new Error('capacité de démonstration publique invalide');
      }
      // Recheck the claimed path immediately before deleting it. Keeping the
      // handle open makes a path replacement detectable by inode on POSIX and
      // by the path/handle identity comparison on Windows.
      const beforeDelete = await lstat(claim);
      if (beforeDelete.dev !== st.dev || beforeDelete.ino !== st.ino || !beforeDelete.isFile() || beforeDelete.isSymbolicLink()) {
        throw new Error('marqueur de démonstration publique remplacé');
      }
      // Mint only after the claimed inode is gone. A failed deletion is a hard
      // failure and the original marker is already unavailable for replay.
      await unlink(claim);
      deleted = true;
      if (process.platform !== 'win32' && (await handle.stat()).nlink !== 0) {
        throw new Error('marqueur de démonstration publique encore lié');
      }
      await hooks.beforeMint?.();
      // The marker is gone, but authority is not minted until the still-open
      // directory is proven to be the same canonical private directory.
      await recheckPrivateDataDirectory(directory);
      return publicSandboxCapability();
    } finally { await handle.close(); }
  } catch (error) {
    if (!claimed && (error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('marqueur de démonstration publique absent');
    throw error;
  } finally {
    if (claimed && !deleted) await unlink(claim).catch(() => {});
    await directory?.handle?.close().catch(() => {});
  }
}

interface Saved { devices: SavedDevice[] }

const isReference = (r: unknown): r is NonNullable<SavedDevice['reference']> => {
  const x = r as Record<string, unknown> | null;
  return !!x && typeof x.id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(x.id) && typeof x.name === 'string' && typeof x.savedAt === 'string';
};

export async function loadSaved(file: string): Promise<Saved> {
  try {
    const j = JSON.parse(await readFile(file, 'utf8')) as { devices?: Partial<SavedDevice>[] };
    const devices: Saved['devices'] = [];
    for (const d of Array.isArray(j.devices) ? j.devices : []) {
      try {
        devices.push({
          spec: validateSource(d?.spec), label: typeof d?.label === 'string' ? d.label : undefined,
          publicId: isPublicDeviceId(d?.publicId) ? d.publicId : undefined,
          proxy: d?.proxy === true, wanted: d?.wanted === true, reference: isReference(d?.reference) ? d.reference : null,
        });
      } catch { /* skip */ }
    }
    return { devices };
  } catch { return { devices: [] }; }
}

const STATE_TEXT: Record<string, string> = {
  idle: 'non connecté', connecting: 'connexion…', online: 'en ligne', offline: 'hors ligne', locked: 'verrouillé',
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const publicSandboxToken = process.env[PUBLIC_SANDBOX_ENV];
  delete process.env[PUBLIC_SANDBOX_ENV];
  const args = parseArgs(argv, !!publicSandboxToken);
  const publicSandbox = await consumePublicSandbox(args.data, args.sandbox, publicSandboxToken);
  const hasAccessCodes = !!(args.pin || args.operatorPin);
  // Do not leave inherited access codes available to subprocesses started later in this process.
  delete process.env.DSP_STUDIO_PIN;
  delete process.env.DSP_STUDIO_OPERATOR_PIN;
  const log = (m: string): void => { if (!args.quiet) console.log(`[${new Date().toLocaleTimeString(locale())}] ${tm(m)}`); };
  const library = new Library(join(args.data, 'library'), { readOnly: args.readOnly });
  await library.init();
  const stateFile = join(args.data, 'bridge.json');
  const hub = new Hub({ library });

  // the remembered devices are listed, not connected: connections are opened from the interface
  // (devices in proxy mode connected when the bridge stopped are connected again below)
  const saved = await loadSaved(stateFile);
  for (const d of saved.devices) hub.add(d.spec, d.label, false, d);
  if (args.readOnly) for (const d of hub.devices.values()) d.proxy.setSuspended(true);
  // a demo instance only reaches the devices it was given at start (its emulated DSPs)
  const sandbox = args.sandbox ? sandboxOf(saved.devices) : undefined;
  // automatic gain of each device, running even with no screen open
  const levelers = new Levelers(hub, join(args.data, 'leveler.json'), log);
  levelers.setReadOnly(args.readOnly);
  await levelers.init();

  let lastSaved = JSON.stringify(saved.devices);
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const persistNow = async (): Promise<void> => {
    if (args.readOnly) return;
    const devices = hub.saved();
    const text = JSON.stringify(devices);
    if (text === lastSaved) return;
    try {
      await writeFile(stateFile + '.tmp', JSON.stringify({ devices }, null, 1));
      await rename(stateFile + '.tmp', stateFile);
      lastSaved = text;
    } catch (e) { log(t('impossible d’enregistrer {0} : {1}', stateFile, tm((e as Error).message))); }
  };
  const persist = (): void => {
    if (args.readOnly) return;
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      await persistNow();
    }, 500);
  };

  const tls = args.cert && args.key ? { cert: await readFile(args.cert), key: await readFile(args.key) } : undefined;
  const server = await startServer({
    port: args.port, host: args.host, webDir: args.web, library, hub, levelers, tls, allowOrigins: args.allowOrigins,
    pins: { admin: args.pin, operator: args.operatorPin }, sandbox, publicSandbox, readOnly: args.readOnly,
    onDevicesChanged: persist, log,
  }).catch((e: NodeJS.ErrnoException) => {
    const message = listenerFailureMessage(e, args.port);
    if (message) fail(message);
    throw e;
  });
  // startServer retains only per-start salted derivations.
  args.pin = undefined;
  args.operatorPin = undefined;
  // Persist legacy/malformed/duplicate public IDs only after the listener passed preflight.
  if (!args.readOnly && JSON.stringify(hub.saved()) !== lastSaved) await persistNow();

  const states = new Map<string, string>();
  hub.on('devices', (list: ReturnType<Hub['list']>) => {
    for (const d of list) {
      const st = t(STATE_TEXT[d.state] ?? d.state) + (d.error ? ` (${tm(d.error)})` : '');
      if (states.get(d.key) !== st) { states.set(d.key, st); log(`${d.label} : ${st}`); }
    }
  });

  console.log('\n' + t('t.racks Studio {0} prêt. Ouvrez l’interface sur :', BRIDGE_VERSION));
  for (const u of lanUrls(args.port, args.host, !!tls)) console.log(`  ${u}`);
  if (!args.web) console.log('  ' + t('(interface web non compilée : lancez « npm run build », l’API reste disponible)'));
  if (sandbox) console.log('  ' + t('Instance de démonstration : seuls les appareils mémorisés et les DSP de démo sont accessibles.'));
  else if (!hasAccessCodes) console.log('  ' + t('Accès local sans code ; aucune écoute réseau n’est active.'));
  if (args.readOnly) console.log('  ' + t('Mode lecture seule : toute modification est bloquée.'));
  console.log('  ' + t('Données : {0}', args.data));
  // proxy mode: the relay of an installed DSP picks up where it was (power cut, restart of the Pi)
  const relayed = sandbox || args.readOnly ? [] : [...hub.devices.values()].filter((d) => d.proxy.on && d.wanted);
  if (hub.devices.size === 0) console.log('  ' + t('Aucun appareil mémorisé : ajoutez-en depuis l’interface (Connexion).'));
  else {
    const rest = [...hub.devices.values()].filter((d) => !relayed.includes(d));
    if (rest.length) {
      console.log('  ' + t('Appareils mémorisés, à connecter depuis l’interface :'));
      for (const d of rest) console.log(`    ${tm(d.label)}`);
    }
    if (relayed.length) {
      console.log('  ' + t('Mode proxy, reconnectés tout de suite :'));
      for (const d of relayed) console.log(`    ${tm(d.label)}`);
    }
  }
  console.log('');
  for (const d of relayed) hub.connect(d.key);

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) process.exit(1);
    stopping = true;
    log(t('arrêt…'));
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    server.close();
    await hub.close();
    levelers.close();
    if (!args.readOnly) await levelers.flush();
    process.exit(0);
  };
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e: Error) => { console.error(e); process.exit(1); });
}
