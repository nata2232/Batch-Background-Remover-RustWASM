import { type ChangeEvent, type DragEvent, useRef, useState } from 'react';
import { t } from '../core/i18n';
import type { Locale } from '../core/types';

interface FileSystemEntryLike {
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

async function readEntryRecursively(entry: FileSystemEntryLike, out: File[]): Promise<void> {
  if (entry.isFile && typeof entry.file === 'function') {
    await new Promise<void>((resolve) => {
      entry.file?.(
        (file) => {
          out.push(file);
          resolve();
        },
        () => resolve(),
      );
    });
    return;
  }

  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise<FileSystemEntryLike[]>((resolve) => {
        reader.readEntries(
          (entries) => resolve(entries),
          () => resolve([]),
        );
      });
      if (batch.length === 0) break;
      for (const child of batch) {
        await readEntryRecursively(child, out);
      }
    }
  }
}

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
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
      for (const entry of entries) {
        await readEntryRecursively(entry, collected);
      }
      if (collected.length > 0) {
        return collected;
      }
    }
  }
  return Array.from(dataTransfer.files);
}

interface BatchDropzoneProps {
  locale: Locale;
  disabled: boolean;
  recommendedBatchSize: number;
  currentTotalCount: number;
  enablePass2: boolean;
  preserveExistingAlpha: boolean;
  onTogglePass2: (next: boolean) => void;
  onTogglePreserveAlpha: (next: boolean) => void;
  onFilesSelected: (files: File[]) => void;
}

export function BatchDropzone({
  locale,
  disabled,
  recommendedBatchSize,
  currentTotalCount,
  enablePass2,
  preserveExistingAlpha,
  onTogglePass2,
  onTogglePreserveAlpha,
  onFilesSelected,
}: BatchDropzoneProps) {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (disabled) return;
    void extractDroppedFiles(event.dataTransfer).then((files) => {
      if (files.length > 0) {
        onFilesSelected(files);
      }
    });
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length > 0) {
      onFilesSelected(files);
    }
  };

  const exceedsRecommended = currentTotalCount > recommendedBatchSize;

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
      <section
        aria-label={t('BATCH_DROPZONE_TITLE', locale)}
        data-testid="batch-dropzone"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition"
        style={{
          borderColor: isDragging ? 'var(--accent-primary)' : 'var(--border-subtle)',
          backgroundColor: isDragging ? 'rgba(59, 130, 246, 0.08)' : 'var(--bg-elevated)',
        }}
      >
        <p className="text-sm font-semibold text-[var(--text-primary)]">
          {t('BATCH_DROPZONE_TITLE', locale)}
        </p>
        <p className="mt-1.5 max-w-xl text-xs text-[var(--text-secondary)]">
          {t('BATCH_DROPZONE_SUBTITLE', locale)}
        </p>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <input
            ref={fileInputRef}
            data-testid="batch-file-input"
            type="file"
            multiple
            accept="image/*,.heic,.heif,.svg"
            disabled={disabled}
            onChange={handleFileInputChange}
            className="sr-only"
          />
          <button
            type="button"
            data-testid="pick-files-btn"
            disabled={disabled}
            onClick={() => fileInputRef.current?.click()}
            aria-label={t('BATCH_PICK_FILES', locale)}
            className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('BATCH_PICK_FILES', locale)}
          </button>

          <input
            ref={folderInputRef}
            data-testid="batch-folder-input"
            type="file"
            multiple
            webkitdirectory=""
            disabled={disabled}
            onChange={handleFileInputChange}
            className="sr-only"
          />
          <button
            type="button"
            data-testid="pick-folder-btn"
            disabled={disabled}
            onClick={() => folderInputRef.current?.click()}
            aria-label={t('BATCH_PICK_FOLDER', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('BATCH_PICK_FOLDER', locale)}
          </button>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-5 border-t border-[var(--border-subtle)] pt-4">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={enablePass2}
              onChange={(e) => onTogglePass2(e.target.checked)}
            />
            {t('INFERENCE_PASS2_LABEL', locale)}
          </label>

          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={preserveExistingAlpha}
              onChange={(e) => onTogglePreserveAlpha(e.target.checked)}
            />
            {t('INFERENCE_ALPHA_LABEL', locale)}
          </label>
        </div>
      </section>

      {exceedsRecommended && (
        <p
          data-testid="batch-size-nudge"
          className="mt-3 rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-3.5 py-2 text-xs text-[var(--status-warn)]"
        >
          {t('BATCH_RECOMMENDED_NUDGE', locale)} (
          <span className="font-mono-metrics">
            {currentTotalCount} &gt; {recommendedBatchSize}
          </span>
          )
        </p>
      )}
    </div>
  );
}
