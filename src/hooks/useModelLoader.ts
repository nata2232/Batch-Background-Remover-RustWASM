import { type MutableRefObject, useCallback, useRef, useState } from 'react';
import { type InferenceBridge, InferenceWorkerError } from '../core/inferenceBridge';
import type { RuntimeAssetConfig } from '../core/modelConfig';
import { clearCachedModels, loadModelWithResume, ModelManagerError } from '../core/modelManager';
import type {
  BatchErrorCode,
  ExecutionProvider,
  HardwareCapabilities,
  ModelDownloadProgress,
  ModelId,
} from '../core/types';

export interface UseModelLoaderParams {
  assetConfig: RuntimeAssetConfig;
  inferenceBridgeRef: MutableRefObject<InferenceBridge | null>;
  capabilitiesRef: MutableRefObject<HardwareCapabilities | null>;
}

export function useModelLoader({
  assetConfig,
  inferenceBridgeRef,
  capabilitiesRef,
}: UseModelLoaderParams) {
  const [selectedModel, setSelectedModel] = useState<ModelId>('birefnet-lite');
  const [downloadProgress, setDownloadProgress] = useState<ModelDownloadProgress | null>(null);
  const [loadedModelId, setLoadedModelId] = useState<ModelId | null>(null);
  const [activeProvider, setActiveProvider] = useState<ExecutionProvider | null>(null);
  const [lastModelLoadMs, setLastModelLoadMs] = useState<number | null>(null);
  const [lastModelFromCache, setLastModelFromCache] = useState<boolean>(false);
  const [modelErrorCode, setModelErrorCode] = useState<BatchErrorCode | null>(null);
  const [isLoadingModel, setIsLoadingModel] = useState<boolean>(false);

  const selectedModelRef = useRef<ModelId>('birefnet-lite');
  const loadedModelIdRef = useRef<ModelId | null>(null);
  const activeProviderRef = useRef<ExecutionProvider | null>(null);

  const syncDefaultModel = useCallback((model: ModelId) => {
    selectedModelRef.current = model;
    setSelectedModel(model);
  }, []);

  const syncActiveProvider = useCallback((provider: ExecutionProvider) => {
    activeProviderRef.current = provider;
    setActiveProvider(provider);
  }, []);

  const resetLoadedState = useCallback(() => {
    loadedModelIdRef.current = null;
    activeProviderRef.current = null;
    setLoadedModelId(null);
    setActiveProvider(null);
  }, []);

  const ensureModelLoaded = useCallback(
    async (targetModel: ModelId, forceReload = false): Promise<boolean> => {
      if (!forceReload && loadedModelIdRef.current === targetModel && activeProviderRef.current) {
        return true;
      }
      const bridge = inferenceBridgeRef.current;
      const caps = capabilitiesRef.current;
      if (!bridge || !caps) return false;

      const asset =
        targetModel === 'birefnet-lite' ? assetConfig.birefnet : assetConfig.cpuFallback;
      setIsLoadingModel(true);
      setModelErrorCode(null);

      try {
        const loaded = await loadModelWithResume(asset, {
          useOpfsCache: !caps.isLowQuotaIncognito,
          onProgress: (p) => setDownloadProgress(p),
        });

        const sessionInfo = await bridge.initModel({
          modelId: targetModel,
          modelBytes: loaded.bytes,
          ortWasmBaseUrl: assetConfig.ortWasmBaseUrl,
          preferredProvider: caps.preferredProvider,
          crossOriginIsolated: caps.crossOriginIsolated,
          threads: caps.hardwareConcurrency,
        });

        loadedModelIdRef.current = sessionInfo.modelId;
        activeProviderRef.current = sessionInfo.activeProvider;
        setLoadedModelId(sessionInfo.modelId);
        setActiveProvider(sessionInfo.activeProvider);
        setLastModelLoadMs(Math.round(loaded.elapsedMs));
        setLastModelFromCache(loaded.fromCache);
        return true;
      } catch (err) {
        const code: BatchErrorCode =
          err instanceof ModelManagerError || err instanceof InferenceWorkerError
            ? err.code
            : 'MODEL_DOWNLOAD_FAILED';
        console.error('[useModelLoader][load]', err);
        setModelErrorCode(code);
        return false;
      } finally {
        setIsLoadingModel(false);
      }
    },
    [assetConfig, capabilitiesRef, inferenceBridgeRef],
  );

  const handleSelectModel = useCallback((model: ModelId) => {
    selectedModelRef.current = model;
    setSelectedModel(model);
    if (loadedModelIdRef.current !== model) {
      loadedModelIdRef.current = null;
      activeProviderRef.current = null;
      setLoadedModelId(null);
      setActiveProvider(null);
    }
  }, []);

  const handleClearCache = useCallback(async () => {
    await clearCachedModels();
    resetLoadedState();
    setDownloadProgress(null);
    setLastModelLoadMs(null);
    setLastModelFromCache(false);
    setModelErrorCode(null);
  }, [resetLoadedState]);

  return {
    selectedModel,
    selectedModelRef,
    downloadProgress,
    loadedModelId,
    activeProvider,
    lastModelLoadMs,
    lastModelFromCache,
    modelErrorCode,
    isLoadingModel,
    ensureModelLoaded,
    syncDefaultModel,
    syncActiveProvider,
    resetLoadedState,
    handleSelectModel,
    handleClearCache,
  };
}
