import { t } from '../core/i18n';
import type { HardwareCapabilities, Locale, ModelId } from '../core/types';

export interface HardwareStatusBadgeProps {
  capabilities: HardwareCapabilities | null;
  locale: Locale;
  selectedModel: ModelId;
  onSelectModel: (model: ModelId) => void;
  disabled?: boolean;
}

export function HardwareStatusBadge({
  capabilities,
  locale,
  selectedModel,
  onSelectModel,
  disabled = false,
}: HardwareStatusBadgeProps) {
  if (!capabilities) {
    return (
      <section
        data-testid="hardware-badge"
        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
      >
        <p className="font-mono-metrics text-xs text-[var(--text-secondary)]">
          {t('STATE_CHECKING', locale)}
        </p>
      </section>
    );
  }

  const tierColor =
    capabilities.tier === 'tier1_gpu_fast' ? 'var(--status-ok)' : 'var(--status-warn)';

  const description =
    capabilities.tier === 'tier1_gpu_fast'
      ? t('TIER1_DESC', locale)
      : capabilities.tier === 'tier2_gpu_standard'
        ? capabilities.isMobile
          ? t('TIER2_DESC_MOBILE', locale)
          : t('TIER2_DESC_DESKTOP', locale)
        : t('TIER3_DESC', locale);

  return (
    <section
      data-testid="hardware-badge"
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            data-testid="hardware-tier-pill"
            className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs font-semibold"
            style={{ color: tierColor }}
          >
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: tierColor }} />
            {t(capabilities.tier, locale)}
          </span>

          {capabilities.isLowQuotaIncognito && (
            <span
              data-testid="incognito-pill"
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-3 py-1 text-xs font-medium text-[var(--status-warn)]"
            >
              {t('INCOGNITO_BADGE', locale)}
            </span>
          )}

          <span className="font-mono-metrics text-xs text-[var(--text-secondary)]">
            max {capabilities.maxLongEdgePx}px · batch &le; {capabilities.recommendedBatchSize}
            {capabilities.hasShaderF16 ? ' · shader-f16' : ''}
          </span>
        </div>

        <fieldset className="flex items-center gap-2 border-0 p-0" aria-label="AI model mode">
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelectModel('cpu-fallback')}
            aria-label={t('CPU_MODE_FAST', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor:
                selectedModel === 'cpu-fallback' ? 'var(--accent-primary)' : 'var(--bg-elevated)',
              borderColor:
                selectedModel === 'cpu-fallback' ? 'var(--accent-primary)' : 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            {t('CPU_MODE_FAST', locale)}
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelectModel('birefnet-lite')}
            aria-label={t('CPU_MODE_SHARP', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              backgroundColor:
                selectedModel === 'birefnet-lite' ? 'var(--accent-primary)' : 'var(--bg-elevated)',
              borderColor:
                selectedModel === 'birefnet-lite'
                  ? 'var(--accent-primary)'
                  : 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            {t('CPU_MODE_SHARP', locale)}
          </button>
        </fieldset>
      </div>

      <p className="mt-3 text-xs text-[var(--text-secondary)]">{description}</p>
      {capabilities.isLowQuotaIncognito && (
        <p className="mt-1.5 text-xs text-[var(--status-warn)]">{t('INCOGNITO_DESC', locale)}</p>
      )}
    </section>
  );
}
