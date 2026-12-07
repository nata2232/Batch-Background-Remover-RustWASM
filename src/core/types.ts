export type Locale = 'en' | 'vi';

export type HardwareTier = 'tier1_gpu_fast' | 'tier2_gpu_standard' | 'tier3_cpu_fallback';

export type ModelId = 'birefnet-lite' | 'cpu-fallback';

export type ExecutionProvider = 'webgpu' | 'wasm';

export type InspectBackdrop = 'checker' | 'black' | 'white' | 'neon';

export type AspectRatioPreset = 'original' | '1:1' | '4:5';

export type ExportFormat = 'png' | 'jpg';

export interface CleanAlphaBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExportPreset {
  autoTrim: boolean;
  paddingPercent: number;
  aspectRatio: AspectRatioPreset;
  backgroundColor: string | null; // null = transparent (PNG only), hex "#FFFFFF" = solid
  format: ExportFormat;
  jpgQuality: number;
}

export type WorkerStatusCode =
  | 'IDLE'
  | 'WASM_LOADING'
  | 'WASM_READY'
  | 'MODEL_LOADING'
  | 'MODEL_READY'
  | 'HEIC_DECODING'
  | 'PASS1_INFERENCE'
  | 'PASS2_REFINING'
  | 'OPTICAL_MATTING'
  | 'ENCODING_OUTPUT'
  | 'DONE';

export type BatchErrorCode =
  | 'DECODE_CMYK'
  | 'DECODE_CORRUPT'
  | 'DECODE_HEIC_FAILED'
  | 'UNSUPPORTED_SVG'
  | 'INFERENCE_FAILED'
  | 'OPTICAL_FAILED'
  | 'EMPTY_MASK_WARNING'
  | 'FULL_MASK_WARNING'
  | 'ANIMATED_FIRST_FRAME_EXTRACTED'
  | 'DOWNSCALED_LARGE_IMAGE'
  | 'QUOTA_EXCEEDED'
  | 'WEBGPU_DEVICE_LOST'
  | 'MODEL_NAN_DETECTED'
  | 'MODEL_DOWNLOAD_FAILED';

export interface HardwareCapabilities {
  tier: HardwareTier;
  hasWebGpu: boolean;
  hasShaderF16: boolean;
  maxStorageBufferBindingSize: number;
  maxTextureDimension2D: number;
  isMobile: boolean;
  crossOriginIsolated: boolean;
  hardwareConcurrency: number;
  opfsSupported: boolean;
  storageAvailableBytes: number | null;
  isLowQuotaIncognito: boolean;
  maxLongEdgePx: number;
  recommendedBatchSize: number;
  incognitoChunkSize: number;
  defaultModel: ModelId;
  preferredProvider: ExecutionProvider;
}

export interface ModelDownloadProgress {
  modelId: ModelId;
  stage: 'checking' | 'downloading' | 'retrying' | 'verifying' | 'ready' | 'error';
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  fromCache: boolean;
  attempt: number;
}

export interface OpticalHealthReport {
  status: WorkerStatusCode;
  coreVersion: string;
  simd128Enabled: boolean;
  pngEncoderOk: boolean;
  jpgEncoderOk: boolean;
}

export interface OpticalMatteResult {
  itemId: string;
  jobId: string;
  width: number;
  height: number;
  bbox: CleanAlphaBBox;
  thumbWidth: number;
  thumbHeight: number;
  thumbPngBuffer: ArrayBuffer;
  basePngBytes: number;
  maskLz4Bytes: number;
  specklesRemoved: number;
  savedToOpfs: boolean;
  /** Present only when savedToOpfs === false (Incognito / Low-Quota bounded memory mode). */
  basePngBuffer?: ArrayBuffer;
  maskLz4Buffer?: ArrayBuffer;
  elapsedMs: number;
}

export interface OpticalExportResult {
  itemId: string;
  format: ExportFormat;
  outputBuffer: ArrayBuffer;
  elapsedMs: number;
}

export type OpticalWorkerRequest =
  | {
      type: 'HEALTH_CHECK';
      requestId: string;
    }
  | {
      type: 'PROCESS_MATTE';
      requestId: string;
      jobId: string;
      itemId: string;
      file: File;
      targetWidth: number;
      targetHeight: number;
      maskBuffer: ArrayBuffer;
      maskWidth: number;
      maskHeight: number;
      thumbMaxPx: number;
      saveToOpfs: boolean;
      heicRgbaBuffer?: ArrayBuffer;
    }
  | {
      type: 'EXPORT_ITEM';
      requestId: string;
      jobId: string;
      itemId: string;
      bbox: CleanAlphaBBox;
      preset: ExportPreset;
      /** Used in Incognito when OPFS storage is unavailable. */
      basePngBuffer?: ArrayBuffer;
    };

export type OpticalWorkerResponse =
  | {
      type: 'STATUS';
      requestId: string;
      itemId?: string;
      code: WorkerStatusCode;
    }
  | {
      type: 'HEALTH_RESULT';
      requestId: string;
      report: OpticalHealthReport;
    }
  | {
      type: 'MATTE_RESULT';
      requestId: string;
      result: OpticalMatteResult;
    }
  | {
      type: 'EXPORT_RESULT';
      requestId: string;
      result: OpticalExportResult;
    }
  | {
      type: 'WORKER_ERROR';
      requestId: string;
      itemId?: string;
      code: BatchErrorCode;
    };

export type InferenceWorkerRequest =
  | {
      type: 'INIT_MODEL';
      requestId: string;
      modelId: ModelId;
      modelBytes: ArrayBuffer;
      ortWasmBaseUrl: string;
      preferredProvider: ExecutionProvider;
      crossOriginIsolated: boolean;
      threads: number;
    }
  | {
      type: 'SEGMENT_IMAGE';
      requestId: string;
      itemId: string;
      file: File;
      maxLongEdgePx: number;
      preserveExistingAlpha: boolean;
      enablePass2: boolean;
    }
  | {
      type: 'DISPOSE';
      requestId: string;
    };

export interface InferenceSegmentResult {
  itemId: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  maskWidth: number;
  maskHeight: number;
  maskBuffer: ArrayBuffer;
  warnings: BatchErrorCode[];
  pass2Applied: boolean;
  pass2IoU: number | null;
  hadExistingAlpha: boolean;
  heicRgbaBuffer?: ArrayBuffer;
  elapsedMs: number;
  activeProvider: ExecutionProvider;
  fallbackTriggered: boolean;
}

export type InferenceWorkerResponse =
  | {
      type: 'STATUS';
      requestId: string;
      itemId?: string;
      code: WorkerStatusCode;
    }
  | {
      type: 'MODEL_READY';
      requestId: string;
      modelId: ModelId;
      activeProvider: ExecutionProvider;
    }
  | {
      type: 'SEGMENT_RESULT';
      requestId: string;
      result: InferenceSegmentResult;
    }
  | {
      type: 'DEVICE_LOST';
      code: 'WEBGPU_DEVICE_LOST';
    }
  | {
      type: 'WORKER_ERROR';
      requestId: string;
      itemId?: string;
      code: BatchErrorCode;
    };
