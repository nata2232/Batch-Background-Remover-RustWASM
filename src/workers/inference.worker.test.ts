import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InferenceWorkerRequest, InferenceWorkerResponse } from '../core/types';

const mockCreateSession = vi.fn();
const mockDecodeForInference = vi.fn();
const mockDecodeCropForPass2 = vi.fn();

class FakeOrtTensor {
  type: string;
  data: Float32Array;
  dims: readonly number[];
  disposed = false;

  constructor(type: string, data: Float32Array, dims: readonly number[]) {
    this.type = type;
    this.data = data;
    this.dims = dims;
  }

  async getData(): Promise<Float32Array> {
    return this.data;
  }

  dispose(): void {
    this.disposed = true;
  }
}

vi.mock('onnxruntime-web/webgpu', () => ({
  env: {
    wasm: {
      wasmPaths: '',
      simd: false,
      proxy: false,
      initTimeout: 0,
      numThreads: 1,
    },
    webgpu: {},
  },
  Tensor: FakeOrtTensor,
  InferenceSession: {
    create: (...args: unknown[]) => mockCreateSession(...args),
  },
}));

vi.mock('./imageDecoder', () => {
  class MockImageDecodeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    ImageDecodeError: MockImageDecodeError,
    decodeForInference: (...args: unknown[]) => mockDecodeForInference(...args),
    decodeCropForPass2: (...args: unknown[]) => mockDecodeCropForPass2(...args),
  };
});

interface FakeWorkerGlobal {
  location: { origin: string };
  onmessage: ((ev: MessageEvent<InferenceWorkerRequest>) => void) | null;
  postMessage: (msg: InferenceWorkerResponse, opts?: { transfer?: Transferable[] }) => void;
}

async function bootInferenceWorker() {
  vi.resetModules();
  const posted: InferenceWorkerResponse[] = [];
  const waiters: Array<(msg: InferenceWorkerResponse) => void> = [];

  const fakeSelf: FakeWorkerGlobal = {
    location: { origin: 'https://studio.example.com' },
    onmessage: null,
    postMessage(msg) {
      posted.push(msg);
      for (const fn of waiters.splice(0)) {
        fn(msg);
      }
    },
  };

  Object.defineProperty(globalThis, 'self', {
    configurable: true,
    value: fakeSelf,
  });

  await import('./inference.worker');

  async function sendAndWait(
    req: InferenceWorkerRequest,
    predicate: (msg: InferenceWorkerResponse) => boolean,
  ): Promise<InferenceWorkerResponse> {
    const startIdx = posted.length;
    fakeSelf.onmessage?.({ data: req } as MessageEvent<InferenceWorkerRequest>);
    while (true) {
      for (let i = startIdx; i < posted.length; i++) {
        const candidate = posted[i];
        if (candidate && predicate(candidate)) {
          return candidate;
        }
      }
      await new Promise<void>((resolve) => {
        waiters.push(() => resolve());
      });
    }
  }

  return { posted, sendAndWait };
}

describe('inference.worker', () => {
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');

  beforeEach(() => {
    mockCreateSession.mockReset();
    mockDecodeForInference.mockReset();
    mockDecodeCropForPass2.mockReset();
  });

  afterEach(() => {
    if (originalSelf) {
      Object.defineProperty(globalThis, 'self', originalSelf);
    } else {
      Reflect.deleteProperty(globalThis, 'self');
    }
  });

  it('marks INIT_MODEL errors as fatalWasmTrap so InferenceBridge always recycles bricked ORT workers', async () => {
    mockCreateSession.mockRejectedValue(new Error('transient wasm fetch failed'));
    const { sendAndWait } = await bootInferenceWorker();

    const resp = await sendAndWait(
      {
        type: 'INIT_MODEL',
        requestId: 'init_1',
        modelId: 'cpu-fallback',
        modelBytes: new Uint8Array([1, 2, 3]).buffer,
        ortWasmBaseUrl: '/ort/v1.25.1/',
        preferredProvider: 'wasm',
        crossOriginIsolated: true,
        threads: 4,
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'MODEL_READY',
    );

    expect(resp.type).toBe('WORKER_ERROR');
    if (resp.type === 'WORKER_ERROR') {
      expect(resp.code).toBe('INFERENCE_FAILED');
      expect(resp.fatalWasmTrap).toBe(true);
    }
  });

  it('rejects mismatched model output tensor lengths cleanly instead of silently truncating', async () => {
    const release = vi.fn(async () => {});
    mockCreateSession.mockResolvedValue({
      inputNames: ['input'],
      outputNames: ['d0'],
      run: vi.fn(async () => ({
        d0: new FakeOrtTensor('float32', new Float32Array(16), [1, 1, 4, 4]),
      })),
      release,
    });
    mockDecodeForInference.mockResolvedValue({
      rgba: new Uint8ClampedArray(320 * 320 * 4),
      originalWidth: 640,
      originalHeight: 640,
      workingWidth: 640,
      workingHeight: 640,
      targetSize: 320,
      warnings: [],
    });

    const { sendAndWait } = await bootInferenceWorker();
    const ready = await sendAndWait(
      {
        type: 'INIT_MODEL',
        requestId: 'init_2',
        modelId: 'cpu-fallback',
        modelBytes: new Uint8Array([1, 2, 3]).buffer,
        ortWasmBaseUrl: '/ort/v1.25.1/',
        preferredProvider: 'wasm',
        crossOriginIsolated: false,
        threads: 1,
      },
      (m) => m.type === 'MODEL_READY',
    );
    expect(ready.type).toBe('MODEL_READY');

    const seg = await sendAndWait(
      {
        type: 'SEGMENT_IMAGE',
        requestId: 'seg_1',
        itemId: 'item_1',
        file: new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }),
        maxLongEdgePx: 4096,
        preserveExistingAlpha: false,
        enablePass2: false,
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'SEGMENT_RESULT',
    );

    expect(seg.type).toBe('WORKER_ERROR');
    if (seg.type === 'WORKER_ERROR') {
      expect(seg.code).toBe('INFERENCE_FAILED');
    }
  });

  it('keeps valid Pass 1 mask when Pass 2 crop decoding throws a non-fatal error', async () => {
    const maskLen = 1024 * 1024;
    const smallSubjectMask = new Float32Array(maskLen);
    // Small centered subject occupying ~4% of 1024x1024 -> triggers Pass 2 candidate on >1600px image
    for (let y = 400; y < 600; y++) {
      for (let x = 400; x < 600; x++) {
        smallSubjectMask[y * 1024 + x] = 0.95;
      }
    }

    mockCreateSession.mockResolvedValue({
      inputNames: ['input_image'],
      outputNames: ['output_image'],
      run: vi.fn(async () => ({
        output_image: new FakeOrtTensor('float32', smallSubjectMask, [1, 1, 1024, 1024]),
      })),
      release: vi.fn(async () => {}),
    });

    mockDecodeForInference.mockResolvedValue({
      rgba: new Uint8ClampedArray(1024 * 1024 * 4),
      originalWidth: 2400,
      originalHeight: 2400,
      workingWidth: 2400,
      workingHeight: 2400,
      targetSize: 1024,
      warnings: [],
    });
    mockDecodeCropForPass2.mockRejectedValue(new Error('transient crop decode error'));

    const { sendAndWait } = await bootInferenceWorker();
    await sendAndWait(
      {
        type: 'INIT_MODEL',
        requestId: 'init_3',
        modelId: 'birefnet-lite',
        modelBytes: new Uint8Array([1, 2, 3]).buffer,
        ortWasmBaseUrl: '/ort/v1.25.1/',
        preferredProvider: 'wasm',
        crossOriginIsolated: true,
        threads: 4,
      },
      (m) => m.type === 'MODEL_READY',
    );

    const seg = await sendAndWait(
      {
        type: 'SEGMENT_IMAGE',
        requestId: 'seg_2',
        itemId: 'item_p2',
        file: new File([new Uint8Array([1])], 'small.png', { type: 'image/png' }),
        maxLongEdgePx: 6000,
        preserveExistingAlpha: false,
        enablePass2: true,
      },
      (m) => m.type === 'SEGMENT_RESULT' || m.type === 'WORKER_ERROR',
    );

    expect(seg.type).toBe('SEGMENT_RESULT');
    if (seg.type === 'SEGMENT_RESULT') {
      expect(seg.result.pass2Applied).toBe(false);
      expect(new Float32Array(seg.result.maskBuffer)[500 * 1024 + 500]).toBeGreaterThan(0.5);
    }
    expect(mockDecodeCropForPass2).toHaveBeenCalledTimes(1);
  });

  it('triggers WASM NaN fallback on image #1 and emits MODEL_NAN_DETECTED on mid-batch NaN without fallback bytes', async () => {
    const size = 320;
    const nanMask = new Float32Array(size * size);
    nanMask.fill(Number.NaN);
    const okMask = new Float32Array(size * size);
    okMask[0] = 0.2;
    okMask[100] = 0.9;

    let runIdx = 0;
    const webgpuSession = {
      inputNames: ['input'],
      outputNames: ['d0'],
      run: vi.fn(async () => {
        runIdx += 1;
        // Image #1 succeeds cleanly (drops fallbackModelBytes); Image #2 emits NaN mid-batch
        return {
          d0: new FakeOrtTensor('float32', runIdx === 1 ? okMask : nanMask, [1, 1, size, size]),
        };
      }),
      release: vi.fn(async () => {}),
    };
    mockCreateSession.mockResolvedValue(webgpuSession);
    mockDecodeForInference.mockResolvedValue({
      rgba: new Uint8ClampedArray(size * size * 4),
      originalWidth: 640,
      originalHeight: 640,
      workingWidth: 640,
      workingHeight: 640,
      targetSize: size,
      warnings: [],
    });

    const { sendAndWait } = await bootInferenceWorker();
    await sendAndWait(
      {
        type: 'INIT_MODEL',
        requestId: 'init_4',
        modelId: 'cpu-fallback',
        modelBytes: new Uint8Array([1, 2, 3, 4]).buffer,
        ortWasmBaseUrl: '/ort/v1.25.1/',
        preferredProvider: 'webgpu',
        crossOriginIsolated: true,
        threads: 4,
      },
      (m) => m.type === 'MODEL_READY',
    );

    // Image #1 succeeds on WebGPU
    const first = await sendAndWait(
      {
        type: 'SEGMENT_IMAGE',
        requestId: 'seg_ok',
        itemId: 'item_1',
        file: new File([new Uint8Array([1])], '1.png', { type: 'image/png' }),
        maxLongEdgePx: 4096,
        preserveExistingAlpha: false,
        enablePass2: false,
      },
      (m) => m.type === 'SEGMENT_RESULT' || m.type === 'WORKER_ERROR',
    );
    expect(first.type).toBe('SEGMENT_RESULT');

    // Image #2 hits mid-batch NaN -> emits typed MODEL_NAN_DETECTED so BatchOrchestrator recycles to WASM SIMD
    const second = await sendAndWait(
      {
        type: 'SEGMENT_IMAGE',
        requestId: 'seg_nan',
        itemId: 'item_2',
        file: new File([new Uint8Array([1])], '2.png', { type: 'image/png' }),
        maxLongEdgePx: 4096,
        preserveExistingAlpha: false,
        enablePass2: false,
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'SEGMENT_RESULT',
    );
    expect(second.type).toBe('WORKER_ERROR');
    if (second.type === 'WORKER_ERROR') {
      expect(second.code).toBe('MODEL_NAN_DETECTED');
    }
  });
});
