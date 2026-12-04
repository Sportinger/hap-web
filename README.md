# hap-web

[![npm](https://img.shields.io/npm/v/hap-web)](https://www.npmjs.com/package/hap-web) [![CI](https://github.com/Sportinger/hap-web/actions/workflows/ci.yml/badge.svg)](https://github.com/Sportinger/hap-web/actions/workflows/ci.yml)

HAP video in the browser: encode on WebGPU or the CPU, decode to RGBA or straight into GPU textures, read and write QuickTime files. No FFmpeg, no server, no dependencies.

HAP is the GPU-friendly codec of media servers and VJ tools (Resolume, TouchDesigner, disguise, VDMX, MadMapper). Making or reading it usually takes FFmpeg or a native codec.

In use in [MasterSelects](https://www.masterselects.com), a video editor that runs in the browser: Export → HAP GPU, and HAP files import into the timeline.

```sh
npm install hap-web
```

## Encode

```ts
import { HapEncoder } from 'hap-web';

const encoder = await HapEncoder.create({ format: 'hap-q', width: 1920, height: 1080, fps: 25 });
for (const frame of frames) {
  await encoder.addFrame(frame); // VideoFrame, ImageBitmap, canvas, <video>, <img>, ImageData or { data, width, height }
}
const movie: Blob = await encoder.finish(); // a .mov file
```

The encoder uses WebGPU when it can and the CPU in workers when it cannot. From the same pixels both write the same bytes, so `encoder.backend` (`'webgpu'` or `'cpu'`) only tells you the speed, and `gpuFallbackReason` says why WebGPU is not in use.

The movie has a constant frame rate: frame n is shown at n / fps, so a live source has to be paced by the caller. `{ data, width, height }` is tightly packed RGBA8 in a `Uint8Array` or `Uint8ClampedArray`.

Sound goes in before `finish()` as interleaved 16-bit PCM: `encoder.setAudio({ samples, sampleRate, channels })`. `pcm16FromChannels([left, right])` interleaves `Float32Array` channels, for example from `AudioBuffer.getChannelData()`. Sound and picture both start at zero and keep their own length.

## Decode

```ts
import { HapMovReader, HapGpuDecoder, HapDecoder } from 'hap-web';

const reader = await HapMovReader.open(file); // File, Blob or ArrayBuffer; reads only what it needs
const { width, height, frameCount, fps, duration, format } = reader.info;
const sample = await reader.readFrame(reader.frameAt(seconds));

// WebGPU: the BC blocks go to the GPU as they are, only Snappy runs on the CPU.
const gpu = await HapGpuDecoder.create({ width, height });
gpu.decode(sample);
gpu.drawTo(canvas); // or use gpu.texture (rgba8unorm) in your own pipeline

// CPU, in workers, to RGBA8.
const cpu = new HapDecoder();
const { rgba } = await cpu.decode(sample, width, height);
context2d.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
```

[examples/main.ts](https://github.com/Sportinger/hap-web/blob/main/examples/main.ts) is a complete encoder and player with CPU fallback in about 120 lines. In a clone of the repository, `npm run example` opens it.

## Formats

| `format` | FourCC | Texture | Alpha |
|---|---|---|---|
| `hap` | Hap1 | BC1 | no |
| `hap-alpha` | Hap5 | BC3 | yes |
| `hap-q` | HapY | scaled YCoCg in BC3 | no |
| `hap-q-alpha` | HapM | scaled YCoCg in BC3 + BC4 alpha | yes |
| `hap-alpha-only` | HapA | BC4 (the matte, decoded as gray) | – |

HAP R (BC7) and HAP HDR are not supported.

## API

```ts
HapEncoder.create({ width, height, fps, format = 'hap', chunks = 'auto', gpu = true,
                    workers, workerUrl, maxPendingFrames = 8 }): Promise<HapEncoder>
                                    // fps: whole and NTSC rates are exact, others rounded to 0.001
  addFrame(source): Promise<void>   // resolves once the source is read; frames keep the order of the calls;
                                    // awaiting it bounds memory (it waits while maxPendingFrames are in work)
  setAudio({ samples: Int16Array, sampleRate, channels } | null): void
  finish(): Promise<Blob>           // the movie; closes the encoder, also when it rejects
  close(): void                     // give up without a movie
  backend, gpuFallbackReason, gpuCopyFallbackReason, threads, workerFallbackReason, frameCount

HapMovReader.open(Blob | ArrayBuffer | ArrayBufferView): Promise<HapMovReader>
  info: { format, fourCC, width, height, frameCount, fps, duration, hasAlpha,
          audio: { fourCC, sampleRate, channels } | null }
  readFrame(index): Promise<Uint8Array>   frameAt(seconds): number   frameTime(index): number

HapGpuDecoder.create({ width, height, device? }): Promise<HapGpuDecoder>
  decode(sample): void              // into `texture`
  drawTo(canvas | GPUCanvasContext): void
  readPixels(): Promise<Uint8Array> // RGBA8, for stills and tests
  format                            // HAP flavor of the last frame, e.g. 'hap-q'
  texture, device, lost, destroy()

new HapDecoder({ workers?, workerUrl? })
  decode(sample, width, height): Promise<{ rgba, width, height, format, hasAlpha }>   // width, height from reader.info
  ready, threads, workerFallbackReason, close()

// Single frames, synchronous, also in Node:
encodeHapFrame(rgba, width, height, format, { chunks }?): Uint8Array
decodeHapFrame(sample, width, height, target?): { rgba, width, height, format, hasAlpha }
```

Also exported: `HapMovWriter`, `HapGpuEncoder`, `buildHapFrame` / `parseHapFrame`, `encodeTexture` / `decodeTexture`, `snappyCompress` / `snappyUncompress` / `snappyUncompressedLength`, `pcm16FromChannels`, and the format helpers `HAP_FORMATS`, `hapFourCC`, `hapFormatFromFourCC`, `hapTextures`, `hapHasAlpha`, `hapFormatLabel`, `isHapFormat`. Every export has a doc comment (a test checks that).

## Good to know

- Alpha is straight, in and out. Raw RGBA is exact. Every other source comes through the browser's premultiplied pixels, so colors under low alpha lose a little precision.
- Frames are split into Snappy chunks of about 1 MiB (`chunks`), so players can decode one frame on several threads.
- If the WebGPU device is lost in the middle of an export, the encoder continues on the CPU. `HapGpuDecoder` cannot do that: it throws, `lost` says why, and you create a new one or use `HapDecoder`. A canvas that has shown WebGPU frames cannot get a 2D context, so a CPU fallback needs a new canvas element.
- Workers start from a Blob URL, so bundlers need no setup. If your CSP blocks `blob:` workers, serve a copy of `hap-web/worker` (`dist/worker.js`) and pass its URL as `workerUrl`. Without workers the work runs on the calling thread and `workerFallbackReason` says why.
- If the GPU cannot import a frame type directly, the encoder reads it through a canvas and says why in `gpuCopyFallbackReason`.
- A WebGL or WebGPU canvas is empty once the browser has presented it: call `addFrame(canvas)` in the task that drew it.
- Frames can be up to 16384 px wide and high. Above 8192 px the GPU has to support it, otherwise the CPU does the work.
- FFmpeg cannot decode HAP Q Alpha frames above 16 MiB, which detailed pictures reach from about 11 megapixels. The frames are valid HAP, and the encoder warns when it writes one.
- `HapGpuDecoder` needs `texture-compression-bc`, which desktop GPUs have and most phones lack. `HapDecoder` works everywhere.
- The reader takes `.mov` and `.mp4`, but not fragmented MP4, and it ignores edit lists. It lists the sound track and does not decode it.
- The writer makes one video track at a constant frame rate (NTSC rates are exact) and an optional PCM track. Mono and stereo carry a channel layout, more channels do not.
- Checked in Chrome and Firefox; in both the WebGPU and the CPU encoder match byte for byte. Node 20 and later run everything except the two GPU classes, on the calling thread (no `worker_threads`).
- TypeScript 6 and later know the WebGPU types. With TypeScript 5, add `@webgpu/types` or set `skipLibCheck`.

## Numbers

Quality, as PSNR on the 24 Kodak test photos (`npm run quality`, both decoded by FFmpeg):

| | hap-web | FFmpeg's HAP encoder |
|---|---|---|
| HAP | 36.1 dB | 35.8 dB |
| HAP Q | 42.0 dB | 40.2 dB |

Speed in frames per second on a laptop (Ryzen AI 9 HX 370 with its integrated Radeon 890M, Chrome 158, photo-like frames, CPU with 8 workers; `npm run bench` measures yours):

| | Encode, WebGPU | Encode, CPU | Decode, WebGPU | Decode, CPU |
|---|---|---|---|---|
| 1080p HAP | 140 | 36 | 2900 | 410 |
| 1080p HAP Q | 170 | 26 | 510 | 160 |
| 4K HAP | 60 | 10 | 230 | 99 |
| 4K HAP Q | 44 | 5 | 150 | 36 |

## How it works

Each 4×4 block gets two endpoint colors from the bounding box of its pixels, the box diagonal that fits the block's colors, and two least-squares refinements. The WebGPU compute shader and the CPU code do this in the same integer arithmetic, which is why their output matches byte for byte. Snappy and the QuickTime container are written from scratch in TypeScript.

## Development

In a clone of the repository:

```sh
npm test               # unit tests; with ffmpeg installed also both ways against FFmpeg's HAP
npm run test:browser   # WebGPU, workers and CSP checks in Chrome; HAP_WEB_BROWSER=firefox for Firefox
npm run test:package   # installs the packed tarball and uses it like a consumer
```

[AGENTS.md](https://github.com/Sportinger/hap-web/blob/main/AGENTS.md) has the layout of the code and the rules that are easy to break.

## License

MIT. HAP is by Vidvox, who publish the [specification](https://github.com/Vidvox/hap) under a BSD license. hap-web is an independent implementation and not affiliated with Vidvox. The code was written for MasterSelects and extracted from it.
