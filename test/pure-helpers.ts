/** Gradient, a moving disc and an alpha ramp: easy for BC, still not trivial. */
export function synthFrame(width: number, height: number, frame = 0, frames = 10): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const cx = width * (0.25 + 0.5 * (frame / Math.max(1, frames - 1)));
  const cy = height / 2;
  const radius = Math.min(width, height) / 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const inDisc = (x - cx) ** 2 + (y - cy) ** 2 < radius * radius;
      rgba[i] = inDisc ? 230 : Math.round((x / width) * 255);
      rgba[i + 1] = inDisc ? 80 : Math.round((y / height) * 255);
      rgba[i + 2] = inDisc ? 40 : Math.round(((x + y) / (width + height)) * 255);
      rgba[i + 3] = Math.round((x / width) * 255);
    }
  }
  return rgba;
}

export function randomBytes(length: number, seed = 1234567): Uint8Array {
  const out = new Uint8Array(length);
  let s = seed;
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

/** PSNR over the given channels of two RGBA buffers. */
export function psnr(a: Uint8Array, b: Uint8Array, channels: number[] = [0, 1, 2]): number {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 4) {
    for (const c of channels) {
      const d = a[i + c] - b[i + c];
      sum += d * d;
      count++;
    }
  }
  return sum === 0 ? Infinity : 10 * Math.log10((255 * 255 * count) / sum);
}

/** Byte comparison that stays cheap for large buffers (toEqual diffs can exhaust memory). */
export function sameBytes(a: Uint8Array, b: Uint8Array): string {
  if (a.length !== b.length) return `length ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return `first difference at byte ${i}: ${a[i]} vs ${b[i]}`;
  return 'same';
}
