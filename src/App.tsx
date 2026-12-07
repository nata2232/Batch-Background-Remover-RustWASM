import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { HardwareStatusBadge } from './components/HardwareStatusBadge';
import { probeHardware } from './core/hardwareProbe';
import { detectInitialLocale, persistLocale, t } from './core/i18n';
import { InferenceBridge, InferenceWorkerError } from './core/inferenceBridge';
import { getRuntimeAssetConfig } from './core/modelConfig';
import { clearCachedModels, loadModelWithResume, ModelManagerError } from './core/modelManager';
import { OpticalBridge, OpticalWorkerError } from './core/opticalBridge';
import type {
  BatchErrorCode,
  CleanAlphaBBox,
  ExecutionProvider,
  ExportPreset,
  HardwareCapabilities,
  InspectBackdrop,
  Locale,
  ModelDownloadProgress,
  ModelId,
  OpticalHealthReport,
  WorkerStatusCode,
} from './core/types';

interface M2CutoutSummary {
  jobId: string;
  itemId: string;
  filename: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  aiElapsedMs: number;
  opticalElapsedMs: number;
  activeProvider: ExecutionProvider;
  pass2Applied: boolean;
  pass2IoU: number | null;
  hadExistingAlpha: boolean;
  warnings: BatchErrorCode[];
  bbox: CleanAlphaBBox;
  basePngBytes: number;
  maskLz4Bytes: number;
  specklesRemoved: number;
  savedToOpfs: boolean;
  thumbUrl: string;
}

interface ExportFeedback {
  filename: string;
  format: 'png' | 'jpg';
  bytes: number;
  elapsedMs: number;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function replaceExtension(filename: string, ext: 'png' | 'jpg'): string {
  const base = filename.replace(/\.[^/.]+$/, '') || 'cutout';
  return `${base}.${ext}`;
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
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [processErrorCode, setProcessErrorCode] = useState<BatchErrorCode | null>(null);
  const [cutoutSummary, setCutoutSummary] = useState<M2CutoutSummary | null>(null);
  const [inspectBackdrop, setInspectBackdrop] = useState<InspectBackdrop>('checker');
  const [exportFeedback, setExportFeedback] = useState<ExportFeedback | null>(null);
  const [deviceLost, setDeviceLost] = useState<boolean>(false);

  const inferenceBridgeRef = useRef<InferenceBridge | null>(null);
  const opticalBridgeRef = useRef<OpticalBridge | null>(null);
  const sourceFilesRef = useRef<Map<string, File>>(new Map());
  const incognitoBasePngRef = useRef<Map<string, ArrayBuffer>>(new Map());
  const currentThumbUrlRef = useRef<string | null>(null);
  const sessionJobIdRef = useRef<string>(`m2_${Date.now()}`);

  const assetConfig = getRuntimeAssetConfig();
  const isIsolated = Boolean(globalThis.crossOriginIsolated);

  useEffect(() => {
    let active = true;
    const inferenceBridge = new InferenceBridge();
    const opticalBridge = new OpticalBridge();
    inferenceBridge.setOnDeviceLost(() => {
      if (active) setDeviceLost(true);
    });
    inferenceBridgeRef.current = inferenceBridge;
    opticalBridgeRef.current = opticalBridge;

    opticalBridge
      .healthCheck()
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
        // Keep badge in checking state if probe throws unexpectedly
      });

    return () => {
      active = false;
      if (currentThumbUrlRef.current) {
        URL.revokeObjectURL(currentThumbUrlRef.current);
        currentThumbUrlRef.current = null;
      }
      inferenceBridge.terminate();
      opticalBridge.terminate();
      inferenceBridgeRef.current = null;
      opticalBridgeRef.current = null;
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
    const bridge = inferenceBridgeRef.current;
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
    if (!file || !capabilities || !inferenceBridgeRef.current || !opticalBridgeRef.current) return;

    const jobId = sessionJobIdRef.current;
    const itemId = `item_${Date.now()}`;
    sourceFilesRef.current.set(itemId, file);
    setProcessErrorCode(null);
    setExportFeedback(null);
    setIsProcessing(true);

    try {
      const ready = await ensureModelLoaded(selectedModel);
      if (!ready) return;

      // Stage 1: AI Segmentation in inference.worker.ts
      const seg = await inferenceBridgeRef.current.segmentImage({
        itemId,
        file,
        maxLongEdgePx: capabilities.maxLongEdgePx,
        preserveExistingAlpha,
        enablePass2,
        onStatus: (code) => setWorkerStatus(code),
      });

      setActiveProvider(seg.activeProvider);

      // Stage 2: Full-Resolution Rust/WASM SIMD Optical Matting + Straight-Alpha PNG in optical.worker.ts
      const matte = await opticalBridgeRef.current.processMatte({
        jobId,
        itemId,
        file,
        targetWidth: seg.width,
        targetHeight: seg.height,
        maskBuffer: seg.maskBuffer,
        maskWidth: seg.maskWidth,
        maskHeight: seg.maskHeight,
        thumbMaxPx: 300,
        saveToOpfs: !capabilities.isLowQuotaIncognito,
        heicRgbaBuffer: seg.heicRgbaBuffer,
        onStatus: (code) => setWorkerStatus(code),
      });

      if (!matte.savedToOpfs && matte.basePngBuffer) {
        incognitoBasePngRef.current.set(itemId, matte.basePngBuffer);
      }

      // Create <= 300px straight-alpha PNG thumbnail URL & revoke prior URL cleanly
      const thumbBlob = new Blob([matte.thumbPngBuffer], { type: 'image/png' });
      const thumbUrl = URL.createObjectURL(thumbBlob);
      if (currentThumbUrlRef.current) {
        URL.revokeObjectURL(currentThumbUrlRef.current);
      }
      currentThumbUrlRef.current = thumbUrl;

      setCutoutSummary({
        jobId,
        itemId,
        filename: file.name,
        originalWidth: seg.originalWidth,
        originalHeight: seg.originalHeight,
        width: seg.width,
        height: seg.height,
        aiElapsedMs: Math.round(seg.elapsedMs),
        opticalElapsedMs: Math.round(matte.elapsedMs),
        activeProvider: seg.activeProvider,
        pass2Applied: seg.pass2Applied,
        pass2IoU: seg.pass2IoU,
        hadExistingAlpha: seg.hadExistingAlpha,
        warnings: seg.warnings,
        bbox: matte.bbox,
        basePngBytes: matte.basePngBytes,
        maskLz4Bytes: matte.maskLz4Bytes,
        specklesRemoved: matte.specklesRemoved,
        savedToOpfs: matte.savedToOpfs,
        thumbUrl,
      });
    } catch (err) {
      const code: BatchErrorCode =
        err instanceof InferenceWorkerError || err instanceof OpticalWorkerError
          ? err.code
          : 'INFERENCE_FAILED';
      setProcessErrorCode(code);
      setWorkerStatus('IDLE');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleExportSingle = async (preset: ExportPreset) => {
    if (!cutoutSummary || !opticalBridgeRef.current) return;
    setIsExporting(true);
    setProcessErrorCode(null);

    try {
      const exported = await opticalBridgeRef.current.exportItem({
        jobId: cutoutSummary.jobId,
        itemId: cutoutSummary.itemId,
        bbox: cutoutSummary.bbox,
        preset,
        basePngBuffer: cutoutSummary.savedToOpfs
          ? undefined
          : incognitoBasePngRef.current.get(cutoutSummary.itemId),
        onStatus: (code) => setWorkerStatus(code),
      });

      const mime = exported.format === 'jpg' ? 'image/jpeg' : 'image/png';
      const downloadName = replaceExtension(cutoutSummary.filename, exported.format);
      const blob = new Blob([exported.outputBuffer], { type: mime });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName;
        a.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }

      setExportFeedback({
        filename: downloadName,
        format: exported.format,
        bytes: exported.outputBuffer.byteLength,
        elapsedMs: Math.round(exported.elapsedMs),
      });
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setProcessErrorCode(code);
    } finally {
      setIsExporting(false);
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
          disabled={isLoadingModel || isProcessing || isExporting}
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
                disabled={isLoadingModel || isProcessing || !capabilities}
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
                disabled={isLoadingModel || isProcessing}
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
                disabled={isLoadingModel || isProcessing || !capabilities}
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

          {processErrorCode && (
            <div
              data-testid="segment-error"
              role="alert"
              className="mt-4 rounded-lg border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 px-4 py-3 text-xs font-medium text-[var(--status-error)]"
            >
              {t(processErrorCode, locale)}
            </div>
          )}

          {cutoutSummary && (
            <div className="mt-5 grid gap-5 lg:grid-cols-[320px_1fr]">
              <div className="space-y-3">
                <div
                  data-testid="cutout-preview-stage"
                  className={`flex min-h-[240px] items-center justify-center rounded-lg border border-[var(--border-subtle)] p-3 ${
                    inspectBackdrop === 'checker' ? 'bg-inspect-checker' : ''
                  }`}
                  style={backdropStyle}
                >
                  <img
                    data-testid="cutout-preview-img"
                    src={cutoutSummary.thumbUrl}
                    alt={cutoutSummary.filename}
                    className="max-h-[300px] max-w-[300px] object-contain"
                  />
                </div>

                <fieldset
                  className="grid grid-cols-4 gap-1.5 border-0 p-0"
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
                      onClick={() => setInspectBackdrop(id)}
                      aria-label={t(labelKey, locale)}
                      className="min-h-[36px] cursor-pointer rounded-md border px-2 text-[11px] font-medium transition"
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
              </div>

              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono-metrics text-xs text-[var(--text-primary)]">
                    {cutoutSummary.filename} ({cutoutSummary.originalWidth}×
                    {cutoutSummary.originalHeight}
                    {cutoutSummary.width !== cutoutSummary.originalWidth
                      ? ` -> ${cutoutSummary.width}×${cutoutSummary.height}`
                      : ''}
                    )
                  </p>
                  <span className="font-mono-metrics text-[11px] text-[var(--text-secondary)]">
                    PNG {formatKiB(cutoutSummary.basePngBytes)} · LZ4{' '}
                    {formatKiB(cutoutSummary.maskLz4Bytes)}
                  </span>
                </div>

                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('INFERENCE_METRICS_TIME', locale)}
                    </dt>
                    <dd
                      data-testid="inference-elapsed"
                      className="font-mono-metrics mt-1 text-sm font-semibold text-[var(--status-ok)]"
                    >
                      {cutoutSummary.aiElapsedMs}ms
                    </dd>
                  </div>

                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('OPTICAL_METRICS_TIME', locale)}
                    </dt>
                    <dd
                      data-testid="optical-elapsed"
                      className="font-mono-metrics mt-1 text-sm font-semibold text-[var(--status-ok)]"
                    >
                      {cutoutSummary.opticalElapsedMs}ms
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
                      {cutoutSummary.activeProvider}
                    </dd>
                  </div>

                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('OPTICAL_METRICS_BBOX', locale)}
                    </dt>
                    <dd
                      data-testid="optical-bbox"
                      className="font-mono-metrics mt-1 text-xs font-semibold text-[var(--text-primary)]"
                    >
                      {cutoutSummary.bbox.width}×{cutoutSummary.bbox.height} @ (
                      {cutoutSummary.bbox.x},{cutoutSummary.bbox.y})
                    </dd>
                  </div>

                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                    <dt className="text-[11px] text-[var(--text-secondary)]">
                      {t('OPTICAL_METRICS_STORAGE', locale)}
                    </dt>
                    <dd
                      data-testid="optical-storage"
                      className="font-mono-metrics mt-1 text-xs font-semibold"
                      style={{
                        color: cutoutSummary.savedToOpfs
                          ? 'var(--status-ok)'
                          : 'var(--status-warn)',
                      }}
                    >
                      {cutoutSummary.savedToOpfs
                        ? t('OPTICAL_STORED_OPFS', locale)
                        : t('OPTICAL_STORED_MEMORY', locale)}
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
                      {cutoutSummary.pass2Applied
                        ? `${t('INFERENCE_PASS2_APPLIED', locale)} (IoU ${cutoutSummary.pass2IoU?.toFixed(2) ?? ''})`
                        : t('INFERENCE_PASS2_SKIPPED', locale)}
                    </dd>
                  </div>
                </dl>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    data-testid="download-png-btn"
                    disabled={isExporting}
                    onClick={() =>
                      void handleExportSingle({
                        autoTrim: false,
                        paddingPercent: 0,
                        aspectRatio: 'original',
                        backgroundColor: null,
                        format: 'png',
                        jpgQuality: 92,
                      })
                    }
                    aria-label={t('EXPORT_DOWNLOAD_PNG', locale)}
                    className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                  >
                    {t('EXPORT_DOWNLOAD_PNG', locale)}
                  </button>

                  <button
                    type="button"
                    data-testid="download-jpg-btn"
                    disabled={isExporting}
                    onClick={() =>
                      void handleExportSingle({
                        autoTrim: true,
                        paddingPercent: 10,
                        aspectRatio: '1:1',
                        backgroundColor: '#FFFFFF',
                        format: 'jpg',
                        jpgQuality: 92,
                      })
                    }
                    aria-label={t('EXPORT_DOWNLOAD_JPG_WHITE', locale)}
                    className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
                  >
                    {t('EXPORT_DOWNLOAD_JPG_WHITE', locale)}
                  </button>
                </div>

                {exportFeedback && (
                  <p
                    data-testid="export-feedback"
                    className="font-mono-metrics text-xs text-[var(--status-ok)]"
                  >
                    {t('EXPORT_LAST_STATUS', locale)}: {exportFeedback.filename} (
                    {formatKiB(exportFeedback.bytes)} · {exportFeedback.elapsedMs}ms)
                  </p>
                )}

                {cutoutSummary.warnings.length > 0 && (
                  <div
                    data-testid="inference-warnings"
                    className="rounded-lg border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 p-3"
                  >
                    <p className="text-[11px] font-semibold uppercase text-[var(--status-warn)]">
                      {t('INFERENCE_WARNINGS_TITLE', locale)}
                    </p>
                    <ul className="mt-1 list-disc space-y-1 pl-4 text-xs text-[var(--status-warn)]">
                      {cutoutSummary.warnings.map((code) => (
                        <li key={code}>{t(code, locale)}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}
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
