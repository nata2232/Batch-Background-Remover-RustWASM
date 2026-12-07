import { useEffect, useState } from 'react';
import { detectInitialLocale, persistLocale, t } from './core/i18n';
import { getRuntimeAssetConfig } from './core/modelConfig';
import { checkOpticalWorkerHealth } from './core/opticalBridge';
import type { Locale, OpticalHealthReport } from './core/types';

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectInitialLocale());
  const [health, setHealth] = useState<OpticalHealthReport | null>(null);
  const [healthError, setHealthError] = useState<boolean>(false);

  const assetConfig = getRuntimeAssetConfig();
  const isIsolated = Boolean(globalThis.crossOriginIsolated);

  useEffect(() => {
    let active = true;
    checkOpticalWorkerHealth()
      .then((report) => {
        if (active) {
          setHealth(report);
        }
      })
      .catch(() => {
        if (active) {
          setHealthError(true);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleLocale = () => {
    const next: Locale = locale === 'en' ? 'vi' : 'en';
    setLocale(next);
    persistLocale(next);
  };

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <header className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-4">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">{t('APP_TITLE', locale)}</h1>
            <p className="text-xs text-[var(--text-secondary)]">{t('APP_SUBTITLE', locale)}</p>
          </div>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs font-medium text-[var(--status-ok)]">
              <span className="h-2 w-2 rounded-full bg-[var(--status-ok)]" />
              {t('PRIVACY_BADGE', locale)}
            </span>
            <button
              type="button"
              onClick={handleToggleLocale}
              aria-label={t('LANG_TOGGLE_LABEL', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)]"
            >
              {locale === 'en' ? 'EN / VI' : 'VI / EN'}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-10">
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {t('SECTION_RUNTIME_TITLE', locale)}
            </h2>
            <span className="font-mono-metrics text-xs text-[var(--text-secondary)]">
              ORT: {assetConfig.ortWasmBaseUrl}
            </span>
          </div>

          <dl className="mt-5 grid gap-4 sm:grid-cols-2">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
              <dt className="text-xs text-[var(--text-secondary)]">
                {t('LABEL_ISOLATION', locale)}
              </dt>
              <dd
                data-testid="isolation-status"
                className="font-mono-metrics mt-1.5 text-sm font-semibold"
                style={{ color: isIsolated ? 'var(--status-ok)' : 'var(--status-warn)' }}
              >
                {isIsolated ? t('STATE_ENABLED', locale) : t('STATE_DISABLED', locale)}
              </dd>
            </div>

            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
              <dt className="text-xs text-[var(--text-secondary)]">
                {t('LABEL_WASM_CORE', locale)}
              </dt>
              <dd
                data-testid="wasm-status"
                className="font-mono-metrics mt-1.5 text-sm font-semibold"
                style={{
                  color: healthError
                    ? 'var(--status-error)'
                    : health
                      ? 'var(--status-ok)'
                      : 'var(--text-secondary)',
                }}
              >
                {healthError
                  ? t('STATE_FAILED', locale)
                  : health
                    ? `v${health.coreVersion} · ${health.simd128Enabled ? 'simd128' : 'scalar'}`
                    : t('STATE_CHECKING', locale)}
              </dd>
            </div>

            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
              <dt className="text-xs text-[var(--text-secondary)]">
                {t('LABEL_ENCODERS', locale)}
              </dt>
              <dd
                data-testid="encoder-status"
                className="font-mono-metrics mt-1.5 text-sm font-semibold"
                style={{
                  color:
                    health?.pngEncoderOk && health?.jpgEncoderOk
                      ? 'var(--status-ok)'
                      : healthError
                        ? 'var(--status-error)'
                        : 'var(--text-secondary)',
                }}
              >
                {healthError
                  ? t('STATE_FAILED', locale)
                  : health
                    ? `PNG:${health.pngEncoderOk ? 'OK' : 'FAIL'} · JPG:${health.jpgEncoderOk ? 'OK' : 'FAIL'}`
                    : t('STATE_CHECKING', locale)}
              </dd>
            </div>

            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
              <dt className="text-xs text-[var(--text-secondary)]">
                {t('LABEL_MODEL_CDN', locale)}
              </dt>
              <dd
                data-testid="model-cdn-status"
                className="font-mono-metrics mt-1.5 truncate text-sm font-semibold"
                style={{
                  color: assetConfig.modelBaseUrl ? 'var(--status-ok)' : 'var(--status-warn)',
                }}
              >
                {assetConfig.modelBaseUrl
                  ? t('STATE_CONFIGURED', locale)
                  : t('STATE_UNCONFIGURED', locale)}
              </dd>
            </div>
          </dl>

          <p className="mt-6 text-xs text-[var(--text-secondary)]">{t('M0_STATUS_NOTE', locale)}</p>
        </section>
      </main>
    </div>
  );
}
export default App;
