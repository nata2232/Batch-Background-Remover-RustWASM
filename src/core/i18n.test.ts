import { describe, expect, it } from 'vitest';
import { detectInitialLocale, persistLocale, t } from './i18n';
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
});
