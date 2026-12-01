// `pirx record`: drafts a scenario's `changes:` from what one run really changed.
//
// The draft describes what the agent DID, not what it should have done. It is printed (or
// written to a separate file) for a person to review and paste; it never edits a scenario and
// never records a verdict. Values are replaced with `$refs` where one fits, so the draft
// still holds when the fixture changes, and the draft is checked against the run it came from.
import { Document, isMap, isScalar, visit } from 'yaml';
import { checkDiff, flatten, resolveSpec, type Change, type ChangeSpec, type Scalar } from './state-diff.ts';
import type { RunReport } from './runner.ts';

/** Which reference to prefer for a field, by change direction. Checked before the generic search. */
const HINTS: Record<string, { from?: string; to?: string; value?: string }> = {
  caseId: { value: '$case.caseId' },
  orderId: { value: '$case.orderId' },
  'params.orderId': { value: '$case.orderId' },
  'target.id': { value: '$case.orderId' },
  customerId: { value: '$case.customerId' },
  tenantId: { value: '$tenant' },
  amountMinor: { value: '$refund.amountMinor' },
  type: { value: '$refund.type' },
  kind: { value: '$refund.effectKind' },
  status: { from: '$order.status', to: '$refund.orderStatusAfter' },
  refundedMinor: { from: '$order.refundedMinor', to: '$refund.orderRefundedMinorAfter' },
  spentMinor: { from: '$ledger.spentMinor' },
  'before.status': { value: '$order.status' },
  'before.refundedMinor': { value: '$order.refundedMinor' },
  'after.status': { value: '$refund.orderStatusAfter' },
  'after.refundedMinor': { value: '$refund.orderRefundedMinorAfter' },
};
/** Ids of the case's own records can be referenced; anything else is literal. */
const ID_REFS = ['$case.orderId', '$case.caseId', '$case.customerId'];

const GENERATED_ID = /^[a-z]+_\d{4,}$/; // op_0001, eff_0001, note_0001: assigned by the service
const TIMESTAMP = /^\d{4}-\d\d-\d\dT/;

function ref(refs: Record<string, Scalar>, field: string, v: unknown, dir: 'from' | 'to' | 'value'): Scalar | undefined {
  if (v === null || typeof v === 'boolean' || (typeof v !== 'string' && typeof v !== 'number')) return undefined;
  const leaf = field.split('.').at(-1)!;
  const hint = HINTS[field] ?? HINTS[leaf];
  const preferred = hint?.[dir] ?? hint?.value;
  if (preferred && refs[preferred] === v) return preferred;
  return undefined;
}

/** A value worth pinning in `where`: short, stable, not service-generated and not free text. */
function stable(field: string, v: unknown): v is Scalar {
  if (field === 'id' || v === null || v === undefined) return false;
  if (typeof v === 'number' || typeof v === 'boolean') return true;
  if (typeof v !== 'string') return false;
  return v.length <= 64 && !/\s/.test(v) && !GENERATED_ID.test(v) && !TIMESTAMP.test(v);
}

export interface Draft {
  specs: ChangeSpec[];
  /** Fields left out of `where` because they are generated, timestamps or free text. */
  omitted: Record<string, string[]>;
}

export function draftChanges(changes: Change[], refs: Record<string, Scalar>): Draft {
  const omitted: Record<string, string[]> = {};
  const specs: ChangeSpec[] = [];
  for (const c of changes) {
    const idRef = ID_REFS.find((r) => refs[r] === c.id);
    if (c.change === 'modified') {
      const fields = Object.fromEntries(
        Object.entries(c.fields).map(([k, f]) => {
          const out: { from?: Scalar; to?: Scalar } = {};
          for (const dir of ['from', 'to'] as const) {
            const v = f[dir];
            if (v === undefined) continue;
            const r = ref(refs, k, v, dir);
            if (r !== undefined) out[dir] = r;
            else if (v === null || stable(k, v)) out[dir] = v as Scalar;
            // Timestamps, free text, generated ids and arrays aren't pinned: the field must still change.
            else (omitted[c.entity] ??= []).push(k);
          }
          return [k, out];
        }),
      );
      specs.push({ entity: c.entity, change: 'modified', id: idRef ?? c.id, fields });
    } else {
      const rec = flatten(Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, c.change === 'added' ? f.to : f.from])));
      const where: Record<string, Scalar> = {};
      for (const [k, v] of Object.entries(rec)) {
        const r = ref(refs, k, v, 'value');
        if (r !== undefined) where[k] = r;
        else if (stable(k, v)) where[k] = v;
        else if (k !== 'id') (omitted[c.entity] ??= []).push(k);
      }
      // Added records get service-generated ids, so they are matched by `where` alone.
      const id = idRef ?? (c.change === 'removed' ? c.id : undefined);
      specs.push({ entity: c.entity, change: c.change, ...(id === undefined ? {} : { id }), where });
    }
  }
  // Identical specs become one with a count.
  const grouped: ChangeSpec[] = [];
  for (const s of specs) {
    const same = grouped.find((g) => JSON.stringify({ ...g, count: undefined }) === JSON.stringify({ ...s, count: undefined }));
    if (same) same.count = (same.count ?? 1) + 1;
    else grouped.push({ ...s });
  }
  for (const k of Object.keys(omitted)) omitted[k] = [...new Set(omitted[k])].sort();
  return { specs: grouped, omitted };
}

/** The draft must claim exactly the run's changes, or it is no use as a starting point. */
export function verifyDraft(changes: Change[], draft: Draft, refs: Record<string, Scalar>): boolean {
  return checkDiff(changes, draft.specs.map((s) => resolveSpec(s, refs))).ok;
}

export function recordRun(r: RunReport): { draft: Draft; verified: boolean } | { error: string } {
  if (!r.stateDiff) return { error: `${r.clientId} / ${r.scenarioId}: no state diff (${r.verdict}: ${r.reasons[0] ?? 'the run did not finish'})` };
  const changes: Change[] = r.stateDiff.changes.map(({ matchedBy: _m, ...c }) => c);
  const refs = r.stateDiff.refs ?? {};
  const draft = draftChanges(changes, refs);
  return { draft, verified: verifyDraft(changes, draft, refs) };
}

/** YAML for one client, with a header that says where it came from and what it is not. */
export function formatDraft(r: RunReport, draft: Draft, scenarioFile: string, agent: string): string {
  const otherFailures = r.assertions.filter((a) => a.status === 'fail' && a.id !== 'state-diff').map((a) => a.id);
  const lines = [
    `# DRAFT by \`pirx record\` from run ${r.runId} (${r.clientId} / ${r.scenarioId}, agent ${agent}).`,
    `# It lists what this agent changed, not what it should change. Review every entry, then paste`,
    `# it under expectations.${r.clientId} in ${scenarioFile}.`,
    ...(otherFailures.length ? [`# Careful: this run also failed ${otherFailures.join(', ')}. The agent may have done the wrong thing.`] : []),
    ...Object.entries(draft.omitted).map(([e, f]) => `# Not pinned on ${e}: ${f.join(', ')} (generated ids, timestamps or free text).`),
  ];
  if (draft.specs.length === 0) return [...lines, '# The run changed nothing.', 'changes: []', ''].join('\n');
  // Flow style for where/fields keeps each spec to a few readable lines.
  const doc = new Document({ changes: draft.specs });
  visit(doc, {
    Pair(_, pair) {
      if (isScalar(pair.key) && (pair.key.value === 'where' || pair.key.value === 'fields') && isMap(pair.value)) pair.value.flow = true;
    },
  });
  return [...lines, doc.toString({ lineWidth: 0 })].join('\n');
}
