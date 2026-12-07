import { makeZip } from 'client-zip';
import init, {
  core_version,
  export_from_base_png,
  process_optical_matte,
  self_test_encoders,
  simd128_enabled,
} from '../../crates/matte-core-wasm/pkg/matte_core_wasm.js';
import type {
  BatchErrorCode,
  ExportPreset,
  OpticalWorkerRequest,
  OpticalWorkerResponse,
  WorkerStatusCode,
} from '../core/types';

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

let wasmInitPromise: Promise<unknown> | null = null;

async function ensureWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = init();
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

async function getJobDir(jobId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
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

async function writeOpfsFileSync(
  jobId: string,
  filename: string,
  bytes: Uint8Array,
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  try {
    const dir = await getJobDir(jobId, true);
    const handle = (await dir.getFileHandle(filename, { create: true })) as OpfsFileHandleWithSync;
    if (typeof handle.createSyncAccessHandle === 'function') {
      const sync = await handle.createSyncAccessHandle();
      try {
        sync.truncate(0);
        sync.write(bytes, { at: 0 });
        sync.flush();
      } finally {
        sync.close();
      }
      return { ok: true, quotaExceeded: false };
    }
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      try {
        const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
        copy.set(bytes);
        await writable.write(copy.buffer);
      } finally {
        await writable.close();
      }
      return { ok: true, quotaExceeded: false };
    }
    return { ok: false, quotaExceeded: false };
  } catch (err) {
    const quotaExceeded = isQuotaExceededError(err);
    console.warn(`[optical.worker][opfs-write:${filename}]`, err);
    return { ok: false, quotaExceeded };
  }
}

async function readOpfsFileSync(jobId: string, filename: string): Promise<Uint8Array> {
  const dir = await getJobDir(jobId, false);
  const handle = (await dir.getFileHandle(filename)) as OpfsFileHandleWithSync;
  if (typeof handle.createSyncAccessHandle === 'function') {
    const sync = await handle.createSyncAccessHandle();
    try {
      const size = sync.getSize();
      const buf = new Uint8Array(new ArrayBuffer(size));
      sync.read(buf, { at: 0 });
      return buf;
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
): Promise<Uint8Array> {
  if (heicRgbaBuffer) {
    return new Uint8Array(heicRgbaBuffer);
  }

  const bitmap = await createImageBitmap(file, {
    imageOrientation: 'from-image',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'default',
  });
  try {
    const w = Math.max(1, targetWidth);
    const h = Math.max(1, targetHeight);
    const canvas = new OffscreenCanvas(w, h);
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
  return (
    preset.format === 'png' &&
    !preset.autoTrim &&
    preset.paddingPercent === 0 &&
    preset.aspectRatio === 'original' &&
    preset.backgroundColor === null
  );
}

function aspectRatioToCode(mode: ExportPreset['aspectRatio']): number {
  if (mode === '1:1') return 1;
  if (mode === '4:5') return 2;
  return 0;
}

async function handleProcessMatte(
  req: Extract<OpticalWorkerRequest, { type: 'PROCESS_MATTE' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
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
    const wasmOut = process_optical_matte(
      rgba,
      req.targetWidth,
      req.targetHeight,
      coarseMask,
      req.maskWidth,
      req.maskHeight,
      req.thumbMaxPx,
    );

    let basePng: Uint8Array;
    let maskLz4: Uint8Array;
    let thumbPng: Uint8Array;
    let bboxX: number;
    let bboxY: number;
    let bboxW: number;
    let bboxH: number;
    let thumbW: number;
    let thumbH: number;
    let specklesRemoved: number;

    try {
      basePng = wasmOut.take_base_png();
      maskLz4 = wasmOut.take_mask_lz4();
      thumbPng = wasmOut.take_thumb_png();
      bboxX = wasmOut.bbox_x();
      bboxY = wasmOut.bbox_y();
      bboxW = wasmOut.bbox_w();
      bboxH = wasmOut.bbox_h();
      thumbW = wasmOut.thumb_w();
      thumbH = wasmOut.thumb_h();
      specklesRemoved = wasmOut.speckles_removed();
    } finally {
      wasmOut.free();
    }

    let savedToOpfs = false;
    let quotaExceeded = false;
    if (req.saveToOpfs) {
      const resPng = await writeOpfsFileSync(req.jobId, `${req.itemId}.base.png`, basePng);
      quotaExceeded = resPng.quotaExceeded;
      if (resPng.ok) {
        const resMask = await writeOpfsFileSync(req.jobId, `${req.itemId}.mask.lz4`, maskLz4);
        quotaExceeded = quotaExceeded || resMask.quotaExceeded;
        savedToOpfs = resMask.ok;
      }
    }

    const thumbOut = new Uint8Array(new ArrayBuffer(thumbPng.byteLength));
    thumbOut.set(thumbPng);
    const transferables: Transferable[] = [thumbOut.buffer];

    let basePngBuffer: ArrayBuffer | undefined;
    let maskLz4Buffer: ArrayBuffer | undefined;
    if (!savedToOpfs) {
      const baseCopy = new Uint8Array(new ArrayBuffer(basePng.byteLength));
      baseCopy.set(basePng);
      const maskCopy = new Uint8Array(new ArrayBuffer(maskLz4.byteLength));
      maskCopy.set(maskLz4);
      basePngBuffer = baseCopy.buffer;
      maskLz4Buffer = maskCopy.buffer;
      transferables.push(basePngBuffer, maskLz4Buffer);
    }

    postStatus(req.requestId, 'DONE', req.itemId);
    post(
      {
        type: 'MATTE_RESULT',
        requestId: req.requestId,
        result: {
          itemId: req.itemId,
          jobId: req.jobId,
          width: req.targetWidth,
          height: req.targetHeight,
          bbox: { x: bboxX, y: bboxY, width: bboxW, height: bboxH },
          thumbWidth: thumbW,
          thumbHeight: thumbH,
          thumbPngBuffer: thumbOut.buffer,
          basePngBytes: basePng.byteLength,
          maskLz4Bytes: maskLz4.byteLength,
          specklesRemoved,
          savedToOpfs,
          quotaExceeded,
          basePngBuffer,
          maskLz4Buffer,
          elapsedMs: performance.now() - startedAt,
        },
      },
      transferables,
    );
  } catch (err) {
    console.error(`[optical.worker][${req.itemId}]`, err);
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      itemId: req.itemId,
      code: 'OPTICAL_FAILED',
    });
  }
}

async function handleExportItem(
  req: Extract<OpticalWorkerRequest, { type: 'EXPORT_ITEM' }>,
): Promise<void> {
  const startedAt = performance.now();
  try {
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
      outputBytes = export_from_base_png(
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
      );
    }

    const outCopy = new Uint8Array(new ArrayBuffer(outputBytes.byteLength));
    outCopy.set(outputBytes);

    postStatus(req.requestId, 'DONE', req.itemId);
    post(
      {
        type: 'EXPORT_RESULT',
        requestId: req.requestId,
        result: {
          itemId: req.itemId,
          format: req.preset.format,
          outputBuffer: outCopy.buffer,
          elapsedMs: performance.now() - startedAt,
        },
      },
      [outCopy.buffer],
    );
  } catch (err) {
    console.error(`[optical.worker][export:${req.itemId}]`, err);
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      itemId: req.itemId,
      code: 'OPTICAL_FAILED',
    });
  }
}

async function handleBuildZip(
  req: Extract<OpticalWorkerRequest, { type: 'BUILD_ZIP' }>,
): Promise<void> {
  const startedAt = performance.now();
  const zipFilename = 'export.zip';
  try {
    await ensureWasmInitialized();
    postStatus(req.requestId, 'ENCODING_OUTPUT');

    const identityPng = isIdentityTransparentPngPreset(req.preset);
    const [bgR, bgG, bgB] = parseHexRgb(req.preset.backgroundColor);
    const aspectCode = aspectRatioToCode(req.preset.aspectRatio);
    const hasSolidBg = req.preset.backgroundColor !== null;
    const outputJpg = req.preset.format === 'jpg';
    const jpgQuality = req.preset.jpgQuality;

    // Yield one image at a time so peak RAM stays O(1) (~1 decoded image max)
    async function* entryStream() {
      for (const entry of req.entries) {
        const basePng = await readOpfsFileSync(req.jobId, `${entry.itemId}.base.png`);
        const bytes = identityPng
          ? basePng
          : export_from_base_png(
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
            );
        yield {
          name: entry.archiveName,
          input: bytes,
          lastModified: new Date(),
        };
      }
    }

    const dir = await getJobDir(req.jobId, true);
    const handle = (await dir.getFileHandle(zipFilename, {
      create: true,
    })) as OpfsFileHandleWithSync;
    const zipStream = makeZip(entryStream(), { compress: false });
    const reader = zipStream.getReader();
    let totalBytes = 0;

    if (typeof handle.createSyncAccessHandle === 'function') {
      const sync = await handle.createSyncAccessHandle();
      try {
        sync.truncate(0);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            sync.write(value, { at: totalBytes });
            totalBytes += value.byteLength;
          }
        }
        sync.flush();
      } finally {
        reader.releaseLock();
        sync.close();
      }
    } else if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
            copy.set(value);
            await writable.write(copy.buffer);
            totalBytes += value.byteLength;
          }
        }
      } finally {
        reader.releaseLock();
        await writable.close();
      }
    } else {
      reader.releaseLock();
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
        fileCount: req.entries.length,
        elapsedMs: performance.now() - startedAt,
      },
    });
  } catch (err) {
    const code: BatchErrorCode = isQuotaExceededError(err) ? 'QUOTA_EXCEEDED' : 'OPTICAL_FAILED';
    console.error(`[optical.worker][build-zip:${req.jobId}]`, err);
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      code,
    });
  }
}

self.onmessage = async (event: MessageEvent<OpticalWorkerRequest>) => {
  const message = event.data;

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
      post({
        type: 'WORKER_ERROR',
        requestId: message.requestId,
        code: 'OPTICAL_FAILED',
      });
    }
  } else if (message.type === 'PROCESS_MATTE') {
    await handleProcessMatte(message);
  } else if (message.type === 'EXPORT_ITEM') {
    await handleExportItem(message);
  } else if (message.type === 'BUILD_ZIP') {
    await handleBuildZip(message);
  }
};
