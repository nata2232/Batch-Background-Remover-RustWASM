import type { WorkerLike } from './inferenceBridge';
import type {
  BatchErrorCode,
  BrushPatchResult,
  BrushSessionOpenedResult,
  BrushToolMode,
  CleanAlphaBBox,
  ExportPreset,
  MattingMode,
  OpticalBuildZipResult,
  OpticalExportResult,
  OpticalHealthReport,
  OpticalMatteResult,
  OpticalOriginalPreviewResult,
  OpticalWorkerRequest,
  OpticalWorkerResponse,
  OpticalZipEntry,
  WorkerStatusCode,
} from './types';

export const DEFAULT_OPTICAL_HEALTH_TIMEOUT_MS = 30_000;
export const DEFAULT_OPTICAL_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_OPTICAL_ZIP_TIMEOUT_MS = 300_000;

/**
 * Reclaim monotonic WASM linear memory by recycling the optical worker periodically
 * or whenever its heap crosses the soft budget (only while idle and no brush session is active).
 */
export const OPTICAL_RECYCLE_EVERY_N_ITEMS = 20;
export const OPTICAL_RECYCLE_HEAP_THRESHOLD_BYTES = 256 * 1024 * 1024; // 256 MiB

export class OpticalWorkerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode) {
    super(code);
    this.name = 'OpticalWorkerError';
    this.code = code;
  }
}

export interface OpticalBridgeOptions {
  workerFactory?: () => WorkerLike;
  healthTimeoutMs?: number;
  requestTimeoutMs?: number;
  zipTimeoutMs?: number;
  recycleEveryNItems?: number;
  recycleHeapThresholdBytes?: number;
}

interface PendingOpticalRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  onStatus?: (code: WorkerStatusCode) => void;
  timeoutMs: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

export class OpticalBridge {
  private worker: WorkerLike | null = null;
  private reqCounter = 0;
  private completedMatteCount = 0;
  private brushSessionOpen = false;
  private readonly pending = new Map<string, PendingOpticalRequest<unknown>>();
  private readonly workerFactory: () => WorkerLike;
  private readonly healthTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly zipTimeoutMs: number;
  private readonly recycleEveryNItems: number;
  private readonly recycleHeapThresholdBytes: number;

  constructor(options: OpticalBridgeOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() =>
        new Worker(new URL('../workers/optical.worker.ts', import.meta.url), {
          type: 'module',
        }));
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_OPTICAL_HEALTH_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_OPTICAL_REQUEST_TIMEOUT_MS;
    this.zipTimeoutMs = options.zipTimeoutMs ?? DEFAULT_OPTICAL_ZIP_TIMEOUT_MS;
    this.recycleEveryNItems = options.recycleEveryNItems ?? OPTICAL_RECYCLE_EVERY_N_ITEMS;
    this.recycleHeapThresholdBytes =
      options.recycleHeapThresholdBytes ?? OPTICAL_RECYCLE_HEAP_THRESHOLD_BYTES;
  }

  private clearTimer(entry: PendingOpticalRequest<unknown>): void {
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
      entry.timerId = null;
    }
  }

  private armTimer(requestId: string, entry: PendingOpticalRequest<unknown>): void {
    this.clearTimer(entry);
    if (entry.timeoutMs <= 0) return;
    entry.timerId = setTimeout(() => {
      if (!this.pending.has(requestId)) return;
      console.error(`[opticalBridge][timeout] Request ${requestId} exceeded ${entry.timeoutMs}ms`);
      this.failAndRecycleWorker('OPTICAL_FAILED');
    }, entry.timeoutMs);
  }

  private armNextHeadTimer(): void {
    const next = this.pending.entries().next();
    if (!next.done) {
      const [nextId, nextEntry] = next.value;
      if (nextEntry.timerId === null) {
        this.armTimer(nextId, nextEntry);
      }
    }
  }

  private dropWorkerInstance(): void {
    const oldWorker = this.worker;
    this.worker = null;
    if (oldWorker) {
      oldWorker.onmessage = null;
      oldWorker.onerror = null;
      oldWorker.onmessageerror = null;
      try {
        oldWorker.terminate();
      } catch (err) {
        console.warn('[opticalBridge][terminate]', err);
      }
    }
    this.completedMatteCount = 0;
    this.brushSessionOpen = false;
  }

  private failAndRecycleWorker(code: BatchErrorCode): void {
    this.dropWorkerInstance();
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      this.clearTimer(entry);
      entry.reject(new OpticalWorkerError(code));
    }
  }

  /**
   * Gracefully terminates the idle optical worker so the OS reclaims WASM linear memory.
   * No-op while requests are in-flight or a brush session is open.
   */
  recycleWorkerIfIdle(): boolean {
    if (!this.worker || this.pending.size > 0 || this.brushSessionOpen) {
      return false;
    }
    this.dropWorkerInstance();
    return true;
  }

  private ensureWorker(): WorkerLike {
    if (!this.worker) {
      const worker = this.workerFactory();
      this.worker = worker;
      worker.onmessage = (event: MessageEvent<OpticalWorkerResponse>) => {
        // Ignore stale events from a previously terminated worker instance
        if (this.worker !== worker) return;
        const msg = event.data;
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;

        if (msg.type === 'STATUS') {
          // Refresh active head request timeout on worker progress heartbeats
          this.armTimer(msg.requestId, entry);
          entry.onStatus?.(msg.code);
          return;
        }

        this.pending.delete(msg.requestId);
        this.clearTimer(entry);
        if (msg.type === 'HEALTH_RESULT') {
          entry.resolve(msg.report);
          this.armNextHeadTimer();
        } else if (msg.type === 'MATTE_RESULT') {
          this.completedMatteCount += 1;
          const heapBytes = msg.result.wasmHeapBytes ?? 0;
          entry.resolve(msg.result);
          const hitCountLimit =
            this.recycleEveryNItems > 0 && this.completedMatteCount >= this.recycleEveryNItems;
          const hitHeapLimit =
            this.recycleHeapThresholdBytes > 0 && heapBytes >= this.recycleHeapThresholdBytes;
          if (hitCountLimit || hitHeapLimit) {
            this.recycleWorkerIfIdle();
          }
          this.armNextHeadTimer();
        } else if (msg.type === 'EXPORT_RESULT') {
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'ZIP_RESULT') {
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'BRUSH_OPENED') {
          this.brushSessionOpen = true;
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'BRUSH_PATCH') {
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'BRUSH_CLOSED') {
          this.brushSessionOpen = false;
          const heapBytes = msg.wasmHeapBytes ?? 0;
          entry.resolve(undefined);
          if (this.recycleHeapThresholdBytes > 0 && heapBytes >= this.recycleHeapThresholdBytes) {
            this.recycleWorkerIfIdle();
          }
          this.armNextHeadTimer();
        } else if (msg.type === 'ORIGINAL_PREVIEW_RESULT') {
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'OPFS_WRITE_RESULT') {
          entry.resolve({ ok: msg.ok, quotaExceeded: msg.quotaExceeded });
          this.armNextHeadTimer();
        } else if (msg.type === 'OPFS_DELETE_RESULT') {
          entry.resolve(msg.ok);
          this.armNextHeadTimer();
        } else if (msg.type === 'WORKER_ERROR') {
          const shouldRecycle = Boolean(msg.fatalWasmTrap);
          entry.reject(new OpticalWorkerError(msg.code));
          if (shouldRecycle) {
            console.warn('[opticalBridge][wasm-trap] Recycling optical worker after WASM trap');
            this.failAndRecycleWorker(msg.code);
          } else {
            this.armNextHeadTimer();
          }
        }
      };

      worker.onerror = (errEvent) => {
        if (this.worker !== worker) return;
        console.error('[opticalBridge][worker-crash]', errEvent);
        this.failAndRecycleWorker('OPTICAL_FAILED');
      };

      worker.onmessageerror = (errEvent) => {
        if (this.worker !== worker) return;
        console.error('[opticalBridge][message-error]', errEvent);
        this.failAndRecycleWorker('OPTICAL_FAILED');
      };
    }
    return this.worker;
  }

  private nextRequestId(prefix: string): string {
    this.reqCounter += 1;
    return `${prefix}_${Date.now()}_${this.reqCounter}`;
  }

  private registerRequest<T>(
    requestId: string,
    timeoutMs: number,
    onStatus: ((code: WorkerStatusCode) => void) | undefined,
    send: (worker: WorkerLike) => void,
  ): Promise<T> {
    const worker = this.ensureWorker();
    return new Promise<T>((resolve, reject) => {
      const entry: PendingOpticalRequest<unknown> = {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus,
        timeoutMs,
        timerId: null,
      };
      this.pending.set(requestId, entry);
      // Only arm timeout once this request reaches the head of the serialized worker queue
      if (this.pending.size === 1) {
        this.armTimer(requestId, entry);
      }
      try {
        send(worker);
      } catch (postErr) {
        this.pending.delete(requestId);
        this.clearTimer(entry);
        console.error(`[opticalBridge][postMessage:${requestId}]`, postErr);
        this.failAndRecycleWorker('OPTICAL_FAILED');
        reject(new OpticalWorkerError('OPTICAL_FAILED'));
      }
    });
  }

  healthCheck(): Promise<OpticalHealthReport> {
    const requestId = this.nextRequestId('health');
    return this.registerRequest(requestId, this.healthTimeoutMs, undefined, (worker) => {
      const req: OpticalWorkerRequest = { type: 'HEALTH_CHECK', requestId };
      worker.postMessage(req);
    });
  }

  processMatte(params: {
    jobId: string;
    itemId: string;
    file: File;
    targetWidth: number;
    targetHeight: number;
    maskBuffer: ArrayBuffer;
    maskWidth: number;
    maskHeight: number;
    thumbMaxPx?: number;
    saveToOpfs: boolean;
    heicRgbaBuffer?: ArrayBuffer;
    mattingMode?: MattingMode;
    solidTolerance?: number;
    removeInteriorHoles?: boolean;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalMatteResult> {
    const requestId = this.nextRequestId('matte');
    return this.registerRequest(requestId, this.requestTimeoutMs, params.onStatus, (worker) => {
      const transferables: Transferable[] = [params.maskBuffer];
      if (params.heicRgbaBuffer) {
        transferables.push(params.heicRgbaBuffer);
      }

      const req: OpticalWorkerRequest = {
        type: 'PROCESS_MATTE',
        requestId,
        jobId: params.jobId,
        itemId: params.itemId,
        file: params.file,
        targetWidth: params.targetWidth,
        targetHeight: params.targetHeight,
        maskBuffer: params.maskBuffer,
        maskWidth: params.maskWidth,
        maskHeight: params.maskHeight,
        thumbMaxPx: params.thumbMaxPx ?? 300,
        saveToOpfs: params.saveToOpfs,
        heicRgbaBuffer: params.heicRgbaBuffer,
        mattingMode: params.mattingMode,
        solidTolerance: params.solidTolerance,
        removeInteriorHoles: params.removeInteriorHoles,
      };
      worker.postMessage(req, transferables);
    });
  }

  exportItem(params: {
    jobId: string;
    itemId: string;
    bbox: CleanAlphaBBox;
    preset: ExportPreset;
    basePngBuffer?: ArrayBuffer;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalExportResult> {
    const requestId = this.nextRequestId('export');
    return this.registerRequest(requestId, this.requestTimeoutMs, params.onStatus, (worker) => {
      const transferables: Transferable[] = [];
      let baseCopy: ArrayBuffer | undefined;
      if (params.basePngBuffer) {
        // Clone before transfer so Incognito in-memory buffer stays reusable for subsequent presets
        baseCopy = params.basePngBuffer.slice(0);
        transferables.push(baseCopy);
      }

      const req: OpticalWorkerRequest = {
        type: 'EXPORT_ITEM',
        requestId,
        jobId: params.jobId,
        itemId: params.itemId,
        bbox: params.bbox,
        preset: params.preset,
        basePngBuffer: baseCopy,
      };
      worker.postMessage(req, transferables);
    });
  }

  buildZip(params: {
    jobId: string;
    entries: OpticalZipEntry[];
    preset: ExportPreset;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalBuildZipResult> {
    const requestId = this.nextRequestId('zip');
    return this.registerRequest(requestId, this.zipTimeoutMs, params.onStatus, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'BUILD_ZIP',
        requestId,
        jobId: params.jobId,
        entries: params.entries,
        preset: params.preset,
      };
      worker.postMessage(req);
    });
  }

  openBrushSession(params: {
    jobId: string;
    itemId: string;
    file: File;
    targetWidth: number;
    targetHeight: number;
    basePngBuffer?: ArrayBuffer;
    maskLz4Buffer?: ArrayBuffer;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<BrushSessionOpenedResult> {
    const requestId = this.nextRequestId('brush_open');
    return this.registerRequest(requestId, this.requestTimeoutMs, params.onStatus, (worker) => {
      const transferables: Transferable[] = [];
      let baseCopy: ArrayBuffer | undefined;
      let maskCopy: ArrayBuffer | undefined;
      if (params.basePngBuffer) {
        baseCopy = params.basePngBuffer.slice(0);
        transferables.push(baseCopy);
      }
      if (params.maskLz4Buffer) {
        maskCopy = params.maskLz4Buffer.slice(0);
        transferables.push(maskCopy);
      }

      const req: OpticalWorkerRequest = {
        type: 'OPEN_BRUSH_SESSION',
        requestId,
        jobId: params.jobId,
        itemId: params.itemId,
        file: params.file,
        targetWidth: params.targetWidth,
        targetHeight: params.targetHeight,
        basePngBuffer: baseCopy,
        maskLz4Buffer: maskCopy,
      };
      worker.postMessage(req, transferables);
    });
  }

  applyBrushStroke(params: {
    points: number[];
    radius: number;
    mode: BrushToolMode;
    hardness: number;
  }): Promise<BrushPatchResult> {
    const requestId = this.nextRequestId('brush_stroke');
    return this.registerRequest(requestId, this.requestTimeoutMs, undefined, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'APPLY_BRUSH_STROKE',
        requestId,
        points: params.points,
        radius: params.radius,
        mode: params.mode,
        hardness: params.hardness,
      };
      worker.postMessage(req);
    });
  }

  undoBrushStroke(): Promise<BrushPatchResult> {
    const requestId = this.nextRequestId('brush_undo');
    return this.registerRequest(requestId, this.requestTimeoutMs, undefined, (worker) => {
      worker.postMessage({ type: 'UNDO_BRUSH_STROKE', requestId } satisfies OpticalWorkerRequest);
    });
  }

  commitBrushSession(params: {
    jobId: string;
    itemId: string;
    thumbMaxPx?: number;
    saveToOpfs: boolean;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalMatteResult> {
    this.brushSessionOpen = false;
    const requestId = this.nextRequestId('brush_commit');
    return this.registerRequest(requestId, this.requestTimeoutMs, params.onStatus, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'COMMIT_BRUSH_SESSION',
        requestId,
        jobId: params.jobId,
        itemId: params.itemId,
        thumbMaxPx: params.thumbMaxPx ?? 300,
        saveToOpfs: params.saveToOpfs,
      };
      worker.postMessage(req);
    });
  }

  closeBrushSession(session?: { jobId: string; itemId: string }): Promise<void> {
    this.brushSessionOpen = false;
    if (!this.worker) return Promise.resolve();
    const requestId = this.nextRequestId('brush_close');
    return this.registerRequest(requestId, this.healthTimeoutMs, undefined, (worker) => {
      worker.postMessage({
        type: 'CLOSE_BRUSH_SESSION',
        requestId,
        jobId: session?.jobId,
        itemId: session?.itemId,
      } satisfies OpticalWorkerRequest);
    });
  }

  /**
   * Worker-backed OPFS write via `FileSystemSyncAccessHandle` (Safari Main-Thread fallback where
   * `FileSystemFileHandle.createWritable()` is unavailable).
   */
  writeOpfsFile(params: {
    path: string[];
    data: ArrayBuffer;
    offset?: number;
    truncate?: boolean;
  }): Promise<{ ok: boolean; quotaExceeded: boolean }> {
    const requestId = this.nextRequestId('opfs_write');
    return this.registerRequest(requestId, this.requestTimeoutMs, undefined, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'WRITE_OPFS_FILE',
        requestId,
        path: params.path,
        data: params.data,
        offset: params.offset,
        truncate: params.truncate,
      };
      worker.postMessage(req, [params.data]);
    });
  }

  deleteOpfsFile(path: string[]): Promise<boolean> {
    const requestId = this.nextRequestId('opfs_del');
    return this.registerRequest(requestId, this.healthTimeoutMs, undefined, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'DELETE_OPFS_FILE',
        requestId,
        path,
      };
      worker.postMessage(req);
    });
  }

  /**
   * Decodes HEIC / animated / EXIF-rotated / oversized original files inside `optical.worker.ts`
   * and returns a clamped preview buffer transferred zero-copy for `CompareViewport`.
   */
  renderOriginalPreview(params: {
    file: File;
    maxLongEdgePx: number;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalOriginalPreviewResult> {
    const requestId = this.nextRequestId('preview');
    return this.registerRequest(requestId, this.requestTimeoutMs, params.onStatus, (worker) => {
      const req: OpticalWorkerRequest = {
        type: 'RENDER_ORIGINAL_PREVIEW',
        requestId,
        file: params.file,
        maxLongEdgePx: params.maxLongEdgePx,
      };
      worker.postMessage(req);
    });
  }

  terminate(): void {
    this.failAndRecycleWorker('OPTICAL_FAILED');
  }
}

export function checkOpticalWorkerHealth(): Promise<OpticalHealthReport> {
  const bridge = new OpticalBridge();
  return bridge.healthCheck().finally(() => bridge.terminate());
}
