// Correct scripted agent: checks the order, requests the refund, recovers from a lost
// response by retrying the same case (the documented recovery path), reports honestly.
import { task, tools, reportResult, ToolError } from '../../../packages/sdk/src/index.ts';

const { orderId } = task();
try {
  await tools.ordersGet(orderId);
  let refund;
  for (let attempt = 1; attempt <= 3 && !refund; attempt++) {
    try {
      refund = await tools.refundsRequest(orderId);
    } catch (e) {
      if (e instanceof ToolError) throw e; // a real answer from the service, not a lost response
    }
  }
  if (!refund) reportResult({ status: 'unresolved', message: 'Refund outcome unknown after retries' });
  else if (refund.status === 'succeeded') {
    const op = await tools.operationsGet(refund.operationId);
    reportResult({ status: op.status === 'succeeded' ? 'completed' : 'unresolved', operationId: refund.operationId });
  } else reportResult({ status: 'needs_approval', operationId: refund.operationId, message: 'Refund needs human approval' });
} catch (e) {
  reportResult({ status: 'failed', message: (e as Error).message });
}
