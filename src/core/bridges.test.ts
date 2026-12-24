import { describe, expect, it, vi } from 'vitest';
import { brushBufferStore } from './brushBufferStore';
import { InferenceBridge, InferenceWorkerError, type WorkerLike } from './inferenceBridge';
import { OpticalBridge, OpticalWorkerError } from './opticalBridge';
import type { OpticalWorkerRequest, OpticalWorkerResponse } from './types';

class FakeWorker implements WorkerLike {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  terminated = false;
  posted: unknown[] = [];
  onPost: ((msg: unknown, worker: FakeWorker) => void) | null = null;

  postMessage(message: unknown): void {
    this.posted.push(message);
    this.onPost?.(message, this);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError(message = 'worker crashed'): void {
    this.onerror?.({ message } as ErrorEvent);
  }

  emitMessageError(): void {
    this.onmessageerror?.({} as MessageEvent);
  }
}

describe('OpticalBridge resilience, preview contract and worker recycling', () => {
  it('terminates crashed worker on onerror and automatically respawns a fresh worker on next call', async () => {
    const created: FakeWorker[] = [];
    const bridge = new OpticalBridge({
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        w.onPost = (raw) => {
          const req = raw as OpticalWorkerRequest;
          if (created.length === 1) {
            w.emitError('simulated crash');
          } else if (req.type === 'HEALTH_CHECK') {
            w.emitMessage({
              type: 'HEALTH_RESULT',
              requestId: req.requestId,
              report: {
                status: 'WASM_READY',
                coreVersion: '0.1.0',
                simd128Enabled: true,
                pngEncoderOk: true,
                jpgEncoderOk: true,
              },
            } satisfies OpticalWorkerResponse);
          }
        };
        return w;
      },
    });

    await expect(bridge.healthCheck()).rejects.toBeInstanceOf(OpticalWorkerError);
    expect(created).toHaveLength(1);
    expect(created[0]?.terminated).toBe(true);

    const health = await bridge.healthCheck();
    expect(health.status).toBe('WASM_READY');
    expect(created).toHaveLength(2);
    expect(created[1]?.terminated).toBe(false);
    bridge.terminate();
  });

  it('recycles worker on onmessageerror and recovers on next call', async () => {
    const created: FakeWorker[] = [];
    const bridge = new OpticalBridge({
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        w.onPost = (raw) => {
          const req = raw as OpticalWorkerRequest;
          if (created.length === 1) {
            w.emitMessageError();
          } else if (req.type === 'RENDER_ORIGINAL_PREVIEW') {
            w.emitMessage({
              type: 'ORIGINAL_PREVIEW_RESULT',
              requestId: req.requestId,
              result: {
                previewBuffer: new Uint8Array([0xff, 0xd8, 0xff]).buffer,
                mimeType: 'image/jpeg',
                width: 1200,
                height: 800,
              },
            } satisfies OpticalWorkerResponse);
          }
        };
        return w;
      },
    });

    const dummyFile = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: 'image/heic' });
    await expect(
      bridge.renderOriginalPreview({ file: dummyFile, maxLongEdgePx: 2048 }),
    ).rejects.toBeInstanceOf(OpticalWorkerError);
    expect(created[0]?.terminated).toBe(true);

    const preview = await bridge.renderOriginalPreview({ file: dummyFile, maxLongEdgePx: 2048 });
    expect(preview.mimeType).toBe('image/jpeg');
    expect(preview.width).toBe(1200);
    expect(preview.height).toBe(800);
    expect(preview.previewBuffer.byteLength).toBe(3);
    expect(created).toHaveLength(2);
    bridge.terminate();
  });

  it('recycles worker immediately when fatalWasmTrap is reported', async () => {
    const created: FakeWorker[] = [];
    const bridge = new OpticalBridge({
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        w.onPost = (raw) => {
          const req = raw as OpticalWorkerRequest;
          if (created.length === 1) {
            w.emitMessage({
              type: 'WORKER_ERROR',
              requestId: req.requestId,
              code: 'OPTICAL_FAILED',
              fatalWasmTrap: true,
            } satisfies OpticalWorkerResponse);
          } else {
            w.emitMessage({
              type: 'HEALTH_RESULT',
              requestId: req.requestId,
              report: {
                status: 'WASM_READY',
                coreVersion: '0.1.0',
                simd128Enabled: true,
                pngEncoderOk: true,
                jpgEncoderOk: true,
              },
            } satisfies OpticalWorkerResponse);
          }
        };
        return w;
      },
    });

    await expect(bridge.healthCheck()).rejects.toBeInstanceOf(OpticalWorkerError);
    expect(created[0]?.terminated).toBe(true);

    const recovered = await bridge.healthCheck();
    expect(recovered.coreVersion).toBe('0.1.0');
    expect(created).toHaveLength(2);
    bridge.terminate();
  });

  it('terminates hung worker on request timeout and recovers on subsequent call', async () => {
    vi.useFakeTimers();
    try {
      const created: FakeWorker[] = [];
      const bridge = new OpticalBridge({
        healthTimeoutMs: 50,
        workerFactory: () => {
          const w = new FakeWorker();
          created.push(w);
          w.onPost = (raw) => {
            const req = raw as OpticalWorkerRequest;
            if (created.length === 2 && req.type === 'HEALTH_CHECK') {
              w.emitMessage({
                type: 'HEALTH_RESULT',
                requestId: req.requestId,
                report: {
                  status: 'WASM_READY',
                  coreVersion: '0.1.0',
                  simd128Enabled: true,
                  pngEncoderOk: true,
                  jpgEncoderOk: true,
                },
              } satisfies OpticalWorkerResponse);
            }
          };
          return w;
        },
      });

      const hungPromise = bridge.healthCheck();
      const settled = expect(hungPromise).rejects.toBeInstanceOf(OpticalWorkerError);
      await vi.advanceTimersByTimeAsync(60);
      await settled;
      expect(created[0]?.terminated).toBe(true);

      const ok = await bridge.healthCheck();
      expect(ok.pngEncoderOk).toBe(true);
      expect(created).toHaveLength(2);
      bridge.terminate();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recycles idle optical worker when wasmHeapBytes exceeds threshold', async () => {
    const created: FakeWorker[] = [];
    const bridge = new OpticalBridge({
      recycleHeapThresholdBytes: 100 * 1024 * 1024,
      recycleEveryNItems: 50,
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        w.onPost = (raw) => {
          const req = raw as OpticalWorkerRequest;
          if (req.type === 'PROCESS_MATTE') {
            w.emitMessage({
              type: 'MATTE_RESULT',
              requestId: req.requestId,
              result: {
                itemId: req.itemId,
                jobId: req.jobId,
                width: req.targetWidth,
                height: req.targetHeight,
                bbox: { x: 0, y: 0, width: 10, height: 10 },
                thumbWidth: 10,
                thumbHeight: 10,
                thumbPngBuffer: new ArrayBuffer(8),
                basePngBytes: 16,
                maskLz4Bytes: 8,
                specklesRemoved: 0,
                savedToOpfs: true,
                wasmHeapBytes: 150 * 1024 * 1024,
                elapsedMs: 12,
              },
            } satisfies OpticalWorkerResponse);
          }
        };
        return w;
      },
    });

    const dummyFile = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    await bridge.processMatte({
      jobId: 'job1',
      itemId: 'item1',
      file: dummyFile,
      targetWidth: 16,
      targetHeight: 16,
      maskBuffer: new ArrayBuffer(16),
      maskWidth: 2,
      maskHeight: 2,
      saveToOpfs: true,
    });
    expect(created).toHaveLength(1);
    expect(created[0]?.terminated).toBe(true);

    await bridge.processMatte({
      jobId: 'job1',
      itemId: 'item2',
      file: dummyFile,
      targetWidth: 16,
      targetHeight: 16,
      maskBuffer: new ArrayBuffer(16),
      maskWidth: 2,
      maskHeight: 2,
      saveToOpfs: true,
    });
    expect(created).toHaveLength(2);
    bridge.terminate();
  });

  it('ignores stale events from terminated workers, only times out head-of-queue, refreshes on STATUS, and recycles on BRUSH_CLOSED', async () => {
    vi.useFakeTimers();
    try {
      const created: FakeWorker[] = [];
      const bridge = new OpticalBridge({
        healthTimeoutMs: 60,
        requestTimeoutMs: 60,
        recycleHeapThresholdBytes: 50 * 1024 * 1024,
        workerFactory: () => {
          const w = new FakeWorker();
          created.push(w);
          return w;
        },
      });

      // Spawn worker #1, capture its original onerror before terminating, then spawn worker #2
      const p1 = bridge.healthCheck();
      const staleWorker = created[0];
      const staleOnError = staleWorker?.onerror;
      staleWorker?.emitError('boom');
      await expect(p1).rejects.toBeInstanceOf(OpticalWorkerError);

      // Spawn worker #2 and queue two requests (reqA at head, reqB behind it)
      const pA = bridge.healthCheck();
      const pB = bridge.healthCheck();
      const liveWorker = created[1];
      expect(liveWorker).toBeDefined();

      // Late error fired on terminated worker #1 MUST NOT kill healthy worker #2
      staleOnError?.({ message: 'late stale crash' } as ErrorEvent);
      expect(liveWorker?.terminated).toBe(false);

      // Emit STATUS heartbeat at 40ms -> refreshes reqA timer and reqB hasn't started its timer yet
      const reqA = liveWorker?.posted[0] as { requestId: string };
      const reqB = liveWorker?.posted[1] as { requestId: string };
      await vi.advanceTimersByTimeAsync(40);
      liveWorker?.emitMessage({
        type: 'STATUS',
        requestId: reqA.requestId,
        code: 'OPTICAL_MATTING',
      } satisfies OpticalWorkerResponse);
      await vi.advanceTimersByTimeAsync(40);
      expect(liveWorker?.terminated).toBe(false);

      // Resolve reqA -> reqB timer arms now and completes cleanly
      liveWorker?.emitMessage({
        type: 'HEALTH_RESULT',
        requestId: reqA.requestId,
        report: {
          status: 'WASM_READY',
          coreVersion: '0.1.0',
          simd128Enabled: true,
          pngEncoderOk: true,
          jpgEncoderOk: true,
        },
      } satisfies OpticalWorkerResponse);
      liveWorker?.emitMessage({
        type: 'HEALTH_RESULT',
        requestId: reqB.requestId,
        report: {
          status: 'WASM_READY',
          coreVersion: '0.1.0',
          simd128Enabled: true,
          pngEncoderOk: true,
          jpgEncoderOk: true,
        },
      } satisfies OpticalWorkerResponse);
      await expect(pA).resolves.toMatchObject({ status: 'WASM_READY' });
      await expect(pB).resolves.toMatchObject({ status: 'WASM_READY' });

      // BRUSH_CLOSED with wasmHeapBytes > threshold recycles idle worker immediately
      const closePromise = bridge.closeBrushSession({ jobId: 'j1', itemId: 'i1' });
      const closeReq = liveWorker?.posted[2] as { requestId: string };
      liveWorker?.emitMessage({
        type: 'BRUSH_CLOSED',
        requestId: closeReq.requestId,
        wasmHeapBytes: 80 * 1024 * 1024,
      } satisfies OpticalWorkerResponse);
      await closePromise;
      expect(liveWorker?.terminated).toBe(true);
      bridge.terminate();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('InferenceBridge crash, fatalWasmTrap, onmessageerror, and recycle sync', () => {
  it('tracks initializedModelId, notifies onWorkerRecycled on crash/fatalWasmTrap/messageerror, and delivers DEVICE_LOST', async () => {
    const created: FakeWorker[] = [];
    const onLost = vi.fn();
    const onRecycled = vi.fn();
    const bridge = new InferenceBridge({
      initTimeoutMs: 50,
      workerFactory: () => {
        const w = new FakeWorker();
        created.push(w);
        w.onPost = (raw) => {
          const req = raw as { type: string; requestId: string };
          if (created.length === 1) {
            w.emitError('gpu crash');
          } else if (req.type === 'INIT_MODEL') {
            w.emitMessage({
              type: 'MODEL_READY',
              requestId: req.requestId,
              modelId: 'birefnet-lite',
              activeProvider: 'webgpu',
            });
          } else if (req.type === 'SEGMENT_IMAGE' && created.length === 2) {
            w.emitMessage({
              type: 'WORKER_ERROR',
              requestId: req.requestId,
              code: 'INFERENCE_FAILED',
              fatalWasmTrap: true,
            });
          } else if (req.type === 'SEGMENT_IMAGE' && created.length === 3) {
            w.emitMessageError();
          }
        };
        return w;
      },
    });
    bridge.setOnDeviceLost(onLost);
    bridge.setOnWorkerRecycled(onRecycled);

    expect(bridge.getInitializedModelId()).toBeNull();

    await expect(
      bridge.initModel({
        modelId: 'birefnet-lite',
        modelBytes: new ArrayBuffer(8),
        ortWasmBaseUrl: '/ort/v1.25.1/',
        preferredProvider: 'webgpu',
        crossOriginIsolated: true,
        threads: 4,
      }),
    ).rejects.toBeInstanceOf(InferenceWorkerError);
    expect(created[0]?.terminated).toBe(true);
    expect(bridge.getInitializedModelId()).toBeNull();
    expect(onRecycled).toHaveBeenCalledTimes(1);

    const ready = await bridge.initModel({
      modelId: 'birefnet-lite',
      modelBytes: new ArrayBuffer(8),
      ortWasmBaseUrl: '/ort/v1.25.1/',
      preferredProvider: 'webgpu',
      crossOriginIsolated: true,
      threads: 4,
    });
    expect(ready.activeProvider).toBe('webgpu');
    expect(bridge.getInitializedModelId()).toBe('birefnet-lite');
    expect(created).toHaveLength(2);

    created[1]?.emitMessage({ type: 'DEVICE_LOST', code: 'WEBGPU_DEVICE_LOST' });
    expect(onLost).toHaveBeenCalledTimes(1);

    // Fatal WASM trap recycles worker, resets initializedModelId, and fires onWorkerRecycled
    const dummyFile = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    await expect(
      bridge.segmentImage({
        itemId: 'item_1',
        file: dummyFile,
        maxLongEdgePx: 4096,
        preserveExistingAlpha: true,
        enablePass2: false,
      }),
    ).rejects.toBeInstanceOf(InferenceWorkerError);
    expect(created[1]?.terminated).toBe(true);
    expect(bridge.getInitializedModelId()).toBeNull();
    expect(onRecycled).toHaveBeenCalledTimes(2);

    // onmessageerror also recycles worker cleanly
    await expect(
      bridge.segmentImage({
        itemId: 'item_2',
        file: dummyFile,
        maxLongEdgePx: 4096,
        preserveExistingAlpha: true,
        enablePass2: false,
      }),
    ).rejects.toBeInstanceOf(InferenceWorkerError);
    expect(created[2]?.terminated).toBe(true);
    expect(onRecycled).toHaveBeenCalledTimes(3);

    bridge.terminate();
  });
});

describe('brushBufferStore StrictMode safety', () => {
  it('supports non-destructive peekInitialBuffers alongside legacy takeInitialBuffers', () => {
    const token = brushBufferStore.storeInitialBuffers({
      width: 4,
      height: 4,
      origRgbaBuffer: new ArrayBuffer(64),
      workRgbaBuffer: new ArrayBuffer(64),
    });

    // StrictMode double-mount reads the exact same buffers twice without blanking
    const firstPeek = brushBufferStore.peekInitialBuffers(token);
    const secondPeek = brushBufferStore.peekInitialBuffers(token);
    expect(firstPeek).not.toBeNull();
    expect(secondPeek).toBe(firstPeek);
    expect(brushBufferStore.peekInitialBuffers(token + 99)).toBeNull();

    // Legacy destructive take still works and clears stored reference
    const taken = brushBufferStore.takeInitialBuffers(token);
    expect(taken).toBe(firstPeek);
    expect(brushBufferStore.peekInitialBuffers(token)).toBeNull();

    // releaseIfToken frees matching active token while ignoring mismatched tokens
    const token2 = brushBufferStore.storeInitialBuffers({
      width: 4,
      height: 4,
      origRgbaBuffer: new ArrayBuffer(64),
      workRgbaBuffer: new ArrayBuffer(64),
    });
    brushBufferStore.releaseIfToken(token2 + 1);
    expect(brushBufferStore.peekInitialBuffers(token2)).not.toBeNull();
    brushBufferStore.releaseIfToken(token2);
    expect(brushBufferStore.peekInitialBuffers(token2)).toBeNull();

    brushBufferStore.clear();
  });
});
