import * as ort from 'onnxruntime-web/webgpu';
import type {
  BatchErrorCode,
  ExecutionProvider,
  InferenceWorkerRequest,
  InferenceWorkerResponse,
  ModelId,
  WorkerStatusCode,
} from '../core/types';
import { decodeCropForPass2, decodeForInference, ImageDecodeError } from './imageDecoder';
import {
  blendPass2WithCosineFeather,
  computeCropIoU,
  EMPTY_MASK_MAX_THRESHOLD,
  evaluatePass2Candidate,
  FULL_MASK_MIN_THRESHOLD,
  intersectWithInputAlpha,
  normalizeModelOutput,
  PASS2_FEATHER_PX,
  PASS2_MIN_IOU,
  rgbaToImageNetChw,
} from './inferenceMath';

interface WorkerSessionState {
  session: ort.InferenceSession;
  modelId: ModelId;
  inputName: string;
  outputName: string;
  inputSize: number;
  activeProvider: ExecutionProvider;
  firstInferenceVerified: boolean;
  /** Held ONLY until first WebGPU inference passes NaN check, then released immediately for O(1) RAM. */
  fallbackModelBytes: Uint8Array | null;
}

class ModelNanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelNanError';
  }
}

let state: WorkerSessionState | null = null;
let configuredCrossOriginIsolated = false;
let configuredThreads = 1;
let messageQueue: Promise<void> = Promise.resolve();
const attachedWebGpuDevices = new WeakSet<object>();

function isFatalWasmTrap(err: unknown): boolean {
  if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) {
    return true;
  }
  if (err instanceof Error) {
    return /unreachable|out of bounds|memory access|table index is out of bounds/i.test(
      err.message,
    );
  }
  return false;
}

function post(msg: InferenceWorkerResponse, transferables?: Transferable[]): void {
  if (transferables && transferables.length > 0) {
    self.postMessage(msg, { transfer: transferables });
  } else {
    self.postMessage(msg);
  }
}

function postStatus(requestId: string, code: WorkerStatusCode, itemId?: string): void {
  post({ type: 'STATUS', requestId, itemId, code });
}

function getModelInputSize(modelId: ModelId): number {
  return modelId === 'birefnet-lite' ? 1024 : 320;
}

function selectPrimaryOutputName(modelId: ModelId, outputNames: readonly string[]): string {
  if (modelId === 'cpu-fallback') {
    // u2netp primary fused map d0 is output index 0 (1959)
    return outputNames[0] ?? '';
  }
  // BiRefNet-lite primary segmentation output is the final output tensor (output_image)
  return outputNames[outputNames.length - 1] ?? outputNames[0] ?? '';
}

function applyWasmThreadCount(provider: ExecutionProvider): void {
  // WebGPU runs compute on GPU; enable multi-threaded Emscripten pthreads whenever running WASM SIMD
  ort.env.wasm.numThreads =
    provider === 'wasm' && configuredCrossOriginIsolated
      ? Math.min(4, Math.max(1, configuredThreads))
      : 1;
}

function configureOrtEnv(
  ortWasmBaseUrl: string,
  preferredProvider: ExecutionProvider,
  crossOriginIsolated: boolean,
  threads: number,
): void {
  configuredCrossOriginIsolated = crossOriginIsolated;
  configuredThreads = threads;

  const normalizedBase = ortWasmBaseUrl.endsWith('/') ? ortWasmBaseUrl : `${ortWasmBaseUrl}/`;
  const origin =
    self.location?.origin && self.location.origin !== 'null' ? self.location.origin : '';

  if (normalizedBase.startsWith('/')) {
    // Same-origin versioned (/ort/v<ver>/) or legacy (/ort/) assets
    ort.env.wasm.wasmPaths = origin ? `${origin}${normalizedBase}` : normalizedBase;
  } else {
    // R2 escape hatch: keep .mjs same-origin and point only .wasm binary to versioned R2 URL
    const rawOrtVersion = String(
      (import.meta.env as Record<string, string | undefined>).VITE_ORT_VERSION ?? '1.25.1',
    ).trim();
    const localOrtPath = rawOrtVersion ? `/ort/v${rawOrtVersion}/` : '/ort/';
    const sameOriginOrtBase = origin ? `${origin}${localOrtPath}` : localOrtPath;
    ort.env.wasm.wasmPaths = {
      mjs: `${sameOriginOrtBase}ort-wasm-simd-threaded.asyncify.mjs`,
      wasm: `${normalizedBase}ort-wasm-simd-threaded.asyncify.wasm`,
    };
  }
  ort.env.wasm.simd = true;
  ort.env.wasm.proxy = false;
  ort.env.wasm.initTimeout = 30000;
  applyWasmThreadCount(preferredProvider);
}

interface WebGpuDeviceLike {
  lost?: Promise<unknown>;
}

function isWebGpuDeviceLostError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  return /device\s*(is\s*|was\s*)?lost|gpu.*lost|instance.*destroyed|device.*destroyed|gpudevice.*lost/i.test(
    message,
  );
}

function attachWebGpuDeviceLostListener(): void {
  try {
    const webgpuEnv = (
      ort.env as {
        webgpu?: { device?: WebGpuDeviceLike | Promise<WebGpuDeviceLike | undefined> };
      }
    ).webgpu;
    const rawDevice = webgpuEnv?.device;
    if (!rawDevice) return;
    // Supports both direct GPUDevice (ORT 1.25.1 runtime) and Promise<GPUDevice> (ORT .d.ts / future builds)
    Promise.resolve(rawDevice)
      .then((dev) => {
        if (!dev || attachedWebGpuDevices.has(dev)) return undefined;
        attachedWebGpuDevices.add(dev);
        const lostPromise = dev.lost;
        if (lostPromise && typeof lostPromise.then === 'function') {
          return lostPromise.then(() => {
            // Only emit DEVICE_LOST if this worker is still actively using WebGPU
            if (state?.activeProvider === 'webgpu') {
              post({ type: 'DEVICE_LOST', code: 'WEBGPU_DEVICE_LOST' });
            }
          });
        }
        return undefined;
      })
      .catch((err) => {
        console.warn('[inference.worker][device-lost-listener]', err);
      });
  } catch (err) {
    console.warn('[inference.worker][device-lost-attach]', err);
  }
}

async function disposeCurrentSession(): Promise<void> {
  if (!state) return;
  const old = state;
  state = null;
  old.fallbackModelBytes = null;
  try {
    await old.session.release();
  } catch (err) {
    console.warn('[inference.worker][dispose]', err);
  }
}

async function createSessionWithProvider(
  modelBytes: Uint8Array,
  modelId: ModelId,
  provider: ExecutionProvider,
): Promise<WorkerSessionState> {
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: [provider],
    graphOptimizationLevel: 'all',
  });

  const inputName = session.inputNames[0];
  const outputName = selectPrimaryOutputName(modelId, session.outputNames);
  if (!inputName || !outputName) {
    await session.release();
    throw new Error('Model missing input/output tensor metadata');
  }

  if (provider === 'webgpu') {
    attachWebGpuDeviceLostListener();
  }

  return {
    session,
    modelId,
    inputName,
    outputName,
    inputSize: getModelInputSize(modelId),
    activeProvider: provider,
    firstInferenceVerified: provider === 'wasm',
    fallbackModelBytes: provider === 'webgpu' && modelBytes.byteLength > 0 ? modelBytes : null,
  };
}

async function handleInitModel(
  req: Extract<InferenceWorkerRequest, { type: 'INIT_MODEL' }>,
): Promise<void> {
  postStatus(req.requestId, 'MODEL_LOADING');
  await disposeCurrentSession();
  configureOrtEnv(req.ortWasmBaseUrl, req.preferredProvider, req.crossOriginIsolated, req.threads);

  const modelBytes = new Uint8Array(req.modelBytes);

  try {
    if (req.preferredProvider === 'webgpu') {
      try {
        state = await createSessionWithProvider(modelBytes, req.modelId, 'webgpu');
      } catch (gpuErr) {
        console.warn('[inference.worker][webgpu-init-fallback]', gpuErr);
        applyWasmThreadCount('wasm');
        state = await createSessionWithProvider(modelBytes, req.modelId, 'wasm');
      }
    } else {
      applyWasmThreadCount('wasm');
      state = await createSessionWithProvider(modelBytes, req.modelId, 'wasm');
    }

    postStatus(req.requestId, 'MODEL_READY');
    post({
      type: 'MODEL_READY',
      requestId: req.requestId,
      modelId: state.modelId,
      activeProvider: state.activeProvider,
    });
  } catch (err) {
    console.error('[inference.worker][init]', err);
    // Always mark INIT_MODEL failure as fatal so InferenceBridge terminates & recycles the worker
    // (ORT 1.25.1 sets a sticky one-shot initWasm flag that otherwise permanently bricks retries).
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      code: 'INFERENCE_FAILED',
      fatalWasmTrap: true,
    });
  }
}

async function runSinglePass(
  active: WorkerSessionState,
  chwTensor: Float32Array,
): Promise<Float32Array> {
  const size = active.inputSize;
  const inputTensor = new ort.Tensor('float32', chwTensor, [1, 3, size, size]);
  let outputs: Record<string, ort.Tensor> | null = null;
  try {
    outputs = await active.session.run({ [active.inputName]: inputTensor }, [active.outputName]);
    const outTensor = outputs[active.outputName];
    if (!outTensor) {
      throw new Error(`Missing output tensor ${active.outputName}`);
    }
    const data = await outTensor.getData();
    const result =
      data instanceof Float32Array
        ? new Float32Array(data)
        : Float32Array.from(data as ArrayLike<number>);
    const expectedLen = size * size;
    if (result.length !== expectedLen) {
      throw new Error(
        `Unexpected output tensor length for ${active.outputName}: ${result.length} != ${expectedLen}`,
      );
    }
    return result;
  } finally {
    inputTensor.dispose();
    if (outputs) {
      for (const tensor of Object.values(outputs)) {
        tensor.dispose();
      }
    }
  }
}

async function fallbackToWasmSession(savedBytes: Uint8Array, modelId: ModelId): Promise<void> {
  await disposeCurrentSession();
  applyWasmThreadCount('wasm');
  state = await createSessionWithProvider(savedBytes, modelId, 'wasm');
}

async function runWithNanGuard(chwTensor: Float32Array): Promise<{
  mask: Float32Array;
  minAlpha: number;
  maxAlpha: number;
  fallbackTriggered: boolean;
  nanDetected: boolean;
}> {
  if (!state) {
    throw new Error('Inference session is not initialized');
  }

  let fallbackTriggered = false;
  let nanDetected = false;
  let raw: Float32Array;
  let normalized: ReturnType<typeof normalizeModelOutput>;

  try {
    raw = await runSinglePass(state, chwTensor);
    normalized = normalizeModelOutput(raw);
  } catch (gpuRunErr) {
    if (state.activeProvider === 'webgpu' && state.fallbackModelBytes) {
      console.warn(
        '[inference.worker][webgpu-run-fallback] WebGPU OrtRun failed, falling back to WASM SIMD',
        gpuRunErr,
      );
      const savedBytes = state.fallbackModelBytes;
      const modelId = state.modelId;
      await fallbackToWasmSession(savedBytes, modelId);
      fallbackTriggered = true;
      raw = await runSinglePass(state, chwTensor);
      normalized = normalizeModelOutput(raw);
    } else {
      throw gpuRunErr;
    }
  }

  // First-image WebGPU NaN/Infinity fuse -> dispose broken GPU session and recreate WASM SIMD
  if (normalized.hasNonFinite && state.activeProvider === 'webgpu' && state.fallbackModelBytes) {
    console.warn(
      '[inference.worker][nan-fuse] Non-finite WebGPU output detected, falling back to WASM SIMD',
    );
    const savedBytes = state.fallbackModelBytes;
    const modelId = state.modelId;
    await fallbackToWasmSession(savedBytes, modelId);
    fallbackTriggered = true;
    nanDetected = true;
    raw = await runSinglePass(state, chwTensor);
    normalized = normalizeModelOutput(raw);
  }

  if (normalized.hasNonFinite) {
    throw new ModelNanError('Model produced non-finite (NaN/Infinity) mask values');
  }

  // Once WebGPU produces valid finite output on the first image, release fallback model bytes for O(1) RAM
  if (state && !state.firstInferenceVerified) {
    state.firstInferenceVerified = true;
    state.fallbackModelBytes = null;
  }

  return {
    mask: normalized.mask,
    minAlpha: normalized.minAlpha,
    maxAlpha: normalized.maxAlpha,
    fallbackTriggered,
    nanDetected,
  };
}

async function handleSegmentImage(
  req: Extract<InferenceWorkerRequest, { type: 'SEGMENT_IMAGE' }>,
): Promise<void> {
  if (!state) {
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      itemId: req.itemId,
      code: 'INFERENCE_FAILED',
    });
    return;
  }

  const startedAt = performance.now();

  try {
    const decoded = await decodeForInference(
      req.file,
      state.inputSize,
      req.maxLongEdgePx,
      (statusCode) => postStatus(req.requestId, statusCode, req.itemId),
    );
    const warnings: BatchErrorCode[] = [...decoded.warnings];

    // Pass 1: Global Direct Bilinear Warp
    postStatus(req.requestId, 'PASS1_INFERENCE', req.itemId);
    const prePass1 = rgbaToImageNetChw(decoded.rgba, decoded.targetSize, decoded.targetSize);
    const pass1 = await runWithNanGuard(prePass1.tensor);

    if (pass1.nanDetected) {
      warnings.push('MODEL_NAN_DETECTED');
    }

    let finalMask = pass1.mask;
    let pass2Applied = false;
    let pass2IoU: number | null = null;
    let fallbackTriggered = pass1.fallbackTriggered;

    // Pass 2: Conditional Safe Crop-to-Subject (BiRefNet-lite only)
    if (req.enablePass2 && state.modelId === 'birefnet-lite') {
      const cropPlan = evaluatePass2Candidate(
        pass1.mask,
        state.inputSize,
        state.inputSize,
        decoded.workingWidth,
        decoded.workingHeight,
      );

      if (cropPlan) {
        postStatus(req.requestId, 'PASS2_REFINING', req.itemId);
        try {
          const cropRgba = await decodeCropForPass2(
            req.file,
            cropPlan,
            state.inputSize,
            decoded.heicRgbaBuffer
              ? {
                  buffer: decoded.heicRgbaBuffer,
                  width: decoded.workingWidth,
                  height: decoded.workingHeight,
                }
              : undefined,
          );
          const prePass2 = rgbaToImageNetChw(cropRgba, state.inputSize, state.inputSize);
          const pass2 = await runWithNanGuard(prePass2.tensor);
          fallbackTriggered = fallbackTriggered || pass2.fallbackTriggered;
          if (pass2.nanDetected && !warnings.includes('MODEL_NAN_DETECTED')) {
            warnings.push('MODEL_NAN_DETECTED');
          }
          const iou = computeCropIoU(
            pass1.mask,
            state.inputSize,
            state.inputSize,
            pass2.mask,
            state.inputSize,
            state.inputSize,
            cropPlan,
          );
          pass2IoU = iou;

          if (iou >= PASS2_MIN_IOU) {
            finalMask = blendPass2WithCosineFeather(
              pass1.mask,
              state.inputSize,
              state.inputSize,
              pass2.mask,
              state.inputSize,
              state.inputSize,
              cropPlan,
              PASS2_FEATHER_PX,
            );
            pass2Applied = true;
          }
        } catch (pass2Err) {
          // Propagate WebGPU device loss / fatal WASM trap; otherwise keep valid Pass 1 mask cleanly
          if (
            (state?.activeProvider === 'webgpu' && isWebGpuDeviceLostError(pass2Err)) ||
            isFatalWasmTrap(pass2Err)
          ) {
            throw pass2Err;
          }
          console.warn(
            `[inference.worker][${req.itemId}][pass2-fallback] Keeping Pass 1 mask`,
            pass2Err,
          );
        }
      }
    }

    // Intersect with existing input alpha if present and enabled
    if (req.preserveExistingAlpha && prePass1.hadExistingAlpha && prePass1.inputAlpha) {
      intersectWithInputAlpha(finalMask, prePass1.inputAlpha);
    }

    // Recompute final min/max for quality warning flags
    let minA = 1;
    let maxA = 0;
    for (let i = 0; i < finalMask.length; i++) {
      const v = finalMask[i] ?? 0;
      if (v < minA) minA = v;
      if (v > maxA) maxA = v;
    }
    if (maxA < EMPTY_MASK_MAX_THRESHOLD) {
      warnings.push('EMPTY_MASK_WARNING');
    } else if (minA > FULL_MASK_MIN_THRESHOLD) {
      warnings.push('FULL_MASK_WARNING');
    }

    const outMask = new Float32Array(new ArrayBuffer(finalMask.byteLength));
    outMask.set(finalMask);
    const transferables: Transferable[] = [outMask.buffer];
    if (decoded.heicRgbaBuffer) {
      transferables.push(decoded.heicRgbaBuffer);
    }

    postStatus(req.requestId, 'DONE', req.itemId);
    post(
      {
        type: 'SEGMENT_RESULT',
        requestId: req.requestId,
        result: {
          itemId: req.itemId,
          originalWidth: decoded.originalWidth,
          originalHeight: decoded.originalHeight,
          width: decoded.workingWidth,
          height: decoded.workingHeight,
          maskWidth: state.inputSize,
          maskHeight: state.inputSize,
          maskBuffer: outMask.buffer,
          warnings,
          pass2Applied,
          pass2IoU,
          hadExistingAlpha: prePass1.hadExistingAlpha,
          heicRgbaBuffer: decoded.heicRgbaBuffer,
          elapsedMs: performance.now() - startedAt,
          activeProvider: state.activeProvider,
          fallbackTriggered,
        },
      },
      transferables,
    );
  } catch (err) {
    const isDeviceLost =
      state?.activeProvider === 'webgpu' &&
      !(err instanceof ImageDecodeError) &&
      !(err instanceof ModelNanError) &&
      isWebGpuDeviceLostError(err);
    const code: BatchErrorCode =
      err instanceof ImageDecodeError
        ? err.code
        : err instanceof ModelNanError
          ? 'MODEL_NAN_DETECTED'
          : isDeviceLost
            ? 'WEBGPU_DEVICE_LOST'
            : 'INFERENCE_FAILED';
    console.error(`[inference.worker][${req.itemId}]`, err);
    if (isDeviceLost) {
      post({ type: 'DEVICE_LOST', code: 'WEBGPU_DEVICE_LOST' });
    }
    post({
      type: 'WORKER_ERROR',
      requestId: req.requestId,
      itemId: req.itemId,
      code,
      fatalWasmTrap: isFatalWasmTrap(err) || undefined,
    });
  }
}

// Serialize all incoming worker requests via a Promise queue chain to prevent concurrent session.run() races
self.onmessage = (event: MessageEvent<InferenceWorkerRequest>) => {
  const msg = event.data;
  messageQueue = messageQueue
    .then(async () => {
      if (msg.type === 'INIT_MODEL') {
        await handleInitModel(msg);
      } else if (msg.type === 'SEGMENT_IMAGE') {
        await handleSegmentImage(msg);
      } else if (msg.type === 'DISPOSE') {
        await disposeCurrentSession();
        postStatus(msg.requestId, 'IDLE');
      }
    })
    .catch((err) => {
      console.error('[inference.worker][queue]', err);
    });
};
