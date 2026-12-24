import { type DragEvent as ReactDragEvent, useCallback, useEffect, useRef, useState } from 'react';
import { BatchDropzone } from './components/BatchDropzone';
import { BatchQueueGrid } from './components/BatchQueueGrid';
import { BrushRefineModal, type BrushSessionMeta } from './components/BrushRefineModal';
import { CompareViewport } from './components/CompareViewport';
import { ExportPresetToolbar } from './components/ExportPresetToolbar';
import { HardwareStatusBadge } from './components/HardwareStatusBadge';
import {
  AlertCircle,
  AlertTriangle,
  Clipboard,
  ExternalLink,
  GitHubMark,
  Layers,
  Loader2,
  LogoMark,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  X,
} from './components/Icons';
import { RecoveryBanner } from './components/RecoveryBanner';
import { StudioErrorBoundary } from './components/StudioErrorBoundary';
import { BatchOrchestrator } from './core/batchOrchestrator';
import { brushBufferStore } from './core/brushBufferStore';
import { extractDroppedFiles, hasDraggedFiles, isSupportedImageFile } from './core/fileDrop';
import { probeHardware } from './core/hardwareProbe';
import { detectInitialLocale, persistLocale, t } from './core/i18n';
import { InferenceBridge } from './core/inferenceBridge';
import { loadInitialMattingSettings, persistMattingSettings } from './core/mattingStorage';
import { getRuntimeAssetConfig } from './core/modelConfig';
import {
  purgeJobSession,
  requestPersistentStorage,
  scanAndCleanBatchSessions,
} from './core/opfsSession';
import { OpticalBridge, OpticalWorkerError } from './core/opticalBridge';
import type {
  AutoModeReasonCode,
  BatchErrorCode,
  BatchSnapshot,
  BrushPatchResult,
  BrushToolMode,
  ExportPreset,
  HardwareCapabilities,
  InspectBackdrop,
  Locale,
  MattingMode,
  MattingSettings,
  OpticalHealthReport,
  RecoverableBatchSession,
  ResolvedMattingMode,
} from './core/types';
import { DEFAULT_TRANSPARENT_PNG_PRESET, exportBatchItems } from './core/zipExporter';
import { useModelLoader } from './hooks/useModelLoader';

const RUNTIME_ASSET_CONFIG = getRuntimeAssetConfig();
const COMPARE_MAX_DIRECT_EDGE_PX = 4096;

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
  errorCode: BatchErrorCode | null;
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

type PreviewableOpticalBridge = OpticalBridge & {
  renderOriginalPreview?: (params: { file: File; maxLongEdgePx: number }) => Promise<{
    previewBuffer: ArrayBuffer;
    mimeType: 'image/png' | 'image/jpeg';
    width: number;
    height: number;
  }>;
};

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function isHeicLikeFile(file: File): boolean {
  const mime = file.type.toLowerCase();
  if (
    mime === 'image/heic' ||
    mime === 'image/heif' ||
    mime === 'image/heic-sequence' ||
    mime === 'image/heif-sequence'
  ) {
    return true;
  }
  return /\.(heic|heif)$/i.test(file.name);
}

function isEditablePasteTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
    return true;
  }
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'range';
  }
  return false;
}

export function App() {
  const [locale, setLocale] = useState<Locale>(() => detectInitialLocale());
  const [health, setHealth] = useState<OpticalHealthReport | null>(null);
  const [healthError, setHealthError] = useState<boolean>(false);
  const [capabilities, setCapabilities] = useState<HardwareCapabilities | null>(null);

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
  const [brushHasUnsavedEdits, setBrushHasUnsavedEdits] = useState<boolean>(false);

  const [isGlobalDragging, setIsGlobalDragging] = useState<boolean>(false);
  const [pasteToastCount, setPasteToastCount] = useState<number>(0);
  const [pasteUnsupportedToast, setPasteUnsupportedToast] = useState<boolean>(false);

  const inferenceBridgeRef = useRef<InferenceBridge | null>(null);
  const opticalBridgeRef = useRef<OpticalBridge | null>(null);
  const orchestratorRef = useRef<BatchOrchestrator | null>(null);
  const capabilitiesRef = useRef<HardwareCapabilities | null>(null);
  const enablePass2Ref = useRef<boolean>(true);
  const preserveAlphaRef = useRef<boolean>(true);
  const mattingSettingsRef = useRef<MattingSettings>(mattingSettings);
  const exportPresetRef = useRef<ExportPreset>(exportPreset);
  const compareUrlsRef = useRef<string[]>([]);
  const compareReqIdRef = useRef<number>(0);
  const brushReqIdRef = useRef<number>(0);
  const modalTriggerRef = useRef<HTMLElement | null>(null);
  const isModalOpenRef = useRef<boolean>(false);
  const brushModalRef = useRef<BrushModalState | null>(null);
  const pasteToastTimerRef = useRef<number | null>(null);
  const pasteUnsupportedTimerRef = useRef<number | null>(null);

  isModalOpenRef.current = Boolean(compareModal || brushModal);
  brushModalRef.current = brushModal;

  const assetConfig = RUNTIME_ASSET_CONFIG;
  const isIsolated = Boolean(globalThis.crossOriginIsolated);

  const {
    selectedModel,
    selectedModelRef,
    downloadProgress,
    loadedModelId,
    activeProvider,
    lastModelLoadMs,
    lastModelFromCache,
    modelErrorCode,
    isLoadingModel,
    ensureModelLoaded,
    syncDefaultModel,
    syncActiveProvider,
    resetLoadedState,
    handleSelectModel,
    handleClearCache,
  } = useModelLoader({
    assetConfig,
    inferenceBridgeRef,
    opticalBridgeRef,
    capabilitiesRef,
  });

  useEffect(() => {
    exportPresetRef.current = exportPreset;
  }, [exportPreset]);

  const revokeCompareUrls = useCallback(() => {
    for (const url of compareUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    compareUrlsRef.current = [];
  }, []);

  const dismissPasteToast = useCallback(() => {
    if (pasteToastTimerRef.current !== null) {
      window.clearTimeout(pasteToastTimerRef.current);
      pasteToastTimerRef.current = null;
    }
    setPasteToastCount(0);
  }, []);

  const dismissPasteUnsupportedToast = useCallback(() => {
    if (pasteUnsupportedTimerRef.current !== null) {
      window.clearTimeout(pasteUnsupportedTimerRef.current);
      pasteUnsupportedTimerRef.current = null;
    }
    setPasteUnsupportedToast(false);
  }, []);

  const showPasteToast = useCallback(
    (count: number) => {
      dismissPasteUnsupportedToast();
      if (pasteToastTimerRef.current !== null) {
        window.clearTimeout(pasteToastTimerRef.current);
      }
      setPasteToastCount((prev) => prev + count);
      pasteToastTimerRef.current = window.setTimeout(() => {
        pasteToastTimerRef.current = null;
        setPasteToastCount(0);
      }, 3200);
    },
    [dismissPasteUnsupportedToast],
  );

  const showPasteUnsupportedToast = useCallback(() => {
    if (pasteUnsupportedTimerRef.current !== null) {
      window.clearTimeout(pasteUnsupportedTimerRef.current);
    }
    setPasteUnsupportedToast(true);
    pasteUnsupportedTimerRef.current = window.setTimeout(() => {
      pasteUnsupportedTimerRef.current = null;
      setPasteUnsupportedToast(false);
    }, 3600);
  }, []);

  useEffect(() => {
    let active = true;
    const inferenceBridge = new InferenceBridge();
    const opticalBridge = new OpticalBridge();
    inferenceBridgeRef.current = inferenceBridge;
    opticalBridgeRef.current = opticalBridge;

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      ensureModelReady: (opts) =>
        ensureModelLoaded(
          selectedModelRef.current,
          Boolean(opts?.forceWasmFallback),
          opts?.forceWasmFallback ? 'wasm' : undefined,
        ),
    });
    orchestratorRef.current = orchestrator;

    const unsubscribe = orchestrator.subscribe((snap) => {
      if (active) {
        setBatchSnapshot(snap);
        if (snap.activeProvider) {
          syncActiveProvider(snap.activeProvider);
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
        syncDefaultModel(caps.defaultModel);
        setCapabilities(caps);
        orchestrator.configureFromCapabilities(caps, {
          enablePass2: enablePass2Ref.current,
          preserveExistingAlpha: preserveAlphaRef.current,
          matting: mattingSettingsRef.current,
        });
        if (!caps.isLowQuotaIncognito) {
          void requestPersistentStorage();
        }
      })
      .catch((err) => {
        console.warn('[App][hardware-probe]', err);
      });

    // Multi-tab safe OPFS startup scan & GC (skips locked tabs, surfaces < 2h interrupted jobs)
    scanAndCleanBatchSessions({ excludeJobId: orchestrator.getSnapshot().jobId })
      .then((scan) => {
        if (active && scan.recoverable.length > 0) {
          setRecoverableSessions(scan.recoverable);
        }
      })
      .catch((err) => {
        console.warn('[App][opfs-scan]', err);
      });

    return () => {
      active = false;
      compareReqIdRef.current += 1;
      brushReqIdRef.current += 1;
      dismissPasteToast();
      dismissPasteUnsupportedToast();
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
  }, [
    dismissPasteToast,
    dismissPasteUnsupportedToast,
    ensureModelLoaded,
    revokeCompareUrls,
    selectedModelRef,
    syncActiveProvider,
    syncDefaultModel,
  ]);

  const handleToggleLocale = () => {
    const next: Locale = locale === 'en' ? 'vi' : 'en';
    setLocale(next);
    persistLocale(next);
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

  const handleFilesSelected = useCallback((files: File[]) => {
    if (files.length === 0) return;
    setExportErrorCode(null);
    void orchestratorRef.current?.enqueueFiles(files).catch((err) => {
      console.error('[App][enqueue]', err);
      setExportErrorCode('OPTICAL_FAILED');
    });
  }, []);

  const isModalOpen = Boolean(compareModal || brushModal);
  const canAcceptFiles = Boolean(capabilities) && !isLoadingModel && !isModalOpen;
  const canAcceptFilesRef = useRef<boolean>(canAcceptFiles);
  canAcceptFilesRef.current = canAcceptFiles;

  useEffect(() => {
    if (!canAcceptFiles) {
      setIsGlobalDragging(false);
    }
  }, [canAcceptFiles]);

  // Always prevent default browser file navigation on window dragover/drop even while modals/model loads are active
  useEffect(() => {
    const handleWindowDragEnter = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (canAcceptFilesRef.current) {
        setIsGlobalDragging(true);
      }
    };

    const handleWindowDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = canAcceptFilesRef.current ? 'copy' : 'none';
      }
    };

    const handleWindowDrop = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      setIsGlobalDragging(false);
      if (!canAcceptFilesRef.current || !event.dataTransfer) return;
      void extractDroppedFiles(event.dataTransfer)
        .then((files) => {
          if (files.length > 0) {
            handleFilesSelected(files);
          }
        })
        .catch((err) => {
          console.error('[App][window-drop]', err);
        });
    };

    const handleWindowResetDrag = () => {
      setIsGlobalDragging(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsGlobalDragging(false);
      }
    };

    window.addEventListener('dragenter', handleWindowDragEnter);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);
    window.addEventListener('dragend', handleWindowResetDrag);
    window.addEventListener('blur', handleWindowResetDrag);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('dragenter', handleWindowDragEnter);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
      window.removeEventListener('dragend', handleWindowResetDrag);
      window.removeEventListener('blur', handleWindowResetDrag);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleFilesSelected]);

  // Global clipboard paste (Ctrl+V / Cmd+V) to enqueue copied images immediately
  useEffect(() => {
    if (!canAcceptFiles) return;

    const handleWindowPaste = (event: ClipboardEvent) => {
      if (isEditablePasteTarget(event.target)) return;
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;

      const pastedFiles: File[] = [];
      let sawFileItem = false;
      const stamp = Date.now();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item?.kind !== 'file') continue;
        sawFileItem = true;
        const file = item.getAsFile();
        if (!file) continue;
        if (!isSupportedImageFile(file)) continue;

        const rawExt = file.type.split('/')[1]?.toLowerCase() ?? 'png';
        const ext = rawExt === 'jpeg' ? 'jpg' : rawExt.replace(/[^a-z0-9]/g, '') || 'png';
        const normalizedFile =
          file.name && file.name !== 'image.png'
            ? file
            : new File([file], `pasted-${stamp}-${i + 1}.${ext}`, {
                type: file.type || 'image/png',
                lastModified: stamp,
              });
        pastedFiles.push(normalizedFile);
      }

      if (pastedFiles.length > 0) {
        event.preventDefault();
        handleFilesSelected(pastedFiles);
        showPasteToast(pastedFiles.length);
      } else if (sawFileItem) {
        showPasteUnsupportedToast();
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [canAcceptFiles, handleFilesSelected, showPasteToast, showPasteUnsupportedToast]);

  const isRunning = batchSnapshot?.status === 'running';
  const hasPendingIncognitoWork = (batchSnapshot?.pendingIncognitoChunkCount ?? 0) > 0;
  const shouldWarnBeforeUnload = isRunning || hasPendingIncognitoWork || brushHasUnsavedEdits;

  // Guard against accidental tab close / navigation while processing, holding un-exported RAM chunks, or editing brush strokes
  useEffect(() => {
    if (!shouldWarnBeforeUnload) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [shouldWarnBeforeUnload]);

  const handleGlobalOverlayDragOver = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleGlobalOverlayDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    if (event.currentTarget === event.target) {
      setIsGlobalDragging(false);
    }
  };

  const handleGlobalOverlayDrop = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsGlobalDragging(false);
    if (!canAcceptFiles) return;
    void extractDroppedFiles(event.dataTransfer)
      .then((files) => {
        if (files.length > 0) {
          handleFilesSelected(files);
        }
      })
      .catch((err) => {
        console.error('[App][overlay-drop]', err);
      });
  };

  const handleDownloadAll = useCallback(async () => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setIsExporting(true);
    setExportErrorCode(null);
    try {
      const outcome = await orch.exportCompleted(exportPresetRef.current);
      setLastExportSummary({
        filename: outcome.downloadFilename,
        bytes: outcome.totalBytes,
        elapsedMs: Math.round(outcome.elapsedMs),
        mode: outcome.mode,
      });
    } catch (err) {
      console.error('[App][download-all]', err);
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setIsExporting(false);
    }
  }, []);

  const handleDownloadSingle = useCallback(async (itemId: string) => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setExportingItemId(itemId);
    setExportErrorCode(null);
    try {
      const outcome = await orch.exportSingleItem(itemId, exportPresetRef.current);
      setLastExportSummary({
        filename: outcome.downloadFilename,
        bytes: outcome.totalBytes,
        elapsedMs: Math.round(outcome.elapsedMs),
        mode: outcome.mode,
      });
    } catch (err) {
      console.error(`[App][download-single:${itemId}]`, err);
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      setCompareModal((prev) =>
        prev && prev.itemId === itemId ? { ...prev, errorCode: code } : prev,
      );
    } finally {
      setExportingItemId(null);
    }
  }, []);

  const handleDownloadIncognitoChunk = async () => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setIsExporting(true);
    setExportErrorCode(null);
    try {
      const outcome = await orch.downloadIncognitoChunkAndContinue(exportPresetRef.current);
      if (outcome) {
        setLastExportSummary({
          filename: outcome.downloadFilename,
          bytes: outcome.totalBytes,
          elapsedMs: Math.round(outcome.elapsedMs),
          mode: outcome.mode,
        });
      }
    } catch (err) {
      console.error('[App][incognito-chunk]', err);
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
    try {
      await orch.recoverFromDeviceLost(async () => {
        bridge.terminate();
        resetLoadedState();
        return ensureModelLoaded(selectedModelRef.current, true);
      });
    } catch (err) {
      console.error('[App][reinit-gpu]', err);
      setExportErrorCode('WEBGPU_DEVICE_LOST');
    }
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
        preset: exportPresetRef.current,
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
      console.error(`[App][recover-session:${session.jobId}]`, err);
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDiscardSession = async (jobId: string) => {
    try {
      await purgeJobSession(jobId);
      setRecoverableSessions((prev) => prev.filter((s) => s.jobId !== jobId));
    } catch (err) {
      console.error(`[App][discard-session:${jobId}]`, err);
      setExportErrorCode('OPTICAL_FAILED');
    }
  };

  const handleClearModelCache = async () => {
    try {
      await handleClearCache();
    } catch (err) {
      console.error('[App][clear-cache]', err);
      setExportErrorCode('OPTICAL_FAILED');
    }
  };

  const handleCloseCompare = useCallback(() => {
    compareReqIdRef.current += 1;
    revokeCompareUrls();
    setCompareModal(null);
  }, [revokeCompareUrls]);

  const handleOpenCompare = useCallback(
    async (itemId: string) => {
      const orch = orchestratorRef.current;
      const opticalBridge = opticalBridgeRef.current;
      if (!orch || !opticalBridge) return;

      const existing = orch.getSnapshot().items.find((i) => i.itemId === itemId);
      if (!existing) return;

      if (!isModalOpenRef.current && document.activeElement instanceof HTMLElement) {
        modalTriggerRef.current = document.activeElement;
      }
      const reqId = ++compareReqIdRef.current;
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
        errorCode: null,
      });

      try {
        const prepared = await orch.prepareItemForEditing(itemId);
        if (compareReqIdRef.current !== reqId) return;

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
        if (compareReqIdRef.current !== reqId) return;

        // Route HEIC/HEIF, animated images, and oversized/downscaled originals through the Worker
        // preview renderer so non-Safari browsers show crisp originals without Main-Thread 4K+ decode.
        const isHeic = isHeicLikeFile(prepared.file);
        const isAnimated = prepared.item.warnings.includes('ANIMATED_FIRST_FRAME_EXTRACTED');
        const isDownscaled = prepared.item.warnings.includes('DOWNSCALED_LARGE_IMAGE');
        const origW = prepared.item.originalWidth ?? prepared.item.width ?? 0;
        const origH = prepared.item.originalHeight ?? prepared.item.height ?? 0;
        const isOversized =
          origW > COMPARE_MAX_DIRECT_EDGE_PX ||
          origH > COMPARE_MAX_DIRECT_EDGE_PX ||
          (prepared.item.width ?? 0) > COMPARE_MAX_DIRECT_EDGE_PX ||
          (prepared.item.height ?? 0) > COMPARE_MAX_DIRECT_EDGE_PX;

        let originalSource: Blob = prepared.file;
        const previewBridge = opticalBridge as PreviewableOpticalBridge;
        if (
          (isHeic || isAnimated || isDownscaled || isOversized) &&
          typeof previewBridge.renderOriginalPreview === 'function'
        ) {
          try {
            const targetMaxEdge = Math.max(
              1,
              Math.min(
                COMPARE_MAX_DIRECT_EDGE_PX,
                Math.max(prepared.item.width ?? 2048, prepared.item.height ?? 2048),
              ),
            );
            const preview = await previewBridge.renderOriginalPreview({
              file: prepared.file,
              maxLongEdgePx: targetMaxEdge,
            });
            if (compareReqIdRef.current !== reqId) return;
            originalSource = new Blob([preview.previewBuffer], { type: preview.mimeType });
          } catch (previewErr) {
            console.warn(`[App][compare-preview-fallback:${itemId}]`, previewErr);
          }
        }
        if (compareReqIdRef.current !== reqId) return;

        let cutoutUrl: string | null = null;
        let originalUrl: string | null = null;
        try {
          const cutoutBlob = new Blob([exported.outputBuffer], { type: 'image/png' });
          cutoutUrl = URL.createObjectURL(cutoutBlob);
          originalUrl = URL.createObjectURL(originalSource);
        } catch (urlErr) {
          if (cutoutUrl) URL.revokeObjectURL(cutoutUrl);
          if (originalUrl) URL.revokeObjectURL(originalUrl);
          throw urlErr;
        }

        if (compareReqIdRef.current !== reqId) {
          URL.revokeObjectURL(cutoutUrl);
          URL.revokeObjectURL(originalUrl);
          return;
        }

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
          errorCode: null,
        });
      } catch (err) {
        if (compareReqIdRef.current !== reqId) return;
        console.error(`[App][open-compare:${itemId}]`, err);
        const code: BatchErrorCode =
          err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
        setExportErrorCode(code);
        handleCloseCompare();
      }
    },
    [handleCloseCompare, revokeCompareUrls],
  );

  const handleReprocessInCompare = useCallback(
    async (itemId: string, nextSettings: MattingSettings): Promise<boolean> => {
      const orch = orchestratorRef.current;
      const opticalBridge = opticalBridgeRef.current;
      if (!orch || !opticalBridge) return false;

      const reqId = ++compareReqIdRef.current;
      setCompareModal((prev) =>
        prev && prev.itemId === itemId ? { ...prev, isReprocessing: true, errorCode: null } : prev,
      );
      setExportErrorCode(null);

      try {
        const updated = await orch.reprocessItem(itemId, nextSettings);
        if (compareReqIdRef.current !== reqId) return false;
        if (!updated) {
          const failCode = orch.getLastReprocessErrorCode() ?? 'OPTICAL_FAILED';
          setCompareModal((prev) =>
            prev && prev.itemId === itemId
              ? { ...prev, isReprocessing: false, errorCode: failCode }
              : prev,
          );
          return false;
        }

        const prepared = await orch.prepareItemForEditing(itemId);
        if (compareReqIdRef.current !== reqId) return false;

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
        if (compareReqIdRef.current !== reqId) return false;

        const nextCutoutUrl = URL.createObjectURL(
          new Blob([exported.outputBuffer], { type: 'image/png' }),
        );
        if (compareReqIdRef.current !== reqId) {
          URL.revokeObjectURL(nextCutoutUrl);
          return false;
        }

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
                errorCode: null,
              }
            : prev,
        );
        return true;
      } catch (err) {
        if (compareReqIdRef.current !== reqId) return false;
        console.error(`[App][reprocess-compare:${itemId}]`, err);
        const code: BatchErrorCode =
          err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
        setExportErrorCode(code);
        setCompareModal((prev) =>
          prev && prev.itemId === itemId
            ? { ...prev, isReprocessing: false, errorCode: code }
            : prev,
        );
        return false;
      }
    },
    [],
  );

  const handleQuickSolidRecut = useCallback(async (itemId: string) => {
    const orch = orchestratorRef.current;
    if (!orch) return;
    setExportErrorCode(null);
    try {
      await orch.reprocessItem(itemId, {
        mode: 'solid_graphic',
        solidTolerance: mattingSettingsRef.current.solidTolerance,
        removeInteriorHoles: mattingSettingsRef.current.removeInteriorHoles,
      });
    } catch (err) {
      console.error(`[App][quick-solid-recut:${itemId}]`, err);
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
    }
  }, []);

  const handleCloseBrush = useCallback(() => {
    brushReqIdRef.current += 1;
    brushBufferStore.clear();
    setBrushHasUnsavedEdits(false);
    const active = brushModalRef.current;
    const scope = active ? { jobId: active.jobId, itemId: active.itemId } : undefined;
    void opticalBridgeRef.current?.closeBrushSession(scope).catch((err) => {
      console.warn('[App][close-brush]', err);
    });
    setBrushModal(null);
  }, []);

  const handleOpenBrush = useCallback(
    async (itemId: string) => {
      const orch = orchestratorRef.current;
      const opticalBridge = opticalBridgeRef.current;
      if (!orch || !opticalBridge) return;

      const snap = orch.getSnapshot();
      if (snap.status === 'running') return;
      const existing = snap.items.find((i) => i.itemId === itemId);
      if (!existing?.width || !existing.height) return;

      if (!isModalOpenRef.current && document.activeElement instanceof HTMLElement) {
        modalTriggerRef.current = document.activeElement;
      }

      // Close CompareViewport cleanly if transitioning from Compare -> Brush
      handleCloseCompare();
      const reqId = ++brushReqIdRef.current;
      setExportErrorCode(null);
      setBrushHasUnsavedEdits(false);
      brushBufferStore.clear();

      setBrushModal({
        jobId: snap.jobId,
        itemId,
        filename: existing.filename,
        savedToOpfs: existing.savedToOpfs,
        sessionMeta: null,
        isLoading: true,
        isSaving: false,
      });

      try {
        const prepared = await orch.prepareItemForEditing(itemId);
        if (brushReqIdRef.current !== reqId) return;

        const opened = await opticalBridge.openBrushSession({
          jobId: prepared.jobId,
          itemId: prepared.item.itemId,
          file: prepared.file,
          targetWidth: prepared.item.width ?? existing.width,
          targetHeight: prepared.item.height ?? existing.height,
          basePngBuffer: prepared.basePngBuffer,
          maskLz4Buffer: prepared.maskLz4Buffer,
        });

        if (brushReqIdRef.current !== reqId) {
          void opticalBridge
            .closeBrushSession({ jobId: prepared.jobId, itemId: prepared.item.itemId })
            .catch((closeErr) => {
              console.warn('[App][brush-open-cancel]', closeErr);
            });
          return;
        }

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
        if (brushReqIdRef.current !== reqId) return;
        console.error(`[App][open-brush:${itemId}]`, err);
        const code: BatchErrorCode =
          err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
        setExportErrorCode(code);
        handleCloseBrush();
      }
    },
    [handleCloseBrush, handleCloseCompare],
  );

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

    const reqId = ++brushReqIdRef.current;
    const { jobId, itemId } = brushModal;
    setBrushModal((prev) => (prev ? { ...prev, isSaving: true } : null));
    try {
      const committed = await bridge.commitBrushSession({
        jobId,
        itemId,
        thumbMaxPx: 300,
        saveToOpfs: !orch.getSnapshot().isBoundedMemoryMode,
      });
      if (brushReqIdRef.current !== reqId) return;

      await orch.applyBrushCommit(itemId, committed);
      if (brushReqIdRef.current !== reqId) return;

      brushBufferStore.clear();
      setBrushHasUnsavedEdits(false);
      setBrushModal(null);
    } catch (err) {
      if (brushReqIdRef.current !== reqId) return;
      console.error(`[App][commit-brush:${itemId}]`, err);
      const code: BatchErrorCode = err instanceof OpticalWorkerError ? err.code : 'OPTICAL_FAILED';
      setExportErrorCode(code);
      handleCloseBrush();
    }
  };

  const handlePauseBatch = useCallback(() => {
    orchestratorRef.current?.pause();
  }, []);

  const handleResumeBatch = useCallback(() => {
    void orchestratorRef.current?.startOrResume().catch((err) => {
      console.error('[App][resume-batch]', err);
      setExportErrorCode('OPTICAL_FAILED');
    });
  }, []);

  const handleClearBatch = useCallback(async () => {
    handleCloseCompare();
    handleCloseBrush();
    setLastExportSummary(null);
    setExportErrorCode(null);
    try {
      await orchestratorRef.current?.clearBatch();
    } catch (err) {
      console.error('[App][clear-batch]', err);
      setExportErrorCode('OPTICAL_FAILED');
    }
  }, [handleCloseBrush, handleCloseCompare]);

  const handleDismissExportSummary = useCallback(() => {
    setLastExportSummary(null);
  }, []);

  const handleOpenCompareClick = useCallback(
    (itemId: string) => {
      void handleOpenCompare(itemId);
    },
    [handleOpenCompare],
  );

  const handleOpenBrushClick = useCallback(
    (itemId: string) => {
      void handleOpenBrush(itemId);
    },
    [handleOpenBrush],
  );

  const handleQuickSolidRecutClick = useCallback(
    (itemId: string) => {
      void handleQuickSolidRecut(itemId);
    },
    [handleQuickSolidRecut],
  );

  const handleDownloadSingleClick = useCallback(
    (itemId: string) => {
      void handleDownloadSingle(itemId);
    },
    [handleDownloadSingle],
  );

  const handleDownloadAllClick = useCallback(() => {
    void handleDownloadAll();
  }, [handleDownloadAll]);

  const handleClearBatchClick = useCallback(() => {
    void handleClearBatch();
  }, [handleClearBatch]);

  const hasBatchItems = Boolean(batchSnapshot && batchSnapshot.totalCount > 0);
  const showModelStrip = isLoadingModel || Boolean(modelErrorCode);

  const modelStripLabel = modelErrorCode
    ? t(modelErrorCode, locale)
    : downloadProgress?.stage === 'downloading'
      ? t('MODEL_DOWNLOADING', locale)
      : downloadProgress?.stage === 'retrying'
        ? t('MODEL_RETRYING', locale)
        : downloadProgress?.stage === 'verifying'
          ? t('MODEL_VERIFYING', locale)
          : t('MODEL_LOADING', locale);

  const modelProgressStrip = showModelStrip ? (
    <div
      data-testid="model-progress-strip"
      role={modelErrorCode ? 'alert' : 'status'}
      className="studio-card animate-studio-fade-in overflow-hidden rounded-xl px-4 py-2.5"
      style={{
        borderColor: modelErrorCode ? 'rgba(239, 68, 68, 0.45)' : 'rgba(59, 130, 246, 0.35)',
        backgroundColor: modelErrorCode ? 'var(--status-error-soft)' : 'var(--bg-surface)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs font-medium">
          {modelErrorCode ? (
            <AlertCircle size={15} className="shrink-0 text-[var(--status-error-text)]" />
          ) : (
            <Loader2 size={15} className="shrink-0 animate-spin text-[var(--accent-text)]" />
          )}
          <span
            style={{
              color: modelErrorCode ? 'var(--status-error-text)' : 'var(--text-primary)',
            }}
          >
            {modelStripLabel}
          </span>
        </div>

        <div className="flex items-center gap-3">
          {downloadProgress && downloadProgress.totalBytes > 0 && !modelErrorCode && (
            <span className="font-mono-metrics text-[11px] text-[var(--text-secondary)]">
              {formatMiB(downloadProgress.loadedBytes)} / {formatMiB(downloadProgress.totalBytes)} (
              {downloadProgress.percent}%)
            </span>
          )}

          {modelErrorCode && (
            <button
              type="button"
              disabled={isLoadingModel || !capabilities}
              onClick={() => void ensureModelLoaded(selectedModel, true)}
              aria-label={t('MODEL_RELOAD_BTN', locale)}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--status-error)]/45 bg-[var(--bg-surface)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--status-error)] disabled:opacity-50"
            >
              <RefreshCw size={13} />
              <span>{t('MODEL_RELOAD_BTN', locale)}</span>
            </button>
          )}
        </div>
      </div>

      {!modelErrorCode && (
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
          <div
            role="progressbar"
            aria-label={modelStripLabel}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              downloadProgress && downloadProgress.totalBytes > 0
                ? downloadProgress.percent
                : undefined
            }
            className="studio-shimmer h-full rounded-full bg-[var(--accent-primary)] transition-all duration-150"
            style={{
              width: `${
                downloadProgress && downloadProgress.totalBytes > 0
                  ? Math.max(4, downloadProgress.percent)
                  : 35
              }%`,
            }}
          />
        </div>
      )}
    </div>
  ) : null;

  const recoveryBanners = (
    <RecoveryBanner
      locale={locale}
      recoverableSessions={recoverableSessions}
      deviceLost={Boolean(batchSnapshot?.deviceLost)}
      completedCountOnDeviceLost={batchSnapshot?.exportableCount ?? 0}
      incognitoPausedCount={
        batchSnapshot?.status === 'paused_incognito_chunk'
          ? batchSnapshot.pendingIncognitoChunkCount
          : 0
      }
      quotaExceededMidBatch={Boolean(batchSnapshot?.quotaExceededMidBatch)}
      isBusy={isExporting || isLoadingModel}
      onRecoverSession={(session) => void handleRecoverSession(session)}
      onDiscardSession={(jobId) => void handleDiscardSession(jobId)}
      onDownloadDeviceLostCompleted={handleDownloadAllClick}
      onReinitGpuAndResume={() => void handleReinitGpuAndResume()}
      onDownloadIncognitoChunk={() => void handleDownloadIncognitoChunk()}
    />
  );

  const exportErrorCallout = exportErrorCode ? (
    <div
      data-testid="export-error"
      role="alert"
      className="animate-studio-fade-in flex items-center justify-between gap-3 rounded-xl border border-[var(--status-error)]/40 bg-[var(--status-error-soft)] px-4 py-2.5 text-xs font-medium text-[var(--status-error-text)]"
    >
      <div className="flex items-center gap-2.5">
        <AlertCircle size={15} className="shrink-0" />
        <span>{t(exportErrorCode, locale)}</span>
      </div>
      <button
        type="button"
        onClick={() => setExportErrorCode(null)}
        aria-label={t('BATCH_EXPORT_DISMISS', locale)}
        className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--status-error-text)] transition hover:bg-[var(--status-error)]/15"
      >
        <X size={14} />
      </button>
    </div>
  ) : null;

  return (
    <div className="min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Main Studio Shell (marked inert while fullscreen Compare/Brush modal is active) */}
      <div className="flex min-h-screen flex-col" inert={isModalOpen || undefined}>
        {/* Sticky 56px Glass Studio Header */}
        <header className="studio-glass-header sticky top-0 z-40 h-14">
          <div className="mx-auto flex h-full w-full max-w-7xl items-center justify-between gap-2 px-3.5 sm:gap-3 sm:px-6">
            <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
              <LogoMark size={28} />
              <span className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)] sm:text-[15px]">
                {t('APP_TITLE', locale)}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
              <HardwareStatusBadge
                capabilities={capabilities}
                locale={locale}
                selectedModel={selectedModel}
                onSelectModel={handleSelectModel}
                disabled={isLoadingModel || isRunning || isExporting}
                downloadProgress={downloadProgress}
                loadedModelId={loadedModelId}
                activeProvider={activeProvider}
                lastModelLoadMs={lastModelLoadMs}
                lastModelFromCache={lastModelFromCache}
                modelErrorCode={modelErrorCode}
                isLoadingModel={isLoadingModel}
                onLoadModel={() => void ensureModelLoaded(selectedModel, true)}
                onClearCache={() => void handleClearModelCache()}
                diagnostics={{
                  isIsolated,
                  health,
                  healthError,
                  ortWasmBaseUrl: assetConfig.ortWasmBaseUrl,
                  modelBaseUrlConfigured: Boolean(assetConfig.modelBaseUrl),
                }}
              />

              <span
                title={t('PRIVACY_BADGE', locale)}
                className="hidden items-center gap-1.5 rounded-full border border-[var(--status-ok)]/25 bg-[var(--status-ok-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--status-ok)] md:inline-flex"
              >
                <ShieldCheck size={13} />
                <span>{t('HERO_BADGE_PRIVACY', locale)}</span>
              </span>

              <button
                type="button"
                data-testid="lang-toggle-btn"
                onClick={handleToggleLocale}
                aria-label={`${t('LANG_TOGGLE_LABEL', locale)} (${t('LANG_ACTIVE_LABEL', locale)})`}
                className="inline-flex min-h-[36px] cursor-pointer items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px] font-semibold transition hover:border-[var(--border-strong)]"
              >
                <span
                  className="rounded-md px-1.5 py-1 transition sm:px-2"
                  style={{
                    backgroundColor: locale === 'en' ? 'var(--bg-elevated)' : 'transparent',
                    color: locale === 'en' ? 'var(--text-primary)' : 'var(--text-muted)',
                  }}
                >
                  EN
                </span>
                <span
                  className="rounded-md px-1.5 py-1 transition sm:px-2"
                  style={{
                    backgroundColor: locale === 'vi' ? 'var(--bg-elevated)' : 'transparent',
                    color: locale === 'vi' ? 'var(--text-primary)' : 'var(--text-muted)',
                  }}
                >
                  VI
                </span>
              </button>
            </div>
          </div>
        </header>

        {/* Main Content: Above-the-Fold Hero (Empty) -> Wide Production Studio Workspace (Active) */}
        {!hasBatchItems ? (
          <main className="bg-studio-hero-glow flex flex-1 flex-col">
            <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 pt-6 pb-8 sm:px-6 sm:pt-7">
              {(recoverableSessions.length > 0 ||
                Boolean(batchSnapshot?.deviceLost) ||
                Boolean(batchSnapshot?.quotaExceededMidBatch) ||
                showModelStrip ||
                Boolean(exportErrorCode)) && (
                <div className="mb-4 flex flex-col gap-2.5">
                  {recoveryBanners}
                  {modelProgressStrip}
                  {exportErrorCallout}
                </div>
              )}

              <section className="mx-auto w-full max-w-4xl text-center">
                <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-3xl lg:text-[2.125rem] lg:leading-[1.18]">
                  {t('HERO_TITLE', locale)}
                </h1>
                <p className="mx-auto mt-2 max-w-2xl text-xs leading-relaxed text-[var(--text-secondary)] sm:text-sm">
                  {t('HERO_SUBTITLE', locale)}
                </p>
              </section>

              <div className="mt-5 sm:mt-6">
                <BatchDropzone
                  variant="hero"
                  locale={locale}
                  disabled={!capabilities || isLoadingModel}
                  recommendedBatchSize={capabilities?.recommendedBatchSize ?? 100}
                  maxLongEdgePx={capabilities?.maxLongEdgePx ?? 6000}
                  currentTotalCount={0}
                  enablePass2={enablePass2}
                  preserveExistingAlpha={preserveExistingAlpha}
                  mattingSettings={mattingSettings}
                  onTogglePass2={handleTogglePass2}
                  onTogglePreserveAlpha={handleTogglePreserveAlpha}
                  onChangeMattingSettings={handleChangeMattingSettings}
                  onFilesSelected={handleFilesSelected}
                />
              </div>

              {/* 3-Column Trust & Value Strip */}
              <section
                aria-label={t('PRIVACY_BADGE', locale)}
                className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3"
              >
                <div className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)]/70 px-4 py-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--status-ok)]/25 bg-[var(--status-ok-soft)] text-[var(--status-ok)]">
                    <ShieldCheck size={16} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('HERO_BADGE_PRIVACY', locale)}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                      {t('TRUST_PRIVACY_DESC', locale)}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)]/70 px-4 py-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-primary)]/25 bg-[var(--accent-soft)] text-[var(--accent-text)]">
                    <Layers size={16} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('HERO_BADGE_BATCH', locale)}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                      {t('TRUST_BATCH_DESC', locale)}
                    </p>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)]/70 px-4 py-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--status-warn)]/25 bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
                    <Sparkles size={16} />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-[var(--text-primary)]">
                      {t('HERO_BADGE_COMMERCIAL', locale)}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-secondary)]">
                      {t('TRUST_COMMERCIAL_DESC', locale)}
                    </p>
                  </div>
                </div>
              </section>
            </div>
          </main>
        ) : (
          <main className="flex flex-1 flex-col">
            <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 px-4 py-5 sm:px-6">
              <h1 className="sr-only">{t('APP_TITLE', locale)}</h1>

              {recoveryBanners}
              {modelProgressStrip}
              {exportErrorCallout}

              <BatchDropzone
                variant="compact"
                locale={locale}
                disabled={!capabilities || isLoadingModel}
                recommendedBatchSize={capabilities?.recommendedBatchSize ?? 100}
                maxLongEdgePx={capabilities?.maxLongEdgePx ?? 6000}
                currentTotalCount={batchSnapshot?.totalCount ?? 0}
                enablePass2={enablePass2}
                preserveExistingAlpha={preserveExistingAlpha}
                mattingSettings={mattingSettings}
                onTogglePass2={handleTogglePass2}
                onTogglePreserveAlpha={handleTogglePreserveAlpha}
                onChangeMattingSettings={handleChangeMattingSettings}
                onFilesSelected={handleFilesSelected}
              />

              <ExportPresetToolbar
                compact={true}
                locale={locale}
                preset={exportPreset}
                disabled={isExporting}
                onChange={setExportPreset}
              />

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
                  onPause={handlePauseBatch}
                  onResume={handleResumeBatch}
                  onClear={handleClearBatchClick}
                  onDownloadAll={handleDownloadAllClick}
                  onDownloadSingle={handleDownloadSingleClick}
                  onInspectItem={handleOpenCompareClick}
                  onRefineItem={handleOpenBrushClick}
                  onQuickSolidRecut={handleQuickSolidRecutClick}
                  onDismissExportSummary={handleDismissExportSummary}
                />
              )}
            </div>
          </main>
        )}

        {/* Minimal Production Studio Footer */}
        <footer className="mt-auto border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
          <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-[var(--text-muted)] sm:px-6">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck size={13} className="text-[var(--status-ok)]" />
              <span>{t('FOOTER_LOCAL_NOTICE', locale)}</span>
            </span>
            <div className="flex flex-wrap items-center gap-4">
              <a
                href="https://github.com/nata2232/Batch-Background-Remover-RustWASM"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[36px] items-center gap-1.5 text-[var(--text-secondary)] underline decoration-[var(--border-subtle)] underline-offset-4 transition hover:text-[var(--text-primary)]"
              >
                <GitHubMark size={13} />
                <span>{t('FOOTER_GITHUB_LINK', locale)}</span>
              </a>
              <a
                href="/THIRD_PARTY_NOTICES.txt"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[36px] items-center gap-1.5 text-[var(--text-secondary)] underline decoration-[var(--border-subtle)] underline-offset-4 transition hover:text-[var(--text-primary)]"
              >
                <span>{t('THIRD_PARTY_LICENSES_LINK', locale)}</span>
                <ExternalLink size={12} />
              </a>
            </div>
          </div>
        </footer>
      </div>

      {/* Global Window Drag-and-Drop Frosted Overlay */}
      {isGlobalDragging && canAcceptFiles && (
        <section
          data-testid="global-drag-overlay"
          aria-label={t('GLOBAL_DRAG_OVERLAY_TITLE', locale)}
          onDragOver={handleGlobalOverlayDragOver}
          onDragLeave={handleGlobalOverlayDragLeave}
          onDrop={handleGlobalOverlayDrop}
          className="animate-studio-fade-in fixed inset-0 z-50 flex items-center justify-center bg-[#0B0D12]/80 p-6 backdrop-blur-md"
        >
          <div className="pointer-events-none flex w-full max-w-lg flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent-primary)] bg-[var(--bg-glass-elevated)] px-8 py-12 text-center shadow-[0_0_48px_var(--accent-glow)]">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-text)]">
              <UploadCloud size={32} />
            </div>
            <p className="mt-4 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              {t('GLOBAL_DRAG_OVERLAY_TITLE', locale)}
            </p>
            <p className="mt-1.5 text-xs text-[var(--text-secondary)]">
              {t('GLOBAL_DRAG_OVERLAY_SUBTITLE', locale)}
            </p>
          </div>
        </section>
      )}

      {/* Non-Intrusive Clipboard Paste Toast */}
      {pasteToastCount > 0 && (
        <div
          data-testid="paste-toast"
          role="status"
          aria-live="polite"
          className="studio-glass-panel animate-studio-fade-in fixed right-4 bottom-4 z-40 flex items-center gap-2.5 rounded-xl border-[var(--status-ok)]/35 px-3.5 py-2 text-xs text-[var(--text-primary)] sm:right-6 sm:bottom-6"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--status-ok-soft)] text-[var(--status-ok)]">
            <Clipboard size={14} />
          </span>
          <span className="font-medium">{t('PASTE_ADDED_TOAST', locale)}</span>
          {pasteToastCount > 1 && (
            <span className="font-mono-metrics rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--status-ok)]">
              +{pasteToastCount}
            </span>
          )}
          <button
            type="button"
            onClick={dismissPasteToast}
            aria-label={t('BATCH_EXPORT_DISMISS', locale)}
            className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Non-Intrusive Unsupported Clipboard Paste Warning Toast */}
      {pasteUnsupportedToast && pasteToastCount === 0 && (
        <div
          data-testid="paste-unsupported-toast"
          role="status"
          aria-live="polite"
          className="studio-glass-panel animate-studio-fade-in fixed right-4 bottom-4 z-40 flex items-center gap-2.5 rounded-xl border-[var(--status-warn)]/40 px-3.5 py-2 text-xs text-[var(--text-primary)] sm:right-6 sm:bottom-6"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--status-warn-soft)] text-[var(--status-warn)]">
            <AlertTriangle size={14} />
          </span>
          <span className="font-medium text-[var(--status-warn)]">
            {t('PASTE_UNSUPPORTED_TOAST', locale)}
          </span>
          <button
            type="button"
            onClick={dismissPasteUnsupportedToast}
            aria-label={t('BATCH_EXPORT_DISMISS', locale)}
            className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {compareModal && (
        <StudioErrorBoundary
          variant="modal"
          locale={locale}
          triggerRef={modalTriggerRef}
          onReset={handleCloseCompare}
        >
          <CompareViewport
            locale={locale}
            filename={compareModal.filename}
            width={compareModal.width}
            height={compareModal.height}
            originalUrl={compareModal.originalUrl}
            cutoutUrl={compareModal.cutoutUrl}
            isLoading={compareModal.isLoading}
            isReprocessing={compareModal.isReprocessing}
            isBatchRunning={isRunning}
            isDownloading={exportingItemId === compareModal.itemId}
            errorCode={compareModal.errorCode}
            onDismissError={() =>
              setCompareModal((prev) => (prev ? { ...prev, errorCode: null } : null))
            }
            triggerRef={modalTriggerRef}
            solidBgDetected={compareModal.solidBgDetected}
            currentMattingMode={compareModal.mattingMode}
            resolvedMattingMode={compareModal.resolvedMattingMode}
            autoModeReason={compareModal.autoModeReason}
            defaultSolidTolerance={mattingSettings.solidTolerance}
            defaultRemoveInteriorHoles={mattingSettings.removeInteriorHoles}
            initialBackdrop={inspectBackdrop}
            onBackdropChange={setInspectBackdrop}
            onClose={handleCloseCompare}
            onOpenBrush={() => void handleOpenBrush(compareModal.itemId)}
            onDownload={() => void handleDownloadSingle(compareModal.itemId)}
            onReprocess={(settings) => handleReprocessInCompare(compareModal.itemId, settings)}
          />
        </StudioErrorBoundary>
      )}

      {brushModal && (
        <StudioErrorBoundary
          variant="modal"
          locale={locale}
          triggerRef={modalTriggerRef}
          onReset={handleCloseBrush}
        >
          <BrushRefineModal
            locale={locale}
            filename={brushModal.filename}
            initialBackdrop={inspectBackdrop}
            onBackdropChange={setInspectBackdrop}
            sessionMeta={brushModal.sessionMeta}
            isLoading={brushModal.isLoading}
            isSaving={brushModal.isSaving}
            triggerRef={modalTriggerRef}
            onDirtyChange={setBrushHasUnsavedEdits}
            onApplyStroke={handleApplyBrushStroke}
            onUndo={handleUndoBrushStroke}
            onCommit={handleCommitBrush}
            onCancel={handleCloseBrush}
          />
        </StudioErrorBoundary>
      )}
    </div>
  );
}
export default App;
