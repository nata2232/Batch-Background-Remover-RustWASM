import {
  type ComponentProps,
  type ComponentType,
  type DragEvent as ReactDragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { BatchDropzone } from './components/BatchDropzone';
import { BatchQueueGrid } from './components/BatchQueueGrid';
import { BrushRefineModal, type BrushSessionMeta } from './components/BrushRefineModal';
import { CompareViewport } from './components/CompareViewport';
import { ExportPresetToolbar } from './components/ExportPresetToolbar';
import { HardwareStatusBadge } from './components/HardwareStatusBadge';
import {
  AlertCircle,
  Clipboard,
  ExternalLink,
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
import { BatchOrchestrator } from './core/batchOrchestrator';
import { brushBufferStore } from './core/brushBufferStore';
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

// Shared Wave 2 optional prop contracts (zero-runtime-overhead typed views compatible before & after merge)
const StudioBatchDropzone: ComponentType<
  ComponentProps<typeof BatchDropzone> & {
    variant?: 'hero' | 'compact';
  }
> = BatchDropzone;

const StudioExportPresetToolbar: ComponentType<
  ComponentProps<typeof ExportPresetToolbar> & {
    compact?: boolean;
  }
> = ExportPresetToolbar;

const StudioBatchQueueGrid: ComponentType<
  ComponentProps<typeof BatchQueueGrid> & {
    onAddFiles?: (files: File[]) => void;
    addDisabled?: boolean;
    onDismissExportSummary?: () => void;
  }
> = BatchQueueGrid;

const StudioCompareViewport: ComponentType<
  ComponentProps<typeof CompareViewport> & {
    onBackdropChange?: (backdrop: InspectBackdrop) => void;
  }
> = CompareViewport;

const StudioBrushRefineModal: ComponentType<
  ComponentProps<typeof BrushRefineModal> & {
    onBackdropChange?: (backdrop: InspectBackdrop) => void;
  }
> = BrushRefineModal;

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

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer?.types) return false;
  return Array.from(dataTransfer.types).includes('Files');
}

async function readEntryRecursively(entry: FileSystemEntryLike, out: File[]): Promise<void> {
  if (entry.isFile && typeof entry.file === 'function') {
    await new Promise<void>((resolve) => {
      entry.file?.(
        (file) => {
          out.push(file);
          resolve();
        },
        () => resolve(),
      );
    });
    return;
  }

  if (entry.isDirectory && typeof entry.createReader === 'function') {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise<FileSystemEntryLike[]>((resolve) => {
        reader.readEntries(
          (entries) => resolve(entries),
          () => resolve([]),
        );
      });
      if (batch.length === 0) break;
      for (const child of batch) {
        await readEntryRecursively(child, out);
      }
    }
  }
}

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    const entries: FileSystemEntryLike[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => FileSystemEntryLike | null;
      };
      const entry = item.webkitGetAsEntry?.();
      if (entry) {
        entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const collected: File[] = [];
      for (const entry of entries) {
        await readEntryRecursively(entry, collected);
      }
      if (collected.length > 0) {
        return collected;
      }
    }
  }
  return Array.from(dataTransfer.files);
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

  const [isGlobalDragging, setIsGlobalDragging] = useState<boolean>(false);
  const [pasteToastCount, setPasteToastCount] = useState<number>(0);

  const inferenceBridgeRef = useRef<InferenceBridge | null>(null);
  const opticalBridgeRef = useRef<OpticalBridge | null>(null);
  const orchestratorRef = useRef<BatchOrchestrator | null>(null);
  const capabilitiesRef = useRef<HardwareCapabilities | null>(null);
  const enablePass2Ref = useRef<boolean>(true);
  const preserveAlphaRef = useRef<boolean>(true);
  const mattingSettingsRef = useRef<MattingSettings>(mattingSettings);
  const compareUrlsRef = useRef<string[]>([]);
  const pasteToastTimerRef = useRef<number | null>(null);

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
    capabilitiesRef,
  });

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

  const showPasteToast = useCallback((count: number) => {
    if (pasteToastTimerRef.current !== null) {
      window.clearTimeout(pasteToastTimerRef.current);
    }
    setPasteToastCount(count);
    pasteToastTimerRef.current = window.setTimeout(() => {
      pasteToastTimerRef.current = null;
      setPasteToastCount(0);
    }, 3200);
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
      ensureModelReady: () => ensureModelLoaded(selectedModelRef.current),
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
      dismissPasteToast();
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
    void orchestratorRef.current?.enqueueFiles(files);
  }, []);

  const isModalOpen = Boolean(compareModal || brushModal);
  const canAcceptFiles = Boolean(capabilities) && !isLoadingModel && !isModalOpen;

  // Global window drag-and-drop overlay activation (suppressed while inspection/brush modals are open)
  useEffect(() => {
    if (!canAcceptFiles) {
      setIsGlobalDragging(false);
      return;
    }

    const handleWindowDragEnter = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      setIsGlobalDragging(true);
    };

    const handleWindowDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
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
    window.addEventListener('dragend', handleWindowResetDrag);
    window.addEventListener('blur', handleWindowResetDrag);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('dragenter', handleWindowDragEnter);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('dragend', handleWindowResetDrag);
      window.removeEventListener('blur', handleWindowResetDrag);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [canAcceptFiles]);

  // Global clipboard paste (Ctrl+V / Cmd+V) to enqueue copied images immediately
  useEffect(() => {
    if (!canAcceptFiles) return;

    const handleWindowPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;

      const pastedFiles: File[] = [];
      const stamp = Date.now();
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item?.kind !== 'file') continue;
        const file = item.getAsFile();
        if (!file) continue;
        const isImage =
          file.type.startsWith('image/') ||
          /\.(png|jpe?g|webp|avif|heic|heif|bmp|gif)$/i.test(file.name);
        if (!isImage) continue;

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
      }
    };

    window.addEventListener('paste', handleWindowPaste);
    return () => window.removeEventListener('paste', handleWindowPaste);
  }, [canAcceptFiles, handleFilesSelected, showPasteToast]);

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
    void extractDroppedFiles(event.dataTransfer).then((files) => {
      if (files.length > 0) {
        handleFilesSelected(files);
      }
    });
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
      resetLoadedState();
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
            <AlertCircle size={15} className="shrink-0 text-[var(--status-error)]" />
          ) : (
            <Loader2 size={15} className="shrink-0 animate-spin text-[var(--accent-primary)]" />
          )}
          <span
            style={{
              color: modelErrorCode ? 'var(--status-error)' : 'var(--text-primary)',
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
  );

  const exportErrorCallout = exportErrorCode ? (
    <div
      data-testid="export-error"
      role="alert"
      className="animate-studio-fade-in flex items-center justify-between gap-3 rounded-xl border border-[var(--status-error)]/40 bg-[var(--status-error-soft)] px-4 py-2.5 text-xs font-medium text-[var(--status-error)]"
    >
      <div className="flex items-center gap-2.5">
        <AlertCircle size={15} className="shrink-0" />
        <span>{t(exportErrorCode, locale)}</span>
      </div>
      <button
        type="button"
        onClick={() => setExportErrorCode(null)}
        aria-label={t('BATCH_EXPORT_DISMISS', locale)}
        className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--status-error)] transition hover:bg-[var(--status-error)]/15"
      >
        <X size={14} />
      </button>
    </div>
  ) : null;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Sticky 56px Glass Studio Header */}
      <header className="studio-glass-header sticky top-0 z-40 h-14">
        <div className="mx-auto flex h-full w-full max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <LogoMark size={28} />
            <span className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)] sm:text-[15px]">
              {t('APP_TITLE', locale)}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-2.5">
            <HardwareStatusBadge
              variant="popover"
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
              onClearCache={() => void handleClearCache()}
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
              aria-label={t('LANG_TOGGLE_LABEL', locale)}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px] font-semibold transition hover:border-[var(--border-strong)]"
            >
              <span
                className="rounded-md px-2 py-1 transition"
                style={{
                  backgroundColor: locale === 'en' ? 'var(--bg-elevated)' : 'transparent',
                  color: locale === 'en' ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                EN
              </span>
              <span
                className="rounded-md px-2 py-1 transition"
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
              <StudioBatchDropzone
                variant="hero"
                locale={locale}
                disabled={!capabilities || isLoadingModel}
                recommendedBatchSize={capabilities?.recommendedBatchSize ?? 100}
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
                <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent-primary)]/25 bg-[var(--accent-soft)] text-[var(--accent-primary)]">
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

            <StudioBatchDropzone
              variant="compact"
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

            <StudioExportPresetToolbar
              compact={true}
              locale={locale}
              preset={exportPreset}
              disabled={isExporting}
              onChange={setExportPreset}
            />

            {batchSnapshot && (
              <StudioBatchQueueGrid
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
                onAddFiles={handleFilesSelected}
                addDisabled={!capabilities || isLoadingModel}
                onDismissExportSummary={() => setLastExportSummary(null)}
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
      </footer>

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
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] text-[var(--accent-primary)]">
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

      {compareModal && (
        <StudioCompareViewport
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
          onBackdropChange={setInspectBackdrop}
          onClose={handleCloseCompare}
          onOpenBrush={() => void handleOpenBrush(compareModal.itemId)}
          onDownload={() => void handleDownloadSingle(compareModal.itemId)}
          onReprocess={(settings) => void handleReprocessInCompare(compareModal.itemId, settings)}
        />
      )}

      {brushModal && (
        <StudioBrushRefineModal
          locale={locale}
          filename={brushModal.filename}
          initialBackdrop={inspectBackdrop}
          onBackdropChange={setInspectBackdrop}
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
