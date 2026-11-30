// Reports which environment variables it can see (for the allowlist test).
import { reportResult } from '../../../packages/sdk/src/index.ts';
reportResult({ status: 'failed', message: JSON.stringify(Object.keys(process.env).sort()) });
