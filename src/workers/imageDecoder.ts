import type { BatchErrorCode, WorkerStatusCode } from '../core/types';
import type { Pass2CropPlan } from './inferenceMath';

export const HEADER_PEEK_BYTES = 65536;
export const MAX_INPUT_PIXELS = 64_000_000; // 64 MP hard decompression-bomb ceiling
export const MAX_HEIC_FILE_BYTES = 128 * 1024 * 1024; // 128 MiB cap before HEIC buffer read
const SVG_SCAN_BYTES = 8192;
const MAX_JPEG_SEGMENTS = 1024;
const MAX_GIF_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_ISOBMFF_BOXES = 256;
const MAX_ISOBMFF_SCAN_BYTES = 262_144;
const HEIC_DISPLAY_TIMEOUT_MS = 30_000;
const HEIC_BRAND_SET = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);
const AVIF_BRAND_SET = new Set(['avif', 'avis']);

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

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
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

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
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

function parseFtypBrands(
  header: Uint8Array,
): { majorBrand: string; compatBrands: string[] } | null {
  if (header.length < 16) return null;
  if (readFourCc(header, 4) !== 'ftyp') return null;

  let boxSize = readU32BE(header, 0);
  let payloadStart = 8;
  if (boxSize === 1) {
    if (header.length < 24) return null;
    const hi = readU32BE(header, 8);
    const lo = readU32BE(header, 12);
    boxSize = hi * 0x1_0000_0000 + lo;
    payloadStart = 16;
  } else if (boxSize === 0) {
    boxSize = header.length;
  }
  if (boxSize < payloadStart + 8) return null;

  const boxEnd = Math.min(header.length, boxSize);
  const majorBrand = readFourCc(header, payloadStart).toLowerCase();
  const compatBrands: string[] = [];
  for (let off = payloadStart + 8; off + 4 <= boxEnd; off += 4) {
    compatBrands.push(readFourCc(header, off).toLowerCase());
  }
  return { majorBrand, compatBrands };
}

export function isHeicMagicBytes(header: Uint8Array): boolean {
  const ftyp = parseFtypBrands(header);
  if (!ftyp) return false;
  // Standard AVIF containers often list `mif1` in compatible brands — NEVER treat AVIF/AVIS as HEIC!
  if (AVIF_BRAND_SET.has(ftyp.majorBrand) || ftyp.compatBrands.some((b) => AVIF_BRAND_SET.has(b))) {
    return false;
  }
  if (HEIC_BRAND_SET.has(ftyp.majorBrand)) {
    return true;
  }
  return ftyp.compatBrands.some((b) => HEIC_BRAND_SET.has(b));
}

export function isHeicInput(header: Uint8Array, filename: string, mimeType = ''): boolean {
  const ftyp = parseFtypBrands(header);
  if (
    ftyp &&
    (AVIF_BRAND_SET.has(ftyp.majorBrand) || ftyp.compatBrands.some((b) => AVIF_BRAND_SET.has(b)))
  ) {
    return false;
  }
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

function parseTiffExifOrientation(tiffBytes: Uint8Array): number {
  if (tiffBytes.length < 8) return 1;
  const littleEndian = tiffBytes[0] === 0x49 && tiffBytes[1] === 0x49;
  const bigEndian = tiffBytes[0] === 0x4d && tiffBytes[1] === 0x4d;
  if (!littleEndian && !bigEndian) return 1;

  const u16 = (off: number) =>
    littleEndian ? readU16LE(tiffBytes, off) : readU16BE(tiffBytes, off);
  const u32 = (off: number) =>
    littleEndian ? readU32LE(tiffBytes, off) : readU32BE(tiffBytes, off);

  if (u16(2) !== 0x002a) return 1;
  const ifd0 = u32(4);
  if (ifd0 + 2 > tiffBytes.length) return 1;

  const numEntries = u16(ifd0);
  const maxEntries = Math.min(numEntries, 128);
  for (let i = 0; i < maxEntries; i++) {
    const entryOffset = ifd0 + 2 + i * 12;
    if (entryOffset + 12 > tiffBytes.length) break;
    const tag = u16(entryOffset);
    if (tag === 0x0112) {
      const orientation = u16(entryOffset + 8);
      return orientation >= 1 && orientation <= 8 ? orientation : 1;
    }
  }
  return 1;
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
  return parseTiffExifOrientation(segment.subarray(6));
}

function parseExifOrientationPayload(payload: Uint8Array): number {
  // Handles both raw TIFF ("II*" / "MM\0*") and optional "Exif\0\0" prefix (WebP EXIF / PNG eXIf)
  if (
    payload.length >= 14 &&
    payload[0] === 0x45 &&
    payload[1] === 0x78 &&
    payload[2] === 0x69 &&
    payload[3] === 0x66 &&
    payload[4] === 0x00 &&
    payload[5] === 0x00
  ) {
    return parseTiffExifOrientation(payload.subarray(6));
  }
  return parseTiffExifOrientation(payload);
}

function parsePngExifOrientation(bytes: Uint8Array): number {
  if (!isPngSignature(bytes)) return 1;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = readU32BE(bytes, offset);
    const chunkType = readFourCc(bytes, offset + 4);
    if (chunkType === 'eXIf') {
      if (offset + 8 + len <= bytes.length) {
        return parseExifOrientationPayload(bytes.subarray(offset + 8, offset + 8 + len));
      }
      return 1;
    }
    if (chunkType === 'IEND') return 1;
    if (len > bytes.length - offset - 12) break;
    offset += 12 + len;
  }
  return 1;
}

function parseWebpExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 24 || readFourCc(bytes, 0) !== 'RIFF' || readFourCc(bytes, 8) !== 'WEBP') {
    return 1;
  }
  let offset = 12;
  let chunks = 0;
  while (offset + 8 <= bytes.length && chunks < 64) {
    chunks += 1;
    const fourCc = readFourCc(bytes, offset);
    const size = readU32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (fourCc === 'EXIF') {
      if (dataEnd <= bytes.length) {
        return parseExifOrientationPayload(bytes.subarray(dataStart, dataEnd));
      }
      return 1;
    }
    if (size > bytes.length - dataStart) break;
    // RIFF chunks are padded to even byte boundaries
    offset = dataEnd + (size & 1);
  }
  return 1;
}

/**
 * Bounded ISO BMFF (`meta` -> `iprp` -> `ipco` -> `ispe` + `irot`) parser for AVIF & HEIC.
 * Returns the largest `ispe` dimensions (oriented by `irot` if rotated 90°/270°) so 64 MP
 * decompression bombs are rejected BEFORE calling `createImageBitmap`.
 */
export function parseIsoBmffDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (!parseFtypBrands(bytes)) return null;

  let bestWidth = 0;
  let bestHeight = 0;
  let bestArea = 0;
  let hasTransposedIrot = false;
  let boxesVisited = 0;

  const walkBoxes = (start: number, end: number, depth: number): void => {
    if (depth > 6) return;
    let offset = start;
    while (offset + 8 <= end && boxesVisited < MAX_ISOBMFF_BOXES) {
      boxesVisited += 1;
      let size = readU32BE(bytes, offset);
      const type = readFourCc(bytes, offset + 4);
      let headerLen = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        const hi = readU32BE(bytes, offset + 8);
        const lo = readU32BE(bytes, offset + 12);
        size = hi * 0x1_0000_0000 + lo;
        headerLen = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerLen) break;
      const boxEnd = Math.min(end, offset + size);
      const payloadStart = offset + headerLen;

      if (type === 'meta') {
        // `meta` is a FullBox (4-byte version/flags precedes child boxes)
        if (payloadStart + 4 <= boxEnd) {
          walkBoxes(payloadStart + 4, boxEnd, depth + 1);
        }
      } else if (type === 'iprp' || type === 'ipco') {
        walkBoxes(payloadStart, boxEnd, depth + 1);
      } else if (type === 'ispe') {
        // FullBox: 4 bytes version/flags + 4 bytes width + 4 bytes height
        if (payloadStart + 12 <= boxEnd) {
          const w = readU32BE(bytes, payloadStart + 4);
          const h = readU32BE(bytes, payloadStart + 8);
          const area = w * h;
          if (w > 0 && h > 0 && area > bestArea) {
            bestWidth = w;
            bestHeight = h;
            bestArea = area;
          }
        }
      } else if (type === 'irot') {
        if (payloadStart + 1 <= boxEnd) {
          const angle = (bytes[payloadStart] ?? 0) & 0x03;
          if (angle === 1 || angle === 3) {
            hasTransposedIrot = true;
          }
        }
      }

      if (boxEnd <= offset) break;
      offset = boxEnd;
    }
  };

  walkBoxes(0, bytes.length, 0);
  if (bestArea === 0) return null;
  return hasTransposedIrot
    ? { width: bestHeight, height: bestWidth }
    : { width: bestWidth, height: bestHeight };
}

async function inspectIsoBmffDimensionsFromFile(
  file: File,
  initialHeader: Uint8Array,
): Promise<ImageDimensions | null> {
  const quick = parseIsoBmffDimensions(initialHeader);
  if (quick) return quick;
  if (file.size <= initialHeader.length) return null;

  // Walk top-level box headers across the file (bounded) to locate `meta` even when placed after `mdat`
  let pos = 0;
  let boxes = 0;
  while (pos + 8 <= file.size && boxes < MAX_ISOBMFF_BOXES) {
    boxes += 1;
    const boxHead = new Uint8Array(
      await file.slice(pos, Math.min(file.size, pos + 16)).arrayBuffer(),
    );
    if (boxHead.length < 8) break;
    let size = readU32BE(boxHead, 0);
    const type = readFourCc(boxHead, 4);
    let headerLen = 8;
    if (size === 1) {
      if (boxHead.length < 16) break;
      size = readU32BE(boxHead, 8) * 0x1_0000_0000 + readU32BE(boxHead, 12);
      headerLen = 16;
    } else if (size === 0) {
      size = file.size - pos;
    }
    if (size < headerLen) break;

    if (type === 'meta') {
      const readLen = Math.min(size, MAX_ISOBMFF_SCAN_BYTES);
      const metaBuf = new Uint8Array(await file.slice(pos, pos + readLen).arrayBuffer());
      // Prepend synthetic 16-byte ftyp prefix so parseIsoBmffDimensions validates and walks `meta`
      const combined = new Uint8Array(16 + metaBuf.length);
      combined.set([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 0]);
      combined.set(metaBuf, 16);
      const dims = parseIsoBmffDimensions(combined);
      if (dims) return dims;
    }

    pos += size;
  }
  return null;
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

    if (marker === 0x00 || isJpegStandaloneMarker(marker)) {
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
    const probe = await readRange(pos, 64);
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
      // Preserve trailing 0xFF byte so a split `FF <marker>` across probe boundaries is never dropped
      pos += Math.max(1, local - 1);
      continue;
    }

    const marker = probe[local] ?? 0;
    local += 1;
    pos += local;

    if (marker === 0x00 || isJpegStandaloneMarker(marker)) {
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

  // 5. BMP (both Windows BITMAPINFOHEADER >= 40 and OS/2 BITMAPCOREHEADER === 12)
  if (header.length >= 22 && header[0] === 0x42 && header[1] === 0x4d) {
    const biSize = readU32LE(header, 14);
    if (biSize === 12) {
      return {
        width: readU16LE(header, 18),
        height: readU16LE(header, 20),
      };
    }
    if (biSize >= 40 && header.length >= 26) {
      return {
        width: Math.abs(readI32LE(header, 18)),
        height: Math.abs(readI32LE(header, 22)),
      };
    }
  }

  // 6. ISO BMFF (AVIF / HEIC `ispe` + `irot`)
  const isoDims = parseIsoBmffDimensions(header);
  if (isoDims) {
    return isoDims;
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

  // 4. Animated AVIF (`avis` major or compatible brand in ISO BMFF `ftyp`)
  const ftyp = parseFtypBrands(bytes);
  if (ftyp && (ftyp.majorBrand === 'avis' || ftyp.compatBrands.includes('avis'))) {
    return true;
  }

  return false;
}

/**
 * Walks PNG chunk headers across the file (bounded to 128 chunks) so APNG `acTL` or `eXIf`
 * placed after a large `iCCP`/`zTXt` (> 64 KB) is still accurately detected.
 */
async function inspectPngExtraFromFile(
  file: File,
  header: Uint8Array,
): Promise<{ isAnimated: boolean; exifOrientation: number }> {
  let isAnimated = isAnimatedImageHeader(header);
  let exifOrientation = parsePngExifOrientation(header);
  if (file.size <= header.length) {
    return { isAnimated, exifOrientation };
  }

  let offset = 8;
  let chunks = 0;
  let sawIdat = false;
  while (offset + 12 <= file.size && chunks < 128) {
    chunks += 1;
    const chunkHead =
      offset + 8 <= header.length
        ? header.subarray(offset, offset + 8)
        : new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
    if (chunkHead.length < 8) break;
    const len = readU32BE(chunkHead, 0);
    const chunkType = readFourCc(chunkHead, 4);
    if (chunkType === 'acTL' && !sawIdat) {
      isAnimated = true;
    } else if (chunkType === 'IDAT') {
      sawIdat = true;
    } else if (chunkType === 'eXIf' && exifOrientation === 1 && len <= HEADER_PEEK_BYTES) {
      const exifPayload =
        offset + 8 + len <= header.length
          ? header.subarray(offset + 8, offset + 8 + len)
          : new Uint8Array(await file.slice(offset + 8, offset + 8 + len).arrayBuffer());
      exifOrientation = parseExifOrientationPayload(exifPayload);
    } else if (chunkType === 'IEND') {
      break;
    }
    const next = offset + 12 + len;
    if (next <= offset || next > file.size) break;
    offset = next;
  }
  return { isAnimated, exifOrientation };
}

/**
 * Checks animation across the file without truncating large (>64 KB) frame-1 GIFs or APNGs.
 */
export async function isAnimatedImageFile(file: File, header: Uint8Array): Promise<boolean> {
  if (isAnimatedImageHeader(header)) {
    return true;
  }
  if (isPngSignature(header) && file.size > header.length) {
    const pngExtra = await inspectPngExtraFromFile(file, header);
    return pngExtra.isAnimated;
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
  let isAnimated = false;
  if (header.length >= 2 && header[0] === 0xff && header[1] === 0xd8) {
    const sof = await inspectJpegSofFromFile(file, header);
    if (!sof) {
      // Fail-closed: a valid JPEG must expose a Start-Of-Frame marker so 64 MP / CMYK bombs
      // cannot slip past MAX_JPEG_SEGMENTS via dummy COM/APP padding segments.
      throw new ImageDecodeError('DECODE_CORRUPT', `Corrupt or unreadable JPEG SOF: ${file.name}`);
    }
    if (sof.isCmyk) {
      throw new ImageDecodeError('DECODE_CMYK', `CMYK JPEG detected: ${file.name}`);
    }
    const transposed = sof.exifOrientation >= 5 && sof.exifOrientation <= 8;
    orientedDimensions = transposed
      ? { width: sof.height, height: sof.width }
      : { width: sof.width, height: sof.height };
  } else if (isPngSignature(header)) {
    const rawDims = parseHeaderDimensions(header);
    const pngExtra = await inspectPngExtraFromFile(file, header);
    isAnimated = pngExtra.isAnimated;
    if (rawDims) {
      const transposed = pngExtra.exifOrientation >= 5 && pngExtra.exifOrientation <= 8;
      orientedDimensions = transposed ? { width: rawDims.height, height: rawDims.width } : rawDims;
    }
  } else if (
    header.length >= 24 &&
    readFourCc(header, 0) === 'RIFF' &&
    readFourCc(header, 8) === 'WEBP'
  ) {
    const rawDims = parseHeaderDimensions(header);
    const orientation = parseWebpExifOrientation(header);
    if (rawDims) {
      const transposed = orientation >= 5 && orientation <= 8;
      orientedDimensions = transposed ? { width: rawDims.height, height: rawDims.width } : rawDims;
    }
    isAnimated = isAnimatedImageHeader(header);
  } else if (parseFtypBrands(header)) {
    orientedDimensions = await inspectIsoBmffDimensionsFromFile(file, header);
    isAnimated = isAnimatedImageHeader(header);
  } else {
    orientedDimensions = parseHeaderDimensions(header);
    isAnimated = await isAnimatedImageFile(file, header);
  }

  if (orientedDimensions) {
    assertSafeInputDimensions(orientedDimensions, file.name);
  }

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
  is_primary?: () => boolean;
  display: (
    imageData: { data: Uint8ClampedArray; width: number; height: number },
    callback: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void,
  ) => void;
  free?: () => void;
}

interface LibheifDecoderInstance {
  decoder?: unknown;
  decode: (data: Uint8Array) => LibheifImage[];
}

interface LibheifInstance {
  HeifDecoder: new () => LibheifDecoderInstance;
  heif_context_free?: (ctx: unknown) => void;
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
    let images: LibheifImage[] = [];

    let originalWidth = 0;
    let originalHeight = 0;
    let rawBuffer: Uint8ClampedArray;

    try {
      images = decoder.decode(fileBytes);
      const primary =
        images.find((img) => {
          try {
            return Boolean(img?.is_primary?.());
          } catch {
            return false;
          }
        }) ?? images[0];
      if (!primary) {
        throw new ImageDecodeError('DECODE_HEIC_FAILED', 'No image frame found inside HEIC file');
      }

      originalWidth = primary.get_width();
      originalHeight = primary.get_height();
      // Guard BEFORE allocating Uint8ClampedArray(w * h * 4) to block HEIC decompression bombs
      assertSafeInputDimensions({ width: originalWidth, height: originalHeight }, file.name);

      rawBuffer = new Uint8ClampedArray(originalWidth * originalHeight * 4);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timerId = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`libheif display timed out after ${HEIC_DISPLAY_TIMEOUT_MS}ms`));
        }, HEIC_DISPLAY_TIMEOUT_MS);
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timerId);
          if (err) reject(err);
          else resolve();
        };
        try {
          primary.display(
            { data: rawBuffer, width: originalWidth, height: originalHeight },
            (displayData) => {
              if (!displayData) {
                finish(new Error('libheif display returned null'));
                return;
              }
              finish();
            },
          );
        } catch (displayErr) {
          finish(displayErr instanceof Error ? displayErr : new Error(String(displayErr)));
        }
      });
    } finally {
      // Free EVERY decoded image handle AND the underlying C++ heif_context to preserve O(1) RAM
      for (const img of images) {
        try {
          img?.free?.();
        } catch (freeErr) {
          console.warn('[imageDecoder][heic-free]', freeErr);
        }
      }
      if (decoder.decoder && typeof libheif.heif_context_free === 'function') {
        try {
          libheif.heif_context_free(decoder.decoder);
          decoder.decoder = null;
        } catch (ctxErr) {
          console.warn('[imageDecoder][heic-ctx-free]', ctxErr);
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
      // When not pre-downscaled, trust browser-oriented bitmap dimensions authoritatively
      const originalWidth = preClamped?.downscaled
        ? (inspected.orientedDimensions?.width ?? bitmap.width)
        : bitmap.width;
      const originalHeight = preClamped?.downscaled
        ? (inspected.orientedDimensions?.height ?? bitmap.height)
        : bitmap.height;
      const clamped = preClamped?.downscaled
        ? preClamped
        : clampImageDimensions(originalWidth, originalHeight, maxLongEdgePx);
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

function clampCropRect(
  crop: Pass2CropPlan,
  bitmapWidth: number,
  bitmapHeight: number,
): { sx: number; sy: number; sw: number; sh: number } {
  const sx = Math.max(0, Math.min(bitmapWidth - 1, Math.round(crop.nx0 * bitmapWidth)));
  const sy = Math.max(0, Math.min(bitmapHeight - 1, Math.round(crop.ny0 * bitmapHeight)));
  const sw = Math.max(
    1,
    Math.min(bitmapWidth - sx, Math.round((crop.nx1 - crop.nx0) * bitmapWidth)),
  );
  const sh = Math.max(
    1,
    Math.min(bitmapHeight - sy, Math.round((crop.ny1 - crop.ny0) * bitmapHeight)),
  );
  return { sx, sy, sw, sh };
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
      return warpBitmapToSquare(
        bitmap,
        targetSize,
        clampCropRect(crop, bitmap.width, bitmap.height),
      );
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
    return warpBitmapToSquare(bitmap, targetSize, clampCropRect(crop, bitmap.width, bitmap.height));
  } finally {
    bitmap.close();
  }
}
