export type Locale = 'en' | 'vi';

export type HardwareTier = 'tier1_gpu_fast' | 'tier2_gpu_standard' | 'tier3_cpu_fallback';

export type ModelId = 'birefnet-lite' | 'cpu-fallback';

export type ExecutionProvider = 'webgpu' | 'wasm';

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

export type OpticalWorkerRequest = {
  type: 'HEALTH_CHECK';
  requestId: string;
};

export type OpticalWorkerResponse =
  | {
      type: 'HEALTH_RESULT';
      requestId: string;
      report: OpticalHealthReport;
    }
  | {
      type: 'WORKER_ERROR';
      requestId: string;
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
