export type Locale = 'en' | 'vi';

export type HardwareTier = 'tier1_gpu_fast' | 'tier2_gpu_standard' | 'tier3_cpu_fallback';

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
