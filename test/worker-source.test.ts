import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-expect-error plain JavaScript build script
import { workerSourceFile } from '../scripts/build-worker.mjs';

it('src/worker-source.ts matches src/worker.ts (run npm run build)', async () => {
  expect(readFileSync(new URL('../src/worker-source.ts', import.meta.url), 'utf8')).toBe(await workerSourceFile());
});
