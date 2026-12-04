// HAP flavors, their QuickTime FourCCs and the BC texture planes each one stores.

/** A HAP flavor. */
export type HapFormat = 'hap' | 'hap-alpha' | 'hap-q' | 'hap-q-alpha' | 'hap-alpha-only';

/** A BC texture plane inside a HAP frame. */
export type HapTexture = 'bc1' | 'bc3' | 'ycocg-bc3' | 'bc4-alpha';

/** All supported flavors, in the order of the table in the README. */
export const HAP_FORMATS: readonly HapFormat[] = [
  'hap',
  'hap-alpha',
  'hap-q',
  'hap-q-alpha',
  'hap-alpha-only',
];

const FOURCC: Record<HapFormat, string> = {
  'hap': 'Hap1',
  'hap-alpha': 'Hap5',
  'hap-q': 'HapY',
  'hap-q-alpha': 'HapM',
  'hap-alpha-only': 'HapA',
};

const TEXTURES: Record<HapFormat, readonly HapTexture[]> = {
  'hap': ['bc1'],
  'hap-alpha': ['bc3'],
  'hap-q': ['ycocg-bc3'],
  'hap-q-alpha': ['ycocg-bc3', 'bc4-alpha'],
  'hap-alpha-only': ['bc4-alpha'],
};

const LABEL: Record<HapFormat, string> = {
  'hap': 'HAP',
  'hap-alpha': 'HAP Alpha',
  'hap-q': 'HAP Q',
  'hap-q-alpha': 'HAP Q Alpha',
  'hap-alpha-only': 'HAP Alpha-Only',
};

/** Sample-description FourCC as written to the movie (case matters to some players). */
export function hapFourCC(format: HapFormat): string {
  return FOURCC[format];
}

/** HAP flavor for a FourCC, case-insensitive; undefined for anything else. */
export function hapFormatFromFourCC(fourCC: string): HapFormat | undefined {
  const lower = fourCC.trim().toLowerCase();
  return HAP_FORMATS.find((format) => FOURCC[format].toLowerCase() === lower);
}

/** Texture planes of a flavor, in frame order. */
export function hapTextures(format: HapFormat): readonly HapTexture[] {
  return TEXTURES[format];
}

/** The name people know the flavor by, e.g. 'HAP Q Alpha'. */
export function hapFormatLabel(format: HapFormat): string {
  return LABEL[format];
}

/** Whether decoded frames carry a meaningful alpha channel. */
export function hapHasAlpha(format: HapFormat): boolean {
  return format === 'hap-alpha' || format === 'hap-q-alpha';
}

/** Whether `value` is one of HAP_FORMATS. */
export function isHapFormat(value: unknown): value is HapFormat {
  return typeof value === 'string' && (HAP_FORMATS as readonly string[]).includes(value);
}

/** Bytes per 4x4 block of a texture plane. */
export function bytesPerBlock(texture: HapTexture): number {
  return texture === 'bc1' || texture === 'bc4-alpha' ? 8 : 16;
}

export function blockCounts(width: number, height: number): { blocksX: number; blocksY: number } {
  return {
    blocksX: Math.max(1, Math.ceil(width / 4)),
    blocksY: Math.max(1, Math.ceil(height / 4)),
  };
}

/** Byte length of one texture plane at the given picture size. */
export function textureByteLength(texture: HapTexture, width: number, height: number): number {
  const { blocksX, blocksY } = blockCounts(width, height);
  return blocksX * blocksY * bytesPerBlock(texture);
}

/** Chunk count that lets players decode one frame on several threads (about 1 MiB per chunk, at most 16). */
export function autoChunkCount(textureBytes: number): number {
  return Math.max(1, Math.min(16, Math.ceil(textureBytes / (1 << 20))));
}

export function assertDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`HAP needs positive integer dimensions, got ${width}x${height}`);
  }
  if (width > 16384 || height > 16384) {
    throw new Error(`HAP dimensions above 16384 are not supported, got ${width}x${height}`);
  }
}
