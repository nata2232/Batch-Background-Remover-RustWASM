import type { BatchErrorCode, HardwareTier, Locale, WorkerStatusCode } from './types';

const LOCALE_STORAGE_KEY = 'bgr_ui_locale';

export type MessageKey =
  | WorkerStatusCode
  | BatchErrorCode
  | HardwareTier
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
  | 'M0_STATUS_NOTE'
  | 'TIER1_DESC'
  | 'TIER2_DESC_DESKTOP'
  | 'TIER2_DESC_MOBILE'
  | 'TIER3_DESC'
  | 'INCOGNITO_BADGE'
  | 'INCOGNITO_DESC'
  | 'CPU_MODE_FAST'
  | 'CPU_MODE_SHARP'
  | 'MODEL_SECTION_TITLE'
  | 'MODEL_LOAD_BTN'
  | 'MODEL_RELOAD_BTN'
  | 'MODEL_CLEAR_CACHE_BTN'
  | 'MODEL_CACHE_HIT'
  | 'MODEL_DOWNLOADING'
  | 'MODEL_RETRYING'
  | 'MODEL_VERIFYING'
  | 'MODEL_NOT_LOADED'
  | 'INFERENCE_SECTION_TITLE'
  | 'INFERENCE_PICK_IMAGE'
  | 'INFERENCE_DROP_HINT'
  | 'INFERENCE_PASS2_LABEL'
  | 'INFERENCE_ALPHA_LABEL'
  | 'INFERENCE_METRICS_TIME'
  | 'INFERENCE_METRICS_PROVIDER'
  | 'INFERENCE_METRICS_PASS2'
  | 'INFERENCE_PASS2_APPLIED'
  | 'INFERENCE_PASS2_SKIPPED'
  | 'INFERENCE_WARNINGS_TITLE'
  | 'OPTICAL_METRICS_TIME'
  | 'OPTICAL_METRICS_BBOX'
  | 'OPTICAL_METRICS_STORAGE'
  | 'OPTICAL_STORED_OPFS'
  | 'OPTICAL_STORED_MEMORY'
  | 'BACKDROP_CHECKER'
  | 'BACKDROP_BLACK'
  | 'BACKDROP_WHITE'
  | 'BACKDROP_NEON'
  | 'EXPORT_DOWNLOAD_PNG'
  | 'EXPORT_DOWNLOAD_JPG_WHITE'
  | 'EXPORT_LAST_STATUS';

const DICTIONARY: Record<Locale, Record<MessageKey, string>> = {
  en: {
    APP_TITLE: 'Batch Background Remover',
    APP_SUBTITLE: '100% Client-Side WebGPU AI + Rust/WASM Optical Matting',
    PRIVACY_BADGE: 'Zero Uploads · Runs Locally',
    LANG_TOGGLE_LABEL: 'Switch display language',
    SECTION_RUNTIME_TITLE: 'Runtime Diagnostics',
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
      'Milestone 2 active: WebGPU 2-Pass AI + Rust/WASM SIMD Optical Matting, Decontamination & Pure-Rust PNG/JPG.',
    tier1_gpu_fast: 'Tier 1 · GPU Fast',
    tier2_gpu_standard: 'Tier 2 · GPU Standard',
    tier3_cpu_fallback: 'Tier 3 · CPU Fallback',
    TIER1_DESC:
      'Local WebGPU FP16 acceleration (1024px) · up to 6000px · est. 1–2.5s/image · recommended <= 100 images/batch.',
    TIER2_DESC_DESKTOP:
      'Local WebGPU standard mode · capped at 4096px · recommended <= 50 images/batch.',
    TIER2_DESC_MOBILE:
      'Mobile GPU mode · capped at 4096px · recommended 10–15 images/batch to prevent mobile tab eviction.',
    TIER3_DESC:
      'No WebGPU adapter detected · running WASM SIMD CPU · recommended 5–10 images/batch (~15–25s/image in Sharp mode).',
    INCOGNITO_BADGE: 'Low-Quota / Incognito Mode',
    INCOGNITO_DESC:
      'Temporary storage is limited (< 300 MB or OPFS blocked). Batch downloads auto-chunk every 10 images in RAM.',
    CPU_MODE_FAST: 'Fast (u2netp · 4.4 MB)',
    CPU_MODE_SHARP: 'Sharp (BiRefNet-lite · 109 MB)',
    MODEL_SECTION_TITLE: 'AI Model Cache (R2 -> OPFS)',
    MODEL_LOAD_BTN: 'Load & Cache Model',
    MODEL_RELOAD_BTN: 'Reload Model',
    MODEL_CLEAR_CACHE_BTN: 'Clear OPFS Cache',
    MODEL_CACHE_HIT: 'Loaded from OPFS cache (0 B network)',
    MODEL_DOWNLOADING: 'Streaming from R2 CDN…',
    MODEL_RETRYING: 'Connection interrupted — resuming via HTTP Range…',
    MODEL_VERIFYING: 'Verifying SHA-256 digest…',
    MODEL_NOT_LOADED: 'Model not loaded yet',
    INFERENCE_SECTION_TITLE: 'AI + Rust/WASM Optical Matting Workbench (M2)',
    INFERENCE_PICK_IMAGE: 'Choose test image (JPG / PNG / WebP / AVIF / HEIC)',
    INFERENCE_DROP_HINT: 'Images stay 100% on your device. Decoded strictly inside Web Workers.',
    INFERENCE_PASS2_LABEL: 'Enable Safe Pass 2 (Crop-to-Subject, IoU >= 0.55)',
    INFERENCE_ALPHA_LABEL: 'Preserve existing alpha channel',
    INFERENCE_METRICS_TIME: 'AI Inference',
    INFERENCE_METRICS_PROVIDER: 'Active Engine',
    INFERENCE_METRICS_PASS2: 'Pass 2 Refine',
    INFERENCE_PASS2_APPLIED: 'Applied',
    INFERENCE_PASS2_SKIPPED: 'Skipped (Pass 1 optimal)',
    INFERENCE_WARNINGS_TITLE: 'Quality / Decode Notices',
    OPTICAL_METRICS_TIME: 'Rust Optical + PNG',
    OPTICAL_METRICS_BBOX: 'Clean Alpha BBox',
    OPTICAL_METRICS_STORAGE: 'Base Output Storage',
    OPTICAL_STORED_OPFS: 'OPFS Disk',
    OPTICAL_STORED_MEMORY: 'In-Memory (Incognito)',
    BACKDROP_CHECKER: 'Checker',
    BACKDROP_BLACK: 'Black',
    BACKDROP_WHITE: 'White',
    BACKDROP_NEON: 'Neon Halo Check',
    EXPORT_DOWNLOAD_PNG: 'Download Straight-Alpha PNG',
    EXPORT_DOWNLOAD_JPG_WHITE: 'Download Pure-Rust JPG (White BG)',
    EXPORT_LAST_STATUS: 'Last export',
    IDLE: 'Idle',
    WASM_LOADING: 'Loading Rust/WASM optical core…',
    WASM_READY: 'Rust/WASM core ready',
    MODEL_LOADING: 'Initializing AI session…',
    MODEL_READY: 'AI model ready',
    HEIC_DECODING: 'Decoding HEIC image via lazy WASM…',
    PASS1_INFERENCE: 'Running Pass 1 global segmentation…',
    PASS2_REFINING: 'Running Pass 2 crop-to-subject refine…',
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
    MODEL_NAN_DETECTED: 'FP16 numerical instability detected; falling back to WASM SIMD.',
    MODEL_DOWNLOAD_FAILED: 'Model download failed after retries. Check connection.',
  },
  vi: {
    APP_TITLE: 'Tách Nền Ảnh Hàng Loạt',
    APP_SUBTITLE: '100% Xử Lý Tại Máy · WebGPU AI + Hậu Kỳ Quang Học Rust/WASM',
    PRIVACY_BADGE: 'Không Upload · Chạy Cục Bộ',
    LANG_TOGGLE_LABEL: 'Đổi ngôn ngữ giao diện',
    SECTION_RUNTIME_TITLE: 'Chẩn đoán Hạ tầng Runtime',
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
      'Milestone 2 đang hoạt động: AI WebGPU 2-Pass + Lõi Quang học Rust/WASM SIMD, Khử ám màu nền & Nén PNG/JPG thuần Rust.',
    tier1_gpu_fast: 'Tier 1 · GPU Nhanh',
    tier2_gpu_standard: 'Tier 2 · GPU Tiêu chuẩn',
    tier3_cpu_fallback: 'Tier 3 · CPU Dự phòng',
    TIER1_DESC:
      'Tăng tốc WebGPU FP16 cục bộ (1024px) · tối đa 6000px · ước tính 1–2.5 giây/ảnh · khuyến nghị <= 100 ảnh/lô.',
    TIER2_DESC_DESKTOP:
      'WebGPU tiêu chuẩn · kẹp cạnh dài tối đa 4096px · khuyến nghị <= 50 ảnh/lô.',
    TIER2_DESC_MOBILE:
      'Chế độ GPU Di động · kẹp tối đa 4096px · khuyến nghị 10–15 ảnh/lượt để tránh thu hồi tab.',
    TIER3_DESC:
      'Không phát hiện WebGPU · chạy WASM SIMD CPU · khuyến nghị 5–10 ảnh/lượt (~15–25s/ảnh ở chế độ Sắc nét).',
    INCOGNITO_BADGE: 'Chế độ Ẩn danh / Giới hạn Bộ nhớ',
    INCOGNITO_DESC:
      'Dung lượng lưu trữ tạm thấp (< 300 MB hoặc OPFS bị chặn). Tự động chia gói tải mỗi 10 ảnh trong RAM.',
    CPU_MODE_FAST: 'Nhanh (u2netp · 4.4 MB)',
    CPU_MODE_SHARP: 'Sắc nét (BiRefNet-lite · 109 MB)',
    MODEL_SECTION_TITLE: 'Bộ nhớ đệm Model AI (R2 -> OPFS)',
    MODEL_LOAD_BTN: 'Tải & Lưu Cache Model',
    MODEL_RELOAD_BTN: 'Nạp lại Model',
    MODEL_CLEAR_CACHE_BTN: 'Xóa Cache OPFS',
    MODEL_CACHE_HIT: 'Nạp từ OPFS cục bộ (0 B mạng)',
    MODEL_DOWNLOADING: 'Đang tải stream từ R2 CDN…',
    MODEL_RETRYING: 'Đứt kết nối — đang nối tiếp bằng HTTP Range…',
    MODEL_VERIFYING: 'Đang kiểm tra mã băm SHA-256…',
    MODEL_NOT_LOADED: 'Chưa nạp model',
    INFERENCE_SECTION_TITLE: 'Kiểm thử AI + Hậu kỳ Quang học Rust/WASM (M2)',
    INFERENCE_PICK_IMAGE: 'Chọn ảnh kiểm thử (JPG / PNG / WebP / AVIF / HEIC)',
    INFERENCE_DROP_HINT:
      'Ảnh tuyệt đối không rời khỏi thiết bị. Giải mã hoàn toàn trong Web Workers.',
    INFERENCE_PASS2_LABEL: 'Bật Pass 2 an toàn (Crop-to-Subject, kiểm tra IoU >= 0.55)',
    INFERENCE_ALPHA_LABEL: 'Giữ lại kênh alpha gốc (nếu có)',
    INFERENCE_METRICS_TIME: 'Suy luận AI',
    INFERENCE_METRICS_PROVIDER: 'Engine thực thi',
    INFERENCE_METRICS_PASS2: 'Tinh chỉnh Pass 2',
    INFERENCE_PASS2_APPLIED: 'Đã áp dụng',
    INFERENCE_PASS2_SKIPPED: 'Bỏ qua (Pass 1 tối ưu)',
    INFERENCE_WARNINGS_TITLE: 'Cảnh báo chất lượng / giải mã',
    OPTICAL_METRICS_TIME: 'Quang học Rust + PNG',
    OPTICAL_METRICS_BBOX: 'Khung bao sạch (BBox)',
    OPTICAL_METRICS_STORAGE: 'Lưu trữ kết quả gốc',
    OPTICAL_STORED_OPFS: 'Ổ đĩa OPFS',
    OPTICAL_STORED_MEMORY: 'Bộ nhớ RAM (Ẩn danh)',
    BACKDROP_CHECKER: 'Caro',
    BACKDROP_BLACK: 'Đen',
    BACKDROP_WHITE: 'Trắng',
    BACKDROP_NEON: 'Neon soi halo',
    EXPORT_DOWNLOAD_PNG: 'Tải PNG Straight-Alpha',
    EXPORT_DOWNLOAD_JPG_WHITE: 'Tải JPG thuần Rust (Nền trắng)',
    EXPORT_LAST_STATUS: 'Lần xuất gần nhất',
    IDLE: 'Chờ xử lý',
    WASM_LOADING: 'Đang nạp lõi quang học Rust/WASM…',
    WASM_READY: 'Lõi Rust/WASM sẵn sàng',
    MODEL_LOADING: 'Đang khởi tạo phiên AI…',
    MODEL_READY: 'Model AI sẵn sàng',
    HEIC_DECODING: 'Đang giải mã ảnh HEIC bằng WASM tải lười…',
    PASS1_INFERENCE: 'Đang tách nền toàn cục (Pass 1)…',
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
    MODEL_NAN_DETECTED: 'Phát hiện tràn số FP16; tự động lùi về WASM SIMD.',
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
