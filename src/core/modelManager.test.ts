import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearCachedModels,
  extractModelFilename,
  loadModelWithResume,
  type ModelCacheStore,
  ModelManagerError,
  type PartialDownloadMeta,
  sha256Hex,
} from './modelManager';

function createMemoryCacheStore(): ModelCacheStore & {
  files: Map<string, Uint8Array>;
  metas: Map<string, PartialDownloadMeta>;
} {
  const files = new Map<string, Uint8Array>();
  const metas = new Map<string, PartialDownloadMeta>();
  return {
    files,
    metas,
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
    async readPartialMeta(filename) {
      return metas.get(filename) ?? null;
    },
    async writePartialMeta(filename, meta) {
      metas.set(filename, { ...meta });
    },
    async deletePartial(filename) {
      files.delete(`${filename}.part`);
      metas.delete(filename);
    },
    async commitComplete(filename, data, prunePrefix) {
      files.set(filename, new Uint8Array(data));
      files.delete(`${filename}.part`);
      metas.delete(filename);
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
      metas.clear();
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

  it('resumes interrupted download at 50% using HTTP Range + If-Range ETag and verifies SHA-256', async () => {
    const payload = new Uint8Array(1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();
    const seenRangeHeaders: Array<string | null> = [];
    const seenIfRangeHeaders: Array<string | null> = [];
    let callCount = 0;

    const mockFetch: typeof fetch = async (_input, init) => {
      callCount++;
      const headers = new Headers(init?.headers);
      const rangeHeader = headers.get('Range');
      seenRangeHeaders.push(rangeHeader);
      seenIfRangeHeaders.push(headers.get('If-Range'));

      if (callCount === 1) {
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
          headers: {
            'Content-Length': String(payload.byteLength),
            ETag: '"v1-model-etag"',
          },
        });
      }

      const match = rangeHeader?.match(/^bytes=(\d+)-$/);
      const start = match?.[1] ? Number.parseInt(match[1], 10) : 0;
      const slice = payload.slice(start);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Length': String(slice.byteLength),
          'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
          ETag: '"v1-model-etag"',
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
    expect(seenIfRangeHeaders).toEqual([null, '"v1-model-etag"']);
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

  it('recovers cleanly from HTTP 416 by deleting stale .part and retrying from byte 0', async () => {
    const payload = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();
    await store.writePartial('model-416.onnx', new Uint8Array(999));

    const seenRanges: Array<string | null> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('Range');
      seenRanges.push(range);
      if (range) {
        return new Response(null, { status: 416 });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Length': String(payload.byteLength) },
      });
    };

    const result = await loadModelWithResume(
      {
        id: 'cpu-fallback',
        url: 'https://bg-models.example.com/v1/model-416.onnx',
        sha256: expectedSha,
      },
      { cacheStore: store, fetchImpl: mockFetch, retryDelayMs: 0 },
    );

    expect(seenRanges).toEqual(['bytes=999-', null]);
    expect(new Uint8Array(result.bytes)).toEqual(payload);
    expect(store.files.has('model-416.onnx.part')).toBe(false);
  });

  it('deletes stale .part and retries cleanly from byte 0 on Content-Range mismatch or resumed SHA-256 mismatch', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();
    // Stale partial bytes from an older upload
    await store.writePartial('model-stale.onnx', new Uint8Array([99, 99, 99, 99]));

    const seenRanges: Array<string | null> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('Range');
      seenRanges.push(range);
      if (range === 'bytes=4-') {
        // Server returns matching 206 tail, which when concatenated with stale [99,99,99,99] fails SHA-256
        return new Response(payload.slice(4), {
          status: 206,
          headers: {
            'Content-Length': '4',
            'Content-Range': 'bytes 4-7/8',
          },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Length': String(payload.byteLength) },
      });
    };

    const result = await loadModelWithResume(
      {
        id: 'cpu-fallback',
        url: 'https://bg-models.example.com/v1/model-stale.onnx',
        sha256: expectedSha,
      },
      { cacheStore: store, fetchImpl: mockFetch, retryDelayMs: 0 },
    );

    expect(seenRanges).toEqual(['bytes=4-', null]);
    expect(new Uint8Array(result.bytes)).toEqual(payload);
  });

  it('wipes .part and retries from byte 0 when 206 Content-Range start byte does not match offset', async () => {
    const payload = new Uint8Array([11, 22, 33, 44, 55, 66]);
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();
    await store.writePartial('model-bad-range.onnx', payload.slice(0, 3));

    const seenRanges: Array<string | null> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('Range');
      seenRanges.push(range);
      if (range === 'bytes=3-') {
        // Misaligned server returning start=0 instead of start=3
        return new Response(payload.slice(0, 3), {
          status: 206,
          headers: {
            'Content-Length': '3',
            'Content-Range': 'bytes 0-2/6',
          },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { 'Content-Length': String(payload.byteLength) },
      });
    };

    const result = await loadModelWithResume(
      {
        id: 'cpu-fallback',
        url: 'https://bg-models.example.com/v1/model-bad-range.onnx',
        sha256: expectedSha,
      },
      { cacheStore: store, fetchImpl: mockFetch, retryDelayMs: 0 },
    );

    expect(seenRanges).toEqual(['bytes=3-', null]);
    expect(new Uint8Array(result.bytes)).toEqual(payload);
  });

  it('rejects insecure URLs, missing prod SHA-256, malformed SHA-256, and oversized payloads', async () => {
    const store = createMemoryCacheStore();
    const validSha = 'a'.repeat(64);

    // Insecure http:// remote URL
    await expect(
      loadModelWithResume(
        { id: 'cpu-fallback', url: 'http://evil.example.com/v1/m.onnx', sha256: validSha },
        { cacheStore: store, retryDelayMs: 0 },
      ),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ModelManagerError && e.code === 'MODEL_DOWNLOAD_FAILED',
    );

    // Required SHA-256 when requireSha256: true
    await expect(
      loadModelWithResume(
        { id: 'cpu-fallback', url: 'https://models.example.com/v1/m.onnx', sha256: '' },
        { cacheStore: store, retryDelayMs: 0, requireSha256: true },
      ),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ModelManagerError && e.code === 'MODEL_DOWNLOAD_FAILED',
    );

    // Malformed non-64-hex SHA-256
    await expect(
      loadModelWithResume(
        { id: 'cpu-fallback', url: 'https://models.example.com/v1/m.onnx', sha256: 'not-a-hash' },
        { cacheStore: store, retryDelayMs: 0 },
      ),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ModelManagerError && e.code === 'MODEL_DOWNLOAD_FAILED',
    );

    // Oversized stream > maxModelBytes (DoS cap)
    await expect(
      loadModelWithResume(
        { id: 'cpu-fallback', url: 'https://models.example.com/v1/big.onnx', sha256: validSha },
        {
          cacheStore: store,
          retryDelayMs: 0,
          maxModelBytes: 16,
          fetchImpl: async () =>
            new Response(new Uint8Array(32), {
              status: 200,
              headers: { 'Content-Length': '32' },
            }),
        },
      ),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ModelManagerError && e.code === 'MODEL_DOWNLOAD_FAILED',
    );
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

  it('blocks cross-origin or http:// downgrade redirects and handles HTTP 206 at offset 0', async () => {
    const payload = new Uint8Array([5, 6, 7, 8, 9, 10]);
    const expectedSha = await sha256Hex(payload);
    const store = createMemoryCacheStore();

    // Cross-origin redirect MUST be rejected
    await expect(
      loadModelWithResume(
        {
          id: 'cpu-fallback',
          url: 'https://bg-models.example.com/v1/redirect-test.onnx',
          sha256: expectedSha,
        },
        {
          cacheStore: store,
          retryDelayMs: 0,
          fetchImpl: async () =>
            ({
              ok: true,
              status: 200,
              redirected: true,
              url: 'https://evil-cdn.attacker.test/payload.onnx',
              headers: new Headers(),
              body: null,
              arrayBuffer: async () => payload.buffer.slice(0),
            }) as unknown as Response,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ModelManagerError && err.code === 'MODEL_DOWNLOAD_FAILED',
    );

    // Valid HTTP 206 at byte 0 (bytes 0-5/6) succeeds cleanly
    const res206 = await loadModelWithResume(
      {
        id: 'cpu-fallback',
        url: 'https://bg-models.example.com/v1/range-zero.onnx',
        sha256: expectedSha,
      },
      {
        cacheStore: store,
        retryDelayMs: 0,
        fetchImpl: async () =>
          new Response(payload, {
            status: 206,
            headers: {
              'Content-Length': String(payload.byteLength),
              'Content-Range': `bytes 0-${payload.byteLength - 1}/${payload.byteLength}`,
            },
          }),
      },
    );
    expect(new Uint8Array(res206.bytes)).toEqual(payload);
  });
});
