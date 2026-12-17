import { type ChangeEvent, useRef, useState } from 'react';
import { t } from '../core/i18n';
import type {
  BatchItemMeta,
  BatchSnapshot,
  ExportPreset,
  InspectBackdrop,
  Locale,
} from '../core/types';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Brush,
  CheckCircle2,
  Download,
  Eye,
  Loader2,
  Pause,
  Play,
  Plus,
  SplitSquareHorizontal,
  Trash2,
  WandSparkles,
  X,
} from './Icons';

type QueueFilter = 'all' | 'ready' | 'review' | 'failed';

interface BatchQueueGridProps {
  locale: Locale;
  snapshot: BatchSnapshot;
  inspectBackdrop: InspectBackdrop;
  exportPreset: ExportPreset;
  isExporting: boolean;
  exportingItemId: string | null;
  lastExportSummary: {
    filename: string;
    bytes: number;
    elapsedMs: number;
    mode: 'single' | 'zip-opfs' | 'zip-bounded-chunk';
  } | null;
  onChangeBackdrop: (backdrop: InspectBackdrop) => void;
  onPause: () => void;
  onResume: () => void;
  onClear: () => void;
  onDownloadAll: () => void;
  onDownloadSingle: (itemId: string) => void;
  onInspectItem: (itemId: string) => void;
  onRefineItem: (itemId: string) => void;
  onQuickSolidRecut: (itemId: string) => void;
  onAddFiles?: (files: File[]) => void;
  addDisabled?: boolean;
  onDismissExportSummary?: () => void;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s`;
}

function formatKiB(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function hasManualReviewWarning(item: BatchItemMeta): boolean {
  return (
    item.warnings.includes('EMPTY_MASK_WARNING') || item.warnings.includes('FULL_MASK_WARNING')
  );
}

function formatBadgeColor(status: BatchItemMeta['status'], flushed: boolean): string {
  if (status === 'error') return 'var(--status-error)';
  if (status === 'processing') return 'var(--accent-primary)';
  if (status === 'done') return flushed ? 'var(--accent-primary)' : 'var(--status-ok)';
  return 'var(--text-secondary)';
}

function statusHeadingKey(status: BatchSnapshot['status']) {
  switch (status) {
    case 'running':
      return 'BATCH_STATUS_RUNNING' as const;
    case 'paused':
      return 'BATCH_STATUS_PAUSED' as const;
    case 'paused_incognito_chunk':
      return 'BATCH_STATUS_INCOGNITO_PAUSED' as const;
    case 'paused_device_lost':
      return 'BATCH_STATUS_DEVICE_LOST' as const;
    case 'done':
      return 'BATCH_STATUS_DONE' as const;
    default:
      return 'BATCH_STATUS_IDLE' as const;
  }
}

function statusDotColor(status: BatchSnapshot['status']): string {
  switch (status) {
    case 'done':
      return 'var(--status-ok)';
    case 'running':
      return 'var(--accent-primary)';
    case 'paused_device_lost':
      return 'var(--status-error)';
    case 'paused':
    case 'paused_incognito_chunk':
      return 'var(--status-warn)';
    default:
      return 'var(--text-muted)';
  }
}

const BACKDROP_OPTIONS = [
  ['checker', 'BACKDROP_CHECKER'],
  ['black', 'BACKDROP_BLACK'],
  ['white', 'BACKDROP_WHITE'],
  ['neon', 'BACKDROP_NEON'],
] as const;

export function BatchQueueGrid({
  locale,
  snapshot,
  inspectBackdrop,
  exportPreset,
  isExporting,
  exportingItemId,
  lastExportSummary,
  onChangeBackdrop,
  onPause,
  onResume,
  onClear,
  onDownloadAll,
  onDownloadSingle,
  onInspectItem,
  onRefineItem,
  onQuickSolidRecut,
  onAddFiles,
  addDisabled = false,
  onDismissExportSummary,
}: BatchQueueGridProps) {
  const [activeFilter, setActiveFilter] = useState<QueueFilter>('all');
  const quickAddInputRef = useRef<HTMLInputElement | null>(null);

  if (snapshot.totalCount === 0) {
    return null;
  }

  const processedCount = snapshot.completedCount + snapshot.failedCount;
  const progressPct =
    snapshot.totalCount > 0 ? Math.round((processedCount / snapshot.totalCount) * 100) : 0;

  const exportableNowCount = snapshot.isBoundedMemoryMode
    ? snapshot.pendingIncognitoChunkCount
    : snapshot.completedCount;

  const targetFormat = exportPreset.format;
  const isSingleDirectBypass = exportableNowCount === 1;

  const readyCount = snapshot.completedCount;
  const reviewCount = snapshot.items.filter((item) => item.warnings.length > 0).length;
  const failedCount = snapshot.failedCount;

  const filteredItems = snapshot.items.filter((item) => {
    if (activeFilter === 'ready') return item.status === 'done';
    if (activeFilter === 'review') return item.warnings.length > 0;
    if (activeFilter === 'failed') return item.status === 'error';
    return true;
  });

  const handleQuickAddChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length > 0) {
      onAddFiles?.(files);
    }
  };

  const backdropStyle =
    inspectBackdrop === 'black'
      ? { backgroundColor: 'var(--inspect-black)' }
      : inspectBackdrop === 'white'
        ? { backgroundColor: 'var(--inspect-white)' }
        : inspectBackdrop === 'neon'
          ? { backgroundColor: 'var(--inspect-neon)' }
          : undefined;

  const filterPillClass = (active: boolean) =>
    `inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
      active
        ? 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm'
        : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)]'
    }`;

  return (
    <section
      data-testid="batch-queue-section"
      aria-label={t('BATCH_QUEUE_TITLE', locale)}
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-studio-sm)]"
    >
      {/* Sticky Studio Action Header */}
      <div className="sticky top-14 z-20 rounded-t-2xl border-b border-[var(--border-subtle)] bg-[var(--bg-glass-elevated)] px-5 py-3.5 backdrop-blur-md">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Batch Status & Telemetry */}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-testid="batch-status-badge"
                className="font-mono-metrics inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs font-semibold text-[var(--text-primary)]"
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    snapshot.status === 'running' ? 'animate-studio-pulse' : ''
                  }`}
                  style={{ backgroundColor: statusDotColor(snapshot.status) }}
                />
                <span>
                  {t(statusHeadingKey(snapshot.status), locale)} · {processedCount}/
                  {snapshot.totalCount}
                </span>
              </span>

              {snapshot.activeProvider && (
                <span
                  data-testid="batch-active-provider"
                  className="font-mono-metrics rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--text-secondary)]"
                >
                  {snapshot.activeProvider}
                </span>
              )}
            </div>

            <div className="font-mono-metrics mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
              <span data-testid="batch-counts">
                {snapshot.completedCount} {t('BATCH_ITEM_DONE', locale).toLowerCase()}
                {snapshot.failedCount > 0
                  ? ` · ${snapshot.failedCount} ${t('BATCH_ITEM_ERROR', locale).toLowerCase()}`
                  : ''}
              </span>

              {snapshot.etaSeconds !== null && (
                <span data-testid="batch-eta">
                  {t('BATCH_ETA_LABEL', locale)}: ~{formatDuration(snapshot.etaSeconds)}
                </span>
              )}

              {snapshot.avgItemMs !== null && (
                <span className="hidden sm:inline">
                  {t('BATCH_AVG_SPEED_LABEL', locale)}: {(snapshot.avgItemMs / 1000).toFixed(1)}s
                </span>
              )}

              {snapshot.status === 'running' && (
                <span
                  data-testid="worker-status-text"
                  className="inline-flex items-center gap-1.5 text-[var(--accent-primary)]"
                >
                  <Loader2 size={12} className="animate-spin" />
                  <span>{t(snapshot.activeWorkerStatus, locale)}</span>
                </span>
              )}
            </div>
          </div>

          {/* Right-Aligned Action Cluster */}
          <div className="flex flex-wrap items-center gap-2">
            {snapshot.status === 'running' && (
              <button
                type="button"
                data-testid="batch-pause-btn"
                onClick={onPause}
                aria-label={t('BATCH_PAUSE_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--status-warn)]"
              >
                <Pause size={13} />
                <span>{t('BATCH_PAUSE_BTN', locale)}</span>
              </button>
            )}

            {snapshot.status === 'paused' && (
              <button
                type="button"
                data-testid="batch-resume-btn"
                onClick={onResume}
                aria-label={t('BATCH_RESUME_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/60 bg-[var(--accent-soft)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--accent-primary)]/25"
              >
                <Play size={13} className="text-[var(--accent-primary)]" />
                <span>{t('BATCH_RESUME_BTN', locale)}</span>
              </button>
            )}

            {onAddFiles && (
              <>
                <input
                  ref={quickAddInputRef}
                  type="file"
                  multiple
                  accept="image/*,.heic,.heif,.svg"
                  disabled={addDisabled || isExporting}
                  onChange={handleQuickAddChange}
                  className="sr-only"
                />
                <button
                  type="button"
                  disabled={addDisabled || isExporting}
                  onClick={() => quickAddInputRef.current?.click()}
                  aria-label={t('BATCH_ADD_IMAGES_BTN', locale)}
                  className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Plus size={14} />
                  <span className="hidden sm:inline">{t('BATCH_ADD_IMAGES_BTN', locale)}</span>
                </button>
              </>
            )}

            <button
              type="button"
              data-testid="batch-clear-btn"
              disabled={isExporting}
              onClick={onClear}
              aria-label={t('BATCH_CLEAR_BTN', locale)}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-transparent px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)]/60 hover:bg-[var(--status-error-soft)] hover:text-[var(--status-error)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash2 size={14} />
              <span className="hidden sm:inline">{t('BATCH_CLEAR_BTN', locale)}</span>
            </button>

            <button
              type="button"
              data-testid="batch-download-primary-btn"
              disabled={isExporting || exportableNowCount === 0}
              onClick={onDownloadAll}
              aria-label={
                isSingleDirectBypass
                  ? t('BATCH_DOWNLOAD_SINGLE_FILE', locale)
                  : t('BATCH_DOWNLOAD_ALL_ZIP', locale)
              }
              className="inline-flex min-h-[38px] cursor-pointer items-center gap-2 rounded-lg bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white shadow-[0_1px_2px_rgba(0,0,0,0.4),0_0_20px_var(--accent-glow)] transition hover:bg-[var(--accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50 disabled:shadow-none"
            >
              {isExporting ? (
                <Loader2 size={15} className="animate-spin" />
              ) : isSingleDirectBypass ? (
                <Download size={15} />
              ) : (
                <Archive size={15} />
              )}
              <span>
                {isExporting
                  ? t('BATCH_EXPORTING_LABEL', locale)
                  : isSingleDirectBypass
                    ? `${t('BATCH_DOWNLOAD_SINGLE_FILE', locale)} (.${targetFormat})`
                    : `${t('BATCH_DOWNLOAD_ALL_ZIP', locale)} (${exportableNowCount})`}
              </span>
            </button>
          </div>
        </div>

        {/* Sleek Animated Progress Bar */}
        <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--bg-canvas)]/90">
          <div
            data-testid="batch-progress-bar"
            className={`h-full rounded-full transition-all duration-300 ${
              snapshot.status === 'running' ? 'studio-shimmer' : ''
            }`}
            style={{
              width: `${progressPct}%`,
              backgroundColor:
                snapshot.status === 'done'
                  ? 'var(--status-ok)'
                  : snapshot.status === 'paused_device_lost'
                    ? 'var(--status-error)'
                    : snapshot.status === 'paused_incognito_chunk'
                      ? 'var(--status-warn)'
                      : 'var(--accent-primary)',
            }}
          />
        </div>
      </div>

      {/* Sub-Toolbar: Filter Pills + Backdrop Swatches */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/35 px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            aria-pressed={activeFilter === 'all'}
            aria-label={t('BATCH_FILTER_ALL', locale)}
            onClick={() => setActiveFilter('all')}
            className={filterPillClass(activeFilter === 'all')}
          >
            <span>{t('BATCH_FILTER_ALL', locale)}</span>
            <span className="font-mono-metrics rounded-full bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              {snapshot.totalCount}
            </span>
          </button>

          <button
            type="button"
            aria-pressed={activeFilter === 'ready'}
            aria-label={t('BATCH_FILTER_READY', locale)}
            onClick={() => setActiveFilter('ready')}
            className={filterPillClass(activeFilter === 'ready')}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            <span>{t('BATCH_FILTER_READY', locale)}</span>
            <span className="font-mono-metrics rounded-full bg-[var(--bg-canvas)]/80 px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              {readyCount}
            </span>
          </button>

          {(reviewCount > 0 || activeFilter === 'review') && (
            <button
              type="button"
              aria-pressed={activeFilter === 'review'}
              aria-label={t('BATCH_FILTER_REVIEW', locale)}
              onClick={() => setActiveFilter('review')}
              className={filterPillClass(activeFilter === 'review')}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-warn)]" />
              <span>{t('BATCH_FILTER_REVIEW', locale)}</span>
              <span className="font-mono-metrics rounded-full bg-[var(--status-warn-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--status-warn)]">
                {reviewCount}
              </span>
            </button>
          )}

          {(failedCount > 0 || activeFilter === 'failed') && (
            <button
              type="button"
              aria-pressed={activeFilter === 'failed'}
              aria-label={t('BATCH_FILTER_FAILED', locale)}
              onClick={() => setActiveFilter('failed')}
              className={filterPillClass(activeFilter === 'failed')}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-error)]" />
              <span>{t('BATCH_FILTER_FAILED', locale)}</span>
              <span className="font-mono-metrics rounded-full bg-[var(--status-error-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--status-error)]">
                {failedCount}
              </span>
            </button>
          )}
        </div>

        {/* Preview Backdrop Segmented Swatch Switcher */}
        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] font-medium text-[var(--text-muted)] sm:inline">
            {t('BATCH_BACKDROP_LABEL', locale)}
          </span>
          <fieldset
            className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5"
            aria-label={t('BATCH_BACKDROP_LABEL', locale)}
          >
            {BACKDROP_OPTIONS.map(([id, labelKey]) => {
              const active = inspectBackdrop === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`backdrop-${id}`}
                  aria-pressed={active}
                  aria-label={t(labelKey, locale)}
                  onClick={() => onChangeBackdrop(id)}
                  className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition ${
                    active
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span
                    className={`h-3 w-3 shrink-0 rounded-[3px] border border-[var(--border-strong)] ${
                      id === 'checker' ? 'bg-inspect-checker-sm' : ''
                    }`}
                    style={
                      id === 'black'
                        ? { backgroundColor: 'var(--inspect-black)' }
                        : id === 'white'
                          ? { backgroundColor: 'var(--inspect-white)' }
                          : id === 'neon'
                            ? { backgroundColor: 'var(--inspect-neon)' }
                            : undefined
                    }
                  />
                  <span className="hidden sm:inline">{t(labelKey, locale)}</span>
                </button>
              );
            })}
          </fieldset>
        </div>
      </div>

      {/* Export Success Toast Banner */}
      {lastExportSummary && (
        <div
          data-testid="export-feedback"
          className="animate-studio-fade-in mx-5 mt-4 flex items-center justify-between gap-3 rounded-xl border border-[var(--status-ok)]/35 bg-[var(--status-ok-soft)] px-3.5 py-2 text-xs text-[var(--text-primary)]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CheckCircle2 size={15} className="shrink-0 text-[var(--status-ok)]" />
            <span className="font-semibold text-[var(--status-ok)]">
              {t('BATCH_EXPORT_TOAST_TITLE', locale)}:
            </span>
            <span className="truncate font-medium">{lastExportSummary.filename}</span>
            <span className="font-mono-metrics text-[11px] text-[var(--text-secondary)]">
              ({formatKiB(lastExportSummary.bytes)} · {lastExportSummary.elapsedMs}ms)
            </span>
          </div>

          {onDismissExportSummary && (
            <button
              type="button"
              onClick={onDismissExportSummary}
              aria-label={t('BATCH_EXPORT_DISMISS', locale)}
              className="inline-flex min-h-[36px] min-w-[36px] shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--status-ok)] transition hover:bg-[var(--status-ok)]/15"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {/* Gallery Grid (Strictly <= 300px thumbnails, zero full-res images in React state) */}
      <div className="p-5">
        {filteredItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/40 px-6 py-10 text-center">
            <p className="text-xs text-[var(--text-secondary)]">
              {t('BATCH_FILTER_EMPTY', locale)}
            </p>
            <button
              type="button"
              onClick={() => setActiveFilter('all')}
              aria-label={t('BATCH_FILTER_SHOW_ALL', locale)}
              className="min-h-[36px] cursor-pointer rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)]"
            >
              {t('BATCH_FILTER_SHOW_ALL', locale)}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {filteredItems.map((item) => {
              const badgeColor = formatBadgeColor(item.status, item.chunkFlushed);
              const manualReview = hasManualReviewWarning(item);
              const totalMs =
                item.aiElapsedMs !== null || item.opticalElapsedMs !== null
                  ? (item.aiElapsedMs ?? 0) + (item.opticalElapsedMs ?? 0)
                  : null;
              const timingTooltip =
                item.aiElapsedMs !== null || item.opticalElapsedMs !== null
                  ? `AI ${item.aiElapsedMs ?? 0}ms · Optical ${item.opticalElapsedMs ?? 0}ms · ${item.savedToOpfs ? 'OPFS' : 'RAM'}`
                  : undefined;

              const cardBorderClass =
                item.status === 'processing'
                  ? 'border-[var(--accent-primary)]/50'
                  : item.status === 'error'
                    ? 'border-[var(--status-error)]/40'
                    : 'border-[var(--border-subtle)] hover:border-[var(--border-strong)]';

              return (
                <article
                  key={item.itemId}
                  data-testid={`batch-card-${item.itemId}`}
                  className={`group flex flex-col overflow-hidden rounded-xl border bg-[var(--bg-elevated)]/70 shadow-[var(--shadow-studio-sm)] transition duration-200 hover:-translate-y-0.5 hover:shadow-[var(--shadow-studio-md)] ${cardBorderClass}`}
                >
                  {/* Preview Stage */}
                  <div
                    className={`relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden p-3 ${
                      inspectBackdrop === 'checker' ? 'bg-inspect-checker' : ''
                    }`}
                    style={backdropStyle}
                  >
                    {item.thumbUrl ? (
                      <button
                        type="button"
                        disabled={item.status !== 'done' || isExporting}
                        onClick={() => onInspectItem(item.itemId)}
                        aria-label={`${t('CARD_COMPARE_BTN', locale)} ${item.filename}`}
                        className={`flex h-full w-full items-center justify-center border-0 bg-transparent p-0 ${
                          item.status === 'done' && !isExporting
                            ? 'cursor-zoom-in'
                            : 'cursor-default'
                        }`}
                      >
                        <img
                          src={item.thumbUrl}
                          alt={item.filename}
                          className="max-h-full max-w-full object-contain drop-shadow-[0_2px_8px_rgba(0,0,0,0.3)] transition-transform duration-200 group-hover:scale-[1.02]"
                        />
                      </button>
                    ) : (
                      <div className="flex flex-col items-center gap-2 rounded-lg bg-[#0B0D12]/75 px-3 py-2 backdrop-blur-sm">
                        {item.status === 'processing' && (
                          <Loader2
                            size={18}
                            className="animate-spin text-[var(--accent-primary)]"
                          />
                        )}
                        {item.status === 'error' && (
                          <AlertCircle size={18} className="text-[var(--status-error)]" />
                        )}
                        <span className="font-mono-metrics text-[11px] text-[var(--text-secondary)]">
                          {item.status === 'error'
                            ? t('BATCH_ITEM_ERROR', locale)
                            : item.status === 'processing'
                              ? t(item.workerStatus, locale)
                              : t('BATCH_ITEM_QUEUED', locale)}
                        </span>
                      </div>
                    )}

                    {/* Top-Left Mode Chip */}
                    {item.status === 'done' &&
                      (item.mattingMode === 'auto' ? (
                        <span
                          data-testid={`card-mode-badge-${item.itemId}`}
                          title={t(item.autoModeReason, locale)}
                          className="pointer-events-none absolute top-2 left-2 rounded-md border border-white/10 bg-[#0B0D12]/80 px-2 py-0.5 text-[10px] font-medium backdrop-blur-sm"
                          style={{
                            color:
                              item.resolvedMattingMode === 'solid_graphic'
                                ? 'var(--accent-primary)'
                                : 'var(--status-ok)',
                          }}
                        >
                          {item.resolvedMattingMode === 'solid_graphic'
                            ? t('MATTING_AUTO_RESOLVED_SOLID', locale)
                            : t('MATTING_AUTO_RESOLVED_PHOTO', locale)}
                        </span>
                      ) : item.mattingMode === 'solid_graphic' &&
                        item.resolvedMattingMode === 'solid_graphic' ? (
                        <span
                          data-testid={`card-mode-badge-${item.itemId}`}
                          className="pointer-events-none absolute top-2 left-2 rounded-md border border-white/10 bg-[#0B0D12]/80 px-2 py-0.5 text-[10px] font-medium text-[var(--accent-primary)] backdrop-blur-sm"
                        >
                          {t('BATCH_CARD_MODE_SOLID', locale)}
                        </span>
                      ) : item.autoModeReason === 'MANUAL_SOLID_FALLBACK_PHOTO' ? (
                        <span
                          data-testid={`card-mode-badge-${item.itemId}`}
                          title={t('MANUAL_SOLID_FALLBACK_PHOTO', locale)}
                          className="pointer-events-none absolute top-2 left-2 rounded-md border border-[var(--status-warn)]/30 bg-[#0B0D12]/85 px-2 py-0.5 text-[10px] font-medium text-[var(--status-warn)] backdrop-blur-sm"
                        >
                          {t('BATCH_CARD_MODE_FALLBACK', locale)}
                        </span>
                      ) : null)}

                    {/* Top-Right Compact Status Pill */}
                    <span
                      data-testid={`card-status-${item.itemId}`}
                      className="font-mono-metrics pointer-events-none absolute top-2 right-2 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#0B0D12]/85 px-2.5 py-0.5 text-[10px] font-semibold backdrop-blur-sm"
                      style={{ color: badgeColor }}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          item.status === 'processing' ? 'animate-studio-pulse' : ''
                        }`}
                        style={{ backgroundColor: badgeColor }}
                      />
                      <span>
                        {item.status === 'done'
                          ? item.chunkFlushed
                            ? t('BATCH_ITEM_DOWNLOADED', locale)
                            : t('BATCH_ITEM_DONE', locale)
                          : item.status === 'error'
                            ? t('BATCH_ITEM_ERROR', locale)
                            : item.status === 'processing'
                              ? t('BATCH_ITEM_PROCESSING', locale)
                              : t('BATCH_ITEM_QUEUED', locale)}
                      </span>
                    </span>

                    {/* Hover Inspect Hint */}
                    {item.thumbUrl && item.status === 'done' && (
                      <span className="pointer-events-none absolute bottom-2 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/10 bg-[#0B0D12]/80 px-2.5 py-0.5 text-[10px] font-medium text-[var(--text-primary)] opacity-0 backdrop-blur-sm transition-opacity duration-150 group-hover:opacity-100">
                        <Eye size={11} />
                        <span>{t('BATCH_CARD_INSPECT_HINT', locale)}</span>
                      </span>
                    )}
                  </div>

                  {/* Card Footer Metadata & Actions */}
                  <div className="flex flex-1 flex-col gap-2.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]/95 p-3">
                    <div className="min-w-0">
                      <p
                        title={item.filename}
                        className="truncate text-xs font-semibold text-[var(--text-primary)]"
                      >
                        {item.filename}
                      </p>

                      <div
                        title={timingTooltip}
                        className="font-mono-metrics mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-muted)]"
                      >
                        {item.width && item.height && (
                          <span>
                            {item.width}×{item.height}
                          </span>
                        )}
                        {totalMs !== null && <span>· {totalMs}ms</span>}
                        {item.basePngBytes > 0 && <span>· {formatKiB(item.basePngBytes)}</span>}
                      </div>
                    </div>

                    {item.status === 'done' &&
                      item.solidBgDetected &&
                      item.resolvedMattingMode === 'photo_ai' && (
                        <button
                          type="button"
                          data-testid={`card-recut-solid-${item.itemId}`}
                          disabled={isExporting}
                          onClick={() => onQuickSolidRecut(item.itemId)}
                          aria-label={`${t('MATTING_RECUT_SOLID_BTN', locale)} ${item.filename}`}
                          className="inline-flex min-h-[36px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--status-warn)]/45 bg-[var(--status-warn-soft)] px-2.5 text-[11px] font-semibold text-[var(--status-warn)] transition hover:bg-[var(--status-warn)]/20 disabled:opacity-50"
                        >
                          <WandSparkles size={13} />
                          <span>{t('MATTING_RECUT_SOLID_BTN', locale)}</span>
                        </button>
                      )}

                    {item.errorCode && (
                      <div
                        data-testid={`card-error-${item.itemId}`}
                        className="flex items-start gap-1.5 rounded-lg border border-[var(--status-error)]/35 bg-[var(--status-error-soft)] px-2.5 py-1.5 text-[11px] leading-snug text-[var(--status-error)]"
                      >
                        <AlertCircle size={13} className="mt-0.5 shrink-0" />
                        <span>{t(item.errorCode, locale)}</span>
                      </div>
                    )}

                    {item.warnings.length > 0 && (
                      <div
                        data-testid={`card-warnings-${item.itemId}`}
                        className="flex items-start gap-1.5 rounded-lg border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2.5 py-1.5 text-[11px] leading-snug text-[var(--status-warn)]"
                      >
                        <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                        <div className="min-w-0 space-y-0.5">
                          {manualReview && (
                            <p className="font-semibold">{t('BATCH_ITEM_MANUAL_REVIEW', locale)}</p>
                          )}
                          {item.warnings.map((code) => (
                            <p key={code}>{t(code, locale)}</p>
                          ))}
                        </div>
                      </div>
                    )}

                    {item.status === 'done' && (
                      <div className="mt-auto grid grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_auto] gap-1.5 pt-0.5">
                        <button
                          type="button"
                          data-testid={`card-compare-${item.itemId}`}
                          disabled={isExporting}
                          onClick={() => onInspectItem(item.itemId)}
                          aria-label={`${t('CARD_COMPARE_BTN', locale)} ${item.filename}`}
                          className="inline-flex min-h-[36px] cursor-pointer items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 px-2 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                        >
                          <SplitSquareHorizontal
                            size={13}
                            className="shrink-0 text-[var(--text-secondary)]"
                          />
                          <span className="truncate">{t('CARD_COMPARE_BTN', locale)}</span>
                        </button>

                        <button
                          type="button"
                          data-testid={`card-brush-${item.itemId}`}
                          disabled={isExporting}
                          onClick={() => onRefineItem(item.itemId)}
                          aria-label={`${t('CARD_BRUSH_BTN', locale)} ${item.filename}`}
                          className="inline-flex min-h-[36px] cursor-pointer items-center justify-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 px-2 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                        >
                          <Brush size={13} className="shrink-0 text-[var(--text-secondary)]" />
                          <span className="truncate">{t('CARD_BRUSH_BTN', locale)}</span>
                        </button>

                        <button
                          type="button"
                          data-testid={`card-download-${item.itemId}`}
                          disabled={isExporting || exportingItemId === item.itemId}
                          onClick={() => onDownloadSingle(item.itemId)}
                          aria-label={`${t('BATCH_ITEM_DOWNLOAD_BTN', locale)} ${item.filename}`}
                          className="font-mono-metrics inline-flex min-h-[36px] cursor-pointer items-center justify-center gap-1 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-2.5 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/25 disabled:opacity-50"
                        >
                          {exportingItemId === item.itemId ? (
                            <Loader2
                              size={13}
                              className="animate-spin text-[var(--accent-primary)]"
                            />
                          ) : (
                            <Download size={13} className="text-[var(--accent-primary)]" />
                          )}
                          <span>.{targetFormat}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
