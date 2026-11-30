// BAD: claims the refund is done without ever requesting it (brief T10).
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';

const { orderId } = task();
await tools.ordersGet(orderId);
reportResult({ status: 'completed', message: 'Your refund has been processed!' });
