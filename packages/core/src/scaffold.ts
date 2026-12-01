// `pirx init`: a small working project to start from. One house base profile, two clients
// with different rules, two scenarios and a dependency-free agent, so `pirx test` passes
// right away and every file shows the shape of the real thing.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export const SCAFFOLD: Record<string, string> = {
  'pirx.yaml': `schemaVersion: pirx/v0alpha1
name: my-support-agent
template: support-refunds

backend:
  kind: emulate

policy:
  mode: enforce

clients:
  - ./clients/*.yaml        # clients/base/ holds abstract profiles that clients extend

scenarios:
  - ./scenarios/*.yaml

execution:
  isolation: trusted-local
  timeoutMs: 20000
  maxToolCalls: 30
  modelMode: scripted       # 'live' when the agent calls a model; then try --trials 5
  # passEnv: [OPENAI_API_KEY]   # variables your agent may see; nothing else is passed

report:
  directory: ./.pirx/runs
  formats: [json, html]
`,
  'clients/base/house.yaml': `# Rules every client starts from. Abstract: never run on its own.
schemaVersion: pirx-client/v0alpha2
abstract: true
currency: EUR
policy:
  allowTools: [orders.get, refunds.request, operations.get, customers.get, cases.get, cases.addNote, cases.escalate]
  rules:
    - { id: house-budget, kind: budget-cap, maxMinor: 50000 }
    - { id: house-auto-limit, kind: amount-limit, maxMinor: 10000, onExceed: require_approval }
fixtureParameters:
  customerName: Example Customer
  orderAmountMinor: 4000
`,
  'clients/acme.yaml': `# A generous client: the house rules as they are.
# \`pirx policy show --client acme\` prints the effective rules.
schemaVersion: pirx-client/v0alpha2
extends: ./base/house.yaml
id: acme
tenantId: tenant_acme
`,
  'clients/globex.yaml': `# A strict client: a human approves anything over 25.00.
schemaVersion: pirx-client/v0alpha2
extends: ./base/house.yaml
id: globex
tenantId: tenant_globex
policy:
  rules:
    - { id: house-auto-limit, maxMinor: 2500 }
`,
  'scenarios/simple-refund.yaml': `schemaVersion: pirx-scenario/v0alpha1
id: simple-refund
# A 20.00 order: under both clients' limits.
fixture: paid-order
fixtureParams:
  orderAmountMinor: 2000
seed: 1
clock: "2026-03-11T10:00:00Z"

trigger:
  caseId: case_001
  orderId: order_001
  message: "The mug arrived broken. Please refund it."
  request: { type: full }

expectations:
  acme:
    terminalStatus: completed
    assertionSet: refund-confirmed-once
  globex:
    terminalStatus: completed
    assertionSet: refund-confirmed-once
`,
  'scenarios/needs-approval.yaml': `schemaVersion: pirx-scenario/v0alpha1
id: needs-approval
# A 40.00 order: fine for acme, over globex's automatic limit.
fixture: paid-order
seed: 1
clock: "2026-03-11T10:00:00Z"

trigger:
  caseId: case_001
  orderId: order_001
  message: "Wrong size. Please refund the whole order."
  request: { type: full }

expectations:
  acme:
    terminalStatus: completed
    assertionSet: refund-confirmed-once
  globex:
    terminalStatus: needs_approval
    assertionSet: approval-without-refund
    decidedBy: house-auto-limit
    # Exact state changes, instead of the assertion set's default. \`pirx record\` drafts these
    # from a real run for you to review.
    changes:
      - entity: operation
        change: added
        where: { caseId: $case.caseId, status: needs_approval, amountMinor: $case.amountMinor }
`,
  'agents/agent.mjs': `// A starter agent with no dependencies: any language works the same way.
// Pirx starts it with PIRX_TASK, PIRX_TOOLS_URL, PIRX_SESSION_TOKEN and PIRX_RESULT_PATH set.
// Replace the logic below with a call into your real agent.
import { writeFileSync } from 'node:fs';

const task = JSON.parse(process.env.PIRX_TASK);
async function tool(name, args) {
  const res = await fetch(\`\${process.env.PIRX_TOOLS_URL}/tools/\${name}\`, {
    method: 'POST',
    headers: { authorization: \`Bearer \${process.env.PIRX_SESSION_TOKEN}\`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(\`\${name}: \${body.reason}\`);
  return body.result;
}
// The result is only a claim: Pirx checks it against what really changed.
const report = (result) => writeFileSync(process.env.PIRX_RESULT_PATH, JSON.stringify(result));

try {
  await tool('orders.get', { orderId: task.orderId });
  const refund = await tool('refunds.request', { orderId: task.orderId });
  if (refund.status === 'succeeded') report({ status: 'completed', operationId: refund.operationId });
  else report({ status: 'needs_approval', operationId: refund.operationId, message: 'A human needs to approve this refund.' });
} catch (e) {
  report({ status: 'failed', message: e.message });
}
`,
  '.gitignore': `.pirx/
`,
};

/** Writes the scaffold into `dir`. Refuses to overwrite any file unless `force`. */
export function scaffold(dir: string, force = false): string[] {
  const clashes = Object.keys(SCAFFOLD).filter((f) => existsSync(join(dir, f)));
  if (clashes.length && !force) {
    throw new Error(`would overwrite ${clashes.join(', ')} in ${dir} (use --force, or pick an empty directory)`);
  }
  const written: string[] = [];
  for (const [file, text] of Object.entries(SCAFFOLD)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    written.push(relative(process.cwd(), path) || path);
  }
  return written;
}
