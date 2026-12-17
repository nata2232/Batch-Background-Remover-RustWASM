export interface ModelAssetConfig {
  id: 'birefnet-lite' | 'cpu-fallback';
  url: string | null;
  sha256: string;
}

export interface RuntimeAssetConfig {
  modelBaseUrl: string;
  birefnet: ModelAssetConfig;
  cpuFallback: ModelAssetConfig;
  ortWasmBaseUrl: string;
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const SAFE_ORT_VERSION_REGEX = /^[0-9A-Za-z._-]+$/;

function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function ensureSafeAssetPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\\') || trimmed.includes('..') || /^\/\//.test(trimmed)) {
    return '';
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * Validates model and ORT asset URLs:
 * - Allows same-origin absolute paths (`/ort/...`, `/models/...`, disallowing `//` and `..`).
 * - Allows remote `https:` URLs with a valid hostname.
 * - Allows `http:` strictly for local development hosts (`localhost`, `127.0.0.1`, `[::1]`).
 */
export function isAllowedAssetUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) {
    return (
      !trimmed.startsWith('//') && !trimmed.includes('\\') && !/(?:^|\/)\.\.(?:\/|$)/.test(trimmed)
    );
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.hostname.length > 0;
    }
    if (parsed.protocol === 'http:') {
      return (
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]'
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function isValidSha256Hex(sha: string): boolean {
  return SHA256_HEX_REGEX.test(sha.trim());
}

export function resolveRuntimeAssetConfig(
  env: Record<string, string | undefined>,
): RuntimeAssetConfig {
  const rawModelBaseUrl = trimTrailingSlash(env.VITE_MODEL_BASE_URL ?? '');
  const modelBaseUrl = rawModelBaseUrl && isAllowedAssetUrl(rawModelBaseUrl) ? rawModelBaseUrl : '';
  if (rawModelBaseUrl && !modelBaseUrl) {
    console.warn('[modelConfig][invalid-model-base-url]', rawModelBaseUrl);
  }

  const birefnetPath = ensureSafeAssetPath(env.VITE_BIREFNET_MODEL_PATH ?? '');
  const fallbackPath = ensureSafeAssetPath(env.VITE_FALLBACK_MODEL_PATH ?? '');

  const rawCustomOrtBase = trimTrailingSlash(env.VITE_ORT_WASM_BASE_URL ?? '');
  const customOrtBase =
    rawCustomOrtBase && isAllowedAssetUrl(rawCustomOrtBase) ? rawCustomOrtBase : '';
  if (rawCustomOrtBase && !customOrtBase) {
    console.warn('[modelConfig][invalid-ort-base-url]', rawCustomOrtBase);
  }

  const rawOrtVersion = (env.VITE_ORT_VERSION ?? '1.25.1').trim();
  const ortVersion = SAFE_ORT_VERSION_REGEX.test(rawOrtVersion) ? rawOrtVersion : '';
  const defaultOrtBase = ortVersion ? `/ort/v${ortVersion}/` : '/ort/';

  const rawBirefnetUrl = modelBaseUrl && birefnetPath ? `${modelBaseUrl}${birefnetPath}` : null;
  const rawFallbackUrl = modelBaseUrl && fallbackPath ? `${modelBaseUrl}${fallbackPath}` : null;

  return {
    modelBaseUrl,
    birefnet: {
      id: 'birefnet-lite',
      url: rawBirefnetUrl && isAllowedAssetUrl(rawBirefnetUrl) ? rawBirefnetUrl : null,
      sha256: (env.VITE_BIREFNET_MODEL_SHA256 ?? '').trim().toLowerCase(),
    },
    cpuFallback: {
      id: 'cpu-fallback',
      url: rawFallbackUrl && isAllowedAssetUrl(rawFallbackUrl) ? rawFallbackUrl : null,
      sha256: (env.VITE_FALLBACK_MODEL_SHA256 ?? '').trim().toLowerCase(),
    },
    // Self-hosted same-origin versioned /ort/v<ver>/ by default; optional R2 escape hatch if .wasm > 25 MiB
    ortWasmBaseUrl: customOrtBase ? `${customOrtBase}/` : defaultOrtBase,
  };
}

export function getRuntimeAssetConfig(): RuntimeAssetConfig {
  return resolveRuntimeAssetConfig(import.meta.env as Record<string, string | undefined>);
}
