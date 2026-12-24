import { type InferenceBridge, InferenceWorkerError } from './inferenceBridge';
import {
  type ActiveJobLock,
  acquireJobLock,
  type BatchOpfsAdapter,
  createBrowserBatchOpfsAdapter,
  createJobId,
  type LockProvider,
} from './opfsSession';
import { type OpticalBridge, OpticalWorkerError } from './opticalBridge';
import type {
  BatchErrorCode,
  BatchItemMeta,
  BatchRunStatus,
  BatchSnapshot,
  CheckpointItemRecord,
  ExecutionProvider,
  ExportPreset,
  HardwareCapabilities,
  JobCheckpoint,
  MattingSettings,
  OpticalMatteResult,
  WorkerStatusCode,
} from './types';
import { type BatchExportOutcome, type ExportableBatchItem, exportBatchItems } from './zipExporter';

export const DEFAULT_MATTING_SETTINGS: MattingSettings = {
  mode: 'auto',
  solidTolerance: 1.35,
  removeInteriorHoles: false,
};

export interface BatchRunOptions {
  maxLongEdgePx: number;
  preserveExistingAlpha: boolean;
  enablePass2: boolean;
  isLowQuotaIncognito: boolean;
  incognitoChunkSize: number;
  thumbMaxPx?: number;
  matting: MattingSettings;
}

export interface BatchOrchestratorDeps {
  inferenceBridge: Pick<InferenceBridge, 'segmentImage' | 'setOnDeviceLost'> &
    Partial<Pick<InferenceBridge, 'getInitializedModelId'>>;
  opticalBridge: Pick<OpticalBridge, 'processMatte' | 'exportItem' | 'buildZip'> &
    Partial<Pick<OpticalBridge, 'writeOpfsFile' | 'deleteOpfsFile'>>;
  opfsStorage?: BatchOpfsAdapter;
  lockProvider?: LockProvider | null;
  ensureModelReady: (options?: { forceWasmFallback?: boolean }) => Promise<boolean>;
  createThumbUrl?: (pngBuffer: ArrayBuffer) => string;
  revokeThumbUrl?: (url: string) => void;
  setDocumentTitle?: (title: string) => void;
  getBaseDocumentTitle?: () => string;
  downloadFn?: (blobOrFile: Blob | File, filename: string) => void;
  now?: () => number;
}

type SnapshotListener = (snapshot: BatchSnapshot) => void;

function defaultCreateThumbUrl(pngBuffer: ArrayBuffer): string {
  const blob = new Blob([pngBuffer], { type: 'image/png' });
  return URL.createObjectURL(blob);
}

function defaultRevokeThumbUrl(url: string): void {
  URL.revokeObjectURL(url);
}

/**
 * O(1) RAM Sequential Batch Orchestrator:
 * - Keeps original `File` objects in a static `Map<itemId, File>` outside React state.
 * - Executes strictly sequentially via Promises (never `setTimeout`/`requestAnimationFrame`)
 *   so background tabs are never throttled while holding `navigator.locks` (`bg_job_<jobId>`).
 * - Isolates per-image errors without halting the batch.
 * - Supports Incognito / Low-Quota 10-image bounded chunking (auto-pause -> user gesture download
 *   -> flush RAM output buffers while retaining 300px thumbnails + original `File` refs).
 * - Supports `WebGPU device.lost` freeze & resume and OPFS `checkpoint.json` persistence.
 */
export class BatchOrchestrator {
  private readonly deps: BatchOrchestratorDeps;
  private readonly opfs: BatchOpfsAdapter;
  private readonly createThumbUrl: (buf: ArrayBuffer) => string;
  private readonly revokeThumbUrl: (url: string) => void;
  private readonly setDocumentTitle: (title: string) => void;
  private readonly baseTitle: string;
  private readonly now: () => number;

  private readonly sourceFiles = new Map<string, File>();
  private readonly inMemoryBasePngs = new Map<string, ArrayBuffer>();
  private readonly inMemoryMaskLz4s = new Map<string, ArrayBuffer>();
  private readonly thumbUrls = new Map<string, string>();
  private readonly pendingIncognitoItemIds: string[] = [];
  private readonly listeners = new Set<SnapshotListener>();

  /** O(1) single-slot cache of the most recent item's raw coarse AI mask for instant (<100ms) Solid-BG preset re-cuts. */
  private cachedAiMask: {
    itemId: string;
    originalWidth: number;
    originalHeight: number;
    width: number;
    height: number;
    maskWidth: number;
    maskHeight: number;
    maskBufferCopy: ArrayBuffer;
    warnings: BatchErrorCode[];
    pass2Applied: boolean;
    pass2IoU: number | null;
    aiElapsedMs: number;
  } | null = null;

  private jobId: string = createJobId();
  private jobCreatedAt: number = Date.now();
  private activeLock: ActiveJobLock | null = null;
  private items: BatchItemMeta[] = [];
  private status: BatchRunStatus = 'idle';
  private runOptions: BatchRunOptions = {
    maxLongEdgePx: 6000,
    preserveExistingAlpha: true,
    enablePass2: true,
    isLowQuotaIncognito: false,
    incognitoChunkSize: 10,
    thumbMaxPx: 300,
    matting: { ...DEFAULT_MATTING_SETTINGS },
  };

  private isBoundedMemoryMode = false;
  private hasWrittenToOpfs = false;
  private quotaExceededMidBatch = false;
  private flushedChunkCount = 0;
  private deviceLost = false;
  private activeProvider: ExecutionProvider | null = null;
  private activeItemId: string | null = null;
  private activeWorkerStatus: WorkerStatusCode = 'IDLE';

  private itemCounter = 0;
  private batchGeneration = 0;
  private starting = false;
  private loopRunning = false;
  private loopPromise: Promise<void> | null = null;
  private readonly pendingOpfsCleanupJobIds = new Set<string>();
  private reprocessChain: Promise<void> = Promise.resolve();
  private lastReprocessErrorCode: BatchErrorCode | null = null;
  private modelNeedsReinit = false;
  private forceWasmFallback = false;
  private pauseRequested = false;
  private disposed = false;

  private batchStartedAt: number | null = null;
  private totalElapsedMs = 0;
  private firstItemDurationMs: number | null = null;
  private postFirstDurationsMs: number[] = [];

  constructor(deps: BatchOrchestratorDeps) {
    this.deps = deps;
    const opticalWriteOpfs = deps.opticalBridge.writeOpfsFile;
    const workerWriteOpfs = opticalWriteOpfs
      ? (params: { path: string[]; data: ArrayBuffer; offset?: number; truncate?: boolean }) =>
          opticalWriteOpfs.call(deps.opticalBridge, params)
      : undefined;
    this.opfs = deps.opfsStorage ?? createBrowserBatchOpfsAdapter({ workerWriteOpfs });
    this.createThumbUrl = deps.createThumbUrl ?? defaultCreateThumbUrl;
    this.revokeThumbUrl = deps.revokeThumbUrl ?? defaultRevokeThumbUrl;
    this.now = deps.now ?? (() => Date.now());
    this.baseTitle =
      deps.getBaseDocumentTitle?.() ??
      (typeof document !== 'undefined' && document.title
        ? document.title
        : 'Batch Background Remover');
    this.setDocumentTitle =
      deps.setDocumentTitle ??
      ((title: string) => {
        if (typeof document !== 'undefined') {
          document.title = title;
        }
      });

    this.deps.inferenceBridge.setOnDeviceLost(() => {
      this.handleDeviceLost();
    });
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSourceFile(itemId: string): File | undefined {
    return this.sourceFiles.get(itemId);
  }

  getInMemoryBasePng(itemId: string): ArrayBuffer | undefined {
    return this.inMemoryBasePngs.get(itemId);
  }

  getLastReprocessErrorCode(): BatchErrorCode | null {
    return this.lastReprocessErrorCode;
  }

  configureFromCapabilities(
    caps: HardwareCapabilities,
    prefs: {
      enablePass2: boolean;
      preserveExistingAlpha: boolean;
      matting?: MattingSettings;
    },
  ): void {
    this.runOptions = {
      maxLongEdgePx: caps.maxLongEdgePx,
      preserveExistingAlpha: prefs.preserveExistingAlpha,
      enablePass2: prefs.enablePass2,
      isLowQuotaIncognito: caps.isLowQuotaIncognito,
      incognitoChunkSize: caps.incognitoChunkSize,
      thumbMaxPx: 300,
      matting: prefs.matting ? { ...prefs.matting } : { ...this.runOptions.matting },
    };
    if (caps.isLowQuotaIncognito) {
      this.isBoundedMemoryMode = true;
    }
    this.emit();
  }

  updateProcessingPrefs(prefs: {
    enablePass2?: boolean;
    preserveExistingAlpha?: boolean;
    matting?: MattingSettings;
  }): void {
    if (prefs.enablePass2 !== undefined) {
      this.runOptions.enablePass2 = prefs.enablePass2;
    }
    if (prefs.preserveExistingAlpha !== undefined) {
      this.runOptions.preserveExistingAlpha = prefs.preserveExistingAlpha;
    }
    if (prefs.matting !== undefined) {
      this.runOptions.matting = { ...prefs.matting };
    }
  }

  getSnapshot(): BatchSnapshot {
    let completedCount = 0;
    let exportableCount = 0;
    let failedCount = 0;
    let queuedCount = 0;
    for (const item of this.items) {
      if (item.status === 'done') {
        completedCount += 1;
        if (item.savedToOpfs || (!item.chunkFlushed && this.inMemoryBasePngs.has(item.itemId))) {
          exportableCount += 1;
        }
      } else if (item.status === 'error') {
        failedCount += 1;
      } else if (item.status === 'queued') {
        queuedCount += 1;
      }
    }

    const avgItemMs = this.computeAvgItemMs();
    const remaining = queuedCount + (this.activeItemId ? 1 : 0);
    const etaSeconds =
      avgItemMs !== null && remaining > 0 && this.status === 'running'
        ? Math.max(1, Math.round((avgItemMs * remaining) / 1000))
        : null;

    return {
      jobId: this.jobId,
      status: this.status,
      items: this.items.map((item) => ({ ...item, warnings: [...item.warnings] })),
      totalCount: this.items.length,
      completedCount,
      exportableCount,
      failedCount,
      queuedCount,
      pendingIncognitoChunkCount: this.pendingIncognitoItemIds.length,
      flushedChunkCount: this.flushedChunkCount,
      isBoundedMemoryMode: this.isBoundedMemoryMode,
      quotaExceededMidBatch: this.quotaExceededMidBatch,
      deviceLost: this.deviceLost,
      activeProvider: this.activeProvider,
      activeItemId: this.activeItemId,
      activeWorkerStatus: this.activeWorkerStatus,
      etaSeconds,
      avgItemMs,
      totalElapsedMs: this.totalElapsedMs,
    };
  }

  private computeAvgItemMs(): number | null {
    // Use post-image-1 moving average once >= 2 items complete (avoids cold shader compile skew),
    // while already giving an estimate immediately after the first image finishes.
    if (this.postFirstDurationsMs.length > 0) {
      const window = this.postFirstDurationsMs.slice(-8);
      const sum = window.reduce((acc, v) => acc + v, 0);
      return sum / window.length;
    }
    return this.firstItemDurationMs;
  }

  private syncDocumentTitle(): void {
    const total = this.items.length;
    if ((this.status === 'running' || this.status === 'paused_incognito_chunk') && total > 0) {
      let processed = 0;
      for (const item of this.items) {
        if (item.status === 'done' || item.status === 'error') processed += 1;
      }
      if (this.status === 'paused_incognito_chunk') {
        this.setDocumentTitle(`[⏸ ${processed}/${total}] ${this.baseTitle}`);
      } else {
        this.setDocumentTitle(`[${processed}/${total}] ${this.baseTitle}`);
      }
    } else {
      this.setDocumentTitle(this.baseTitle);
    }
  }

  private emit(): void {
    this.syncDocumentTitle();
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private isGenerationStale(gen: number): boolean {
    return this.disposed || this.batchGeneration !== gen;
  }

  private removeFromPendingIncognito(idsToRemove: ReadonlySet<string>): void {
    for (let i = this.pendingIncognitoItemIds.length - 1; i >= 0; i--) {
      const id = this.pendingIncognitoItemIds[i];
      if (id !== undefined && idsToRemove.has(id)) {
        this.pendingIncognitoItemIds.splice(i, 1);
      }
    }
  }

  private async ensureJobLock(expectedGen: number): Promise<void> {
    const targetJobId = this.jobId;
    if (this.activeLock && this.activeLock.jobId === targetJobId) {
      return;
    }
    const prevLock = this.activeLock;
    this.activeLock = null;
    await prevLock?.release();
    if (this.isGenerationStale(expectedGen) || this.jobId !== targetJobId) {
      return;
    }
    const lock = await acquireJobLock(targetJobId, this.deps.lockProvider);
    if (this.isGenerationStale(expectedGen) || this.jobId !== targetJobId) {
      await lock.release();
      return;
    }
    this.activeLock = lock;
  }

  private async persistCheckpoint(downloaded = false, expectedGen?: number): Promise<void> {
    if (expectedGen !== undefined && this.isGenerationStale(expectedGen)) return;
    if (!this.hasWrittenToOpfs && this.isBoundedMemoryMode) return;
    const completedItems: CheckpointItemRecord[] = [];
    for (const item of this.items) {
      if (item.status === 'done' && item.savedToOpfs && item.bbox && item.width && item.height) {
        completedItems.push({
          itemId: item.itemId,
          filename: item.filename,
          width: item.width,
          height: item.height,
          bbox: item.bbox,
          basePngBytes: item.basePngBytes,
          maskLz4Bytes: item.maskLz4Bytes,
          warnings: [...item.warnings],
        });
      }
    }
    if (completedItems.length === 0 && this.isBoundedMemoryMode) return;
    const checkpoint: JobCheckpoint = {
      jobId: this.jobId,
      createdAt: this.jobCreatedAt,
      updatedAt: this.now(),
      downloaded,
      totalCount: this.items.length,
      completedItems,
    };
    await this.opfs.writeCheckpoint(this.jobId, checkpoint);
  }

  /**
   * Appends files to the current batch queue and starts sequential processing immediately.
   * Original `File` objects stay strictly inside `this.sourceFiles` (never copied into React state).
   */
  async enqueueFiles(files: File[]): Promise<void> {
    if (files.length === 0 || this.disposed) return;

    if (this.items.length === 0) {
      this.jobId = createJobId();
      this.jobCreatedAt = this.now();
      this.isBoundedMemoryMode = this.runOptions.isLowQuotaIncognito;
      this.hasWrittenToOpfs = false;
      this.quotaExceededMidBatch = false;
      this.flushedChunkCount = 0;
      this.deviceLost = false;
      this.firstItemDurationMs = null;
      this.postFirstDurationsMs = [];
      this.totalElapsedMs = 0;
      this.batchStartedAt = this.now();
    }

    for (const file of files) {
      this.itemCounter += 1;
      const itemId = `item_${this.itemCounter}`;
      this.sourceFiles.set(itemId, file);
      this.items.push({
        itemId,
        filename: file.name,
        fileSizeBytes: file.size,
        status: 'queued',
        workerStatus: 'IDLE',
        errorCode: null,
        warnings: [],
        originalWidth: null,
        originalHeight: null,
        width: null,
        height: null,
        bbox: null,
        thumbUrl: null,
        basePngBytes: 0,
        maskLz4Bytes: 0,
        specklesRemoved: 0,
        solidBgDetected: false,
        mattingMode: this.runOptions.matting.mode,
        resolvedMattingMode:
          this.runOptions.matting.mode === 'solid_graphic' ? 'solid_graphic' : 'photo_ai',
        autoModeReason: 'MANUAL',
        savedToOpfs: false,
        chunkFlushed: false,
        pass2Applied: false,
        pass2IoU: null,
        aiElapsedMs: null,
        opticalElapsedMs: null,
      });
    }

    this.emit();

    if (
      !this.loopRunning &&
      !this.starting &&
      this.status !== 'paused' &&
      this.status !== 'paused_incognito_chunk' &&
      this.status !== 'paused_device_lost'
    ) {
      await this.startOrResume();
    }
  }

  async startOrResume(): Promise<void> {
    if (this.disposed || this.loopRunning || this.starting) return;
    const hasQueued = this.items.some((item) => item.status === 'queued');
    if (!hasQueued) {
      if (this.items.length > 0) {
        this.status = 'done';
        this.emit();
      }
      return;
    }

    const gen = this.batchGeneration;
    this.starting = true;
    this.pauseRequested = false;
    this.deviceLost = false;
    this.status = 'running';
    if (this.batchStartedAt === null) {
      this.batchStartedAt = this.now();
    }
    this.emit();

    let enteredLoop = false;
    try {
      await this.ensureJobLock(gen);
      if (this.isGenerationStale(gen) || this.pauseRequested || this.deviceLost) {
        if (!this.isGenerationStale(gen) && this.pauseRequested && this.status === 'running') {
          this.status = 'paused';
          this.emit();
        }
        return;
      }

      const ready = await this.deps.ensureModelReady(
        this.forceWasmFallback ? { forceWasmFallback: true } : undefined,
      );
      if (!ready || this.isGenerationStale(gen) || this.pauseRequested || this.deviceLost) {
        if (!this.isGenerationStale(gen) && this.status === 'running') {
          this.status = 'paused';
          this.emit();
        }
        return;
      }

      this.modelNeedsReinit = false;
      // Claim loopRunning before releasing starting so there is zero re-entrancy gap
      this.loopRunning = true;
      enteredLoop = true;
    } finally {
      this.starting = false;
      const currentStatus = this.status as BatchRunStatus;
      if (
        !enteredLoop &&
        !this.disposed &&
        !this.loopRunning &&
        this.batchGeneration !== gen &&
        !this.pauseRequested &&
        !this.deviceLost &&
        currentStatus !== 'paused' &&
        currentStatus !== 'paused_incognito_chunk' &&
        currentStatus !== 'paused_device_lost' &&
        this.items.some((item) => item.status === 'queued')
      ) {
        // A new batch was enqueued while this superseded startOrResume() was awaiting lock/model
        void this.startOrResume();
      }
    }

    if (enteredLoop) {
      const run = this.runQueueLoop(gen);
      this.loopPromise = run;
      try {
        await run;
      } finally {
        if (this.loopPromise === run) {
          this.loopPromise = null;
        }
      }
    }
  }

  pause(): void {
    if (this.status !== 'running') return;
    this.pauseRequested = true;
    this.emit();
  }

  private handleDeviceLost(): void {
    if (this.disposed) return;
    this.deviceLost = true;
    this.pauseRequested = true;
    this.status = 'paused_device_lost';
    this.activeItemId = null;
    this.activeWorkerStatus = 'IDLE';
    // Re-queue any item interrupted mid-flight so resuming retries it cleanly
    for (const item of this.items) {
      if (item.status === 'processing') {
        item.status = 'queued';
        item.workerStatus = 'IDLE';
      }
    }
    void this.persistCheckpoint(false, this.batchGeneration);
    this.emit();
  }

  async recoverFromDeviceLost(reinitializeModel: () => Promise<boolean>): Promise<boolean> {
    // Keep deviceLost = true while reinitializing and while any previous queue loop finishes
    // unwinding so an interrupted item is never marked 'error' and no two loops run concurrently.
    const ok = await reinitializeModel();
    if (this.disposed) return false;
    if (!ok) {
      this.status = 'paused_device_lost';
      this.deviceLost = true;
      this.emit();
      return false;
    }
    const activeLoop = this.loopPromise;
    if (activeLoop) {
      await activeLoop.catch(() => {});
    }
    if (this.disposed) return false;
    this.deviceLost = false;
    this.pauseRequested = false;
    this.forceWasmFallback = false;
    await this.startOrResume();
    return true;
  }

  private async runQueueLoop(gen: number): Promise<void> {
    try {
      while (
        !this.disposed &&
        !this.pauseRequested &&
        !this.deviceLost &&
        this.batchGeneration === gen
      ) {
        const next = this.items.find((item) => item.status === 'queued');
        if (!next) {
          this.status = 'done';
          break;
        }

        // Incognito / Low-Quota bounded chunk gate BEFORE pulling item #11 into RAM
        if (
          this.isBoundedMemoryMode &&
          this.pendingIncognitoItemIds.length >= this.runOptions.incognitoChunkSize
        ) {
          this.status = 'paused_incognito_chunk';
          break;
        }

        await this.processSingleItem(next, gen);

        if (this.isGenerationStale(gen)) {
          break;
        }

        // Immediately check if we just hit the 10-image Incognito chunk boundary with more queued
        const stillQueued = this.items.some((item) => item.status === 'queued');
        if (
          !this.deviceLost &&
          this.isBoundedMemoryMode &&
          stillQueued &&
          this.pendingIncognitoItemIds.length >= this.runOptions.incognitoChunkSize
        ) {
          this.status = 'paused_incognito_chunk';
          break;
        }
      }

      if (
        !this.isGenerationStale(gen) &&
        this.pauseRequested &&
        !this.deviceLost &&
        this.status === 'running'
      ) {
        this.status = 'paused';
      }
    } finally {
      this.loopRunning = false;
      if (this.pendingOpfsCleanupJobIds.size > 0) {
        const staleIds = Array.from(this.pendingOpfsCleanupJobIds);
        this.pendingOpfsCleanupJobIds.clear();
        for (const staleId of staleIds) {
          if (staleId !== this.jobId) {
            void this.opfs.deleteJobDir(staleId);
          }
        }
      }
      if (this.batchGeneration === gen) {
        this.activeItemId = null;
        this.activeWorkerStatus = 'IDLE';
        if (this.batchStartedAt !== null) {
          this.totalElapsedMs = Math.max(0, this.now() - this.batchStartedAt);
        }
        this.emit();
      } else if (
        !this.disposed &&
        !this.starting &&
        !this.pauseRequested &&
        !this.deviceLost &&
        this.status !== 'paused' &&
        this.status !== 'paused_incognito_chunk' &&
        this.status !== 'paused_device_lost' &&
        this.items.some((item) => item.status === 'queued')
      ) {
        // A new batch was enqueued while the previous generation was unwinding — kick it off now
        void this.startOrResume();
      }
    }
  }

  private async processSingleItem(item: BatchItemMeta, gen: number): Promise<void> {
    if (this.isGenerationStale(gen)) return;

    const file = this.sourceFiles.get(item.itemId);
    if (!file) {
      item.status = 'error';
      item.errorCode = 'DECODE_CORRUPT';
      this.emit();
      return;
    }

    const itemStart = performance.now();
    item.status = 'processing';
    item.errorCode = null;
    item.workerStatus = 'PASS1_INFERENCE';
    this.activeItemId = item.itemId;
    this.activeWorkerStatus = 'PASS1_INFERENCE';
    this.emit();

    try {
      // Re-initialize model automatically if the inference worker was recycled after a crash/timeout
      if (this.modelNeedsReinit || this.deps.inferenceBridge.getInitializedModelId?.() === null) {
        const ready = await this.deps.ensureModelReady(
          this.forceWasmFallback ? { forceWasmFallback: true } : undefined,
        );
        if (this.isGenerationStale(gen)) return;
        if (!ready) {
          item.status = 'queued';
          item.workerStatus = 'IDLE';
          this.pauseRequested = true;
          this.status = 'paused';
          return;
        }
        this.modelNeedsReinit = false;
      }

      // Stage 1: AI Segmentation in inference.worker.ts
      const runSegmentation = () =>
        this.deps.inferenceBridge.segmentImage({
          itemId: item.itemId,
          file,
          maxLongEdgePx: this.runOptions.maxLongEdgePx,
          preserveExistingAlpha: this.runOptions.preserveExistingAlpha,
          enablePass2: this.runOptions.enablePass2,
          onStatus: (code) => {
            if (this.isGenerationStale(gen)) return;
            item.workerStatus = code;
            this.activeWorkerStatus = code;
            this.emit();
          },
        });

      let seg: Awaited<ReturnType<typeof runSegmentation>>;
      try {
        seg = await runSegmentation();
      } catch (segErr) {
        // Mid-batch WebGPU NaN fuse recovery: switch to a fresh WASM SIMD worker and retry once
        if (
          !this.isGenerationStale(gen) &&
          !this.deviceLost &&
          segErr instanceof InferenceWorkerError &&
          segErr.code === 'MODEL_NAN_DETECTED' &&
          this.activeProvider !== 'wasm'
        ) {
          console.warn(
            `[batchOrchestrator][${item.itemId}] Mid-batch WebGPU NaN detected; switching to WASM SIMD and retrying`,
          );
          this.forceWasmFallback = true;
          const fallbackReady = await this.deps.ensureModelReady({ forceWasmFallback: true });
          if (this.isGenerationStale(gen)) return;
          if (!fallbackReady) {
            throw segErr;
          }
          this.modelNeedsReinit = false;
          seg = await runSegmentation();
        } else {
          throw segErr;
        }
      }

      if (this.isGenerationStale(gen)) {
        return;
      }
      if (this.deviceLost) {
        item.status = 'queued';
        item.workerStatus = 'IDLE';
        return;
      }

      if (
        seg.fallbackTriggered &&
        seg.activeProvider === 'wasm' &&
        this.activeProvider !== 'wasm'
      ) {
        // Worker fell back in-process (single-threaded under ORT 1.25.1); recycle into multi-thread WASM on next item
        this.forceWasmFallback = true;
        this.modelNeedsReinit = true;
      }
      this.activeProvider = seg.activeProvider;

      // Preserve a single-slot O(1) copy of the coarse AI mask before transferring seg.maskBuffer
      this.cachedAiMask = {
        itemId: item.itemId,
        originalWidth: seg.originalWidth,
        originalHeight: seg.originalHeight,
        width: seg.width,
        height: seg.height,
        maskWidth: seg.maskWidth,
        maskHeight: seg.maskHeight,
        maskBufferCopy: seg.maskBuffer.slice(0),
        warnings: [...seg.warnings],
        pass2Applied: seg.pass2Applied,
        pass2IoU: seg.pass2IoU,
        aiElapsedMs: Math.round(seg.elapsedMs),
      };

      // Stage 2: Full-Resolution Optical Matting + Pure-Rust PNG in optical.worker.ts
      const activeMatting = this.runOptions.matting;
      const matte = await this.deps.opticalBridge.processMatte({
        jobId: this.jobId,
        itemId: item.itemId,
        file,
        targetWidth: seg.width,
        targetHeight: seg.height,
        maskBuffer: seg.maskBuffer,
        maskWidth: seg.maskWidth,
        maskHeight: seg.maskHeight,
        thumbMaxPx: this.runOptions.thumbMaxPx ?? 300,
        saveToOpfs: !this.isBoundedMemoryMode,
        heicRgbaBuffer: seg.heicRgbaBuffer,
        mattingMode: activeMatting.mode,
        solidTolerance: activeMatting.solidTolerance,
        removeInteriorHoles: activeMatting.removeInteriorHoles,
        onStatus: (code) => {
          if (this.isGenerationStale(gen)) return;
          item.workerStatus = code;
          this.activeWorkerStatus = code;
          this.emit();
        },
      });

      if (this.isGenerationStale(gen)) {
        return;
      }

      const warnings: BatchErrorCode[] = [...seg.warnings];
      if (matte.quotaExceeded) {
        this.isBoundedMemoryMode = true;
        this.quotaExceededMidBatch = true;
        if (!warnings.includes('QUOTA_EXCEEDED')) {
          warnings.push('QUOTA_EXCEEDED');
        }
      }

      if (matte.savedToOpfs) {
        this.hasWrittenToOpfs = true;
      } else {
        this.isBoundedMemoryMode = true;
        if (matte.basePngBuffer) {
          this.inMemoryBasePngs.set(item.itemId, matte.basePngBuffer);
          if (matte.maskLz4Buffer) {
            this.inMemoryMaskLz4s.set(item.itemId, matte.maskLz4Buffer);
          }
          if (!this.pendingIncognitoItemIds.includes(item.itemId)) {
            this.pendingIncognitoItemIds.push(item.itemId);
          }
        }
      }

      const prevThumb = this.thumbUrls.get(item.itemId);
      if (prevThumb) {
        this.revokeThumbUrl(prevThumb);
      }
      const thumbUrl = this.createThumbUrl(matte.thumbPngBuffer);
      this.thumbUrls.set(item.itemId, thumbUrl);

      item.status = 'done';
      item.workerStatus = 'DONE';
      item.warnings = warnings;
      item.originalWidth = seg.originalWidth;
      item.originalHeight = seg.originalHeight;
      item.width = seg.width;
      item.height = seg.height;
      item.bbox = matte.bbox;
      item.thumbUrl = thumbUrl;
      item.basePngBytes = matte.basePngBytes;
      item.maskLz4Bytes = matte.maskLz4Bytes;
      item.specklesRemoved = matte.specklesRemoved;
      item.solidBgDetected = Boolean(matte.solidBgDetected);
      item.mattingMode = activeMatting.mode;
      item.resolvedMattingMode =
        matte.resolvedMattingMode ??
        (activeMatting.mode === 'solid_graphic' && matte.solidBgDetected
          ? 'solid_graphic'
          : 'photo_ai');
      item.autoModeReason = matte.autoModeReason ?? 'MANUAL';
      item.savedToOpfs = matte.savedToOpfs;
      item.chunkFlushed = false;
      item.pass2Applied = seg.pass2Applied;
      item.pass2IoU = seg.pass2IoU;
      item.aiElapsedMs = Math.round(seg.elapsedMs);
      item.opticalElapsedMs = Math.round(matte.elapsedMs);

      const elapsed = performance.now() - itemStart;
      if (this.firstItemDurationMs === null) {
        this.firstItemDurationMs = elapsed;
      } else {
        this.postFirstDurationsMs.push(elapsed);
      }

      await this.persistCheckpoint(false, gen);
    } catch (err) {
      if (this.isGenerationStale(gen)) {
        return;
      }
      if (this.deviceLost) {
        item.status = 'queued';
        item.workerStatus = 'IDLE';
        return;
      }
      const code: BatchErrorCode =
        err instanceof InferenceWorkerError || err instanceof OpticalWorkerError
          ? err.code
          : 'INFERENCE_FAILED';
      if (
        err instanceof InferenceWorkerError &&
        (err.code === 'INFERENCE_FAILED' || err.code === 'WEBGPU_DEVICE_LOST')
      ) {
        this.modelNeedsReinit = true;
      }
      console.error(`[batchOrchestrator][${item.itemId}]`, err);
      item.status = 'error';
      item.workerStatus = 'IDLE';
      item.errorCode = code;
    } finally {
      if (!this.isGenerationStale(gen)) {
        if (this.batchStartedAt !== null) {
          this.totalElapsedMs = Math.max(0, this.now() - this.batchStartedAt);
        }
        this.emit();
      }
    }
  }

  /**
   * User-gesture CTA for Incognito / Low-Quota bounded batches:
   * Downloads the pending <= 10 images, flushes their RAM output buffers while retaining
   * 300px thumbnails + original `File` references, and resumes processing remaining items.
   */
  async downloadIncognitoChunkAndContinue(
    preset: ExportPreset,
  ): Promise<BatchExportOutcome | null> {
    const gen = this.batchGeneration;
    const chunkItems: ExportableBatchItem[] = [];
    for (const itemId of this.pendingIncognitoItemIds) {
      const meta = this.items.find((i) => i.itemId === itemId);
      const buf = this.inMemoryBasePngs.get(itemId);
      if (meta && meta.status === 'done' && meta.bbox && !meta.savedToOpfs && buf) {
        chunkItems.push({
          itemId: meta.itemId,
          filename: meta.filename,
          bbox: meta.bbox,
          savedToOpfs: false,
          basePngBuffer: buf,
        });
      }
    }

    if (chunkItems.length === 0) {
      if (this.status === 'paused_incognito_chunk') {
        await this.startOrResume();
      }
      return null;
    }

    const partNumber = this.flushedChunkCount + 1;
    const outcome = await exportBatchItems({
      jobId: this.jobId,
      items: chunkItems,
      preset,
      opticalBridge: this.deps.opticalBridge,
      opfsStorage: this.opfs,
      zipDownloadName: `cutouts-part-${partNumber}-${chunkItems.length}-images.zip`,
      markDownloaded: false,
      acquireJobLock: false,
      maxBoundedRamItems: this.runOptions.incognitoChunkSize,
      downloadFn: this.deps.downloadFn,
    });

    if (this.isGenerationStale(gen)) {
      return outcome;
    }

    // Flush ONLY the output buffers for this downloaded chunk; keep 300px thumbUrl & sourceFiles Map!
    const exportedIds = new Set<string>();
    for (const exported of chunkItems) {
      exportedIds.add(exported.itemId);
      this.inMemoryBasePngs.delete(exported.itemId);
      this.inMemoryMaskLz4s.delete(exported.itemId);
      const meta = this.items.find((i) => i.itemId === exported.itemId);
      if (meta && !meta.savedToOpfs) {
        meta.chunkFlushed = true;
      }
    }
    this.removeFromPendingIncognito(exportedIds);
    this.flushedChunkCount += 1;
    this.emit();

    const hasRemaining = this.items.some((i) => i.status === 'queued');
    if (hasRemaining) {
      await this.startOrResume();
    } else {
      this.status = 'done';
      this.emit();
    }

    return outcome;
  }

  /**
   * Exports all currently completed items (single file bypass if 1 item, disk-streamed OPFS ZIP
   * if >= 2 OPFS items, or bounded chunk ZIP for in-RAM items; mixed batches stay strictly O(1) RAM).
   */
  async exportCompleted(preset: ExportPreset): Promise<BatchExportOutcome> {
    const gen = this.batchGeneration;
    const completed: ExportableBatchItem[] = [];
    for (const item of this.items) {
      if (item.status !== 'done' || !item.bbox) continue;
      if (item.savedToOpfs) {
        completed.push({
          itemId: item.itemId,
          filename: item.filename,
          bbox: item.bbox,
          savedToOpfs: true,
        });
      } else {
        const buf = this.inMemoryBasePngs.get(item.itemId);
        if (buf) {
          completed.push({
            itemId: item.itemId,
            filename: item.filename,
            bbox: item.bbox,
            savedToOpfs: false,
            basePngBuffer: buf,
          });
        }
      }
    }

    const outcome = await exportBatchItems({
      jobId: this.jobId,
      items: completed,
      preset,
      opticalBridge: this.deps.opticalBridge,
      opfsStorage: this.opfs,
      markDownloaded: this.hasWrittenToOpfs && this.status === 'done',
      acquireJobLock: false,
      maxBoundedRamItems: this.runOptions.incognitoChunkSize,
      downloadFn: this.deps.downloadFn,
    });

    if (this.isGenerationStale(gen)) {
      return outcome;
    }

    const ramExported = completed.filter((item) => !item.savedToOpfs);
    const shouldFlushRam =
      ramExported.length > 0 &&
      (outcome.mode !== 'zip-bounded-chunk' || (outcome.downloadCount ?? 1) === 1);
    if (shouldFlushRam) {
      const exportedRamIds = new Set<string>();
      for (const item of ramExported) {
        exportedRamIds.add(item.itemId);
        this.inMemoryBasePngs.delete(item.itemId);
        this.inMemoryMaskLz4s.delete(item.itemId);
        const meta = this.items.find((i) => i.itemId === item.itemId);
        if (meta && !meta.savedToOpfs) {
          meta.chunkFlushed = true;
        }
      }
      this.removeFromPendingIncognito(exportedRamIds);
      this.flushedChunkCount += 1;
      this.emit();
    }

    return outcome;
  }

  /**
   * Prepares a completed item for full-res CompareViewport or BrushRefineModal editing.
   * For flushed Incognito items whose RAM buffer was already released, transparently re-runs
   * AI + Optical matting from the retained original `File` ref without holding other items in RAM.
   */
  async prepareItemForEditing(itemId: string): Promise<{
    jobId: string;
    item: BatchItemMeta;
    file: File;
    basePngBuffer?: ArrayBuffer;
    maskLz4Buffer?: ArrayBuffer;
  }> {
    const item = this.items.find((i) => i.itemId === itemId);
    if (item?.status !== 'done' || !item.bbox || !item.width || !item.height) {
      throw new Error(`Item ${itemId} is not ready for editing`);
    }
    const file = this.sourceFiles.get(itemId);
    if (!file) {
      throw new Error(`Original source File missing for ${itemId}`);
    }

    if (item.savedToOpfs) {
      return {
        jobId: this.jobId,
        item: { ...item, warnings: [...item.warnings] },
        file,
      };
    }

    const gen = this.batchGeneration;
    let basePngBuffer = this.inMemoryBasePngs.get(itemId);
    let maskLz4Buffer = this.inMemoryMaskLz4s.get(itemId);
    if (!basePngBuffer) {
      const ready = await this.deps.ensureModelReady();
      if (this.isGenerationStale(gen)) {
        throw new Error('Batch was cleared while preparing item');
      }
      if (!ready) {
        throw new Error('AI model not ready for flushed item regeneration');
      }
      const seg = await this.deps.inferenceBridge.segmentImage({
        itemId,
        file,
        maxLongEdgePx: this.runOptions.maxLongEdgePx,
        preserveExistingAlpha: this.runOptions.preserveExistingAlpha,
        enablePass2: this.runOptions.enablePass2,
      });
      if (this.isGenerationStale(gen)) {
        throw new Error('Batch was cleared while preparing item');
      }
      const matte = await this.deps.opticalBridge.processMatte({
        jobId: this.jobId,
        itemId,
        file,
        targetWidth: seg.width,
        targetHeight: seg.height,
        maskBuffer: seg.maskBuffer,
        maskWidth: seg.maskWidth,
        maskHeight: seg.maskHeight,
        thumbMaxPx: this.runOptions.thumbMaxPx ?? 300,
        saveToOpfs: false,
        heicRgbaBuffer: seg.heicRgbaBuffer,
        mattingMode: item.mattingMode,
        solidTolerance: this.runOptions.matting.solidTolerance,
        removeInteriorHoles: this.runOptions.matting.removeInteriorHoles,
      });
      if (this.isGenerationStale(gen)) {
        throw new Error('Batch was cleared while preparing item');
      }
      basePngBuffer = matte.basePngBuffer;
      maskLz4Buffer = matte.maskLz4Buffer;
    }

    return {
      jobId: this.jobId,
      item: { ...item, warnings: [...item.warnings] },
      file,
      basePngBuffer,
      maskLz4Buffer,
    };
  }

  /**
   * Re-runs segmentation + optical matting on a single completed item using updated matting settings
   * (e.g. switching between `photo_ai` and `solid_graphic`, or tuning Solid-BG tolerance/inner holes)
   * directly from the retained original `File` ref without re-uploading.
   * Serialized via `reprocessChain` so overlapping preset toggles never overwrite newer results.
   */
  async reprocessItem(itemId: string, matting: MattingSettings): Promise<BatchItemMeta | null> {
    let result: BatchItemMeta | null = null;
    const run = async () => {
      result = await this.reprocessItemInternal(itemId, matting);
    };
    const chained = this.reprocessChain.then(run, run);
    this.reprocessChain = chained.then(
      () => undefined,
      () => undefined,
    );
    await chained;
    return result;
  }

  private async reprocessItemInternal(
    itemId: string,
    matting: MattingSettings,
  ): Promise<BatchItemMeta | null> {
    const gen = this.batchGeneration;
    const item = this.items.find((i) => i.itemId === itemId);
    const file = this.sourceFiles.get(itemId);
    if (!item || !file || this.disposed) {
      return null;
    }

    this.lastReprocessErrorCode = null;
    const hadPriorDone = item.status === 'done' && Boolean(item.bbox && item.width && item.height);
    const prevErrorCode = item.errorCode;

    item.status = 'processing';
    item.errorCode = null;
    const hasCachedMask = this.cachedAiMask?.itemId === itemId;
    item.workerStatus = hasCachedMask ? 'OPTICAL_MATTING' : 'PASS1_INFERENCE';
    this.emit();

    let committedWrite = false;
    try {
      let maskBuffer: ArrayBuffer;
      let maskWidth: number;
      let maskHeight: number;
      let originalWidth: number;
      let originalHeight: number;
      let width: number;
      let height: number;
      let warnings: BatchErrorCode[];
      let pass2Applied: boolean;
      let pass2IoU: number | null;
      let aiElapsedMs: number;
      let heicRgbaBuffer: ArrayBuffer | undefined;

      if (this.cachedAiMask && this.cachedAiMask.itemId === itemId) {
        // Instant zero-AI re-cut path: clone single-slot cached coarse mask into fresh Transferable buffer
        const cached = this.cachedAiMask;
        maskBuffer = cached.maskBufferCopy.slice(0);
        maskWidth = cached.maskWidth;
        maskHeight = cached.maskHeight;
        originalWidth = cached.originalWidth;
        originalHeight = cached.originalHeight;
        width = cached.width;
        height = cached.height;
        warnings = [...cached.warnings];
        pass2Applied = cached.pass2Applied;
        pass2IoU = cached.pass2IoU;
        aiElapsedMs = 0;
      } else {
        const ready = await this.deps.ensureModelReady(
          this.forceWasmFallback ? { forceWasmFallback: true } : undefined,
        );
        if (this.isGenerationStale(gen)) return null;
        if (!ready) {
          item.status = hadPriorDone ? 'done' : 'error';
          item.workerStatus = hadPriorDone ? 'DONE' : 'IDLE';
          item.errorCode = hadPriorDone ? prevErrorCode : 'MODEL_DOWNLOAD_FAILED';
          this.lastReprocessErrorCode = 'MODEL_DOWNLOAD_FAILED';
          this.emit();
          return null;
        }
        const seg = await this.deps.inferenceBridge.segmentImage({
          itemId: item.itemId,
          file,
          maxLongEdgePx: this.runOptions.maxLongEdgePx,
          preserveExistingAlpha: this.runOptions.preserveExistingAlpha,
          enablePass2: this.runOptions.enablePass2,
          onStatus: (code) => {
            if (this.isGenerationStale(gen)) return;
            item.workerStatus = code;
            this.emit();
          },
        });
        if (this.isGenerationStale(gen)) return null;
        this.activeProvider = seg.activeProvider;
        this.cachedAiMask = {
          itemId: item.itemId,
          originalWidth: seg.originalWidth,
          originalHeight: seg.originalHeight,
          width: seg.width,
          height: seg.height,
          maskWidth: seg.maskWidth,
          maskHeight: seg.maskHeight,
          maskBufferCopy: seg.maskBuffer.slice(0),
          warnings: [...seg.warnings],
          pass2Applied: seg.pass2Applied,
          pass2IoU: seg.pass2IoU,
          aiElapsedMs: Math.round(seg.elapsedMs),
        };
        maskBuffer = seg.maskBuffer;
        maskWidth = seg.maskWidth;
        maskHeight = seg.maskHeight;
        originalWidth = seg.originalWidth;
        originalHeight = seg.originalHeight;
        width = seg.width;
        height = seg.height;
        warnings = [...seg.warnings];
        pass2Applied = seg.pass2Applied;
        pass2IoU = seg.pass2IoU;
        aiElapsedMs = Math.round(seg.elapsedMs);
        heicRgbaBuffer = seg.heicRgbaBuffer;
      }

      const matte = await this.deps.opticalBridge.processMatte({
        jobId: this.jobId,
        itemId: item.itemId,
        file,
        targetWidth: width,
        targetHeight: height,
        maskBuffer,
        maskWidth,
        maskHeight,
        thumbMaxPx: this.runOptions.thumbMaxPx ?? 300,
        saveToOpfs: !this.isBoundedMemoryMode,
        heicRgbaBuffer,
        mattingMode: matting.mode,
        solidTolerance: matting.solidTolerance,
        removeInteriorHoles: matting.removeInteriorHoles,
        onStatus: (code) => {
          if (this.isGenerationStale(gen)) return;
          item.workerStatus = code;
          this.emit();
        },
      });

      if (this.isGenerationStale(gen)) return null;

      committedWrite = true;
      if (matte.quotaExceeded) {
        this.isBoundedMemoryMode = true;
        this.quotaExceededMidBatch = true;
        if (!warnings.includes('QUOTA_EXCEEDED')) {
          warnings.push('QUOTA_EXCEEDED');
        }
      }

      const prevThumb = this.thumbUrls.get(item.itemId);
      if (prevThumb) {
        this.revokeThumbUrl(prevThumb);
      }
      const nextThumbUrl = this.createThumbUrl(matte.thumbPngBuffer);
      this.thumbUrls.set(item.itemId, nextThumbUrl);

      item.status = 'done';
      item.workerStatus = 'DONE';
      item.warnings = warnings;
      item.originalWidth = originalWidth;
      item.originalHeight = originalHeight;
      item.width = width;
      item.height = height;
      item.bbox = matte.bbox;
      item.thumbUrl = nextThumbUrl;
      item.basePngBytes = matte.basePngBytes;
      item.maskLz4Bytes = matte.maskLz4Bytes;
      item.specklesRemoved = matte.specklesRemoved;
      item.solidBgDetected = Boolean(matte.solidBgDetected);
      item.mattingMode = matting.mode;
      item.resolvedMattingMode =
        matte.resolvedMattingMode ??
        (matting.mode === 'solid_graphic' && matte.solidBgDetected ? 'solid_graphic' : 'photo_ai');
      item.autoModeReason = matte.autoModeReason ?? 'MANUAL';
      item.savedToOpfs = matte.savedToOpfs;
      item.chunkFlushed = false;
      item.pass2Applied = pass2Applied;
      item.pass2IoU = pass2IoU;
      item.aiElapsedMs = aiElapsedMs;
      item.opticalElapsedMs = Math.round(matte.elapsedMs);

      if (matte.savedToOpfs) {
        this.hasWrittenToOpfs = true;
        this.inMemoryBasePngs.delete(item.itemId);
        this.inMemoryMaskLz4s.delete(item.itemId);
        this.removeFromPendingIncognito(new Set([item.itemId]));
      } else {
        this.isBoundedMemoryMode = true;
        if (matte.basePngBuffer) {
          this.inMemoryBasePngs.set(item.itemId, matte.basePngBuffer);
          if (matte.maskLz4Buffer) {
            this.inMemoryMaskLz4s.set(item.itemId, matte.maskLz4Buffer);
          }
          if (!this.pendingIncognitoItemIds.includes(item.itemId)) {
            this.pendingIncognitoItemIds.push(item.itemId);
          }
        }
      }

      await this.persistCheckpoint(false, gen);
      if (this.isGenerationStale(gen)) return null;
      this.emit();
      return { ...item, warnings: [...item.warnings] };
    } catch (err) {
      if (this.isGenerationStale(gen)) return null;
      const code: BatchErrorCode =
        err instanceof InferenceWorkerError || err instanceof OpticalWorkerError
          ? err.code
          : 'OPTICAL_FAILED';
      if (
        err instanceof InferenceWorkerError &&
        (err.code === 'INFERENCE_FAILED' || err.code === 'WEBGPU_DEVICE_LOST')
      ) {
        this.modelNeedsReinit = true;
      }
      console.error(`[batchOrchestrator][reprocess:${itemId}]`, err);
      this.lastReprocessErrorCode = code;
      if (hadPriorDone && !committedWrite) {
        // Keep the existing valid OPFS/RAM cutout intact rather than corrupting the card to error
        item.status = 'done';
        item.workerStatus = 'DONE';
        item.errorCode = prevErrorCode;
      } else {
        item.status = 'error';
        item.workerStatus = 'IDLE';
        item.errorCode = code;
      }
      this.emit();
      return null;
    }
  }

  /**
   * Commits an updated matte result from BrushRefineModal back into the batch queue:
   * updates `cleanAlphaBBox`, replaces `<= 300px` thumbnail URL cleanly, refreshes Incognito
   * RAM buffer if needed, handles quota fallback, and updates OPFS `checkpoint.json`.
   */
  async applyBrushCommit(itemId: string, matte: OpticalMatteResult): Promise<void> {
    const gen = this.batchGeneration;
    const item = this.items.find((i) => i.itemId === itemId);
    if (!item || this.disposed) return;

    const prevThumb = this.thumbUrls.get(itemId);
    if (prevThumb) {
      this.revokeThumbUrl(prevThumb);
    }
    const nextThumbUrl = this.createThumbUrl(matte.thumbPngBuffer);
    this.thumbUrls.set(itemId, nextThumbUrl);

    item.bbox = matte.bbox;
    item.width = matte.width;
    item.height = matte.height;
    item.thumbUrl = nextThumbUrl;
    item.basePngBytes = matte.basePngBytes;
    item.maskLz4Bytes = matte.maskLz4Bytes;
    item.savedToOpfs = matte.savedToOpfs;
    // Clear manual review warnings once user has refined the matte
    item.warnings = item.warnings.filter(
      (code) => code !== 'EMPTY_MASK_WARNING' && code !== 'FULL_MASK_WARNING',
    );

    if (matte.quotaExceeded) {
      this.isBoundedMemoryMode = true;
      this.quotaExceededMidBatch = true;
      if (!item.warnings.includes('QUOTA_EXCEEDED')) {
        item.warnings.push('QUOTA_EXCEEDED');
      }
    }

    if (matte.savedToOpfs) {
      this.hasWrittenToOpfs = true;
      this.inMemoryBasePngs.delete(itemId);
      this.inMemoryMaskLz4s.delete(itemId);
      this.removeFromPendingIncognito(new Set([itemId]));
    } else {
      this.isBoundedMemoryMode = true;
      if (matte.basePngBuffer) {
        this.inMemoryBasePngs.set(itemId, matte.basePngBuffer);
        if (matte.maskLz4Buffer) {
          this.inMemoryMaskLz4s.set(itemId, matte.maskLz4Buffer);
        }
        item.chunkFlushed = false;
        if (!this.pendingIncognitoItemIds.includes(itemId)) {
          this.pendingIncognitoItemIds.push(itemId);
        }
      }
    }

    await this.persistCheckpoint(false, gen);
    if (this.isGenerationStale(gen)) return;
    this.emit();
  }

  /**
   * Exports a single completed item by `itemId`.
   * In Incognito mode, if that item's RAM buffer was already flushed in a prior 10-image chunk,
   * transparently regenerates it from `sourceFiles.get(itemId)` and immediately releases RAM!
   */
  async exportSingleItem(itemId: string, preset: ExportPreset): Promise<BatchExportOutcome> {
    const gen = this.batchGeneration;
    const item = this.items.find((i) => i.itemId === itemId);
    if (item?.status !== 'done' || !item.bbox) {
      throw new Error(`Item ${itemId} is not ready for export`);
    }

    let basePngBuffer: ArrayBuffer | undefined;
    let bbox = item.bbox;
    if (!item.savedToOpfs) {
      basePngBuffer = this.inMemoryBasePngs.get(itemId);
      if (!basePngBuffer) {
        // Re-process on demand from original retained File handle (Incognito flushed chunk recovery)
        const file = this.sourceFiles.get(itemId);
        if (!file) {
          throw new Error(`Original File missing for flushed item ${itemId}`);
        }
        const ready = await this.deps.ensureModelReady();
        if (this.isGenerationStale(gen)) {
          throw new Error('Batch was cleared during single-item export');
        }
        if (!ready) {
          throw new Error('AI model not ready for single-item re-export');
        }
        const seg = await this.deps.inferenceBridge.segmentImage({
          itemId,
          file,
          maxLongEdgePx: this.runOptions.maxLongEdgePx,
          preserveExistingAlpha: this.runOptions.preserveExistingAlpha,
          enablePass2: this.runOptions.enablePass2,
        });
        if (this.isGenerationStale(gen)) {
          throw new Error('Batch was cleared during single-item export');
        }
        const matte = await this.deps.opticalBridge.processMatte({
          jobId: this.jobId,
          itemId,
          file,
          targetWidth: seg.width,
          targetHeight: seg.height,
          maskBuffer: seg.maskBuffer,
          maskWidth: seg.maskWidth,
          maskHeight: seg.maskHeight,
          thumbMaxPx: this.runOptions.thumbMaxPx ?? 300,
          saveToOpfs: false,
          heicRgbaBuffer: seg.heicRgbaBuffer,
          mattingMode: item.mattingMode,
          solidTolerance: this.runOptions.matting.solidTolerance,
          removeInteriorHoles: this.runOptions.matting.removeInteriorHoles,
        });
        if (this.isGenerationStale(gen)) {
          throw new Error('Batch was cleared during single-item export');
        }
        basePngBuffer = matte.basePngBuffer;
        bbox = matte.bbox;
      }
    }

    return exportBatchItems({
      jobId: this.jobId,
      items: [
        {
          itemId: item.itemId,
          filename: item.filename,
          bbox,
          savedToOpfs: item.savedToOpfs,
          basePngBuffer,
        },
      ],
      preset,
      opticalBridge: this.deps.opticalBridge,
      opfsStorage: this.opfs,
      markDownloaded: false,
      acquireJobLock: false,
      downloadFn: this.deps.downloadFn,
    });
  }

  /**
   * Clears the current batch, invalidates any in-flight generation, revokes all thumbnail
   * Object URLs, deletes temporary OPFS folder (even after mid-batch quota fallback),
   * and releases the `bg_job_<jobId>` Web Lock.
   */
  async clearBatch(): Promise<void> {
    this.batchGeneration += 1;
    this.pauseRequested = false;
    const oldJobId = this.jobId;
    const shouldDeleteOpfs = this.hasWrittenToOpfs || !this.isBoundedMemoryMode;
    const oldLock = this.activeLock;
    this.activeLock = null;

    for (const url of this.thumbUrls.values()) {
      this.revokeThumbUrl(url);
    }
    this.thumbUrls.clear();
    this.sourceFiles.clear();
    this.inMemoryBasePngs.clear();
    this.inMemoryMaskLz4s.clear();
    this.cachedAiMask = null;
    this.pendingIncognitoItemIds.length = 0;
    this.items = [];
    this.status = 'idle';
    this.isBoundedMemoryMode = this.runOptions.isLowQuotaIncognito;
    this.hasWrittenToOpfs = false;
    this.deviceLost = false;
    this.quotaExceededMidBatch = false;
    this.flushedChunkCount = 0;
    this.activeItemId = null;
    this.activeWorkerStatus = 'IDLE';
    this.firstItemDurationMs = null;
    this.postFirstDurationsMs = [];
    this.batchStartedAt = null;
    this.totalElapsedMs = 0;
    this.jobId = createJobId();
    this.jobCreatedAt = this.now();
    this.emit();

    await oldLock?.release();
    if (shouldDeleteOpfs) {
      if (this.loopRunning || this.starting) {
        // Schedule a post-unwind sweep in case an in-flight optical worker recreates oldJobId files
        this.pendingOpfsCleanupJobIds.add(oldJobId);
      }
      await this.opfs.deleteJobDir(oldJobId);
    }
  }

  dispose(): void {
    this.batchGeneration += 1;
    this.disposed = true;
    this.pauseRequested = true;
    for (const url of this.thumbUrls.values()) {
      this.revokeThumbUrl(url);
    }
    this.thumbUrls.clear();
    this.sourceFiles.clear();
    this.inMemoryBasePngs.clear();
    this.inMemoryMaskLz4s.clear();
    this.cachedAiMask = null;
    this.pendingIncognitoItemIds.length = 0;
    const lock = this.activeLock;
    this.activeLock = null;
    void lock?.release();
    this.setDocumentTitle(this.baseTitle);
    this.listeners.clear();
  }
}
