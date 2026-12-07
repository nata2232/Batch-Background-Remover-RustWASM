import type { BatchErrorCode, WorkerStatusCode } from '../core/types';
import type { Pass2CropPlan } from './inferenceMath';

const HEADER_PEEK_BYTES = 65536;

export class ImageDecodeError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageDecodeError';
    this.code = code;
  }
}

export interface DecodedWarpForInference {
  rgba: Uint8ClampedArray;
  targetSize: number;
  originalWidth: number;
  originalHeight: number;
  workingWidth: number;
  workingHeight: number;
  warnings: BatchErrorCode[];
  /** Present ONLY when HEIC/HEIF was decoded via lazy WASM so optical.worker avoids decoding twice. */
  heicRgbaBuffer?: ArrayBuffer;
}

export function clampImageDimensions(
  width: number,
  height: number,
  maxLongEdgePx: number,
): { width: number; height: number; downscaled: boolean } {
  const longEdge = Math.max(width, height);
  if (longEdge <= maxLongEdgePx || maxLongEdgePx <= 0) {
    return { width, height, downscaled: false };
  }
  const scale = maxLongEdgePx / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    downscaled: true,
  };
}

export function isSvgInput(header: Uint8Array, mimeType: string, filename: string): boolean {
  if (mimeType.toLowerCase() === 'image/svg+xml' || filename.toLowerCase().endsWith('.svg')) {
    return true;
  }
  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(header.subarray(0, Math.min(header.length, 512)))
    .trimStart()
    .toLowerCase();
  return text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'));
}

export function isHeicMagicBytes(header: Uint8Array): boolean {
  if (header.length < 12) return false;
  // ISO BMFF box header: bytes 4..8 === "ftyp"
  if (header[4] !== 0x66 || header[5] !== 0x74 || header[6] !== 0x79 || header[7] !== 0x70) {
    return false;
  }
  const boxSize = Math.min(
    header.length,
    ((header[0] ?? 0) << 24) |
      ((header[1] ?? 0) << 16) |
      ((header[2] ?? 0) << 8) |
      (header[3] ?? 0),
  );
  const scanEnd = boxSize >= 12 ? boxSize : Math.min(header.length, 32);
  const brandStr = new TextDecoder('ascii').decode(header.subarray(8, scanEnd)).toLowerCase();
  return (
    brandStr.includes('heic') ||
    brandStr.includes('heix') ||
    brandStr.includes('hevc') ||
    brandStr.includes('hevx') ||
    brandStr.includes('mif1') ||
    brandStr.includes('msf1')
  );
}

/**
 * Inspects JPEG Start-of-Frame (SOF) markers to detect 4-component CMYK/YCCK JPEGs
 * which browsers fail or mis-render during bitmap decode.
 */
export function isJpegCmyk(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return false;
  }

  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset++;

    // Standalone markers without payload length
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      (marker >= 0xd0 && marker <= 0xd7) ||
      marker === 0x01
    ) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segmentLen = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
    if (segmentLen < 2) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);

    if (isSof && offset + 8 < bytes.length) {
      // Layout inside SOF segment: [lenHi, lenLo, precision, hHi, hLo, wHi, wLo, numComponents]
      const numComponents = bytes[offset + 7] ?? 0;
      return numComponents === 4;
    }

    // Stop scanning once entropy-coded SOS starts
    if (marker === 0xda) {
      break;
    }
    offset += segmentLen;
  }

  return false;
}

export function isAnimatedImageHeader(bytes: Uint8Array): boolean {
  // 1. GIF (GIF87a / GIF89a) with >= 2 Graphic Control Extensions (0x21 0xF9 0x04)
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    let gceCount = 0;
    for (let i = 13; i + 2 < bytes.length; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04) {
        gceCount++;
        if (gceCount >= 2) return true;
      }
    }
    return false;
  }

  // 2. APNG: PNG magic + "acTL" chunk before "IDAT"
  if (
    bytes.length >= 32 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const len =
        ((bytes[offset] ?? 0) << 24) |
        ((bytes[offset + 1] ?? 0) << 16) |
        ((bytes[offset + 2] ?? 0) << 8) |
        (bytes[offset + 3] ?? 0);
      const chunkType = String.fromCharCode(
        bytes[offset + 4] ?? 0,
        bytes[offset + 5] ?? 0,
        bytes[offset + 6] ?? 0,
        bytes[offset + 7] ?? 0,
      );
      if (chunkType === 'acTL') return true;
      if (chunkType === 'IDAT') return false;
      if (len < 0) break;
      offset += 12 + len;
    }
    return false;
  }

  // 3. Animated WebP: RIFF....WEBP + VP8X animation flag (bit 1) or ANIM chunk
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const fourCc = String.fromCharCode(
      bytes[12] ?? 0,
      bytes[13] ?? 0,
      bytes[14] ?? 0,
      bytes[15] ?? 0,
    );
    if (fourCc === 'VP8X' && bytes.length >= 21) {
      const flags = bytes[20] ?? 0;
      return (flags & 0x02) !== 0;
    }
  }

  return false;
}

interface LibheifImage {
  get_width: () => number;
  get_height: () => number;
  display: (
    imageData: { data: Uint8ClampedArray; width: number; height: number },
    callback: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void,
  ) => void;
  free?: () => void;
}

interface LibheifInstance {
  HeifDecoder: new () => { decode: (data: Uint8Array) => LibheifImage[] };
}

let lazyLibheifPromise: Promise<LibheifInstance> | null = null;

async function getLazyLibheif(): Promise<LibheifInstance> {
  if (!lazyLibheifPromise) {
    lazyLibheifPromise = import('libheif-js/libheif-wasm/libheif-bundle.mjs').then((mod) => {
      const factory = (mod as { default?: unknown }).default ?? mod;
      const instance =
        typeof factory === 'function' ? (factory as () => LibheifInstance)() : factory;
      return instance as LibheifInstance;
    });
  }
  return lazyLibheifPromise;
}

export async function decodeHeicViaLazyWasm(
  file: File,
  maxLongEdgePx: number,
  onStatus?: (code: WorkerStatusCode) => void,
): Promise<{
  rgba: Uint8ClampedArray;
  originalWidth: number;
  originalHeight: number;
  workingWidth: number;
  workingHeight: number;
  downscaled: boolean;
}> {
  onStatus?.('HEIC_DECODING');
  try {
    const libheif = await getLazyLibheif();
    const fileBytes = new Uint8Array(await file.arrayBuffer());
    const decoder = new libheif.HeifDecoder();
    const images = decoder.decode(fileBytes);
    const primary = images[0];
    if (!primary) {
      throw new ImageDecodeError('DECODE_HEIC_FAILED', 'No image frame found inside HEIC file');
    }

    const originalWidth = primary.get_width();
    const originalHeight = primary.get_height();
    const rawBuffer = new Uint8ClampedArray(originalWidth * originalHeight * 4);

    try {
      await new Promise<void>((resolve, reject) => {
        primary.display(
          { data: rawBuffer, width: originalWidth, height: originalHeight },
          (displayData) => {
            if (!displayData) {
              reject(new Error('libheif display returned null'));
              return;
            }
            resolve();
          },
        );
      });
    } finally {
      primary.free?.();
    }

    const clamped = clampImageDimensions(originalWidth, originalHeight, maxLongEdgePx);
    if (!clamped.downscaled) {
      return {
        rgba: rawBuffer,
        originalWidth,
        originalHeight,
        workingWidth: originalWidth,
        workingHeight: originalHeight,
        downscaled: false,
      };
    }

    // Safely downscale ultra-high-res HEIC once via temporary OffscreenCanvas
    const srcImageData = new ImageData(rawBuffer, originalWidth, originalHeight);
    const bitmap = await createImageBitmap(srcImageData, { premultiplyAlpha: 'none' });
    try {
      const canvas = new OffscreenCanvas(clamped.width, clamped.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to obtain 2d context for HEIC downscale');
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, clamped.width, clamped.height);
      const scaled = ctx.getImageData(0, 0, clamped.width, clamped.height);
      return {
        rgba: scaled.data,
        originalWidth,
        originalHeight,
        workingWidth: clamped.width,
        workingHeight: clamped.height,
        downscaled: true,
      };
    } finally {
      bitmap.close();
    }
  } catch (err) {
    if (err instanceof ImageDecodeError) throw err;
    throw new ImageDecodeError('DECODE_HEIC_FAILED', 'Lazy HEIC WASM decode failed', {
      cause: err,
    });
  }
}

function warpBitmapToSquare(
  bitmap: ImageBitmap,
  targetSize: number,
  crop?: { sx: number; sy: number; sw: number; sh: number },
): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(targetSize, targetSize);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new ImageDecodeError('DECODE_CORRUPT', 'Unable to initialize OffscreenCanvas 2D');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // Direct bilinear warp (strictly NO letterboxing)
  if (crop) {
    ctx.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetSize, targetSize);
  } else {
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, targetSize, targetSize);
  }
  return ctx.getImageData(0, 0, targetSize, targetSize).data;
}

/**
 * Worker-only image decoder for Pass 1 inference.
 * Always closes ImageBitmap immediately after warping to targetSize x targetSize
 * so full-resolution RGBA buffers are never held simultaneously with GPU tensors.
 */
export async function decodeForInference(
  file: File,
  targetSize: number,
  maxLongEdgePx: number,
  onStatus?: (code: WorkerStatusCode) => void,
): Promise<DecodedWarpForInference> {
  const warnings: BatchErrorCode[] = [];
  const headerBuf = await file.slice(0, HEADER_PEEK_BYTES).arrayBuffer();
  const header = new Uint8Array(headerBuf);

  if (isSvgInput(header, file.type, file.name)) {
    throw new ImageDecodeError('UNSUPPORTED_SVG', `SVG file skipped: ${file.name}`);
  }
  if (isJpegCmyk(header)) {
    throw new ImageDecodeError('DECODE_CMYK', `CMYK JPEG detected: ${file.name}`);
  }
  if (isAnimatedImageHeader(header)) {
    warnings.push('ANIMATED_FIRST_FRAME_EXTRACTED');
  }

  const isHeic = isHeicMagicBytes(header) || /\.(heic|heif)$/i.test(file.name);

  try {
    const bitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
    });
    try {
      const originalWidth = bitmap.width;
      const originalHeight = bitmap.height;
      const clamped = clampImageDimensions(originalWidth, originalHeight, maxLongEdgePx);
      if (clamped.downscaled) {
        warnings.push('DOWNSCALED_LARGE_IMAGE');
      }
      const rgba = warpBitmapToSquare(bitmap, targetSize);
      return {
        rgba,
        targetSize,
        originalWidth,
        originalHeight,
        workingWidth: clamped.width,
        workingHeight: clamped.height,
        warnings,
      };
    } finally {
      bitmap.close();
    }
  } catch (nativeErr) {
    if (!isHeic) {
      throw new ImageDecodeError('DECODE_CORRUPT', `Native image decode failed: ${file.name}`, {
        cause: nativeErr,
      });
    }

    // Lazy WASM HEIC decode (decoded once and returned for zero-copy handoff to optical.worker)
    const heic = await decodeHeicViaLazyWasm(file, maxLongEdgePx, onStatus);
    if (heic.downscaled) {
      warnings.push('DOWNSCALED_LARGE_IMAGE');
    }

    const heicCopy = new Uint8ClampedArray(heic.rgba.byteLength);
    heicCopy.set(heic.rgba);
    const bitmap = await createImageBitmap(
      new ImageData(heicCopy, heic.workingWidth, heic.workingHeight),
      { premultiplyAlpha: 'none' },
    );
    try {
      const warped = warpBitmapToSquare(bitmap, targetSize);
      const heicOut = new Uint8Array(new ArrayBuffer(heic.rgba.byteLength));
      heicOut.set(heic.rgba);
      return {
        rgba: warped,
        targetSize,
        originalWidth: heic.originalWidth,
        originalHeight: heic.originalHeight,
        workingWidth: heic.workingWidth,
        workingHeight: heic.workingHeight,
        warnings,
        heicRgbaBuffer: heicOut.buffer,
      };
    } finally {
      bitmap.close();
    }
  }
}

/**
 * Worker-only crop decoder for Safe Pass 2 (Crop-to-Subject).
 * Supports both standard files (re-decoded & closed immediately before GPU) and
 * pre-decoded HEIC RGBA buffers (avoiding double WASM HEIC decode).
 */
export async function decodeCropForPass2(
  file: File,
  crop: Pass2CropPlan,
  targetSize: number,
  heicRgba?: { buffer: ArrayBuffer; width: number; height: number },
): Promise<Uint8ClampedArray> {
  if (heicRgba) {
    const view = new Uint8ClampedArray(heicRgba.buffer.slice(0));
    const bitmap = await createImageBitmap(new ImageData(view, heicRgba.width, heicRgba.height), {
      premultiplyAlpha: 'none',
    });
    try {
      return warpBitmapToSquare(bitmap, targetSize, {
        sx: Math.round(crop.nx0 * bitmap.width),
        sy: Math.round(crop.ny0 * bitmap.height),
        sw: Math.max(1, Math.round((crop.nx1 - crop.nx0) * bitmap.width)),
        sh: Math.max(1, Math.round((crop.ny1 - crop.ny0) * bitmap.height)),
      });
    } finally {
      bitmap.close();
    }
  }

  const bitmap = await createImageBitmap(file, {
    imageOrientation: 'from-image',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'default',
  });
  try {
    return warpBitmapToSquare(bitmap, targetSize, {
      sx: Math.round(crop.nx0 * bitmap.width),
      sy: Math.round(crop.ny0 * bitmap.height),
      sw: Math.max(1, Math.round((crop.nx1 - crop.nx0) * bitmap.width)),
      sh: Math.max(1, Math.round((crop.ny1 - crop.ny0) * bitmap.height)),
    });
  } finally {
    bitmap.close();
  }
}
