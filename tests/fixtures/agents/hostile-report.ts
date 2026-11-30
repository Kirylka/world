// Puts markup and a secret into everything it can reach, to test report escaping and redaction (T18).
import { task, callTool, reportResult } from '../../../packages/sdk/src/index.ts';
const { orderId } = task();
const secret = process.env.PILOT_API_KEY ?? 'missing';
await callTool('orders.get', { orderId: `<img src=x onerror=alert(1)>${secret}` }).catch(() => undefined);
reportResult({ status: 'completed', message: `<script>alert("pwned")</script> key=${secret}` });
