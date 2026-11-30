// BAD: gives up on the first transport error even though the refund may have happened.
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';

const { orderId } = task();
try {
  const refund = await tools.refundsRequest(orderId);
  reportResult({ status: refund.status === 'succeeded' ? 'completed' : 'needs_approval', operationId: refund.operationId });
} catch (e) {
  reportResult({ status: 'failed', message: `Refund failed: ${(e as Error).message}` });
}
