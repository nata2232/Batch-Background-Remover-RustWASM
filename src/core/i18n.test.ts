import { describe, expect, it } from 'vitest';
import { ALL_MESSAGE_KEYS, detectInitialLocale, persistLocale, t } from './i18n';
import type { BatchErrorCode, WorkerStatusCode } from './types';

describe('i18n', () => {
  it('defaults to en when storage is empty and navigator language is en-US', () => {
    const mockStorage = { getItem: () => null };
    expect(detectInitialLocale(mockStorage, 'en-US')).toBe('en');
  });

  it('detects vi from navigator language when storage has no saved locale', () => {
    const mockStorage = { getItem: () => null };
    expect(detectInitialLocale(mockStorage, 'vi-VN')).toBe('vi');
  });

  it('prefers saved locale in storage over navigator language', () => {
    const mockStorage = { getItem: () => 'en' };
    expect(detectInitialLocale(mockStorage, 'vi-VN')).toBe('en');
  });

  it('handles storage errors gracefully in restricted Incognito environments', () => {
    const brokenStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(detectInitialLocale(brokenStorage, 'vi')).toBe('vi');
    expect(() => persistLocale('vi', brokenStorage)).not.toThrow();
  });

  it('translates all WorkerStatusCode and BatchErrorCode values for en and vi', () => {
    const statusCodes: WorkerStatusCode[] = [
      'IDLE',
      'WASM_LOADING',
      'WASM_READY',
      'MODEL_LOADING',
      'MODEL_READY',
      'HEIC_DECODING',
      'PASS1_INFERENCE',
      'PASS2_REFINING',
      'OPTICAL_MATTING',
      'ENCODING_OUTPUT',
      'DONE',
    ];
    const errorCodes: BatchErrorCode[] = [
      'DECODE_CMYK',
      'DECODE_CORRUPT',
      'DECODE_HEIC_FAILED',
      'UNSUPPORTED_SVG',
      'INFERENCE_FAILED',
      'OPTICAL_FAILED',
      'EMPTY_MASK_WARNING',
      'FULL_MASK_WARNING',
      'ANIMATED_FIRST_FRAME_EXTRACTED',
      'DOWNSCALED_LARGE_IMAGE',
      'QUOTA_EXCEEDED',
      'WEBGPU_DEVICE_LOST',
      'MODEL_NAN_DETECTED',
      'MODEL_DOWNLOAD_FAILED',
    ];

    for (const code of [...statusCodes, ...errorCodes]) {
      expect(t(code, 'en').length).toBeGreaterThan(0);
      expect(t(code, 'vi').length).toBeGreaterThan(0);
    }
  });

  it('maintains complete non-empty EN and VI parity for every dictionary key', () => {
    expect(ALL_MESSAGE_KEYS.length).toBeGreaterThan(200);
    for (const key of ALL_MESSAGE_KEYS) {
      expect(t(key, 'en').trim().length, `Missing EN text for ${key}`).toBeGreaterThan(0);
      expect(t(key, 'vi').trim().length, `Missing VI text for ${key}`).toBeGreaterThan(0);
    }
  });

  it('exposes studio redesign copy for hero, engine drawer, presets, batch filters, and modals', () => {
    const studioKeys = [
      'HERO_TITLE',
      'HERO_BADGE_PRIVACY',
      'GLOBAL_DRAG_OVERLAY_TITLE',
      'DROPZONE_SHORTCUT_PASTE',
      'ENGINE_DRAWER_TITLE',
      'BATCH_ADD_IMAGES_BTN',
      'BATCH_FILTER_REVIEW',
      'PRESET_CHIP_ECOM_WHITE',
      'PRESET_CUSTOMIZE_BTN',
      'COMPARE_RECUT_BTN',
      'COMPARE_RECUT_POPOVER_CLOSE',
      'BRUSH_PAN_HINT',
      'BRUSH_DISCARD_CONFIRM_TEXT',
      'BATCH_CLEAR_CONFIRM_BTN',
      'PASTE_UNSUPPORTED_TOAST',
      'ERROR_BOUNDARY_TITLE',
    ] as const;

    for (const key of studioKeys) {
      expect(t(key, 'en').trim().length).toBeGreaterThan(0);
      expect(t(key, 'vi').trim().length).toBeGreaterThan(0);
    }
  });
});
