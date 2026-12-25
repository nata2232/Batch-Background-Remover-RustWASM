export type Locale = 'en' | 'vi';

export type HardwareTier = 'tier1_gpu_fast' | 'tier2_gpu_standard' | 'tier3_cpu_fallback';

export type ModelId = 'birefnet-lite' | 'cpu-fallback';

export type ExecutionProvider = 'webgpu' | 'wasm';

export type InspectBackdrop = 'checker' | 'black' | 'white' | 'neon';

export type AspectRatioPreset = 'original' | '1:1' | '4:5';

export type ExportFormat = 'png' | 'jpg';

export type PrintAlphaMode = 'standard' | 'dtf_safe' | 'dtf_halftone';

export type BrushToolMode = 'keep' | 'erase' | 'smart_edge';

export type MattingMode = 'auto' | 'photo_ai' | 'solid_graphic';

export type ResolvedMattingMode = 'photo_ai' | 'solid_graphic';

export type AutoModeReasonCode =
  | 'MANUAL'
  | 'AUTO_SOLID_GRAPHIC'
  | 'AUTO_PHOTO_NON_UNIFORM_BORDER'
  | 'AUTO_PHOTO_STUDIO_SHADOW'
  | 'AUTO_PHOTO_PHOTOGRAPHIC'
  | 'AUTO_SOLID_RESCUED_AI_MISSED'
  | 'MANUAL_SOLID_FALLBACK_PHOTO';

export interface MattingSettings {
  mode: MattingMode;
  /** Adaptive border distance tolerance multiplier (1.0 balanced, 1.35 strong, 1.7 tight). */
  solidTolerance: number;
  /** When true, also removes all enclosed BG-colored pockets (logos/rings) regardless of AI mask. */
  removeInteriorHoles: boolean;
}

export interface BrushSessionOpenedResult {
  jobId: string;
  itemId: string;
  width: number;
  height: number;
  workRgbaBuffer: ArrayBuffer;
  origRgbaBuffer: ArrayBuffer;
  elapsedMs: number;
}

export interface BrushPatchResult {
  x: number;
  y: number;
  width: number;
  height: number;
  rgbaBuffer: ArrayBuffer | null;
  canUndo: boolean;
  elapsedMs: number;
}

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
  /** Optional DTF/DTG transparent PNG alpha finishing mode (defaults to 'standard'). */
  printAlphaMode?: PrintAlphaMode;
  /** Blue-noise halftone dot pitch in pixels (`1..=8`, default `3`) when `printAlphaMode === 'dtf_halftone'`. */
  halftoneDotPx?: number;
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
  /** True when the image border matches a uniform solid or subtly textured canvas background. */
  solidBgDetected?: boolean;
  /** Actual engine executed by Rust/WASM (`photo_ai` or `solid_graphic`). */
  resolvedMattingMode?: ResolvedMattingMode;
  /** Typed diagnostic reason explaining how `resolvedMattingMode` was selected. */
  autoModeReason?: AutoModeReasonCode;
  savedToOpfs: boolean;
  /** True when OPFS write failed with QuotaExceededError so orchestrator degrades to bounded RAM mode. */
  quotaExceeded?: boolean;
  /** Present only when savedToOpfs === false (Incognito / Low-Quota bounded memory mode). */
  basePngBuffer?: ArrayBuffer;
  maskLz4Buffer?: ArrayBuffer;
  /** Current WASM linear memory size in bytes (used by OpticalBridge to recycle worker above budget). */
  wasmHeapBytes?: number;
  elapsedMs: number;
}

export interface OpticalExportResult {
  itemId: string;
  format: ExportFormat;
  outputBuffer: ArrayBuffer;
  elapsedMs: number;
}

export interface OpticalZipEntry {
  itemId: string;
  archiveName: string;
  bbox: CleanAlphaBBox;
}

export interface OpticalBuildZipResult {
  jobId: string;
  zipFilename: string;
  zipBytes: number;
  fileCount: number;
  elapsedMs: number;
}

export interface OpticalOriginalPreviewResult {
  previewBuffer: ArrayBuffer;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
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
      mattingMode?: MattingMode;
      solidTolerance?: number;
      removeInteriorHoles?: boolean;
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
    }
  | {
      type: 'BUILD_ZIP';
      requestId: string;
      jobId: string;
      entries: OpticalZipEntry[];
      preset: ExportPreset;
    }
  | {
      type: 'OPEN_BRUSH_SESSION';
      requestId: string;
      jobId: string;
      itemId: string;
      file: File;
      targetWidth: number;
      targetHeight: number;
      basePngBuffer?: ArrayBuffer;
      maskLz4Buffer?: ArrayBuffer;
    }
  | {
      type: 'APPLY_BRUSH_STROKE';
      requestId: string;
      points: number[];
      radius: number;
      mode: BrushToolMode;
      hardness: number;
    }
  | {
      type: 'UNDO_BRUSH_STROKE';
      requestId: string;
    }
  | {
      type: 'COMMIT_BRUSH_SESSION';
      requestId: string;
      jobId: string;
      itemId: string;
      thumbMaxPx: number;
      saveToOpfs: boolean;
    }
  | {
      type: 'CLOSE_BRUSH_SESSION';
      requestId: string;
      jobId?: string;
      itemId?: string;
    }
  | {
      type: 'RENDER_ORIGINAL_PREVIEW';
      requestId: string;
      file: File;
      maxLongEdgePx: number;
    }
  | {
      type: 'WRITE_OPFS_FILE';
      requestId: string;
      /** Path segments under OPFS root (root must be 'batch' or 'models'). */
      path: string[];
      data: ArrayBuffer;
      /** Byte offset to write at (default 0). */
      offset?: number;
      /** Whether to truncate existing file to 0 before writing (default true when offset is 0). */
      truncate?: boolean;
    }
  | {
      type: 'DELETE_OPFS_FILE';
      requestId: string;
      path: string[];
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
      type: 'ZIP_RESULT';
      requestId: string;
      result: OpticalBuildZipResult;
    }
  | {
      type: 'BRUSH_OPENED';
      requestId: string;
      result: BrushSessionOpenedResult;
    }
  | {
      type: 'BRUSH_PATCH';
      requestId: string;
      result: BrushPatchResult;
    }
  | {
      type: 'BRUSH_CLOSED';
      requestId: string;
      /** Current WASM linear memory size in bytes so OpticalBridge can recycle idle brush heap. */
      wasmHeapBytes?: number;
    }
  | {
      type: 'ORIGINAL_PREVIEW_RESULT';
      requestId: string;
      result: OpticalOriginalPreviewResult;
    }
  | {
      type: 'OPFS_WRITE_RESULT';
      requestId: string;
      ok: boolean;
      quotaExceeded: boolean;
    }
  | {
      type: 'OPFS_DELETE_RESULT';
      requestId: string;
      ok: boolean;
    }
  | {
      type: 'WORKER_ERROR';
      requestId: string;
      itemId?: string;
      code: BatchErrorCode;
      /** True when a WebAssembly.RuntimeError / OOM trap may have poisoned the WASM instance. */
      fatalWasmTrap?: boolean;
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
      /** True when a WebAssembly.RuntimeError / OOM trap may have poisoned the WASM instance. */
      fatalWasmTrap?: boolean;
    };

export type BatchItemStatus = 'queued' | 'processing' | 'done' | 'error';

export type BatchRunStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'paused_incognito_chunk'
  | 'paused_device_lost'
  | 'done';

export interface BatchItemMeta {
  itemId: string;
  filename: string;
  fileSizeBytes: number;
  status: BatchItemStatus;
  workerStatus: WorkerStatusCode;
  errorCode: BatchErrorCode | null;
  warnings: BatchErrorCode[];
  originalWidth: number | null;
  originalHeight: number | null;
  width: number | null;
  height: number | null;
  bbox: CleanAlphaBBox | null;
  thumbUrl: string | null;
  basePngBytes: number;
  maskLz4Bytes: number;
  specklesRemoved: number;
  /** True when the image border matches a uniform solid or subtly textured canvas background. */
  solidBgDetected: boolean;
  /** Requested matting mode (`auto`, `photo_ai`, or `solid_graphic`). */
  mattingMode: MattingMode;
  /** Actual engine executed by Rust/WASM (`photo_ai` or `solid_graphic`). */
  resolvedMattingMode: ResolvedMattingMode;
  /** Typed reason code explaining auto/fallback routing (translated by UI via i18n). */
  autoModeReason: AutoModeReasonCode;
  savedToOpfs: boolean;
  /** True after an Incognito 10-image chunk is downloaded and its RAM output buffer is flushed. */
  chunkFlushed: boolean;
  pass2Applied: boolean;
  pass2IoU: number | null;
  aiElapsedMs: number | null;
  opticalElapsedMs: number | null;
}

export interface BatchSnapshot {
  jobId: string;
  status: BatchRunStatus;
  items: BatchItemMeta[];
  totalCount: number;
  completedCount: number;
  /** Number of completed items currently downloadable (persisted in OPFS or unflushed in RAM). */
  exportableCount: number;
  failedCount: number;
  queuedCount: number;
  /** Number of Incognito in-RAM items awaiting chunk download before RAM flush. */
  pendingIncognitoChunkCount: number;
  /** Number of Incognito chunks already downloaded & flushed. */
  flushedChunkCount: number;
  /** True when OPFS quota failed mid-batch or device started in Incognito/Low-Quota mode. */
  isBoundedMemoryMode: boolean;
  quotaExceededMidBatch: boolean;
  deviceLost: boolean;
  activeProvider: ExecutionProvider | null;
  activeItemId: string | null;
  activeWorkerStatus: WorkerStatusCode;
  etaSeconds: number | null;
  avgItemMs: number | null;
  totalElapsedMs: number;
}

export interface CheckpointItemRecord {
  itemId: string;
  filename: string;
  width: number;
  height: number;
  bbox: CleanAlphaBBox;
  basePngBytes: number;
  maskLz4Bytes: number;
  warnings: BatchErrorCode[];
}

export interface JobCheckpoint {
  jobId: string;
  createdAt: number;
  updatedAt: number;
  downloaded: boolean;
  totalCount: number;
  completedItems: CheckpointItemRecord[];
}

export interface RecoverableBatchSession {
  jobId: string;
  createdAt: number;
  updatedAt: number;
  totalCount: number;
  completedItems: CheckpointItemRecord[];
}
