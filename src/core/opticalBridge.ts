import type {
  BatchErrorCode,
  BrushPatchResult,
  BrushSessionOpenedResult,
  BrushToolMode,
  CleanAlphaBBox,
  ExportPreset,
  OpticalBuildZipResult,
  OpticalExportResult,
  OpticalHealthReport,
  OpticalMatteResult,
  OpticalWorkerRequest,
  OpticalWorkerResponse,
  OpticalZipEntry,
  WorkerStatusCode,
} from './types';

export class OpticalWorkerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode) {
    super(code);
    this.name = 'OpticalWorkerError';
    this.code = code;
  }
}

interface PendingOpticalRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  onStatus?: (code: WorkerStatusCode) => void;
}

export class OpticalBridge {
  private worker: Worker | null = null;
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingOpticalRequest<unknown>>();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/optical.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (event: MessageEvent<OpticalWorkerResponse>) => {
        const msg = event.data;
        const entry = this.pending.get(msg.requestId);
        if (!entry) return;

        if (msg.type === 'STATUS') {
          entry.onStatus?.(msg.code);
          return;
        }

        this.pending.delete(msg.requestId);
        if (msg.type === 'HEALTH_RESULT') {
          entry.resolve(msg.report);
        } else if (msg.type === 'MATTE_RESULT') {
          entry.resolve(msg.result);
        } else if (msg.type === 'EXPORT_RESULT') {
          entry.resolve(msg.result);
        } else if (msg.type === 'ZIP_RESULT') {
          entry.resolve(msg.result);
        } else if (msg.type === 'BRUSH_OPENED') {
          entry.resolve(msg.result);
        } else if (msg.type === 'BRUSH_PATCH') {
          entry.resolve(msg.result);
        } else if (msg.type === 'BRUSH_CLOSED') {
          entry.resolve(undefined);
        } else if (msg.type === 'WORKER_ERROR') {
          entry.reject(new OpticalWorkerError(msg.code));
        }
      };

      this.worker.onerror = () => {
        for (const [id, entry] of this.pending.entries()) {
          this.pending.delete(id);
          entry.reject(new OpticalWorkerError('OPTICAL_FAILED'));
        }
      };
    }
    return this.worker;
  }

  private nextRequestId(prefix: string): string {
    this.reqCounter += 1;
    return `${prefix}_${Date.now()}_${this.reqCounter}`;
  }

  healthCheck(): Promise<OpticalHealthReport> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('health');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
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
    mattingMode?: 'photo_ai' | 'solid_graphic';
    solidTolerance?: number;
    removeInteriorHoles?: boolean;
    onStatus?: (code: WorkerStatusCode) => void;
  }): Promise<OpticalMatteResult> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('matte');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });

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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('export');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });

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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('zip');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });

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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('brush_open');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });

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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('brush_stroke');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });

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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('brush_undo');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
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
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId('brush_commit');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onStatus: params.onStatus,
      });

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

  closeBrushSession(): Promise<void> {
    if (!this.worker) return Promise.resolve();
    const worker = this.worker;
    const requestId = this.nextRequestId('brush_close');

    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      worker.postMessage({ type: 'CLOSE_BRUSH_SESSION', requestId } satisfies OpticalWorkerRequest);
    });
  }

  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new OpticalWorkerError('OPTICAL_FAILED'));
    }
  }
}

export function checkOpticalWorkerHealth(): Promise<OpticalHealthReport> {
  const bridge = new OpticalBridge();
  return bridge.healthCheck().finally(() => bridge.terminate());
}
