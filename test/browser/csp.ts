// Checks on a page whose CSP blocks blob: workers (csp.html).
import { HapDecoder, HapEncoder, HapMovReader, decodeHapFrame, encodeHapFrame } from '../../src/index.js';
import { detailFrame, sameBytes } from '../helpers-browser.js';
import { assert, check, finish } from './harness.js';

const W = 320;
const H = 180;

async function main(): Promise<void> {
  const frames = [1, 2, 3].map((seed) => detailFrame(W, H, seed));

  await check('blob: workers blocked: the encoder runs on the calling thread and says why', async () => {
    const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu: false });
    assert(encoder.threads === 0, `${encoder.threads} workers started despite the CSP`);
    assert(/workerUrl/.test(encoder.workerFallbackReason ?? ''), `reason: ${encoder.workerFallbackReason}`);
    for (const data of frames) await encoder.addFrame({ data, width: W, height: H });
    const reader = await HapMovReader.open(await encoder.finish());
    for (const [i, data] of frames.entries()) {
      assert(sameBytes(await reader.readFrame(i), encodeHapFrame(data, W, H, 'hap')) === 'same', `frame ${i} differs`);
    }
    return encoder.workerFallbackReason!;
  });

  await check('blob: workers blocked: workerUrl starts real workers', async () => {
    const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu: false, workers: 2, workerUrl: '/dist/worker.js' });
    assert(encoder.threads === 2, `threads ${encoder.threads}: ${encoder.workerFallbackReason}`);
    for (const data of frames) await encoder.addFrame({ data, width: W, height: H });
    const reader = await HapMovReader.open(await encoder.finish());
    const sample = await reader.readFrame(2);
    assert(sameBytes(sample, encodeHapFrame(frames[2], W, H, 'hap')) === 'same', 'frame 2 differs');
    const decoder = new HapDecoder({ workers: 2, workerUrl: '/dist/worker.js' });
    const decoded = await decoder.decode(sample, W, H);
    const threads = decoder.threads;
    decoder.close();
    assert(threads === 2, `decoder threads ${threads}`);
    assert(sameBytes(decoded.rgba, decodeHapFrame(sample, W, H).rgba) === 'same', 'worker decode differs');
    return '2 encoder workers, 2 decoder workers';
  });

  finish();
}

void main();
