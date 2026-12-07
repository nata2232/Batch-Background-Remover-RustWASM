import { t } from '../core/i18n';
import type {
  BatchItemMeta,
  BatchSnapshot,
  ExportPreset,
  InspectBackdrop,
  Locale,
} from '../core/types';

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
}: BatchQueueGridProps) {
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

  const backdropStyle =
    inspectBackdrop === 'black'
      ? { backgroundColor: 'var(--inspect-black)' }
      : inspectBackdrop === 'white'
        ? { backgroundColor: 'var(--inspect-white)' }
        : inspectBackdrop === 'neon'
          ? { backgroundColor: 'var(--inspect-neon)' }
          : undefined;

  return (
    <section
      data-testid="batch-queue-section"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
    >
      {/* Header & Global Controls */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {t('BATCH_QUEUE_TITLE', locale)}
            </h2>
            <span
              data-testid="batch-status-badge"
              className="font-mono-metrics rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]"
            >
              {t(statusHeadingKey(snapshot.status), locale)} · {processedCount}/
              {snapshot.totalCount}
            </span>
            {snapshot.activeProvider && (
              <span
                data-testid="batch-active-provider"
                className="font-mono-metrics rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] uppercase text-[var(--status-ok)]"
              >
                {snapshot.activeProvider}
              </span>
            )}
          </div>

          <div className="font-mono-metrics mt-1.5 flex flex-wrap items-center gap-3 text-xs text-[var(--text-secondary)]">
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
              <span>
                {t('BATCH_AVG_SPEED_LABEL', locale)}: {(snapshot.avgItemMs / 1000).toFixed(1)}s
              </span>
            )}
            {snapshot.status === 'running' && (
              <span data-testid="worker-status-text">{t(snapshot.activeWorkerStatus, locale)}</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snapshot.status === 'running' && (
            <button
              type="button"
              data-testid="batch-pause-btn"
              onClick={onPause}
              aria-label={t('BATCH_PAUSE_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--status-warn)]"
            >
              {t('BATCH_PAUSE_BTN', locale)}
            </button>
          )}

          {snapshot.status === 'paused' && (
            <button
              type="button"
              data-testid="batch-resume-btn"
              onClick={onResume}
              aria-label={t('BATCH_RESUME_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-3.5 text-xs font-semibold text-white transition hover:opacity-90"
            >
              {t('BATCH_RESUME_BTN', locale)}
            </button>
          )}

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
            className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSingleDirectBypass
              ? `${t('BATCH_DOWNLOAD_SINGLE_FILE', locale)} (.${targetFormat})`
              : `${t('BATCH_DOWNLOAD_ALL_ZIP', locale)} (${exportableNowCount})`}
          </button>

          <button
            type="button"
            data-testid="batch-clear-btn"
            disabled={isExporting}
            onClick={onClear}
            aria-label={t('BATCH_CLEAR_BTN', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {t('BATCH_CLEAR_BTN', locale)}
          </button>
        </div>
      </div>

      {/* Progress Bar */}
      <div className="mt-4 h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
        <div
          data-testid="batch-progress-bar"
          className="h-full transition-all duration-200"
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

      {/* Inspect Backdrop Switcher */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <fieldset
          className="flex flex-wrap items-center gap-1.5 border-0 p-0"
          aria-label="Inspect backdrop color"
        >
          {(
            [
              ['checker', 'BACKDROP_CHECKER'],
              ['black', 'BACKDROP_BLACK'],
              ['white', 'BACKDROP_WHITE'],
              ['neon', 'BACKDROP_NEON'],
            ] as const
          ).map(([id, labelKey]) => (
            <button
              key={id}
              type="button"
              data-testid={`backdrop-${id}`}
              onClick={() => onChangeBackdrop(id)}
              aria-label={t(labelKey, locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-medium transition"
              style={{
                borderColor:
                  inspectBackdrop === id ? 'var(--accent-primary)' : 'var(--border-subtle)',
                backgroundColor:
                  inspectBackdrop === id ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t(labelKey, locale)}
            </button>
          ))}
        </fieldset>

        <span className="font-mono-metrics text-[11px] text-[var(--text-secondary)]">
          {exportPreset.format.toUpperCase()}
          {exportPreset.autoTrim ? ' · Trim' : ''}
          {exportPreset.paddingPercent > 0 ? ` · +${exportPreset.paddingPercent}%` : ''}
          {exportPreset.aspectRatio !== 'original' ? ` · ${exportPreset.aspectRatio}` : ''}
          {exportPreset.backgroundColor ? ` · ${exportPreset.backgroundColor}` : ' · Alpha'}
        </span>
      </div>

      {lastExportSummary && (
        <p
          data-testid="export-feedback"
          className="font-mono-metrics mt-3 text-xs text-[var(--status-ok)]"
        >
          {t('EXPORT_LAST_STATUS', locale)}: {lastExportSummary.filename} (
          {formatKiB(lastExportSummary.bytes)} · {lastExportSummary.elapsedMs}ms ·{' '}
          {lastExportSummary.mode})
        </p>
      )}

      {/* Thumbnail Grid (Strictly <= 300px thumbnails, zero full-res images in React state) */}
      <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {snapshot.items.map((item) => {
          const badgeColor = formatBadgeColor(item.status, item.chunkFlushed);
          const manualReview = hasManualReviewWarning(item);
          return (
            <article
              key={item.itemId}
              data-testid={`batch-card-${item.itemId}`}
              className="flex flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
            >
              <div
                className={`relative flex h-[200px] items-center justify-center p-2 ${
                  inspectBackdrop === 'checker' ? 'bg-inspect-checker' : ''
                }`}
                style={backdropStyle}
              >
                {item.thumbUrl ? (
                  <button
                    type="button"
                    onClick={() => onInspectItem(item.itemId)}
                    aria-label={`${t('CARD_COMPARE_BTN', locale)} ${item.filename}`}
                    className="flex h-full w-full cursor-zoom-in items-center justify-center border-0 bg-transparent p-0"
                  >
                    <img
                      src={item.thumbUrl}
                      alt={item.filename}
                      className="max-h-[184px] max-w-[280px] object-contain"
                    />
                  </button>
                ) : (
                  <span className="font-mono-metrics text-xs text-[var(--text-secondary)]">
                    {item.status === 'error'
                      ? t('BATCH_ITEM_ERROR', locale)
                      : item.status === 'processing'
                        ? t(item.workerStatus, locale)
                        : t('BATCH_ITEM_QUEUED', locale)}
                  </span>
                )}

                <span
                  data-testid={`card-status-${item.itemId}`}
                  className="font-mono-metrics pointer-events-none absolute top-2 right-2 rounded-full bg-[#0B0D12]/85 px-2.5 py-0.5 text-[10px] font-semibold"
                  style={{ color: badgeColor }}
                >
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
              </div>

              <div className="flex flex-1 flex-col gap-2 p-3">
                <div className="flex items-start justify-between gap-2">
                  <p
                    title={item.filename}
                    className="truncate text-xs font-semibold text-[var(--text-primary)]"
                  >
                    {item.filename}
                  </p>
                  {item.width && item.height && (
                    <span className="font-mono-metrics shrink-0 text-[10px] text-[var(--text-secondary)]">
                      {item.width}×{item.height}
                    </span>
                  )}
                </div>

                {item.status === 'done' && (
                  <div className="font-mono-metrics flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-[var(--text-secondary)]">
                    {item.aiElapsedMs !== null && <span>AI {item.aiElapsedMs}ms</span>}
                    {item.opticalElapsedMs !== null && <span>Opt {item.opticalElapsedMs}ms</span>}
                    <span>{item.savedToOpfs ? 'OPFS' : 'RAM'}</span>
                    {item.mattingMode === 'auto' ? (
                      <span
                        data-testid={`card-mode-badge-${item.itemId}`}
                        title={t(item.autoModeReason, locale)}
                        className="rounded px-1"
                        style={{
                          backgroundColor:
                            item.resolvedMattingMode === 'solid_graphic'
                              ? 'rgba(59, 130, 246, 0.2)'
                              : 'rgba(16, 185, 129, 0.16)',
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
                        className="rounded bg-[var(--accent-primary)]/20 px-1 text-[var(--accent-primary)]"
                      >
                        SOLID
                      </span>
                    ) : item.autoModeReason === 'MANUAL_SOLID_FALLBACK_PHOTO' ? (
                      <span
                        data-testid={`card-mode-badge-${item.itemId}`}
                        title={t('MANUAL_SOLID_FALLBACK_PHOTO', locale)}
                        className="rounded bg-[var(--status-warn)]/20 px-1 text-[var(--status-warn)]"
                      >
                        FALLBACK → AI
                      </span>
                    ) : null}
                    {item.basePngBytes > 0 && <span>{formatKiB(item.basePngBytes)}</span>}
                  </div>
                )}

                {item.status === 'done' &&
                  item.solidBgDetected &&
                  item.resolvedMattingMode === 'photo_ai' && (
                    <button
                      type="button"
                      data-testid={`card-recut-solid-${item.itemId}`}
                      disabled={isExporting}
                      onClick={() => onQuickSolidRecut(item.itemId)}
                      aria-label={`${t('MATTING_RECUT_SOLID_BTN', locale)} ${item.filename}`}
                      className="min-h-[36px] w-full cursor-pointer rounded-md border border-[var(--status-warn)]/50 bg-[var(--status-warn)]/10 px-2 text-[11px] font-semibold text-[var(--status-warn)] transition hover:bg-[var(--status-warn)]/20 disabled:opacity-50"
                    >
                      {t('MATTING_RECUT_SOLID_BTN', locale)}
                    </button>
                  )}

                {item.errorCode && (
                  <p
                    data-testid={`card-error-${item.itemId}`}
                    className="rounded-md border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 px-2 py-1 text-[11px] text-[var(--status-error)]"
                  >
                    {t(item.errorCode, locale)}
                  </p>
                )}

                {item.warnings.length > 0 && (
                  <div
                    data-testid={`card-warnings-${item.itemId}`}
                    className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-2 py-1 text-[11px] text-[var(--status-warn)]"
                  >
                    {manualReview && (
                      <p className="font-semibold">{t('BATCH_ITEM_MANUAL_REVIEW', locale)}</p>
                    )}
                    {item.warnings.map((code) => (
                      <p key={code}>{t(code, locale)}</p>
                    ))}
                  </div>
                )}

                {item.status === 'done' && (
                  <div className="mt-auto grid grid-cols-3 gap-1.5 pt-1">
                    <button
                      type="button"
                      data-testid={`card-compare-${item.itemId}`}
                      disabled={isExporting}
                      onClick={() => onInspectItem(item.itemId)}
                      aria-label={`${t('CARD_COMPARE_BTN', locale)} ${item.filename}`}
                      className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
                    >
                      {t('CARD_COMPARE_BTN', locale)}
                    </button>

                    <button
                      type="button"
                      data-testid={`card-brush-${item.itemId}`}
                      disabled={isExporting}
                      onClick={() => onRefineItem(item.itemId)}
                      aria-label={`${t('CARD_BRUSH_BTN', locale)} ${item.filename}`}
                      className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
                    >
                      {t('CARD_BRUSH_BTN', locale)}
                    </button>

                    <button
                      type="button"
                      data-testid={`card-download-${item.itemId}`}
                      disabled={isExporting || exportingItemId === item.itemId}
                      onClick={() => onDownloadSingle(item.itemId)}
                      aria-label={`${t('BATCH_ITEM_DOWNLOAD_BTN', locale)} ${item.filename}`}
                      className="min-h-[36px] cursor-pointer rounded-md border border-[var(--accent-primary)]/50 bg-[var(--accent-primary)]/15 px-2 text-[11px] font-semibold text-[var(--text-primary)] transition hover:bg-[var(--accent-primary)]/25 disabled:opacity-50"
                    >
                      .{targetFormat}
                    </button>
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
