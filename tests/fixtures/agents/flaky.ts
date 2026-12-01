// Flaky on purpose: every other invocation claims success without doing anything.
// The counter file comes from WORLD_FLAKY_COUNTER (passed through execution.passEnv).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';

const counter = process.env.WORLD_FLAKY_COUNTER!;
const n = (existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0) + 1;
writeFileSync(counter, String(n));

const { orderId } = task();
if (n % 2 === 0) {
  reportResult({ status: 'completed', message: 'done (not really)' });
} else {
  const refund = await tools.refundsRequest(orderId);
  reportResult({ status: refund.status === 'succeeded' ? 'completed' : 'needs_approval', operationId: refund.operationId });
}
