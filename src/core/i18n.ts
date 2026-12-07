import type { BatchErrorCode, Locale, WorkerStatusCode } from './types';

const LOCALE_STORAGE_KEY = 'bgr_ui_locale';

export type MessageKey =
  | WorkerStatusCode
  | BatchErrorCode
  | 'APP_TITLE'
  | 'APP_SUBTITLE'
  | 'PRIVACY_BADGE'
  | 'LANG_TOGGLE_LABEL'
  | 'SECTION_RUNTIME_TITLE'
  | 'LABEL_ISOLATION'
  | 'LABEL_WASM_CORE'
  | 'LABEL_ENCODERS'
  | 'LABEL_MODEL_CDN'
  | 'STATE_ENABLED'
  | 'STATE_DISABLED'
  | 'STATE_CONFIGURED'
  | 'STATE_UNCONFIGURED'
  | 'STATE_CHECKING'
  | 'STATE_READY'
  | 'STATE_FAILED'
  | 'M0_STATUS_NOTE';

const DICTIONARY: Record<Locale, Record<MessageKey, string>> = {
  en: {
    APP_TITLE: 'Batch Background Remover',
    APP_SUBTITLE: '100% Client-Side WebGPU AI + Rust/WASM Optical Matting',
    PRIVACY_BADGE: 'Zero Uploads · Runs Locally',
    LANG_TOGGLE_LABEL: 'Switch display language',
    SECTION_RUNTIME_TITLE: 'Milestone 0 Runtime Verification',
    LABEL_ISOLATION: 'Cross-Origin Isolation (COOP/COEP)',
    LABEL_WASM_CORE: 'Rust/WASM Optical Core',
    LABEL_ENCODERS: 'Pure-Rust PNG / JPG Encoders',
    LABEL_MODEL_CDN: 'Model CDN Base URL',
    STATE_ENABLED: 'Enabled',
    STATE_DISABLED: 'Not Isolated',
    STATE_CONFIGURED: 'Configured',
    STATE_UNCONFIGURED: 'Set VITE_MODEL_BASE_URL',
    STATE_CHECKING: 'Checking…',
    STATE_READY: 'Ready',
    STATE_FAILED: 'Failed',
    M0_STATUS_NOTE:
      'Foundation verified. Ready for Milestone 1 (Hardware Probe, Resumable Model Loader & 2-Pass WebGPU Inference).',
    IDLE: 'Idle',
    WASM_LOADING: 'Loading Rust/WASM optical core…',
    WASM_READY: 'Rust/WASM core ready',
    MODEL_LOADING: 'Loading AI model…',
    MODEL_READY: 'AI model ready',
    HEIC_DECODING: 'Decoding HEIC image…',
    PASS1_INFERENCE: 'Running global AI segmentation…',
    PASS2_REFINING: 'Refining subject crop (Pass 2)…',
    OPTICAL_MATTING: 'Applying optical edge matting…',
    ENCODING_OUTPUT: 'Encoding straight-alpha output…',
    DONE: 'Completed',
    DECODE_CMYK: 'Unsupported CMYK JPEG color space. Convert to sRGB and retry.',
    DECODE_CORRUPT: 'Corrupted or unreadable image file.',
    DECODE_HEIC_FAILED: 'Failed to decode HEIC/HEIF image.',
    UNSUPPORTED_SVG: 'Vector SVG does not require raster background removal.',
    INFERENCE_FAILED: 'AI segmentation failed for this image.',
    OPTICAL_FAILED: 'Optical matting failed for this image.',
    EMPTY_MASK_WARNING: 'Manual review needed: no subject detected.',
    FULL_MASK_WARNING: 'Manual review needed: background not removed.',
    ANIMATED_FIRST_FRAME_EXTRACTED: 'Animated image detected: first frame extracted.',
    DOWNSCALED_LARGE_IMAGE: 'Ultra-high-res image downscaled safely for device limits.',
    QUOTA_EXCEEDED: 'Low browser storage quota: switched to 10-image bounded chunks.',
    WEBGPU_DEVICE_LOST: 'WebGPU device lost. Completed images are safely preserved.',
    MODEL_NAN_DETECTED: 'FP16 numerical instability detected; falling back automatically.',
    MODEL_DOWNLOAD_FAILED: 'Model download failed after retries. Check connection.',
  },
  vi: {
    APP_TITLE: 'Tách Nền Ảnh Hàng Loạt',
    APP_SUBTITLE: '100% Xử Lý Tại Máy · WebGPU AI + Hậu Kỳ Quang Học Rust/WASM',
    PRIVACY_BADGE: 'Không Upload · Chạy Cục Bộ',
    LANG_TOGGLE_LABEL: 'Đổi ngôn ngữ giao diện',
    SECTION_RUNTIME_TITLE: 'Kiểm định Hạ tầng Milestone 0',
    LABEL_ISOLATION: 'Cô lập Đa nguồn (COOP/COEP)',
    LABEL_WASM_CORE: 'Lõi Quang học Rust/WASM',
    LABEL_ENCODERS: 'Bộ nén PNG / JPG thuần Rust',
    LABEL_MODEL_CDN: 'URL CDN Model AI',
    STATE_ENABLED: 'Đã bật',
    STATE_DISABLED: 'Chưa cô lập',
    STATE_CONFIGURED: 'Đã cấu hình',
    STATE_UNCONFIGURED: 'Cần đặt VITE_MODEL_BASE_URL',
    STATE_CHECKING: 'Đang kiểm tra…',
    STATE_READY: 'Sẵn sàng',
    STATE_FAILED: 'Lỗi',
    M0_STATUS_NOTE:
      'Khung nền tảng đã kiểm định xong. Sẵn sàng chuyển sang Milestone 1 (Thăm dò phần cứng, Tải model chịu lỗi & Suy luận WebGPU 2-Pass).',
    IDLE: 'Chờ xử lý',
    WASM_LOADING: 'Đang nạp lõi quang học Rust/WASM…',
    WASM_READY: 'Lõi Rust/WASM sẵn sàng',
    MODEL_LOADING: 'Đang tải model AI…',
    MODEL_READY: 'Model AI sẵn sàng',
    HEIC_DECODING: 'Đang giải mã ảnh HEIC…',
    PASS1_INFERENCE: 'Đang tách nền toàn cục…',
    PASS2_REFINING: 'Đang tinh chỉnh vùng chủ thể (Pass 2)…',
    OPTICAL_MATTING: 'Đang xử lý viền quang học…',
    ENCODING_OUTPUT: 'Đang nén ảnh Straight-Alpha…',
    DONE: 'Hoàn tất',
    DECODE_CMYK: 'Ảnh JPEG hệ màu CMYK chưa được hỗ trợ. Hãy chuyển sang sRGB.',
    DECODE_CORRUPT: 'Tệp ảnh bị hỏng hoặc không thể giải mã.',
    DECODE_HEIC_FAILED: 'Không thể giải mã tệp ảnh HEIC/HEIF.',
    UNSUPPORTED_SVG: 'Tệp vector SVG không cần tách nền raster.',
    INFERENCE_FAILED: 'Suy luận AI gặp lỗi trên ảnh này.',
    OPTICAL_FAILED: 'Hậu kỳ quang học gặp lỗi trên ảnh này.',
    EMPTY_MASK_WARNING: 'Cần kiểm tra thủ công: không tìm thấy chủ thể.',
    FULL_MASK_WARNING: 'Cần kiểm tra thủ công: chưa tách được nền.',
    ANIMATED_FIRST_FRAME_EXTRACTED: 'Ảnh động: đã trích xuất khung hình đầu tiên.',
    DOWNSCALED_LARGE_IMAGE: 'Ảnh siêu phân giải đã được thu phóng an toàn theo thiết bị.',
    QUOTA_EXCEEDED: 'Dung lượng bộ nhớ tạm thấp: tự động chia lô 10 ảnh/lượt tải.',
    WEBGPU_DEVICE_LOST: 'Mất kết nối WebGPU. Các ảnh đã xong vẫn được bảo toàn.',
    MODEL_NAN_DETECTED: 'Phát hiện tràn số FP16; hệ thống tự động lùi về chế độ an toàn.',
    MODEL_DOWNLOAD_FAILED: 'Tải model thất bại sau nhiều lần thử lại. Kiểm tra kết nối.',
  },
};

export function detectInitialLocale(
  storage?: Pick<Storage, 'getItem'> | null,
  navigatorLang?: string,
): Locale {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    const saved = store?.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'en' || saved === 'vi') {
      return saved;
    }
  } catch {
    // Incognito or restricted storage access falls back to navigator language
  }

  const lang = (navigatorLang ?? globalThis.navigator?.language ?? 'en').toLowerCase();
  return lang.startsWith('vi') ? 'vi' : 'en';
}

export function persistLocale(locale: Locale, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    store?.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage write failures in restricted environments
  }
}

export function t(key: MessageKey, locale: Locale = 'en'): string {
  return DICTIONARY[locale][key];
}
