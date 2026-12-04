# hap-web: notes for coding agents

Instructions for anyone changing this repository, agent or human. `CLAUDE.md` imports this file.

hap-web is a TypeScript library for the HAP video codec in the browser: a BC1/BC3/BC4 encoder on WebGPU and on the CPU, decoders for both, Snappy, and a QuickTime reader and writer. `README.md` says what it does for users; read it first.

## Commands

| Command | What it does |
|---|---|
| `npm run typecheck` | Type-checks `src`, `test` and `examples` (the scripts are plain `.mjs` and are not checked), and fails if `src/worker-source.ts` is stale. |
| `npm test` | Unit tests. With `ffmpeg` and `ffprobe` installed, also interop both ways with FFmpeg's HAP. Pins the CPU encoder's output with digests. |
| `HAP_WEB_SAMPLES=1 npm test` | Also decodes HAP files from other encoders. Needs `ffmpeg`; downloads FFmpeg's FATE samples once into `HAP_WEB_SAMPLES_DIR` (default: the temp directory). |
| `npm run test:browser` | The pages under `test/browser` in a real browser: WebGPU against CPU, workers, frame order, device loss, strict CSP. Builds `dist/worker.js` itself. |
| `npm run test:package` | Builds, packs, installs the tarball into an empty project and uses it: ESM, `require()`, worker script, types. |
| `npm run build` | Regenerates `src/worker-source.ts`, then writes `dist/`. `test:package` and `quality` run it first. |
| `npm run bench` / `npm run quality` | Speed in Chrome on this machine / PSNR against FFmpeg on the Kodak photos. |
| `npm run example` | Serves `examples/` (encode and play in the browser), always on port 5204. |

`npm run test:browser` and `bench` serve the repository on port 5204 (`HAP_WEB_PORT` changes it). The check pages post their results back to the script, so there is no browser automation and no browser download. Which browser runs them:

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
| `src/timeout.ts` | `withTimeout`, for browser calls that may never answer. |
| `test/*.test.ts` | Unit tests (vitest, Node). `test/pure-helpers.ts` has the test pictures, PSNR and the byte comparison; the browser pages use them too. |
| `test/browser/checks.ts`, `csp.ts`, `bench.ts` | The browser pages: checks (GPU against CPU is compared here), strict CSP, speed. `harness.ts` reports to the runner. |
| `scripts/` | `build-worker.mjs` (worker bundle), `browser-test.mjs` (runs the browser pages), `pack-check.mjs` (package as a consumer), `quality.mjs` (PSNR against FFmpeg). |
| `examples/` | The encode-and-play page. |

## Rules that are easy to break

1. **CPU and GPU encoders write the same bytes.** `src/bc-encode.ts` and `ENCODE_WGSL` in `src/gpu-shaders.ts` mirror each other step by step in integer arithmetic. Change both together. Nothing that decides an output bit may use `f32`, and every intermediate value must stay below 2^31, because WGSL has `i32` where JavaScript has doubles. `HapEncoder` relies on this when it continues on the CPU after losing the GPU device. Two checks hold it: `npm test` pins the CPU output with digests (`test/codec.test.ts`, "encoder output"), so any change of the bytes shows up there, and only `npm run test:browser` compares GPU with CPU, on smooth, photo-like and random frames. After an intended change: both browser runs green, `npm run quality`, then update the digests and the quality numbers here and in `README.md`.
2. **`src/worker-source.ts` is generated.** After changing anything the worker imports (`worker.ts`, `worker-core.ts`, `codec.ts`, `frame.ts`, `snappy.ts`, `bc-*.ts`, `formats.ts`), run `npm run build` and commit the result. `npm run typecheck` and `npm test` fail when it is stale. `npm run build` and everything that runs it regenerate the file without a word, so look at `git status` before you commit.
3. **No runtime dependencies**, and no Node imports under `src/`. The same files run in browsers, workers and Node.
4. **Nothing fails silently.** A fallback sets a reason (`gpuFallbackReason`, `gpuCopyFallbackReason`, `workerFallbackReason`, `lost`). Where it is a surprise (a GPU import that fails, workers that do not start, a lost device) it also warns once on the console; where it is the normal case (no WebGPU, Node without workers) the reason is enough. An error says what was wrong and what was expected. Data from files is checked before it sizes an allocation.
5. **WebGPU usage flags come from `src/gpu-constants.ts`**, not from the `GPUTextureUsage` and `GPUBufferUsage` globals: TypeScript's DOM library does not declare those.
6. **The container follows FFmpeg's mov muxer.** `test/ffmpeg.test.ts` checks that FFmpeg reads our files without a warning and that we read FFmpeg's.
7. **`src/index.ts` is the API.** A changed or removed export is a breaking change; the API block in `README.md` lists the main ones and has to follow. Every export needs a doc comment at its declaration (`test/api-docs.test.ts`).
8. **Frames keep the order of the `addFrame` calls**, awaited or not. `HapEncoder` runs `addFrame` and `finish` one after the other (`inOrder`) and writes finished frames from the front of its queue; workers finish in any order. `test/encoder-workers.test.ts` holds this. A worker that dies mid-movie takes its frames with it, so the encoder fails and closes instead of writing a movie with holes.
9. **No code from other projects.** Everything here is our own code, which is what lets the repository be MIT. FFmpeg is LGPL: read its sources to learn what a file must look like, and write the code yourself. The same goes for Vidvox's reference code and for other encoders. If foreign code is ever needed, ask the owner first: it brings its own license and notice.

## Checking a change

- Codec or container: `npm test` with ffmpeg installed. Without it the interop tests are skipped, and a skipped test proves nothing.
- Anything in a `gpu-*` file, the worker or the pool: `npm run test:browser` on a real GPU if you have one, and for shaders also with `HAP_WEB_BROWSER=firefox`.
- `package.json`, the build or exported types: `npm run test:package`.
- The block encoder: the digests in `npm test` tell you that the bytes changed, `npm run test:browser` that GPU and CPU still agree, and `npm run quality` whether the picture got better. It must not drop below 36.1 dB for HAP and 42.0 dB for HAP Q (24 Kodak photos, downloaded on first run); `npm run bench` shows what a change costs.

CI (`.github/workflows/ci.yml`) runs typecheck, the unit tests with ffmpeg and the sample files, the package check and the browser checks on SwiftShader.

## References

- HAP: https://github.com/Vidvox/hap/blob/master/documentation/HapVideoDRAFT.md
- QuickTime File Format: https://developer.apple.com/documentation/quicktime-file-format
- FFmpeg: `libavcodec/hapdec.c`, `libavcodec/hapenc.c`, `libavformat/movenc.c` (read them for behavior only, see rule 9)
- Sample files from other encoders: https://fate-suite.ffmpeg.org/hap/

## Releases

The package is `hap-web` on npm, the repository is public, and every push to `main` is visible to everyone. Publishing happens only on the owner's request. A release is, in this order:

1. Set the version in `package.json` (and `package-lock.json`: `npm install --package-lock-only`), commit, push, wait for green CI.
2. `npm publish`. It runs typecheck, the tests and the package check first. npm then asks for the owner's security key in the browser, which needs a terminal: an agent cannot finish this step alone.
3. Tag the commit `vX.Y.Z`, push the tag, and write a GitHub release with what changed for users.
4. Install the new version from npm into an empty folder and use it once.
