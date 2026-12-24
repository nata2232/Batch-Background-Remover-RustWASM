import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';
import { type InferenceBridge, InferenceWorkerError } from '../core/inferenceBridge';
import type { RuntimeAssetConfig } from '../core/modelConfig';
import { clearCachedModels, loadModelWithResume, ModelManagerError } from '../core/modelManager';
import type { OpticalBridge } from '../core/opticalBridge';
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
  opticalBridgeRef?: MutableRefObject<OpticalBridge | null>;
  capabilitiesRef: MutableRefObject<HardwareCapabilities | null>;
}

interface InFlightModelLoad {
  modelId: ModelId;
  provider: ExecutionProvider;
  generation: number;
  controller: AbortController;
  promise: Promise<boolean>;
}

export function useModelLoader({
  assetConfig,
  inferenceBridgeRef,
  opticalBridgeRef,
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
  const loadGenerationRef = useRef<number>(0);
  const inFlightRef = useRef<InFlightModelLoad | null>(null);
  const wiredBridgeRef = useRef<InferenceBridge | null>(null);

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

  const wireBridgeRecycleCallback = useCallback(
    (bridge: InferenceBridge | null) => {
      if (wiredBridgeRef.current === bridge) return;
      wiredBridgeRef.current?.setOnWorkerRecycled(null);
      wiredBridgeRef.current = bridge;
      bridge?.setOnWorkerRecycled(resetLoadedState);
    },
    [resetLoadedState],
  );

  // Wire worker-recycle reset automatically (if ref is already populated) and abort/detach on unmount
  useEffect(() => {
    wireBridgeRecycleCallback(inferenceBridgeRef.current);
    return () => {
      loadGenerationRef.current += 1;
      inFlightRef.current?.controller.abort();
      inFlightRef.current = null;
      wiredBridgeRef.current?.setOnWorkerRecycled(null);
      wiredBridgeRef.current = null;
    };
  }, [inferenceBridgeRef, wireBridgeRecycleCallback]);

  const ensureModelLoaded = useCallback(
    async (
      targetModel: ModelId,
      forceReload = false,
      providerOverride?: ExecutionProvider,
    ): Promise<boolean> => {
      const bridge = inferenceBridgeRef.current;
      const caps = capabilitiesRef.current;
      wireBridgeRecycleCallback(bridge);

      if (!bridge || !caps) return false;
      const desiredProvider = providerOverride ?? caps.preferredProvider;

      if (
        !forceReload &&
        loadedModelIdRef.current === targetModel &&
        activeProviderRef.current &&
        (!providerOverride || activeProviderRef.current === providerOverride) &&
        bridge.getInitializedModelId() === targetModel
      ) {
        return true;
      }

      // Single-flight deduplication for identical concurrent load requests
      const existing = inFlightRef.current;
      if (
        !forceReload &&
        existing &&
        existing.modelId === targetModel &&
        existing.provider === desiredProvider
      ) {
        return existing.promise;
      }
      if (existing) {
        existing.controller.abort();
        inFlightRef.current = null;
      }

      // Recycle worker when switching provider (e.g. WebGPU -> multi-thread WASM SIMD) so ORT 1.25.1
      // does not stay pinned to single-threaded mode from a prior WebGPU _OrtInit call.
      if (
        providerOverride &&
        (activeProviderRef.current !== providerOverride || bridge.getInitializedModelId() !== null)
      ) {
        bridge.terminate();
      }

      loadGenerationRef.current += 1;
      const generation = loadGenerationRef.current;
      const controller = new AbortController();

      const asset =
        targetModel === 'birefnet-lite' ? assetConfig.birefnet : assetConfig.cpuFallback;
      const opticalBridge = opticalBridgeRef?.current;
      const workerWriteOpfs = opticalBridge?.writeOpfsFile
        ? (params: { path: string[]; data: ArrayBuffer; offset?: number; truncate?: boolean }) =>
            opticalBridge.writeOpfsFile(params)
        : undefined;

      const loadPromise = (async (): Promise<boolean> => {
        setIsLoadingModel(true);
        setModelErrorCode(null);

        try {
          const loaded = await loadModelWithResume(asset, {
            useOpfsCache: !caps.isLowQuotaIncognito,
            workerWriteOpfs,
            signal: controller.signal,
            onProgress: (p) => {
              if (loadGenerationRef.current === generation) {
                setDownloadProgress(p);
              }
            },
          });

          if (loadGenerationRef.current !== generation || controller.signal.aborted) {
            return false;
          }

          const sessionInfo = await bridge.initModel({
            modelId: targetModel,
            modelBytes: loaded.bytes,
            ortWasmBaseUrl: assetConfig.ortWasmBaseUrl,
            preferredProvider: desiredProvider,
            crossOriginIsolated: caps.crossOriginIsolated,
            threads: caps.hardwareConcurrency,
          });

          if (loadGenerationRef.current !== generation || controller.signal.aborted) {
            return false;
          }

          loadedModelIdRef.current = sessionInfo.modelId;
          activeProviderRef.current = sessionInfo.activeProvider;
          setLoadedModelId(sessionInfo.modelId);
          setActiveProvider(sessionInfo.activeProvider);
          setLastModelLoadMs(Math.round(loaded.elapsedMs));
          setLastModelFromCache(loaded.fromCache);
          return true;
        } catch (err) {
          if (
            loadGenerationRef.current !== generation ||
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            return false;
          }
          const code: BatchErrorCode =
            err instanceof ModelManagerError || err instanceof InferenceWorkerError
              ? err.code
              : 'MODEL_DOWNLOAD_FAILED';
          console.error('[useModelLoader][load]', err);
          setModelErrorCode(code);
          return false;
        } finally {
          if (inFlightRef.current?.generation === generation) {
            inFlightRef.current = null;
            setIsLoadingModel(false);
          }
        }
      })();

      inFlightRef.current = {
        modelId: targetModel,
        provider: desiredProvider,
        generation,
        controller,
        promise: loadPromise,
      };
      return loadPromise;
    },
    [assetConfig, capabilitiesRef, inferenceBridgeRef, opticalBridgeRef, wireBridgeRecycleCallback],
  );

  const handleSelectModel = useCallback(
    (model: ModelId) => {
      selectedModelRef.current = model;
      setSelectedModel(model);
      const needsReset =
        loadedModelIdRef.current !== model ||
        (inFlightRef.current !== null && inFlightRef.current.modelId !== model);
      if (needsReset) {
        loadGenerationRef.current += 1;
        if (inFlightRef.current) {
          inFlightRef.current.controller.abort();
          inFlightRef.current = null;
          setIsLoadingModel(false);
        }
        resetLoadedState();
      }
    },
    [resetLoadedState],
  );

  const handleClearCache = useCallback(async () => {
    loadGenerationRef.current += 1;
    if (inFlightRef.current) {
      inFlightRef.current.controller.abort();
      inFlightRef.current = null;
      setIsLoadingModel(false);
    }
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
