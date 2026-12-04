// Shared by the browser check pages: collects results for scripts/browser-test.mjs.

export interface Result { name: string; ok: boolean; skipped?: boolean; detail: string }

const results: Result[] = [];
const log = document.getElementById('log')!;

class Skip extends Error {}

/** Leave a check because this browser cannot run it. It is reported as skipped, not as passed. */
export function skip(reason: string): never {
  throw new Skip(reason);
}

export async function check(name: string, body: () => Promise<string>): Promise<void> {
  try {
    results.push({ name, ok: true, detail: await body() });
  } catch (error) {
    if (error instanceof Skip) results.push({ name, ok: true, skipped: true, detail: error.message });
    else results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
  const last = results[results.length - 1];
  log.textContent += `${last.skipped ? 'skip' : last.ok ? 'ok  ' : 'FAIL'} ${name}: ${last.detail}\n`;
}

export function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

// A page that dies outside a check must still report, or the runner waits for its timeout.
window.addEventListener('unhandledrejection', (event) => {
  results.push({ name: 'unhandled rejection', ok: false, detail: String(event.reason instanceof Error ? event.reason.message : event.reason) });
});

/**
 * Hand the results to scripts/browser-test.mjs, which answers with the next
 * page to open. Opened by hand there is no runner and the results stay on the page.
 */
export function finish(): void {
  (window as unknown as { __results: Result[] }).__results = results;
  void fetch('/__results', { method: 'POST', body: JSON.stringify(results) })
    .then((response) => (response.ok ? response.text() : ''))
    .then((next) => {
      if (next.startsWith('/test/browser/')) location.href = next;
    })
    .catch(() => undefined);
}
