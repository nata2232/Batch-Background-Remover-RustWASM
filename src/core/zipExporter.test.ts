import { describe, expect, it, vi } from 'vitest';
import { type BatchOpfsAdapter, jobLockName, type LockProvider } from './opfsSession';
import { OpticalWorkerError } from './opticalBridge';
import {
  buildBoundedStoreZipParts,
  buildUniqueExportFilenames,
  DEFAULT_TRANSPARENT_PNG_PRESET,
  exportBatchItems,
  MAX_FILENAME_STEM_UTF8_BYTES,
  replaceOutputExtension,
  sanitizeBaseName,
  sanitizeZipEntryName,
} from './zipExporter';

function makeDummyOpfs(zipFile: File | null = null): BatchOpfsAdapter {
  return {
    listJobIds: async () => [],
    readCheckpoint: async () => null,
    writeCheckpoint: async () => true,
    hasBasePng: async () => true,
    deleteJobDir: async () => {},
    readExportZipFile: async () => zipFile,
    deleteExportZipFile: async () => {},
  };
}

describe('zipExporter', () => {
  it('replaces extensions and deduplicates filenames case-insensitively with -2, -3 suffixes', () => {
    expect(replaceOutputExtension('folder/IMG_0001.HEIC', 'png')).toBe('IMG_0001.png');
    expect(replaceOutputExtension('product.webp', 'jpg')).toBe('product.jpg');

    const mapped = buildUniqueExportFilenames(
      [
        { itemId: '1', filename: 'IMG_0001.jpg' },
        { itemId: '2', filename: 'img_0001.png' },
        { itemId: '3', filename: 'sub/IMG_0001.webp' },
        { itemId: '4', filename: 'IMG_0001-2.heic' },
      ],
      'png',
    );

    expect(mapped.get('1')).toBe('IMG_0001.png');
    expect(mapped.get('2')).toBe('img_0001-2.png');
    expect(mapped.get('3')).toBe('IMG_0001-3.png');
    expect(mapped.get('4')).toBe('IMG_0001-2-2.png');
  });

  it('sanitizes control chars, BiDi overrides, OS-illegal chars, Windows reserved stems, dots, and UTF-8 length', () => {
    // Null bytes & control chars
    expect(replaceOutputExtension('photo\x00\x1f\x7f.jpg', 'png')).toBe('photo.png');
    // Unicode BiDi RLO spoofing
    expect(replaceOutputExtension('innocent\u202egpj.exe.png', 'png')).toBe('innocentgpj.exe.png');
    // Windows drive / ADS / OS-illegal chars
    expect(replaceOutputExtension('C:evil*?"<>|.jpg', 'png')).toBe('Cevil.png');
    // Leading/trailing dots & spaces
    expect(replaceOutputExtension('...   .png', 'png')).toBe('png.png');
    expect(replaceOutputExtension('... .', 'png')).toBe('cutout.png');
    // Windows reserved device names
    expect(replaceOutputExtension('CON.jpg', 'png')).toBe('_CON.png');
    expect(replaceOutputExtension('nul.1.jpg', 'png')).toBe('_nul.1.png');
    expect(replaceOutputExtension('LPT9.webp', 'jpg')).toBe('_LPT9.jpg');
    expect(replaceOutputExtension('COM3.png', 'png')).toBe('_COM3.png');

    // UTF-8 byte clamping without splitting multi-byte emoji code points
    const longEmoji = `${'🔥'.repeat(100)}.png`;
    const clampedStem = sanitizeBaseName(longEmoji);
    const utf8Bytes = new TextEncoder().encode(clampedStem).byteLength;
    expect(utf8Bytes).toBeLessThanOrEqual(MAX_FILENAME_STEM_UTF8_BYTES);
    expect(utf8Bytes % 4).toBe(0); // Never split a 4-byte UTF-8 sequence

    // Defense-in-depth archiveName sanitizer for optical.worker.ts
    expect(sanitizeZipEntryName('../../../CON\u202e.jpg', 'png')).toBe('_CON.jpg');
    expect(sanitizeZipEntryName('bad:name\x00.exe', 'png')).toBe('badname.png');
  });

  it('bypasses ZIP packaging when exporting a single completed image', async () => {
    const downloads: Array<{ filename: string; type: string; size: number }> = [];
    const buildZip = vi.fn();
    const exportItem = vi.fn(async () => ({
      itemId: 'item_1',
      format: 'png' as const,
      outputBuffer: new Uint8Array([137, 80, 78, 71]).buffer,
      elapsedMs: 5,
    }));

    const outcome = await exportBatchItems({
      jobId: 'job_1',
      items: [
        {
          itemId: 'item_1',
          filename: 'portrait.heic',
          bbox: { x: 0, y: 0, width: 100, height: 100 },
          savedToOpfs: true,
        },
      ],
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem, buildZip },
      opfsStorage: makeDummyOpfs(),
      downloadFn: (blob, filename) => {
        downloads.push({ filename, type: blob.type, size: blob.size });
      },
    });

    expect(outcome.mode).toBe('single');
    expect(outcome.downloadFilename).toBe('portrait.png');
    expect(buildZip).not.toHaveBeenCalled();
    expect(downloads).toEqual([{ filename: 'portrait.png', type: 'image/png', size: 4 }]);
  });

  it('streams multi-image OPFS batch via optical worker buildZip and downloads disk-backed File', async () => {
    const diskZipFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'export.zip', {
      type: 'application/zip',
    });
    const downloads: Array<{ filename: string; file: Blob | File }> = [];

    const buildZip = vi.fn(async (req) => ({
      jobId: req.jobId,
      zipFilename: 'export.zip',
      zipBytes: 4,
      fileCount: req.entries.length,
      elapsedMs: 12,
    }));

    const outcome = await exportBatchItems({
      jobId: 'job_2',
      items: [
        {
          itemId: 'a',
          filename: 'dup.jpg',
          bbox: { x: 0, y: 0, width: 50, height: 50 },
          savedToOpfs: true,
        },
        {
          itemId: 'b',
          filename: 'dup.png',
          bbox: { x: 0, y: 0, width: 60, height: 60 },
          savedToOpfs: true,
        },
      ],
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem: vi.fn(), buildZip },
      opfsStorage: makeDummyOpfs(diskZipFile),
      zipDownloadName: 'batch.zip',
      downloadFn: (file, filename) => {
        downloads.push({ filename, file });
      },
    });

    expect(outcome.mode).toBe('zip-opfs');
    expect(buildZip).toHaveBeenCalledTimes(1);
    const callArgs = buildZip.mock.calls[0]?.[0];
    expect(callArgs?.entries.map((e: { archiveName: string }) => e.archiveName)).toEqual([
      'dup.png',
      'dup-2.png',
    ]);
    expect(downloads[0]?.file).toBe(diskZipFile);
    expect(downloads[0]?.filename).toBe('batch.zip');
  });

  it('never routes OPFS-backed items into main-thread RAM ZIP on mixed OPFS+RAM export', async () => {
    const diskZipFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'export.zip', {
      type: 'application/zip',
    });
    const downloads: Array<{ filename: string; isFile: boolean }> = [];
    const buildZip = vi.fn(async (req) => ({
      jobId: req.jobId,
      zipFilename: 'export.zip',
      zipBytes: 128,
      fileCount: req.entries.length,
      elapsedMs: 10,
    }));
    const exportItem = vi.fn(async (req) => ({
      itemId: req.itemId,
      format: 'png' as const,
      outputBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      elapsedMs: 2,
    }));

    const outcome = await exportBatchItems({
      jobId: 'job_mixed',
      items: [
        {
          itemId: 'opfs_1',
          filename: 'a.png',
          bbox: { x: 0, y: 0, width: 50, height: 50 },
          savedToOpfs: true,
        },
        {
          itemId: 'opfs_2',
          filename: 'b.png',
          bbox: { x: 0, y: 0, width: 50, height: 50 },
          savedToOpfs: true,
        },
        {
          itemId: 'ram_1',
          filename: 'c.png',
          bbox: { x: 0, y: 0, width: 50, height: 50 },
          savedToOpfs: false,
          basePngBuffer: new Uint8Array([9, 8, 7]).buffer,
        },
        {
          itemId: 'ram_2',
          filename: 'd.png',
          bbox: { x: 0, y: 0, width: 50, height: 50 },
          savedToOpfs: false,
          basePngBuffer: new Uint8Array([6, 5, 4]).buffer,
        },
      ],
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem, buildZip },
      opfsStorage: makeDummyOpfs(diskZipFile),
      downloadFn: (blobOrFile, filename) => {
        downloads.push({ filename, isFile: blobOrFile === diskZipFile });
      },
    });

    expect(outcome.mode).toBe('zip-opfs');
    expect(outcome.fileCount).toBe(4);
    // OPFS items went strictly through buildZip (disk-streamed)
    expect(buildZip).toHaveBeenCalledTimes(1);
    expect(buildZip.mock.calls[0]?.[0]?.entries.map((e: { itemId: string }) => e.itemId)).toEqual([
      'opfs_1',
      'opfs_2',
    ]);
    // Only the 2 RAM items were read through exportItem for bounded chunk ZIP
    expect(exportItem).toHaveBeenCalledTimes(2);
    expect(exportItem.mock.calls.map((c) => c[0]?.itemId)).toEqual(['ram_1', 'ram_2']);
    expect(downloads).toHaveLength(2);
    expect(downloads[0]?.isFile).toBe(true);
    expect(downloads[1]?.isFile).toBe(false);
  });

  it('chunks pure RAM exports exceeding maxBoundedRamItems instead of building one unbounded Blob', async () => {
    const downloads: string[] = [];
    const exportItem = vi.fn(async (req) => ({
      itemId: req.itemId,
      format: 'png' as const,
      outputBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      elapsedMs: 1,
    }));
    const items = Array.from({ length: 7 }, (_, idx) => ({
      itemId: `r_${idx + 1}`,
      filename: `img_${idx + 1}.png`,
      bbox: { x: 0, y: 0, width: 10, height: 10 },
      savedToOpfs: false,
      basePngBuffer: new Uint8Array([1, 2]).buffer,
    }));

    const outcome = await exportBatchItems({
      jobId: 'job_ram_chunk',
      items,
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem, buildZip: vi.fn() },
      opfsStorage: makeDummyOpfs(),
      maxBoundedRamItems: 3,
      downloadFn: (_blob, filename) => downloads.push(filename),
    });

    expect(outcome.mode).toBe('zip-bounded-chunk');
    expect(outcome.fileCount).toBe(7);
    // 7 items with chunk size 3 -> 3 downloads (3 + 3 + 1)
    expect(downloads).toHaveLength(3);
  });

  it('acquires and releases exclusive bg_job_<jobId> lock during recovery exports (markDownloaded: true)', async () => {
    const diskZipFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'export.zip', {
      type: 'application/zip',
    });
    const heldDuringZip: string[] = [];
    const held = new Set<string>();
    const lockProvider: LockProvider = {
      async request(name, _opts, cb) {
        held.add(name);
        try {
          await cb({ name });
        } finally {
          held.delete(name);
        }
      },
      async query() {
        return { held: Array.from(held).map((name) => ({ name })) };
      },
    };

    const buildZip = vi.fn(async (req) => {
      heldDuringZip.push(...Array.from(held));
      return {
        jobId: req.jobId,
        zipFilename: 'export.zip',
        zipBytes: 4,
        fileCount: req.entries.length,
        elapsedMs: 5,
      };
    });

    await exportBatchItems({
      jobId: 'job_recover_lock',
      items: [
        {
          itemId: 'i1',
          filename: 'a.png',
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          savedToOpfs: true,
        },
        {
          itemId: 'i2',
          filename: 'b.png',
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          savedToOpfs: true,
        },
      ],
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem: vi.fn(), buildZip },
      opfsStorage: makeDummyOpfs(diskZipFile),
      markDownloaded: true,
      lockProvider,
      downloadFn: vi.fn(),
    });

    expect(heldDuringZip).toEqual([jobLockName('job_recover_lock')]);
    expect(held.size).toBe(0);
  });

  it('builds a valid PKZIP STORE archive for bounded Incognito chunks', async () => {
    async function* entries() {
      yield { name: 'a.png', input: new Uint8Array([1, 2, 3, 4]) };
      yield { name: 'a-2.png', input: new Uint8Array([5, 6, 7, 8]) };
    }
    const { parts, totalBytes } = await buildBoundedStoreZipParts(entries());
    expect(totalBytes).toBeGreaterThan(20);
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    // PKZIP local file header signature 0x50 0x4B 0x03 0x04
    expect(Array.from(merged.slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder('latin1').decode(merged);
    expect(text).toContain('a.png');
    expect(text).toContain('a-2.png');
  });

  it('normalizes Unicode NFC, strips lone surrogates, blocks COM0/LPT0/CON space-dot, and falls back to bounded chunks on BUILD_ZIP QUOTA_EXCEEDED', async () => {
    // NFD "cafe\u0301" vs NFC "caf\u00e9" must deduplicate cleanly instead of colliding on macOS
    const nfcMap = buildUniqueExportFilenames(
      [
        { itemId: '1', filename: 'cafe\u0301.png' },
        { itemId: '2', filename: 'caf\u00e9.jpg' },
        { itemId: '3', filename: 'bad\uD800name.png' },
        { itemId: '4', filename: 'bad\uD801name.png' },
      ],
      'png',
    );
    expect(nfcMap.get('1')).toBe('caf\u00e9.png');
    expect(nfcMap.get('2')).toBe('caf\u00e9-2.png');
    expect(nfcMap.get('3')).not.toBe(nfcMap.get('4'));

    // Extended Windows reserved device names (COM0, LPT0, CON .foo)
    expect(replaceOutputExtension('COM0.png', 'png')).toBe('_COM0.png');
    expect(replaceOutputExtension('LPT0.jpg', 'png')).toBe('_LPT0.png');
    expect(replaceOutputExtension('CON .foo.png', 'png')).toBe('_CON .foo.png');

    // BUILD_ZIP throwing QUOTA_EXCEEDED falls back automatically to bounded chunk ZIP
    const downloads: string[] = [];
    const buildZip = vi.fn(async () => {
      throw new OpticalWorkerError('QUOTA_EXCEEDED');
    });
    const exportItem = vi.fn(async (req) => ({
      itemId: req.itemId,
      format: 'png' as const,
      outputBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      elapsedMs: 2,
    }));

    const outcome = await exportBatchItems({
      jobId: 'job_quota_zip',
      items: [
        {
          itemId: 'q1',
          filename: 'a.png',
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          savedToOpfs: true,
        },
        {
          itemId: 'q2',
          filename: 'b.png',
          bbox: { x: 0, y: 0, width: 10, height: 10 },
          savedToOpfs: true,
        },
      ],
      preset: DEFAULT_TRANSPARENT_PNG_PRESET,
      opticalBridge: { exportItem, buildZip },
      opfsStorage: makeDummyOpfs(),
      downloadFn: (_blob, filename) => downloads.push(filename),
    });

    expect(buildZip).toHaveBeenCalledTimes(1);
    expect(exportItem).toHaveBeenCalledTimes(2);
    expect(outcome.mode).toBe('zip-bounded-chunk');
    expect(outcome.downloadCount).toBe(1);
    expect(downloads).toHaveLength(1);
  });
});
