import { type ChangeEvent, type DragEvent, useRef, useState } from 'react';
import { t } from '../core/i18n';
import type { Locale, MattingSettings } from '../core/types';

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
  mattingSettings: MattingSettings;
  onTogglePass2: (next: boolean) => void;
  onTogglePreserveAlpha: (next: boolean) => void;
  onChangeMattingSettings: (next: MattingSettings) => void;
  onFilesSelected: (files: File[]) => void;
}

export function BatchDropzone({
  locale,
  disabled,
  recommendedBatchSize,
  currentTotalCount,
  enablePass2,
  preserveExistingAlpha,
  mattingSettings,
  onTogglePass2,
  onTogglePreserveAlpha,
  onChangeMattingSettings,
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

        <div className="mt-5 flex w-full flex-col items-center gap-3 border-t border-[var(--border-subtle)] pt-4">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {t('MATTING_MODE_LABEL', locale)}:
            </span>
            <button
              type="button"
              data-testid="matting-mode-auto"
              onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'auto' })}
              aria-label={t('MATTING_MODE_AUTO', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-3 text-xs font-semibold transition"
              style={{
                borderColor:
                  mattingSettings.mode === 'auto'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  mattingSettings.mode === 'auto' ? 'var(--accent-primary)' : 'var(--bg-surface)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_AUTO', locale)}
            </button>
            <button
              type="button"
              data-testid="matting-mode-photo"
              onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'photo_ai' })}
              aria-label={t('MATTING_MODE_PHOTO_AI', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-3 text-xs font-semibold transition"
              style={{
                borderColor:
                  mattingSettings.mode === 'photo_ai'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  mattingSettings.mode === 'photo_ai'
                    ? 'var(--accent-primary)'
                    : 'var(--bg-surface)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_PHOTO_AI', locale)}
            </button>
            <button
              type="button"
              data-testid="matting-mode-solid"
              onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'solid_graphic' })}
              aria-label={t('MATTING_MODE_SOLID_GRAPHIC', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-3 text-xs font-semibold transition"
              style={{
                borderColor:
                  mattingSettings.mode === 'solid_graphic'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  mattingSettings.mode === 'solid_graphic'
                    ? 'var(--accent-primary)'
                    : 'var(--bg-surface)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_SOLID_GRAPHIC', locale)}
            </button>
          </div>

          {mattingSettings.mode === 'auto' && (
            <p
              data-testid="auto-mode-hint"
              className="max-w-xl text-[11px] text-[var(--text-secondary)]"
            >
              {t('MATTING_AUTO_HINT', locale)}
            </p>
          )}

          {mattingSettings.mode === 'solid_graphic' && (
            <div
              data-testid="solid-mode-controls"
              className="flex flex-col items-center gap-2 rounded-lg border border-[var(--accent-primary)]/30 bg-[var(--bg-surface)] px-4 py-2.5"
            >
              <p className="max-w-xl text-[11px] text-[var(--text-secondary)]">
                {t('MATTING_SOLID_HINT', locale)}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <span className="text-[11px] text-[var(--text-secondary)]">
                  {t('MATTING_TOLERANCE_LABEL', locale)}:
                </span>
                {(
                  [
                    [1.0, 'MATTING_TOLERANCE_BALANCED'],
                    [1.35, 'MATTING_TOLERANCE_STRONG'],
                    [1.7, 'MATTING_TOLERANCE_TIGHT'],
                  ] as const
                ).map(([val, key]) => {
                  const active = Math.abs(mattingSettings.solidTolerance - val) < 0.05;
                  return (
                    <button
                      key={val}
                      type="button"
                      data-testid={`solid-tol-${val}`}
                      onClick={() =>
                        onChangeMattingSettings({ ...mattingSettings, solidTolerance: val })
                      }
                      aria-label={t(key, locale)}
                      className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition"
                      style={{
                        borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                        backgroundColor: active ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      {t(key, locale)}
                    </button>
                  );
                })}
                <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    data-testid="solid-remove-holes-checkbox"
                    checked={mattingSettings.removeInteriorHoles}
                    onChange={(e) =>
                      onChangeMattingSettings({
                        ...mattingSettings,
                        removeInteriorHoles: e.target.checked,
                      })
                    }
                  />
                  {t('MATTING_REMOVE_INNER_HOLES', locale)}
                </label>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-center gap-5">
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
