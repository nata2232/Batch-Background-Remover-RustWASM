import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { HardwareStatusBadge } from './components/HardwareStatusBadge';
import { probeHardware } from './core/hardwareProbe';
import { detectInitialLocale, persistLocale, t } from './core/i18n';
import { InferenceBridge, InferenceWorkerError } from './core/inferenceBridge';
import { getRuntimeAssetConfig } from './core/modelConfig';
import { clearCachedModels, loadModelWithResume, ModelManagerError } from './core/modelManager';
import { checkOpticalWorkerHealth } from './core/opticalBridge';
import type {
  BatchErrorCode,
  ExecutionProvider,
  HardwareCapabilities,
  Locale,
  ModelDownloadProgress,
  ModelId,
  OpticalHealthReport,
  WorkerStatusCode,
} from './core/types';

interface M1SegmentSummary {
  filename: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  elapsedMs: number;
  activeProvider: ExecutionProvider;
  pass2Applied: boolean;
  pass2IoU: number | null;
  hadExistingAlpha: boolean;
  warnings: BatchErrorCode[];
}

const PREVIEW_MAX_PX = 256;

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function renderMaskPreview(
  canvas: HTMLCanvasElement,
  mask: Float32Array,
  maskW: number,
  maskH: number,
  aspectW: number,
  aspectH: number,
): void {
  const scale = Math.min(
    PREVIEW_MAX_PX / Math.max(1, aspectW),
    PREVIEW_MAX_PX / Math.max(1, aspectH),
  );
  const outW = Math.max(1, Math.round(aspectW * scale));
  const outH = Math.max(1, Math.round(aspectH * scale));
  canvas.width = outW;
  canvas.height = outH;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const img = ctx.createImageData(outW, outH);
  const dst = img.data;
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(maskH - 1, Math.floor((y / outH) * maskH));
    const srcRow = sy * maskW;
    const dstRow = y * outW;
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(maskW - 1, Math.floor((x / outW) * maskW));
      const v = Math.max(0, Math.min(255, Math.round((mask[srcRow + sx] ?? 0) * 255)));
      const idx = (dstRow + x) * 4;
      dst[idx] = v;
      dst[idx + 1] = v;
      dst[idx + 2] = v;
      dst[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectInitialLocale());
  const [health, setHealth] = useState<OpticalHealthReport | null>(null);
  const [healthError, setHealthError] = useState<boolean>(false);
  const [capabilities, setCapabilities] = useState<HardwareCapabilities | null>(null);
  const [selectedModel, setSelectedModel] = useState<ModelId>('birefnet-lite');

  const [downloadProgress, setDownloadProgress] = useState<ModelDownloadProgress | null>(null);
  const [loadedModelId, setLoadedModelId] = useState<ModelId | null>(null);
  const [activeProvider, setActiveProvider] = useState<ExecutionProvider | null>(null);
  const [lastModelLoadMs, setLastModelLoadMs] = useState<number | null>(null);
  const [lastModelFromCache, setLastModelFromCache] = useState<boolean>(false);
  const [modelErrorCode, setModelErrorCode] = useState<BatchErrorCode | null>(null);
  const [isLoadingModel, setIsLoadingModel] = useState<boolean>(false);

  const [enablePass2, setEnablePass2] = useState<boolean>(true);
  const [preserveExistingAlpha, setPreserveExistingAlpha] = useState<boolean>(true);
  const [workerStatus, setWorkerStatus] = useState<WorkerStatusCode>('IDLE');
  const [isSegmenting, setIsSegmenting] = useState<boolean>(false);
  const [segmentErrorCode, setSegmentErrorCode] = useState<BatchErrorCode | null>(null);
  const [segmentSummary, setSegmentSummary] = useState<M1SegmentSummary | null>(null);
  const [deviceLost, setDeviceLost] = useState<boolean>(false);

  const bridgeRef = useRef<InferenceBridge | null>(null);
  const sourceFilesRef = useRef<Map<string, File>>(new Map());
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const assetConfig = getRuntimeAssetConfig();
  const isIsolated = Boolean(globalThis.crossOriginIsolated);

  useEffect(() => {
    let active = true;
    const bridge = new InferenceBridge();
    bridge.setOnDeviceLost(() => {
      if (active) setDeviceLost(true);
    });
    bridgeRef.current = bridge;

    checkOpticalWorkerHealth()
      .then((report) => {
        if (active) setHealth(report);
      })
      .catch(() => {
        if (active) setHealthError(true);
      });

    probeHardware()
      .then((caps) => {
        if (!active) return;
        setCapabilities(caps);
        setSelectedModel(caps.defaultModel);
      })
      .catch(() => {
        // Ignore probe failures; badge stays in checking state
      });

    return () => {
      active = false;
      bridge.terminate();
      bridgeRef.current = null;
    };
  }, []);

  const handleToggleLocale = () => {
    const next: Locale = locale === 'en' ? 'vi' : 'en';
    setLocale(next);
    persistLocale(next);
  };

  const handleSelectModel = (model: ModelId) => {
    setSelectedModel(model);
    if (loadedModelId !== model) {
      setLoadedModelId(null);
      setActiveProvider(null);
    }
  };

  const ensureModelLoaded = async (targetModel: ModelId): Promise<boolean> => {
    if (loadedModelId === targetModel && activeProvider) {
      return true;
    }
    const bridge = bridgeRef.current;
    if (!bridge || !capabilities) return false;

    const asset = targetModel === 'birefnet-lite' ? assetConfig.birefnet : assetConfig.cpuFallback;
    setIsLoadingModel(true);
    setModelErrorCode(null);
    setDeviceLost(false);

    try {
      const loaded = await loadModelWithResume(asset, {
        useOpfsCache: !capabilities.isLowQuotaIncognito,
        onProgress: (p) => setDownloadProgress(p),
      });

      const sessionInfo = await bridge.initModel({
        modelId: targetModel,
        modelBytes: loaded.bytes,
        ortWasmBaseUrl: assetConfig.ortWasmBaseUrl,
        preferredProvider: capabilities.preferredProvider,
        crossOriginIsolated: capabilities.crossOriginIsolated,
        threads: capabilities.hardwareConcurrency,
        onStatus: (code) => setWorkerStatus(code),
      });

      setLoadedModelId(sessionInfo.modelId);
      setActiveProvider(sessionInfo.activeProvider);
      setLastModelLoadMs(Math.round(loaded.elapsedMs));
      setLastModelFromCache(loaded.fromCache);
      return true;
    } catch (err) {
      const code: BatchErrorCode =
        err instanceof ModelManagerError || err instanceof InferenceWorkerError
          ? err.code
          : 'MODEL_DOWNLOAD_FAILED';
      setModelErrorCode(code);
      return false;
    } finally {
      setIsLoadingModel(false);
    }
  };

  const handleClearCache = async () => {
    await clearCachedModels();
    setLoadedModelId(null);
    setActiveProvider(null);
    setDownloadProgress(null);
    setLastModelLoadMs(null);
    setLastModelFromCache(false);
    setModelErrorCode(null);
  };

  const handleTestFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !capabilities || !bridgeRef.current) return;

    const itemId = `m1_${Date.now()}`;
    sourceFilesRef.current.set(itemId, file);
    setSegmentErrorCode(null);
    setSegmentSummary(null);
    setIsSegmenting(true);

    try {
      const ready = await ensureModelLoaded(selectedModel);
      if (!ready) return;

      const result = await bridgeRef.current.segmentImage({
        itemId,
        file,
        maxLongEdgePx: capabilities.maxLongEdgePx,
        preserveExistingAlpha,
        enablePass2,
        onStatus: (code) => setWorkerStatus(code),
      });

      setActiveProvider(result.activeProvider);
      setSegmentSummary({
        filename: file.name,
        originalWidth: result.originalWidth,
        originalHeight: result.originalHeight,
        width: result.width,
        height: result.height,
        elapsedMs: Math.round(result.elapsedMs),
        activeProvider: result.activeProvider,
        pass2Applied: result.pass2Applied,
        pass2IoU: result.pass2IoU,
        hadExistingAlpha: result.hadExistingAlpha,
        warnings: result.warnings,
      });

      if (maskCanvasRef.current) {
        renderMaskPreview(
          maskCanvasRef.current,
          new Float32Array(result.maskBuffer),
          result.maskWidth,
          result.maskHeight,
          result.width,
          result.height,
        );
      }
    } catch (err) {
      const code: BatchErrorCode =
        err instanceof InferenceWorkerError ? err.code : 'INFERENCE_FAILED';
      setSegmentErrorCode(code);
      setWorkerStatus('IDLE');
    } finally {
      setIsSegmenting(false);
    }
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

      <main className="mx-auto flex max-w-5xl flex-col gap-6 px-6 py-8">
        {deviceLost && (
          <div
            role="alert"
            className="rounded-xl border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 px-4 py-3 text-xs font-medium text-[var(--status-error)]"
          >
            {t('WEBGPU_DEVICE_LOST', locale)}
          </div>
        )}

        <HardwareStatusBadge
          capabilities={capabilities}
          locale={locale}
          selectedModel={selectedModel}
          onSelectModel={handleSelectModel}
          disabled={isLoadingModel || isSegmenting}
        />

        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              {t('MODEL_SECTION_TITLE', locale)}
            </h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                data-testid="load-model-btn"
                disabled={isLoadingModel || isSegmenting || !capabilities}
                onClick={() => void ensureModelLoaded(selectedModel)}
                aria-label={t('MODEL_LOAD_BTN', locale)}
                className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {loadedModelId === selectedModel
                  ? t('MODEL_RELOAD_BTN', locale)
                  : t('MODEL_LOAD_BTN', locale)}
              </button>
              <button
                type="button"
                data-testid="clear-cache-btn"
                disabled={isLoadingModel || isSegmenting}
                onClick={() => void handleClearCache()}
                aria-label={t('MODEL_CLEAR_CACHE_BTN', locale)}
                className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('MODEL_CLEAR_CACHE_BTN', locale)}
              </button>
            </div>
          </div>

          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span data-testid="model-state-text" className="text-[var(--text-secondary)]">
                {modelErrorCode
                  ? t(modelErrorCode, locale)
                  : downloadProgress?.stage === 'downloading'
                    ? t('MODEL_DOWNLOADING', locale)
                    : downloadProgress?.stage === 'retrying'
                      ? t('MODEL_RETRYING', locale)
                      : downloadProgress?.stage === 'verifying'
                        ? t('MODEL_VERIFYING', locale)
                        : loadedModelId === selectedModel
                          ? lastModelFromCache
                            ? t('MODEL_CACHE_HIT', locale)
                            : t('MODEL_READY', locale)
                          : t('MODEL_NOT_LOADED', locale)}
              </span>

              <span className="font-mono-metrics text-[var(--text-secondary)]">
                {downloadProgress && downloadProgress.totalBytes > 0
                  ? `${formatMiB(downloadProgress.loadedBytes)} / ${formatMiB(downloadProgress.totalBytes)} (${downloadProgress.percent}%)`
                  : ''}
                {lastModelLoadMs !== null && loadedModelId === selectedModel
                  ? ` · ${lastModelLoadMs}ms · ${activeProvider ?? ''}`
                  : ''}
              </span>
            </div>

            <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
              <div
                className="h-full transition-all duration-150"
                style={{
                  width: `${downloadProgress?.percent ?? 0}%`,
                  backgroundColor: modelErrorCode
                    ? 'var(--status-error)'
                    : loadedModelId === selectedModel
                      ? 'var(--status-ok)'
                      : 'var(--accent-primary)',
                }}
              />
            </div>
          </div>
        </section>

        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
            <div>
              <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                {t('INFERENCE_SECTION_TITLE', locale)}
              </h2>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                {t('INFERENCE_DROP_HINT', locale)}
              </p>
            </div>
            <span
              data-testid="worker-status-text"
              className="font-mono-metrics rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
            >
              {t(workerStatus, locale)}
            </span>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-4">
            <label className="inline-flex min-h-[36px] cursor-pointer items-center rounded-md border border-[var(--accent-primary)] bg-[var(--accent-primary)]/15 px-4 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--accent-primary)]/25">
              <input
                data-testid="m1-file-input"
                type="file"
                accept="image/*,.heic,.heif,.svg"
                disabled={isLoadingModel || isSegmenting || !capabilities}
                onChange={(e) => void handleTestFileChange(e)}
                className="sr-only"
              />
              {t('INFERENCE_PICK_IMAGE', locale)}
            </label>

            <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={enablePass2}
                onChange={(e) => setEnablePass2(e.target.checked)}
              />
              {t('INFERENCE_PASS2_LABEL', locale)}
            </label>

            <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={preserveExistingAlpha}
                onChange={(e) => setPreserveExistingAlpha(e.target.checked)}
              />
              {t('INFERENCE_ALPHA_LABEL', locale)}
            </label>
          </div>

          {segmentErrorCode && (
            <div
              data-testid="segment-error"
              role="alert"
              className="mt-4 rounded-lg border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 px-4 py-3 text-xs font-medium text-[var(--status-error)]"
            >
              {t(segmentErrorCode, locale)}
            </div>
          )}

          <div
            className="mt-5 grid gap-5 sm:grid-cols-[264px_1fr]"
            style={{ display: segmentSummary ? 'grid' : 'none' }}
          >
            <div className="flex items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2">
              <canvas
                ref={maskCanvasRef}
                data-testid="mask-preview-canvas"
                className="max-h-[256px] max-w-[256px] rounded"
              />
            </div>

            {segmentSummary && (
              <div className="space-y-3">
                <p className="font-mono-metrics text-xs text-[var(--text-primary)]">
                  {segmentSummary.filename} ({segmentSummary.originalWidth}×
                  {segmentSummary.originalHeight}
                  {segmentSummary.width !== segmentSummary.originalWidth
                    ? ` -> ${segmentSummary.width}×${segmentSummary.height}`
                    : ''}
                  )
                </p>

                <dl className="grid grid-cols-3 gap-3">
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('INFERENCE_METRICS_TIME', locale)}
                    </dt>
                    <dd
                      data-testid="inference-elapsed"
                      className="font-mono-metrics mt-1 text-sm font-semibold text-[var(--status-ok)]"
                    >
                      {segmentSummary.elapsedMs}ms
                    </dd>
                  </div>

                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('INFERENCE_METRICS_PROVIDER', locale)}
                    </dt>
                    <dd
                      data-testid="inference-provider"
                      className="font-mono-metrics mt-1 text-sm font-semibold uppercase text-[var(--text-primary)]"
                    >
                      {segmentSummary.activeProvider}
                    </dd>
                  </div>

                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('INFERENCE_METRICS_PASS2', locale)}
                    </dt>
                    <dd
                      data-testid="inference-pass2"
                      className="font-mono-metrics mt-1 text-xs font-semibold text-[var(--text-primary)]"
                    >
                      {segmentSummary.pass2Applied
                        ? `${t('INFERENCE_PASS2_APPLIED', locale)} (IoU ${segmentSummary.pass2IoU?.toFixed(2) ?? ''})`
                        : t('INFERENCE_PASS2_SKIPPED', locale)}
                    </dd>
                  </div>
                </dl>

                {segmentSummary.warnings.length > 0 && (
                  <div
                    data-testid="inference-warnings"
                    className="rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 p-3"
                  >
                    <p className="text-[11px] font-semibold uppercase text-[var(--status-warn)]">
                      {t('INFERENCE_WARNINGS_TITLE', locale)}
                    </p>
                    <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-[var(--status-warn)]">
                      {segmentSummary.warnings.map((code) => (
                        <li key={code}>{t(code, locale)}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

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
