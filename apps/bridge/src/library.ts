// Shared library on the bridge: presets, whole-unit backups and scenes, stored as JSON files so
// every phone / tablet / computer on the network sees the same library.

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ModelId } from '@dsp-studio/protocol';

export type LibraryKind = 'preset' | 'unit' | 'scene';
export interface LibraryEntry {
  id: string;
  kind: LibraryKind;
  model: ModelId;
  name: string;
  notes: string;
  tags: string[];
  savedAt: string;
  /** native file content (see protocol/files.ts) or a scene */
  data: unknown;
}
export type LibrarySummary = Omit<LibraryEntry, 'data'>;

const safeId = (id: string): string => {
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw new Error('identifiant invalide');
  return id;
};

export class Library {
  private readonly dir: string;
  private readonly readOnly: boolean;
  private maxEntries: number | null = null;
  private maxBytes: number | null = null;
  private quotaOwner: symbol | null = null;
  private mutations: Promise<void> = Promise.resolve();
  constructor(dir: string, options: { readOnly?: boolean } = {}) {
    this.dir = dir;
    this.readOnly = options.readOnly === true;
  }

  async init(): Promise<void> {
    if (!this.readOnly) await mkdir(this.dir, { recursive: true });
  }

  /** Apply a process-local atomic quota to every writer, including proxy references. */
  setQuota(maxEntries: number, maxBytes = maxEntries * 2_000_000): symbol {
    const owner = Symbol('library quota');
    this.quotaOwner = owner;
    this.maxEntries = Math.max(0, Math.floor(maxEntries));
    this.maxBytes = Math.max(0, Math.floor(maxBytes));
    return owner;
  }

  clearQuota(owner: symbol | null = null): void {
    this.mutations = this.mutations.then(() => {
      // A failed/closed server must not clear a newer server's quota lease.
      if (owner && this.quotaOwner !== owner) return;
      this.quotaOwner = null;
      this.maxEntries = null;
      this.maxBytes = null;
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation, operation);
    this.mutations = result.then(() => undefined, () => undefined);
    return result;
  }

  async list(): Promise<LibrarySummary[]> {
    const out: LibrarySummary[] = [];
    for (const f of await readdir(this.dir).catch(() => [] as string[])) {
      if (!f.endsWith('.json')) continue;
      try {
        const { data: _data, ...meta } = JSON.parse(await readFile(join(this.dir, f), 'utf8')) as LibraryEntry;
        out.push(meta);
      } catch { /* skip unreadable file */ }
    }
    return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async get(id: string): Promise<LibraryEntry> {
    return JSON.parse(await readFile(join(this.dir, safeId(id) + '.json'), 'utf8')) as LibraryEntry;
  }

  async save(e: Partial<LibraryEntry> & Pick<LibraryEntry, 'kind' | 'model' | 'name' | 'data'>): Promise<LibrarySummary> {
    if (this.readOnly) throw new Error('mode lecture seule : modification interdite');
    if (!['preset', 'unit', 'scene'].includes(e.kind)) throw new Error('type invalide');
    if (e.model !== 'dsp204' && e.model !== 'dsp206' && e.model !== 'dsp408') throw new Error('modèle invalide');
    const entry: LibraryEntry = {
      id: e.id ? safeId(e.id) : randomUUID(),
      kind: e.kind, model: e.model, name: String(e.name).slice(0, 80) || 'Sans nom',
      notes: String(e.notes ?? '').slice(0, 4000), tags: (e.tags ?? []).map(String).slice(0, 20),
      savedAt: new Date().toISOString(), data: e.data,
    };
    const text = JSON.stringify(entry);
    const bytes = Buffer.byteLength(text);
    if (bytes > 2_000_000) throw new Error('entrée trop grande');
    return this.mutate(async () => {
      const file = join(this.dir, entry.id + '.json');
      if (this.maxEntries !== null || this.maxBytes !== null) {
        const files = (await readdir(this.dir).catch(() => [] as string[])).filter((name) => name.endsWith('.json'));
        const exists = files.includes(entry.id + '.json');
        if (!exists && this.maxEntries !== null && files.length >= this.maxEntries) {
          throw new Error('bibliothèque pleine sur cette instance de démonstration');
        }
        if (this.maxBytes !== null) {
          let total = 0;
          for (const name of files) total += (await stat(join(this.dir, name)).catch(() => null))?.size ?? 0;
          const previous = exists ? (await stat(file).catch(() => null))?.size ?? 0 : 0;
          if (total - previous + bytes > this.maxBytes) {
            throw new Error('bibliothèque pleine sur cette instance de démonstration');
          }
        }
      }
      // written aside then renamed: a power cut never leaves a half-written entry
      const temporary = file + '.tmp';
      try {
        await writeFile(temporary, text);
        await rename(temporary, file);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      const { data: _data, ...meta } = entry;
      return meta;
    });
  }

  async remove(id: string): Promise<void> {
    if (this.readOnly) throw new Error('mode lecture seule : modification interdite');
    await this.mutate(() => rm(join(this.dir, safeId(id) + '.json'), { force: true }));
  }
}
