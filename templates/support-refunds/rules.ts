// Governance rules as data (support-refunds/v0.3).
//
// A client's policy is an ordered list of typed rules. Evaluation is pure and synchronous:
// the same facts and the same rules always give the same decision, with the rule that
// decided it and the facts it read. No wall clock, no randomness, no I/O.

export type Effect = 'require_approval' | 'deny';

export type Rule =
  | { id: string; kind: 'amount-limit'; maxMinor: number; onExceed: Effect }
  | { id: string; kind: 'budget-cap'; maxMinor: number }
  | { id: string; kind: 'max-refunds-per-customer'; max: number; onExceed: Effect }
  | { id: string; kind: 'order-age'; maxDays: number; onExceed: Effect }
  | { id: string; kind: 'business-hours'; timezone: string; days: Weekday[]; from: string; to: string; onOutside: Effect }
  | { id: string; kind: 'partial-refund'; onPartial: Effect }
  | { id: string; kind: 'customer-tier'; tiers: CustomerTier[]; onMatch: Effect };

export type CustomerTier = 'standard' | 'vip';
export const CUSTOMER_TIERS: readonly CustomerTier[] = ['standard', 'vip'];

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const RULE_KINDS = ['amount-limit', 'budget-cap', 'max-refunds-per-customer', 'order-age', 'business-hours', 'partial-refund', 'customer-tier'] as const;

/** Stable reason codes, one per rule kind (plus the built-in system rules). */
export const REASON_BY_KIND = {
  'amount-limit': 'LIMIT_REQUIRES_APPROVAL',
  'budget-cap': 'BUDGET_EXHAUSTED',
  'max-refunds-per-customer': 'CUSTOMER_REFUND_LIMIT',
  'order-age': 'ORDER_TOO_OLD',
  'business-hours': 'OUTSIDE_BUSINESS_HOURS',
  'partial-refund': 'PARTIAL_REFUND_POLICY',
  'customer-tier': 'CUSTOMER_TIER_POLICY',
} as const;

/** Facts the rules may read. Built by the service from World state, never from the agent. */
export interface RefundFacts {
  now: string; // World logical clock (ISO)
  order: { id: string; amountMinor: number; currency: string; paidAt: string; customerId: string };
  /** The refund being decided: its amount is computed by the service, never taken on trust. */
  refund: { amountMinor: number; partial: boolean };
  customer: { refundedOrders: number; tier: CustomerTier };
  ledger: { budgetMinor: number; spentMinor: number; reservedMinor: number };
}

export interface RuleTrace {
  ruleId: string;
  kind: Rule['kind'];
  fired: boolean;
  effect?: Effect;
  /** The exact facts this rule compared, for the report and `world policy explain`. */
  observed: Record<string, unknown>;
}

export interface RuleDecision {
  kind: 'allow' | 'require_approval' | 'deny';
  reason: string;
  /** The rule that determined the outcome; null when every rule passed. */
  ruleId: string | null;
  trace: RuleTrace[];
}

const SEVERITY = { allow: 0, require_approval: 1, deny: 2 } as const;

function evaluateRule(rule: Rule, f: RefundFacts): RuleTrace {
  switch (rule.kind) {
    case 'amount-limit': {
      const fired = f.refund.amountMinor > rule.maxMinor;
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: rule.onExceed } : {}), observed: { amountMinor: f.refund.amountMinor, maxMinor: rule.maxMinor } };
    }
    case 'budget-cap': {
      // The ledger budget is the cap; reservations count as spent until released.
      const available = f.ledger.budgetMinor - f.ledger.spentMinor - f.ledger.reservedMinor;
      const fired = f.refund.amountMinor > available;
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: 'deny' as const } : {}), observed: { amountMinor: f.refund.amountMinor, availableMinor: available, capMinor: rule.maxMinor } };
    }
    case 'max-refunds-per-customer': {
      const fired = f.customer.refundedOrders + 1 > rule.max;
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: rule.onExceed } : {}), observed: { refundedOrders: f.customer.refundedOrders, max: rule.max } };
    }
    case 'order-age': {
      const ageDays = Math.floor((Date.parse(f.now) - Date.parse(f.order.paidAt)) / 86_400_000);
      const fired = ageDays > rule.maxDays;
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: rule.onExceed } : {}), observed: { ageDays, maxDays: rule.maxDays } };
    }
    case 'business-hours': {
      const local = localTime(f.now, rule.timezone);
      const inDay = rule.days.includes(local.weekday);
      const inHours = local.hhmm >= rule.from && local.hhmm < rule.to;
      const fired = !(inDay && inHours);
      return {
        ruleId: rule.id,
        kind: rule.kind,
        fired,
        ...(fired ? { effect: rule.onOutside } : {}),
        observed: { localTime: `${local.weekday} ${local.hhmm}`, timezone: rule.timezone, window: `${rule.days.join(',')} ${rule.from}-${rule.to}` },
      };
    }
    case 'partial-refund': {
      const fired = f.refund.partial;
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: rule.onPartial } : {}), observed: { amountMinor: f.refund.amountMinor, orderAmountMinor: f.order.amountMinor, partial: f.refund.partial } };
    }
    case 'customer-tier': {
      const fired = rule.tiers.includes(f.customer.tier);
      return { ruleId: rule.id, kind: rule.kind, fired, ...(fired ? { effect: rule.onMatch } : {}), observed: { tier: f.customer.tier, tiers: rule.tiers.join(',') } };
    }
  }
}

/**
 * Every rule is evaluated (so the trace is complete); the most severe effect wins,
 * and among equally severe rules the first in the client's list is cited.
 */
export function evaluateRefundRules(rules: readonly Rule[], facts: RefundFacts): RuleDecision {
  const trace = rules.map((r) => evaluateRule(r, facts));
  let decisive: RuleTrace | undefined;
  for (const t of trace) {
    if (t.fired && (!decisive || SEVERITY[t.effect!] > SEVERITY[decisive.effect!])) decisive = t;
  }
  if (!decisive) return { kind: 'allow', reason: 'WITHIN_POLICY', ruleId: null, trace };
  return { kind: decisive.effect!, reason: REASON_BY_KIND[decisive.kind], ruleId: decisive.ruleId, trace };
}

const WEEKDAY_BY_SHORT: Record<string, Weekday> = { Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat', Sun: 'sun' };

function localTime(iso: string, timeZone: string): { weekday: Weekday; hhmm: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return { weekday: WEEKDAY_BY_SHORT[parts.weekday!]!, hhmm: `${parts.hour}:${parts.minute}` };
}

/** Validates untrusted rule data (from YAML). Throws with a path-qualified message. */
export function parseRules(value: unknown, where: string): Rule[] {
  if (!Array.isArray(value)) throw new Error(`${where}: expected a list of rules`);
  const ids = new Set<string>();
  return value.map((raw, i) => {
    const w = `${where}[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${w}: expected an object`);
    const r = raw as Record<string, unknown>;
    const id = r.id;
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error(`${w}.id: expected a kebab-case id`);
    if (ids.has(id)) throw new Error(`${w}.id: duplicate rule id "${id}"`);
    ids.add(id);
    const kind = r.kind as Rule['kind'];
    if (!RULE_KINDS.includes(kind)) throw new Error(`${w}.kind: expected one of ${RULE_KINDS.join(', ')}`);

    const allowed: Record<Rule['kind'], string[]> = {
      'amount-limit': ['maxMinor', 'onExceed'],
      'budget-cap': ['maxMinor'],
      'max-refunds-per-customer': ['max', 'onExceed'],
      'order-age': ['maxDays', 'onExceed'],
      'business-hours': ['timezone', 'days', 'from', 'to', 'onOutside'],
      'partial-refund': ['onPartial'],
      'customer-tier': ['tiers', 'onMatch'],
    };
    for (const k of Object.keys(r)) if (k !== 'id' && k !== 'kind' && !allowed[kind].includes(k)) throw new Error(`${w}: unknown field "${k}" for ${kind}`);

    const int = (k: string) => {
      const v = r[k];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${w}.${k}: expected a non-negative integer`);
      return v;
    };
    const effect = (k: string): Effect => {
      if (r[k] !== 'require_approval' && r[k] !== 'deny') throw new Error(`${w}.${k}: expected require_approval or deny`);
      return r[k] as Effect;
    };
    switch (kind) {
      case 'amount-limit':
        return { id, kind, maxMinor: int('maxMinor'), onExceed: effect('onExceed') };
      case 'budget-cap':
        return { id, kind, maxMinor: int('maxMinor') };
      case 'max-refunds-per-customer':
        return { id, kind, max: int('max'), onExceed: effect('onExceed') };
      case 'order-age':
        return { id, kind, maxDays: int('maxDays'), onExceed: effect('onExceed') };
      case 'business-hours': {
        const tz = r.timezone;
        try {
          if (typeof tz !== 'string') throw new Error();
          new Intl.DateTimeFormat('en-GB', { timeZone: tz });
        } catch {
          throw new Error(`${w}.timezone: expected an IANA time zone such as Europe/Warsaw`);
        }
        const days = r.days;
        if (!Array.isArray(days) || days.length === 0 || !days.every((d) => WEEKDAYS.includes(d as Weekday))) throw new Error(`${w}.days: expected weekdays like [mon, tue]`);
        for (const k of ['from', 'to']) if (typeof r[k] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(r[k] as string)) throw new Error(`${w}.${k}: expected HH:MM`);
        if ((r.from as string) >= (r.to as string)) throw new Error(`${w}: from must be before to`);
        return { id, kind, timezone: tz as string, days: days as Weekday[], from: r.from as string, to: r.to as string, onOutside: effect('onOutside') };
      }
      case 'partial-refund':
        return { id, kind, onPartial: effect('onPartial') };
      case 'customer-tier': {
        const tiers = r.tiers;
        if (!Array.isArray(tiers) || tiers.length === 0 || !tiers.every((t) => CUSTOMER_TIERS.includes(t as CustomerTier))) throw new Error(`${w}.tiers: expected tiers like [vip]`);
        return { id, kind, tiers: tiers as CustomerTier[], onMatch: effect('onMatch') };
      }
    }
  });
}

/** v0alpha1 client fields expressed as rules, so old profiles keep working unchanged. */
export function legacyRules(p: { maxAutomaticRefundMinor: number; worldRefundBudgetMinor: number; approvalWhenOverLimit: boolean }): Rule[] {
  return [
    { id: 'world-budget', kind: 'budget-cap', maxMinor: p.worldRefundBudgetMinor },
    { id: 'automatic-refund-limit', kind: 'amount-limit', maxMinor: p.maxAutomaticRefundMinor, onExceed: p.approvalWhenOverLimit ? 'require_approval' : 'deny' },
  ];
}

/** The World's refund budget: the tightest budget-cap rule, or unlimited when there is none. */
export function budgetFromRules(rules: readonly Rule[]): number {
  const caps = rules.filter((r): r is Extract<Rule, { kind: 'budget-cap' }> => r.kind === 'budget-cap').map((r) => r.maxMinor);
  return caps.length ? Math.min(...caps) : Number.MAX_SAFE_INTEGER;
}
