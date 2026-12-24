import type { HardwareCapabilities, HardwareTier } from './types';

export const MIN_TIER1_STORAGE_BUFFER_BYTES = 128 * 1024 * 1024;
export const LOW_QUOTA_THRESHOLD_BYTES = 300 * 1024 * 1024;
export const DESKTOP_MAX_LONG_EDGE_PX = 6000;
export const MOBILE_MAX_LONG_EDGE_PX = 4096;
export const INCOGNITO_CHUNK_SIZE = 10;

export interface RawHardwareProbe {
  hasWebGpu: boolean;
  hasShaderF16: boolean;
  maxStorageBufferBindingSize: number;
  maxTextureDimension2D: number;
  isMobile: boolean;
  crossOriginIsolated: boolean;
  hardwareConcurrency: number;
  opfsSupported: boolean;
  storageAvailableBytes: number | null;
}

interface NavigatorGpuLike {
  gpu?: {
    requestAdapter: (options?: { powerPreference?: 'high-performance' | 'low-power' }) => Promise<{
      features: { has: (feature: string) => boolean };
      limits: {
        maxStorageBufferBindingSize: number;
        maxTextureDimension2D: number;
      };
    } | null>;
  };
  userAgentData?: { mobile?: boolean };
}

export function classifyHardware(raw: RawHardwareProbe): HardwareCapabilities {
  let tier: HardwareTier;
  if (
    !raw.isMobile &&
    raw.hasWebGpu &&
    raw.hasShaderF16 &&
    raw.maxStorageBufferBindingSize >= MIN_TIER1_STORAGE_BUFFER_BYTES
  ) {
    tier = 'tier1_gpu_fast';
  } else if (raw.hasWebGpu) {
    tier = 'tier2_gpu_standard';
  } else {
    tier = 'tier3_cpu_fallback';
  }

  const baseLongEdge =
    raw.isMobile || tier === 'tier2_gpu_standard'
      ? MOBILE_MAX_LONG_EDGE_PX
      : DESKTOP_MAX_LONG_EDGE_PX;
  const maxLongEdgePx =
    raw.maxTextureDimension2D > 0
      ? Math.min(baseLongEdge, raw.maxTextureDimension2D)
      : baseLongEdge;

  const isLowQuotaIncognito =
    !raw.opfsSupported ||
    (raw.storageAvailableBytes !== null && raw.storageAvailableBytes < LOW_QUOTA_THRESHOLD_BYTES);

  const recommendedBatchSize = isLowQuotaIncognito
    ? INCOGNITO_CHUNK_SIZE
    : tier === 'tier1_gpu_fast'
      ? 100
      : tier === 'tier2_gpu_standard'
        ? raw.isMobile
          ? 15
          : 50
        : 10;

  return {
    tier,
    hasWebGpu: raw.hasWebGpu,
    hasShaderF16: raw.hasShaderF16,
    maxStorageBufferBindingSize: raw.maxStorageBufferBindingSize,
    maxTextureDimension2D: raw.maxTextureDimension2D,
    isMobile: raw.isMobile,
    crossOriginIsolated: raw.crossOriginIsolated,
    hardwareConcurrency: Math.max(1, raw.hardwareConcurrency),
    opfsSupported: raw.opfsSupported,
    storageAvailableBytes: raw.storageAvailableBytes,
    isLowQuotaIncognito,
    maxLongEdgePx,
    recommendedBatchSize,
    incognitoChunkSize: INCOGNITO_CHUNK_SIZE,
    defaultModel: tier === 'tier3_cpu_fallback' ? 'cpu-fallback' : 'birefnet-lite',
    preferredProvider: tier === 'tier3_cpu_fallback' ? 'wasm' : 'webgpu',
  };
}

function detectMobileUserAgent(): boolean {
  const nav = globalThis.navigator as (Navigator & NavigatorGpuLike) | undefined;
  if (!nav) return false;
  if (typeof nav.userAgentData?.mobile === 'boolean') {
    return nav.userAgentData.mobile;
  }
  const ua = nav.userAgent ?? '';
  if (/Android|iPhone|iPad|iPod|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  // iPadOS 13+ Safari reports desktop Macintosh UA ("MacIntel") with multi-touch support
  return nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1;
}

async function checkOpfsAccess(): Promise<boolean> {
  try {
    const storage = globalThis.navigator?.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
      return false;
    }
    const root = await storage.getDirectory();
    const probeDir = await root.getDirectoryHandle('__probe', { create: true });
    // Unique per-probe filename prevents multi-tab startup races from falsely triggering Incognito mode
    const probeId =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
    const probeFilename = `probe-${probeId}.tmp`;
    const fileHandle = await probeDir.getFileHandle(probeFilename, { create: true });
    try {
      if (typeof fileHandle.createWritable === 'function') {
        const writable = await fileHandle.createWritable();
        let committed = false;
        try {
          await writable.write(new Uint8Array([1]));
          await writable.close();
          committed = true;
        } finally {
          if (!committed) {
            await writable.abort().catch(() => {});
          }
        }
      }
    } finally {
      // Remove only our unique probe file (never remove __probe recursively across active tabs)
      await probeDir.removeEntry(probeFilename).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export async function probeHardware(): Promise<HardwareCapabilities> {
  const nav = globalThis.navigator as (Navigator & NavigatorGpuLike) | undefined;
  const isMobile = detectMobileUserAgent();

  let hasWebGpu = false;
  let hasShaderF16 = false;
  let maxStorageBufferBindingSize = 0;
  let maxTextureDimension2D = 0;

  try {
    if (nav?.gpu) {
      const adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        hasWebGpu = true;
        hasShaderF16 = adapter.features.has('shader-f16');
        maxStorageBufferBindingSize = adapter.limits.maxStorageBufferBindingSize ?? 0;
        maxTextureDimension2D = adapter.limits.maxTextureDimension2D ?? 0;
      }
    }
  } catch {
    hasWebGpu = false;
  }

  let storageAvailableBytes: number | null = null;
  try {
    if (nav?.storage && typeof nav.storage.estimate === 'function') {
      const estimate = await nav.storage.estimate();
      if (typeof estimate.quota === 'number') {
        const usage = typeof estimate.usage === 'number' ? estimate.usage : 0;
        storageAvailableBytes = Math.max(0, estimate.quota - usage);
      }
    }
  } catch {
    storageAvailableBytes = null;
  }

  const opfsSupported = await checkOpfsAccess();

  return classifyHardware({
    hasWebGpu,
    hasShaderF16,
    maxStorageBufferBindingSize,
    maxTextureDimension2D,
    isMobile,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    hardwareConcurrency: nav?.hardwareConcurrency ?? 4,
    opfsSupported,
    storageAvailableBytes,
  });
}
