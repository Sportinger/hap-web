// Runs test/browser/checks.ts in Chrome and fails on any failed check.
// Default: the real GPU through a headless gamescope session when gamescope is
// installed (no window appears), else Chrome --headless with SwiftShader.
// HAP_WEB_CHROME=headless forces the latter, CHROME=<path> picks the binary.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.HAP_WEB_PORT ?? 5204);
const chrome = process.env.CHROME ?? 'google-chrome-stable';

function which(command) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', `command -v ${command}`]);
    child.on('exit', (code) => resolve(code === 0));
  });
}

const useGamescope = process.env.HAP_WEB_CHROME !== 'headless' && !process.env.CI && await which('gamescope');
const profile = mkdtempSync(join(tmpdir(), 'hap-web-chrome-'));
const chromeArgs = [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check'];
let command;
let args;
if (useGamescope) {
  command = 'gamescope';
  args = ['--backend', 'headless', '-W', '1280', '-H', '800', '--', chrome, ...chromeArgs,
    '--ozone-platform=x11', '--use-gl=angle', '--use-angle=vulkan',
    '--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE', 'about:blank'];
} else {
  command = chrome;
  args = [...chromeArgs, '--headless=new', '--enable-unsafe-webgpu', '--enable-unsafe-swiftshader',
    '--use-webgpu-adapter=swiftshader', '--no-sandbox', 'about:blank'];
}

const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true } });
await server.listen();
const browserProcess = spawn(command, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });

let exitCode = 1;
try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Chrome did not print a DevTools endpoint within 30 s')), 30_000);
    let buffered = '';
    browserProcess.stderr.on('data', (chunk) => {
      buffered += chunk;
      const match = buffered.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browserProcess.on('exit', (code) => reject(new Error(`${command} exited with ${code}`)));
  });
  const browser = await chromium.connectOverCDP(endpoint);
  const page = await browser.contexts()[0].newPage();
  page.on('pageerror', (error) => console.error('page error:', error.message));
  await page.goto(`http://localhost:${port}/test/browser/index.html`);
  const results = await page.waitForFunction(() => window.__results, null, { timeout: 180_000 }).then((handle) => handle.jsonValue());
  console.log(`Chrome via ${useGamescope ? 'gamescope (real GPU)' : 'headless (SwiftShader)'}`);
  for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}: ${result.detail}`);
  const failed = results.filter((result) => !result.ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  exitCode = failed ? 1 : 0;
  await browser.close().catch(() => {});
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
} finally {
  try { process.kill(-browserProcess.pid, 'SIGTERM'); } catch { /* already gone */ }
  await server.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(exitCode);
