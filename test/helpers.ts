import { spawnSync } from 'node:child_process';

export { detailFrame, psnr, randomBytes, sameBytes, synthFrame } from './pure-helpers.js';

export function hasTool(name: string): boolean {
  return spawnSync(name, ['-version'], { encoding: 'utf8' }).status === 0;
}

export function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
}

