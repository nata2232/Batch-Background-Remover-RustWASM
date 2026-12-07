import init, {
  core_version,
  self_test_encoders,
  simd128_enabled,
} from '../../crates/matte-core-wasm/pkg/matte_core_wasm.js';
import type { OpticalWorkerRequest, OpticalWorkerResponse } from '../core/types';

let wasmInitPromise: Promise<unknown> | null = null;

async function ensureWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = init();
  }
  await wasmInitPromise;
}

self.onmessage = async (event: MessageEvent<OpticalWorkerRequest>) => {
  const message = event.data;
  if (message.type !== 'HEALTH_CHECK') {
    return;
  }

  try {
    await ensureWasmInitialized();
    const encoderFlags = self_test_encoders();
    const response: OpticalWorkerResponse = {
      type: 'HEALTH_RESULT',
      requestId: message.requestId,
      report: {
        status: 'WASM_READY',
        coreVersion: core_version(),
        simd128Enabled: simd128_enabled(),
        pngEncoderOk: (encoderFlags & 1) === 1,
        jpgEncoderOk: (encoderFlags & 2) === 2,
      },
    };
    self.postMessage(response);
  } catch (err) {
    console.error('[optical.worker][health]', err);
    const errorResponse: OpticalWorkerResponse = {
      type: 'WORKER_ERROR',
      requestId: message.requestId,
      code: 'OPTICAL_FAILED',
    };
    self.postMessage(errorResponse);
  }
};
