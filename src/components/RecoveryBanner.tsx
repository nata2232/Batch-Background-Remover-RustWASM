import { t } from '../core/i18n';
import type { Locale, RecoverableBatchSession } from '../core/types';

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
    <div className="flex flex-col gap-3">
      {deviceLost && (
        <section
          data-testid="device-lost-banner"
          role="alert"
          className="rounded-xl border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-[var(--status-error)]">
                {t('DEVICE_LOST_TITLE', locale)}
              </p>
              <p className="font-mono-metrics mt-1 text-xs text-[var(--text-secondary)]">
                {completedCountOnDeviceLost > 0
                  ? `${completedCountOnDeviceLost} ${t('DEVICE_LOST_COMPLETED_LABEL', locale)}`
                  : t('WEBGPU_DEVICE_LOST', locale)}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {completedCountOnDeviceLost > 0 && (
                <button
                  type="button"
                  data-testid="device-lost-download-btn"
                  disabled={isBusy}
                  onClick={onDownloadDeviceLostCompleted}
                  aria-label={t('DEVICE_LOST_DOWNLOAD_BTN', locale)}
                  className="min-h-[36px] cursor-pointer rounded-md border border-[var(--status-error)]/50 bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--status-error)] disabled:opacity-50"
                >
                  {t('DEVICE_LOST_DOWNLOAD_BTN', locale)} ({completedCountOnDeviceLost})
                </button>
              )}
              <button
                type="button"
                data-testid="device-lost-reinit-btn"
                disabled={isBusy}
                onClick={onReinitGpuAndResume}
                aria-label={t('DEVICE_LOST_REINIT_BTN', locale)}
                className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {t('DEVICE_LOST_REINIT_BTN', locale)}
              </button>
            </div>
          </div>
        </section>
      )}

      {incognitoPausedCount > 0 && (
        <section
          data-testid="incognito-chunk-banner"
          role="alert"
          className="rounded-xl border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-[var(--status-warn)]">
                {t('INCOGNITO_CHUNK_TITLE', locale)}
              </p>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                {t('INCOGNITO_CHUNK_DESC', locale)}
              </p>
            </div>
            <button
              type="button"
              data-testid="incognito-chunk-cta"
              disabled={isBusy}
              onClick={onDownloadIncognitoChunk}
              aria-label={t('INCOGNITO_CHUNK_CTA', locale)}
              className="min-h-[36px] cursor-pointer rounded-md bg-[var(--status-warn)] px-4 text-xs font-semibold text-[#0B0D12] transition hover:opacity-90 disabled:opacity-50"
            >
              {t('INCOGNITO_CHUNK_CTA', locale)} ({incognitoPausedCount})
            </button>
          </div>
        </section>
      )}

      {quotaExceededMidBatch && incognitoPausedCount === 0 && (
        <div
          data-testid="quota-fallback-banner"
          role="status"
          className="rounded-xl border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-4 py-3 text-xs font-medium text-[var(--status-warn)]"
        >
          {t('BATCH_QUOTA_FALLBACK_NOTICE', locale)}
        </div>
      )}

      {recoverableSessions.map((session) => (
        <section
          key={session.jobId}
          data-testid={`recovery-session-${session.jobId}`}
          className="rounded-xl border border-[var(--accent-primary)]/40 bg-[var(--accent-primary)]/10 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                {t('RECOVERY_INTERRUPTED_TITLE', locale)}
              </p>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                {t('RECOVERY_INTERRUPTED_DESC', locale)}{' '}
                <span className="font-mono-metrics text-[var(--text-primary)]">
                  ({session.completedItems.length}/{session.totalCount})
                </span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="recovery-download-btn"
                disabled={isBusy}
                onClick={() => onRecoverSession(session)}
                aria-label={t('RECOVERY_DOWNLOAD_BTN', locale)}
                className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {t('RECOVERY_DOWNLOAD_BTN', locale)} ({session.completedItems.length})
              </button>
              <button
                type="button"
                data-testid="recovery-discard-btn"
                disabled={isBusy}
                onClick={() => onDiscardSession(session.jobId)}
                aria-label={t('RECOVERY_DISCARD_BTN', locale)}
                className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {t('RECOVERY_DISCARD_BTN', locale)}
              </button>
            </div>
          </div>
        </section>
      ))}
    </div>
  );
}
