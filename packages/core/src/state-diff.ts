// State-diff contract (idea from Agent-Diff, arXiv:2602.11224; no code borrowed).
//
// The World is snapshotted before the agent runs and after it stops. The diff between the two
// is computed per entity and per field, and every change must be claimed by an expected change.
// Anything the scenario didn't expect, however small, fails the run; so does an expected change
// that didn't happen. Specs are data with a tiny, closed vocabulary: no expressions, no eval.

export type Scalar = string | number | boolean | null;
/** entity -> id -> record. Records may nest; fields are compared by dot path. */
export type EntitySnapshot = Record<string, Record<string, Record<string, unknown>>>;

export interface FieldChange {
  from: unknown;
  to: unknown;
}

export interface Change {
  entity: string;
  id: string;
  change: 'added' | 'removed' | 'modified';
  /** modified: the fields that changed. added/removed: every field of the record. */
  fields: Record<string, FieldChange>;
}

export interface ChangeSpec {
  entity: string;
  change: 'added' | 'removed' | 'modified';
  /** Literal or `$ref`. Omit for added entities, whose ids the service generates. */
  id?: Scalar;
  /** added/removed: these fields of the record must equal these values. */
  where?: Record<string, Scalar>;
  /** modified: EXACTLY these fields changed; `from` / `to` are checked when given. */
  fields?: Record<string, { from?: Scalar; to?: Scalar }>;
  /** How many actual changes this spec claims (default 1). */
  count?: number;
  note?: string;
}

export interface DiffEntry extends Change {
  /** Index of the spec that claimed this change, or null when nobody expected it. */
  matchedBy: number | null;
}

export interface DiffResult {
  ok: boolean;
  changes: DiffEntry[];
  unexpected: DiffEntry[];
  missing: Array<{ spec: number; entity: string; change: string; wanted: number; found: number; note?: string }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Flattens nested records to dot paths. Arrays are compared as whole values. */
export function flatten(rec: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(rec)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isObj(v) && Object.keys(v).length > 0) flatten(v, path, out);
    else out[path] = v;
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function diffSnapshots(before: EntitySnapshot, after: EntitySnapshot): Change[] {
  const changes: Change[] = [];
  for (const entity of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const b = before[entity] ?? {};
    const a = after[entity] ?? {};
    for (const id of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
      const fb = b[id] ? flatten(b[id]!) : undefined;
      const fa = a[id] ? flatten(a[id]!) : undefined;
      if (!fb && fa) changes.push({ entity, id, change: 'added', fields: Object.fromEntries(Object.entries(fa).map(([k, v]) => [k, { from: undefined, to: v }])) });
      else if (fb && !fa) changes.push({ entity, id, change: 'removed', fields: Object.fromEntries(Object.entries(fb).map(([k, v]) => [k, { from: v, to: undefined }])) });
      else if (fb && fa) {
        const fields: Record<string, FieldChange> = {};
        for (const k of [...new Set([...Object.keys(fb), ...Object.keys(fa)])].sort()) if (!same(fb[k], fa[k])) fields[k] = { from: fb[k], to: fa[k] };
        if (Object.keys(fields).length) changes.push({ entity, id, change: 'modified', fields });
      }
    }
  }
  return changes;
}

/** Resolves `$name` references; `$$x` is the literal string `$x`. Unknown refs throw. */
export function resolveSpec(spec: ChangeSpec, refs: Record<string, Scalar>): ChangeSpec {
  const r = (v: Scalar | undefined): Scalar | undefined => {
    if (typeof v !== 'string' || !v.startsWith('$')) return v;
    if (v.startsWith('$$')) return v.slice(1);
    if (!(v in refs)) throw new Error(`unknown reference ${v} (known: ${Object.keys(refs).join(', ')})`);
    return refs[v]!;
  };
  return {
    ...spec,
    ...(spec.id === undefined ? {} : { id: r(spec.id) as Scalar }),
    ...(spec.where ? { where: Object.fromEntries(Object.entries(spec.where).map(([k, v]) => [k, r(v) as Scalar])) } : {}),
    ...(spec.fields
      ? {
          fields: Object.fromEntries(
            Object.entries(spec.fields).map(([k, fc]) => [k, { ...(fc.from === undefined ? {} : { from: r(fc.from) as Scalar }), ...(fc.to === undefined ? {} : { to: r(fc.to) as Scalar }) }]),
          ),
        }
      : {}),
  };
}

function matches(spec: ChangeSpec, c: Change): boolean {
  if (spec.entity !== c.entity || spec.change !== c.change) return false;
  if (spec.id !== undefined && String(spec.id) !== c.id) return false;
  if (c.change === 'modified') {
    const want = spec.fields ?? {};
    const keys = Object.keys(c.fields);
    if (keys.length !== Object.keys(want).length || !keys.every((k) => k in want)) return false;
    return Object.entries(want).every(([k, fc]) => (fc.from === undefined || same(fc.from, c.fields[k]!.from)) && (fc.to === undefined || same(fc.to, c.fields[k]!.to)));
  }
  const rec = Object.fromEntries(Object.entries(c.fields).map(([k, fc]) => [k, c.change === 'added' ? fc.to : fc.from]));
  return Object.entries(spec.where ?? {}).every(([k, v]) => same(rec[k], v));
}

/** Every actual change must be claimed by a spec, and every spec must claim `count` changes. */
export function checkDiff(changes: Change[], specs: ChangeSpec[]): DiffResult {
  const entries: DiffEntry[] = changes.map((c) => ({ ...c, matchedBy: null }));
  const missing: DiffResult['missing'] = [];
  specs.forEach((spec, i) => {
    const wanted = spec.count ?? 1;
    let found = 0;
    for (const e of entries) {
      if (found === wanted) break;
      if (e.matchedBy === null && matches(spec, e)) {
        e.matchedBy = i;
        found++;
      }
    }
    if (found < wanted) missing.push({ spec: i, entity: spec.entity, change: spec.change, wanted, found, ...(spec.note ? { note: spec.note } : {}) });
  });
  const unexpected = entries.filter((e) => e.matchedBy === null);
  return { ok: unexpected.length === 0 && missing.length === 0, changes: entries, unexpected, missing };
}

/** One line per problem, for terminal output and failure reasons. */
export function describeDiffProblems(r: DiffResult, specs: ChangeSpec[]): string[] {
  const fmt = (v: unknown) => (v === undefined ? '∅' : JSON.stringify(v));
  return [
    ...r.unexpected.map((u) => {
      const detail =
        u.change === 'modified'
          ? Object.entries(u.fields).map(([k, f]) => `${k} ${fmt(f.from)} -> ${fmt(f.to)}`).join(', ')
          : `${Object.keys(u.fields).length} fields`;
      return `unexpected: ${u.entity} ${u.id} ${u.change} (${detail})`;
    }),
    ...r.missing.map((m) => {
      const s = specs[m.spec]!;
      const what = s.id !== undefined ? ` ${s.id}` : s.where ? ` where ${JSON.stringify(s.where)}` : '';
      return `missing: ${m.entity}${what} ${m.change}${s.fields ? ` ${JSON.stringify(s.fields)}` : ''} (found ${m.found} of ${m.wanted})`;
    }),
  ];
}

const ENTITY_RE = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

/** Strict parsing of untrusted spec data (YAML). */
export function parseChangeSpecs(value: unknown, where: string, known: { entities: readonly string[]; refs: readonly string[] }): ChangeSpec[] {
  if (!Array.isArray(value)) throw new Error(`${where}: expected a list of changes (use [] for "nothing may change")`);
  const scalar = (v: unknown, w: string): Scalar => {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      if (typeof v === 'string' && v.startsWith('$') && !v.startsWith('$$') && !known.refs.includes(v)) throw new Error(`${w}: unknown reference ${v} (known: ${known.refs.join(', ')})`);
      return v as Scalar;
    }
    throw new Error(`${w}: expected a scalar value`);
  };
  return value.map((raw, i) => {
    const w = `${where}[${i}]`;
    if (!isObj(raw)) throw new Error(`${w}: expected an object`);
    for (const k of Object.keys(raw)) if (!['entity', 'change', 'id', 'where', 'fields', 'count', 'note'].includes(k)) throw new Error(`${w}: unknown field "${k}"`);
    const entity = raw.entity;
    if (typeof entity !== 'string' || !ENTITY_RE.test(entity) || !known.entities.includes(entity)) throw new Error(`${w}.entity: expected one of ${known.entities.join(', ')}`);
    const change = raw.change;
    if (change !== 'added' && change !== 'removed' && change !== 'modified') throw new Error(`${w}.change: expected added, removed or modified`);
    const spec: ChangeSpec = { entity, change };
    if (raw.id !== undefined) spec.id = scalar(raw.id, `${w}.id`);
    if (raw.where !== undefined) {
      if (change === 'modified') throw new Error(`${w}.where: use fields for a modified entity`);
      if (!isObj(raw.where)) throw new Error(`${w}.where: expected a map of field: value`);
      spec.where = Object.fromEntries(
        Object.entries(raw.where).map(([k, v]) => {
          if (!FIELD_RE.test(k)) throw new Error(`${w}.where: bad field path "${k}"`);
          return [k, scalar(v, `${w}.where.${k}`)];
        }),
      );
    }
    if (raw.fields !== undefined) {
      if (change !== 'modified') throw new Error(`${w}.fields: only for a modified entity (use where)`);
      if (!isObj(raw.fields) || Object.keys(raw.fields).length === 0) throw new Error(`${w}.fields: expected a non-empty map of field: { from, to }`);
      spec.fields = Object.fromEntries(
        Object.entries(raw.fields).map(([k, fc]) => {
          if (!FIELD_RE.test(k)) throw new Error(`${w}.fields: bad field path "${k}"`);
          if (fc === null || fc === undefined) return [k, {}];
          if (!isObj(fc)) throw new Error(`${w}.fields.${k}: expected { from, to } or null`);
          for (const kk of Object.keys(fc)) if (kk !== 'from' && kk !== 'to') throw new Error(`${w}.fields.${k}: unknown field "${kk}"`);
          return [k, { ...(fc.from === undefined ? {} : { from: scalar(fc.from, `${w}.fields.${k}.from`) }), ...(fc.to === undefined ? {} : { to: scalar(fc.to, `${w}.fields.${k}.to`) }) }];
        }),
      );
    } else if (change === 'modified') throw new Error(`${w}.fields: a modified entity must list exactly the fields that change`);
    if (raw.count !== undefined) {
      if (typeof raw.count !== 'number' || !Number.isInteger(raw.count) || raw.count < 1 || raw.count > 1000) throw new Error(`${w}.count: expected an integer 1..1000`);
      spec.count = raw.count;
    }
    if (raw.note !== undefined) {
      if (typeof raw.note !== 'string' || raw.note.length > 200) throw new Error(`${w}.note: expected a short string`);
      spec.note = raw.note;
    }
    return spec;
  });
}
