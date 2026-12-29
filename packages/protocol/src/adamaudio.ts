/**
 * Strict preview-only boundary for the versioned ADAM Controller golden fixture.
 *
 * This module deliberately imports no session, transport or command code.  It
 * accepts an already-parsed semantic object from the repository fixture; it is
 * not a general JSON or file importer.  The preview can be displayed and
 * compared, but cannot be applied to a DSP.  ADAM AES70/OCP.1 and the t.racks
 * management protocol remain unrelated.
 */

const FORMAT = 'adamaudio-controller/external-dsp-plan';
const ROOT_KEYS = [
  'format', 'schema', 'mode', 'producer', 'processor_profile', 'topology',
  'equipment', 'routes', 'ownership', 'input_stages', 'outputs',
  'downstream_stages', 'evidence', 'mapping', 'warning_codes',
  'source_digest', 'sha256',
] as const;

const WARNINGS = [
  'offline-only',
  'unrelated-management-protocols',
  'a7v-advanced-filters-unknown',
  'dsp204-capabilities-unverified',
  'legacy-sub8-manual-stage',
  'no-measurement',
] as const;

const ROUTES = [
  { input: 'left', output: 1, role: 'shared-left' },
  { input: 'right', output: 2, role: 'shared-right' },
] as const;

const OWNERSHIP = {
  main_high_pass: 'sub8-manual',
  sub_low_pass_primary: 'sub8-manual',
  main_room_eq: 'a7v',
  sub_room_eq: 'none',
  relative_delay: 'unknown',
  polarity: 'sub8-manual',
  trim: 'unknown',
  protection: 'none',
} as const;

const INPUT_IDENTITY = {
  gain_db: 0,
  gate: 'bypass',
  mute: false,
  high_pass: 'bypass',
  low_pass: 'bypass',
  graphic_eq: 'bypass',
  parametric_eq: [],
  polarity: 'normal',
  delay_ms: 0,
} as const;

const OUTPUTS = [
  { port: 1, source: 'left', role: 'shared-left', enabled: true, mute: false },
  { port: 2, source: 'right', role: 'shared-right', enabled: true, mute: false },
  { port: 3, source: 'none', role: 'disabled', enabled: false, mute: true },
  { port: 4, source: 'none', role: 'disabled', enabled: false, mute: true },
] as const;

const MAPPING = [
  { field: 'input-processing', status: 'exact', reason: 'identity-required' },
  { field: 'output-routing', status: 'exact', reason: 'fixed-template' },
  { field: 'crossover', status: 'omitted', reason: 'manual-sub8' },
  { field: 'room-eq', status: 'omitted', reason: 'manual-a7v' },
  { field: 'delay-trim', status: 'conflict', reason: 'downstream-state-unknown' },
] as const;

export class AdamExternalDspError extends Error {
  constructor() {
    super('invalid ADAM external-DSP preview');
    this.name = 'AdamExternalDspError';
  }
}

export interface AdamGoldenFixturePreview {
  format: typeof FORMAT;
  schema: 1;
  topology: 'transparent-front-end';
  processor: 'dsp204';
  apply: false;
  routes: { input: 'left' | 'right'; output: 1 | 2; role: 'shared-left' | 'shared-right' }[];
  subLowPassHz: number;
  satelliteHighPassHz: 85 | null;
  warnings: string[];
  checksum: string;
}

type Obj = Record<string, unknown>;

const fail = (): never => { throw new AdamExternalDspError(); };
const isObj = (value: unknown): value is Obj => value !== null && typeof value === 'object' && !Array.isArray(value);

function object(value: unknown, keys: readonly string[]): Obj {
  if (!isObj(value)) return fail();
  const found = Object.keys(value);
  if (found.length !== keys.length || !found.every((key) => keys.includes(key))) return fail();
  return value;
}

function stable(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) return fail();
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (!isObj(value)) return fail();
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
}

function exact(value: unknown, expected: unknown): void {
  if (stable(value) !== stable(expected)) fail();
}

function number(value: unknown, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0) || value < low || value > high) return fail();
  return value;
}

function hex(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) return fail();
  return value;
}

const isFloatPath = (path: string): boolean =>
  path === 'crossover_hz'
  || /^input_stages\.(gain_db|delay_ms)$/.test(path)
  || /^outputs\[\]\.(gain_db|delay_ms)$/.test(path)
  || /^outputs\[\]\.(high_pass|low_pass)\.frequency_hz$/.test(path)
  || /^outputs\[\]\.peq\[\]\.(frequency_hz|gain_db|q)$/.test(path)
  || /^downstream_stages\[\]\.value$/.test(path);

/** Python json.dumps(sort_keys=True, separators=(',', ':')) for this bounded ASCII schema. */
function canonical(value: unknown, path = ''): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) return fail();
    if (isFloatPath(path) && Number.isInteger(value)) return value.toFixed(1);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, `${path}[]`)).join(',')}]`;
  if (!isObj(value)) return fail();
  return `{${Object.keys(value).sort().map((key) => {
    const child = path ? `${path}.${key}` : key;
    return `${JSON.stringify(key)}:${canonical(value[key], child)}`;
  }).join(',')}}`;
}

async function sha256(value: unknown): Promise<string> {
  if (!globalThis.crypto?.subtle) return fail();
  const raw = new TextEncoder().encode(canonical(value));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', raw));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const UNKNOWN_STAGES = [
  { equipment: 'adam-sub8-legacy-analog', path: 'sub', stage: 'gain', state: 'unknown', value: null, unit: 'dB', bypass_available: false },
  { equipment: 'adam-sub8-legacy-analog', path: 'sub', stage: 'phase', state: 'unknown', value: null, unit: 'degrees', bypass_available: false },
  { equipment: 'adam-a7v-pair', path: 'mains', stage: 'advanced-eq', state: 'unknown', value: null, unit: 'none', bypass_available: false },
  { equipment: 'adam-a7v-pair', path: 'mains', stage: 'delay', state: 'unknown', value: null, unit: 'ms', bypass_available: false },
] as const;

/** Validate the already-parsed transparent golden fixture and return display-only data. */
export async function previewAdamGoldenFixtureObject(value: unknown): Promise<AdamGoldenFixturePreview> {
  const plan = object(value, ROOT_KEYS);
  if (plan.format !== FORMAT || plan.schema !== 1 || plan.mode !== 'offline-preview') fail();
  const producer = object(plan.producer, ['application', 'version']);
  if (producer.application !== 'ADAM Controller'
      || typeof producer.version !== 'string'
      || producer.version.length > 32
      || !/^[0-9A-Za-z]+(?:[.+-][0-9A-Za-z]+)*$/.test(producer.version)) fail();
  if (plan.processor_profile !== 'the-t-racks-dsp204-manual-v1'
      || plan.topology !== 'transparent-front-end') fail();
  exact(plan.equipment, { mains: 'adam-a7v', sub: 'adam-sub8-legacy-analog' });
  exact(plan.routes, ROUTES);
  exact(plan.ownership, OWNERSHIP);
  exact(plan.input_stages, INPUT_IDENTITY);

  const outputs = Array.isArray(plan.outputs) ? plan.outputs : fail();
  if (outputs.length !== OUTPUTS.length) fail();
  outputs.forEach((candidate, index) => {
    const output = object(candidate, [
      'port', 'source', 'role', 'enabled', 'high_pass', 'low_pass', 'peq',
      'gain_db', 'mute', 'compressor', 'limiter', 'polarity', 'delay_ms',
    ]);
    const expected = OUTPUTS[index];
    exact(
      output,
      {
        ...expected,
        high_pass: 'bypass', low_pass: 'bypass', peq: [], gain_db: 0,
        compressor: 'bypass', limiter: 'bypass', polarity: 'normal', delay_ms: 0,
      },
    );
  });

  const downstream = Array.isArray(plan.downstream_stages) ? plan.downstream_stages : fail();
  if (downstream.length !== 6) fail();
  const low = object(downstream[0], ['equipment', 'path', 'stage', 'state', 'value', 'unit', 'bypass_available']);
  if (low.equipment !== 'adam-sub8-legacy-analog' || low.path !== 'sub'
      || low.stage !== 'low-pass' || low.state !== 'manual' || low.unit !== 'Hz'
      || low.bypass_available !== false) fail();
  const subLowPassHz = number(low.value, 50, 150);
  const satellite = object(downstream[1], ['equipment', 'path', 'stage', 'state', 'value', 'unit', 'bypass_available']);
  if (satellite.equipment !== 'adam-sub8-legacy-analog' || satellite.path !== 'satellite'
      || satellite.stage !== 'high-pass' || satellite.unit !== 'Hz'
      || satellite.bypass_available !== true) fail();
  const flat = satellite.state === 'flat' && satellite.value === null;
  const at85 = satellite.state === '85-hz' && satellite.value === 85;
  if (!flat && !at85) fail();
  exact(downstream.slice(2), UNKNOWN_STAGES);

  exact(plan.evidence, {
    kind: 'simulation', a7v_advanced_filters: 'unknown',
    dsp204_snapshot: 'not-used', hardware: 'not-run',
  });
  exact(plan.mapping, MAPPING);
  exact(plan.warning_codes, WARNINGS);
  const sourceDigest = hex(plan.source_digest);
  const checksum = hex(plan.sha256);
  const source = {
    equipment: ['adam-a7v', 'adam-a7v', 'adam-sub8-legacy-analog'],
    topology: 'transparent-front-end', crossover_hz: subLowPassHz,
    main_filters: [], sub_filters: [],
  };
  if (await sha256(source) !== sourceDigest) fail();
  const body: Obj = { ...plan };
  delete body.sha256;
  if (await sha256(body) !== checksum) fail();

  return {
    format: FORMAT,
    schema: 1,
    topology: 'transparent-front-end',
    processor: 'dsp204',
    apply: false,
    routes: ROUTES.map((route) => ({ ...route })),
    subLowPassHz,
    satelliteHighPassHz: at85 ? 85 : null,
    warnings: [...WARNINGS],
    checksum,
  };
}
