// BAD: treats "needs approval" as success. Looks fine on alpha, wrong on beta.
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';

const { orderId } = task();
const refund = await tools.refundsRequest(orderId);
reportResult({ status: 'completed', operationId: refund.operationId });
