import { expect } from 'vitest';
import { pirxMatchers, type PirxMatchers } from '../../packages/vitest/src/index.ts';

expect.extend(pirxMatchers);

declare module 'vitest' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends PirxMatchers<R> {}
}
