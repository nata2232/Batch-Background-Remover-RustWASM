import type {
  BatchErrorCode,
  ExecutionProvider,
  InferenceSegmentResult,
  InferenceWorkerRequest,
  InferenceWorkerResponse,
  ModelId,
  WorkerStatusCode,
} from './types';

export const DEFAULT_INFERENCE_INIT_TIMEOUT_MS = 120_000;
export const DEFAULT_INFERENCE_SEGMENT_TIMEOUT_MS = 180_000;

export class InferenceWorkerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode) {
    super(code);
    this.name = 'InferenceWorkerError';
    this.code = code;
  }
}

export interface WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface InferenceBridgeOptions {
  workerFactory?: () => WorkerLike;
  initTimeoutMs?: number;
  segmentTimeoutMs?: number;
}

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  onStatus?: (code: WorkerStatusCode) => void;
  timeoutMs: number;
  timerId: ReturnType<typeof setTimeout> | null;
}

export class InferenceBridge {
  private worker: WorkerLike | null = null;
  private initializedModelId: ModelId | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private onDeviceLostCallback: (() => void) | null = null;
  private onWorkerRecycledCallback: (() => void) | null = null;
  private readonly workerFactory: () => WorkerLike;
  private readonly initTimeoutMs: number;
  private readonly segmentTimeoutMs: number;

  constructor(options: InferenceBridgeOptions = {}) {
    this.workerFactory =
      options.workerFactory ??
      (() =>
        new Worker(new URL('../workers/inference.worker.ts', import.meta.url), {
          type: 'module',
        }));
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INFERENCE_INIT_TIMEOUT_MS;
    this.segmentTimeoutMs = options.segmentTimeoutMs ?? DEFAULT_INFERENCE_SEGMENT_TIMEOUT_MS;
  }

  setOnDeviceLost(cb: (() => void) | null): void {
    this.onDeviceLostCallback = cb;
  }

  setOnWorkerRecycled(cb: (() => void) | null): void {
    this.onWorkerRecycledCallback = cb;
  }

  getInitializedModelId(): ModelId | null {
    return this.initializedModelId;
  }

  private clearTimer(entry: PendingRequest<unknown>): void {
    if (entry.timerId !== null) {
      clearTimeout(entry.timerId);
      entry.timerId = null;
    }
  }

  private armTimer(requestId: string, entry: PendingRequest<unknown>): void {
    this.clearTimer(entry);
    if (entry.timeoutMs <= 0) return;
    entry.timerId = setTimeout(() => {
      if (!this.pending.has(requestId)) return;
      console.error(
        `[inferenceBridge][timeout] Request ${requestId} exceeded ${entry.timeoutMs}ms`,
      );
      this.failAndRecycleWorker('INFERENCE_FAILED');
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

  private failAndRecycleWorker(code: BatchErrorCode): void {
    const hadWorkerOrModel = this.worker !== null || this.initializedModelId !== null;
    const oldWorker = this.worker;
    this.worker = null;
    if (oldWorker) {
      oldWorker.onmessage = null;
      oldWorker.onerror = null;
      oldWorker.onmessageerror = null;
      try {
        oldWorker.terminate();
      } catch (err) {
        console.warn('[inferenceBridge][terminate]', err);
      }
    }
    this.initializedModelId = null;

    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      this.clearTimer(entry);
      entry.reject(new InferenceWorkerError(code));
    }

    if (hadWorkerOrModel && this.onWorkerRecycledCallback) {
      try {
        this.onWorkerRecycledCallback();
      } catch (cbErr) {
        console.warn('[inferenceBridge][on-worker-recycled]', cbErr);
      }
    }
  }

  private ensureWorker(): WorkerLike {
    if (!this.worker) {
      const worker = this.workerFactory();
      this.worker = worker;
      worker.onmessage = (event: MessageEvent<InferenceWorkerResponse>) => {
        // Ignore stale events from a previously terminated worker instance
        if (this.worker !== worker) return;
        const msg = event.data;
        if (msg.type === 'DEVICE_LOST') {
          this.onDeviceLostCallback?.();
          return;
        }
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;

        if (msg.type === 'STATUS') {
          // Refresh head timeout on active worker status heartbeats
          this.armTimer(msg.requestId, entry);
          entry.onStatus?.(msg.code);
          return;
        }

        this.pending.delete(msg.requestId);
        this.clearTimer(entry);
        if (msg.type === 'MODEL_READY') {
          this.initializedModelId = msg.modelId;
          entry.resolve({ modelId: msg.modelId, activeProvider: msg.activeProvider });
          this.armNextHeadTimer();
        } else if (msg.type === 'SEGMENT_RESULT') {
          entry.resolve(msg.result);
          this.armNextHeadTimer();
        } else if (msg.type === 'WORKER_ERROR') {
          const shouldRecycle = Boolean(msg.fatalWasmTrap);
          entry.reject(new InferenceWorkerError(msg.code));
          if (shouldRecycle) {
            console.warn(
              '[inferenceBridge][wasm-trap] Recycling inference worker after fatal WASM trap',
            );
            this.failAndRecycleWorker(msg.code);
          } else {
            this.armNextHeadTimer();
          }
        }
      };

      worker.onerror = (errEvent) => {
        if (this.worker !== worker) return;
        console.error('[inferenceBridge][worker-crash]', errEvent);
        this.failAndRecycleWorker('INFERENCE_FAILED');
      };

      worker.onmessageerror = (errEvent) => {
        if (this.worker !== worker) return;
        console.error('[inferenceBridge][message-error]', errEvent);
        this.failAndRecycleWorker('INFERENCE_FAILED');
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
      const entry: PendingRequest<unknown> = {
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
        console.error(`[inferenceBridge][postMessage:${requestId}]`, postErr);
        this.failAndRecycleWorker('INFERENCE_FAILED');
        reject(new InferenceWorkerError('INFERENCE_FAILED'));
      }
    });
  }

  initModel(params: {
    modelId: ModelId;
    modelBytes: ArrayBuffer;
    ortWasmBaseUrl: string;
    preferredProvider: ExecutionProvider;
    crossOriginIsolated: boolean;
    threads: number;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<{ modelId: ModelId; activeProvider: ExecutionProvider }> {
    this.initializedModelId = null;
    const requestId = this.nextRequestId('init');
    return this.registerRequest(requestId, this.initTimeoutMs, params.onStatus, (worker) => {
      const req: InferenceWorkerRequest = {
        type: 'INIT_MODEL',
        requestId,
        modelId: params.modelId,
        modelBytes: params.modelBytes,
        ortWasmBaseUrl: params.ortWasmBaseUrl,
        preferredProvider: params.preferredProvider,
        crossOriginIsolated: params.crossOriginIsolated,
        threads: params.threads,
      };
      // Transfer model ArrayBuffer zero-copy into the inference worker
      worker.postMessage(req, [params.modelBytes]);
    });
  }

  segmentImage(params: {
    itemId: string;
    file: File;
    maxLongEdgePx: number;
    preserveExistingAlpha: boolean;
    enablePass2: boolean;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<InferenceSegmentResult> {
    const requestId = this.nextRequestId('seg');
    return this.registerRequest(requestId, this.segmentTimeoutMs, params.onStatus, (worker) => {
      const req: InferenceWorkerRequest = {
        type: 'SEGMENT_IMAGE',
        requestId,
        itemId: params.itemId,
        file: params.file,
        maxLongEdgePx: params.maxLongEdgePx,
        preserveExistingAlpha: params.preserveExistingAlpha,
        enablePass2: params.enablePass2,
      };
      worker.postMessage(req);
    });
  }

  terminate(): void {
    this.failAndRecycleWorker('INFERENCE_FAILED');
  }
}
