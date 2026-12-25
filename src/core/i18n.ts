import type {
  AutoModeReasonCode,
  BatchErrorCode,
  HardwareTier,
  Locale,
  WorkerStatusCode,
} from './types';

const LOCALE_STORAGE_KEY = 'bgr_ui_locale';

export type MessageKey =
  | WorkerStatusCode
  | BatchErrorCode
  | AutoModeReasonCode
  | HardwareTier
  | 'APP_TITLE'
  | 'PRIVACY_BADGE'
  | 'LANG_TOGGLE_LABEL'
  | 'LANG_ACTIVE_LABEL'
  | 'LABEL_ISOLATION'
  | 'LABEL_WASM_CORE'
  | 'LABEL_ENCODERS'
  | 'LABEL_MODEL_CDN'
  | 'STATE_ENABLED'
  | 'STATE_DISABLED'
  | 'STATE_OFF'
  | 'STATE_CONFIGURED'
  | 'STATE_UNCONFIGURED'
  | 'STATE_CHECKING'
  | 'STATE_FAILED'
  | 'TIER1_DESC'
  | 'TIER2_DESC_DESKTOP'
  | 'TIER2_DESC_MOBILE'
  | 'TIER3_DESC'
  | 'INCOGNITO_BADGE'
  | 'INCOGNITO_DESC'
  | 'CPU_MODE_FAST'
  | 'CPU_MODE_SHARP'
  | 'MODEL_RELOAD_BTN'
  | 'MODEL_CLEAR_CACHE_BTN'
  | 'MODEL_CACHE_HIT'
  | 'MODEL_DOWNLOADING'
  | 'MODEL_RETRYING'
  | 'MODEL_VERIFYING'
  | 'MODEL_NOT_LOADED'
  | 'INFERENCE_PASS2_LABEL'
  | 'INFERENCE_ALPHA_LABEL'
  | 'BACKDROP_CHECKER'
  | 'BACKDROP_BLACK'
  | 'BACKDROP_WHITE'
  | 'BACKDROP_NEON'
  | 'BATCH_DROPZONE_TITLE'
  | 'BATCH_PICK_FILES'
  | 'BATCH_PICK_FOLDER'
  | 'BATCH_RECOMMENDED_NUDGE'
  | 'BATCH_QUEUE_TITLE'
  | 'BATCH_STATUS_IDLE'
  | 'BATCH_STATUS_RUNNING'
  | 'BATCH_STATUS_PAUSED'
  | 'BATCH_STATUS_DONE'
  | 'BATCH_STATUS_INCOGNITO_PAUSED'
  | 'BATCH_STATUS_DEVICE_LOST'
  | 'BATCH_PAUSE_BTN'
  | 'BATCH_RESUME_BTN'
  | 'BATCH_CLEAR_BTN'
  | 'BATCH_CLEAR_CONFIRM_BTN'
  | 'BATCH_CLEAR_CANCEL_LABEL'
  | 'BATCH_DOWNLOAD_ALL_ZIP'
  | 'BATCH_DOWNLOAD_SINGLE_FILE'
  | 'BATCH_ITEM_QUEUED'
  | 'BATCH_ITEM_PROCESSING'
  | 'BATCH_ITEM_DONE'
  | 'BATCH_ITEM_DOWNLOADED'
  | 'BATCH_ITEM_ERROR'
  | 'BATCH_ITEM_MANUAL_REVIEW'
  | 'BATCH_ITEM_DOWNLOAD_BTN'
  | 'BATCH_ETA_LABEL'
  | 'BATCH_AVG_SPEED_LABEL'
  | 'TIME_UNIT_MIN'
  | 'TIME_UNIT_SEC'
  | 'RECOVERY_INTERRUPTED_TITLE'
  | 'RECOVERY_INTERRUPTED_DESC'
  | 'RECOVERY_DOWNLOAD_BTN'
  | 'RECOVERY_DISCARD_BTN'
  | 'DEVICE_LOST_TITLE'
  | 'DEVICE_LOST_DOWNLOAD_BTN'
  | 'DEVICE_LOST_REINIT_BTN'
  | 'INCOGNITO_CHUNK_TITLE'
  | 'INCOGNITO_CHUNK_DESC'
  | 'INCOGNITO_CHUNK_CTA'
  | 'BATCH_QUOTA_FALLBACK_NOTICE'
  | 'PRESET_SECTION_TITLE'
  | 'PRESET_NO_AI_HINT'
  | 'PRESET_QUICK_TRANSPARENT'
  | 'PRESET_QUICK_WHITE_1X1'
  | 'PRESET_QUICK_WHITE_4X5'
  | 'PRESET_AUTOTRIM'
  | 'PRESET_TRIM_SHORT'
  | 'PRESET_PADDING'
  | 'PRESET_ASPECT'
  | 'PRESET_ASPECT_ORIGINAL'
  | 'PRESET_BACKGROUND'
  | 'PRESET_BG_TRANSPARENT'
  | 'PRESET_BG_WHITE'
  | 'PRESET_BG_BLACK'
  | 'PRESET_BG_CUSTOM'
  | 'PRESET_FORMAT'
  | 'CARD_COMPARE_BTN'
  | 'CARD_BRUSH_BTN'
  | 'CARD_TIMING_OPTICAL_LABEL'
  | 'COMPARE_MODAL_TITLE'
  | 'COMPARE_BEFORE_LABEL'
  | 'COMPARE_AFTER_LABEL'
  | 'COMPARE_ZOOM_RESET'
  | 'COMPARE_CLOSE_BTN'
  | 'COMPARE_OPEN_BRUSH_BTN'
  | 'COMPARE_DOWNLOAD_BTN'
  | 'COMPARE_LOADING'
  | 'BRUSH_MODAL_TITLE'
  | 'BRUSH_TOOL_KEEP'
  | 'BRUSH_TOOL_ERASE'
  | 'BRUSH_TOOL_SMART_EDGE'
  | 'BRUSH_TOOL_PAN'
  | 'BRUSH_SIZE_LABEL'
  | 'BRUSH_HARDNESS_LABEL'
  | 'BRUSH_UNDO_BTN'
  | 'BRUSH_SHOW_ORIGINAL'
  | 'BRUSH_CANCEL_BTN'
  | 'BRUSH_SAVE_BTN'
  | 'BRUSH_SAVING'
  | 'BRUSH_LAST_STROKE_MS'
  | 'BRUSH_LOADING_SESSION'
  | 'BRUSH_DISCARD_CONFIRM_TEXT'
  | 'BRUSH_DISCARD_KEEP_BTN'
  | 'BRUSH_DISCARD_CONFIRM_BTN'
  | 'MATTING_MODE_LABEL'
  | 'MATTING_MODE_AUTO'
  | 'MATTING_MODE_PHOTO_AI'
  | 'MATTING_MODE_SOLID_GRAPHIC'
  | 'MATTING_AUTO_HINT'
  | 'MATTING_AUTO_RESOLVED_SOLID'
  | 'MATTING_AUTO_RESOLVED_PHOTO'
  | 'MATTING_SOLID_HINT'
  | 'MATTING_TOLERANCE_LABEL'
  | 'MATTING_TOLERANCE_TIGHT'
  | 'MATTING_TOLERANCE_BALANCED'
  | 'MATTING_TOLERANCE_STRONG'
  | 'MATTING_REMOVE_INNER_HOLES'
  | 'MATTING_SOLID_DETECTED_TIP'
  | 'MATTING_RECUT_SOLID_BTN'
  | 'MATTING_RECUTTING'
  | 'THIRD_PARTY_LICENSES_LINK'
  | 'DEVICE_LOST_COMPLETED_LABEL'
  // Production Studio UI Copy (Hero, Drag/Paste, Engine Drawer, Batch Toolbar, Quick Presets, Modals, ErrorBoundary)
  | 'HERO_TITLE'
  | 'HERO_SUBTITLE'
  | 'HERO_BADGE_PRIVACY'
  | 'HERO_BADGE_BATCH'
  | 'HERO_BADGE_COMMERCIAL'
  | 'TRUST_PRIVACY_DESC'
  | 'TRUST_BATCH_DESC'
  | 'TRUST_COMMERCIAL_DESC'
  | 'DROPZONE_HERO_CTA'
  | 'DROPZONE_FORMATS_HINT'
  | 'DROPZONE_MAX_EDGE_PREFIX'
  | 'DROPZONE_PASTE_HINT'
  | 'DROPZONE_SHORTCUT_PASTE'
  | 'DROPZONE_ADVANCED_TOGGLE'
  | 'GLOBAL_DRAG_OVERLAY_TITLE'
  | 'GLOBAL_DRAG_OVERLAY_SUBTITLE'
  | 'PASTE_ADDED_TOAST'
  | 'PASTE_UNSUPPORTED_TOAST'
  | 'ENGINE_PILL_LABEL'
  | 'ENGINE_PILL_GPU_READY'
  | 'ENGINE_PILL_GPU_STANDARD'
  | 'ENGINE_PILL_CPU_MODE'
  | 'ENGINE_PILL_LOADING'
  | 'ENGINE_PILL_ERROR'
  | 'ENGINE_DRAWER_TITLE'
  | 'ENGINE_DRAWER_SUBTITLE'
  | 'ENGINE_MODEL_LABEL'
  | 'ENGINE_MODEL_STATUS_LABEL'
  | 'ENGINE_MODEL_LAZY_NOTE'
  | 'ENGINE_PRELOAD_BTN'
  | 'ENGINE_DIAGNOSTICS_TOGGLE'
  | 'ENGINE_CAPABILITIES_LIMITS'
  | 'ENGINE_CLOSE_LABEL'
  | 'BATCH_ADD_IMAGES_BTN'
  | 'BATCH_ADD_FOLDER_BTN'
  | 'BATCH_FILTER_ALL'
  | 'BATCH_FILTER_READY'
  | 'BATCH_FILTER_REVIEW'
  | 'BATCH_FILTER_FAILED'
  | 'BATCH_FILTER_EMPTY'
  | 'BATCH_FILTER_SHOW_ALL'
  | 'BATCH_EXPORT_TOAST_TITLE'
  | 'BATCH_EXPORT_DISMISS'
  | 'BATCH_BACKDROP_LABEL'
  | 'BATCH_CARD_INSPECT_HINT'
  | 'BATCH_CARD_MODE_SOLID'
  | 'BATCH_CARD_MODE_FALLBACK'
  | 'BATCH_EXPORTING_LABEL'
  | 'PRESET_CHIP_TRANSPARENT'
  | 'PRESET_CHIP_ECOM_WHITE'
  | 'PRESET_CHIP_SQUARE_1X1'
  | 'PRESET_CHIP_PORTRAIT_4X5'
  | 'PRESET_CUSTOMIZE_BTN'
  | 'PRESET_CUSTOMIZE_CLOSE'
  | 'PRESET_LABEL_SHORT'
  | 'PRESET_JPG_QUALITY_LABEL'
  | 'PRESET_INSTANT_BADGE'
  | 'PRESET_PRINT_ALPHA'
  | 'PRESET_PRINT_STANDARD'
  | 'PRESET_PRINT_DTF_SAFE'
  | 'PRESET_PRINT_DTF_HALFTONE'
  | 'PRESET_DTF_DOT_SIZE'
  | 'PRESET_DTF_SHORT_SAFE'
  | 'PRESET_DTF_SHORT_HALFTONE'
  | 'PRESET_DTF_HINT'
  | 'MODAL_ZOOM_FIT'
  | 'MODAL_ZOOM_IN'
  | 'MODAL_ZOOM_OUT'
  | 'MODAL_SHORTCUTS_TITLE'
  | 'COMPARE_RECUT_BTN'
  | 'COMPARE_RECUT_POPOVER_TITLE'
  | 'COMPARE_RECUT_POPOVER_CLOSE'
  | 'COMPARE_SPLIT_HINT'
  | 'COMPARE_KEY_HINT_RESET'
  | 'BRUSH_PAN_HINT'
  | 'BRUSH_SHORTCUT_SIZE'
  | 'BRUSH_SHORTCUT_ORIGINAL'
  | 'BRUSH_STROKE_APPLYING'
  | 'FOOTER_LOCAL_NOTICE'
  | 'FOOTER_GITHUB_LINK'
  | 'ERROR_BOUNDARY_TITLE'
  | 'ERROR_BOUNDARY_DESC'
  | 'ERROR_BOUNDARY_RETRY_BTN'
  | 'ERROR_BOUNDARY_RELOAD_BTN'
  | 'ERROR_BOUNDARY_CLOSE_MODAL_BTN';

const DICTIONARY: Record<Locale, Record<MessageKey, string>> = {
  en: {
    APP_TITLE: 'Batch Background Remover',
    PRIVACY_BADGE: 'Zero Uploads · Runs Locally',
    LANG_TOGGLE_LABEL: 'Switch display language',
    LANG_ACTIVE_LABEL: 'English',
    LABEL_ISOLATION: 'Cross-Origin Isolation (COOP/COEP)',
    LABEL_WASM_CORE: 'Rust/WASM Optical Core',
    LABEL_ENCODERS: 'Pure-Rust PNG / JPG Encoders',
    LABEL_MODEL_CDN: 'Model CDN Base URL',
    STATE_ENABLED: 'Enabled',
    STATE_DISABLED: 'Not Isolated',
    STATE_OFF: 'Off',
    STATE_CONFIGURED: 'Configured',
    STATE_UNCONFIGURED: 'Set VITE_MODEL_BASE_URL',
    STATE_CHECKING: 'Checking…',
    STATE_FAILED: 'Failed',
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
    CPU_MODE_SHARP: 'Sharp (BiRefNet-lite · 97 MB)',
    MODEL_RELOAD_BTN: 'Reload Model',
    MODEL_CLEAR_CACHE_BTN: 'Clear OPFS Cache',
    MODEL_CACHE_HIT: 'Loaded from OPFS cache (0 B network)',
    MODEL_DOWNLOADING: 'Streaming from R2 CDN…',
    MODEL_RETRYING: 'Connection interrupted — resuming via HTTP Range…',
    MODEL_VERIFYING: 'Verifying SHA-256 digest…',
    MODEL_NOT_LOADED: 'Model not loaded yet',
    INFERENCE_PASS2_LABEL: 'Enable Safe Pass 2 (Crop-to-Subject, IoU >= 0.55)',
    INFERENCE_ALPHA_LABEL: 'Preserve existing alpha channel',
    BACKDROP_CHECKER: 'Checker',
    BACKDROP_BLACK: 'Black',
    BACKDROP_WHITE: 'White',
    BACKDROP_NEON: 'Neon Halo Check',
    BATCH_DROPZONE_TITLE: 'Drop images or folders here to remove backgrounds locally',
    BATCH_PICK_FILES: 'Select Images',
    BATCH_PICK_FOLDER: 'Select Folder',
    BATCH_RECOMMENDED_NUDGE:
      'Large batch detected: exceeds recommended batch size for this device tier. Processing remains safe in O(1) RAM.',
    BATCH_QUEUE_TITLE: 'Batch Queue',
    BATCH_STATUS_IDLE: 'Ready',
    BATCH_STATUS_RUNNING: 'Processing',
    BATCH_STATUS_PAUSED: 'Paused',
    BATCH_STATUS_DONE: 'All Done',
    BATCH_STATUS_INCOGNITO_PAUSED: 'Chunk Ready',
    BATCH_STATUS_DEVICE_LOST: 'GPU Reset Required',
    BATCH_PAUSE_BTN: 'Pause',
    BATCH_RESUME_BTN: 'Resume',
    BATCH_CLEAR_BTN: 'Clear Batch',
    BATCH_CLEAR_CONFIRM_BTN: 'Confirm Clear?',
    BATCH_CLEAR_CANCEL_LABEL: 'Cancel clear batch',
    BATCH_DOWNLOAD_ALL_ZIP: 'Download ZIP',
    BATCH_DOWNLOAD_SINGLE_FILE: 'Download Image',
    BATCH_ITEM_QUEUED: 'Queued',
    BATCH_ITEM_PROCESSING: 'Processing',
    BATCH_ITEM_DONE: 'Done',
    BATCH_ITEM_DOWNLOADED: 'Downloaded',
    BATCH_ITEM_ERROR: 'Failed',
    BATCH_ITEM_MANUAL_REVIEW: 'Manual review needed',
    BATCH_ITEM_DOWNLOAD_BTN: 'Download',
    BATCH_ETA_LABEL: 'ETA',
    BATCH_AVG_SPEED_LABEL: 'Avg / image',
    TIME_UNIT_MIN: 'm',
    TIME_UNIT_SEC: 's',
    RECOVERY_INTERRUPTED_TITLE: 'Interrupted session found on local disk',
    RECOVERY_INTERRUPTED_DESC:
      'Completed cutouts from a previous session (< 2 hours ago) were safely preserved in OPFS.',
    RECOVERY_DOWNLOAD_BTN: 'Recover & Download',
    RECOVERY_DISCARD_BTN: 'Discard',
    DEVICE_LOST_TITLE: 'WebGPU device lost — completed images are safely preserved',
    DEVICE_LOST_DOWNLOAD_BTN: 'Download Completed Now',
    DEVICE_LOST_REINIT_BTN: 'Reinitialize GPU & Resume',
    INCOGNITO_CHUNK_TITLE: 'Bounded Memory Chunk Ready (Incognito / Low-Quota)',
    INCOGNITO_CHUNK_DESC:
      'Download this batch chunk to flush output buffers from RAM and automatically continue the remaining queue. Thumbnails and original file links remain intact.',
    INCOGNITO_CHUNK_CTA: 'Download Chunk & Continue',
    BATCH_QUOTA_FALLBACK_NOTICE:
      'Storage quota reached mid-batch: switched automatically to bounded 10-image RAM chunks.',
    PRESET_SECTION_TITLE: 'Batch E-Commerce Export Preset',
    PRESET_NO_AI_HINT: 'Applies directly from saved straight-alpha base PNGs — zero AI re-runs.',
    PRESET_QUICK_TRANSPARENT: 'Transparent PNG',
    PRESET_QUICK_WHITE_1X1: 'Marketplace 1:1 White JPG',
    PRESET_QUICK_WHITE_4X5: 'Catalog 4:5 White JPG',
    PRESET_AUTOTRIM: 'Auto-Trim to Subject',
    PRESET_TRIM_SHORT: 'Trim',
    PRESET_PADDING: 'Padding',
    PRESET_ASPECT: 'Aspect Ratio',
    PRESET_ASPECT_ORIGINAL: 'Original',
    PRESET_BACKGROUND: 'Background',
    PRESET_BG_TRANSPARENT: 'Transparent',
    PRESET_BG_WHITE: 'White',
    PRESET_BG_BLACK: 'Black',
    PRESET_BG_CUSTOM: 'Custom',
    PRESET_FORMAT: 'Format',
    CARD_COMPARE_BTN: 'Compare',
    CARD_BRUSH_BTN: 'Refine Brush',
    CARD_TIMING_OPTICAL_LABEL: 'Optical',
    COMPARE_MODAL_TITLE: 'Inspect & Compare Cutout',
    COMPARE_BEFORE_LABEL: 'Original',
    COMPARE_AFTER_LABEL: 'Cutout',
    COMPARE_ZOOM_RESET: 'Reset',
    COMPARE_CLOSE_BTN: 'Close',
    COMPARE_OPEN_BRUSH_BTN: 'Refine with Brush',
    COMPARE_DOWNLOAD_BTN: 'Download (Preset)',
    COMPARE_LOADING: 'Loading full-resolution preview from local storage…',
    BRUSH_MODAL_TITLE: 'Local Edge Brush Refine (< 50ms Dirty-ROI)',
    BRUSH_TOOL_KEEP: 'Keep',
    BRUSH_TOOL_ERASE: 'Erase',
    BRUSH_TOOL_SMART_EDGE: 'Smart Edge',
    BRUSH_TOOL_PAN: 'Pan',
    BRUSH_SIZE_LABEL: 'Brush Size',
    BRUSH_HARDNESS_LABEL: 'Hardness',
    BRUSH_UNDO_BTN: 'Undo',
    BRUSH_SHOW_ORIGINAL: 'Hold / Toggle Original',
    BRUSH_CANCEL_BTN: 'Cancel',
    BRUSH_SAVE_BTN: 'Save & Update Cutout',
    BRUSH_SAVING: 'Saving…',
    BRUSH_LAST_STROKE_MS: 'Last ROI stroke',
    BRUSH_LOADING_SESSION: 'Loading original & matte into Rust/WASM session…',
    BRUSH_DISCARD_CONFIRM_TEXT: 'Discard unsaved brush edits?',
    BRUSH_DISCARD_KEEP_BTN: 'Keep Editing',
    BRUSH_DISCARD_CONFIRM_BTN: 'Discard',
    MATTING_MODE_LABEL: 'Cutout Mode',
    MATTING_MODE_AUTO: 'Auto (Smart)',
    MATTING_MODE_PHOTO_AI: 'Photo / AI',
    MATTING_MODE_SOLID_GRAPHIC: 'Solid / Graphic BG (POD & Logos)',
    MATTING_AUTO_HINT:
      'Automatically routes POD graphics, logos & canvas designs to Zero-Halo Solid mode and natural/studio photos to Photo / AI per image.',
    MATTING_AUTO_RESOLVED_SOLID: 'Auto → POD & Logos',
    MATTING_AUTO_RESOLVED_PHOTO: 'Auto → Photo / AI',
    MATTING_SOLID_HINT:
      'Preserves thin rings, sparkles & sealed white/dark subjects while stripping solid or canvas backgrounds with zero halo.',
    MATTING_TOLERANCE_LABEL: 'Edge Tolerance',
    MATTING_TOLERANCE_TIGHT: 'Tight',
    MATTING_TOLERANCE_BALANCED: 'Balanced',
    MATTING_TOLERANCE_STRONG: 'Strong',
    MATTING_REMOVE_INNER_HOLES: 'Remove all enclosed BG holes',
    MATTING_SOLID_DETECTED_TIP: 'Solid background detected — try Solid / Graphic BG mode',
    MATTING_RECUT_SOLID_BTN: 'Fix Solid BG',
    MATTING_RECUTTING: 'Re-cutting…',
    THIRD_PARTY_LICENSES_LINK: 'Open-Source & LGPL-3.0 Notices',
    DEVICE_LOST_COMPLETED_LABEL: 'completed',
    MANUAL: 'Manual mode',
    AUTO_SOLID_GRAPHIC: 'Auto: uniform solid/canvas BG + sharp graphic artwork',
    AUTO_SOLID_RESCUED_AI_MISSED: 'Auto: solid BG graphic with crisp elements rescued from AI miss',
    AUTO_PHOTO_NON_UNIFORM_BORDER: 'Auto: natural/asymmetric border — Photo / AI selected',
    AUTO_PHOTO_STUDIO_SHADOW: 'Auto: studio drop shadow detected — Photo / AI selected',
    AUTO_PHOTO_PHOTOGRAPHIC: 'Auto: photographic shading/hair detected — Photo / AI selected',
    MANUAL_SOLID_FALLBACK_PHOTO:
      'Non-uniform border detected — safely fell back to Photo / AI mode',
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
    HERO_TITLE: 'Remove image backgrounds at 4K, right on your device',
    HERO_SUBTITLE:
      'Studio-grade AI & optical matting in your browser. Drop a batch, refine hair or edges in milliseconds, and export crisp PNGs or marketplace JPGs — zero uploads.',
    HERO_BADGE_PRIVACY: '100% On-Device',
    HERO_BADGE_BATCH: 'Batch 4K Locally',
    HERO_BADGE_COMMERCIAL: 'Free Commercial PNG/JPG/ZIP',
    TRUST_PRIVACY_DESC: 'Images never leave your browser',
    TRUST_BATCH_DESC: 'WebGPU + Rust/WASM in flat RAM',
    TRUST_COMMERCIAL_DESC: 'No watermarks, unlimited batches',
    DROPZONE_HERO_CTA: 'Drop images or folders here',
    DROPZONE_FORMATS_HINT: 'JPG, PNG, WebP, AVIF, HEIC',
    DROPZONE_MAX_EDGE_PREFIX: 'up to',
    DROPZONE_PASTE_HINT: 'or paste from clipboard',
    DROPZONE_SHORTCUT_PASTE: 'Ctrl+V / ⌘V',
    DROPZONE_ADVANCED_TOGGLE: 'Processing options',
    GLOBAL_DRAG_OVERLAY_TITLE: 'Drop anywhere to add to studio',
    GLOBAL_DRAG_OVERLAY_SUBTITLE: 'Images and folders will queue locally with zero uploads',
    PASTE_ADDED_TOAST: 'Added pasted image to batch',
    PASTE_UNSUPPORTED_TOAST:
      'No supported image found in clipboard (use JPG, PNG, WebP, AVIF, or HEIC).',
    ENGINE_PILL_LABEL: 'Local Engine',
    ENGINE_PILL_GPU_READY: 'WebGPU Ready',
    ENGINE_PILL_GPU_STANDARD: 'WebGPU Standard',
    ENGINE_PILL_CPU_MODE: 'CPU WASM Mode',
    ENGINE_PILL_LOADING: 'Loading AI…',
    ENGINE_PILL_ERROR: 'Engine Attention',
    ENGINE_DRAWER_TITLE: 'Local AI & Runtime',
    ENGINE_DRAWER_SUBTITLE: 'All inference and matting execute privately on your hardware',
    ENGINE_MODEL_LABEL: 'AI Model',
    ENGINE_MODEL_STATUS_LABEL: 'Model Cache',
    ENGINE_MODEL_LAZY_NOTE:
      'Downloads automatically once on your first image and caches locally in OPFS.',
    ENGINE_PRELOAD_BTN: 'Preload Now',
    ENGINE_DIAGNOSTICS_TOGGLE: 'Runtime diagnostics',
    ENGINE_CAPABILITIES_LIMITS: 'Device Limits',
    ENGINE_CLOSE_LABEL: 'Close engine panel',
    BATCH_ADD_IMAGES_BTN: 'Add Images',
    BATCH_ADD_FOLDER_BTN: 'Add Folder',
    BATCH_FILTER_ALL: 'All',
    BATCH_FILTER_READY: 'Ready',
    BATCH_FILTER_REVIEW: 'Needs Review',
    BATCH_FILTER_FAILED: 'Failed',
    BATCH_FILTER_EMPTY: 'No images match this filter.',
    BATCH_FILTER_SHOW_ALL: 'Show all images',
    BATCH_EXPORT_TOAST_TITLE: 'Export ready',
    BATCH_EXPORT_DISMISS: 'Dismiss notice',
    BATCH_BACKDROP_LABEL: 'Backdrop',
    BATCH_CARD_INSPECT_HINT: 'Click to inspect',
    BATCH_CARD_MODE_SOLID: 'Solid BG',
    BATCH_CARD_MODE_FALLBACK: 'Fallback → AI',
    BATCH_EXPORTING_LABEL: 'Exporting…',
    PRESET_CHIP_TRANSPARENT: 'Transparent PNG',
    PRESET_CHIP_ECOM_WHITE: 'E-com White',
    PRESET_CHIP_SQUARE_1X1: 'Square 1:1',
    PRESET_CHIP_PORTRAIT_4X5: 'Portrait 4:5',
    PRESET_CUSTOMIZE_BTN: 'Customize',
    PRESET_CUSTOMIZE_CLOSE: 'Done',
    PRESET_LABEL_SHORT: 'Export',
    PRESET_JPG_QUALITY_LABEL: 'JPEG Quality',
    PRESET_INSTANT_BADGE: 'Instant · Zero AI re-runs',
    PRESET_PRINT_ALPHA: 'Print Edge (DTF / DTG)',
    PRESET_PRINT_STANDARD: 'Standard',
    PRESET_PRINT_DTF_SAFE: 'DTF Clean',
    PRESET_PRINT_DTF_HALFTONE: 'DTF Halftone',
    PRESET_DTF_DOT_SIZE: 'Dot Pitch',
    PRESET_DTF_SHORT_SAFE: 'DTF Clean',
    PRESET_DTF_SHORT_HALFTONE: 'DTF Halftone',
    PRESET_DTF_HINT:
      'Removes faint semi-transparent haze so DTF white underbase never prints as a gray crust on dark garments.',
    MODAL_ZOOM_FIT: 'Fit',
    MODAL_ZOOM_IN: 'Zoom in',
    MODAL_ZOOM_OUT: 'Zoom out',
    MODAL_SHORTCUTS_TITLE: 'Shortcuts',
    COMPARE_RECUT_BTN: 'Cutout Mode',
    COMPARE_RECUT_POPOVER_TITLE: 'Re-cut this image',
    COMPARE_RECUT_POPOVER_CLOSE: 'Close cutout options',
    COMPARE_SPLIT_HINT: 'Drag divider or scroll to zoom',
    COMPARE_KEY_HINT_RESET: 'Reset view',
    BRUSH_PAN_HINT: 'Hold Space or Middle-drag to pan · Scroll to zoom',
    BRUSH_SHORTCUT_SIZE: 'Brush size',
    BRUSH_SHORTCUT_ORIGINAL: 'Hold O for Original',
    BRUSH_STROKE_APPLYING: 'Refining…',
    FOOTER_LOCAL_NOTICE: '100% local processing · Zero uploads',
    FOOTER_GITHUB_LINK: 'GitHub',
    ERROR_BOUNDARY_TITLE: 'Something went wrong in the studio',
    ERROR_BOUNDARY_DESC:
      'An unexpected rendering error occurred. Your local files and saved OPFS results remain private on this device.',
    ERROR_BOUNDARY_RETRY_BTN: 'Try Again',
    ERROR_BOUNDARY_RELOAD_BTN: 'Reload Studio',
    ERROR_BOUNDARY_CLOSE_MODAL_BTN: 'Close View',
  },
  vi: {
    APP_TITLE: 'Tách Nền Ảnh Hàng Loạt',
    PRIVACY_BADGE: 'Không Upload · Chạy Cục Bộ',
    LANG_TOGGLE_LABEL: 'Đổi ngôn ngữ giao diện',
    LANG_ACTIVE_LABEL: 'Tiếng Việt',
    LABEL_ISOLATION: 'Cô lập Đa nguồn (COOP/COEP)',
    LABEL_WASM_CORE: 'Lõi Quang học Rust/WASM',
    LABEL_ENCODERS: 'Bộ nén PNG / JPG thuần Rust',
    LABEL_MODEL_CDN: 'URL CDN Model AI',
    STATE_ENABLED: 'Đã bật',
    STATE_DISABLED: 'Chưa cô lập',
    STATE_OFF: 'Tắt',
    STATE_CONFIGURED: 'Đã cấu hình',
    STATE_UNCONFIGURED: 'Cần đặt VITE_MODEL_BASE_URL',
    STATE_CHECKING: 'Đang kiểm tra…',
    STATE_FAILED: 'Lỗi',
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
    CPU_MODE_SHARP: 'Sắc nét (BiRefNet-lite · 97 MB)',
    MODEL_RELOAD_BTN: 'Nạp lại Model',
    MODEL_CLEAR_CACHE_BTN: 'Xóa Cache OPFS',
    MODEL_CACHE_HIT: 'Nạp từ OPFS cục bộ (0 B mạng)',
    MODEL_DOWNLOADING: 'Đang tải stream từ R2 CDN…',
    MODEL_RETRYING: 'Đứt kết nối — đang nối tiếp bằng HTTP Range…',
    MODEL_VERIFYING: 'Đang kiểm tra mã băm SHA-256…',
    MODEL_NOT_LOADED: 'Chưa nạp model',
    INFERENCE_PASS2_LABEL: 'Bật Pass 2 an toàn (Crop-to-Subject, kiểm tra IoU >= 0.55)',
    INFERENCE_ALPHA_LABEL: 'Giữ lại kênh alpha gốc (nếu có)',
    BACKDROP_CHECKER: 'Caro',
    BACKDROP_BLACK: 'Đen',
    BACKDROP_WHITE: 'Trắng',
    BACKDROP_NEON: 'Neon soi halo',
    BATCH_DROPZONE_TITLE: 'Kéo thả nhiều ảnh hoặc cả thư mục vào đây để tách nền cục bộ',
    BATCH_PICK_FILES: 'Chọn nhiều ảnh',
    BATCH_PICK_FOLDER: 'Chọn thư mục',
    BATCH_RECOMMENDED_NUDGE:
      'Lô ảnh lớn hơn mức khuyến nghị của tầng thiết bị này. Hàng đợi vẫn chạy an toàn với RAM phẳng O(1).',
    BATCH_QUEUE_TITLE: 'Hàng đợi xử lý lô',
    BATCH_STATUS_IDLE: 'Sẵn sàng',
    BATCH_STATUS_RUNNING: 'Đang xử lý',
    BATCH_STATUS_PAUSED: 'Tạm dừng',
    BATCH_STATUS_DONE: 'Hoàn tất',
    BATCH_STATUS_INCOGNITO_PAUSED: 'Chờ tải chặng',
    BATCH_STATUS_DEVICE_LOST: 'Cần khởi tạo lại GPU',
    BATCH_PAUSE_BTN: 'Tạm dừng',
    BATCH_RESUME_BTN: 'Tiếp tục',
    BATCH_CLEAR_BTN: 'Xóa lô',
    BATCH_CLEAR_CONFIRM_BTN: 'Xác nhận xóa?',
    BATCH_CLEAR_CANCEL_LABEL: 'Hủy thao tác xóa lô',
    BATCH_DOWNLOAD_ALL_ZIP: 'Tải toàn bộ (.zip)',
    BATCH_DOWNLOAD_SINGLE_FILE: 'Tải ảnh',
    BATCH_ITEM_QUEUED: 'Chờ xử lý',
    BATCH_ITEM_PROCESSING: 'Đang tách',
    BATCH_ITEM_DONE: 'Xong',
    BATCH_ITEM_DOWNLOADED: 'Đã tải',
    BATCH_ITEM_ERROR: 'Lỗi',
    BATCH_ITEM_MANUAL_REVIEW: 'Cần kiểm tra thủ công',
    BATCH_ITEM_DOWNLOAD_BTN: 'Tải lẻ',
    BATCH_ETA_LABEL: 'Còn lại',
    BATCH_AVG_SPEED_LABEL: 'TB / ảnh',
    TIME_UNIT_MIN: 'p',
    TIME_UNIT_SEC: 'g',
    RECOVERY_INTERRUPTED_TITLE: 'Phát hiện phiên làm việc gián đoạn trên ổ đĩa cục bộ',
    RECOVERY_INTERRUPTED_DESC:
      'Các ảnh đã tách nền từ phiên trước (< 2 giờ) vẫn được bảo toàn an toàn trong OPFS.',
    RECOVERY_DOWNLOAD_BTN: 'Khôi phục & Tải ngay',
    RECOVERY_DISCARD_BTN: 'Hủy bỏ',
    DEVICE_LOST_TITLE: 'Mất kết nối WebGPU — các ảnh đã xong vẫn được bảo toàn an toàn',
    DEVICE_LOST_DOWNLOAD_BTN: 'Tải ngay ảnh đã xong',
    DEVICE_LOST_REINIT_BTN: 'Khởi tạo lại GPU & Chạy tiếp',
    INCOGNITO_CHUNK_TITLE: 'Chặng 10 ảnh đã sẵn sàng tải (Chế độ Ẩn danh / Giới hạn bộ nhớ)',
    INCOGNITO_CHUNK_DESC:
      'Bấm tải chặng này để giải phóng bộ nhớ đệm đầu ra khỏi RAM và tự động chạy tiếp phần còn lại. Ảnh thu nhỏ và liên kết file gốc vẫn được giữ lại.',
    INCOGNITO_CHUNK_CTA: 'Tải chặng & Chạy tiếp',
    BATCH_QUOTA_FALLBACK_NOTICE:
      'Hết dung lượng lưu trữ tạm giữa chừng: đã tự động chuyển sang chia chặng 10 ảnh trong RAM.',
    PRESET_SECTION_TITLE: 'Preset xuất hàng loạt E-Commerce',
    PRESET_NO_AI_HINT: 'Áp dụng trực tiếp từ ảnh gốc Straight-Alpha đã lưu — không chạy lại AI.',
    PRESET_QUICK_TRANSPARENT: 'PNG trong suốt',
    PRESET_QUICK_WHITE_1X1: 'Sàn TMĐT 1:1 Nền trắng JPG',
    PRESET_QUICK_WHITE_4X5: 'Danh mục 4:5 Nền trắng JPG',
    PRESET_AUTOTRIM: 'Tự cắt sát chủ thể (Auto-Trim)',
    PRESET_TRIM_SHORT: 'Cắt viền',
    PRESET_PADDING: 'Lề đệm',
    PRESET_ASPECT: 'Tỷ lệ khung',
    PRESET_ASPECT_ORIGINAL: 'Gốc',
    PRESET_BACKGROUND: 'Màu nền',
    PRESET_BG_TRANSPARENT: 'Trong suốt',
    PRESET_BG_WHITE: 'Trắng',
    PRESET_BG_BLACK: 'Đen',
    PRESET_BG_CUSTOM: 'Tùy chọn',
    PRESET_FORMAT: 'Định dạng',
    CARD_COMPARE_BTN: 'Soi viền',
    CARD_BRUSH_BTN: 'Cọ sửa viền',
    CARD_TIMING_OPTICAL_LABEL: 'Quang học',
    COMPARE_MODAL_TITLE: 'Soi viền & So sánh Trước / Sau',
    COMPARE_BEFORE_LABEL: 'Ảnh gốc',
    COMPARE_AFTER_LABEL: 'Đã tách nền',
    COMPARE_ZOOM_RESET: 'Đặt lại',
    COMPARE_CLOSE_BTN: 'Đóng',
    COMPARE_OPEN_BRUSH_BTN: 'Mở cọ tinh chỉnh',
    COMPARE_DOWNLOAD_BTN: 'Tải ảnh (theo Preset)',
    COMPARE_LOADING: 'Đang nạp bản xem trước độ phân giải đầy đủ từ đĩa cục bộ…',
    BRUSH_MODAL_TITLE: 'Cọ tinh chỉnh cục bộ (< 50ms Dirty-ROI)',
    BRUSH_TOOL_KEEP: 'Giữ (Keep)',
    BRUSH_TOOL_ERASE: 'Xóa (Erase)',
    BRUSH_TOOL_SMART_EDGE: 'Viền thông minh',
    BRUSH_TOOL_PAN: 'Kéo vùng nhìn',
    BRUSH_SIZE_LABEL: 'Cỡ cọ',
    BRUSH_HARDNESS_LABEL: 'Độ cứng',
    BRUSH_UNDO_BTN: 'Hoàn tác',
    BRUSH_SHOW_ORIGINAL: 'Xem ảnh gốc',
    BRUSH_CANCEL_BTN: 'Hủy',
    BRUSH_SAVE_BTN: 'Lưu & Cập nhật',
    BRUSH_SAVING: 'Đang lưu…',
    BRUSH_LAST_STROKE_MS: 'Nét cọ ROI gần nhất',
    BRUSH_LOADING_SESSION: 'Đang nạp ảnh gốc & mặt nạ vào phiên Rust/WASM…',
    BRUSH_DISCARD_CONFIRM_TEXT: 'Hủy các nét cọ chưa lưu?',
    BRUSH_DISCARD_KEEP_BTN: 'Tiếp tục sửa',
    BRUSH_DISCARD_CONFIRM_BTN: 'Hủy bỏ',
    MATTING_MODE_LABEL: 'Chế độ tách nền',
    MATTING_MODE_AUTO: 'Tự động (Thông minh)',
    MATTING_MODE_PHOTO_AI: 'Ảnh chụp / AI',
    MATTING_MODE_SOLID_GRAPHIC: 'Nền Solid / Đồ họa (POD & Logo)',
    MATTING_AUTO_HINT:
      'Tự phân loại từng ảnh: thiết kế POD/logo/nền canvas chuyển sang Zero-Halo Solid, ảnh chụp tự nhiên/studio bóng đổ giữ ở Ảnh chụp AI.',
    MATTING_AUTO_RESOLVED_SOLID: 'Auto → Nền Solid',
    MATTING_AUTO_RESOLVED_PHOTO: 'Auto → Ảnh chụp AI',
    MATTING_SOLID_HINT:
      'Giữ trọn vòng mảnh, sao nhỏ & chủ thể trắng/đen có viền kín, đồng thời xóa triệt để nền phẳng/canvas không bị viền halo.',
    MATTING_TOLERANCE_LABEL: 'Độ siết viền',
    MATTING_TOLERANCE_TIGHT: 'Siết chặt (Tight)',
    MATTING_TOLERANCE_BALANCED: 'Cân bằng',
    MATTING_TOLERANCE_STRONG: 'Mạnh',
    MATTING_REMOVE_INNER_HOLES: 'Xóa mọi lỗ nền kín bên trong',
    MATTING_SOLID_DETECTED_TIP: 'Phát hiện nền phẳng/canvas — nên thử chế độ Nền Solid / Đồ họa',
    MATTING_RECUT_SOLID_BTN: 'Tách nền Solid',
    MATTING_RECUTTING: 'Đang tách lại…',
    THIRD_PARTY_LICENSES_LINK: 'Giấy phép Mã nguồn mở & LGPL-3.0',
    DEVICE_LOST_COMPLETED_LABEL: 'đã xong',
    MANUAL: 'Chế độ chọn tay',
    AUTO_SOLID_GRAPHIC: 'Auto: nền solid/canvas đều + đồ họa nét sắc',
    AUTO_SOLID_RESCUED_AI_MISSED: 'Auto: nền solid phẳng, tự cứu chi tiết đồ họa AI bỏ sót',
    AUTO_PHOTO_NON_UNIFORM_BORDER: 'Auto: viền nền tự nhiên/không đối xứng — chọn Ảnh chụp AI',
    AUTO_PHOTO_STUDIO_SHADOW: 'Auto: phát hiện bóng đổ studio — chọn Ảnh chụp AI',
    AUTO_PHOTO_PHOTOGRAPHIC: 'Auto: ảnh chụp chuyển sắc/tóc mảnh — chọn Ảnh chụp AI',
    MANUAL_SOLID_FALLBACK_PHOTO:
      'Viền nền không đồng nhất — đã tự lùi an toàn về chế độ Ảnh chụp / AI',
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
    HERO_TITLE: 'Tách nền ảnh chuẩn 4K, ngay trên thiết bị của bạn',
    HERO_SUBTITLE:
      'Tách nền chuẩn studio bằng WebGPU AI và hậu kỳ quang học ngay trên trình duyệt. Kéo thả cả lô ảnh, tinh chỉnh viền tức thì, xuất PNG trong suốt hoặc JPG thương mại — không upload.',
    HERO_BADGE_PRIVACY: '100% Tại Máy',
    HERO_BADGE_BATCH: 'Xử Lý Lô 4K',
    HERO_BADGE_COMMERCIAL: 'Miễn Phí Thương Mại PNG/JPG/ZIP',
    TRUST_PRIVACY_DESC: 'Ảnh tuyệt đối không rời thiết bị',
    TRUST_BATCH_DESC: 'WebGPU + Rust/WASM, RAM phẳng',
    TRUST_COMMERCIAL_DESC: 'Không watermark, không giới hạn lô',
    DROPZONE_HERO_CTA: 'Kéo thả ảnh hoặc thư mục vào đây',
    DROPZONE_FORMATS_HINT: 'JPG, PNG, WebP, AVIF, HEIC',
    DROPZONE_MAX_EDGE_PREFIX: 'tối đa',
    DROPZONE_PASTE_HINT: 'hoặc dán từ clipboard',
    DROPZONE_SHORTCUT_PASTE: 'Ctrl+V / ⌘V',
    DROPZONE_ADVANCED_TOGGLE: 'Tùy chọn xử lý',
    GLOBAL_DRAG_OVERLAY_TITLE: 'Thả vào bất cứ đâu để thêm vào studio',
    GLOBAL_DRAG_OVERLAY_SUBTITLE: 'Ảnh và thư mục sẽ xếp hàng xử lý cục bộ, không tải lên mạng',
    PASTE_ADDED_TOAST: 'Đã thêm ảnh từ clipboard vào lô',
    PASTE_UNSUPPORTED_TOAST:
      'Không tìm thấy ảnh hợp lệ trong clipboard (hỗ trợ JPG, PNG, WebP, AVIF hoặc HEIC).',
    ENGINE_PILL_LABEL: 'Engine Cục Bộ',
    ENGINE_PILL_GPU_READY: 'WebGPU Sẵn Sàng',
    ENGINE_PILL_GPU_STANDARD: 'WebGPU Tiêu Chuẩn',
    ENGINE_PILL_CPU_MODE: 'Chế Độ CPU WASM',
    ENGINE_PILL_LOADING: 'Đang nạp AI…',
    ENGINE_PILL_ERROR: 'Cần kiểm tra Engine',
    ENGINE_DRAWER_TITLE: 'AI Cục Bộ & Hạ Tầng',
    ENGINE_DRAWER_SUBTITLE: 'Mọi tác vụ suy luận và tách viền chạy riêng tư trên phần cứng của bạn',
    ENGINE_MODEL_LABEL: 'Model AI',
    ENGINE_MODEL_STATUS_LABEL: 'Bộ nhớ đệm Model',
    ENGINE_MODEL_LAZY_NOTE: 'Tự động tải 1 lần ở ảnh đầu tiên và lưu bộ nhớ đệm cục bộ trong OPFS.',
    ENGINE_PRELOAD_BTN: 'Tải sẵn ngay',
    ENGINE_DIAGNOSTICS_TOGGLE: 'Thông số chẩn đoán runtime',
    ENGINE_CAPABILITIES_LIMITS: 'Giới hạn thiết bị',
    ENGINE_CLOSE_LABEL: 'Đóng bảng engine',
    BATCH_ADD_IMAGES_BTN: 'Thêm ảnh',
    BATCH_ADD_FOLDER_BTN: 'Thêm thư mục',
    BATCH_FILTER_ALL: 'Tất cả',
    BATCH_FILTER_READY: 'Hoàn tất',
    BATCH_FILTER_REVIEW: 'Cần kiểm tra',
    BATCH_FILTER_FAILED: 'Lỗi',
    BATCH_FILTER_EMPTY: 'Không có ảnh nào khớp bộ lọc này.',
    BATCH_FILTER_SHOW_ALL: 'Hiện tất cả ảnh',
    BATCH_EXPORT_TOAST_TITLE: 'Xuất tệp thành công',
    BATCH_EXPORT_DISMISS: 'Đóng thông báo',
    BATCH_BACKDROP_LABEL: 'Nền soi',
    BATCH_CARD_INSPECT_HINT: 'Bấm để soi viền',
    BATCH_CARD_MODE_SOLID: 'Nền Solid',
    BATCH_CARD_MODE_FALLBACK: 'Lùi về AI',
    BATCH_EXPORTING_LABEL: 'Đang xuất…',
    PRESET_CHIP_TRANSPARENT: 'PNG Trong Suốt',
    PRESET_CHIP_ECOM_WHITE: 'Nền Trắng TMĐT',
    PRESET_CHIP_SQUARE_1X1: 'Vuông 1:1',
    PRESET_CHIP_PORTRAIT_4X5: 'Dọc 4:5',
    PRESET_CUSTOMIZE_BTN: 'Tùy chỉnh',
    PRESET_CUSTOMIZE_CLOSE: 'Xong',
    PRESET_LABEL_SHORT: 'Xuất ảnh',
    PRESET_JPG_QUALITY_LABEL: 'Chất lượng JPEG',
    PRESET_INSTANT_BADGE: 'Tức thì · Không chạy lại AI',
    PRESET_PRINT_ALPHA: 'Viền in áo (DTF / DTG)',
    PRESET_PRINT_STANDARD: 'Tiêu chuẩn',
    PRESET_PRINT_DTF_SAFE: 'DTF Sạch viền',
    PRESET_PRINT_DTF_HALFTONE: 'DTF Halftone',
    PRESET_DTF_DOT_SIZE: 'Cỡ hạt',
    PRESET_DTF_SHORT_SAFE: 'DTF Sạch',
    PRESET_DTF_SHORT_HALFTONE: 'DTF Halftone',
    PRESET_DTF_HINT:
      'Loại bỏ viền mờ bán trong suốt để lớp lót trắng DTF không bị mốc xám khi ép lên áo tối màu.',
    MODAL_ZOOM_FIT: 'Vừa khung',
    MODAL_ZOOM_IN: 'Phóng to',
    MODAL_ZOOM_OUT: 'Thu nhỏ',
    MODAL_SHORTCUTS_TITLE: 'Phím tắt',
    COMPARE_RECUT_BTN: 'Chế độ tách',
    COMPARE_RECUT_POPOVER_TITLE: 'Tách lại ảnh này',
    COMPARE_RECUT_POPOVER_CLOSE: 'Đóng tùy chọn tách nền',
    COMPARE_SPLIT_HINT: 'Kéo thanh chia hoặc cuộn để phóng to',
    COMPARE_KEY_HINT_RESET: 'Đặt lại góc nhìn',
    BRUSH_PAN_HINT: 'Giữ Space hoặc kéo chuột giữa để di chuyển · Cuộn để phóng to',
    BRUSH_SHORTCUT_SIZE: 'Cỡ cọ',
    BRUSH_SHORTCUT_ORIGINAL: 'Giữ O xem ảnh gốc',
    BRUSH_STROKE_APPLYING: 'Đang tinh chỉnh…',
    FOOTER_LOCAL_NOTICE: '100% xử lý tại máy · Không upload',
    FOOTER_GITHUB_LINK: 'GitHub',
    ERROR_BOUNDARY_TITLE: 'Đã xảy ra sự cố không mong muốn',
    ERROR_BOUNDARY_DESC:
      'Đã xảy ra lỗi hiển thị ngoài ý muốn. Các tệp cục bộ và kết quả đã lưu trong OPFS vẫn an toàn trên thiết bị.',
    ERROR_BOUNDARY_RETRY_BTN: 'Thử lại',
    ERROR_BOUNDARY_RELOAD_BTN: 'Tải lại Studio',
    ERROR_BOUNDARY_CLOSE_MODAL_BTN: 'Đóng khung xem',
  },
};

export const ALL_MESSAGE_KEYS: readonly MessageKey[] = Object.keys(DICTIONARY.en) as MessageKey[];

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
