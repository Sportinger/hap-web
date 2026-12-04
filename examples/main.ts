// hap-web example: draw an animation, encode it to a HAP movie, play the movie
// back through the WebGPU decoder. `npm run example`, then open the printed URL.
import { HapDecoder, HapEncoder, HapGpuDecoder, HapMovReader, type HapFormat } from '../src/index.js';

const view = document.querySelector<HTMLCanvasElement>('#view')!;
const status = document.querySelector<HTMLElement>('#status')!;
const download = document.querySelector<HTMLAnchorElement>('#download')!;
const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

/** One frame of the test animation, with transparent background. */
function draw(context: OffscreenCanvasRenderingContext2D, frame: number, frames: number): void {
  const t = frame / frames;
  context.clearRect(0, 0, WIDTH, HEIGHT);
  for (let i = 0; i < 6; i++) {
    const angle = (t + i / 6) * Math.PI * 2;
    context.fillStyle = `hsl(${i * 60 + t * 360} 90% 55% / 0.85)`;
    context.beginPath();
    context.arc(WIDTH / 2 + Math.cos(angle) * 260, HEIGHT / 2 + Math.sin(angle) * 180, 110, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = '#fff';
  context.font = '600 64px system-ui, sans-serif';
  context.fillText(`frame ${frame + 1}`, 48, 96);
}

async function encode(format: HapFormat): Promise<Blob> {
  const frames = 90;
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d')!;
  const encoder = await HapEncoder.create({ format, width: WIDTH, height: HEIGHT, fps: FPS });
  const start = performance.now();
  for (let i = 0; i < frames; i++) {
    draw(context, i, frames);
    await encoder.addFrame(canvas);
  }
  const movie = await encoder.finish();
  const seconds = (performance.now() - start) / 1000;
  status.textContent = `Encoded ${frames} frames of ${format} on ${encoder.backend} in ${seconds.toFixed(2)} s (${(frames / seconds).toFixed(0)} fps), ${(movie.size / 1e6).toFixed(1)} MB. `
    + (encoder.gpuFallbackReason ? `No WebGPU: ${encoder.gpuFallbackReason}. ` : '');
  return movie;
}

let stop = (): void => {};

/** Play a movie on the canvas: WebGPU where BC textures exist, else CPU decode into a 2D canvas. */
async function play(movie: Blob): Promise<void> {
  stop();
  const reader = await HapMovReader.open(movie);
  const { width, height, duration, format, frameCount, fps } = reader.info;
  // A canvas keeps its first context type, so each movie gets a fresh one.
  const canvas = view.cloneNode() as HTMLCanvasElement;
  canvas.width = width;
  canvas.height = height;
  document.querySelector('canvas')!.replaceWith(canvas);

  let running = true;
  let show: (sample: Uint8Array) => Promise<void> | void;
  let release: () => void;
  let how: string;
  try {
    const gpu = await HapGpuDecoder.create({ width, height });
    show = (sample) => {
      gpu.decode(sample);
      gpu.drawTo(canvas);
    };
    release = () => gpu.destroy();
    how = 'WebGPU';
  } catch (error) {
    const cpu = new HapDecoder();
    const context = canvas.getContext('2d')!;
    show = async (sample) => {
      const { rgba } = await cpu.decode(sample, width, height);
      context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    };
    release = () => cpu.close();
    how = `CPU (${error instanceof Error ? error.message : String(error)})`;
  }
  stop = () => {
    running = false;
    release();
  };
  status.textContent += `Playing ${format}, ${width}x${height}, ${frameCount} frames at ${fps.toFixed(2)} fps, decoded on ${how}.`;

  const start = performance.now();
  let shown = -1;
  const tick = async (): Promise<void> => {
    if (!running) return;
    const index = reader.frameAt(((performance.now() - start) / 1000) % duration);
    if (index !== shown) {
      shown = index;
      const sample = await reader.readFrame(index);
      if (!running) return;
      await show(sample);
    }
    requestAnimationFrame(() => void tick().catch(report));
  };
  void tick().catch(report);
}

async function run(): Promise<void> {
  status.textContent = 'Encoding…';
  const format = document.querySelector<HTMLSelectElement>('#format')!.value as HapFormat;
  const movie = await encode(format);
  download.href = URL.createObjectURL(movie);
  download.download = `hap-web-${format}.mov`;
  download.hidden = false;
  await play(movie);
}

function report(error: unknown): void {
  status.textContent = `Failed: ${error instanceof Error ? error.message : String(error)}`;
}

document.querySelector('#encode')!.addEventListener('click', () => void run().catch(report));
document.querySelector<HTMLInputElement>('#file')!.addEventListener('change', (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  status.textContent = '';
  void play(file).catch(report);
});
void run().catch(report);
