import { t } from '../core/i18n';
import type { Locale, RecoverableBatchSession } from '../core/types';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  Download,
  HardDrive,
  RefreshCw,
  Trash2,
} from './Icons';

interface RecoveryBannerProps {
  locale: Locale;
  recoverableSessions: RecoverableBatchSession[];
  deviceLost: boolean;
  completedCountOnDeviceLost: number;
  incognitoPausedCount: number;
  quotaExceededMidBatch: boolean;
  isBusy: boolean;
  onRecoverSession: (session: RecoverableBatchSession) => void;
  onDiscardSession: (jobId: string) => void;
  onDownloadDeviceLostCompleted: () => void;
  onReinitGpuAndResume: () => void;
  onDownloadIncognitoChunk: () => void;
}

export function RecoveryBanner({
  locale,
  recoverableSessions,
  deviceLost,
  completedCountOnDeviceLost,
  incognitoPausedCount,
  quotaExceededMidBatch,
  isBusy,
  onRecoverSession,
  onDiscardSession,
  onDownloadDeviceLostCompleted,
  onReinitGpuAndResume,
  onDownloadIncognitoChunk,
}: RecoveryBannerProps) {
  const hasAnything =
    recoverableSessions.length > 0 ||
    deviceLost ||
    incognitoPausedCount > 0 ||
    quotaExceededMidBatch;

  if (!hasAnything) {
    return null;
  }

  return (
    <div className="animate-studio-fade-in flex flex-col gap-2.5">
      {deviceLost && (
        <section
          data-testid="device-lost-banner"
          role="alert"
          className="studio-card rounded-xl border-[var(--status-error)]/40 bg-[var(--status-error-soft)] px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--status-error)]/30 bg-[var(--bg-surface)]/80 text-[var(--status-error-text)]">
                <AlertCircle size={17} />
              </div>
              <div>
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  {t('DEVICE_LOST_TITLE', locale)}
                </p>
                <p className="font-mono-metrics mt-0.5 text-xs text-[var(--text-secondary)]">
                  {completedCountOnDeviceLost > 0
                    ? `${completedCountOnDeviceLost} ${t('DEVICE_LOST_COMPLETED_LABEL', locale)}`
                    : t('WEBGPU_DEVICE_LOST', locale)}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {completedCountOnDeviceLost > 0 && (
                <button
                  type="button"
                  data-testid="device-lost-download-btn"
                  disabled={isBusy}
                  onClick={onDownloadDeviceLostCompleted}
                  aria-label={`${t('DEVICE_LOST_DOWNLOAD_BTN', locale)} (${completedCountOnDeviceLost})`}
                  className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--status-error)]/45 bg-[var(--bg-surface)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--status-error)] hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Download size={14} />
                  <span>
                    {t('DEVICE_LOST_DOWNLOAD_BTN', locale)} ({completedCountOnDeviceLost})
                  </span>
                </button>
              )}
              <button
                type="button"
                data-testid="device-lost-reinit-btn"
                disabled={isBusy}
                onClick={onReinitGpuAndResume}
                aria-label={t('DEVICE_LOST_REINIT_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--cta-primary-bg)] px-4 text-xs font-semibold text-white transition hover:bg-[var(--cta-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw size={14} />
                <span>{t('DEVICE_LOST_REINIT_BTN', locale)}</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {incognitoPausedCount > 0 && (
        <section
          data-testid="incognito-chunk-banner"
          role="alert"
          className="studio-card rounded-xl border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--status-warn)]/35 bg-[var(--bg-surface)]/80 text-[var(--status-warn)]">
                <HardDrive size={17} />
              </div>
              <div className="max-w-2xl">
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  {t('INCOGNITO_CHUNK_TITLE', locale)}
                </p>
                <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {t('INCOGNITO_CHUNK_DESC', locale)}
                </p>
              </div>
            </div>

            <button
              type="button"
              data-testid="incognito-chunk-cta"
              disabled={isBusy}
              onClick={onDownloadIncognitoChunk}
              aria-label={`${t('INCOGNITO_CHUNK_CTA', locale)} (${incognitoPausedCount})`}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--status-warn)] px-4 text-xs font-semibold text-[#0B0D12] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Download size={14} />
              <span>
                {t('INCOGNITO_CHUNK_CTA', locale)} ({incognitoPausedCount})
              </span>
            </button>
          </div>
        </section>
      )}

      {quotaExceededMidBatch && incognitoPausedCount === 0 && (
        <div
          data-testid="quota-fallback-banner"
          role="status"
          className="flex items-center gap-2.5 rounded-xl border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-4 py-2.5 text-xs font-medium text-[var(--status-warn)]"
        >
          <AlertTriangle size={15} className="shrink-0" />
          <span>{t('BATCH_QUOTA_FALLBACK_NOTICE', locale)}</span>
        </div>
      )}

      {recoverableSessions.map((session) => (
        <section
          key={session.jobId}
          data-testid={`recovery-session-${session.jobId}`}
          className="studio-card rounded-xl border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-primary)]/35 bg-[var(--bg-surface)]/80 text-[var(--accent-text)]">
                <Archive size={17} />
              </div>
              <div>
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  {t('RECOVERY_INTERRUPTED_TITLE', locale)}
                </p>
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  {t('RECOVERY_INTERRUPTED_DESC', locale)}{' '}
                  <span className="font-mono-metrics inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)]">
                    {session.completedItems.length}/{session.totalCount}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="recovery-download-btn"
                disabled={isBusy}
                onClick={() => onRecoverSession(session)}
                aria-label={`${t('RECOVERY_DOWNLOAD_BTN', locale)} (${session.completedItems.length})`}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--cta-primary-bg)] px-4 text-xs font-semibold text-white transition hover:bg-[var(--cta-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Download size={14} />
                <span>
                  {t('RECOVERY_DOWNLOAD_BTN', locale)} ({session.completedItems.length})
                </span>
              </button>
              <button
                type="button"
                data-testid="recovery-discard-btn"
                disabled={isBusy}
                onClick={() => onDiscardSession(session.jobId)}
                aria-label={t('RECOVERY_DISCARD_BTN', locale)}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)]/60 hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 size={13} />
                <span>{t('RECOVERY_DISCARD_BTN', locale)}</span>
              </button>
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}
