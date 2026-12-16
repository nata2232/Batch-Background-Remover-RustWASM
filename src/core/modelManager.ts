import type { ModelAssetConfig } from './modelConfig';
import type { BatchErrorCode, ModelDownloadProgress, ModelId } from './types';

export const MAX_RANGE_RETRIES = 3;
const MODELS_DIR_NAME = 'models';

export class ModelManagerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ModelManagerError';
    this.code = code;
  }
}

export interface ModelCacheStore {
  readComplete(filename: string): Promise<Uint8Array | null>;
  readPartial(filename: string): Promise<Uint8Array | null>;
  writePartial(filename: string, data: Uint8Array): Promise<void>;
  commitComplete(filename: string, data: Uint8Array, prunePrefix?: string): Promise<void>;
  deleteEntry(filename: string): Promise<void>;
  clearAll(): Promise<void>;
}

export interface LoadedModelResult {
  modelId: ModelId;
  filename: string;
  bytes: ArrayBuffer;
  fromCache: boolean;
  elapsedMs: number;
  networkBytes: number;
}

export interface LoadModelOptions {
  useOpfsCache?: boolean;
  cacheStore?: ModelCacheStore;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ModelDownloadProgress) => void;
}

const sessionMemoryCache = new Map<string, Uint8Array>();

export function extractModelFilename(url: string): string {
  const clean = url.split('?')[0]?.split('#')[0] ?? url;
  const segments = clean.split('/').filter(Boolean);
  const name = segments[segments.length - 1];
  if (!name) {
    throw new ModelManagerError('MODEL_DOWNLOAD_FAILED', `Invalid model URL: ${url}`);
  }
  return name;
}

export function extractModelPrefix(filename: string): string {
  const match = filename.match(/^(.+)-[0-9a-f]{8}\.onnx$/i);
  return match?.[1] ? `${match[1]}-` : '';
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  // Digest existing ArrayBuffer directly when view spans the whole buffer (-97 MiB peak copy!)
  const bufferToHash =
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
      ? data.buffer
      : data.slice().buffer;
  const digest = await crypto.subtle.digest('SHA-256', bufferToHash);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

function concatUint8Arrays(chunks: Uint8Array[], totalLength: number): Uint8Array<ArrayBuffer> {
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const match = header.match(/\/(\d+)$/);
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function createOpfsModelCacheStore(): ModelCacheStore {
  async function getModelsDir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(MODELS_DIR_NAME, { create: true });
  }

  async function readFile(name: string): Promise<Uint8Array | null> {
    try {
      const dir = await getModelsDir();
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      return new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  async function writeFile(name: string, data: Uint8Array): Promise<void> {
    const dir = await getModelsDir();
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      await writable.write(copy.buffer);
    } finally {
      await writable.close();
    }
  }

  async function removeFile(name: string): Promise<void> {
    try {
      const dir = await getModelsDir();
      await dir.removeEntry(name);
    } catch {
      // File may already be absent
    }
  }

  return {
    readComplete: (filename) => readFile(filename),
    readPartial: (filename) => readFile(`${filename}.part`),
    writePartial: (filename, data) => writeFile(`${filename}.part`, data),
    async commitComplete(filename, data, prunePrefix) {
      await writeFile(filename, data);
      await removeFile(`${filename}.part`);
      if (prunePrefix) {
        try {
          const dir = await getModelsDir();
          const dirIter = dir as FileSystemDirectoryHandle & {
            keys?: () => AsyncIterable<string>;
          };
          if (typeof dirIter.keys === 'function') {
            for await (const key of dirIter.keys()) {
              if (key !== filename && key.startsWith(prunePrefix)) {
                await dir.removeEntry(key).catch(() => {});
              }
            }
          }
        } catch {
          // Non-fatal cleanup error
        }
      }
    },
    deleteEntry: (filename) => removeFile(filename),
    async clearAll() {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(MODELS_DIR_NAME, { recursive: true });
      } catch {
        // Already empty or unavailable
      }
    },
  };
}

export async function clearCachedModels(store?: ModelCacheStore): Promise<void> {
  sessionMemoryCache.clear();
  const activeStore = store ?? createOpfsModelCacheStore();
  await activeStore.clearAll();
}

export async function isModelCachedInOpfs(url: string, store?: ModelCacheStore): Promise<boolean> {
  const filename = extractModelFilename(url);
  if (sessionMemoryCache.has(filename)) {
    return true;
  }
  const activeStore = store ?? createOpfsModelCacheStore();
  try {
    const existing = await activeStore.readComplete(filename);
    return existing !== null && existing.byteLength > 0;
  } catch {
    return false;
  }
}

export async function loadModelWithResume(
  asset: ModelAssetConfig,
  options: LoadModelOptions = {},
): Promise<LoadedModelResult> {
  const startedAt = performance.now();
  if (!asset.url) {
    throw new ModelManagerError(
      'MODEL_DOWNLOAD_FAILED',
      `Model URL is not configured for ${asset.id}`,
    );
  }

  const filename = extractModelFilename(asset.url);
  const useOpfs = options.useOpfsCache ?? true;
  const store = useOpfs ? (options.cacheStore ?? createOpfsModelCacheStore()) : null;
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const retryDelayMs = options.retryDelayMs ?? 600;

  const emitProgress = (partial: Omit<ModelDownloadProgress, 'modelId'>) => {
    options.onProgress?.({ modelId: asset.id, ...partial });
  };

  emitProgress({
    stage: 'checking',
    loadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    fromCache: false,
    attempt: 0,
  });

  // 1. Check in-memory session cache (Incognito fast path)
  const inMemory = sessionMemoryCache.get(filename);
  if (inMemory) {
    const copy = new Uint8Array(inMemory.byteLength);
    copy.set(inMemory);
    emitProgress({
      stage: 'ready',
      loadedBytes: copy.byteLength,
      totalBytes: copy.byteLength,
      percent: 100,
      fromCache: true,
      attempt: 0,
    });
    return {
      modelId: asset.id,
      filename,
      bytes: copy.buffer,
      fromCache: true,
      elapsedMs: performance.now() - startedAt,
      networkBytes: 0,
    };
  }

  // 2. Check OPFS versioned cache (0-byte network reload)
  if (store) {
    try {
      const cached = await store.readComplete(filename);
      if (cached && cached.byteLength > 0) {
        let valid = true;
        if (asset.sha256) {
          emitProgress({
            stage: 'verifying',
            loadedBytes: cached.byteLength,
            totalBytes: cached.byteLength,
            percent: 100,
            fromCache: true,
            attempt: 0,
          });
          const actualSha = await sha256Hex(cached);
          valid = actualSha === asset.sha256;
        }
        if (valid) {
          const outBuffer =
            cached.buffer instanceof ArrayBuffer &&
            cached.byteOffset === 0 &&
            cached.byteLength === cached.buffer.byteLength
              ? cached.buffer
              : cached.slice().buffer;
          emitProgress({
            stage: 'ready',
            loadedBytes: cached.byteLength,
            totalBytes: cached.byteLength,
            percent: 100,
            fromCache: true,
            attempt: 0,
          });
          return {
            modelId: asset.id,
            filename,
            bytes: outBuffer,
            fromCache: true,
            elapsedMs: performance.now() - startedAt,
            networkBytes: 0,
          };
        }
        await store.deleteEntry(filename);
      }
    } catch (err) {
      console.warn('[modelManager][opfs-read]', err);
    }
  }

  // 3. Stream download with Range resume (up to MAX_RANGE_RETRIES retries after initial attempt)
  let partialBytes: Uint8Array = new Uint8Array(0);
  if (store) {
    try {
      const existingPart = await store.readPartial(filename);
      if (existingPart && existingPart.byteLength > 0) {
        partialBytes = existingPart;
      }
    } catch {
      partialBytes = new Uint8Array(0);
    }
  }

  let totalBytes = 0;
  let networkBytes = 0;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= MAX_RANGE_RETRIES; attempt++) {
    const offset = partialBytes.byteLength;
    const headers: Record<string, string> = {};
    if (offset > 0) {
      headers.Range = `bytes=${offset}-`;
    }

    emitProgress({
      stage: attempt === 0 ? 'downloading' : 'retrying',
      loadedBytes: offset,
      totalBytes,
      percent: totalBytes > 0 ? Math.min(99, Math.round((offset / totalBytes) * 100)) : 0,
      fromCache: false,
      attempt,
    });

    try {
      const response = await fetchFn(asset.url, {
        method: 'GET',
        headers,
        signal: options.signal,
      });

      if (!response.ok && response.status !== 206) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }

      const chunks: Uint8Array[] = [];
      let receivedLen = 0;

      if (response.status === 206 && offset > 0) {
        chunks.push(partialBytes);
        receivedLen = offset;
        const rangeTotal = parseContentRangeTotal(response.headers.get('content-range'));
        const contentLen = Number.parseInt(response.headers.get('content-length') ?? '0', 10);
        totalBytes = rangeTotal || (contentLen > 0 ? offset + contentLen : totalBytes);
      } else {
        // Origin returned full 200 OK; start clean from byte 0
        partialBytes = new Uint8Array(0);
        const contentLen = Number.parseInt(response.headers.get('content-length') ?? '0', 10);
        totalBytes = contentLen > 0 ? contentLen : totalBytes;
      }

      if (!response.body) {
        const buf = new Uint8Array(await response.arrayBuffer());
        chunks.push(buf);
        receivedLen += buf.byteLength;
        networkBytes += buf.byteLength;
      } else {
        const reader = response.body.getReader();
        const PART_CHECKPOINT_STEP_BYTES = 16 * 1024 * 1024;
        const PROGRESS_THROTTLE_MS = 120;
        let lastCheckpointBytes = receivedLen;
        let lastProgressAt = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              chunks.push(value);
              receivedLen += value.byteLength;
              networkBytes += value.byteLength;
              const now = performance.now();
              if (now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
                lastProgressAt = now;
                emitProgress({
                  stage: 'downloading',
                  loadedBytes: receivedLen,
                  totalBytes,
                  percent:
                    totalBytes > 0 ? Math.min(99, Math.round((receivedLen / totalBytes) * 100)) : 0,
                  fromCache: false,
                  attempt,
                });
              }
              // Persist incremental `.part` checkpoints every 16 MiB so closing a tab mid-download
              // still resumes cleanly via HTTP Range on next visit.
              if (store && receivedLen - lastCheckpointBytes >= PART_CHECKPOINT_STEP_BYTES) {
                lastCheckpointBytes = receivedLen;
                const snapshot = concatUint8Arrays(chunks, receivedLen);
                chunks.length = 0;
                chunks.push(snapshot);
                await store.writePartial(filename, snapshot).catch((cpErr) => {
                  console.warn(`[modelManager][part-checkpoint:${filename}]`, cpErr);
                });
              }
            }
          }
        } catch (streamErr) {
          // Persist partial bytes received so next attempt resumes cleanly via Range
          partialBytes = concatUint8Arrays(chunks, receivedLen);
          if (store && partialBytes.byteLength > 0) {
            await store.writePartial(filename, partialBytes).catch((partErr) => {
              console.warn(`[modelManager][part-save:${filename}]`, partErr);
            });
          }
          throw streamErr;
        } finally {
          reader.releaseLock();
        }
      }

      partialBytes = concatUint8Arrays(chunks, receivedLen);
      if (totalBytes > 0 && partialBytes.byteLength < totalBytes) {
        if (store) {
          await store.writePartial(filename, partialBytes).catch((partErr) => {
            console.warn(`[modelManager][part-incomplete:${filename}]`, partErr);
          });
        }
        throw new Error(
          `Incomplete stream (${partialBytes.byteLength}/${totalBytes} bytes received)`,
        );
      }

      // Download complete — verify SHA-256
      if (asset.sha256) {
        emitProgress({
          stage: 'verifying',
          loadedBytes: partialBytes.byteLength,
          totalBytes: partialBytes.byteLength,
          percent: 99,
          fromCache: false,
          attempt,
        });
        const actualSha = await sha256Hex(partialBytes);
        if (actualSha !== asset.sha256) {
          partialBytes = new Uint8Array(0);
          if (store) {
            await store.deleteEntry(`${filename}.part`).catch((delErr) => {
              console.warn(`[modelManager][part-delete:${filename}]`, delErr);
            });
          }
          throw new ModelManagerError(
            'MODEL_DOWNLOAD_FAILED',
            `SHA-256 mismatch for ${filename}: expected ${asset.sha256}, got ${actualSha}`,
          );
        }
      }

      // Persist verified model to OPFS (or keep in session memory cache for Incognito)
      let storedInSessionCache = false;
      if (store) {
        try {
          await store.commitComplete(filename, partialBytes, extractModelPrefix(filename));
        } catch (persistErr) {
          console.warn('[modelManager][opfs-commit]', persistErr);
          sessionMemoryCache.set(filename, partialBytes);
          storedInSessionCache = true;
        }
      } else {
        sessionMemoryCache.set(filename, partialBytes);
        storedInSessionCache = true;
      }

      // Avoid duplicating 97 MiB when OPFS persisted cleanly; only copy when sessionMemoryCache retains it
      const outBuffer = storedInSessionCache
        ? partialBytes.slice().buffer
        : partialBytes.buffer instanceof ArrayBuffer &&
            partialBytes.byteOffset === 0 &&
            partialBytes.byteLength === partialBytes.buffer.byteLength
          ? partialBytes.buffer
          : partialBytes.slice().buffer;
      const outByteLength = partialBytes.byteLength;

      emitProgress({
        stage: 'ready',
        loadedBytes: outByteLength,
        totalBytes: outByteLength,
        percent: 100,
        fromCache: false,
        attempt,
      });

      return {
        modelId: asset.id,
        filename,
        bytes: outBuffer,
        fromCache: false,
        elapsedMs: performance.now() - startedAt,
        networkBytes,
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      if (err instanceof ModelManagerError) {
        emitProgress({
          stage: 'error',
          loadedBytes: partialBytes.byteLength,
          totalBytes,
          percent: 0,
          fromCache: false,
          attempt,
        });
        throw err;
      }
      lastError = err;
      console.warn(`[modelManager][attempt-${attempt}]`, err);
      if (attempt < MAX_RANGE_RETRIES) {
        await sleep(retryDelayMs * (attempt + 1), options.signal);
      }
    }
  }

  emitProgress({
    stage: 'error',
    loadedBytes: partialBytes.byteLength,
    totalBytes,
    percent: 0,
    fromCache: false,
    attempt: MAX_RANGE_RETRIES,
  });

  throw new ModelManagerError(
    'MODEL_DOWNLOAD_FAILED',
    `Failed to download ${filename} after ${MAX_RANGE_RETRIES + 1} attempts`,
    { cause: lastError },
  );
}
