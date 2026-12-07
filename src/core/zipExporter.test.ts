import { describe, expect, it, vi } from 'vitest';
import type { BatchOpfsAdapter } from './opfsSession';
import {
  buildBoundedStoreZipParts,
  buildUniqueExportFilenames,
  DEFAULT_TRANSPARENT_PNG_PRESET,
  exportBatchItems,
  replaceOutputExtension,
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
});
