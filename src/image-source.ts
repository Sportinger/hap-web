// The frame types the encoders accept, and how to get RGBA pixels from them.

/** Tightly packed RGBA8 pixels, straight alpha. ImageData fits this shape. */
export interface RawImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Everything addFrame() and the GPU encoder accept as a frame. */
export type HapImageSource =
  | RawImage
  | VideoFrame
  | ImageBitmap
  | HTMLCanvasElement
  | OffscreenCanvas
  | HTMLVideoElement
  | HTMLImageElement;

export function isRawImage(source: HapImageSource): source is RawImage {
  const data = (source as Partial<RawImage>).data;
  return data instanceof Uint8Array || data instanceof Uint8ClampedArray;
}

/** Pixel size of any supported source. */
export function sourceSize(source: HapImageSource): { width: number; height: number } {
  if ('displayWidth' in source) return { width: source.displayWidth, height: source.displayHeight };
  if ('videoWidth' in source) return { width: source.videoWidth, height: source.videoHeight };
  if ('naturalWidth' in source) return { width: source.naturalWidth, height: source.naturalHeight };
  return { width: source.width, height: source.height };
}

/**
 * RGBA8 pixels of a source, straight alpha. Raw pixels come back as they are.
 * Everything else goes through a 2D canvas, which stores premultiplied pixels:
 * colors under low alpha lose precision, so pass raw pixels when that matters.
 * VideoFrame.copyTo({ format: 'RGBA' }) is no way around the canvas yet:
 * Firefox 159 returns wrong colors for BGRA, RGBX and I420A frames with alpha.
 */
export function readPixels(source: HapImageSource): Uint8Array | Uint8ClampedArray {
  if (isRawImage(source)) return source.data;
  const { width, height } = sourceSize(source);
  if (typeof OffscreenCanvas === 'undefined') throw new Error('reading this frame type needs OffscreenCanvas; pass raw RGBA pixels instead');
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('could not create a 2D canvas to read the frame');
  context.drawImage(source as CanvasImageSource, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}
