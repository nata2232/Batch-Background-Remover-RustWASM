/**
 * Deduplicated, bounded drag-and-drop & folder extraction utility.
 * Enforces hard recursion depth and total file caps so deeply nested or
 * massive directory drops never freeze the Main Thread, and filters out
 * non-image OS metadata files (.DS_Store, Thumbs.db, documents, archives).
 */

export const MAX_DROP_DEPTH = 8;
export const MAX_DROP_FILES = 500;
export const MAX_VISITED_ENTRIES = 5_000;

const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|jfif|webp|avif|heic|heif|bmp|gif|svg)$/i;

export interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

export interface ExtractDroppedFilesOptions {
  maxDepth?: number;
  maxFiles?: number;
  maxVisited?: number;
}

export interface DirectoryVisitState {
  visited: number;
  maxVisited: number;
}

export function isSupportedImageFile(file: File): boolean {
  if (file.type.toLowerCase().startsWith('image/')) {
    return true;
  }
  return SUPPORTED_IMAGE_EXT_RE.test(file.name);
}

/**
 * Filters a `FileList` or array (such as `<input webkitdirectory>`) down to supported
 * image files while enforcing the `MAX_DROP_FILES` cap.
 */
export function filterSupportedImageFiles(
  files: Iterable<File> | ArrayLike<File>,
  maxFiles = MAX_DROP_FILES,
): File[] {
  const collected: File[] = [];
  const raw = Array.from(files);
  for (const file of raw) {
    if (collected.length >= maxFiles) break;
    if (isSupportedImageFile(file)) {
      collected.push(file);
    }
  }
  return collected;
}

export function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

export async function readEntryRecursively(
  entry: FileSystemEntryLike,
  out: File[],
  depth = 0,
  maxDepth = MAX_DROP_DEPTH,
  maxFiles = MAX_DROP_FILES,
  visitState: DirectoryVisitState = { visited: 0, maxVisited: MAX_VISITED_ENTRIES },
): Promise<void> {
  if (out.length >= maxFiles || depth > maxDepth || visitState.visited >= visitState.maxVisited) {
    return;
  }
  visitState.visited += 1;

  if (entry.isFile && typeof entry.file === 'function') {
    await new Promise<void>((resolve) => {
      entry.file?.(
        (file) => {
          if (out.length < maxFiles && isSupportedImageFile(file)) {
            out.push(file);
          }
          resolve();
        },
        () => resolve(),
      );
    });
    return;
  }

  if (entry.isDirectory && depth < maxDepth && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    while (out.length < maxFiles && visitState.visited < visitState.maxVisited) {
      const batch = await new Promise<FileSystemEntryLike[]>((resolve) => {
        reader.readEntries(
          (entries) => resolve(entries),
          () => resolve([]),
        );
      });
      if (batch.length === 0) break;
      for (const child of batch) {
        if (out.length >= maxFiles || visitState.visited >= visitState.maxVisited) break;
        await readEntryRecursively(child, out, depth + 1, maxDepth, maxFiles, visitState);
      }
    }
  }
}

export async function extractDroppedFiles(
  dataTransfer: DataTransfer,
  options: ExtractDroppedFilesOptions = {},
): Promise<File[]> {
  const maxDepth = options.maxDepth ?? MAX_DROP_DEPTH;
  const maxFiles = options.maxFiles ?? MAX_DROP_FILES;
  const maxVisited = options.maxVisited ?? MAX_VISITED_ENTRIES;

  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: FileSystemEntryLike[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => FileSystemEntryLike | null;
      };
      const entry = item.webkitGetAsEntry?.();
      if (entry) {
        entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const collected: File[] = [];
      const visitState: DirectoryVisitState = { visited: 0, maxVisited };
      for (const entry of entries) {
        if (collected.length >= maxFiles || visitState.visited >= visitState.maxVisited) break;
        await readEntryRecursively(entry, collected, 0, maxDepth, maxFiles, visitState);
      }
      return collected;
    }
  }

  return filterSupportedImageFiles(dataTransfer.files, maxFiles);
}
