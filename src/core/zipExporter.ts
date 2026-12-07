import { makeZip } from 'client-zip';
import {
  type BatchOpfsAdapter,
  createBrowserBatchOpfsAdapter,
  markJobDownloaded,
} from './opfsSession';
import type { OpticalBridge } from './opticalBridge';
import type {
  CleanAlphaBBox,
  ExportFormat,
  ExportPreset,
  OpticalZipEntry,
  WorkerStatusCode,
} from './types';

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
}

export const DEFAULT_TRANSPARENT_PNG_PRESET: ExportPreset = {
  autoTrim: false,
  paddingPercent: 0,
  aspectRatio: 'original',
  backgroundColor: null,
  format: 'png',
  jpgQuality: 92,
};

function sanitizeBaseName(filename: string): string {
  const leaf = filename.split(/[/\\]/).pop() ?? filename;
  const trimmed = leaf.trim();
  if (!trimmed) return 'cutout';
  const dotIdx = trimmed.lastIndexOf('.');
  const stem = dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed;
  return stem.trim() || 'cutout';
}

export function replaceOutputExtension(filename: string, format: ExportFormat): string {
  const stem = sanitizeBaseName(filename);
  return `${stem}.${format}`;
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
  revokeAfterMs = 60_000,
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
  onStatus?: (code: WorkerStatusCode) => void;
  downloadFn?: (blobOrFile: Blob | File, filename: string) => void;
}

/**
 * Exports completed batch items:
 * - Single completed item -> direct `.png` / `.jpg` download (never wraps 1 file in `.zip`).
 * - Multiple OPFS-backed items -> streams `client-zip` STORE directly to OPFS `export.zip` via
 *   `FileSystemSyncAccessHandle` in `optical.worker.ts`, then downloads from disk via `getFile()`.
 * - Multiple Incognito bounded-RAM items (`<= 10`) -> streams bounded STORE ZIP parts and downloads.
 */
export async function exportBatchItems(params: ExportBatchParams): Promise<BatchExportOutcome> {
  if (params.items.length === 0) {
    throw new Error('No completed items available to export');
  }

  const startedAt = performance.now();
  const download = params.downloadFn ?? triggerFileDownload;
  const opfs = params.opfsStorage ?? createBrowserBatchOpfsAdapter();

  // Rule: Single-image batch bypasses `.zip` and downloads `.png`/`.jpg` directly
  if (params.items.length === 1) {
    const only = params.items[0];
    if (!only) {
      throw new Error('Missing export item');
    }
    const exported = await params.opticalBridge.exportItem({
      jobId: params.jobId,
      itemId: only.itemId,
      bbox: only.bbox,
      preset: params.preset,
      basePngBuffer: only.savedToOpfs ? undefined : only.basePngBuffer,
      onStatus: params.onStatus,
    });
    const mime = exported.format === 'jpg' ? 'image/jpeg' : 'image/png';
    const downloadFilename = replaceOutputExtension(only.filename, exported.format);
    const blob = new Blob([exported.outputBuffer], { type: mime });
    download(blob, downloadFilename);

    if (params.markDownloaded && only.savedToOpfs) {
      await markJobDownloaded(params.jobId, opfs);
    }

    return {
      mode: 'single',
      downloadFilename,
      fileCount: 1,
      totalBytes: exported.outputBuffer.byteLength,
      elapsedMs: performance.now() - startedAt,
    };
  }

  const uniqueNames = buildUniqueExportFilenames(params.items, params.preset.format);
  const zipDownloadName = params.zipDownloadName ?? `cutouts-${params.items.length}-images.zip`;
  const allOnOpfs = params.items.every((item) => item.savedToOpfs);

  if (allOnOpfs) {
    const entries: OpticalZipEntry[] = params.items.map((item) => ({
      itemId: item.itemId,
      archiveName:
        uniqueNames.get(item.itemId) ?? replaceOutputExtension(item.filename, params.preset.format),
      bbox: item.bbox,
    }));

    const built = await params.opticalBridge.buildZip({
      jobId: params.jobId,
      entries,
      preset: params.preset,
      onStatus: params.onStatus,
    });

    const zipFile = await opfs.readExportZipFile(params.jobId);
    if (!zipFile) {
      throw new Error('Failed to open OPFS export.zip handle after disk streaming');
    }

    // Disk-backed File URL -> browser streams bytes from OPFS without buffering ZIP in JS heap
    download(zipFile, zipDownloadName);

    if (params.markDownloaded) {
      await markJobDownloaded(params.jobId, opfs);
    }

    return {
      mode: 'zip-opfs',
      downloadFilename: zipDownloadName,
      fileCount: built.fileCount,
      totalBytes: built.zipBytes,
      elapsedMs: performance.now() - startedAt,
    };
  }

  // Bounded Incognito / Mixed-RAM chunk (<= 10 images): stream one item at a time into STORE ZIP
  async function* boundedEntries() {
    for (const item of params.items) {
      const exported = await params.opticalBridge.exportItem({
        jobId: params.jobId,
        itemId: item.itemId,
        bbox: item.bbox,
        preset: params.preset,
        basePngBuffer: item.savedToOpfs ? undefined : item.basePngBuffer,
        onStatus: params.onStatus,
      });
      yield {
        name:
          uniqueNames.get(item.itemId) ??
          replaceOutputExtension(item.filename, params.preset.format),
        input: new Uint8Array(exported.outputBuffer),
        lastModified: new Date(),
      };
    }
  }

  const { parts, totalBytes } = await buildBoundedStoreZipParts(boundedEntries());
  const zipBlob = new Blob(parts, { type: 'application/zip' });
  download(zipBlob, zipDownloadName);

  return {
    mode: 'zip-bounded-chunk',
    downloadFilename: zipDownloadName,
    fileCount: params.items.length,
    totalBytes,
    elapsedMs: performance.now() - startedAt,
  };
}
