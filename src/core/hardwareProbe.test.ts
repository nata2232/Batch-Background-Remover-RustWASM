import { describe, expect, it, vi } from 'vitest';
import {
  classifyHardware,
  DESKTOP_MAX_LONG_EDGE_PX,
  INCOGNITO_CHUNK_SIZE,
  LOW_QUOTA_THRESHOLD_BYTES,
  MIN_TIER1_STORAGE_BUFFER_BYTES,
  MOBILE_MAX_LONG_EDGE_PX,
  probeHardware,
} from './hardwareProbe';

describe('classifyHardware', () => {
  it('classifies desktop WebGPU + shader-f16 + >=128MB buffer as Tier 1 GPU Fast', () => {
    const caps = classifyHardware({
      hasWebGpu: true,
      hasShaderF16: true,
      maxStorageBufferBindingSize: MIN_TIER1_STORAGE_BUFFER_BYTES,
      maxTextureDimension2D: 8192,
      isMobile: false,
      crossOriginIsolated: true,
      hardwareConcurrency: 12,
      opfsSupported: true,
      storageAvailableBytes: 10 * 1024 * 1024 * 1024,
    });

    expect(caps.tier).toBe('tier1_gpu_fast');
    expect(caps.maxLongEdgePx).toBe(DESKTOP_MAX_LONG_EDGE_PX);
    expect(caps.defaultModel).toBe('birefnet-lite');
    expect(caps.preferredProvider).toBe('webgpu');
    expect(caps.isLowQuotaIncognito).toBe(false);
    expect(caps.recommendedBatchSize).toBe(100);
  });

  it('classifies WebGPU without shader-f16 as Tier 2 GPU Standard capped at 4096px', () => {
    const caps = classifyHardware({
      hasWebGpu: true,
      hasShaderF16: false,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxTextureDimension2D: 8192,
      isMobile: false,
      crossOriginIsolated: true,
      hardwareConcurrency: 8,
      opfsSupported: true,
      storageAvailableBytes: 2 * 1024 * 1024 * 1024,
    });

    expect(caps.tier).toBe('tier2_gpu_standard');
    expect(caps.maxLongEdgePx).toBe(MOBILE_MAX_LONG_EDGE_PX);
    expect(caps.recommendedBatchSize).toBe(50);
  });

  it('classifies mobile WebGPU as Tier 2 with 15-image recommendation', () => {
    const caps = classifyHardware({
      hasWebGpu: true,
      hasShaderF16: true,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxTextureDimension2D: 4096,
      isMobile: true,
      crossOriginIsolated: false,
      hardwareConcurrency: 6,
      opfsSupported: true,
      storageAvailableBytes: 2 * 1024 * 1024 * 1024,
    });

    expect(caps.tier).toBe('tier2_gpu_standard');
    expect(caps.maxLongEdgePx).toBe(4096);
    expect(caps.recommendedBatchSize).toBe(15);
  });

  it('classifies non-WebGPU browsers as Tier 3 CPU Fallback defaulting to cpu-fallback model', () => {
    const caps = classifyHardware({
      hasWebGpu: false,
      hasShaderF16: false,
      maxStorageBufferBindingSize: 0,
      maxTextureDimension2D: 0,
      isMobile: false,
      crossOriginIsolated: true,
      hardwareConcurrency: 8,
      opfsSupported: true,
      storageAvailableBytes: 5 * 1024 * 1024 * 1024,
    });

    expect(caps.tier).toBe('tier3_cpu_fallback');
    expect(caps.defaultModel).toBe('cpu-fallback');
    expect(caps.preferredProvider).toBe('wasm');
    expect(caps.recommendedBatchSize).toBe(10);
  });

  it('flags Incognito / Low-Quota mode when OPFS is blocked or quota < 300 MB', () => {
    const lowQuota = classifyHardware({
      hasWebGpu: true,
      hasShaderF16: true,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxTextureDimension2D: 8192,
      isMobile: false,
      crossOriginIsolated: true,
      hardwareConcurrency: 8,
      opfsSupported: true,
      storageAvailableBytes: LOW_QUOTA_THRESHOLD_BYTES - 1,
    });
    expect(lowQuota.isLowQuotaIncognito).toBe(true);
    expect(lowQuota.recommendedBatchSize).toBe(INCOGNITO_CHUNK_SIZE);

    const noOpfs = classifyHardware({
      hasWebGpu: true,
      hasShaderF16: true,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxTextureDimension2D: 8192,
      isMobile: false,
      crossOriginIsolated: true,
      hardwareConcurrency: 8,
      opfsSupported: false,
      storageAvailableBytes: 2 * 1024 * 1024 * 1024,
    });
    expect(noOpfs.isLowQuotaIncognito).toBe(true);
  });

  it('uses unique per-probe OPFS filenames without deleting shared __probe directory recursively', async () => {
    const createdFiles: string[] = [];
    const removedFiles: string[] = [];
    const rootRemoveEntry = vi.fn(async () => {});

    const probeDir = {
      async getFileHandle(name: string) {
        createdFiles.push(name);
        return {
          async createWritable() {
            return {
              write: vi.fn(async () => {}),
              close: vi.fn(async () => {}),
              abort: vi.fn(async () => {}),
            };
          },
        };
      },
      async removeEntry(name: string) {
        removedFiles.push(name);
      },
    };

    const origStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        estimate: async () => ({ quota: 2 * 1024 * 1024 * 1024, usage: 0 }),
        getDirectory: async () => ({
          getDirectoryHandle: async () => probeDir,
          removeEntry: rootRemoveEntry,
        }),
      },
    });

    try {
      const [cap1, cap2] = await Promise.all([probeHardware(), probeHardware()]);
      expect(cap1.opfsSupported).toBe(true);
      expect(cap2.opfsSupported).toBe(true);
      expect(createdFiles).toHaveLength(2);
      expect(createdFiles[0]).toMatch(/^probe-.+\.tmp$/);
      expect(createdFiles[1]).toMatch(/^probe-.+\.tmp$/);
      expect(createdFiles[0]).not.toBe(createdFiles[1]);
      expect(removedFiles.sort()).toEqual([...createdFiles].sort());
      expect(rootRemoveEntry).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'storage', {
        configurable: true,
        value: origStorage,
      });
    }
  });

  it('detects iPadOS 13+ desktop Safari UA (MacIntel + maxTouchPoints > 1) as mobile', async () => {
    const origPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    const origTouch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
    const origUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
    const origUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
    });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });

    try {
      const caps = await probeHardware();
      expect(caps.isMobile).toBe(true);
      expect(caps.maxLongEdgePx).toBeLessThanOrEqual(MOBILE_MAX_LONG_EDGE_PX);
    } finally {
      if (origPlatform) Object.defineProperty(navigator, 'platform', origPlatform);
      if (origTouch) Object.defineProperty(navigator, 'maxTouchPoints', origTouch);
      if (origUa) Object.defineProperty(navigator, 'userAgent', origUa);
      if (origUaData) Object.defineProperty(navigator, 'userAgentData', origUaData);
    }
  });
});
