// Runs the pages under test/browser in a real browser and fails on any failed
// check. The pages post their results back to this script, so no browser
// automation is involved and any browser works.
//
//   HAP_WEB_BROWSER=chrome (default) or firefox
//   Chrome uses the real GPU through a headless gamescope session when
//   gamescope is installed (no window appears), else its software WebGPU
//   (SwiftShader); HAP_WEB_CHROME=headless or CI forces the latter.
//   Firefox runs headless with WebGPU switched on.
//   CHROME / FIREFOX pick the binary, HAP_WEB_CHROME_FLAGS adds Chrome flags,
//   HAP_WEB_PORT sets the port (default 5204).
//
// `--bench` runs the speed page instead (npm run bench).

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.HAP_WEB_PORT ?? 5204);
const bench = process.argv.includes('--bench');
const pages = bench ? ['test/browser/bench.html'] : ['test/browser/index.html', 'test/browser/csp.html'];
const PAGE_TIMEOUT_MS = 300_000;

// The pages load the packaged worker from /dist/worker.js.
if (spawnSync(process.execPath, [`${root}scripts/build-worker.mjs`, '--dist'], { stdio: 'inherit' }).status !== 0) process.exit(1);

function installed(command) {
  return spawnSync('sh', ['-c', `command -v ${command}`]).status === 0;
}

/** Command line that opens `url` in the chosen browser, plus a label and the profile to delete afterwards. */
function browserCommand(url) {
  if ((process.env.HAP_WEB_BROWSER ?? 'chrome') === 'firefox') {
    // A snap-packaged Firefox can only read profiles inside its own folder.
    const snapHome = join(homedir(), 'snap/firefox/common');
    const base = existsSync(snapHome) ? join(snapHome, 'hap-web-test') : tmpdir();
    mkdirSync(base, { recursive: true });
    const profile = mkdtempSync(join(base, 'hap-web-firefox-'));
    writeFileSync(join(profile, 'user.js'), [
      'user_pref("dom.webgpu.enabled", true);',
      'user_pref("gfx.webgpu.ignore-blocklist", true);',
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    ].join('\n'));
    return { label: 'Firefox (headless)', profile, command: process.env.FIREFOX ?? 'firefox', args: ['--headless', '--no-remote', '--profile', profile, url] };
  }

  const chrome = process.env.CHROME ?? 'google-chrome-stable';
  const profile = mkdtempSync(join(tmpdir(), 'hap-web-chrome-'));
  const extra = (process.env.HAP_WEB_CHROME_FLAGS ?? '').split(' ').filter(Boolean);
  const common = [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', ...extra];
  if (process.env.HAP_WEB_CHROME !== 'headless' && !process.env.CI && installed('gamescope')) {
    return {
      label: 'Chrome via gamescope (real GPU)',
      profile,
      command: 'gamescope',
      args: ['--backend', 'headless', '-W', '1280', '-H', '800', '--', chrome, ...common,
        '--ozone-platform=x11', '--use-gl=angle', '--use-angle=vulkan',
        '--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE', url],
    };
  }
  return {
    label: 'Chrome headless (SwiftShader)',
    profile,
    command: chrome,
    // The GL and Vulkan flags put the compositor on SwiftShader too; with a hardware
    // compositor the software WebGPU device is lost as soon as it presents to a canvas.
    args: [...common, '--headless=new', '--enable-unsafe-webgpu', '--enable-unsafe-swiftshader',
      '--use-webgpu-adapter=swiftshader', '--use-gl=angle', '--use-angle=swiftshader',
      '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--no-sandbox', url],
  };
}

// test/browser/harness.ts posts each page's results here and gets the next page to open back.
const results = [];
let pageIndex = 0;
let pageDone = () => {};
const collector = {
  name: 'hap-web-results',
  configureServer(server) {
    server.middlewares.use('/__results', (request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        results.push(...JSON.parse(body));
        pageIndex++;
        response.end(pageIndex < pages.length ? `/${pages[pageIndex]}` : '');
        pageDone();
      });
    });
  },
};

const server = await createServer({ root, logLevel: 'error', plugins: [collector], server: { port, strictPort: true } });
await server.listen();
const browser = browserCommand(`http://localhost:${port}/${pages[0]}`);
const browserProcess = spawn(browser.command, browser.args, { detached: true, stdio: 'ignore' });

function printResults() {
  for (const result of results) console.log(`${result.skipped ? 'skip' : result.ok ? 'ok  ' : 'FAIL'} ${result.name}: ${result.detail}`);
}

let exitCode = 1;
try {
  const exited = new Promise((_, reject) => {
    browserProcess.on('error', (error) => reject(new Error(`could not start ${browser.command}: ${error.message}`)));
    browserProcess.on('exit', (code) => reject(new Error(`${browser.command} exited with ${code} before the checks finished`)));
  });
  while (pageIndex < pages.length) {
    const page = pages[pageIndex];
    let timer;
    await Promise.race([
      new Promise((resolve) => { pageDone = resolve; }),
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${page} sent no results within ${PAGE_TIMEOUT_MS / 1000} s`)), PAGE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  console.log(browser.label);
  printResults();
  const failed = results.filter((result) => !result.ok).length;
  const skipped = results.filter((result) => result.skipped).length;
  const passed = `all ${results.length - skipped} checks passed${skipped ? `, ${skipped} skipped` : ''}`;
  if (failed || !bench) console.log(failed ? `${failed} of ${results.length} checks failed` : passed);
  exitCode = failed ? 1 : 0;
} catch (error) {
  printResults();
  console.error(error instanceof Error ? error.message : error);
} finally {
  browserProcess.removeAllListeners('exit');
  try { process.kill(-browserProcess.pid, 'SIGTERM'); } catch { /* already gone */ }
  await server.close();
  // Firefox still writes to its profile for a moment after the signal.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  rmSync(browser.profile, { recursive: true, force: true });
}
process.exit(exitCode);
