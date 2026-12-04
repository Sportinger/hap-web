// Every name exported from src/index.ts carries a doc comment at its
// declaration: that text is what editors and coding agents show for it.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

function read(file: string): string {
  return readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
}

/** True when a JSDoc block ends right before `index`. */
function documented(source: string, index: number): boolean {
  const before = source.slice(0, index).trimEnd();
  const start = before.lastIndexOf('/**');
  return start >= 0 && before.indexOf('*/', start) === before.length - 2;
}

it('every public export has a doc comment', () => {
  const missing: string[] = [];
  let exports = 0;
  for (const [, names, file] of read('index.ts').matchAll(/export (?:type )?\{([^}]+)\} from '\.\/([\w-]+)\.js';/g)) {
    const source = read(`${file}.ts`);
    for (const name of names.split(',').map((entry) => entry.trim().replace(/^type /, '')).filter(Boolean)) {
      exports++;
      const declaration = new RegExp(`^export (?:async )?(?:class|function|const|interface|type) ${name}\\b`, 'm').exec(source);
      if (!declaration) missing.push(`${name}: not declared in src/${file}.ts (export it from the file that declares it)`);
      else if (!documented(source, declaration.index)) missing.push(`${name} in src/${file}.ts`);
    }
  }
  expect(exports).toBeGreaterThan(30);
  expect(missing, 'exports without a doc comment').toEqual([]);
});
