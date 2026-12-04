# hap-web

HAP video in the browser. Encodes on WebGPU or the CPU, decodes to RGBA or straight into GPU textures, reads and writes QuickTime files. No FFmpeg, no server, no dependencies.

HAP is the GPU-friendly codec of media servers and VJ tools (Resolume, TouchDesigner, disguise, VDMX). Making it usually takes FFmpeg or a native codec.

Live in [MasterSelects](https://www.masterselects.com): Export → HAP GPU, and HAP files import into the timeline.

```sh
npm install hap-web
```

## Encode

```ts
import { HapEncoder } from 'hap-web';

const encoder = await HapEncoder.create({ format: 'hap-q', width: 1920, height: 1080, fps: 25 });
for (const frame of frames) {
  await encoder.addFrame(frame); // VideoFrame, ImageBitmap, canvas, <video>, <img>, ImageData or { data, width, height }
  frame.close?.();
}
encoder.setAudio({ samples: pcm16, sampleRate: 48000, channels: 2 }); // optional
const movie: Blob = await encoder.finish();
```

`encoder.backend` is `'webgpu'` or `'cpu'`; `gpuFallbackReason` says why the GPU was not used.

## Decode

```ts
import { HapMovReader, HapGpuDecoder, HapDecoder } from 'hap-web';

const reader = await HapMovReader.open(file); // Blob, File or ArrayBuffer; reads only what it needs
const { width, height, frameCount, fps, format } = reader.info;

// WebGPU: BC blocks go to the GPU as they are; only Snappy runs on the CPU.
const gpu = await HapGpuDecoder.create({ width, height });
gpu.decode(await reader.readFrame(reader.frameAt(seconds)));
gpu.drawTo(canvas.getContext('webgpu')); // canvas configured with gpu.device; or use gpu.texture

// CPU in workers, RGBA8 out.
const cpu = new HapDecoder();
const { rgba } = await cpu.decode(await reader.readFrame(0), width, height);
```

## Formats

| `format` | FourCC | Texture | Alpha |
|---|---|---|---|
| `hap` | Hap1 | BC1 | no |
| `hap-alpha` | Hap5 | BC3 | yes |
| `hap-q` | HapY | scaled YCoCg in BC3 | no |
| `hap-q-alpha` | HapM | scaled YCoCg in BC3 + BC4 alpha | yes |
| `hap-alpha-only` | HapA | BC4 (the matte, decoded as gray) | – |

HAP R (BC7) is not supported.

## Notes

- Encoder quality is that of a fast realtime encoder (range fit per 4×4 block). The GPU and CPU paths write identical bytes.
- Frames are split into Snappy chunks of about 1 MiB (`chunks` option) so players can decode one frame on several threads.
- Workers start from a Blob URL, so bundlers need no setup. With a CSP that blocks `blob:` workers, pass `workerUrl`.
- Canvas-type inputs pass through premultiplied alpha. For exact alpha, give raw RGBA.
- If the GPU cannot import a frame type directly, the encoder reads it through a canvas and reports why in `gpuCopyFallbackReason`.
- `HapGpuDecoder` needs `texture-compression-bc`, which desktop GPUs have and most phones lack. `HapDecoder` works everywhere.
- The reader handles `.mov` and `.mp4`, but not fragmented MP4 or edit lists. It lists the sound track and does not decode it. The writer stores 16-bit PCM; `pcm16FromChannels` converts `AudioBuffer` data.
- In Node everything except the GPU classes works, on the calling thread.
- TypeScript: the GPU types come from `@webgpu/types`.
- 1080p test pattern on an AMD RDNA 3 GPU: encodes HAP at 160 fps and HAP Q at 140 fps; the GPU decoder plays 250 and 90 fps.

Lower level, also exported: `encodeHapFrame` / `decodeHapFrame` for single frames, `buildHapFrame` / `parseHapFrame`, `encodeTexture` / `decodeTexture`, Snappy, `HapMovWriter`, `HapGpuEncoder`.

## Tests

`npm test` runs the unit tests and, with `ffmpeg` installed, checks both ways against FFmpeg's HAP. `npm run test:browser` runs the WebGPU checks in Chrome.

## License

MIT. HAP is by Vidvox ([specification](https://github.com/Vidvox/hap)). The code was written for MasterSelects and extracted from it.
