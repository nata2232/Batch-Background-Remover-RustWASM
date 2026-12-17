import { describe, expect, it } from 'vitest';
import {
  extractDroppedFiles,
  type FileSystemEntryLike,
  hasDraggedFiles,
  isSupportedImageFile,
  MAX_DROP_DEPTH,
  MAX_DROP_FILES,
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
});
