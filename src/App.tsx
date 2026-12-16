import { useCallback, useEffect, useRef, useState } from 'react';
import { BatchDropzone } from './components/BatchDropzone';
import { BatchQueueGrid } from './components/BatchQueueGrid';
import { BrushRefineModal, type BrushSessionMeta } from './components/BrushRefineModal';
import { CompareViewport } from './components/CompareViewport';
import { ExportPresetToolbar } from './components/ExportPresetToolbar';
import { HardwareStatusBadge } from './components/HardwareStatusBadge';
import { RecoveryBanner } from './components/RecoveryBanner';
import { BatchOrchestrator, DEFAULT_MATTING_SETTINGS } from './core/batchOrchestrator';
import { brushBufferStore } from './core/brushBufferStore';
import { probeHardware } from './core/hardwareProbe';
import { detectInitialLocale, persistLocale, t } from './core/i18n';
import { InferenceBridge, InferenceWorkerError } from './core/inferenceBridge';
import { getRuntimeAssetConfig } from './core/modelConfig';
import { clearCachedModels, loadModelWithResume, ModelManagerError } from './core/modelManager';
import { purgeJobSession, scanAndCleanBatchSessions } from './core/opfsSession';
import { OpticalBridge, OpticalWorkerError } from './core/opticalBridge';
import type {
  AutoModeReasonCode,
  BatchErrorCode,
  BatchSnapshot,
  BrushPatchResult,
  BrushToolMode,
  ExecutionProvider,
  ExportPreset,
  HardwareCapabilities,
  InspectBackdrop,
  Locale,
  MattingMode,
  MattingSettings,
  ModelDownloadProgress,
  ModelId,
  OpticalHealthReport,
  RecoverableBatchSession,
  ResolvedMattingMode,
} from './core/types';
import { DEFAULT_TRANSPARENT_PNG_PRESET, exportBatchItems } from './core/zipExporter';

const RUNTIME_ASSET_CONFIG = getRuntimeAssetConfig();
const MATTING_SETTINGS_STORAGE_KEY = 'bg_remover_matting_v1';

function loadInitialMattingSettings(): MattingSettings {
  try {
    const raw = globalThis.localStorage?.getItem(MATTING_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_MATTING_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<MattingSettings>;
    const mode: MattingMode =
      parsed.mode === 'auto' || parsed.mode === 'photo_ai' || parsed.mode === 'solid_graphic'
        ? parsed.mode
        : DEFAULT_MATTING_SETTINGS.mode;
    const solidTolerance =
      typeof parsed.solidTolerance === 'number' &&
      parsed.solidTolerance >= 0.7 &&
      parsed.solidTolerance <= 2.0
        ? parsed.solidTolerance
        : DEFAULT_MATTING_SETTINGS.solidTolerance;
    const removeInteriorHoles =
      typeof parsed.removeInteriorHoles === 'boolean'
        ? parsed.removeInteriorHoles
        : DEFAULT_MATTING_SETTINGS.removeInteriorHoles;
    return { mode, solidTolerance, removeInteriorHoles };
  } catch {
    return DEFAULT_MATTING_SETTINGS;
  }
}

function persistMattingSettings(settings: MattingSettings): void {
  try {
    globalThis.localStorage?.setItem(MATTING_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Incognito / restricted storage safely ignored
  }
}

interface LastExportSummary {
  filename: string;
  bytes: number;
  elapsedMs: number;
  mode: 'single' | 'zip-opfs' | 'zip-bounded-chunk';
}

interface CompareModalState {
  itemId: string;
  filename: string;
  width: number;
  height: number;
  originalUrl: string | null;
  cutoutUrl: string | null;
  solidBgDetected: boolean;
  mattingMode: MattingMode;
  resolvedMattingMode: ResolvedMattingMode;
  autoModeReason: AutoModeReasonCode;
  isLoading: boolean;
  isReprocessing: boolean;
}

interface BrushModalState {
  jobId: string;
  itemId: string;
  filename: string;
  savedToOpfs: boolean;
  sessionMeta: BrushSessionMeta | null;
  isLoading: boolean;
  isSaving: boolean;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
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
  const [mattingSettings, setMattingSettings] = useState<MattingSettings>(() =>
    loadInitialMattingSettings(),
  );
  const [inspectBackdrop, setInspectBackdrop] = useState<InspectBackdrop>('checker');
  const [exportPreset, setExportPreset] = useState<ExportPreset>(DEFAULT_TRANSPARENT_PNG_PRESET);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportingItemId, setExportingItemId] = useState<string | null>(null);
  const [exportErrorCode, setExportErrorCode] = useState<BatchErrorCode | null>(null);
  const [lastExportSummary, setLastExportSummary] = useState<LastExportSummary | null>(null);
  const [recoverableSessions, setRecoverableSessions] = useState<RecoverableBatchSession[]>([]);
  const [batchSnapshot, setBatchSnapshot] = useState<BatchSnapshot | null>(null);

  const [compareModal, setCompareModal] = useState<CompareModalState | null>(null);
  const [brushModal, setBrushModal] = useState<BrushModalState | null>(null);

  const inferenceBridgeRef = useRef<InferenceBridge | null>(null);
  const opticalBridgeRef = useRef<OpticalBridge | null>(null);
  const orchestratorRef = useRef<BatchOrchestrator | null>(null);
  const capabilitiesRef = useRef<HardwareCapabilities | null>(null);
  const selectedModelRef = useRef<ModelId>('birefnet-lite');
  const loadedModelIdRef = useRef<ModelId | null>(null);
  const activeProviderRef = useRef<ExecutionProvider | null>(null);
  const enablePass2Ref = useRef<boolean>(true);
  const preserveAlphaRef = useRef<boolean>(true);
  const mattingSettingsRef = useRef<MattingSettings>(mattingSettings);
  const compareUrlsRef = useRef<string[]>([]);

  const assetConfig = RUNTIME_ASSET_CONFIG;
  const isIsolated = Boolean(globalThis.crossOriginIsolated);

  const revokeCompareUrls = useCallback(() => {
    for (const url of compareUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    compareUrlsRef.current = [];
  }, []);

  const ensureModelLoaded = useCallback(
    async (targetModel: ModelId, forceReload = false): Promise<boolean> => {
      if (!forceReload && loadedModelIdRef.current === targetModel && activeProviderRef.current) {
        return true;
      }
      const bridge = inferenceBridgeRef.current;
      const caps = capabilitiesRef.current;
      if (!bridge || !caps) return false;

      const asset =
        targetModel === 'birefnet-lite'
          ? RUNTIME_ASSET_CONFIG.birefnet
          : RUNTIME_ASSET_CONFIG.cpuFallback;
      setIsLoadingModel(true);
      setModelErrorCode(null);

      try {
        const loaded = await loadModelWithResume(asset, {
          useOpfsCache: !caps.isLowQuotaIncognito,
          onProgress: (p) => setDownloadProgress(p),
        });

        const sessionInfo = await bridge.initModel({
          modelId: targetModel,
          modelBytes: loaded.bytes,
          ortWasmBaseUrl: RUNTIME_ASSET_CONFIG.ortWasmBaseUrl,
          preferredProvider: caps.preferredProvider,
          crossOriginIsolated: caps.crossOriginIsolated,
          threads: caps.hardwareConcurrency,
        });

        loadedModelIdRef.current = sessionInfo.modelId;
        activeProviderRef.current = sessionInfo.activeProvider;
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
    },
    [],
  );

  useEffect(() => {
    let active = true;
    const inferenceBridge = new InferenceBridge();
    const opticalBridge = new OpticalBridge();
    inferenceBridgeRef.current = inferenceBridge;
    opticalBridgeRef.current = opticalBridge;

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      ensureModelReady: () => ensureModelLoaded(selectedModelRef.current),
    });
    orchestratorRef.current = orchestrator;

    const unsubscribe = orchestrator.subscribe((snap) => {
      if (active) {
        setBatchSnapshot(snap);
        if (snap.activeProvider) {
          activeProviderRef.current = snap.activeProvider;
          setActiveProvider(snap.activeProvider);
        }
      }
    });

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
        capabilitiesRef.current = caps;
        selectedModelRef.current = caps.defaultModel;
        setCapabilities(caps);
        setSelectedModel(caps.defaultModel);
        orchestrator.configureFromCapabilities(caps, {
          enablePass2: enablePass2Ref.current,
          preserveExistingAlpha: preserveAlphaRef.current,
          matting: mattingSettingsRef.current,
        });
      })
      .catch(() => {
        // Keep badge in checking state if probe fails unexpectedly
      });

    // Multi-tab safe OPFS startup scan & GC (skips locked tabs, surfaces < 2h interrupted jobs)
    scanAndCleanBatchSessions({ excludeJobId: orchestrator.getSnapshot().jobId })
      .then((scan) => {
        if (active && scan.recoverable.length > 0) {
          setRecoverableSessions(scan.recoverable);
        }
      })
      .catch(() => {
        // Non-fatal in Incognito or OPFS-restricted browsers
      });

    return () => {
      active = false;
      revokeCompareUrls();
      brushBufferStore.clear();
      unsubscribe();
      orchestrator.dispose();
      inferenceBridge.terminate();
      opticalBridge.terminate();
      orchestratorRef.current = null;
      inferenceBridgeRef.current = null;
      opticalBridgeRef.current = null;
    };
  }, [ensureModelLoaded, revokeCompareUrls]);

  const handleToggleLocale = () => {
    const next: Locale = locale === 'en' ? 'vi' : 'en';
    setLocale(next);
    persistLocale(next);
  };

  const handleSelectModel = (model: ModelId) => {
    selectedModelRef.current = model;
    setSelectedModel(model);
    if (loadedModelIdRef.current !== model) {
      loadedModelIdRef.current = null;
      activeProviderRef.current = null;
      setLoadedModelId(null);
      setActiveProvider(null);
    }
  };

  const handleClearCache = async () => {
    await clearCachedModels();
    loadedModelIdRef.current = null;
    activeProviderRef.current = null;
    setLoadedModelId(null);
    setActiveProvider(null);
    setDownloadProgress(null);
    setLastModelLoadMs(null);
    setLastModelFromCache(false);
    setModelErrorCode(null);
  };

  const handleTogglePass2 = (next: boolean) => {
    enablePass2Ref.current = next;
    setEnablePass2(next);
    orchestratorRef.current?.updateProcessingPrefs({ enablePass2: next });
  };

  const handleTogglePreserveAlpha = (next: boolean) => {
    preserveAlphaRef.current = next;
    setPreserveExistingAlpha(next);
    orchestratorRef.current?.updateProcessingPrefs({ preserveExistingAlpha: next });
  };

  const handleChangeMattingSettings = (next: MattingSettings) => {
    mattingSettingsRef.current = next;
    setMattingSettings(next);
    persistMattingSettings(next);
    orchestratorRef.current?.updateProcessingPrefs({ matting: next });
  };

  const handleFilesSelected = (files: File[]) => {
    setExportErrorCode(null);
    void orchestratorRef.current?.enqueueFiles(files);
  };

  const handleDownloadAll = async () => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setIsExporting(true);
    setExportErrorCode(null);
    try {
      const outcome = await orch.exportCompleted(exportPreset);
      setLastExportSummary({
        filename: outcome.downloadFilename,
        bytes: outcome.totalBytes,
        elapsedMs: Math.round(outcome.elapsedMs),
        mode: outcome.mode,
      });
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownloadSingle = async (itemId: string) => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setExportingItemId(itemId);
    setExportErrorCode(null);
    try {
      const outcome = await orch.exportSingleItem(itemId, exportPreset);
      setLastExportSummary({
        filename: outcome.downloadFilename,
        bytes: outcome.totalBytes,
        elapsedMs: Math.round(outcome.elapsedMs),
        mode: outcome.mode,
      });
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setExportingItemId(null);
    }
  };

  const handleDownloadIncognitoChunk = async () => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setIsExporting(true);
    setExportErrorCode(null);
    try {
      const outcome = await orch.downloadIncognitoChunkAndContinue(exportPreset);
      if (outcome) {
        setLastExportSummary({
          filename: outcome.downloadFilename,
          bytes: outcome.totalBytes,
          elapsedMs: Math.round(outcome.elapsedMs),
          mode: outcome.mode,
        });
      }
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setIsExporting(false);
    }
  };

  const handleReinitGpuAndResume = async () => {
    const orch = orchestratorRef.current;
    const bridge = inferenceBridgeRef.current;
    if (!orch || !bridge) return;
    await orch.recoverFromDeviceLost(async () => {
      bridge.terminate();
      loadedModelIdRef.current = null;
      activeProviderRef.current = null;
      setLoadedModelId(null);
      setActiveProvider(null);
      return ensureModelLoaded(selectedModelRef.current, true);
    });
  };

  const handleRecoverSession = async (session: RecoverableBatchSession) => {
    const opticalBridge = opticalBridgeRef.current;
    if (!opticalBridge) return;
    setIsExporting(true);
    setExportErrorCode(null);
    try {
      const outcome = await exportBatchItems({
        jobId: session.jobId,
        items: session.completedItems.map((item) => ({
          itemId: item.itemId,
          filename: item.filename,
          bbox: item.bbox,
          savedToOpfs: true,
        })),
        preset: exportPreset,
        opticalBridge,
        zipDownloadName: `recovered-${session.completedItems.length}-images.zip`,
        markDownloaded: true,
      });
      setLastExportSummary({
        filename: outcome.downloadFilename,
        bytes: outcome.totalBytes,
        elapsedMs: Math.round(outcome.elapsedMs),
        mode: outcome.mode,
      });
      setRecoverableSessions((prev) => prev.filter((s) => s.jobId !== session.jobId));
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDiscardSession = async (jobId: string) => {
    await purgeJobSession(jobId);
    setRecoverableSessions((prev) => prev.filter((s) => s.jobId !== jobId));
  };

  const handleCloseCompare = useCallback(() => {
    revokeCompareUrls();
    setCompareModal(null);
  }, [revokeCompareUrls]);

  const handleOpenCompare = async (itemId: string) => {
    const orch = orchestratorRef.current;
    const opticalBridge = opticalBridgeRef.current;
    if (!orch || !opticalBridge) return;

    const existing = orch.getSnapshot().items.find((i) => i.itemId === itemId);
    if (!existing) return;

    revokeCompareUrls();
    setCompareModal({
      itemId,
      filename: existing.filename,
      width: existing.width ?? 0,
      height: existing.height ?? 0,
      originalUrl: null,
      cutoutUrl: null,
      solidBgDetected: existing.solidBgDetected,
      mattingMode: existing.mattingMode,
      resolvedMattingMode: existing.resolvedMattingMode,
      autoModeReason: existing.autoModeReason,
      isLoading: true,
      isReprocessing: false,
    });

    try {
      const prepared = await orch.prepareItemForEditing(itemId);
      const exported = await opticalBridge.exportItem({
        jobId: prepared.jobId,
        itemId: prepared.item.itemId,
        bbox: prepared.item.bbox ?? {
          x: 0,
          y: 0,
          width: prepared.item.width ?? 1,
          height: prepared.item.height ?? 1,
        },
        preset: DEFAULT_TRANSPARENT_PNG_PRESET,
        basePngBuffer: prepared.basePngBuffer,
      });

      const cutoutBlob = new Blob([exported.outputBuffer], { type: 'image/png' });
      const cutoutUrl = URL.createObjectURL(cutoutBlob);
      const originalUrl = URL.createObjectURL(prepared.file);
      compareUrlsRef.current = [cutoutUrl, originalUrl];

      setCompareModal({
        itemId,
        filename: prepared.item.filename,
        width: prepared.item.width ?? 0,
        height: prepared.item.height ?? 0,
        originalUrl,
        cutoutUrl,
        solidBgDetected: prepared.item.solidBgDetected,
        mattingMode: prepared.item.mattingMode,
        resolvedMattingMode: prepared.item.resolvedMattingMode,
        autoModeReason: prepared.item.autoModeReason,
        isLoading: false,
        isReprocessing: false,
      });
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      handleCloseCompare();
    }
  };

  const handleReprocessInCompare = async (itemId: string, nextSettings: MattingSettings) => {
    const orch = orchestratorRef.current;
    const opticalBridge = opticalBridgeRef.current;
    if (!orch || !opticalBridge) return;

    setCompareModal((prev) =>
      prev && prev.itemId === itemId ? { ...prev, isReprocessing: true } : prev,
    );
    setExportErrorCode(null);

    try {
      const updated = await orch.reprocessItem(itemId, nextSettings);
      if (!updated) {
        setCompareModal((prev) =>
          prev && prev.itemId === itemId ? { ...prev, isReprocessing: false } : prev,
        );
        return;
      }

      const prepared = await orch.prepareItemForEditing(itemId);
      const exported = await opticalBridge.exportItem({
        jobId: prepared.jobId,
        itemId: prepared.item.itemId,
        bbox: prepared.item.bbox ?? {
          x: 0,
          y: 0,
          width: prepared.item.width ?? 1,
          height: prepared.item.height ?? 1,
        },
        preset: DEFAULT_TRANSPARENT_PNG_PRESET,
        basePngBuffer: prepared.basePngBuffer,
      });

      const nextCutoutUrl = URL.createObjectURL(
        new Blob([exported.outputBuffer], { type: 'image/png' }),
      );
      const prevCutout = compareUrlsRef.current[0];
      if (prevCutout) {
        URL.revokeObjectURL(prevCutout);
      }
      compareUrlsRef.current[0] = nextCutoutUrl;

      setCompareModal((prev) =>
        prev && prev.itemId === itemId
          ? {
              ...prev,
              cutoutUrl: nextCutoutUrl,
              solidBgDetected: updated.solidBgDetected,
              mattingMode: updated.mattingMode,
              resolvedMattingMode: updated.resolvedMattingMode,
              autoModeReason: updated.autoModeReason,
              isReprocessing: false,
            }
          : prev,
      );
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      setCompareModal((prev) =>
        prev && prev.itemId === itemId ? { ...prev, isReprocessing: false } : prev,
      );
    }
  };

  const handleQuickSolidRecut = async (itemId: string) => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setExportErrorCode(null);
    await orch.reprocessItem(itemId, {
      mode: 'solid_graphic',
      solidTolerance: mattingSettingsRef.current.solidTolerance,
      removeInteriorHoles: mattingSettingsRef.current.removeInteriorHoles,
    });
  };

  const handleCloseBrush = useCallback(() => {
    brushBufferStore.clear();
    void opticalBridgeRef.current?.closeBrushSession().catch((err) => {
      console.warn('[App][close-brush]', err);
    });
    setBrushModal(null);
  }, []);

  const handleOpenBrush = async (itemId: string) => {
    const orch = orchestratorRef.current;
    const opticalBridge = opticalBridgeRef.current;
    if (!orch || !opticalBridge) return;

    const existing = orch.getSnapshot().items.find((i) => i.itemId === itemId);
    if (!existing?.width || !existing.height) return;

    // Close CompareViewport cleanly if transitioning from Compare -> Brush
    handleCloseCompare();
    setExportErrorCode(null);
    brushBufferStore.clear();

    setBrushModal({
      jobId: orch.getSnapshot().jobId,
      itemId,
      filename: existing.filename,
      savedToOpfs: existing.savedToOpfs,
      sessionMeta: null,
      isLoading: true,
      isSaving: false,
    });

    try {
      const prepared = await orch.prepareItemForEditing(itemId);
      const opened = await opticalBridge.openBrushSession({
        jobId: prepared.jobId,
        itemId: prepared.item.itemId,
        file: prepared.file,
        targetWidth: prepared.item.width ?? existing.width,
        targetHeight: prepared.item.height ?? existing.height,
        basePngBuffer: prepared.basePngBuffer,
        maskLz4Buffer: prepared.maskLz4Buffer,
      });

      const bufferToken = brushBufferStore.storeInitialBuffers({
        width: opened.width,
        height: opened.height,
        origRgbaBuffer: opened.origRgbaBuffer,
        workRgbaBuffer: opened.workRgbaBuffer,
      });

      setBrushModal({
        jobId: prepared.jobId,
        itemId: prepared.item.itemId,
        filename: prepared.item.filename,
        savedToOpfs: prepared.item.savedToOpfs,
        sessionMeta: {
          width: opened.width,
          height: opened.height,
          bufferToken,
        },
        isLoading: false,
        isSaving: false,
      });
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      handleCloseBrush();
    }
  };

  const handleApplyBrushStroke = useCallback(
    async (params: {
      points: number[];
      radius: number;
      mode: BrushToolMode;
      hardness: number;
    }): Promise<BrushPatchResult> => {
      const bridge = opticalBridgeRef.current;
      if (!bridge) {
        throw new Error('Optical bridge unavailable');
      }
      return bridge.applyBrushStroke(params);
    },
    [],
  );

  const handleUndoBrushStroke = useCallback(async (): Promise<BrushPatchResult> => {
    const bridge = opticalBridgeRef.current;
    if (!bridge) {
      throw new Error('Optical bridge unavailable');
    }
    return bridge.undoBrushStroke();
  }, []);

  const handleCommitBrush = async () => {
    const orch = orchestratorRef.current;
    const bridge = opticalBridgeRef.current;
    if (!orch || !bridge || !brushModal) return;

    setBrushModal((prev) => (prev ? { ...prev, isSaving: true } : null));
    try {
      const committed = await bridge.commitBrushSession({
        jobId: brushModal.jobId,
        itemId: brushModal.itemId,
        thumbMaxPx: 300,
        saveToOpfs: !orch.getSnapshot().isBoundedMemoryMode,
      });
      await orch.applyBrushCommit(brushModal.itemId, committed);
      setBrushModal(null);
    } catch (err) {
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      handleCloseBrush();
    }
  };

  const handleClearBatch = async () => {
    handleCloseCompare();
    handleCloseBrush();
    setLastExportSummary(null);
    setExportErrorCode(null);
    await orchestratorRef.current?.clearBatch();
  };

  const isRunning = batchSnapshot?.status === 'running';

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
        <RecoveryBanner
          locale={locale}
          recoverableSessions={recoverableSessions}
          deviceLost={Boolean(batchSnapshot?.deviceLost)}
          completedCountOnDeviceLost={batchSnapshot?.completedCount ?? 0}
          incognitoPausedCount={
            batchSnapshot?.status === 'paused_incognito_chunk'
              ? batchSnapshot.pendingIncognitoChunkCount
              : 0
          }
          quotaExceededMidBatch={Boolean(batchSnapshot?.quotaExceededMidBatch)}
          isBusy={isExporting || isLoadingModel}
          onRecoverSession={(session) => void handleRecoverSession(session)}
          onDiscardSession={(jobId) => void handleDiscardSession(jobId)}
          onDownloadDeviceLostCompleted={() => void handleDownloadAll()}
          onReinitGpuAndResume={() => void handleReinitGpuAndResume()}
          onDownloadIncognitoChunk={() => void handleDownloadIncognitoChunk()}
        />

        <HardwareStatusBadge
          capabilities={capabilities}
          locale={locale}
          selectedModel={selectedModel}
          onSelectModel={handleSelectModel}
          disabled={isLoadingModel || isRunning || isExporting}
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
                disabled={isLoadingModel || isRunning || !capabilities}
                onClick={() => void ensureModelLoaded(selectedModel, true)}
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
                disabled={isLoadingModel || isRunning}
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

        <BatchDropzone
          locale={locale}
          disabled={!capabilities || isLoadingModel}
          recommendedBatchSize={capabilities?.recommendedBatchSize ?? 100}
          currentTotalCount={batchSnapshot?.totalCount ?? 0}
          enablePass2={enablePass2}
          preserveExistingAlpha={preserveExistingAlpha}
          mattingSettings={mattingSettings}
          onTogglePass2={handleTogglePass2}
          onTogglePreserveAlpha={handleTogglePreserveAlpha}
          onChangeMattingSettings={handleChangeMattingSettings}
          onFilesSelected={handleFilesSelected}
        />

        {batchSnapshot && batchSnapshot.totalCount > 0 && (
          <ExportPresetToolbar
            locale={locale}
            preset={exportPreset}
            disabled={isExporting}
            onChange={setExportPreset}
          />
        )}

        {exportErrorCode && (
          <div
            data-testid="export-error"
            role="alert"
            className="rounded-xl border border-[var(--status-error)]/40 bg-[var(--status-error)]/10 px-4 py-3 text-xs font-medium text-[var(--status-error)]"
          >
            {t(exportErrorCode, locale)}
          </div>
        )}

        {batchSnapshot && (
          <BatchQueueGrid
            locale={locale}
            snapshot={batchSnapshot}
            inspectBackdrop={inspectBackdrop}
            exportPreset={exportPreset}
            isExporting={isExporting}
            exportingItemId={exportingItemId}
            lastExportSummary={lastExportSummary}
            onChangeBackdrop={setInspectBackdrop}
            onPause={() => orchestratorRef.current?.pause()}
            onResume={() => void orchestratorRef.current?.startOrResume()}
            onClear={() => void handleClearBatch()}
            onDownloadAll={() => void handleDownloadAll()}
            onDownloadSingle={(itemId) => void handleDownloadSingle(itemId)}
            onInspectItem={(itemId) => void handleOpenCompare(itemId)}
            onRefineItem={(itemId) => void handleOpenBrush(itemId)}
            onQuickSolidRecut={(itemId) => void handleQuickSolidRecut(itemId)}
          />
        )}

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

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
            <p>{t('M0_STATUS_NOTE', locale)}</p>
            <a
              href="/THIRD_PARTY_NOTICES.txt"
              target="_blank"
              rel="noopener noreferrer"
              className="underline decoration-[var(--border-subtle)] underline-offset-4 transition hover:text-[var(--text-primary)]"
            >
              {t('THIRD_PARTY_LICENSES_LINK', locale)}
            </a>
          </div>
        </section>
      </main>

      {compareModal && (
        <CompareViewport
          locale={locale}
          filename={compareModal.filename}
          width={compareModal.width}
          height={compareModal.height}
          originalUrl={compareModal.originalUrl}
          cutoutUrl={compareModal.cutoutUrl}
          isLoading={compareModal.isLoading}
          isReprocessing={compareModal.isReprocessing}
          isDownloading={exportingItemId === compareModal.itemId}
          solidBgDetected={compareModal.solidBgDetected}
          currentMattingMode={compareModal.mattingMode}
          resolvedMattingMode={compareModal.resolvedMattingMode}
          autoModeReason={compareModal.autoModeReason}
          defaultSolidTolerance={mattingSettings.solidTolerance}
          defaultRemoveInteriorHoles={mattingSettings.removeInteriorHoles}
          initialBackdrop={inspectBackdrop}
          onClose={handleCloseCompare}
          onOpenBrush={() => void handleOpenBrush(compareModal.itemId)}
          onDownload={() => void handleDownloadSingle(compareModal.itemId)}
          onReprocess={(settings) => void handleReprocessInCompare(compareModal.itemId, settings)}
        />
      )}

      {brushModal && (
        <BrushRefineModal
          locale={locale}
          filename={brushModal.filename}
          initialBackdrop={inspectBackdrop}
          sessionMeta={brushModal.sessionMeta}
          isLoading={brushModal.isLoading}
          isSaving={brushModal.isSaving}
          onApplyStroke={handleApplyBrushStroke}
          onUndo={handleUndoBrushStroke}
          onCommit={handleCommitBrush}
          onCancel={handleCloseBrush}
        />
      )}
    </div>
  );
}
export default App;
