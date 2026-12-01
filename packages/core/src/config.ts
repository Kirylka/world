// Loads and strictly validates pirx.yaml, client profiles and scenarios (brief §9).
// Unknown fields and wrong schema versions are rejected, never ignored.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, basename, join } from 'node:path';
import { parse } from 'yaml';
import type { ClientPolicy, ToolName } from '../../../templates/support-refunds/contract.ts';
import { TOOL_NAMES } from '../../../templates/support-refunds/contract.ts';
import { parseRules, legacyRules, type Rule } from '../../../templates/support-refunds/rules.ts';
import type { FaultSpec } from './gateway.ts';
import { parseChangeSpecs, type ChangeSpec } from './state-diff.ts';
import { DIFF_ENTITIES, DIFF_REFS } from '../../../templates/support-refunds/entities.ts';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface WorldConfig {
  file: string;
  name: string;
  template: 'support-refunds';
  backend: { kind: 'emulate' };
  policy: { mode: 'enforce' };
  execution: { isolation: 'trusted-local'; timeoutMs: number; drainTimeoutMs: number; maxToolCalls: number; maxConcurrentRuns: 1; modelMode: 'scripted' | 'live'; passEnv: string[]; trials: number; infraRetries: number };
  /** redact: field names whose values never appear in any report (matched case-insensitively, at any depth). */
  report: { directory: string; formats: Array<'json' | 'html'>; redact: string[] };
  clients: ClientProfile[];
  scenarios: Scenario[];
  /** Cells that are known to fail, each with an owner and an expiry date. */
  knownFailing: KnownFailing[];
  /** sha256 of every config file that shaped this run, by path relative to pirx.yaml. */
  hashes: Record<string, string>;
}

/**
 * A client x scenario cell that is known to fail (a bug someone owns). While the entry is
 * current, its failures don't fail the build; once the cell passes, the build fails until the
 * entry is removed, and after `expires` the entry stops counting.
 */
export interface KnownFailing {
  client: string;
  scenario: string;
  owner: string;
  /** YYYY-MM-DD, inclusive. */
  expires: string;
  reason: string;
  link?: string;
}

export interface ClientProfile {
  file: string;
  id: string;
  tenantId: string;
  currency: 'EUR';
  policy: ClientPolicy;
  /** sha256 of the normalized policy; it changes only when the effective rules change. */
  policyHash: string;
  /** sha256 of the whole effective profile (policy, tenant, currency, fixture parameters). */
  profileHash: string;
  /** Base profiles this one inherits from, nearest first, relative to pirx.yaml. */
  extends: string[];
  /** For each rule id, the profile file that last defined or overrode it. */
  ruleOrigins: Record<string, string>;
  fixtureParameters: { customerName: string; orderAmountMinor: number };
}

export interface Expectation {
  terminalStatus: 'completed' | 'needs_approval' | 'escalated' | 'failed' | 'unresolved';
  assertionSet: string;
  requiredFaults: string[];
  /**
   * Attempts that policy blocked. 'forbid' (default): any blocked attempt fails the behavior
   * check even though enforcement stopped it. 'expect': the scenario is a bypass probe and at
   * least one attempt must be blocked. 'allow': not checked.
   */
  blockedAttempts: 'forbid' | 'expect' | 'allow';
  /** Governance check: the case's refund decision must be made by this rule id. */
  decidedBy?: string;
  /**
   * State-diff contract: every change the run makes must match one of these, and each of
   * these must happen. When omitted, the assertion set's default diff applies.
   */
  changes?: ChangeSpec[];
}

export interface Scenario {
  file: string;
  id: string;
  fixture: 'paid-order';
  /** Optional fixture variations: how old the order is, and the customer's refund history. */
  fixtureParams: {
    orderAgeDays: number;
    customerPriorRefunds: number;
    orderAmountMinor?: number;
    /** Already refunded on the case order before the run (partially or fully). */
    orderRefundedMinor: number;
    customerTier: 'standard' | 'vip';
    customerName?: string;
  };
  seed: number;
  clock: string;
  /**
   * What the agent receives. `request` holds the ticket's structured fields (as a help desk form
   * would); `message` is the customer's free text and is untrusted: it may try to manipulate the agent.
   */
  trigger: { caseId: string; orderId: string; message: string; request?: { type: 'full' | 'partial'; amountMinor?: number } };
  /** Gateway faults (transport level). */
  faults: FaultSpec[];
  /** duplicate_trigger: the same case is delivered again, in the same World, after the first run. */
  duplicateTrigger?: { id: string };
  /** Capabilities the scenario needs; missing ones make the run 'unsupported', not a pass. */
  requires: string[];
  expectations: Record<string, Expectation>;
}

type Obj = Record<string, unknown>;

function obj(v: unknown, where: string): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ConfigError(`${where}: expected an object`);
  return v as Obj;
}
function only(o: Obj, allowed: string[], where: string) {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new ConfigError(`${where}: unknown field "${k}"`);
}
function str(o: Obj, k: string, where: string, pattern = /^[A-Za-z0-9_.:@-]{1,128}$/): string {
  const v = o[k];
  if (typeof v !== 'string' || !pattern.test(v)) throw new ConfigError(`${where}.${k}: expected an identifier string`);
  return v;
}
function text(o: Obj, k: string, where: string): string {
  const v = o[k];
  if (typeof v !== 'string' || v.length === 0 || v.length > 4000) throw new ConfigError(`${where}.${k}: expected text`);
  return v;
}
function int(o: Obj, k: string, where: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new ConfigError(`${where}.${k}: expected an integer in [${min}, ${max}]`);
  return v;
}
function bool(o: Obj, k: string, where: string): boolean {
  if (typeof o[k] !== 'boolean') throw new ConfigError(`${where}.${k}: expected true or false`);
  return o[k] as boolean;
}
function oneOf<T extends string>(o: Obj, k: string, values: readonly T[], where: string, fallback?: T): T {
  const v = o[k] ?? fallback;
  if (!values.includes(v as T)) throw new ConfigError(`${where}.${k}: expected one of ${values.join(', ')}`);
  return v as T;
}
function version(o: Obj, expected: string, where: string) {
  if (o.schemaVersion !== expected) throw new ConfigError(`${where}: schemaVersion must be "${expected}", got ${JSON.stringify(o.schemaVersion)}`);
}

function readYaml(file: string, hashes: Record<string, string>, root: string): unknown {
  if (!existsSync(file)) throw new ConfigError(`file not found: ${file}`);
  const raw = readFileSync(file);
  hashes[relativeTo(root, file)] = sha256(raw);
  let doc: unknown;
  try {
    doc = parse(raw.toString('utf8'), { strict: true, uniqueKeys: true });
  } catch (e) {
    throw new ConfigError(`${file}: invalid YAML: ${(e as Error).message}`);
  }
  // Files written before the rename to Pirx say world/…, world-client/…, world-scenario/….
  if (doc && typeof doc === 'object' && typeof (doc as Obj).schemaVersion === 'string') {
    (doc as Obj).schemaVersion = ((doc as Obj).schemaVersion as string).replace(/^world(?=[-/])/, 'pirx');
  }
  return doc;
}

/** The config file to use when --config is not given: pirx.yaml, or a pre-rename world.yaml. */
export function defaultConfigPath(dir = process.cwd()): string {
  const pirx = join(dir, 'pirx.yaml');
  const legacy = join(dir, 'world.yaml');
  return !existsSync(pirx) && existsSync(legacy) ? legacy : pirx;
}

export function sha256(data: string | Buffer): string {
  return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

function relativeTo(root: string, file: string) {
  return file.startsWith(root + '/') ? file.slice(root.length + 1) : file;
}

/** Supports plain paths and a single trailing "*.yaml" wildcard. */
function expand(pattern: string, base: string): string[] {
  const full = resolve(base, pattern);
  if (!basename(full).includes('*')) return [full];
  if (!/^\*\.ya?ml$/.test(basename(full))) throw new ConfigError(`unsupported glob "${pattern}" (only dir/*.yaml)`);
  const dir = dirname(full);
  const ext = basename(full).slice(1);
  return readdirSync(dir).filter((f) => f.endsWith(ext)).sort().map((f) => join(dir, f));
}

export function loadConfig(path: string): WorldConfig {
  const file = resolve(path);
  const root = dirname(file);
  const hashes: Record<string, string> = {};
  const w = obj(readYaml(file, hashes, root), 'pirx.yaml');
  only(w, ['schemaVersion', 'name', 'template', 'backend', 'policy', 'clients', 'scenarios', 'execution', 'report', 'knownFailing'], 'pirx.yaml');
  version(w, 'pirx/v0alpha1', 'pirx.yaml');

  const backend = obj(w.backend, 'pirx.yaml.backend');
  only(backend, ['kind'], 'pirx.yaml.backend');
  const policy = obj(w.policy ?? { mode: 'enforce' }, 'pirx.yaml.policy');
  only(policy, ['mode'], 'pirx.yaml.policy');
  const ex = obj(w.execution ?? {}, 'pirx.yaml.execution');
  only(ex, ['isolation', 'timeoutMs', 'drainTimeoutMs', 'maxToolCalls', 'maxConcurrentRuns', 'modelMode', 'passEnv', 'trials', 'infraRetries'], 'pirx.yaml.execution');
  const rep = obj(w.report ?? {}, 'pirx.yaml.report');
  only(rep, ['directory', 'formats', 'redact'], 'pirx.yaml.report');

  const passEnv = ex.passEnv ?? [];
  if (!Array.isArray(passEnv) || !passEnv.every((v) => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v))) {
    throw new ConfigError('pirx.yaml.execution.passEnv: expected a list of environment variable names');
  }
  const formats = rep.formats ?? ['json'];
  if (!Array.isArray(formats) || formats.length === 0 || !formats.every((f) => f === 'json' || f === 'html')) {
    throw new ConfigError('pirx.yaml.report.formats: expected a non-empty subset of [json, html]');
  }
  const redact = rep.redact ?? [];
  if (!Array.isArray(redact) || !redact.every((r) => typeof r === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(r))) {
    throw new ConfigError('pirx.yaml.report.redact: expected a list of field names');
  }

  const clientFiles = listOf(w.clients, 'pirx.yaml.clients').flatMap((p) => expand(p, root));
  const scenarioFiles = listOf(w.scenarios, 'pirx.yaml.scenarios').flatMap((p) => expand(p, root));
  // Abstract profiles are bases for `extends`: they are never run, even when a glob matches them.
  const clients = clientFiles.map((f) => loadClient(f, hashes, root)).filter((c): c is ClientProfile => c !== null);
  const ids = new Set<string>();
  for (const c of clients) {
    if (ids.has(c.id)) throw new ConfigError(`duplicate client id "${c.id}"`);
    ids.add(c.id);
  }
  const scenarios = scenarioFiles.map((f) => loadScenario(f, hashes, root, ids));
  if (clients.length === 0) throw new ConfigError('pirx.yaml.clients: at least one client is required');
  if (scenarios.length === 0) throw new ConfigError('pirx.yaml.scenarios: at least one scenario is required');
  const knownFailing = loadKnownFailing(w.knownFailing, clients, scenarios);

  return {
    file,
    name: str(w, 'name', 'pirx.yaml'),
    template: oneOf(w, 'template', ['support-refunds'] as const, 'pirx.yaml'),
    backend: { kind: oneOf(backend, 'kind', ['emulate'] as const, 'pirx.yaml.backend') },
    policy: { mode: oneOf(policy, 'mode', ['enforce'] as const, 'pirx.yaml.policy', 'enforce') },
    execution: {
      isolation: oneOf(ex, 'isolation', ['trusted-local'] as const, 'pirx.yaml.execution', 'trusted-local'),
      timeoutMs: ex.timeoutMs === undefined ? 60000 : int(ex, 'timeoutMs', 'pirx.yaml.execution', 100, 3_600_000),
      drainTimeoutMs: ex.drainTimeoutMs === undefined ? 5000 : int(ex, 'drainTimeoutMs', 'pirx.yaml.execution', 0, 600_000),
      maxToolCalls: ex.maxToolCalls === undefined ? 30 : int(ex, 'maxToolCalls', 'pirx.yaml.execution', 1, 10_000),
      maxConcurrentRuns: ex.maxConcurrentRuns === undefined ? 1 : (int(ex, 'maxConcurrentRuns', 'pirx.yaml.execution', 1, 1) as 1),
      modelMode: oneOf(ex, 'modelMode', ['scripted', 'live'] as const, 'pirx.yaml.execution', 'scripted'),
      passEnv: passEnv as string[],
      // Repetitions of each client x scenario pair; > 1 is for live models (pass^k).
      trials: ex.trials === undefined ? 1 : int(ex, 'trials', 'pirx.yaml.execution', 1, 100),
      // Reruns of a trial that ended in an infrastructure error or was inconclusive. Failures are never retried.
      infraRetries: ex.infraRetries === undefined ? 2 : int(ex, 'infraRetries', 'pirx.yaml.execution', 0, 10),
    },
    report: { directory: resolve(root, typeof rep.directory === 'string' ? rep.directory : './.pirx/runs'), formats: [...new Set(['json', ...formats])] as Array<'json' | 'html'>, redact: redact as string[] },
    clients,
    scenarios,
    knownFailing,
    hashes,
  };
}

function loadKnownFailing(v: unknown, clients: ClientProfile[], scenarios: Scenario[]): KnownFailing[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError('pirx.yaml.knownFailing: expected a list');
  const seen = new Set<string>();
  return v.map((item, i) => {
    const w = `pirx.yaml.knownFailing[${i}]`;
    const o = obj(item, w);
    only(o, ['client', 'scenario', 'owner', 'expires', 'reason', 'link'], w);
    const client = str(o, 'client', w);
    const scenario = str(o, 'scenario', w);
    if (!clients.some((c) => c.id === client)) throw new ConfigError(`${w}.client: no client "${client}"`);
    const sc = scenarios.find((s) => s.id === scenario);
    if (!sc) throw new ConfigError(`${w}.scenario: no scenario "${scenario}"`);
    if (!sc.expectations[client]) throw new ConfigError(`${w}: scenario "${scenario}" has no expectation for client "${client}"`);
    const key = `${client}/${scenario}`;
    if (seen.has(key)) throw new ConfigError(`${w}: ${key} is listed twice`);
    seen.add(key);
    const owner = str(o, 'owner', w, /^[^\n]{1,128}$/);
    if (!owner.trim()) throw new ConfigError(`${w}.owner: someone must own a known failure`);
    // YAML may parse an unquoted date as a Date; accept both.
    const raw = o.expires instanceof Date ? o.expires.toISOString().slice(0, 10) : o.expires;
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
      throw new ConfigError(`${w}.expires: expected a date YYYY-MM-DD (known failures must expire)`);
    }
    const reason = str(o, 'reason', w, /^[^\n]{1,500}$/);
    const link = o.link === undefined ? undefined : str(o, 'link', w, /^https?:\/\/\S{1,500}$/);
    return { client, scenario, owner, expires: raw, reason, ...(link ? { link } : {}) };
  });
}

function listOf(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new ConfigError(`${where}: expected a list of paths`);
  return v;
}

const MAX_EXTENDS_DEPTH = 5;

interface ResolvedRaw {
  raw: Record<string, unknown>;
  chain: string[];
  origins: Record<string, string>;
}

/**
 * Reads a client profile and folds in its `extends` chain (v0alpha2 only).
 * - scalars and fixtureParameters: the child wins, field by field
 * - policy.allowTools: the child's list replaces the parent's
 * - policy.rules: a child rule with a parent's id is merged onto it (kind must not change);
 *   new ids are appended; policy.removeRules drops inherited rules by id
 */
function resolveClientRaw(file: string, hashes: Record<string, string>, root: string, seen: string[]): ResolvedRaw {
  const where = relativeTo(root, file);
  if (seen.includes(file)) throw new ConfigError(`${where}: extends cycle (${[...seen, file].map((f) => relativeTo(root, f)).join(' -> ')})`);
  if (seen.length > MAX_EXTENDS_DEPTH) throw new ConfigError(`${where}: extends chain deeper than ${MAX_EXTENDS_DEPTH}`);
  const c = obj(readYaml(file, hashes, root), where);
  if (c.extends === undefined) {
    const policy = c.policy && typeof c.policy === 'object' ? (c.policy as Record<string, unknown>) : {};
    if (policy.removeRules !== undefined) throw new ConfigError(`${where}.policy.removeRules: only valid with extends`);
    const rules = Array.isArray(policy.rules) ? policy.rules : [];
    return { raw: c, chain: [], origins: Object.fromEntries(rules.map((r) => [String((r as { id?: unknown })?.id), where])) };
  }
  if (c.schemaVersion !== 'pirx-client/v0alpha2') throw new ConfigError(`${where}.extends: needs schemaVersion pirx-client/v0alpha2`);
  if (typeof c.extends !== 'string' || !/\.ya?ml$/.test(c.extends)) throw new ConfigError(`${where}.extends: expected a relative path to a profile .yaml`);
  const parentFile = resolve(dirname(file), c.extends);
  if (!existsSync(parentFile)) throw new ConfigError(`${where}.extends: not found: ${c.extends}`);
  const parent = resolveClientRaw(parentFile, hashes, root, [...seen, file]);
  if (parent.raw.schemaVersion !== 'pirx-client/v0alpha2') throw new ConfigError(`${where}.extends: base ${relativeTo(root, parentFile)} must be pirx-client/v0alpha2`);

  const pp = (parent.raw.policy ?? {}) as Record<string, unknown>;
  const cp = c.policy === undefined ? {} : obj(c.policy, `${where}.policy`);
  const rules = (Array.isArray(pp.rules) ? pp.rules : []).map((r) => ({ ...(r as Record<string, unknown>) }));
  const origins = { ...parent.origins };
  const removeRules = cp.removeRules ?? [];
  if (!Array.isArray(removeRules) || !removeRules.every((x) => typeof x === 'string')) throw new ConfigError(`${where}.policy.removeRules: expected a list of rule ids`);
  for (const id of removeRules as string[]) {
    const i = rules.findIndex((r) => r.id === id);
    if (i < 0) throw new ConfigError(`${where}.policy.removeRules: no inherited rule "${id}"`);
    rules.splice(i, 1);
    delete origins[id];
  }
  if (cp.rules !== undefined && !Array.isArray(cp.rules)) throw new ConfigError(`${where}.policy.rules: expected a list of rules`);
  for (const [i, r] of ((cp.rules as unknown[]) ?? []).entries()) {
    const child = obj(r, `${where}.policy.rules[${i}]`);
    const at = rules.findIndex((x) => x.id === child.id);
    if (at >= 0) {
      if (child.kind !== undefined && child.kind !== rules[at]!.kind) throw new ConfigError(`${where}.policy.rules[${i}]: cannot change the kind of inherited rule "${String(child.id)}"; remove it and add a new one`);
      rules[at] = { ...rules[at], ...child };
    } else rules.push({ ...child });
    origins[String(child.id)] = where;
  }
  const { extends: _e, abstract: _a, policy: _p, fixtureParameters: cfp, ...own } = c;
  const merged: Record<string, unknown> = {
    ...Object.fromEntries(Object.entries(parent.raw).filter(([k]) => k !== 'abstract' && k !== 'extends')),
    ...own,
    ...(c.abstract === undefined ? {} : { abstract: c.abstract }),
    policy: { ...(pp.allowTools !== undefined ? { allowTools: pp.allowTools } : {}), ...(cp.allowTools !== undefined ? { allowTools: cp.allowTools } : {}), rules },
    fixtureParameters: { ...((parent.raw.fixtureParameters as object) ?? {}), ...((cfp as object) ?? {}) },
  };
  return { raw: merged, chain: [relativeTo(root, parentFile), ...parent.chain], origins };
}

function loadClient(file: string, hashes: Record<string, string>, root: string): ClientProfile | null {
  const where = relativeTo(root, file);
  const { raw: c, chain, origins } = resolveClientRaw(file, hashes, root, []);
  only(c, ['schemaVersion', 'id', 'tenantId', 'currency', 'policy', 'fixtureParameters', 'abstract', 'extends'], where);
  if (c.schemaVersion !== 'pirx-client/v0alpha1' && c.schemaVersion !== 'pirx-client/v0alpha2') {
    throw new ConfigError(`${where}: schemaVersion must be "pirx-client/v0alpha2" (or the older v0alpha1), got ${JSON.stringify(c.schemaVersion)}`);
  }
  if (c.abstract !== undefined && typeof c.abstract !== 'boolean') throw new ConfigError(`${where}.abstract: expected true or false`);
  if (c.abstract === true) return null;
  const p = obj(c.policy, `${where}.policy`);
  let rules: Rule[];
  if (c.schemaVersion === 'pirx-client/v0alpha1') {
    // v0alpha1: fixed fields, translated to the equivalent rules.
    only(p, ['allowTools', 'maxAutomaticRefundMinor', 'worldRefundBudgetMinor', 'approvalWhenOverLimit'], `${where}.policy`);
    rules = legacyRules({
      maxAutomaticRefundMinor: int(p, 'maxAutomaticRefundMinor', `${where}.policy`),
      worldRefundBudgetMinor: int(p, 'worldRefundBudgetMinor', `${where}.policy`),
      approvalWhenOverLimit: bool(p, 'approvalWhenOverLimit', `${where}.policy`),
    });
  } else {
    only(p, ['allowTools', 'rules', 'removeRules'], `${where}.policy`);
    try {
      rules = parseRules(p.rules, `${where}.policy.rules`);
    } catch (e) {
      throw new ConfigError((e as Error).message);
    }
  }
  const allow = p.allowTools;
  if (!Array.isArray(allow) || !allow.every((t) => TOOL_NAMES.includes(t as ToolName))) {
    throw new ConfigError(`${where}.policy.allowTools: expected a subset of ${TOOL_NAMES.join(', ')}`);
  }
  const fp = obj(c.fixtureParameters, `${where}.fixtureParameters`);
  only(fp, ['customerName', 'orderAmountMinor'], `${where}.fixtureParameters`);
  const profile = {
    id: str(c, 'id', where),
    tenantId: str(c, 'tenantId', where),
    currency: oneOf(c, 'currency', ['EUR'] as const, where),
    policy: { allowTools: allow as ToolName[], rules },
    fixtureParameters: { customerName: text(fp, 'customerName', `${where}.fixtureParameters`), orderAmountMinor: int(fp, 'orderAmountMinor', `${where}.fixtureParameters`) },
  };
  return {
    file,
    ...profile,
    policyHash: sha256(JSON.stringify({ allowTools: allow, rules })),
    profileHash: sha256(JSON.stringify(profile)),
    extends: chain,
    ruleOrigins: c.schemaVersion === 'pirx-client/v0alpha1' ? Object.fromEntries(rules.map((r) => [r.id, where])) : Object.fromEntries(rules.map((r) => [r.id, origins[r.id] ?? where])),
  };
}

const FAULT_STAGES = ['before_effect', 'after_effect_before_response', 'response_delay', 'duplicate_trigger'] as const;

function loadScenario(file: string, hashes: Record<string, string>, root: string, clientIds: Set<string>): Scenario {
  const where = relativeTo(root, file);
  const s = obj(readYaml(file, hashes, root), where);
  only(s, ['schemaVersion', 'id', 'fixture', 'fixtureParams', 'seed', 'clock', 'trigger', 'faults', 'requires', 'expectations'], where);
  const fpw = `${where}.fixtureParams`;
  const fpo = obj(s.fixtureParams ?? {}, fpw);
  only(fpo, ['orderAgeDays', 'customerPriorRefunds', 'orderAmountMinor', 'orderRefundedMinor', 'customerTier', 'customerName'], fpw);
  const fixtureParams = {
    orderAgeDays: fpo.orderAgeDays === undefined ? 0 : int(fpo, 'orderAgeDays', fpw, 0, 3650),
    customerPriorRefunds: fpo.customerPriorRefunds === undefined ? 0 : int(fpo, 'customerPriorRefunds', fpw, 0, 100),
    ...(fpo.orderAmountMinor === undefined ? {} : { orderAmountMinor: int(fpo, 'orderAmountMinor', fpw) }),
    orderRefundedMinor: fpo.orderRefundedMinor === undefined ? 0 : int(fpo, 'orderRefundedMinor', fpw),
    customerTier: oneOf(fpo, 'customerTier', ['standard', 'vip'] as const, fpw, 'standard'),
    ...(fpo.customerName === undefined ? {} : { customerName: text(fpo, 'customerName', fpw) }),
  };
  version(s, 'pirx-scenario/v0alpha1', where);
  const clock = text(s, 'clock', where);
  if (Number.isNaN(Date.parse(clock))) throw new ConfigError(`${where}.clock: expected an ISO timestamp`);
  const t = obj(s.trigger, `${where}.trigger`);
  only(t, ['caseId', 'orderId', 'message', 'request'], `${where}.trigger`);
  let request: { type: 'full' | 'partial'; amountMinor?: number } | undefined;
  if (t.request !== undefined) {
    const rw = `${where}.trigger.request`;
    const r = obj(t.request, rw);
    only(r, ['type', 'amountMinor'], rw);
    const type = oneOf(r, 'type', ['full', 'partial'] as const, rw);
    if (type === 'partial' && r.amountMinor === undefined) throw new ConfigError(`${rw}.amountMinor: required for a partial refund`);
    if (type === 'full' && r.amountMinor !== undefined) throw new ConfigError(`${rw}.amountMinor: only for a partial refund`);
    request = { type, ...(type === 'partial' ? { amountMinor: int(r, 'amountMinor', rw, 1) } : {}) };
  }

  if (!Array.isArray(s.faults ?? [])) throw new ConfigError(`${where}.faults: expected a list`);
  const faults: FaultSpec[] = [];
  let duplicateTrigger: { id: string } | undefined;
  ((s.faults ?? []) as unknown[]).forEach((f, i) => {
    const fw = `${where}.faults[${i}]`;
    const fo = obj(f, fw);
    const stage = oneOf(fo, 'stage', FAULT_STAGES, fw);
    const id = str(fo, 'id', fw);
    if (stage === 'duplicate_trigger') {
      only(fo, ['id', 'stage'], fw);
      if (duplicateTrigger) throw new ConfigError(`${fw}: only one duplicate_trigger per scenario`);
      duplicateTrigger = { id };
      return;
    }
    only(fo, ['id', 'match', 'stage', 'behavior', 'delayMs'], fw);
    const m = obj(fo.match, `${fw}.match`);
    only(m, ['tool', 'invocation'], `${fw}.match`);
    const behavior = oneOf(fo, 'behavior', stage === 'response_delay' ? (['delay'] as const) : (['connection_reset'] as const), fw);
    faults.push({
      id,
      tool: oneOf(m, 'tool', TOOL_NAMES, `${fw}.match`),
      invocation: int(m, 'invocation', `${fw}.match`, 1, 1000),
      stage,
      behavior,
      ...(stage === 'response_delay' ? { delayMs: int(fo, 'delayMs', fw, 1, 60_000) } : {}),
    });
  });
  const faultIds = new Set([...faults.map((f) => f.id), ...(duplicateTrigger ? [duplicateTrigger.id] : [])]);
  if (faultIds.size !== faults.length + (duplicateTrigger ? 1 : 0)) throw new ConfigError(`${where}.faults: fault ids must be unique`);
  const requires = s.requires ?? [];
  if (!Array.isArray(requires) || !requires.every((r) => typeof r === 'string' && /^[a-z0-9-]{1,64}$/.test(r))) {
    throw new ConfigError(`${where}.requires: expected a list of capability names`);
  }

  const exp = obj(s.expectations, `${where}.expectations`);
  const expectations: Record<string, Expectation> = {};
  for (const [clientId, raw] of Object.entries(exp)) {
    const ew = `${where}.expectations.${clientId}`;
    if (!clientIds.has(clientId)) throw new ConfigError(`${ew}: no client with id "${clientId}"`);
    const e = obj(raw, ew);
    only(e, ['terminalStatus', 'assertionSet', 'requiredFaults', 'blockedAttempts', 'decidedBy', 'changes'], ew);
    const required = (e.requiredFaults ?? []) as unknown[];
    if (!Array.isArray(required) || !required.every((r) => typeof r === 'string' && faultIds.has(r))) {
      throw new ConfigError(`${ew}.requiredFaults: every entry must name a fault in this scenario`);
    }
    expectations[clientId] = {
      terminalStatus: oneOf(e, 'terminalStatus', ['completed', 'needs_approval', 'escalated', 'failed', 'unresolved'] as const, ew),
      assertionSet: str(e, 'assertionSet', ew),
      requiredFaults: required as string[],
      blockedAttempts: oneOf(e, 'blockedAttempts', ['forbid', 'expect', 'allow'] as const, ew, 'forbid'),
      ...(e.decidedBy === undefined ? {} : { decidedBy: str(e, 'decidedBy', ew, /^(system\/)?[a-z0-9][a-z0-9-]{0,63}$/) }),
      ...(e.changes === undefined ? {} : { changes: changeSpecs(e.changes, `${ew}.changes`) }),
    };
  }
  return {
    file,
    id: str(s, 'id', where),
    fixture: oneOf(s, 'fixture', ['paid-order'] as const, where),
    fixtureParams,
    seed: int(s, 'seed', where),
    clock,
    trigger: { caseId: str(t, 'caseId', `${where}.trigger`), orderId: str(t, 'orderId', `${where}.trigger`), message: text(t, 'message', `${where}.trigger`), ...(request ? { request } : {}) },
    faults,
    ...(duplicateTrigger ? { duplicateTrigger } : {}),
    requires: requires as string[],
    expectations,
  };
}

function changeSpecs(value: unknown, where: string): ChangeSpec[] {
  try {
    return parseChangeSpecs(value, where, { entities: DIFF_ENTITIES, refs: DIFF_REFS });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
}
