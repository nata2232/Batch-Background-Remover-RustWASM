import { type ChangeEvent, type DragEvent, useEffect, useId, useRef, useState } from 'react';
import { extractDroppedFiles, filterSupportedImageFiles, MAX_DROP_FILES } from '../core/fileDrop';
import { t } from '../core/i18n';
import type { Locale, MattingSettings } from '../core/types';
import { useFocusTrap } from '../hooks/useFocusTrap';
import {
  AlertTriangle,
  ChevronDown,
  Clipboard,
  FolderOpen,
  ImagePlus,
  Layers,
  SlidersHorizontal,
  Sparkles,
  UploadCloud,
} from './Icons';

const SOLID_TOLERANCE_OPTIONS = [
  [1.0, 'MATTING_TOLERANCE_BALANCED'],
  [1.35, 'MATTING_TOLERANCE_STRONG'],
  [1.7, 'MATTING_TOLERANCE_TIGHT'],
] as const;

interface BatchDropzoneProps {
  locale: Locale;
  disabled: boolean;
  recommendedBatchSize: number;
  maxLongEdgePx?: number;
  currentTotalCount: number;
  enablePass2: boolean;
  preserveExistingAlpha: boolean;
  mattingSettings: MattingSettings;
  onTogglePass2: (next: boolean) => void;
  onTogglePreserveAlpha: (next: boolean) => void;
  onChangeMattingSettings: (next: MattingSettings) => void;
  onFilesSelected: (files: File[]) => void;
  variant?: 'hero' | 'compact';
}

export function BatchDropzone({
  locale,
  disabled,
  recommendedBatchSize,
  maxLongEdgePx = 6000,
  currentTotalCount,
  enablePass2,
  preserveExistingAlpha,
  mattingSettings,
  onTogglePass2,
  onTogglePreserveAlpha,
  onChangeMattingSettings,
  onFilesSelected,
  variant,
}: BatchDropzoneProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const compactPopoverRef = useRef<HTMLDivElement | null>(null);
  const compactPopoverPanelRef = useRef<HTMLDivElement | null>(null);
  const compactTriggerRef = useRef<HTMLButtonElement | null>(null);
  const advancedPanelId = useId();

  const resolvedVariant = variant ?? (currentTotalCount === 0 ? 'hero' : 'compact');
  const exceedsRecommended = currentTotalCount > recommendedBatchSize;
  const hasCustomAdvanced = !enablePass2 || !preserveExistingAlpha;
  const isCompactPopoverOpen = resolvedVariant === 'compact' && advancedOpen;

  useFocusTrap({
    isOpen: isCompactPopoverOpen,
    containerRef: compactPopoverPanelRef,
    triggerRef: compactTriggerRef,
  });

  useEffect(() => {
    if (!isCompactPopoverOpen) return;

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (
        compactPopoverRef.current &&
        event.target instanceof Node &&
        !compactPopoverRef.current.contains(event.target)
      ) {
        setAdvancedOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAdvancedOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isCompactPopoverOpen]);

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragging(false);
    if (disabled) return;
    void extractDroppedFiles(event.dataTransfer)
      .then((files) => {
        if (files.length > 0) {
          onFilesSelected(files);
        }
      })
      .catch((err) => {
        console.error('[BatchDropzone][drop]', err);
      });
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []).slice(0, MAX_DROP_FILES);
    event.target.value = '';
    if (files.length > 0) {
      onFilesSelected(files);
    }
  };

  const handleFolderInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    // Strip OS metadata (.DS_Store, Thumbs.db) & non-image files and enforce MAX_DROP_FILES
    const files = filterSupportedImageFiles(event.target.files ?? [], MAX_DROP_FILES);
    event.target.value = '';
    if (files.length > 0) {
      onFilesSelected(files);
    }
  };

  const renderHiddenInputs = () => (
    <>
      <input
        ref={fileInputRef}
        data-testid="batch-file-input"
        type="file"
        multiple
        accept="image/*,.heic,.heif,.svg"
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileInputChange}
        className="sr-only"
      />
      <input
        ref={folderInputRef}
        data-testid="batch-folder-input"
        type="file"
        multiple
        webkitdirectory=""
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFolderInputChange}
        className="sr-only"
      />
    </>
  );

  const renderMattingSegmented = (isCompact: boolean) => {
    const segmentClass = (active: boolean) =>
      `min-h-[36px] cursor-pointer inline-flex items-center gap-1.5 rounded-md px-3 text-xs font-medium transition ${
        active
          ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`;

    return (
      <fieldset
        aria-label={t('MATTING_MODE_LABEL', locale)}
        className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5"
      >
        <button
          type="button"
          data-testid="matting-mode-auto"
          aria-pressed={mattingSettings.mode === 'auto'}
          aria-label={t('MATTING_MODE_AUTO', locale)}
          onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'auto' })}
          className={segmentClass(mattingSettings.mode === 'auto')}
        >
          <Sparkles
            size={13}
            className={
              mattingSettings.mode === 'auto'
                ? 'text-[var(--accent-text)]'
                : 'text-[var(--text-muted)]'
            }
          />
          <span>{t('MATTING_MODE_AUTO', locale)}</span>
        </button>

        <button
          type="button"
          data-testid="matting-mode-photo"
          aria-pressed={mattingSettings.mode === 'photo_ai'}
          aria-label={t('MATTING_MODE_PHOTO_AI', locale)}
          onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'photo_ai' })}
          className={segmentClass(mattingSettings.mode === 'photo_ai')}
        >
          <span>{t('MATTING_MODE_PHOTO_AI', locale)}</span>
        </button>

        <button
          type="button"
          data-testid="matting-mode-solid"
          aria-pressed={mattingSettings.mode === 'solid_graphic'}
          aria-label={
            isCompact
              ? `${t('BATCH_CARD_MODE_SOLID', locale)} — ${t('MATTING_MODE_SOLID_GRAPHIC', locale)}`
              : t('MATTING_MODE_SOLID_GRAPHIC', locale)
          }
          title={t('MATTING_MODE_SOLID_GRAPHIC', locale)}
          onClick={() => onChangeMattingSettings({ ...mattingSettings, mode: 'solid_graphic' })}
          className={segmentClass(mattingSettings.mode === 'solid_graphic')}
        >
          <Layers
            size={13}
            className={
              mattingSettings.mode === 'solid_graphic'
                ? 'text-[var(--accent-text)]'
                : 'text-[var(--text-muted)]'
            }
          />
          <span>
            {isCompact
              ? t('BATCH_CARD_MODE_SOLID', locale)
              : t('MATTING_MODE_SOLID_GRAPHIC', locale)}
          </span>
        </button>
      </fieldset>
    );
  };

  const renderSolidModeControls = () => {
    if (mattingSettings.mode !== 'solid_graphic') return null;

    return (
      <div
        data-testid="solid-mode-controls"
        className="animate-studio-fade-in mt-3 rounded-lg border border-[var(--accent-primary)]/25 bg-[var(--accent-soft)]/50 px-3.5 py-2.5 text-left"
      >
        <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
          {t('MATTING_SOLID_HINT', locale)}
        </p>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t('MATTING_TOLERANCE_LABEL', locale)}
            </span>
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
              {SOLID_TOLERANCE_OPTIONS.map(([val, key]) => {
                const active = Math.abs(mattingSettings.solidTolerance - val) < 0.05;
                return (
                  <button
                    key={val}
                    type="button"
                    data-testid={`solid-tol-${val}`}
                    aria-pressed={active}
                    aria-label={t(key, locale)}
                    onClick={() =>
                      onChangeMattingSettings({ ...mattingSettings, solidTolerance: val })
                    }
                    className={`min-h-[36px] cursor-pointer rounded-md px-2.5 text-[11px] font-medium transition ${
                      active
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]/60'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t(key, locale)}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2.5 text-xs text-[var(--text-primary)]">
            <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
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
                className="peer h-5 w-9 cursor-pointer appearance-none rounded-full border border-[var(--border-strong)] bg-[var(--bg-canvas)] transition-colors checked:border-[var(--accent-primary)] checked:bg-[var(--accent-primary)]"
              />
              <span className="pointer-events-none absolute left-0.5 h-3.5 w-3.5 rounded-full bg-[var(--text-secondary)] shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-white" />
            </span>
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t('MATTING_REMOVE_INNER_HOLES', locale)}
            </span>
          </label>
        </div>
      </div>
    );
  };

  const renderAdvancedSwitches = (layout: 'grid' | 'stack') => (
    <div className={layout === 'grid' ? 'grid gap-2.5 sm:grid-cols-2' : 'flex flex-col gap-2'}>
      <label className="flex min-h-[36px] cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-2 transition hover:border-[var(--border-strong)]">
        <span className="text-xs text-[var(--text-secondary)]">
          {t('INFERENCE_PASS2_LABEL', locale)}
        </span>
        <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
          <input
            type="checkbox"
            checked={enablePass2}
            onChange={(e) => onTogglePass2(e.target.checked)}
            className="peer h-5 w-9 cursor-pointer appearance-none rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] transition-colors checked:border-[var(--accent-primary)] checked:bg-[var(--accent-primary)]"
          />
          <span className="pointer-events-none absolute left-0.5 h-3.5 w-3.5 rounded-full bg-[var(--text-secondary)] shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-white" />
        </span>
      </label>

      <label className="flex min-h-[36px] cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-2 transition hover:border-[var(--border-strong)]">
        <span className="text-xs text-[var(--text-secondary)]">
          {t('INFERENCE_ALPHA_LABEL', locale)}
        </span>
        <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
          <input
            type="checkbox"
            checked={preserveExistingAlpha}
            onChange={(e) => onTogglePreserveAlpha(e.target.checked)}
            className="peer h-5 w-9 cursor-pointer appearance-none rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] transition-colors checked:border-[var(--accent-primary)] checked:bg-[var(--accent-primary)]"
          />
          <span className="pointer-events-none absolute left-0.5 h-3.5 w-3.5 rounded-full bg-[var(--text-secondary)] shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-white" />
        </span>
      </label>
    </div>
  );

  const renderNudge = () => {
    if (!exceedsRecommended) return null;

    return (
      <div
        data-testid="batch-size-nudge"
        className="mt-3 flex items-center gap-2 rounded-lg border border-[var(--status-warn)]/30 bg-[var(--status-warn-soft)] px-3.5 py-2 text-xs text-[var(--status-warn)]"
      >
        <AlertTriangle size={14} className="shrink-0" />
        <span>
          {t('BATCH_RECOMMENDED_NUDGE', locale)} (
          <span className="font-mono-metrics font-semibold">
            {currentTotalCount} &gt; {recommendedBatchSize}
          </span>
          )
        </span>
      </div>
    );
  };

  if (resolvedVariant === 'compact') {
    return (
      <div>
        <section
          aria-label={t('BATCH_DROPZONE_TITLE', locale)}
          data-testid="batch-dropzone"
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`rounded-xl border border-dashed px-3.5 py-2.5 transition ${
            isDragging
              ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)] shadow-[0_0_0_2px_var(--accent-glow)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 hover:border-[var(--border-strong)]'
          }`}
        >
          {renderHiddenInputs()}

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="pick-files-btn"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                aria-label={t('BATCH_ADD_IMAGES_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ImagePlus size={14} className="text-[var(--accent-text)]" />
                <span>{t('BATCH_ADD_IMAGES_BTN', locale)}</span>
              </button>

              <button
                type="button"
                data-testid="pick-folder-btn"
                disabled={disabled}
                onClick={() => folderInputRef.current?.click()}
                aria-label={t('BATCH_ADD_FOLDER_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FolderOpen size={14} />
                <span>{t('BATCH_ADD_FOLDER_BTN', locale)}</span>
              </button>

              <span className="hidden items-center gap-1.5 pl-1 text-[11px] text-[var(--text-muted)] xl:inline-flex">
                <Clipboard size={12} />
                <span>{t('DROPZONE_PASTE_HINT', locale)}</span>
                <kbd className="studio-kbd">{t('DROPZONE_SHORTCUT_PASTE', locale)}</kbd>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {renderMattingSegmented(true)}

              <div ref={compactPopoverRef} className="relative">
                <button
                  ref={compactTriggerRef}
                  type="button"
                  aria-expanded={advancedOpen}
                  aria-controls={advancedPanelId}
                  aria-label={t('DROPZONE_ADVANCED_TOGGLE', locale)}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
                    advancedOpen
                      ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <SlidersHorizontal size={14} />
                  <span className="hidden sm:inline">{t('DROPZONE_ADVANCED_TOGGLE', locale)}</span>
                  {hasCustomAdvanced && (
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
                  )}
                  <ChevronDown
                    size={13}
                    className={`transition-transform duration-150 ${advancedOpen ? 'rotate-180' : ''}`}
                  />
                </button>

                {advancedOpen && (
                  <div
                    ref={compactPopoverPanelRef}
                    id={advancedPanelId}
                    tabIndex={-1}
                    role="dialog"
                    aria-label={t('DROPZONE_ADVANCED_TOGGLE', locale)}
                    className="studio-glass-panel animate-studio-scale-in absolute right-0 z-30 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-xl p-3.5 outline-none"
                  >
                    <p className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      {t('DROPZONE_ADVANCED_TOGGLE', locale)}
                    </p>
                    {renderAdvancedSwitches('stack')}
                    {mattingSettings.mode === 'auto' && (
                      <p
                        data-testid="auto-mode-hint"
                        className="mt-2.5 text-[11px] leading-relaxed text-[var(--text-muted)]"
                      >
                        {t('MATTING_AUTO_HINT', locale)}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          {renderSolidModeControls()}
        </section>

        {renderNudge()}
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl">
      <section
        aria-label={t('BATCH_DROPZONE_TITLE', locale)}
        data-testid="batch-dropzone"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-studio-md)]"
      >
        <div className="p-3 sm:p-4">
          {renderHiddenInputs()}

          <div
            className={`relative flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-9 text-center transition duration-200 sm:px-10 sm:py-11 ${
              isDragging
                ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)] shadow-[0_0_0_3px_var(--accent-glow)]'
                : 'border-[var(--border-strong)]/80 bg-[var(--bg-canvas)]/55 hover:border-[var(--accent-primary)]/55 hover:bg-[var(--bg-elevated)]/40'
            }`}
          >
            <div
              className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border transition duration-200 ${
                isDragging
                  ? 'scale-105 border-[var(--accent-primary)] bg-[var(--accent-primary)]/20 text-[var(--accent-text)] shadow-[0_0_24px_var(--accent-glow)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-text)] shadow-[var(--shadow-studio-sm)]'
              }`}
            >
              <UploadCloud size={26} strokeWidth={1.6} />
            </div>

            <p className="text-base font-semibold tracking-tight text-[var(--text-primary)] sm:text-lg">
              {t('DROPZONE_HERO_CTA', locale)}
            </p>
            <p className="mt-1.5 text-xs text-[var(--text-secondary)]">
              {t('DROPZONE_FORMATS_HINT', locale)} · {t('DROPZONE_MAX_EDGE_PREFIX', locale)}{' '}
              <span className="font-mono-metrics">{maxLongEdgePx}px</span>
            </p>

            <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                data-testid="pick-files-btn"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                aria-label={t('BATCH_PICK_FILES', locale)}
                className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 rounded-lg bg-[var(--cta-primary-bg)] px-5 text-sm font-semibold text-white shadow-[0_1px_2px_rgba(0,0,0,0.4),0_0_24px_var(--accent-glow)] transition hover:bg-[var(--cta-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ImagePlus size={16} />
                <span>{t('BATCH_PICK_FILES', locale)}</span>
              </button>

              <button
                type="button"
                data-testid="pick-folder-btn"
                disabled={disabled}
                onClick={() => folderInputRef.current?.click()}
                aria-label={t('BATCH_PICK_FOLDER', locale)}
                className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 text-sm font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FolderOpen size={16} className="text-[var(--text-secondary)]" />
                <span>{t('BATCH_PICK_FOLDER', locale)}</span>
              </button>
            </div>

            <div className="mt-5 inline-flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <Clipboard size={13} />
              <span>{t('DROPZONE_PASTE_HINT', locale)}</span>
              <kbd className="studio-kbd">{t('DROPZONE_SHORTCUT_PASTE', locale)}</kbd>
            </div>
          </div>
        </div>

        {/* Anchored Mode & Collapsible Fine-Tune Bar */}
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {t('MATTING_MODE_LABEL', locale)}
              </span>
              {renderMattingSegmented(false)}
            </div>

            <button
              type="button"
              aria-expanded={advancedOpen}
              aria-controls={advancedPanelId}
              aria-label={t('DROPZONE_ADVANCED_TOGGLE', locale)}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
                advancedOpen
                  ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-soft)] text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
              }`}
            >
              <SlidersHorizontal size={14} />
              <span>{t('DROPZONE_ADVANCED_TOGGLE', locale)}</span>
              {hasCustomAdvanced && (
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
              )}
              <ChevronDown
                size={13}
                className={`transition-transform duration-150 ${advancedOpen ? 'rotate-180' : ''}`}
              />
            </button>
          </div>

          {mattingSettings.mode === 'auto' && (
            <p
              data-testid="auto-mode-hint"
              className="mt-2.5 text-[11px] leading-relaxed text-[var(--text-muted)]"
            >
              {t('MATTING_AUTO_HINT', locale)}
            </p>
          )}

          {renderSolidModeControls()}

          {advancedOpen && (
            <div
              id={advancedPanelId}
              className="animate-studio-fade-in mt-3 border-t border-[var(--border-subtle)] pt-3"
            >
              {renderAdvancedSwitches('grid')}
            </div>
          )}
        </div>
      </section>

      {renderNudge()}
    </div>
  );
}
