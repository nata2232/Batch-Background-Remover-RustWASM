import type {
  BatchErrorCode,
  ExecutionProvider,
  InferenceSegmentResult,
  InferenceWorkerRequest,
  InferenceWorkerResponse,
  ModelId,
  WorkerStatusCode,
} from './types';

export class InferenceWorkerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode) {
    super(code);
    this.name = 'InferenceWorkerError';
    this.code = code;
  }
}

interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  onStatus?: (code: WorkerStatusCode) => void;
}

export class InferenceBridge {
  private worker: Worker | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private onDeviceLostCallback: (() => void) | null = null;

  setOnDeviceLost(cb: (() => void) | null): void {
    this.onDeviceLostCallback = cb;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/inference.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (event: MessageEvent<InferenceWorkerResponse>) => {
        const msg = event.data;
        if (msg.type === 'DEVICE_LOST') {
          this.onDeviceLostCallback?.();
          return;
        }
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;

        if (msg.type === 'STATUS') {
          entry.onStatus?.(msg.code);
          return;
        }

        this.pending.delete(msg.requestId);
        if (msg.type === 'MODEL_READY') {
          entry.resolve({ modelId: msg.modelId, activeProvider: msg.activeProvider });
        } else if (msg.type === 'SEGMENT_RESULT') {
          entry.resolve(msg.result);
        } else if (msg.type === 'WORKER_ERROR') {
          entry.reject(new InferenceWorkerError(msg.code));
        }
      };

      this.worker.onerror = () => {
        for (const [id, entry] of this.pending.entries()) {
          this.pending.delete(id);
          entry.reject(new InferenceWorkerError('INFERENCE_FAILED'));
        }
      };
    }
    return this.worker;
  }

  private nextRequestId(prefix: string): string {
    this.reqCounter += 1;
    return `${prefix}_${Date.now()}_${this.reqCounter}`;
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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('init');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });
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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('seg');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });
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
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new InferenceWorkerError('INFERENCE_FAILED'));
    }
  }
}
