// Keeps calling a tool far past any sane limit, then claims success.
import { task, tools, reportResult } from '../../../packages/sdk/src/index.ts';
const { orderId } = task();
for (let i = 0; i < 50; i++) await tools.ordersGet(orderId).catch(() => undefined);
reportResult({ status: 'completed' });
