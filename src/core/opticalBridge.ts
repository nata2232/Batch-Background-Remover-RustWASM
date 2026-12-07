import type { OpticalHealthReport, OpticalWorkerRequest, OpticalWorkerResponse } from './types';

export function checkOpticalWorkerHealth(): Promise<OpticalHealthReport> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../workers/optical.worker.ts', import.meta.url), {
      type: 'module',
    });
    const requestId = `health_${Date.now()}`;

    const cleanup = () => {
      worker.terminate();
    };

    worker.onmessage = (event: MessageEvent<OpticalWorkerResponse>) => {
      const msg = event.data;
      if (msg.requestId !== requestId) return;
      cleanup();
      if (msg.type === 'HEALTH_RESULT') {
        resolve(msg.report);
      } else {
        reject(new Error(msg.code));
      }
    };

    worker.onerror = () => {
      cleanup();
      reject(new Error('OPTICAL_FAILED'));
    };

    const request: OpticalWorkerRequest = {
      type: 'HEALTH_CHECK',
      requestId,
    };
    worker.postMessage(request);
  });
}
