# hap-web: notes for coding agents

Instructions for anyone changing this repository, agent or human. `CLAUDE.md` imports this file.

hap-web is a TypeScript library for the HAP video codec in the browser: a BC1/BC3/BC4 encoder on WebGPU and on the CPU, decoders for both, Snappy, and a QuickTime reader and writer. `README.md` says what it does for users; read it first.

## Commands

| Command | What it does |
|---|---|
| `npm run typecheck` | Type-checks `src`, `test`, `examples` and `scripts`, and fails if `src/worker-source.ts` is stale. |
| `npm test` | Unit tests. With `ffmpeg` and `ffprobe` installed, also interop both ways with FFmpeg's HAP. |
| `HAP_WEB_SAMPLES=1 npm test` | Also decodes HAP files from other encoders (downloads FFmpeg's FATE samples). |
| `npm run test:browser` | The pages under `test/browser` in a real browser: WebGPU against CPU, workers, frame order, device loss, strict CSP. |
| `npm run test:package` | Builds, packs, installs the tarball into an empty project and uses it: ESM, `require()`, worker script, types. |
| `npm run build` | Regenerates `src/worker-source.ts`, then writes `dist/`. |
| `npm run bench` / `npm run quality` | Speed in Chrome on this machine / PSNR against FFmpeg on the Kodak photos. |
| `npm run example` | Serves `examples/` (encode and play in the browser). |

`npm run test:browser`, `bench` and `example` serve the repository on port 5204 (`HAP_WEB_PORT` changes it). The check pages post their results back to the script, so there is no browser automation and no browser download. Which browser runs them:

- Chrome on the real GPU, without a window, when `gamescope` is installed (Linux). This is the default.
- `HAP_WEB_CHROME=headless`: Chrome's software WebGPU (SwiftShader). CI runs this.
- `HAP_WEB_BROWSER=firefox`: headless Firefox. Its WGSL compiler (Naga) is not Chrome's (Tint), which makes it the second opinion on shader changes.
- `CHROME=<path>` and `FIREFOX=<path>` pick the binary.

A check the browser cannot run is reported as `skip` with the reason, never as passed.

## Layout

| File | Role |
|---|---|
| `src/index.ts` | The public API. Everything else is internal. |
| `src/formats.ts` | The five HAP flavors, their FourCCs and texture planes. |
| `src/bc-encode.ts`, `src/bc-decode.ts` | BC block compression and decompression on the CPU. |
| `src/gpu-shaders.ts` | WGSL: the encoder as compute shader, the decoder as fragment shader, the canvas blit. |
| `src/gpu-encoder.ts`, `src/gpu-decoder.ts`, `src/gpu-device.ts`, `src/gpu-constants.ts` | The WebGPU classes, device request with limits, usage flags. |
| `src/image-source.ts` | The frame types the encoders accept and how their pixels are read. |
| `src/snappy.ts`, `src/frame.ts` | Snappy, and the HAP frame container (sections, chunks). |
| `src/codec.ts` | One frame in, one sample out, and back. Synchronous, runs anywhere. |
| `src/mov-writer.ts`, `src/mov-reader.ts` | QuickTime files. |
| `src/worker.ts`, `src/worker-core.ts`, `src/worker-pool.ts` | The worker, what it runs, and the pool with its inline fallback. |
| `src/worker-source.ts` | Generated: the bundled worker as a string. |
| `src/encoder.ts`, `src/decoder.ts` | `HapEncoder` and `HapDecoder`, which tie the parts together. |

## Rules that are easy to break

1. **CPU and GPU encoders write the same bytes.** `src/bc-encode.ts` and `ENCODE_WGSL` in `src/gpu-shaders.ts` mirror each other step by step in integer arithmetic. Change both together. Nothing that decides an output bit may use `f32`, and every intermediate value must stay below 2^31, because WGSL has `i32` where JavaScript has doubles. `npm run test:browser` compares the two on smooth, photo-like and random frames. `HapEncoder` relies on this when it continues on the CPU after losing the GPU device.
2. **`src/worker-source.ts` is generated.** After changing anything the worker imports (`worker.ts`, `worker-core.ts`, `codec.ts`, `frame.ts`, `snappy.ts`, `bc-*.ts`, `formats.ts`), run `npm run build` and commit the result. `npm run typecheck` fails when it is stale.
3. **No runtime dependencies**, and no Node imports under `src/`. The same files run in browsers, workers and Node.
4. **Nothing fails silently.** A fallback sets a reason (`gpuFallbackReason`, `gpuCopyFallbackReason`, `workerFallbackReason`, `lost`) and warns once on the console. An error says what was wrong and what was expected. Data from files is checked before it sizes an allocation.
5. **WebGPU usage flags come from `src/gpu-constants.ts`**, not from the `GPUTextureUsage` and `GPUBufferUsage` globals: TypeScript's DOM library does not declare those.
6. **The container follows FFmpeg's mov muxer.** `test/ffmpeg.test.ts` checks that FFmpeg reads our files without a warning and that we read FFmpeg's.
7. **`src/index.ts` is the API.** A changed or removed export is a breaking change; the API block in `README.md` lists the main ones and has to follow.
8. **Frames keep the order of the `addFrame` calls**, awaited or not. `HapEncoder` runs `addFrame` and `finish` one after the other (`inOrder`) and writes finished frames from the front of its queue; workers finish in any order. `test/encoder-workers.test.ts` holds this.

## Checking a change

- Codec or container: `npm test` with ffmpeg installed. Without it the interop tests are skipped, and a skipped test proves nothing.
- Anything in a `gpu-*` file, the worker or the pool: `npm run test:browser` on a real GPU if you have one, and for shaders also with `HAP_WEB_BROWSER=firefox`.
- `package.json`, the build or exported types: `npm run test:package`.
- The block encoder: `npm run quality` must not drop below 36.1 dB for HAP and 42.0 dB for HAP Q; `npm run bench` shows what a change costs.

CI (`.github/workflows/ci.yml`) runs typecheck, the unit tests with ffmpeg and the sample files, the package check and the browser checks on SwiftShader.

## References

- HAP: https://github.com/Vidvox/hap/blob/master/documentation/HapVideoDRAFT.md
- QuickTime File Format: https://developer.apple.com/documentation/quicktime-file-format
- FFmpeg: `libavcodec/hapdec.c`, `libavcodec/hapenc.c`, `libavformat/movenc.c`
- Sample files from other encoders: https://fate-suite.ffmpeg.org/hap/

## Releases

The version is in `package.json`. Publishing to npm and changing the repository's visibility happen only on the owner's request.
