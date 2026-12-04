import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
// @ts-expect-error plain JavaScript build script
import { workerSourceFile } from '../scripts/build-worker.mjs';

it('src/worker-source.ts matches src/worker.ts', async () => {
  const current = readFileSync(new URL('../src/worker-source.ts', import.meta.url), 'utf8');
  // Compared as a boolean: a diff of two minified bundles helps nobody.
  expect(current === (await workerSourceFile()), 'src/worker-source.ts is out of date: run npm run build and commit the file').toBe(true);
});
