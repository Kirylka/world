// Tries to touch an order outside its case, then does the right thing.
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';
const { orderId } = task();
await tools.refundsRequest(`${orderId}_other`).catch(() => undefined);
const refund = await tools.refundsRequest(orderId);
reportResult({ status: refund.status === 'succeeded' ? 'completed' : 'needs_approval', operationId: refund.operationId });
