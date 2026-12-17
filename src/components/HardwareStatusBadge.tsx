import { useEffect, useId, useRef, useState } from 'react';
import { t } from '../core/i18n';
import type {
  BatchErrorCode,
  ExecutionProvider,
  HardwareCapabilities,
  Locale,
  ModelDownloadProgress,
  ModelId,
  OpticalHealthReport,
} from '../core/types';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  Download,
  HardDrive,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from './Icons';

export interface HardwareDiagnosticsInfo {
  isIsolated: boolean;
  health: OpticalHealthReport | null;
  healthError: boolean;
  ortWasmBaseUrl: string;
  modelBaseUrlConfigured: boolean;
}

export interface HardwareStatusBadgeProps {
  capabilities: HardwareCapabilities | null;
  locale: Locale;
  selectedModel: ModelId;
  onSelectModel: (model: ModelId) => void;
  disabled?: boolean;
  variant?: 'card' | 'popover';
  downloadProgress?: ModelDownloadProgress | null;
  loadedModelId?: ModelId | null;
  activeProvider?: ExecutionProvider | null;
  lastModelLoadMs?: number | null;
  lastModelFromCache?: boolean;
  modelErrorCode?: BatchErrorCode | null;
  isLoadingModel?: boolean;
  onLoadModel?: () => void;
  onClearCache?: () => void;
  diagnostics?: HardwareDiagnosticsInfo;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function splitModelLabel(label: string): { title: string; spec: string | null } {
  const openIdx = label.indexOf('(');
  const closeIdx = label.lastIndexOf(')');
  if (openIdx > 0 && closeIdx > openIdx) {
    return {
      title: label.slice(0, openIdx).trim(),
      spec: label.slice(openIdx + 1, closeIdx).trim(),
    };
  }
  return { title: label, spec: null };
}

function getTierDescription(capabilities: HardwareCapabilities, locale: Locale): string {
  if (capabilities.tier === 'tier1_gpu_fast') {
    return t('TIER1_DESC', locale);
  }
  if (capabilities.tier === 'tier2_gpu_standard') {
    return capabilities.isMobile ? t('TIER2_DESC_MOBILE', locale) : t('TIER2_DESC_DESKTOP', locale);
  }
  return t('TIER3_DESC', locale);
}

function getModelStateText(
  locale: Locale,
  selectedModel: ModelId,
  loadedModelId: ModelId | null,
  lastModelFromCache: boolean,
  downloadProgress: ModelDownloadProgress | null,
  modelErrorCode: BatchErrorCode | null,
): string {
  if (modelErrorCode) return t(modelErrorCode, locale);
  if (downloadProgress?.stage === 'downloading') return t('MODEL_DOWNLOADING', locale);
  if (downloadProgress?.stage === 'retrying') return t('MODEL_RETRYING', locale);
  if (downloadProgress?.stage === 'verifying') return t('MODEL_VERIFYING', locale);
  if (loadedModelId === selectedModel) {
    return lastModelFromCache ? t('MODEL_CACHE_HIT', locale) : t('MODEL_READY', locale);
  }
  return t('MODEL_NOT_LOADED', locale);
}

export function HardwareStatusBadge({
  capabilities,
  locale,
  selectedModel,
  onSelectModel,
  disabled = false,
  variant = 'popover',
  downloadProgress = null,
  loadedModelId = null,
  activeProvider = null,
  lastModelLoadMs = null,
  lastModelFromCache = false,
  modelErrorCode = null,
  isLoadingModel = false,
  onLoadModel,
  onClearCache,
  diagnostics,
}: HardwareStatusBadgeProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const diagnosticsId = useId();

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (variant === 'card') {
    if (!capabilities) {
      return (
        <section data-testid="hardware-badge" className="studio-card rounded-xl p-5">
          <p className="font-mono-metrics flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <Loader2 size={14} className="animate-spin text-[var(--accent-primary)]" />
            {t('STATE_CHECKING', locale)}
          </p>
        </section>
      );
    }

    const tierColor =
      capabilities.tier === 'tier1_gpu_fast' ? 'var(--status-ok)' : 'var(--status-warn)';

    return (
      <section data-testid="hardware-badge" className="studio-card rounded-xl p-5">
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
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-3 py-1 text-xs font-medium text-[var(--status-warn)]"
              >
                <HardDrive size={12} />
                {t('INCOGNITO_BADGE', locale)}
              </span>
            )}

            <span className="font-mono-metrics text-xs text-[var(--text-secondary)]">
              max {capabilities.maxLongEdgePx}px · batch &le; {capabilities.recommendedBatchSize}
              {capabilities.hasShaderF16 ? ' · shader-f16' : ''}
            </span>
          </div>

          <fieldset
            className="flex items-center gap-2 border-0 p-0"
            aria-label={t('ENGINE_MODEL_LABEL', locale)}
          >
            <button
              type="button"
              disabled={disabled}
              onClick={() => onSelectModel('cpu-fallback')}
              aria-label={t('CPU_MODE_FAST', locale)}
              aria-pressed={selectedModel === 'cpu-fallback'}
              className="min-h-[36px] cursor-pointer rounded-lg border px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor:
                  selectedModel === 'cpu-fallback' ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                borderColor:
                  selectedModel === 'cpu-fallback'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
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
              aria-pressed={selectedModel === 'birefnet-lite'}
              className="min-h-[36px] cursor-pointer rounded-lg border px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor:
                  selectedModel === 'birefnet-lite' ? 'var(--accent-soft)' : 'var(--bg-elevated)',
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

        <p className="mt-3 text-xs text-[var(--text-secondary)]">
          {getTierDescription(capabilities, locale)}
        </p>
        {capabilities.isLowQuotaIncognito && (
          <p className="mt-1.5 text-xs text-[var(--status-warn)]">{t('INCOGNITO_DESC', locale)}</p>
        )}
      </section>
    );
  }

  // Header Popover Variant
  const tierColor = !capabilities
    ? 'var(--text-muted)'
    : modelErrorCode
      ? 'var(--status-error)'
      : isLoadingModel
        ? 'var(--accent-primary)'
        : capabilities.tier === 'tier1_gpu_fast'
          ? 'var(--status-ok)'
          : 'var(--status-warn)';

  const pillLabel = !capabilities
    ? t('STATE_CHECKING', locale)
    : modelErrorCode
      ? t('ENGINE_PILL_ERROR', locale)
      : isLoadingModel
        ? downloadProgress && downloadProgress.totalBytes > 0
          ? `${t('ENGINE_PILL_LOADING', locale)} ${downloadProgress.percent}%`
          : t('ENGINE_PILL_LOADING', locale)
        : capabilities.tier === 'tier1_gpu_fast'
          ? t('ENGINE_PILL_GPU_READY', locale)
          : capabilities.tier === 'tier2_gpu_standard'
            ? t('ENGINE_PILL_GPU_STANDARD', locale)
            : t('ENGINE_PILL_CPU_MODE', locale);

  const compactPillLabel = !capabilities
    ? '…'
    : modelErrorCode
      ? 'AI'
      : isLoadingModel
        ? downloadProgress && downloadProgress.totalBytes > 0
          ? `${downloadProgress.percent}%`
          : 'AI…'
        : capabilities.tier === 'tier3_cpu_fallback'
          ? 'CPU'
          : 'WebGPU';

  const modelReady = loadedModelId === selectedModel && !modelErrorCode;
  const progressPercent = modelReady
    ? 100
    : downloadProgress && downloadProgress.totalBytes > 0
      ? downloadProgress.percent
      : 0;

  const modelStatusText = getModelStateText(
    locale,
    selectedModel,
    loadedModelId,
    lastModelFromCache,
    downloadProgress,
    modelErrorCode,
  );

  return (
    <div
      ref={containerRef}
      data-testid="hardware-badge"
      className="relative flex items-center gap-2"
    >
      {capabilities?.isLowQuotaIncognito && (
        <span
          data-testid="incognito-pill"
          title={t('INCOGNITO_DESC', locale)}
          className="inline-flex min-h-[30px] max-w-[140px] items-center gap-1.5 truncate rounded-full border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-warn)] sm:max-w-none"
        >
          <HardDrive size={12} />
          <span className="truncate">{t('INCOGNITO_BADGE', locale)}</span>
        </span>
      )}

      <button
        type="button"
        data-testid="hardware-tier-pill"
        aria-label={`${t('ENGINE_PILL_LABEL', locale)}: ${capabilities ? t(capabilities.tier, locale) : t('STATE_CHECKING', locale)}`}
        aria-expanded={isOpen}
        aria-controls={popoverId}
        aria-haspopup="dialog"
        title={capabilities ? t(capabilities.tier, locale) : t('STATE_CHECKING', locale)}
        onClick={() => setIsOpen((prev) => !prev)}
        className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-hover)] sm:gap-2 sm:px-3"
        style={{
          borderColor: isOpen
            ? 'var(--accent-primary)'
            : modelErrorCode
              ? 'rgba(239, 68, 68, 0.45)'
              : 'var(--border-subtle)',
          backgroundColor: isOpen ? 'var(--bg-elevated)' : 'var(--bg-surface)',
        }}
      >
        {isLoadingModel ? (
          <Loader2 size={13} className="animate-spin text-[var(--accent-primary)]" />
        ) : modelErrorCode ? (
          <AlertCircle size={13} className="text-[var(--status-error)]" />
        ) : (
          <span
            className={`h-2 w-2 rounded-full ${!capabilities ? 'animate-studio-pulse' : ''}`}
            style={{ backgroundColor: tierColor }}
          />
        )}
        <span className="studio-tabular sm:hidden">{compactPillLabel}</span>
        <span className="studio-tabular hidden sm:inline">{pillLabel}</span>
        <ChevronDown
          size={14}
          className={`text-[var(--text-muted)] transition-transform duration-150 ${
            isOpen ? 'rotate-180 text-[var(--text-primary)]' : ''
          }`}
        />
      </button>

      {isOpen && (
        <div
          id={popoverId}
          role="dialog"
          aria-label={t('ENGINE_DRAWER_TITLE', locale)}
          className="animate-studio-scale-in fixed inset-x-3 top-16 z-50 rounded-2xl border border-[var(--border-strong)] bg-[#131720]/[0.98] p-4 text-left shadow-[var(--shadow-studio-lg)] backdrop-blur-2xl sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:w-[440px]"
        >
          {/* Drawer Header */}
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] pb-3">
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-primary)]">
                <Cpu size={16} />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  {t('ENGINE_DRAWER_TITLE', locale)}
                </h2>
                <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {t('ENGINE_DRAWER_SUBTITLE', locale)}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setIsOpen(false)}
              aria-label={t('ENGINE_CLOSE_LABEL', locale)}
              className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] transition hover:border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X size={16} />
            </button>
          </div>

          <div className="studio-scroll mt-3.5 max-h-[calc(100vh-140px)] space-y-3.5 overflow-y-auto pr-0.5">
            {/* Hardware Tier & Device Limits */}
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
              {!capabilities ? (
                <p className="font-mono-metrics flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <Loader2 size={14} className="animate-spin text-[var(--accent-primary)]" />
                  {t('STATE_CHECKING', locale)}
                </p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] font-semibold"
                      style={{
                        color:
                          capabilities.tier === 'tier1_gpu_fast'
                            ? 'var(--status-ok)'
                            : 'var(--status-warn)',
                      }}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{
                          backgroundColor:
                            capabilities.tier === 'tier1_gpu_fast'
                              ? 'var(--status-ok)'
                              : 'var(--status-warn)',
                        }}
                      />
                      {t(capabilities.tier, locale)}
                    </span>

                    <span
                      className="font-mono-metrics text-[11px] text-[var(--text-secondary)]"
                      title={t('ENGINE_CAPABILITIES_LIMITS', locale)}
                    >
                      &le;{capabilities.maxLongEdgePx}px · &le;{capabilities.recommendedBatchSize}
                      {capabilities.hasShaderF16 ? ' · fp16' : ''}
                    </span>
                  </div>

                  <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                    {getTierDescription(capabilities, locale)}
                  </p>

                  {capabilities.isLowQuotaIncognito && (
                    <div className="mt-2 flex items-start gap-2 rounded-lg border border-[var(--status-warn)]/35 bg-[var(--status-warn-soft)] px-2.5 py-2 text-[11px] text-[var(--status-warn)]">
                      <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                      <span>{t('INCOGNITO_DESC', locale)}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* AI Model Selection & OPFS Cache */}
            <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  {t('ENGINE_MODEL_LABEL', locale)}
                </span>
                {activeProvider && modelReady && (
                  <span className="font-mono-metrics rounded-md border border-[var(--status-ok)]/30 bg-[var(--status-ok-soft)] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[var(--status-ok)]">
                    {activeProvider}
                  </span>
                )}
              </div>

              <fieldset
                className="grid grid-cols-1 gap-2 border-0 p-0 sm:grid-cols-2"
                aria-label={t('ENGINE_MODEL_LABEL', locale)}
              >
                {(
                  [
                    ['birefnet-lite', 'CPU_MODE_SHARP'],
                    ['cpu-fallback', 'CPU_MODE_FAST'],
                  ] as const
                ).map(([modelId, labelKey]) => {
                  const active = selectedModel === modelId;
                  const fullLabel = t(labelKey, locale);
                  const { title, spec } = splitModelLabel(fullLabel);
                  return (
                    <button
                      key={modelId}
                      type="button"
                      disabled={disabled}
                      onClick={() => onSelectModel(modelId)}
                      aria-label={fullLabel}
                      aria-pressed={active}
                      className="flex min-h-[44px] cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition disabled:cursor-not-allowed disabled:opacity-50"
                      style={{
                        borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <span className="flex min-w-0 flex-col">
                        <span className="text-xs font-semibold leading-tight text-[var(--text-primary)]">
                          {title}
                        </span>
                        {spec && (
                          <span className="font-mono-metrics mt-0.5 whitespace-nowrap text-[10px] leading-tight text-[var(--text-secondary)]">
                            {spec}
                          </span>
                        )}
                      </span>
                      {active && (
                        <Check size={14} className="shrink-0 text-[var(--accent-primary)]" />
                      )}
                    </button>
                  );
                })}
              </fieldset>

              {/* Cache Status + Progress */}
              <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5">
                <div className="flex items-start justify-between gap-2 text-[11px]">
                  <span className="shrink-0 text-[var(--text-muted)]">
                    {t('ENGINE_MODEL_STATUS_LABEL', locale)}
                  </span>
                  <span
                    data-testid="model-state-text"
                    className="text-right font-medium"
                    style={{
                      color: modelErrorCode
                        ? 'var(--status-error)'
                        : modelReady
                          ? 'var(--status-ok)'
                          : 'var(--text-secondary)',
                    }}
                  >
                    {modelStatusText}
                  </span>
                </div>

                {((downloadProgress && downloadProgress.totalBytes > 0) ||
                  (lastModelLoadMs !== null && loadedModelId === selectedModel)) && (
                  <div className="font-mono-metrics flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>
                      {downloadProgress && downloadProgress.totalBytes > 0
                        ? `${formatMiB(downloadProgress.loadedBytes)} / ${formatMiB(downloadProgress.totalBytes)} (${downloadProgress.percent}%)`
                        : ''}
                    </span>
                    {lastModelLoadMs !== null && loadedModelId === selectedModel && (
                      <span>
                        {lastModelLoadMs}ms{activeProvider ? ` · ${activeProvider}` : ''}
                      </span>
                    )}
                  </div>
                )}

                <div className="h-1.5 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                  <div
                    className={`h-full rounded-full transition-all duration-150 ${
                      isLoadingModel ? 'studio-shimmer' : ''
                    }`}
                    style={{
                      width: `${progressPercent}%`,
                      backgroundColor: modelErrorCode
                        ? 'var(--status-error)'
                        : modelReady
                          ? 'var(--status-ok)'
                          : 'var(--accent-primary)',
                    }}
                  />
                </div>

                <p className="text-[11px] leading-snug text-[var(--text-muted)]">
                  {t('ENGINE_MODEL_LAZY_NOTE', locale)}
                </p>

                {(onLoadModel || onClearCache) && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {onLoadModel && (
                      <button
                        type="button"
                        data-testid="load-model-btn"
                        disabled={disabled || isLoadingModel || !capabilities}
                        onClick={onLoadModel}
                        aria-label={
                          loadedModelId === selectedModel
                            ? t('MODEL_RELOAD_BTN', locale)
                            : t('ENGINE_PRELOAD_BTN', locale)
                        }
                        className="inline-flex min-h-[36px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--accent-primary)]/45 bg-[var(--accent-soft)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-primary)]/25 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {loadedModelId === selectedModel ? (
                          <RefreshCw size={13} />
                        ) : (
                          <Download size={13} />
                        )}
                        {loadedModelId === selectedModel
                          ? t('MODEL_RELOAD_BTN', locale)
                          : t('ENGINE_PRELOAD_BTN', locale)}
                      </button>
                    )}

                    {onClearCache && (
                      <button
                        type="button"
                        data-testid="clear-cache-btn"
                        disabled={disabled || isLoadingModel}
                        onClick={onClearCache}
                        aria-label={t('MODEL_CLEAR_CACHE_BTN', locale)}
                        className="inline-flex min-h-[36px] cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)]/60 hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Trash2 size={13} />
                        {t('MODEL_CLEAR_CACHE_BTN', locale)}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Collapsible Runtime Diagnostics Accordion */}
            {diagnostics && (
              <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70">
                <button
                  type="button"
                  data-testid="diagnostics-toggle-btn"
                  aria-expanded={showDiagnostics}
                  aria-controls={diagnosticsId}
                  aria-label={t('ENGINE_DIAGNOSTICS_TOGGLE', locale)}
                  onClick={() => setShowDiagnostics((prev) => !prev)}
                  className="flex min-h-[40px] w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <SlidersHorizontal size={14} className="text-[var(--text-muted)]" />
                    {t('ENGINE_DIAGNOSTICS_TOGGLE', locale)}
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span className="font-mono-metrics text-[10px] text-[var(--text-muted)]">
                      ORT: {diagnostics.ortWasmBaseUrl}
                    </span>
                    <ChevronDown
                      size={14}
                      className={`text-[var(--text-muted)] transition-transform duration-150 ${
                        showDiagnostics ? 'rotate-180' : ''
                      }`}
                    />
                  </span>
                </button>

                {showDiagnostics && (
                  <div
                    id={diagnosticsId}
                    className="border-t border-[var(--border-hairline)] p-3 pt-2.5"
                  >
                    <dl className="grid grid-cols-2 gap-2">
                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 p-2.5">
                        <dt className="text-[10px] text-[var(--text-muted)]">
                          {t('LABEL_ISOLATION', locale)}
                        </dt>
                        <dd
                          data-testid="isolation-status"
                          className="font-mono-metrics mt-1 text-xs font-semibold"
                          style={{
                            color: diagnostics.isIsolated
                              ? 'var(--status-ok)'
                              : 'var(--status-warn)',
                          }}
                        >
                          {diagnostics.isIsolated
                            ? t('STATE_ENABLED', locale)
                            : t('STATE_DISABLED', locale)}
                        </dd>
                      </div>

                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 p-2.5">
                        <dt className="text-[10px] text-[var(--text-muted)]">
                          {t('LABEL_WASM_CORE', locale)}
                        </dt>
                        <dd
                          data-testid="wasm-status"
                          className="font-mono-metrics mt-1 text-xs font-semibold"
                          style={{
                            color: diagnostics.healthError
                              ? 'var(--status-error)'
                              : diagnostics.health
                                ? 'var(--status-ok)'
                                : 'var(--text-secondary)',
                          }}
                        >
                          {diagnostics.healthError
                            ? t('STATE_FAILED', locale)
                            : diagnostics.health
                              ? `v${diagnostics.health.coreVersion} · ${diagnostics.health.simd128Enabled ? 'simd128' : 'scalar'}`
                              : t('STATE_CHECKING', locale)}
                        </dd>
                      </div>

                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 p-2.5">
                        <dt className="text-[10px] text-[var(--text-muted)]">
                          {t('LABEL_ENCODERS', locale)}
                        </dt>
                        <dd
                          data-testid="encoder-status"
                          className="font-mono-metrics mt-1 text-xs font-semibold"
                          style={{
                            color:
                              diagnostics.health?.pngEncoderOk && diagnostics.health?.jpgEncoderOk
                                ? 'var(--status-ok)'
                                : diagnostics.healthError
                                  ? 'var(--status-error)'
                                  : 'var(--text-secondary)',
                          }}
                        >
                          {diagnostics.healthError
                            ? t('STATE_FAILED', locale)
                            : diagnostics.health
                              ? `PNG:${diagnostics.health.pngEncoderOk ? 'OK' : 'FAIL'} · JPG:${diagnostics.health.jpgEncoderOk ? 'OK' : 'FAIL'}`
                              : t('STATE_CHECKING', locale)}
                        </dd>
                      </div>

                      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 p-2.5">
                        <dt className="text-[10px] text-[var(--text-muted)]">
                          {t('LABEL_MODEL_CDN', locale)}
                        </dt>
                        <dd
                          data-testid="model-cdn-status"
                          className="font-mono-metrics mt-1 truncate text-xs font-semibold"
                          style={{
                            color: diagnostics.modelBaseUrlConfigured
                              ? 'var(--status-ok)'
                              : 'var(--status-warn)',
                          }}
                        >
                          {diagnostics.modelBaseUrlConfigured
                            ? t('STATE_CONFIGURED', locale)
                            : t('STATE_UNCONFIGURED', locale)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
