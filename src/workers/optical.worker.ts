import { makeZip } from 'client-zip';
import init, {
  type BrushPatchOutput,
  BrushSession,
  core_version,
  decode_png_rgba,
  export_from_base_png_with_print,
  type InitOutput,
  type OpticalMatteOutput,
  process_optical_matte,
  self_test_encoders,
  simd128_enabled,
} from '../../crates/matte-core-wasm/pkg/matte_core_wasm.js';
import matteCoreWasmUrl from '../../crates/matte-core-wasm/pkg/matte_core_wasm_bg.wasm?url';
import { assertValidOpfsId } from '../core/opfsSession';
import type {
  AutoModeReasonCode,
  BatchErrorCode,
  BrushToolMode,
  ExportPreset,
  MattingMode,
  OpticalWorkerRequest,
  OpticalWorkerResponse,
  ResolvedMattingMode,
  WorkerStatusCode,
} from '../core/types';
import { sanitizeZipEntryName } from '../core/zipExporter';
import {
  assertSafeInputDimensions,
  clampImageDimensions,
  decodeHeicViaLazyWasm,
  ImageDecodeError,
  inspectImageBeforeDecode,
  isPngSignature,
  pngHasExifChunk,
} from './imageDecoder';

interface SyncAccessHandleLike {
  truncate(newSize: number): void;
  write(buffer: BufferSource, options?: { at?: number }): number;
  read(buffer: BufferSource, options?: { at?: number }): number;
  getSize(): number;
  flush(): void;
  close(): void;
}

type OpfsFileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
};

interface ActiveBrushHandle {
  session: BrushSession;
  jobId: string;
  itemId: string;
}

const OPFS_PATH_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

let wasmInitPromise: Promise<InitOutput> | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let activeBrushSession: ActiveBrushHandle | null = null;
let messageQueue: Promise<void> = Promise.resolve();

function getWasmHeapBytes(): number {
  return wasmMemory ? wasmMemory.buffer.byteLength : 0;
}

function isFatalWasmTrap(err: unknown): boolean {
  if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) {
    return true;
  }
  if (err instanceof Error) {
    return /unreachable|out of bounds|memory access|table index is out of bounds/i.test(
      err.message,
    );
  }
  return false;
}

function disposeBrushSession(): void {
  if (activeBrushSession) {
    try {
      activeBrushSession.session.free();
    } catch (err) {
      console.warn('[optical.worker][brush-free]', err);
    }
    activeBrushSession = null;
  }
}

function brushModeToCode(mode: BrushToolMode): number {
  if (mode === 'keep') return 0;
  if (mode === 'erase') return 1;
  return 2;
}

function isValidWasmBinary(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

async function initWasmWithCacheRecovery(): Promise<InitOutput> {
  try {
    const out = await init({ module_or_path: matteCoreWasmUrl });
    wasmMemory = out.memory;
    return out;
  } catch (firstErr) {
    // Self-heal if browser disk cache ever stored a corrupted/HTML response under an immutable
    // `.wasm` URL: `{ cache: 'reload' }` bypasses and overwrites the poisoned disk cache entry.
    console.warn('[optical.worker][wasm-init-retry]', firstErr);
    const response = await fetch(matteCoreWasmUrl, { cache: 'reload' });
    if (!response.ok) {
      throw new Error(`WASM reload fetch failed with HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!isValidWasmBinary(bytes)) {
      const hex = Array.from(bytes.subarray(0, 4))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join(' ');
      throw new Error(`Invalid WASM magic bytes after cache reload: ${hex}`);
    }
    const out = await init({ module_or_path: bytes });
    wasmMemory = out.memory;
    return out;
  }
}

async function ensureWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = initWasmWithCacheRecovery().catch((err) => {
      wasmInitPromise = null;
      wasmMemory = null;
      throw err;
    });
  }
  await wasmInitPromise;
}

function post(msg: OpticalWorkerResponse, transferables?: Transferable[]): void {
  if (transferables && transferables.length > 0) {
    self.postMessage(msg, { transfer: transferables });
  } else {
    self.postMessage(msg);
  }
}

function postStatus(requestId: string, code: WorkerStatusCode, itemId?: string): void {
  post({ type: 'STATUS', requestId, itemId, code });
}

function postWorkerError(
  requestId: string,
  code: BatchErrorCode,
  err: unknown,
  itemId?: string,
): void {
  const fatalWasmTrap = isFatalWasmTrap(err);
  if (fatalWasmTrap) {
    wasmInitPromise = null;
    wasmMemory = null;
    activeBrushSession = null;
  }
  post({
    type: 'WORKER_ERROR',
    requestId,
    itemId,
    code,
    fatalWasmTrap: fatalWasmTrap || undefined,
  });
}

/**
 * Returns a standalone transferable ArrayBuffer without copying when `bytes` already owns
 * an unshared full-length ArrayBuffer (as returned by wasm-bindgen `take_*` Vec exports).
 */
function toTransferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

async function getJobDir(jobId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
  assertValidOpfsId(jobId, 'jobId');
  const root = await navigator.storage.getDirectory();
  const batchDir = await root.getDirectoryHandle('batch', { create });
  return batchDir.getDirectoryHandle(jobId, { create });
}

function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === 'QuotaExceededError' || err.code === 22;
  }
  if (err instanceof Error) {
    return err.name === 'QuotaExceededError' || /quota/i.test(err.message);
  }
  return false;
}

function writeAllSync(sync: SyncAccessHandleLike, bytes: Uint8Array, startOffset: number): void {
  const backingBuffer =
    bytes.buffer instanceof ArrayBuffer ? bytes.buffer : new Uint8Array(bytes).buffer;
  const baseOffset = bytes.buffer instanceof ArrayBuffer ? bytes.byteOffset : 0;
  let written = 0;
  while (written < bytes.byteLength) {
    const chunk = new Uint8Array(backingBuffer, baseOffset + written, bytes.byteLength - written);
    const n = sync.write(chunk, { at: startOffset + written });
    if (n <= 0) {
      throw new Error(`SyncAccessHandle.write stalled at ${written}/${bytes.byteLength} bytes`);
    }
    written += n;
  }
}

function readAllSync(sync: SyncAccessHandleLike, totalBytes: number): Uint8Array {
  const buf = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  while (offset < totalBytes) {
    const n = sync.read(buf.subarray(offset), { at: offset });
    if (n <= 0) {
      throw new Error(`SyncAccessHandle.read stalled at ${offset}/${totalBytes} bytes`);
    }
    offset += n;
  }
  return buf;
}

function validateOpfsPath(path: string[]): { dirs: string[]; filename: string } {
  if (path.length < 2 || path.length > 4) {
    throw new Error('Invalid OPFS path depth');
  }
  const rootSegment = path[0];
  if (rootSegment !== 'batch' && rootSegment !== 'models') {
    throw new Error(`Disallowed OPFS root directory: ${String(rootSegment)}`);
  }
  for (const seg of path) {
    if (!seg || seg === '.' || seg === '..' || !OPFS_PATH_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid OPFS path segment: ${String(seg)}`);
    }
  }
  return {
    dirs: path.slice(0, -1),
    filename: path[path.length - 1] as string,
  };
}

async function resolveOpfsDir(dirs: string[], create: boolean): Promise<FileSystemDirectoryHandle> {
  let cur = await navigator.storage.getDirectory();
  for (const seg of dirs) {
    cur = await cur.getDirectoryHandle(seg, { create });
  }
  return cur;
}

async function writeOpfsAtPath(
  path: string[],
  bytes: Uint8Array,
  offset = 0,
  truncate = offset === 0,
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  let dir: FileSystemDirectoryHandle | null = null;
  let filename = '';
  try {
    const parsed = validateOpfsPath(path);
    filename = parsed.filename;
    dir = await resolveOpfsDir(parsed.dirs, true);
    const handle = (await dir.getFileHandle(filename, { create: true })) as OpfsFileHandleWithSync;
    if (typeof handle.createSyncAccessHandle === 'function') {
      const sync = await handle.createSyncAccessHandle();
      let committed = false;
      try {
        if (truncate) {
          sync.truncate(0);
        }
        writeAllSync(sync, bytes, offset);
        sync.flush();
        committed = true;
      } finally {
        sync.close();
        if (!committed && truncate && dir) {
          await dir.removeEntry(filename).catch(() => {});
        }
      }
      return { ok: true, quotaExceeded: false };
    }
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable({ keepExistingData: !truncate });
      let committed = false;
      try {
        if (offset > 0) {
          await writable.write({
            type: 'write',
            position: offset,
            data: toTransferableBuffer(bytes),
          });
        } else {
          await writable.write(toTransferableBuffer(bytes));
        }
        await writable.close();
        committed = true;
      } finally {
        if (!committed) {
          await writable.abort().catch((abortErr) => {
            console.warn(`[optical.worker][opfs-write-abort:${filename}]`, abortErr);
          });
        }
      }
      return { ok: true, quotaExceeded: false };
    }
    return { ok: false, quotaExceeded: false };
  } catch (err) {
    const quotaExceeded = isQuotaExceededError(err);
    console.warn(`[optical.worker][opfs-write:${filename || path.join('/')}]`, err);
    return { ok: false, quotaExceeded };
  }
}

async function removeOpfsAtPath(path: string[]): Promise<boolean> {
  try {
    const parsed = validateOpfsPath(path);
    const dir = await resolveOpfsDir(parsed.dirs, false);
    await dir.removeEntry(parsed.filename);
    return true;
  } catch {
    return false;
  }
}

async function writeOpfsFileSync(
  jobId: string,
  filename: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  assertValidOpfsId(jobId, 'jobId');
  return writeOpfsAtPath(['batch', jobId, filename], bytes, 0, true);
}

async function readOpfsFileSync(jobId: string, filename: string): Promise<Uint8Array> {
  const dir = await getJobDir(jobId, false);
  const handle = (await dir.getFileHandle(filename)) as OpfsFileHandleWithSync;
  if (typeof handle.createSyncAccessHandle === 'function') {
    const sync = await handle.createSyncAccessHandle();
    try {
      const size = sync.getSize();
      return readAllSync(sync, size);
    } finally {
      sync.close();
    }
  }
  const file = await handle.getFile();
  return new Uint8Array(await file.arrayBuffer());
}

async function decodeFullResRgba(
  file: File,
  targetWidth: number,
  targetHeight: number,
  heicRgbaBuffer?: ArrayBuffer,
  onStatus?: (code: WorkerStatusCode) => void,
): Promise<Uint8Array> {
  assertSafeInputDimensions({ width: targetWidth, height: targetHeight }, file.name);

  if (heicRgbaBuffer) {
    const expectedBytes = targetWidth * targetHeight * 4;
    if (heicRgbaBuffer.byteLength !== expectedBytes) {
      throw new ImageDecodeError(
        'DECODE_HEIC_FAILED',
        `HEIC RGBA buffer size mismatch (${heicRgbaBuffer.byteLength} != ${expectedBytes})`,
      );
    }
    return new Uint8Array(heicRgbaBuffer);
  }

  // Pre-decode security checks (SVG, chunked CMYK, 64 MP decompression bomb ceiling, strict HEIC gating)
  const inspected = await inspectImageBeforeDecode(file);

  // Fast lossless pure-Rust PNG decode when dimensions match target, not animated (APNG), and no eXIf chunk:
  // bypasses premultiplied OffscreenCanvas 2D readback & Brave/Firefox canvas fingerprinting noise!
  const dimsMatchTarget =
    inspected.orientedDimensions !== null &&
    inspected.orientedDimensions.width === targetWidth &&
    inspected.orientedDimensions.height === targetHeight;
  if (
    isPngSignature(inspected.header) &&
    !inspected.isAnimated &&
    dimsMatchTarget &&
    !pngHasExifChunk(inspected.header)
  ) {
    try {
      const pngBytes = new Uint8Array(await file.arrayBuffer());
      if (!pngHasExifChunk(pngBytes)) {
        return decode_png_rgba(pngBytes, targetWidth, targetHeight);
      }
    } catch (pngErr) {
      // Dimension mismatch (downscaled PNG), APNG, eXIf PNG, or unusual PNG falls back seamlessly to native decode
      console.debug('[optical.worker][pure-rust-png-fallback]', pngErr);
    }
  }

  let bitmap: ImageBitmap | null = null;
  try {
    const shouldResize =
      inspected.orientedDimensions !== null &&
      (inspected.orientedDimensions.width !== targetWidth ||
        inspected.orientedDimensions.height !== targetHeight);
    bitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'default',
      ...(shouldResize
        ? {
            resizeWidth: targetWidth,
            resizeHeight: targetHeight,
            resizeQuality: 'high',
          }
        : {}),
    });
  } catch (nativeErr) {
    // Strictly gate LGPL-3.0 libheif-js WASM fallback on HEIC magic bytes / extension (AGENTS.md §2)
    if (!inspected.isHeic) {
      throw new ImageDecodeError('DECODE_CORRUPT', `Native image decode failed: ${file.name}`, {
        cause: nativeErr,
      });
    }
    const decoded = await decodeHeicViaLazyWasm(
      file,
      Math.max(targetWidth, targetHeight),
      onStatus,
    );
    if (decoded.workingWidth === targetWidth && decoded.workingHeight === targetHeight) {
      return new Uint8Array(decoded.rgba.buffer, decoded.rgba.byteOffset, decoded.rgba.byteLength);
    }
    const srcImg = new ImageData(
      decoded.rgba as Uint8ClampedArray<ArrayBuffer>,
      decoded.workingWidth,
      decoded.workingHeight,
    );
    bitmap = await createImageBitmap(srcImg, { premultiplyAlpha: 'none' });
  }

  const w = Math.max(1, targetWidth);
  const h = Math.max(1, targetHeight);
  const canvas = new OffscreenCanvas(w, h);
  try {
    assertSafeInputDimensions({ width: bitmap.width, height: bitmap.height }, file.name);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Failed to obtain OffscreenCanvas 2D context in optical worker');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return new Uint8Array(imgData.data.buffer, imgData.data.byteOffset, imgData.data.byteLength);
  } finally {
    // Shrink canvas backing store promptly so worker releases GPU/bitmap surface memory before WASM
    canvas.width = 0;
    canvas.height = 0;
    bitmap.close();
  }
}

function parseHexRgb(hex: string | null): [number, number, number] {
  if (!hex) return [255, 255, 255];
  const clean = hex.replace(/^#/, '');
  if (clean.length !== 6) return [255, 255, 255];
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return [255, 255, 255];
  }
  return [r, g, b];
}

function isIdentityTransparentPngPreset(preset: ExportPreset): boolean {
  const printMode = preset.printAlphaMode ?? 'standard';
  return (
    preset.format === 'png' &&
    !preset.autoTrim &&
    preset.paddingPercent === 0 &&
    preset.aspectRatio === 'original' &&
    preset.backgroundColor === null &&
    printMode === 'standard'
  );
}

function printAlphaModeToCode(mode: ExportPreset['printAlphaMode']): number {
  if (mode === 'dtf_safe') return 1;
  if (mode === 'dtf_halftone') return 2;
  return 0;
}

function clampHalftoneDotPx(dotPx: number | undefined): number {
  if (typeof dotPx !== 'number' || !Number.isFinite(dotPx)) return 3;
  return Math.max(1, Math.min(8, Math.round(dotPx)));
}

function aspectRatioToCode(mode: ExportPreset['aspectRatio']): number {
  if (mode === '1:1') return 1;
  if (mode === '4:5') return 2;
  return 0;
}

function mattingModeToCode(mode: MattingMode | undefined): number {
  if (mode === 'auto') return 2;
  if (mode === 'solid_graphic') return 1;
  return 0;
}

function resolvedModeFromCode(code: number): ResolvedMattingMode {
  return code === 1 ? 'solid_graphic' : 'photo_ai';
}

function autoReasonFromCode(code: number): AutoModeReasonCode {
  switch (code) {
    case 1:
      return 'AUTO_SOLID_GRAPHIC';
    case 2:
      return 'AUTO_PHOTO_NON_UNIFORM_BORDER';
    case 3:
      return 'AUTO_PHOTO_STUDIO_SHADOW';
    case 4:
      return 'AUTO_PHOTO_PHOTOGRAPHIC';
    case 5:
      return 'AUTO_SOLID_RESCUED_AI_MISSED';
    case 6:
      return 'MANUAL_SOLID_FALLBACK_PHOTO';
    default:
      return 'MANUAL';
  }
}

async function persistAndEmitMatteOutput(params: {
  requestId: string;
  jobId: string;
  itemId: string;
  width: number;
  height: number;
  saveToOpfs: boolean;
  wasmOut: OpticalMatteOutput;
  includeModeMeta: boolean;
  startedAt: number;
  onAfterFree?: () => void;
}): Promise<void> {
  let basePng: Uint8Array;
  let maskLz4: Uint8Array;
  let thumbPng: Uint8Array;
  let bboxX: number;
  let bboxY: number;
  let bboxW: number;
  let bboxH: number;
  let thumbW: number;
  let thumbH: number;
  let specklesRemoved = 0;
  let solidBgDetected: boolean | undefined;
  let resolvedMattingMode: ResolvedMattingMode | undefined;
  let autoModeReason: AutoModeReasonCode | undefined;

  try {
    basePng = params.wasmOut.take_base_png();
    maskLz4 = params.wasmOut.take_mask_lz4();
    thumbPng = params.wasmOut.take_thumb_png();
    bboxX = params.wasmOut.bbox_x();
    bboxY = params.wasmOut.bbox_y();
    bboxW = params.wasmOut.bbox_w();
    bboxH = params.wasmOut.bbox_h();
    thumbW = params.wasmOut.thumb_w();
    thumbH = params.wasmOut.thumb_h();
    if (params.includeModeMeta) {
      specklesRemoved = params.wasmOut.speckles_removed();
      solidBgDetected = params.wasmOut.solid_bg_detected();
      resolvedMattingMode = resolvedModeFromCode(params.wasmOut.resolved_matting_mode());
      autoModeReason = autoReasonFromCode(params.wasmOut.auto_reason_code());
    }
  } finally {
    params.wasmOut.free();
    params.onAfterFree?.();
  }

  let savedToOpfs = false;
  let quotaExceeded = false;
  if (params.saveToOpfs) {
    const resPng = await writeOpfsFileSync(params.jobId, `${params.itemId}.base.png`, basePng);
    quotaExceeded = resPng.quotaExceeded;
    if (resPng.ok) {
      const resMask = await writeOpfsFileSync(params.jobId, `${params.itemId}.mask.lz4`, maskLz4);
      quotaExceeded = quotaExceeded || resMask.quotaExceeded;
      savedToOpfs = resMask.ok;
      if (!resMask.ok) {
        // Avoid leaving an orphan .base.png without its matching .mask.lz4 on mid-write quota failure
        await removeOpfsAtPath(['batch', params.jobId, `${params.itemId}.base.png`]);
      }
    }
  }

  const thumbPngBuffer = toTransferableBuffer(thumbPng);
  const transferables: Transferable[] = [thumbPngBuffer];
  const basePngBytes = basePng.byteLength;
  const maskLz4Bytes = maskLz4.byteLength;

  let basePngBuffer: ArrayBuffer | undefined;
  let maskLz4Buffer: ArrayBuffer | undefined;
  if (!savedToOpfs) {
    basePngBuffer = toTransferableBuffer(basePng);
    maskLz4Buffer = toTransferableBuffer(maskLz4);
    transferables.push(basePngBuffer, maskLz4Buffer);
  }

  postStatus(params.requestId, 'DONE', params.itemId);
  post(
    {
      type: 'MATTE_RESULT',
      requestId: params.requestId,
      result: {
        itemId: params.itemId,
        jobId: params.jobId,
        width: params.width,
        height: params.height,
        bbox: { x: bboxX, y: bboxY, width: bboxW, height: bboxH },
        thumbWidth: thumbW,
        thumbHeight: thumbH,
        thumbPngBuffer,
        basePngBytes,
        maskLz4Bytes,
        specklesRemoved,
        solidBgDetected,
        resolvedMattingMode,
        autoModeReason,
        savedToOpfs,
        quotaExceeded,
        basePngBuffer,
        maskLz4Buffer,
        wasmHeapBytes: getWasmHeapBytes(),
        elapsedMs: performance.now() - params.startedAt,
      },
    },
    transferables,
  );
}

function emitBrushPatchResult(
  requestId: string,
  patch: BrushPatchOutput | undefined,
  canUndo: boolean,
  startedAt: number,
): void {
  if (!patch) {
    post({
      type: 'BRUSH_PATCH',
      requestId,
      result: {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        rgbaBuffer: null,
        canUndo,
        elapsedMs: performance.now() - startedAt,
      },
    });
    return;
  }

  let x = 0;
  let y = 0;
  let width = 0;
  let height = 0;
  let patchRgba: Uint8Array;
  try {
    x = patch.x();
    y = patch.y();
    width = patch.width();
    height = patch.height();
    patchRgba = patch.take_rgba();
  } finally {
    patch.free();
  }

  const rgbaBuffer = toTransferableBuffer(patchRgba);
  post(
    {
      type: 'BRUSH_PATCH',
      requestId,
      result: {
        x,
        y,
        width,
        height,
        rgbaBuffer,
        canUndo,
        elapsedMs: performance.now() - startedAt,
      },
    },
    [rgbaBuffer],
  );
}

async function handleProcessMatte(
  req: Extract<OpticalWorkerRequest, { type: 'PROCESS_MATTE' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
    assertValidOpfsId(req.jobId, 'jobId');
    assertValidOpfsId(req.itemId, 'itemId');
    await ensureWasmInitialized();
    postStatus(req.requestId, 'OPTICAL_MATTING', req.itemId);

    const rgba = await decodeFullResRgba(
      req.file,
      req.targetWidth,
      req.targetHeight,
      req.heicRgbaBuffer,
    );
    const coarseMask = new Float32Array(req.maskBuffer);

    postStatus(req.requestId, 'ENCODING_OUTPUT', req.itemId);
    const modeCode = mattingModeToCode(req.mattingMode);
    const solidTol = req.solidTolerance ?? 1.35;
    const removeHoles = req.removeInteriorHoles ?? false;
    const wasmOut = process_optical_matte(
      rgba,
      req.targetWidth,
      req.targetHeight,
      coarseMask,
      req.maskWidth,
      req.maskHeight,
      req.thumbMaxPx,
      modeCode,
      solidTol,
      removeHoles,
    );

    await persistAndEmitMatteOutput({
      requestId: req.requestId,
      jobId: req.jobId,
      itemId: req.itemId,
      width: req.targetWidth,
      height: req.targetHeight,
      saveToOpfs: req.saveToOpfs,
      wasmOut,
      includeModeMeta: true,
      startedAt,
    });
  } catch (err) {
    console.error(`[optical.worker][${req.itemId}]`, err);
    const code: BatchErrorCode = err instanceof ImageDecodeError ? err.code : 'OPTICAL_FAILED';
    postWorkerError(req.requestId, code, err, req.itemId);
  }
}

async function handleExportItem(
  req: Extract<OpticalWorkerRequest, { type: 'EXPORT_ITEM' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
    assertValidOpfsId(req.jobId, 'jobId');
    assertValidOpfsId(req.itemId, 'itemId');
    await ensureWasmInitialized();
    postStatus(req.requestId, 'ENCODING_OUTPUT', req.itemId);

    const basePng = req.basePngBuffer
      ? new Uint8Array(req.basePngBuffer)
      : await readOpfsFileSync(req.jobId, `${req.itemId}.base.png`);

    let outputBytes: Uint8Array;
    if (isIdentityTransparentPngPreset(req.preset)) {
      // Zero-cost fast path: already stored as straight-alpha PNG in OPFS
      outputBytes = basePng;
    } else {
      const [bgR, bgG, bgB] = parseHexRgb(req.preset.backgroundColor);
      outputBytes = export_from_base_png_with_print(
        basePng,
        req.bbox.x,
        req.bbox.y,
        req.bbox.width,
        req.bbox.height,
        req.preset.autoTrim,
        req.preset.paddingPercent,
        aspectRatioToCode(req.preset.aspectRatio),
        req.preset.backgroundColor !== null,
        bgR,
        bgG,
        bgB,
        req.preset.format === 'jpg',
        req.preset.jpgQuality,
        printAlphaModeToCode(req.preset.printAlphaMode),
        clampHalftoneDotPx(req.preset.halftoneDotPx),
      );
    }

    const outputBuffer = toTransferableBuffer(outputBytes);
    postStatus(req.requestId, 'DONE', req.itemId);
    post(
      {
        type: 'EXPORT_RESULT',
        requestId: req.requestId,
        result: {
          itemId: req.itemId,
          format: req.preset.format,
          outputBuffer,
          elapsedMs: performance.now() - startedAt,
        },
      },
      [outputBuffer],
    );
  } catch (err) {
    console.error(`[optical.worker][export:${req.itemId}]`, err);
    postWorkerError(req.requestId, 'OPTICAL_FAILED', err, req.itemId);
  }
}

function deduplicateSanitizedZipName(
  rawName: string,
  format: ExportPreset['format'],
  usedLower: Set<string>,
): string {
  const clean = sanitizeZipEntryName(rawName, format);
  const dotIdx = clean.lastIndexOf('.');
  const stem = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const ext = dotIdx > 0 ? clean.slice(dotIdx) : `.${format}`;
  let candidate = `${stem}${ext}`;
  let suffix = 2;
  while (usedLower.has(candidate.toLowerCase())) {
    candidate = `${stem}-${suffix}${ext}`;
    suffix += 1;
  }
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

async function handleBuildZip(
  req: Extract<OpticalWorkerRequest, { type: 'BUILD_ZIP' }>,
): Promise<void> {
  const startedAt = performance.now();
  const zipFilename = 'export.zip';
  try {
    assertValidOpfsId(req.jobId, 'jobId');
    const usedNames = new Set<string>();
    const validatedEntries = req.entries.map((entry) => {
      assertValidOpfsId(entry.itemId, 'itemId');
      return {
        ...entry,
        archiveName: deduplicateSanitizedZipName(entry.archiveName, req.preset.format, usedNames),
      };
    });

    await ensureWasmInitialized();
    postStatus(req.requestId, 'ENCODING_OUTPUT');

    const identityPng = isIdentityTransparentPngPreset(req.preset);
    const [bgR, bgG, bgB] = parseHexRgb(req.preset.backgroundColor);
    const aspectCode = aspectRatioToCode(req.preset.aspectRatio);
    const hasSolidBg = req.preset.backgroundColor !== null;
    const outputJpg = req.preset.format === 'jpg';
    const jpgQuality = req.preset.jpgQuality;
    const printAlphaCode = printAlphaModeToCode(req.preset.printAlphaMode);
    const halftoneDotPx = clampHalftoneDotPx(req.preset.halftoneDotPx);

    // Yield one image at a time so peak RAM stays O(1) (~1 decoded image max)
    async function* entryStream() {
      for (const entry of validatedEntries) {
        const basePng = await readOpfsFileSync(req.jobId, `${entry.itemId}.base.png`);
        const bytes = identityPng
          ? basePng
          : export_from_base_png_with_print(
              basePng,
              entry.bbox.x,
              entry.bbox.y,
              entry.bbox.width,
              entry.bbox.height,
              req.preset.autoTrim,
              req.preset.paddingPercent,
              aspectCode,
              hasSolidBg,
              bgR,
              bgG,
              bgB,
              outputJpg,
              jpgQuality,
              printAlphaCode,
              halftoneDotPx,
            );
        yield {
          name: entry.archiveName,
          input: bytes,
          lastModified: new Date(),
        };
      }
    }

    // Acquire OPFS output handle BEFORE constructing the ZIP stream/reader
    const dir = await getJobDir(req.jobId, true);
    const handle = (await dir.getFileHandle(zipFilename, {
      create: true,
    })) as OpfsFileHandleWithSync;
    let totalBytes = 0;

    if (typeof handle.createSyncAccessHandle === 'function') {
      const sync = await handle.createSyncAccessHandle();
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let completed = false;
      try {
        const zipStream = makeZip(entryStream(), { compress: false });
        reader = zipStream.getReader();
        sync.truncate(0);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            writeAllSync(sync, value, totalBytes);
            totalBytes += value.byteLength;
          }
        }
        sync.flush();
        completed = true;
      } catch (err) {
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        throw err;
      } finally {
        if (reader) {
          if (!completed) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }
        sync.close();
        if (!completed) {
          await dir.removeEntry(zipFilename).catch(() => {});
        }
      }
    } else if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let committed = false;
      try {
        const zipStream = makeZip(entryStream(), { compress: false });
        reader = zipStream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await writable.write(toTransferableBuffer(value));
            totalBytes += value.byteLength;
          }
        }
        await writable.close();
        committed = true;
      } catch (err) {
        if (reader) {
          await reader.cancel().catch(() => {});
        }
        throw err;
      } finally {
        if (reader) {
          reader.releaseLock();
        }
        if (!committed) {
          await writable.abort().catch((abortErr) => {
            console.warn(`[optical.worker][build-zip-abort:${req.jobId}]`, abortErr);
          });
        }
      }
    } else {
      throw new Error('OPFS writable handle unavailable for disk-streamed ZIP');
    }

    postStatus(req.requestId, 'DONE');
    post({
      type: 'ZIP_RESULT',
      requestId: req.requestId,
      result: {
        jobId: req.jobId,
        zipFilename,
        zipBytes: totalBytes,
        fileCount: validatedEntries.length,
        elapsedMs: performance.now() - startedAt,
      },
    });
  } catch (err) {
    const code: BatchErrorCode = isQuotaExceededError(err) ? 'QUOTA_EXCEEDED' : 'OPTICAL_FAILED';
    console.error(`[optical.worker][build-zip:${req.jobId}]`, err);
    postWorkerError(req.requestId, code, err);
  }
}

async function handleRenderOriginalPreview(
  req: Extract<OpticalWorkerRequest, { type: 'RENDER_ORIGINAL_PREVIEW' }>,
): Promise<void> {
  try {
    const inspected = await inspectImageBeforeDecode(req.file);
    const maxEdge = Math.max(1, Math.min(4096, Math.round(req.maxLongEdgePx || 2048)));
    const preClamped = inspected.orientedDimensions
      ? clampImageDimensions(
          inspected.orientedDimensions.width,
          inspected.orientedDimensions.height,
          maxEdge,
        )
      : null;

    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(req.file, {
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
      });
    } catch (nativeErr) {
      if (!inspected.isHeic) {
        throw new ImageDecodeError(
          'DECODE_CORRUPT',
          `Native preview decode failed: ${req.file.name}`,
          {
            cause: nativeErr,
          },
        );
      }
      const decoded = await decodeHeicViaLazyWasm(req.file, maxEdge, (code) =>
        postStatus(req.requestId, code),
      );
      const srcImg = new ImageData(
        decoded.rgba as Uint8ClampedArray<ArrayBuffer>,
        decoded.workingWidth,
        decoded.workingHeight,
      );
      bitmap = await createImageBitmap(srcImg, { premultiplyAlpha: 'none' });
    }

    const clamped = clampImageDimensions(bitmap.width, bitmap.height, maxEdge);
    const outW = Math.max(1, clamped.width);
    const outH = Math.max(1, clamped.height);
    const canvas = new OffscreenCanvas(outW, outH);
    try {
      assertSafeInputDimensions({ width: bitmap.width, height: bitmap.height }, req.file.name);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Failed to obtain OffscreenCanvas 2D context for preview');
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, outW, outH);

      // Use compact JPEG for opaque photo formats (JPEG/HEIC), PNG for formats that may contain alpha
      const isOpaquePhoto =
        inspected.isHeic ||
        (inspected.header.length >= 2 &&
          inspected.header[0] === 0xff &&
          inspected.header[1] === 0xd8);
      const mimeType: 'image/png' | 'image/jpeg' = isOpaquePhoto ? 'image/jpeg' : 'image/png';
      const blob = await canvas.convertToBlob({
        type: mimeType,
        quality: mimeType === 'image/jpeg' ? 0.92 : undefined,
      });
      const previewBuffer = await blob.arrayBuffer();

      post(
        {
          type: 'ORIGINAL_PREVIEW_RESULT',
          requestId: req.requestId,
          result: {
            previewBuffer,
            mimeType,
            width: outW,
            height: outH,
          },
        },
        [previewBuffer],
      );
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      bitmap.close();
    }
  } catch (err) {
    console.error(`[optical.worker][preview:${req.file.name}]`, err);
    const code: BatchErrorCode = err instanceof ImageDecodeError ? err.code : 'OPTICAL_FAILED';
    postWorkerError(req.requestId, code, err);
  }
}

async function handleOpenBrushSession(
  req: Extract<OpticalWorkerRequest, { type: 'OPEN_BRUSH_SESSION' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
    assertValidOpfsId(req.jobId, 'jobId');
    assertValidOpfsId(req.itemId, 'itemId');
    await ensureWasmInitialized();
    disposeBrushSession();
    postStatus(req.requestId, 'OPTICAL_MATTING', req.itemId);

    const origRgba = await decodeFullResRgba(
      req.file,
      req.targetWidth,
      req.targetHeight,
      undefined,
      (code) => postStatus(req.requestId, code, req.itemId),
    );

    const basePng = req.basePngBuffer
      ? new Uint8Array(req.basePngBuffer)
      : await readOpfsFileSync(req.jobId, `${req.itemId}.base.png`);

    let maskLz4: Uint8Array;
    if (req.maskLz4Buffer) {
      maskLz4 = new Uint8Array(req.maskLz4Buffer);
    } else {
      try {
        maskLz4 = await readOpfsFileSync(req.jobId, `${req.itemId}.mask.lz4`);
      } catch {
        maskLz4 = new Uint8Array(0);
      }
    }

    const session = new BrushSession(origRgba, basePng, maskLz4);
    activeBrushSession = { session, jobId: req.jobId, itemId: req.itemId };

    const workRgbaBuffer = toTransferableBuffer(session.copy_work_rgba());
    const origRgbaBuffer = toTransferableBuffer(origRgba);

    postStatus(req.requestId, 'DONE', req.itemId);
    post(
      {
        type: 'BRUSH_OPENED',
        requestId: req.requestId,
        result: {
          jobId: req.jobId,
          itemId: req.itemId,
          width: session.width(),
          height: session.height(),
          workRgbaBuffer,
          origRgbaBuffer,
          elapsedMs: performance.now() - startedAt,
        },
      },
      [workRgbaBuffer, origRgbaBuffer],
    );
  } catch (err) {
    disposeBrushSession();
    console.error(`[optical.worker][brush-open:${req.itemId}]`, err);
    postWorkerError(req.requestId, 'OPTICAL_FAILED', err, req.itemId);
  }
}

function handleApplyBrushStroke(
  req: Extract<OpticalWorkerRequest, { type: 'APPLY_BRUSH_STROKE' }>,
): void {
  const startedAt = performance.now();
  try {
    if (!activeBrushSession) {
      throw new Error('No active BrushSession in optical.worker');
    }
    const pts = new Float32Array(req.points);
    const patch = activeBrushSession.session.apply_stroke(
      pts,
      req.radius,
      brushModeToCode(req.mode),
      req.hardness,
    );
    emitBrushPatchResult(req.requestId, patch, activeBrushSession.session.can_undo(), startedAt);
  } catch (err) {
    console.error('[optical.worker][brush-stroke]', err);
    postWorkerError(req.requestId, 'OPTICAL_FAILED', err);
  }
}

function handleUndoBrushStroke(
  req: Extract<OpticalWorkerRequest, { type: 'UNDO_BRUSH_STROKE' }>,
): void {
  const startedAt = performance.now();
  try {
    if (!activeBrushSession) {
      throw new Error('No active BrushSession in optical.worker');
    }
    const patch = activeBrushSession.session.undo();
    emitBrushPatchResult(req.requestId, patch, activeBrushSession.session.can_undo(), startedAt);
  } catch (err) {
    console.error('[optical.worker][brush-undo]', err);
    postWorkerError(req.requestId, 'OPTICAL_FAILED', err);
  }
}

async function handleCommitBrushSession(
  req: Extract<OpticalWorkerRequest, { type: 'COMMIT_BRUSH_SESSION' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
    assertValidOpfsId(req.jobId, 'jobId');
    assertValidOpfsId(req.itemId, 'itemId');
    if (
      !activeBrushSession ||
      activeBrushSession.jobId !== req.jobId ||
      activeBrushSession.itemId !== req.itemId
    ) {
      throw new Error(`No matching BrushSession to commit for ${req.jobId}/${req.itemId}`);
    }
    postStatus(req.requestId, 'ENCODING_OUTPUT', req.itemId);
    const width = activeBrushSession.session.width();
    const height = activeBrushSession.session.height();
    const wasmOut = activeBrushSession.session.commit(req.thumbMaxPx);

    await persistAndEmitMatteOutput({
      requestId: req.requestId,
      jobId: req.jobId,
      itemId: req.itemId,
      width,
      height,
      saveToOpfs: req.saveToOpfs,
      wasmOut,
      includeModeMeta: false,
      startedAt,
      onAfterFree: disposeBrushSession,
    });
  } catch (err) {
    if (
      activeBrushSession &&
      activeBrushSession.jobId === req.jobId &&
      activeBrushSession.itemId === req.itemId
    ) {
      disposeBrushSession();
    }
    console.error(`[optical.worker][brush-commit:${req.itemId}]`, err);
    postWorkerError(req.requestId, 'OPTICAL_FAILED', err, req.itemId);
  }
}

// Serialize all incoming worker requests via a Promise queue chain to prevent concurrent WASM/OPFS races
self.onmessage = (event: MessageEvent<OpticalWorkerRequest>) => {
  const message = event.data;
  messageQueue = messageQueue
    .then(async () => {
      if (message.type === 'HEALTH_CHECK') {
        try {
          await ensureWasmInitialized();
          const encoderFlags = self_test_encoders();
          post({
            type: 'HEALTH_RESULT',
            requestId: message.requestId,
            report: {
              status: 'WASM_READY',
              coreVersion: core_version(),
              simd128Enabled: simd128_enabled(),
              pngEncoderOk: (encoderFlags & 1) === 1,
              jpgEncoderOk: (encoderFlags & 2) === 2,
            },
          });
        } catch (err) {
          console.error('[optical.worker][health]', err);
          postWorkerError(message.requestId, 'OPTICAL_FAILED', err);
        }
      } else if (message.type === 'PROCESS_MATTE') {
        await handleProcessMatte(message);
      } else if (message.type === 'EXPORT_ITEM') {
        await handleExportItem(message);
      } else if (message.type === 'BUILD_ZIP') {
        await handleBuildZip(message);
      } else if (message.type === 'OPEN_BRUSH_SESSION') {
        await handleOpenBrushSession(message);
      } else if (message.type === 'APPLY_BRUSH_STROKE') {
        handleApplyBrushStroke(message);
      } else if (message.type === 'UNDO_BRUSH_STROKE') {
        handleUndoBrushStroke(message);
      } else if (message.type === 'COMMIT_BRUSH_SESSION') {
        await handleCommitBrushSession(message);
      } else if (message.type === 'CLOSE_BRUSH_SESSION') {
        const matchesSession =
          !message.jobId ||
          !message.itemId ||
          (activeBrushSession?.jobId === message.jobId &&
            activeBrushSession?.itemId === message.itemId);
        if (matchesSession) {
          disposeBrushSession();
        }
        post({
          type: 'BRUSH_CLOSED',
          requestId: message.requestId,
          wasmHeapBytes: getWasmHeapBytes(),
        });
      } else if (message.type === 'RENDER_ORIGINAL_PREVIEW') {
        await handleRenderOriginalPreview(message);
      } else if (message.type === 'WRITE_OPFS_FILE') {
        const res = await writeOpfsAtPath(
          message.path,
          new Uint8Array(message.data),
          message.offset ?? 0,
          message.truncate ?? (message.offset ?? 0) === 0,
        );
        post({
          type: 'OPFS_WRITE_RESULT',
          requestId: message.requestId,
          ok: res.ok,
          quotaExceeded: res.quotaExceeded,
        });
      } else if (message.type === 'DELETE_OPFS_FILE') {
        const ok = await removeOpfsAtPath(message.path);
        post({
          type: 'OPFS_DELETE_RESULT',
          requestId: message.requestId,
          ok,
        });
      }
    })
    .catch((err) => {
      console.error('[optical.worker][queue]', err);
    });
};
