import { describe, expect, it } from 'vitest';
import {
  extractDroppedFiles,
  type FileSystemEntryLike,
  filterSupportedImageFiles,
  hasDraggedFiles,
  isSupportedImageFile,
  MAX_DROP_DEPTH,
  MAX_DROP_FILES,
  MAX_VISITED_ENTRIES,
  readEntryRecursively,
} from './fileDrop';

function makeFileEntry(name: string, type = 'image/png'): FileSystemEntryLike {
  const file = new File(['x'], name, { type });
  return {
    isFile: true,
    isDirectory: false,
    name,
    file: (cb) => cb(file),
  };
}

function makeDirEntry(name: string, children: FileSystemEntryLike[]): FileSystemEntryLike {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let readOnce = false;
      return {
        readEntries: (cb) => {
          if (readOnce) {
            cb([]);
            return;
          }
          readOnce = true;
          cb(children);
        },
      };
    },
  };
}

describe('fileDrop', () => {
  it('filters supported image MIME types and extensions while excluding non-image files', () => {
    expect(isSupportedImageFile(new File([''], 'photo.jpg', { type: 'image/jpeg' }))).toBe(true);
    expect(isSupportedImageFile(new File([''], 'apple.HEIC', { type: '' }))).toBe(true);
    expect(isSupportedImageFile(new File([''], 'vector.svg', { type: 'image/svg+xml' }))).toBe(
      true,
    );
    expect(isSupportedImageFile(new File([''], '.DS_Store', { type: '' }))).toBe(false);
    expect(isSupportedImageFile(new File([''], 'notes.pdf', { type: 'application/pdf' }))).toBe(
      false,
    );
  });

  it('detects dragged Files safely', () => {
    expect(hasDraggedFiles(null)).toBe(false);
    expect(hasDraggedFiles({ types: ['text/plain'] } as unknown as DataTransfer)).toBe(false);
    expect(hasDraggedFiles({ types: ['Files'] } as unknown as DataTransfer)).toBe(true);
  });

  it('caps recursion depth at MAX_DROP_DEPTH and filters OS metadata files', async () => {
    let deepest: FileSystemEntryLike = makeFileEntry('too-deep.png');
    for (let i = 0; i <= MAX_DROP_DEPTH + 1; i++) {
      deepest = makeDirEntry(`level-${i}`, [
        makeFileEntry(`img-${i}.png`),
        makeFileEntry('.DS_Store', ''),
        deepest,
      ]);
    }

    const collected: File[] = [];
    await readEntryRecursively(deepest, collected);

    expect(collected.every((f) => f.name !== '.DS_Store')).toBe(true);
    expect(collected.some((f) => f.name === 'too-deep.png')).toBe(false);
    expect(collected.length).toBe(MAX_DROP_DEPTH);
  });

  it('caps total extracted files at MAX_DROP_FILES', async () => {
    const entries: FileSystemEntryLike[] = [];
    for (let i = 0; i < MAX_DROP_FILES + 40; i++) {
      entries.push(makeFileEntry(`photo-${i}.jpg`, 'image/jpeg'));
    }
    const rootDir = makeDirEntry('bulk', entries);
    const fakeTransfer = {
      items: [{ webkitGetAsEntry: () => rootDir }],
      files: [],
    } as unknown as DataTransfer;

    const extracted = await extractDroppedFiles(fakeTransfer);
    expect(extracted.length).toBe(MAX_DROP_FILES);
  });

  it('caps total visited entries against non-image folder floods, supports .jfif, and filters folder picker lists', async () => {
    expect(isSupportedImageFile(new File([''], 'camera.jfif', { type: '' }))).toBe(true);

    // Flood of 8000 non-image files must stop at MAX_VISITED_ENTRIES without spinning forever
    let visitedCount = 0;
    const hugeNonImageDir: FileSystemEntryLike = {
      isFile: false,
      isDirectory: true,
      name: 'huge',
      createReader: () => {
        let emitted = false;
        return {
          readEntries: (cb) => {
            if (emitted) {
              cb([]);
              return;
            }
            emitted = true;
            cb(
              Array.from({ length: MAX_VISITED_ENTRIES + 500 }, (_, idx) => ({
                isFile: true,
                isDirectory: false,
                name: `junk-${idx}.txt`,
                file: (ok) => {
                  visitedCount += 1;
                  ok(new File(['x'], `junk-${idx}.txt`, { type: 'text/plain' }));
                },
              })),
            );
          },
        };
      },
    };
    const out: File[] = [];
    await readEntryRecursively(hugeNonImageDir, out);
    expect(out).toHaveLength(0);
    expect(visitedCount).toBeLessThanOrEqual(MAX_VISITED_ENTRIES);

    // filterSupportedImageFiles strips OS metadata and caps at maxFiles
    const folderList = [
      new File(['x'], '.DS_Store', { type: '' }),
      new File(['x'], 'readme.txt', { type: 'text/plain' }),
      new File(['x'], 'a.png', { type: 'image/png' }),
      new File(['x'], 'b.jfif', { type: '' }),
      new File(['x'], 'c.webp', { type: 'image/webp' }),
    ];
    expect(filterSupportedImageFiles(folderList, 2).map((f) => f.name)).toEqual([
      'a.png',
      'b.jfif',
    ]);
  });
});
