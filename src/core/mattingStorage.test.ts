import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MATTING_SETTINGS } from './batchOrchestrator';
import { loadInitialMattingSettings, persistMattingSettings } from './mattingStorage';

describe('mattingStorage', () => {
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  afterEach(() => {
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
    vi.restoreAllMocks();
  });

  it('persists and reloads valid matting settings cleanly', () => {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => map.set(k, v),
      },
    });

    const custom = {
      mode: 'solid_graphic' as const,
      solidTolerance: 1.7,
      removeInteriorHoles: true,
    };
    persistMattingSettings(custom);
    expect(loadInitialMattingSettings()).toEqual(custom);
  });

  it('falls back to DEFAULT_MATTING_SETTINGS on corrupt JSON, out-of-range tolerance, or throwing Incognito storage', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => '{invalid-json',
        setItem: () => {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        },
      },
    });
    expect(loadInitialMattingSettings()).toEqual(DEFAULT_MATTING_SETTINGS);
    expect(() =>
      persistMattingSettings({
        mode: 'photo_ai',
        solidTolerance: 1.0,
        removeInteriorHoles: false,
      }),
    ).not.toThrow();

    // Partial/out-of-range payload is sanitized field-by-field
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () =>
          JSON.stringify({
            mode: 'invalid_mode',
            solidTolerance: 99,
            removeInteriorHoles: 'yes',
          }),
        setItem: () => {},
      },
    });
    expect(loadInitialMattingSettings()).toEqual(DEFAULT_MATTING_SETTINGS);

    // Storage getter itself throwing (strict Safari private mode / sandboxed iframe)
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    expect(loadInitialMattingSettings()).toEqual(DEFAULT_MATTING_SETTINGS);
    expect(() => persistMattingSettings(DEFAULT_MATTING_SETTINGS)).not.toThrow();
  });
});
