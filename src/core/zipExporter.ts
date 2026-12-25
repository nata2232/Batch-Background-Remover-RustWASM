import { makeZip } from 'client-zip';
import {
  acquireJobLock,
  type BatchOpfsAdapter,
  createBrowserBatchOpfsAdapter,
  type LockProvider,
  markJobDownloaded,
} from './opfsSession';
import { type OpticalBridge, OpticalWorkerError } from './opticalBridge';
import type {
  CleanAlphaBBox,
  ExportFormat,
  ExportPreset,
  OpticalZipEntry,
  WorkerStatusCode,
} from './types';

export const MAX_FILENAME_STEM_UTF8_BYTES = 180;
export const DEFAULT_MAX_BOUNDED_RAM_ITEMS = 10;

// Control chars (C0 + DEL), Unicode BiDi overrides/isolates/marks, and OS-illegal filename chars
const UNSAFE_FILENAME_CHARS_REGEX =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional filename control-char sanitization
  /[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/g;
const WINDOWS_RESERVED_STEM_REGEX = /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])([\s.]|$)/i;

function normalizeSafeUnicode(value: string): string {
  // Replace lone UTF-16 surrogates cleanly before NFC normalization so macOS NFD vs Windows NFC
  // filenames deduplicate consistently and never collide after UTF-8 replacement (`\uFFFD`).
  const wellFormed =
    typeof (value as string & { toWellFormed?: () => string }).toWellFormed === 'function'
      ? (value as string & { toWellFormed: () => string }).toWellFormed()
      : value.replace(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
          '\uFFFD',
        );
  return wellFormed.replace(/\uFFFD/g, '_').normalize('NFC');
}

export interface ExportableBatchItem {
  itemId: string;
  filename: string;
  bbox: CleanAlphaBBox;
  savedToOpfs: boolean;
  /** Present only for in-memory Incognito items not yet flushed. */
  basePngBuffer?: ArrayBuffer;
}

export interface BatchExportOutcome {
  mode: 'single' | 'zip-opfs' | 'zip-bounded-chunk';
  downloadFilename: string;
  fileCount: number;
  totalBytes: number;
  elapsedMs: number;
  /** Number of browser file downloads triggered (1 = single user-gesture safe download). */
  downloadCount?: number;
}

export const DEFAULT_TRANSPARENT_PNG_PRESET: ExportPreset = {
  autoTrim: false,
  paddingPercent: 0,
  aspectRatio: 'original',
  backgroundColor: null,
  format: 'png',
  jpgQuality: 92,
  printAlphaMode: 'standard',
  halftoneDotPx: 3,
};

function utf8ByteLengthOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function clampUtf8Bytes(str: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0) ?? 0;
    const len = utf8ByteLengthOfCodePoint(cp);
    if (bytes + len > maxBytes) {
      break;
    }
    out += ch;
    bytes += len;
  }
  return out;
}

function trimEdgeDotsAndSpaces(value: string): string {
  return value.replace(/^[.\s]+|[.\s]+$/g, '');
}

/**
 * Sanitizes a user filename into a safe cross-platform stem:
 * - Strips path components, control chars (`\x00-\x1F`, `\x7F`), Unicode BiDi overrides, and OS-illegal chars (`<>:"/\|?*`).
 * - Trims leading/trailing dots and whitespace.
 * - Prefixes Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9` -> `_CON`).
 * - Clamps UTF-8 byte length to `<= 180` bytes (leaving ample headroom for `-999.png` within 255-byte OS limits).
 */
export function sanitizeBaseName(filename: string): string {
  const normalized = normalizeSafeUnicode(filename);
  const leaf = normalized.split(/[/\\]/).pop() ?? normalized;
  const cleaned = trimEdgeDotsAndSpaces(leaf.replace(UNSAFE_FILENAME_CHARS_REGEX, ''));
  if (!cleaned) return 'cutout';

  const dotIdx = cleaned.lastIndexOf('.');
  let stem = dotIdx > 0 ? cleaned.slice(0, dotIdx) : cleaned;
  stem = trimEdgeDotsAndSpaces(stem);
  if (!stem) return 'cutout';

  if (WINDOWS_RESERVED_STEM_REGEX.test(stem)) {
    stem = `_${stem}`;
  }

  stem = trimEdgeDotsAndSpaces(clampUtf8Bytes(stem, MAX_FILENAME_STEM_UTF8_BYTES));
  return stem || 'cutout';
}

export function replaceOutputExtension(filename: string, format: ExportFormat): string {
  const stem = sanitizeBaseName(filename);
  return `${stem}.${format}`;
}

/**
 * Re-validates a ZIP archive entry filename (used as defense-in-depth inside `optical.worker.ts`).
 */
export function sanitizeZipEntryName(
  archiveName: string,
  fallbackExt: ExportFormat = 'png',
): string {
  const normalized = normalizeSafeUnicode(archiveName);
  const leaf = normalized.split(/[/\\]/).pop() ?? normalized;
  const cleaned = trimEdgeDotsAndSpaces(leaf.replace(UNSAFE_FILENAME_CHARS_REGEX, ''));
  const lower = cleaned.toLowerCase();
  const ext: ExportFormat = lower.endsWith('.jpg')
    ? 'jpg'
    : lower.endsWith('.png')
      ? 'png'
      : fallbackExt;
  const stem = sanitizeBaseName(cleaned);
  return `${stem}.${ext}`;
}

function sanitizeZipDownloadFilename(rawName: string): string {
  const stem = sanitizeBaseName(rawName);
  return `${stem}.zip`;
}

/**
 * Generates collision-free archive filenames following project conventions:
 * - Always switches extension to `.png` or `.jpg`.
 * - Deduplicates case-insensitively with `-2`, `-3`, ... suffixes (`IMG_0001.png`, `IMG_0001-2.png`).
 */
export function buildUniqueExportFilenames(
  items: ReadonlyArray<{ itemId: string; filename: string }>,
  format: ExportFormat,
): Map<string, string> {
  const result = new Map<string, string>();
  const usedLower = new Set<string>();

  for (const item of items) {
    const stem = sanitizeBaseName(item.filename);
    let candidate = `${stem}.${format}`;
    let suffix = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${stem}-${suffix}.${format}`;
      suffix += 1;
    }
    usedLower.add(candidate.toLowerCase());
    result.set(item.itemId, candidate);
  }

  return result;
}

export function triggerFileDownload(
  blobOrFile: Blob | File,
  filename: string,
  revokeAfterMs = 120_000,
): void {
  const url = URL.createObjectURL(blobOrFile);
  let scheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    scheduled = true;
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, revokeAfterMs);
  } finally {
    if (!scheduled) {
      URL.revokeObjectURL(url);
    }
  }
}

/**
 * Streams `client-zip` STORE chunks into an in-memory Uint8Array list ONLY for bounded
 * Incognito chunks (`<= 10` images) when OPFS disk handles are unavailable.
 */
export async function buildBoundedStoreZipParts(
  entries: AsyncIterable<{ name: string; input: Uint8Array; lastModified?: Date }>,
): Promise<{ parts: Uint8Array<ArrayBuffer>[]; totalBytes: number }> {
  const zipStream = makeZip(entries, { compress: false });
  const reader = zipStream.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const chunk = new Uint8Array(new ArrayBuffer(value.byteLength));
        chunk.set(value);
        parts.push(chunk);
        totalBytes += chunk.byteLength;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  return { parts, totalBytes };
}

export interface ExportBatchParams {
  jobId: string;
  items: ExportableBatchItem[];
  preset: ExportPreset;
  opticalBridge: Pick<OpticalBridge, 'exportItem' | 'buildZip'>;
  opfsStorage?: BatchOpfsAdapter;
  zipDownloadName?: string;
  markDownloaded?: boolean;
  /**
   * Acquires an exclusive `bg_job_<jobId>` Web Lock for the export duration.
   * Defaults to `Boolean(markDownloaded)` to protect recovery exports from cross-tab GC,
   * while active orchestrator exports pass `false` because the orchestrator already holds the lock.
   */
  acquireJobLock?: boolean;
  lockProvider?: LockProvider | null;
  /** Maximum number of in-RAM items ever bundled into one in-memory STORE ZIP (default 10). */
  maxBoundedRamItems?: number;
  onStatus?: (code: WorkerStatusCode) => void;
  downloadFn?: (blobOrFile: Blob | File, filename: string) => void;
}

async function exportSingleFile(
  jobId: string,
  item: ExportableBatchItem,
  preset: ExportPreset,
  opticalBridge: Pick<OpticalBridge, 'exportItem'>,
  download: (blobOrFile: Blob | File, filename: string) => void,
  onStatus?: (code: WorkerStatusCode) => void,
  filenameOverride?: string,
): Promise<{ filename: string; bytes: number }> {
  const exported = await opticalBridge.exportItem({
    jobId,
    itemId: item.itemId,
    bbox: item.bbox,
    preset,
    basePngBuffer: item.savedToOpfs ? undefined : item.basePngBuffer,
    onStatus,
  });
  const mime = exported.format === 'jpg' ? 'image/jpeg' : 'image/png';
  const downloadFilename =
    filenameOverride ?? replaceOutputExtension(item.filename, exported.format);
  const blob = new Blob([exported.outputBuffer], { type: mime });
  download(blob, downloadFilename);
  return { filename: downloadFilename, bytes: exported.outputBuffer.byteLength };
}

async function exportOpfsItemsToDiskZip(
  jobId: string,
  opfsItems: ExportableBatchItem[],
  uniqueNames: Map<string, string>,
  preset: ExportPreset,
  opticalBridge: Pick<OpticalBridge, 'buildZip'>,
  opfs: BatchOpfsAdapter,
  zipDownloadName: string,
  download: (blobOrFile: Blob | File, filename: string) => void,
  onStatus?: (code: WorkerStatusCode) => void,
): Promise<{ fileCount: number; totalBytes: number }> {
  const entries: OpticalZipEntry[] = opfsItems.map((item) => ({
    itemId: item.itemId,
    archiveName:
      uniqueNames.get(item.itemId) ?? replaceOutputExtension(item.filename, preset.format),
    bbox: item.bbox,
  }));

  const built = await opticalBridge.buildZip({
    jobId,
    entries,
    preset,
    onStatus,
  });

  const zipFile = await opfs.readExportZipFile(jobId);
  if (!zipFile) {
    throw new Error('Failed to open OPFS export.zip handle after disk streaming');
  }

  // Disk-backed File URL -> browser streams bytes from OPFS without buffering ZIP in JS heap
  download(zipFile, zipDownloadName);
  return { fileCount: built.fileCount, totalBytes: built.zipBytes };
}

async function exportItemsInBoundedChunks(
  jobId: string,
  items: ExportableBatchItem[],
  uniqueNames: Map<string, string>,
  preset: ExportPreset,
  opticalBridge: Pick<OpticalBridge, 'exportItem'>,
  baseZipName: string,
  maxChunkSize: number,
  download: (blobOrFile: Blob | File, filename: string) => void,
  onStatus?: (code: WorkerStatusCode) => void,
): Promise<{ totalBytes: number; primaryFilename: string; downloadCount: number }> {
  const safeBaseStem = sanitizeBaseName(baseZipName);
  const chunkCount = Math.ceil(items.length / maxChunkSize);
  let totalBytes = 0;
  let primaryFilename = `${safeBaseStem}.zip`;
  let downloadCount = 0;

  for (let chunkIdx = 0; chunkIdx < chunkCount; chunkIdx++) {
    const slice = items.slice(chunkIdx * maxChunkSize, (chunkIdx + 1) * maxChunkSize);
    const chunkZipName =
      chunkCount === 1 ? `${safeBaseStem}.zip` : `${safeBaseStem}-part-${chunkIdx + 1}.zip`;
    if (chunkIdx === 0) {
      primaryFilename = chunkZipName;
    }

    if (slice.length === 1 && slice[0]) {
      const single = await exportSingleFile(
        jobId,
        slice[0],
        preset,
        opticalBridge,
        download,
        onStatus,
        uniqueNames.get(slice[0].itemId),
      );
      totalBytes += single.bytes;
      downloadCount += 1;
      if (chunkIdx === 0) {
        primaryFilename = single.filename;
      }
      continue;
    }

    async function* boundedEntries() {
      for (const item of slice) {
        const exported = await opticalBridge.exportItem({
          jobId,
          itemId: item.itemId,
          bbox: item.bbox,
          preset,
          basePngBuffer: item.savedToOpfs ? undefined : item.basePngBuffer,
          onStatus,
        });
        yield {
          name:
            uniqueNames.get(item.itemId) ?? replaceOutputExtension(item.filename, preset.format),
          input: new Uint8Array(exported.outputBuffer),
          lastModified: new Date(),
        };
      }
    }

    const { parts, totalBytes: chunkBytes } = await buildBoundedStoreZipParts(boundedEntries());
    const zipBlob = new Blob(parts, { type: 'application/zip' });
    download(zipBlob, chunkZipName);
    downloadCount += 1;
    totalBytes += chunkBytes;
  }

  return { totalBytes, primaryFilename, downloadCount };
}

/**
 * Exports completed batch items while strictly maintaining O(1) RAM:
 * - Single completed item -> direct `.png` / `.jpg` download (never wraps 1 file in `.zip`).
 * - OPFS-backed items -> ALWAYS stream `client-zip` STORE directly to OPFS `export.zip` via
 *   `FileSystemSyncAccessHandle` in `optical.worker.ts`, then download from disk via `getFile()`.
 * - In-RAM Incognito items -> strictly bounded to `<= maxBoundedRamItems` (default 10) per
 *   in-memory STORE ZIP chunk. Mixed OPFS+RAM batches export OPFS items via disk ZIP and RAM
 *   items via bounded chunk(s) so OPFS items are NEVER pulled into JS heap.
 */
export async function exportBatchItems(params: ExportBatchParams): Promise<BatchExportOutcome> {
  if (params.items.length === 0) {
    throw new Error('No completed items available to export');
  }

  const startedAt = performance.now();
  const download = params.downloadFn ?? triggerFileDownload;
  const opfs = params.opfsStorage ?? createBrowserBatchOpfsAdapter();
  const maxBoundedRamItems = Math.max(
    1,
    params.maxBoundedRamItems ?? DEFAULT_MAX_BOUNDED_RAM_ITEMS,
  );

  const shouldAcquireLock = params.acquireJobLock ?? Boolean(params.markDownloaded);
  const jobLock = shouldAcquireLock
    ? await acquireJobLock(params.jobId, params.lockProvider)
    : null;

  try {
    const opfsItems = params.items.filter((item) => item.savedToOpfs);
    const ramItems = params.items.filter((item) => !item.savedToOpfs && item.basePngBuffer);
    const totalExportable = opfsItems.length + ramItems.length;

    if (totalExportable === 0) {
      throw new Error('No exportable image buffers available');
    }

    // Rule: Single-image batch bypasses `.zip` and downloads `.png`/`.jpg` directly
    if (totalExportable === 1) {
      const only = opfsItems[0] ?? ramItems[0];
      if (!only) {
        throw new Error('Missing export item');
      }
      const single = await exportSingleFile(
        params.jobId,
        only,
        params.preset,
        params.opticalBridge,
        download,
        params.onStatus,
      );

      if (params.markDownloaded && only.savedToOpfs) {
        await markJobDownloaded(params.jobId, opfs);
      }

      return {
        mode: 'single',
        downloadFilename: single.filename,
        fileCount: 1,
        totalBytes: single.bytes,
        elapsedMs: performance.now() - startedAt,
        downloadCount: 1,
      };
    }

    const exportableItems = [...opfsItems, ...ramItems];
    const uniqueNames = buildUniqueExportFilenames(exportableItems, params.preset.format);
    const zipDownloadName = sanitizeZipDownloadFilename(
      params.zipDownloadName ?? `cutouts-${totalExportable}-images.zip`,
    );

    // Pure OPFS batch: disk-streamed STORE ZIP with automatic bounded-chunk fallback on QUOTA_EXCEEDED
    if (ramItems.length === 0) {
      try {
        const opfsRes = await exportOpfsItemsToDiskZip(
          params.jobId,
          opfsItems,
          uniqueNames,
          params.preset,
          params.opticalBridge,
          opfs,
          zipDownloadName,
          download,
          params.onStatus,
        );

        if (params.markDownloaded) {
          await markJobDownloaded(params.jobId, opfs);
        }

        return {
          mode: 'zip-opfs',
          downloadFilename: zipDownloadName,
          fileCount: opfsRes.fileCount,
          totalBytes: opfsRes.totalBytes,
          elapsedMs: performance.now() - startedAt,
          downloadCount: 1,
        };
      } catch (zipErr) {
        if (!(zipErr instanceof OpticalWorkerError && zipErr.code === 'QUOTA_EXCEEDED')) {
          throw zipErr;
        }
        console.warn(
          '[zipExporter][quota-fallback] OPFS disk full during BUILD_ZIP; falling back to bounded chunks',
          zipErr,
        );
        const fallbackRes = await exportItemsInBoundedChunks(
          params.jobId,
          opfsItems,
          uniqueNames,
          params.preset,
          params.opticalBridge,
          zipDownloadName,
          maxBoundedRamItems,
          download,
          params.onStatus,
        );
        if (params.markDownloaded) {
          await markJobDownloaded(params.jobId, opfs);
        }
        return {
          mode: 'zip-bounded-chunk',
          downloadFilename: fallbackRes.primaryFilename,
          fileCount: opfsItems.length,
          totalBytes: fallbackRes.totalBytes,
          elapsedMs: performance.now() - startedAt,
          downloadCount: fallbackRes.downloadCount,
        };
      }
    }

    // Pure in-RAM Incognito batch: bounded chunks (<= maxBoundedRamItems per ZIP)
    if (opfsItems.length === 0) {
      const ramRes = await exportItemsInBoundedChunks(
        params.jobId,
        ramItems,
        uniqueNames,
        params.preset,
        params.opticalBridge,
        zipDownloadName,
        maxBoundedRamItems,
        download,
        params.onStatus,
      );

      return {
        mode: 'zip-bounded-chunk',
        downloadFilename: ramRes.primaryFilename,
        fileCount: ramItems.length,
        totalBytes: ramRes.totalBytes,
        elapsedMs: performance.now() - startedAt,
        downloadCount: ramRes.downloadCount,
      };
    }

    // Mixed OPFS + RAM batch (e.g. mid-batch QuotaExceededError):
    // Keep OPFS items out of JS heap via disk-streamed `BUILD_ZIP` first; only fall back to
    // bounded chunks if OPFS disk is full (`QUOTA_EXCEEDED`).
    let totalBytes = 0;
    let downloadCount = 0;
    let primaryFilename = zipDownloadName;
    let usedBoundedQuotaFallback = false;
    const baseStem = sanitizeBaseName(zipDownloadName);

    if (opfsItems.length === 1 && opfsItems[0]) {
      const singleOpfs = await exportSingleFile(
        params.jobId,
        opfsItems[0],
        params.preset,
        params.opticalBridge,
        download,
        params.onStatus,
        uniqueNames.get(opfsItems[0].itemId),
      );
      totalBytes += singleOpfs.bytes;
      downloadCount += 1;
      primaryFilename = singleOpfs.filename;
    } else {
      const opfsZipName = `${baseStem}-disk-${opfsItems.length}-images.zip`;
      try {
        const opfsRes = await exportOpfsItemsToDiskZip(
          params.jobId,
          opfsItems,
          uniqueNames,
          params.preset,
          params.opticalBridge,
          opfs,
          opfsZipName,
          download,
          params.onStatus,
        );
        totalBytes += opfsRes.totalBytes;
        downloadCount += 1;
        primaryFilename = opfsZipName;
      } catch (zipErr) {
        if (!(zipErr instanceof OpticalWorkerError && zipErr.code === 'QUOTA_EXCEEDED')) {
          throw zipErr;
        }
        usedBoundedQuotaFallback = true;
        console.warn(
          '[zipExporter][quota-fallback] OPFS disk full during mixed BUILD_ZIP; falling back to bounded chunks',
          zipErr,
        );
        // When total items fit in one bounded chunk, emit a single combined ZIP download
        if (totalExportable <= maxBoundedRamItems) {
          const combinedRes = await exportItemsInBoundedChunks(
            params.jobId,
            exportableItems,
            uniqueNames,
            params.preset,
            params.opticalBridge,
            zipDownloadName,
            maxBoundedRamItems,
            download,
            params.onStatus,
          );
          if (params.markDownloaded) {
            await markJobDownloaded(params.jobId, opfs);
          }
          return {
            mode: 'zip-bounded-chunk',
            downloadFilename: combinedRes.primaryFilename,
            fileCount: totalExportable,
            totalBytes: combinedRes.totalBytes,
            elapsedMs: performance.now() - startedAt,
            downloadCount: combinedRes.downloadCount,
          };
        }
        const opfsFallback = await exportItemsInBoundedChunks(
          params.jobId,
          opfsItems,
          uniqueNames,
          params.preset,
          params.opticalBridge,
          opfsZipName,
          maxBoundedRamItems,
          download,
          params.onStatus,
        );
        totalBytes += opfsFallback.totalBytes;
        downloadCount += opfsFallback.downloadCount;
        primaryFilename = opfsFallback.primaryFilename;
      }
    }

    if (ramItems.length === 1 && ramItems[0]) {
      const singleRam = await exportSingleFile(
        params.jobId,
        ramItems[0],
        params.preset,
        params.opticalBridge,
        download,
        params.onStatus,
        uniqueNames.get(ramItems[0].itemId),
      );
      totalBytes += singleRam.bytes;
      downloadCount += 1;
    } else {
      const ramRes = await exportItemsInBoundedChunks(
        params.jobId,
        ramItems,
        uniqueNames,
        params.preset,
        params.opticalBridge,
        `${baseStem}-ram-${ramItems.length}-images.zip`,
        maxBoundedRamItems,
        download,
        params.onStatus,
      );
      totalBytes += ramRes.totalBytes;
      downloadCount += ramRes.downloadCount;
    }

    if (params.markDownloaded) {
      await markJobDownloaded(params.jobId, opfs);
    }

    return {
      mode: usedBoundedQuotaFallback ? 'zip-bounded-chunk' : 'zip-opfs',
      downloadFilename: primaryFilename,
      fileCount: totalExportable,
      totalBytes,
      elapsedMs: performance.now() - startedAt,
      downloadCount,
    };
  } finally {
    await jobLock?.release();
  }
}
