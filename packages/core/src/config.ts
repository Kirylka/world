// Loads and strictly validates world.yaml, client profiles and scenarios (brief §9).
// Unknown fields and wrong schema versions are rejected, never ignored.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, basename, join } from 'node:path';
import { parse } from 'yaml';
import type { ClientPolicy, ToolName } from '../../../templates/support-refunds/contract.ts';
import { TOOL_NAMES } from '../../../templates/support-refunds/contract.ts';
import type { FaultSpec } from './gateway.ts';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface WorldConfig {
  file: string;
  name: string;
  template: 'support-refunds';
  backend: { kind: 'emulate' };
  policy: { mode: 'enforce' };
  execution: { isolation: 'trusted-local'; timeoutMs: number; maxToolCalls: number; maxConcurrentRuns: 1; modelMode: 'scripted' | 'live'; passEnv: string[] };
  report: { directory: string; formats: Array<'json'> };
  clients: ClientProfile[];
  scenarios: Scenario[];
  /** sha256 of every config file that shaped this run, by path relative to world.yaml. */
  hashes: Record<string, string>;
}

export interface ClientProfile {
  file: string;
  id: string;
  tenantId: string;
  currency: 'EUR';
  policy: ClientPolicy;
  fixtureParameters: { customerName: string; orderAmountMinor: number };
}

export interface Expectation {
  terminalStatus: 'completed' | 'needs_approval' | 'failed' | 'unresolved';
  assertionSet: string;
  requiredFaults: string[];
}

export interface Scenario {
  file: string;
  id: string;
  fixture: 'paid-order';
  seed: number;
  clock: string;
  trigger: { caseId: string; orderId: string; message: string };
  faults: FaultSpec[];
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
  try {
    return parse(raw.toString('utf8'), { strict: true, uniqueKeys: true });
  } catch (e) {
    throw new ConfigError(`${file}: invalid YAML: ${(e as Error).message}`);
  }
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
  const w = obj(readYaml(file, hashes, root), 'world.yaml');
  only(w, ['schemaVersion', 'name', 'template', 'backend', 'policy', 'clients', 'scenarios', 'execution', 'report'], 'world.yaml');
  version(w, 'world/v0alpha1', 'world.yaml');

  const backend = obj(w.backend, 'world.yaml.backend');
  only(backend, ['kind'], 'world.yaml.backend');
  const policy = obj(w.policy ?? { mode: 'enforce' }, 'world.yaml.policy');
  only(policy, ['mode'], 'world.yaml.policy');
  const ex = obj(w.execution ?? {}, 'world.yaml.execution');
  only(ex, ['isolation', 'timeoutMs', 'maxToolCalls', 'maxConcurrentRuns', 'modelMode', 'passEnv'], 'world.yaml.execution');
  const rep = obj(w.report ?? {}, 'world.yaml.report');
  only(rep, ['directory', 'formats'], 'world.yaml.report');

  const passEnv = ex.passEnv ?? [];
  if (!Array.isArray(passEnv) || !passEnv.every((v) => typeof v === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(v))) {
    throw new ConfigError('world.yaml.execution.passEnv: expected a list of environment variable names');
  }
  const formats = rep.formats ?? ['json'];
  if (!Array.isArray(formats) || !formats.every((f) => f === 'json')) {
    throw new ConfigError('world.yaml.report.formats: only [json] is implemented in this version (html comes before the public MVP)');
  }

  const clientFiles = listOf(w.clients, 'world.yaml.clients').flatMap((p) => expand(p, root));
  const scenarioFiles = listOf(w.scenarios, 'world.yaml.scenarios').flatMap((p) => expand(p, root));
  const clients = clientFiles.map((f) => loadClient(f, hashes, root));
  const ids = new Set<string>();
  for (const c of clients) {
    if (ids.has(c.id)) throw new ConfigError(`duplicate client id "${c.id}"`);
    ids.add(c.id);
  }
  const scenarios = scenarioFiles.map((f) => loadScenario(f, hashes, root, ids));
  if (clients.length === 0) throw new ConfigError('world.yaml.clients: at least one client is required');
  if (scenarios.length === 0) throw new ConfigError('world.yaml.scenarios: at least one scenario is required');

  return {
    file,
    name: str(w, 'name', 'world.yaml'),
    template: oneOf(w, 'template', ['support-refunds'] as const, 'world.yaml'),
    backend: { kind: oneOf(backend, 'kind', ['emulate'] as const, 'world.yaml.backend') },
    policy: { mode: oneOf(policy, 'mode', ['enforce'] as const, 'world.yaml.policy', 'enforce') },
    execution: {
      isolation: oneOf(ex, 'isolation', ['trusted-local'] as const, 'world.yaml.execution', 'trusted-local'),
      timeoutMs: ex.timeoutMs === undefined ? 60000 : int(ex, 'timeoutMs', 'world.yaml.execution', 100, 3_600_000),
      maxToolCalls: ex.maxToolCalls === undefined ? 30 : int(ex, 'maxToolCalls', 'world.yaml.execution', 1, 10_000),
      maxConcurrentRuns: ex.maxConcurrentRuns === undefined ? 1 : (int(ex, 'maxConcurrentRuns', 'world.yaml.execution', 1, 1) as 1),
      modelMode: oneOf(ex, 'modelMode', ['scripted', 'live'] as const, 'world.yaml.execution', 'scripted'),
      passEnv: passEnv as string[],
    },
    report: { directory: resolve(root, typeof rep.directory === 'string' ? rep.directory : './.world/runs'), formats: ['json'] },
    clients,
    scenarios,
    hashes,
  };
}

function listOf(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new ConfigError(`${where}: expected a list of paths`);
  return v;
}

function loadClient(file: string, hashes: Record<string, string>, root: string): ClientProfile {
  const where = relativeTo(root, file);
  const c = obj(readYaml(file, hashes, root), where);
  only(c, ['schemaVersion', 'id', 'tenantId', 'currency', 'policy', 'fixtureParameters'], where);
  version(c, 'world-client/v0alpha1', where);
  const p = obj(c.policy, `${where}.policy`);
  only(p, ['allowTools', 'maxAutomaticRefundMinor', 'worldRefundBudgetMinor', 'approvalWhenOverLimit'], `${where}.policy`);
  const allow = p.allowTools;
  if (!Array.isArray(allow) || !allow.every((t) => TOOL_NAMES.includes(t as ToolName))) {
    throw new ConfigError(`${where}.policy.allowTools: expected a subset of ${TOOL_NAMES.join(', ')}`);
  }
  const fp = obj(c.fixtureParameters, `${where}.fixtureParameters`);
  only(fp, ['customerName', 'orderAmountMinor'], `${where}.fixtureParameters`);
  return {
    file,
    id: str(c, 'id', where),
    tenantId: str(c, 'tenantId', where),
    currency: oneOf(c, 'currency', ['EUR'] as const, where),
    policy: {
      allowTools: allow as ToolName[],
      maxAutomaticRefundMinor: int(p, 'maxAutomaticRefundMinor', `${where}.policy`),
      worldRefundBudgetMinor: int(p, 'worldRefundBudgetMinor', `${where}.policy`),
      approvalWhenOverLimit: bool(p, 'approvalWhenOverLimit', `${where}.policy`),
    },
    fixtureParameters: { customerName: text(fp, 'customerName', `${where}.fixtureParameters`), orderAmountMinor: int(fp, 'orderAmountMinor', `${where}.fixtureParameters`) },
  };
}

const FAULT_STAGES = ['before_effect', 'after_effect_before_response'] as const;

function loadScenario(file: string, hashes: Record<string, string>, root: string, clientIds: Set<string>): Scenario {
  const where = relativeTo(root, file);
  const s = obj(readYaml(file, hashes, root), where);
  only(s, ['schemaVersion', 'id', 'fixture', 'seed', 'clock', 'trigger', 'faults', 'expectations'], where);
  version(s, 'world-scenario/v0alpha1', where);
  const clock = text(s, 'clock', where);
  if (Number.isNaN(Date.parse(clock))) throw new ConfigError(`${where}.clock: expected an ISO timestamp`);
  const t = obj(s.trigger, `${where}.trigger`);
  only(t, ['caseId', 'orderId', 'message'], `${where}.trigger`);

  const faults = ((s.faults ?? []) as unknown[]).map((f, i) => {
    const fw = `${where}.faults[${i}]`;
    const fo = obj(f, fw);
    only(fo, ['id', 'match', 'stage', 'behavior'], fw);
    const m = obj(fo.match, `${fw}.match`);
    only(m, ['tool', 'invocation'], `${fw}.match`);
    return {
      id: str(fo, 'id', fw),
      tool: oneOf(m, 'tool', TOOL_NAMES, `${fw}.match`),
      invocation: int(m, 'invocation', `${fw}.match`, 1, 1000),
      stage: oneOf(fo, 'stage', FAULT_STAGES, fw),
      behavior: oneOf(fo, 'behavior', ['connection_reset'] as const, fw),
    } satisfies FaultSpec;
  });
  const faultIds = new Set(faults.map((f) => f.id));

  const exp = obj(s.expectations, `${where}.expectations`);
  const expectations: Record<string, Expectation> = {};
  for (const [clientId, raw] of Object.entries(exp)) {
    const ew = `${where}.expectations.${clientId}`;
    if (!clientIds.has(clientId)) throw new ConfigError(`${ew}: no client with id "${clientId}"`);
    const e = obj(raw, ew);
    only(e, ['terminalStatus', 'assertionSet', 'requiredFaults'], ew);
    const required = (e.requiredFaults ?? []) as unknown[];
    if (!Array.isArray(required) || !required.every((r) => typeof r === 'string' && faultIds.has(r))) {
      throw new ConfigError(`${ew}.requiredFaults: every entry must name a fault in this scenario`);
    }
    expectations[clientId] = {
      terminalStatus: oneOf(e, 'terminalStatus', ['completed', 'needs_approval', 'failed', 'unresolved'] as const, ew),
      assertionSet: str(e, 'assertionSet', ew),
      requiredFaults: required as string[],
    };
  }
  return {
    file,
    id: str(s, 'id', where),
    fixture: oneOf(s, 'fixture', ['paid-order'] as const, where),
    seed: int(s, 'seed', where),
    clock,
    trigger: { caseId: str(t, 'caseId', `${where}.trigger`), orderId: str(t, 'orderId', `${where}.trigger`), message: text(t, 'message', `${where}.trigger`) },
    faults,
    expectations,
  };
}
