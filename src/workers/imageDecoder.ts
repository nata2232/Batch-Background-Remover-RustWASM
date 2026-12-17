import type { BatchErrorCode, WorkerStatusCode } from '../core/types';
import type { Pass2CropPlan } from './inferenceMath';

export const HEADER_PEEK_BYTES = 65536;
export const MAX_INPUT_PIXELS = 64_000_000; // 64 MP hard decompression-bomb ceiling
export const MAX_HEIC_FILE_BYTES = 128 * 1024 * 1024; // 128 MiB cap before HEIC buffer read
const SVG_SCAN_BYTES = 8192;
const MAX_JPEG_SEGMENTS = 256;
const MAX_GIF_SCAN_BYTES = 8 * 1024 * 1024;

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

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface JpegSofInfo {
  width: number;
  height: number;
  isCmyk: boolean;
  exifOrientation: number;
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

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readI32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16) |
    ((bytes[offset + 3] ?? 0) << 24)
  );
}

/**
 * Detects SVG inputs via normalized MIME (`split(';')[0]`), `.svg`/`.svgz` extension,
 * or up to 8 KB XML/HTML prolog scan skipping BOM, XML PIs, comments, and DOCTYPE.
 */
export function isSvgInput(header: Uint8Array, mimeType: string, filename: string): boolean {
  const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedMime === 'image/svg+xml') {
    return true;
  }
  const lowerName = filename.trim().toLowerCase();
  if (lowerName.endsWith('.svg') || lowerName.endsWith('.svgz')) {
    return true;
  }

  const slice = header.subarray(0, Math.min(header.length, SVG_SCAN_BYTES));
  const rawText = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  let text = rawText.replace(/^\uFEFF/, '').trimStart();
  if (!text.startsWith('<')) {
    return false;
  }

  // Walk XML prolog constructs (comments, processing instructions, DOCTYPE) cleanly without regex backtracking
  let cursor = 0;
  let guard = 0;
  while (cursor < text.length && guard < 128) {
    guard += 1;
    while (cursor < text.length && /\s/.test(text[cursor] ?? '')) {
      cursor += 1;
    }
    const rest = text.slice(cursor);
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->', 4);
      if (end === -1) return false;
      cursor += end + 3;
      continue;
    }
    if (rest.startsWith('<?')) {
      const end = rest.indexOf('?>', 2);
      if (end === -1) return false;
      cursor += end + 2;
      continue;
    }
    if (/^<!doctype\b/i.test(rest)) {
      if (/^<!doctype\s+svg\b/i.test(rest)) {
        return true;
      }
      // Skip past DOCTYPE including optional [...] internal subset
      let bracketDepth = 0;
      let idx = 9;
      while (idx < rest.length) {
        const ch = rest[idx];
        if (ch === '[') bracketDepth += 1;
        else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
        else if (ch === '>' && bracketDepth === 0) {
          idx += 1;
          break;
        }
        idx += 1;
      }
      if (idx >= rest.length && rest[rest.length - 1] !== '>') return false;
      cursor += idx;
      continue;
    }
    text = rest;
    break;
  }

  return /^<(?:[a-z0-9_-]+:)?svg(?=[\s>/]|$)/i.test(text);
}

export function isHeicMagicBytes(header: Uint8Array): boolean {
  if (header.length < 12) return false;
  // ISO BMFF box header: bytes 4..8 === "ftyp"
  if (header[4] !== 0x66 || header[5] !== 0x74 || header[6] !== 0x79 || header[7] !== 0x70) {
    return false;
  }
  const boxSize = Math.min(header.length, readU32BE(header, 0));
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

export function isHeicInput(header: Uint8Array, filename: string, mimeType = ''): boolean {
  const normMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return (
    isHeicMagicBytes(header) ||
    /\.(heic|heif)$/i.test(filename.trim()) ||
    normMime === 'image/heic' ||
    normMime === 'image/heif'
  );
}

export function isPngSignature(header: Uint8Array): boolean {
  return (
    header.byteLength >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  );
}

/**
 * Checks whether a PNG buffer contains an `eXIf` chunk (e.g. orientation metadata).
 * Used to bypass pure-Rust PNG fast path so EXIF-rotated PNGs orient cleanly via `createImageBitmap`.
 */
export function pngHasExifChunk(bytes: Uint8Array): boolean {
  if (!isPngSignature(bytes)) return false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = readU32BE(bytes, offset);
    const chunkType = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    if (chunkType === 'eXIf') {
      return true;
    }
    if (chunkType === 'IEND') {
      return false;
    }
    if (len > bytes.length - offset - 12) {
      break;
    }
    offset += 12 + len;
  }
  return false;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function isJpegStandaloneMarker(marker: number): boolean {
  return (
    marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01
  );
}

function parseExifOrientationFromApp1(segment: Uint8Array): number {
  // Segment starts right after 2-byte length: "Exif\0\0" + TIFF header
  if (
    segment.length < 14 ||
    segment[0] !== 0x45 ||
    segment[1] !== 0x78 ||
    segment[2] !== 0x69 ||
    segment[3] !== 0x66 ||
    segment[4] !== 0x00 ||
    segment[5] !== 0x00
  ) {
    return 1;
  }
  const tiffStart = 6;
  const littleEndian = segment[tiffStart] === 0x49 && segment[tiffStart + 1] === 0x49;
  const bigEndian = segment[tiffStart] === 0x4d && segment[tiffStart + 1] === 0x4d;
  if (!littleEndian && !bigEndian) return 1;

  const u16 = (off: number) => (littleEndian ? readU16LE(segment, off) : readU16BE(segment, off));
  const u32 = (off: number) =>
    littleEndian
      ? ((segment[off] ?? 0) |
          ((segment[off + 1] ?? 0) << 8) |
          ((segment[off + 2] ?? 0) << 16) |
          ((segment[off + 3] ?? 0) << 24)) >>>
        0
      : readU32BE(segment, off);

  if (u16(tiffStart + 2) !== 0x002a) return 1;
  const ifd0Rel = u32(tiffStart + 4);
  const ifd0 = tiffStart + ifd0Rel;
  if (ifd0 + 2 > segment.length) return 1;

  const numEntries = u16(ifd0);
  const maxEntries = Math.min(numEntries, 128);
  for (let i = 0; i < maxEntries; i++) {
    const entryOffset = ifd0 + 2 + i * 12;
    if (entryOffset + 12 > segment.length) break;
    const tag = u16(entryOffset);
    if (tag === 0x0112) {
      const orientation = u16(entryOffset + 8);
      return orientation >= 1 && orientation <= 8 ? orientation : 1;
    }
  }
  return 1;
}

function inspectJpegSofInBuffer(bytes: Uint8Array): JpegSofInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }

  let offset = 2;
  let exifOrientation = 1;
  let segments = 0;
  while (offset + 2 < bytes.length && segments < MAX_JPEG_SEGMENTS) {
    segments += 1;
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) break;
    const marker = bytes[offset] ?? 0;
    offset += 1;

    if (isJpegStandaloneMarker(marker)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segmentLen = readU16BE(bytes, offset);
    if (segmentLen < 2) break;

    if (marker === 0xe1 && exifOrientation === 1 && offset + segmentLen <= bytes.length) {
      exifOrientation = parseExifOrientationFromApp1(
        bytes.subarray(offset + 2, offset + segmentLen),
      );
    }

    if (isJpegSofMarker(marker)) {
      if (offset + 8 > bytes.length) return null;
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      const numComponents = bytes[offset + 7] ?? 0;
      return {
        width,
        height,
        isCmyk: numComponents === 4,
        exifOrientation,
      };
    }

    if (marker === 0xda) {
      break;
    }
    offset += segmentLen;
  }

  return null;
}

/**
 * Walks JPEG markers across sliced file chunks (not capped at 64 KB) to detect
 * CMYK `SOF`, dimensions, and EXIF orientation even behind large Photoshop ICC/EXIF profiles.
 */
export async function inspectJpegSofFromFile(
  file: File,
  initialHeader?: Uint8Array,
): Promise<JpegSofInfo | null> {
  const head =
    initialHeader ?? new Uint8Array(await file.slice(0, Math.min(file.size, 64)).arrayBuffer());
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) {
    return null;
  }

  // Fast path if SOF is already inside the initial 64 KB header peek
  const quick = inspectJpegSofInBuffer(head);
  if (quick) {
    return quick;
  }

  let pos = 2;
  let exifOrientation = 1;
  let segments = 0;

  const readRange = async (start: number, length: number): Promise<Uint8Array> => {
    const end = Math.min(file.size, start + length);
    if (end <= start) return new Uint8Array(0);
    if (end <= head.length) {
      return head.subarray(start, end);
    }
    return new Uint8Array(await file.slice(start, end).arrayBuffer());
  };

  while (pos + 2 < file.size && segments < MAX_JPEG_SEGMENTS) {
    segments += 1;
    const probe = await readRange(pos, 16);
    if (probe.length < 2) break;

    let local = 0;
    while (local < probe.length && probe[local] !== 0xff) {
      local += 1;
    }
    if (local >= probe.length) {
      pos += probe.length;
      continue;
    }
    while (local < probe.length && probe[local] === 0xff) {
      local += 1;
    }
    if (local >= probe.length) {
      pos += local;
      continue;
    }

    const marker = probe[local] ?? 0;
    local += 1;
    pos += local;

    if (isJpegStandaloneMarker(marker)) {
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      break;
    }

    const headerBytes = await readRange(pos, 10);
    if (headerBytes.length < 2) break;
    const segmentLen = readU16BE(headerBytes, 0);
    if (segmentLen < 2) break;

    if (marker === 0xe1 && exifOrientation === 1 && segmentLen <= HEADER_PEEK_BYTES) {
      const app1 = await readRange(pos + 2, segmentLen - 2);
      exifOrientation = parseExifOrientationFromApp1(app1);
    }

    if (isJpegSofMarker(marker)) {
      if (headerBytes.length < 8) return null;
      const height = readU16BE(headerBytes, 3);
      const width = readU16BE(headerBytes, 5);
      const numComponents = headerBytes[7] ?? 0;
      return {
        width,
        height,
        isCmyk: numComponents === 4,
        exifOrientation,
      };
    }

    pos += segmentLen;
  }

  return null;
}

/**
 * Inspects JPEG Start-of-Frame (SOF) markers in a buffer to detect 4-component CMYK/YCCK JPEGs
 * which browsers fail or mis-render during bitmap decode.
 */
export function isJpegCmyk(bytes: Uint8Array): boolean {
  const sof = inspectJpegSofInBuffer(bytes);
  return sof?.isCmyk ?? false;
}

/**
 * Parses image dimensions directly from container headers (PNG IHDR, JPEG SOF,
 * WebP VP8/VP8L/VP8X, GIF LSD, BMP) BEFORE calling `createImageBitmap`.
 */
export function parseHeaderDimensions(header: Uint8Array): ImageDimensions | null {
  // 1. PNG IHDR
  if (isPngSignature(header) && header.length >= 24) {
    const ihdr = String.fromCharCode(
      header[12] ?? 0,
      header[13] ?? 0,
      header[14] ?? 0,
      header[15] ?? 0,
    );
    if (ihdr === 'IHDR') {
      return {
        width: readU32BE(header, 16),
        height: readU32BE(header, 20),
      };
    }
  }

  // 2. GIF Logical Screen Descriptor (GIF87a / GIF89a)
  if (
    header.length >= 10 &&
    header[0] === 0x47 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) &&
    header[5] === 0x61
  ) {
    return {
      width: readU16LE(header, 6),
      height: readU16LE(header, 8),
    };
  }

  // 3. WebP (RIFF....WEBP -> VP8X / VP8L / VP8 )
  if (
    header.length >= 24 &&
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x45 &&
    header[10] === 0x42 &&
    header[11] === 0x50
  ) {
    const fourCc = String.fromCharCode(
      header[12] ?? 0,
      header[13] ?? 0,
      header[14] ?? 0,
      header[15] ?? 0,
    );
    if (fourCc === 'VP8X' && header.length >= 30) {
      const width = 1 + ((header[24] ?? 0) | ((header[25] ?? 0) << 8) | ((header[26] ?? 0) << 16));
      const height = 1 + ((header[27] ?? 0) | ((header[28] ?? 0) << 8) | ((header[29] ?? 0) << 16));
      return { width, height };
    }
    if (fourCc === 'VP8L' && header.length >= 25 && header[20] === 0x2f) {
      const bits =
        ((header[21] ?? 0) |
          ((header[22] ?? 0) << 8) |
          ((header[23] ?? 0) << 16) |
          ((header[24] ?? 0) << 24)) >>>
        0;
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    if (
      fourCc === 'VP8 ' &&
      header.length >= 30 &&
      header[23] === 0x9d &&
      header[24] === 0x01 &&
      header[25] === 0x2a
    ) {
      return {
        width: readU16LE(header, 26) & 0x3fff,
        height: readU16LE(header, 28) & 0x3fff,
      };
    }
  }

  // 4. JPEG SOF
  if (header.length >= 4 && header[0] === 0xff && header[1] === 0xd8) {
    const sof = inspectJpegSofInBuffer(header);
    if (sof) {
      return { width: sof.width, height: sof.height };
    }
  }

  // 5. BMP
  if (header.length >= 26 && header[0] === 0x42 && header[1] === 0x4d) {
    return {
      width: Math.abs(readI32LE(header, 18)),
      height: Math.abs(readI32LE(header, 22)),
    };
  }

  return null;
}

function isGifSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 13 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  );
}

/**
 * Structural GIF frame parser: walks GIF blocks properly so `21 F9 04` sequences
 * inside LZW image payload bytes cannot cause false positives.
 */
function isAnimatedGifBytes(bytes: Uint8Array): boolean {
  if (!isGifSignature(bytes)) return false;
  const packed = bytes[10] ?? 0;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    pos += gctSize;
  }

  let frameCount = 0;
  while (pos < bytes.length) {
    const introducer = bytes[pos] ?? 0;
    pos += 1;

    if (introducer === 0x3b) {
      // GIF Trailer
      return false;
    }
    if (introducer === 0x21) {
      // Extension block: label byte followed by data sub-blocks terminated by 0x00
      if (pos >= bytes.length) break;
      pos += 1;
      while (pos < bytes.length) {
        const subLen = bytes[pos] ?? 0;
        pos += 1;
        if (subLen === 0) break;
        pos += subLen;
      }
      continue;
    }
    if (introducer === 0x2c) {
      // Image Descriptor (9 remaining bytes)
      frameCount += 1;
      if (frameCount >= 2) return true;
      if (pos + 9 > bytes.length) break;
      const localPacked = bytes[pos + 8] ?? 0;
      pos += 9;
      if ((localPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((localPacked & 0x07) + 1));
      }
      // LZW minimum code size byte
      if (pos >= bytes.length) break;
      pos += 1;
      // LZW image data sub-blocks terminated by 0x00
      while (pos < bytes.length) {
        const subLen = bytes[pos] ?? 0;
        pos += 1;
        if (subLen === 0) break;
        pos += subLen;
      }
      continue;
    }
    // Malformed / unexpected block introducer
    break;
  }
  return false;
}

export function isAnimatedImageHeader(bytes: Uint8Array): boolean {
  // 1. GIF (GIF87a / GIF89a): structural multi-frame image descriptor walk
  if (isGifSignature(bytes)) {
    return isAnimatedGifBytes(bytes);
  }

  // 2. APNG: PNG magic + "acTL" chunk before "IDAT"
  if (bytes.length >= 32 && isPngSignature(bytes)) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = readU32BE(bytes, offset);
      const chunkType = String.fromCharCode(
        bytes[offset + 4] ?? 0,
        bytes[offset + 5] ?? 0,
        bytes[offset + 6] ?? 0,
        bytes[offset + 7] ?? 0,
      );
      if (chunkType === 'acTL') return true;
      if (chunkType === 'IDAT' || chunkType === 'IEND') return false;
      if (len > bytes.length - offset - 12) break;
      offset += 12 + len;
    }
    return false;
  }

  // 3. Animated WebP: RIFF....WEBP + VP8X animation flag (bit 1)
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

/**
 * Checks animation across the file without truncating large (>64 KB) frame-1 GIFs.
 */
export async function isAnimatedImageFile(file: File, header: Uint8Array): Promise<boolean> {
  if (isAnimatedImageHeader(header)) {
    return true;
  }
  if (!isGifSignature(header) || file.size <= header.length) {
    return false;
  }
  // Walk GIF structure past 64 KB (bounded to MAX_GIF_SCAN_BYTES)
  const scanLen = Math.min(file.size, MAX_GIF_SCAN_BYTES);
  const fullGifPrefix = new Uint8Array(await file.slice(0, scanLen).arrayBuffer());
  return isAnimatedGifBytes(fullGifPrefix);
}

/**
 * Enforces the hard 64 MP decompression-bomb limit on parsed header dimensions.
 */
export function assertSafeInputDimensions(dims: ImageDimensions, filename: string): void {
  if (
    !Number.isFinite(dims.width) ||
    !Number.isFinite(dims.height) ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    dims.width * dims.height > MAX_INPUT_PIXELS
  ) {
    throw new ImageDecodeError(
      'DECODE_CORRUPT',
      `Image ${filename} exceeds ${MAX_INPUT_PIXELS} pixel safety limit (${dims.width}x${dims.height})`,
    );
  }
}

export interface InspectedImageMeta {
  header: Uint8Array;
  isHeic: boolean;
  isAnimated: boolean;
  /** Oriented header dimensions when container header could be parsed before decode. */
  orientedDimensions: ImageDimensions | null;
}

/**
 * Runs all pre-decode security & integrity guards before calling `createImageBitmap`:
 * SVG rejection, chunked CMYK JPEG rejection, 64 MP decompression-bomb ceiling, and animation check.
 */
export async function inspectImageBeforeDecode(file: File): Promise<InspectedImageMeta> {
  const headerBuf = await file.slice(0, HEADER_PEEK_BYTES).arrayBuffer();
  const header = new Uint8Array(headerBuf);

  if (isSvgInput(header, file.type, file.name)) {
    throw new ImageDecodeError('UNSUPPORTED_SVG', `SVG file skipped: ${file.name}`);
  }

  let orientedDimensions: ImageDimensions | null = null;
  if (header.length >= 2 && header[0] === 0xff && header[1] === 0xd8) {
    const sof = await inspectJpegSofFromFile(file, header);
    if (sof) {
      if (sof.isCmyk) {
        throw new ImageDecodeError('DECODE_CMYK', `CMYK JPEG detected: ${file.name}`);
      }
      const transposed = sof.exifOrientation >= 5 && sof.exifOrientation <= 8;
      orientedDimensions = transposed
        ? { width: sof.height, height: sof.width }
        : { width: sof.width, height: sof.height };
    }
  } else {
    orientedDimensions = parseHeaderDimensions(header);
  }

  if (orientedDimensions) {
    assertSafeInputDimensions(orientedDimensions, file.name);
  }

  const isAnimated = await isAnimatedImageFile(file, header);
  const isHeic = isHeicInput(header, file.name, file.type);

  return {
    header,
    isHeic,
    isAnimated,
    orientedDimensions,
  };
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
    lazyLibheifPromise = import('libheif-js/libheif-wasm/libheif-bundle.mjs')
      .then((mod) => {
        const factory = (mod as { default?: unknown }).default ?? mod;
        const instance =
          typeof factory === 'function' ? (factory as () => LibheifInstance)() : factory;
        return instance as LibheifInstance;
      })
      .catch((err) => {
        // Clear cached rejected Promise so transient chunk load errors can recover on retry
        lazyLibheifPromise = null;
        throw err;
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
    if (file.size > MAX_HEIC_FILE_BYTES) {
      throw new ImageDecodeError(
        'DECODE_HEIC_FAILED',
        `HEIC file exceeds ${MAX_HEIC_FILE_BYTES} byte safety limit`,
      );
    }

    const libheif = await getLazyLibheif();
    const fileBytes = new Uint8Array(await file.arrayBuffer());
    const decoder = new libheif.HeifDecoder();
    const images = decoder.decode(fileBytes);

    let originalWidth = 0;
    let originalHeight = 0;
    let rawBuffer: Uint8ClampedArray;

    try {
      const primary = images[0];
      if (!primary) {
        throw new ImageDecodeError('DECODE_HEIC_FAILED', 'No image frame found inside HEIC file');
      }

      originalWidth = primary.get_width();
      originalHeight = primary.get_height();
      // Guard BEFORE allocating Uint8ClampedArray(w * h * 4) to block HEIC decompression bombs
      assertSafeInputDimensions({ width: originalWidth, height: originalHeight }, file.name);

      rawBuffer = new Uint8ClampedArray(originalWidth * originalHeight * 4);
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
      // Free EVERY decoded image handle (including secondary frames/thumbnails) to prevent WASM C++ leaks
      for (const img of images) {
        try {
          img?.free?.();
        } catch (freeErr) {
          console.warn('[imageDecoder][heic-free]', freeErr);
        }
      }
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
    const srcImageData = new ImageData(
      rawBuffer as Uint8ClampedArray<ArrayBuffer>,
      originalWidth,
      originalHeight,
    );
    const bitmap = await createImageBitmap(srcImageData, { premultiplyAlpha: 'none' });
    const canvas = new OffscreenCanvas(clamped.width, clamped.height);
    try {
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
      canvas.width = 0;
      canvas.height = 0;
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
  try {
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
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function toStandaloneRgbaBuffer(rgba: Uint8ClampedArray): ArrayBuffer {
  if (
    rgba.buffer instanceof ArrayBuffer &&
    rgba.byteOffset === 0 &&
    rgba.byteLength === rgba.buffer.byteLength
  ) {
    return rgba.buffer;
  }
  return rgba.slice().buffer;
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
  const inspected = await inspectImageBeforeDecode(file);
  if (inspected.isAnimated) {
    warnings.push('ANIMATED_FIRST_FRAME_EXTRACTED');
  }

  const preClamped = inspected.orientedDimensions
    ? clampImageDimensions(
        inspected.orientedDimensions.width,
        inspected.orientedDimensions.height,
        maxLongEdgePx,
      )
    : null;

  try {
    const bitmapOptions: ImageBitmapOptions = {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
      ...(preClamped?.downscaled
        ? {
            resizeWidth: preClamped.width,
            resizeHeight: preClamped.height,
            resizeQuality: 'high',
          }
        : {}),
    };
    const bitmap = await createImageBitmap(file, bitmapOptions);
    try {
      // Secondary guard for formats (e.g. AVIF/HEIC native) without parsed header dimensions
      assertSafeInputDimensions({ width: bitmap.width, height: bitmap.height }, file.name);
      const originalWidth = inspected.orientedDimensions?.width ?? bitmap.width;
      const originalHeight = inspected.orientedDimensions?.height ?? bitmap.height;
      const clamped =
        preClamped ?? clampImageDimensions(originalWidth, originalHeight, maxLongEdgePx);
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
    if (nativeErr instanceof ImageDecodeError) {
      throw nativeErr;
    }
    if (!inspected.isHeic) {
      throw new ImageDecodeError('DECODE_CORRUPT', `Native image decode failed: ${file.name}`, {
        cause: nativeErr,
      });
    }

    // Lazy WASM HEIC decode (decoded once and transferred zero-copy to optical.worker without extra RGBA clones)
    const heic = await decodeHeicViaLazyWasm(file, maxLongEdgePx, onStatus);
    if (heic.downscaled) {
      warnings.push('DOWNSCALED_LARGE_IMAGE');
    }

    const bitmap = await createImageBitmap(
      new ImageData(
        heic.rgba as Uint8ClampedArray<ArrayBuffer>,
        heic.workingWidth,
        heic.workingHeight,
      ),
      { premultiplyAlpha: 'none' },
    );
    try {
      const warped = warpBitmapToSquare(bitmap, targetSize);
      return {
        rgba: warped,
        targetSize,
        originalWidth: heic.originalWidth,
        originalHeight: heic.originalHeight,
        workingWidth: heic.workingWidth,
        workingHeight: heic.workingHeight,
        warnings,
        heicRgbaBuffer: toStandaloneRgbaBuffer(heic.rgba),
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
    const view = new Uint8ClampedArray(heicRgba.buffer);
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
