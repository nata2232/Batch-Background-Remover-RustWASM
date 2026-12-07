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

function trimTrailingSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function ensureLeadingSlash(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function resolveRuntimeAssetConfig(
  env: Record<string, string | undefined>,
): RuntimeAssetConfig {
  const modelBaseUrl = trimTrailingSlash(env.VITE_MODEL_BASE_URL ?? '');
  const birefnetPath = ensureLeadingSlash(env.VITE_BIREFNET_MODEL_PATH ?? '');
  const fallbackPath = ensureLeadingSlash(env.VITE_FALLBACK_MODEL_PATH ?? '');
  const customOrtBase = trimTrailingSlash(env.VITE_ORT_WASM_BASE_URL ?? '');

  return {
    modelBaseUrl,
    birefnet: {
      id: 'birefnet-lite',
      url: modelBaseUrl && birefnetPath ? `${modelBaseUrl}${birefnetPath}` : null,
      sha256: (env.VITE_BIREFNET_MODEL_SHA256 ?? '').trim().toLowerCase(),
    },
    cpuFallback: {
      id: 'cpu-fallback',
      url: modelBaseUrl && fallbackPath ? `${modelBaseUrl}${fallbackPath}` : null,
      sha256: (env.VITE_FALLBACK_MODEL_SHA256 ?? '').trim().toLowerCase(),
    },
    // Self-hosted same-origin /ort/ by default; optional versioned R2 URL fallback if .jsep.wasm > 25 MiB
    ortWasmBaseUrl: customOrtBase ? `${customOrtBase}/` : '/ort/',
  };
}

export function getRuntimeAssetConfig(): RuntimeAssetConfig {
  return resolveRuntimeAssetConfig(import.meta.env as Record<string, string | undefined>);
}
