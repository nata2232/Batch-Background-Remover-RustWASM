import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearCachedModels,
  extractModelFilename,
  loadModelWithResume,
  type ModelCacheStore,
  ModelManagerError,
  sha256Hex,
} from './modelManager';

function createMemoryCacheStore(): ModelCacheStore & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async readComplete(filename) {
      const hit = files.get(filename);
      return hit ? new Uint8Array(hit) : null;
    },
    async readPartial(filename) {
      const hit = files.get(`${filename}.part`);
      return hit ? new Uint8Array(hit) : null;
    },
    async writePartial(filename, data) {
      files.set(`${filename}.part`, new Uint8Array(data));
    },
    async commitComplete(filename, data, prunePrefix) {
      files.set(filename, new Uint8Array(data));
      files.delete(`${filename}.part`);
      if (prunePrefix) {
        for (const key of Array.from(files.keys())) {
          if (key !== filename && key.startsWith(prunePrefix)) {
            files.delete(key);
          }
        }
      }
    },
    async deleteEntry(filename) {
      files.delete(filename);
    },
    async clearAll() {
      files.clear();
    },
  };
}

describe('modelManager', () => {
  beforeEach(async () => {
    await clearCachedModels(createMemoryCacheStore());
  });

  it('extracts versioned filename cleanly', () => {
    expect(
      extractModelFilename(
        'https://bg-models.example.com/v1/birefnet-lite-mixed-fp16-189725e4.onnx',
      ),
    ).toBe('birefnet-lite-mixed-fp16-189725e4.onnx');
  });

  it('resumes interrupted download at 50% using HTTP Range and verifies SHA-256', async () => {
    const payload = new Uint8Array(1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();
    const seenRangeHeaders: Array<string | null> = [];
    let callCount = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      callCount++;
      const headers = new Headers(init?.headers);
      const rangeHeader = headers.get('Range');
      seenRangeHeaders.push(rangeHeader);

      if (callCount === 1) {
        // Simulate real mid-stream drop: first pull delivers 50% (512 bytes), second pull drops
        let delivered = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!delivered) {
              delivered = true;
              controller.enqueue(payload.slice(0, 512));
            } else {
              controller.error(new TypeError('network connection lost'));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Length': String(payload.byteLength) },
        });
      }

      // Second request must resume from bytes=512-
      const match = rangeHeader?.match(/^bytes=(\d+)-$/);
      const start = match?.[1] ? Number.parseInt(match[1], 10) : 0;
      const slice = payload.slice(start);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Length': String(slice.byteLength),
          'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
        },
      });
    };

    const first = await loadModelWithResume(
      {
        id: 'birefnet-lite',
        url: 'https://bg-models.example.com/v1/birefnet-lite-mixed-fp16-189725e4.onnx',
        sha256: expectedSha,
      },
      { cacheStore: store, fetchImpl: mockFetch, retryDelayMs: 0 },
    );

    expect(callCount).toBe(2);
    expect(seenRangeHeaders).toEqual([null, 'bytes=512-']);
    expect(first.fromCache).toBe(false);
    expect(first.networkBytes).toBe(1024);
    expect(new Uint8Array(first.bytes)).toEqual(payload);

    // Reload #2 must hit OPFS cache with 0 network bytes
    const second = await loadModelWithResume(
      {
        id: 'birefnet-lite',
        url: 'https://bg-models.example.com/v1/birefnet-lite-mixed-fp16-189725e4.onnx',
        sha256: expectedSha,
      },
      {
        cacheStore: store,
        fetchImpl: async () => {
          throw new Error('Network must not be called on cache hit');
        },
      },
    );

    expect(second.fromCache).toBe(true);
    expect(second.networkBytes).toBe(0);
    expect(new Uint8Array(second.bytes)).toEqual(payload);
  });

  it('rejects corrupted payloads on SHA-256 mismatch with MODEL_DOWNLOAD_FAILED', async () => {
    const store = createMemoryCacheStore();
    const payload = new Uint8Array([1, 2, 3, 4]);

    await expect(
      loadModelWithResume(
        {
          id: 'cpu-fallback',
          url: 'https://bg-models.example.com/v1/u2netp-309c8469.onnx',
          sha256: '0000000000000000000000000000000000000000000000000000000000000000',
        },
        {
          cacheStore: store,
          retryDelayMs: 0,
          fetchImpl: async () =>
            new Response(payload, {
              status: 200,
              headers: { 'Content-Length': String(payload.byteLength) },
            }),
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ModelManagerError && err.code === 'MODEL_DOWNLOAD_FAILED',
    );
  });
});
