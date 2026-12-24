import { isAllowedAssetUrl, isValidSha256Hex, type ModelAssetConfig } from './modelConfig';
import type { WorkerOpfsWriter } from './opfsSession';
import type { BatchErrorCode, ModelDownloadProgress, ModelId } from './types';

export const MAX_RANGE_RETRIES = 3;
export const MAX_MODEL_BYTES = 250 * 1024 * 1024; // 250 MiB safety cap
const MODELS_DIR_NAME = 'models';
const PART_CHECKPOINT_STEP_BYTES = 16 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 120;

export class ModelManagerError extends Error {
  readonly code: BatchErrorCode;

  constructor(code: BatchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ModelManagerError';
    this.code = code;
  }
}

export interface PartialDownloadMeta {
  etag?: string;
  totalBytes?: number;
}

export interface ModelCacheStore {
  readComplete(filename: string): Promise<Uint8Array | null>;
  readPartial(filename: string): Promise<Uint8Array | null>;
  writePartial(filename: string, data: Uint8Array): Promise<void>;
  /** Optional incremental append avoiding full-file re-copies at 16 MiB checkpoints. */
  writePartialChunk?(filename: string, chunk: Uint8Array, offset: number): Promise<void>;
  readPartialMeta?(filename: string): Promise<PartialDownloadMeta | null>;
  writePartialMeta?(filename: string, meta: PartialDownloadMeta): Promise<void>;
  deletePartial?(filename: string): Promise<void>;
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
  /** Worker-backed OPFS writer (`SyncAccessHandle`) for Safari where `createWritable` is absent on Main Thread. */
  workerWriteOpfs?: WorkerOpfsWriter;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  maxModelBytes?: number;
  /** Defaults to `Boolean(import.meta.env.PROD)`. Rejects missing SHA-256 when true. */
  requireSha256?: boolean;
  /** Explicit test/dev hook to allow empty SHA-256 even when `requireSha256` is enabled. */
  allowEmptySha256?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ModelDownloadProgress) => void;
}

const sessionMemoryCache = new Map<string, Uint8Array>();

function hasUnsafeModelFilenameChars(name: string): boolean {
  if (/[<>:"\\|?*]/.test(name)) return true;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function extractModelFilename(url: string): string {
  const clean = url.split('?')[0]?.split('#')[0] ?? url;
  const segments = clean.split('/').filter(Boolean);
  const name = segments[segments.length - 1];
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 180 ||
    hasUnsafeModelFilenameChars(name)
  ) {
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
  if (
    chunks.length === 1 &&
    chunks[0] &&
    chunks[0].byteLength === totalLength &&
    chunks[0].buffer instanceof ArrayBuffer &&
    chunks[0].byteOffset === 0 &&
    chunks[0].byteLength === chunks[0].buffer.byteLength
  ) {
    return chunks[0] as Uint8Array<ArrayBuffer>;
  }
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function toStandaloneArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data.buffer;
  }
  return data.slice().buffer;
}

interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

function parseContentRange(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!match) return null;
  const start = Number.parseInt(match[1] ?? '', 10);
  const end = Number.parseInt(match[2] ?? '', 10);
  const total = match[3] === '*' ? 0 : Number.parseInt(match[3] ?? '', 10);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start
  ) {
    return null;
  }
  if (total > 0 && end >= total) {
    return null;
  }
  return { start, end, total };
}

function parseContentLength(header: string | null): number {
  if (!header) return 0;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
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

function validateRedirectedAssetUrl(requestedUrl: string, finalUrl: string): boolean {
  if (!finalUrl) return true;
  if (!isAllowedAssetUrl(finalUrl)) return false;
  try {
    const base =
      typeof globalThis.location?.href === 'string' && globalThis.location.href.startsWith('http')
        ? globalThis.location.href
        : 'https://localhost/';
    const reqOrigin = new URL(requestedUrl, base).origin;
    const finalOrigin = new URL(finalUrl, base).origin;
    return reqOrigin === finalOrigin;
  } catch {
    return false;
  }
}

async function withModelCacheLock<T>(
  lockName: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const nav = globalThis.navigator as
    | (Navigator & {
        locks?: {
          request: <R>(
            name: string,
            options: { mode?: 'exclusive' | 'shared'; signal?: AbortSignal },
            cb: () => Promise<R>,
          ) => Promise<R>;
        };
      })
    | undefined;
  if (!nav?.locks || typeof nav.locks.request !== 'function') {
    return fn();
  }
  return nav.locks.request(lockName, { mode: 'exclusive', ...(signal ? { signal } : {}) }, fn);
}

export function createOpfsModelCacheStore(options?: {
  workerWriteOpfs?: WorkerOpfsWriter;
}): ModelCacheStore {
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
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable();
      let committed = false;
      try {
        await writable.write(toStandaloneArrayBuffer(data));
        await writable.close();
        committed = true;
      } finally {
        if (!committed) {
          await writable.abort().catch((abortErr) => {
            console.warn(`[modelManager][write-abort:${name}]`, abortErr);
          });
        }
      }
      return;
    }
    if (options?.workerWriteOpfs) {
      // Clone payload before transfer so caller's `partialBytes` stays intact
      const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
      copy.set(data);
      const res = await options.workerWriteOpfs({
        path: [MODELS_DIR_NAME, name],
        data: copy.buffer,
        offset: 0,
        truncate: true,
      });
      if (!res.ok) {
        throw new Error(
          res.quotaExceeded
            ? `OPFS quota exceeded writing model ${name}`
            : `Worker OPFS write failed for ${name}`,
        );
      }
      return;
    }
    throw new Error('OPFS writable handle unavailable');
  }

  async function writeFileAtOffset(name: string, chunk: Uint8Array, offset: number): Promise<void> {
    const dir = await getModelsDir();
    const handle = await dir.getFileHandle(name, { create: true });
    if (typeof handle.createWritable === 'function') {
      const writable = await handle.createWritable({ keepExistingData: offset > 0 });
      let committed = false;
      try {
        const payload = toStandaloneArrayBuffer(chunk);
        if (offset > 0) {
          await writable.write({ type: 'write', position: offset, data: payload });
        } else {
          await writable.write(payload);
        }
        await writable.close();
        committed = true;
      } finally {
        if (!committed) {
          await writable.abort().catch((abortErr) => {
            console.warn(`[modelManager][write-chunk-abort:${name}]`, abortErr);
          });
        }
      }
      return;
    }
    if (options?.workerWriteOpfs) {
      const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
      copy.set(chunk);
      const res = await options.workerWriteOpfs({
        path: [MODELS_DIR_NAME, name],
        data: copy.buffer,
        offset,
        truncate: offset === 0,
      });
      if (!res.ok) {
        throw new Error(
          res.quotaExceeded
            ? `OPFS quota exceeded writing model chunk ${name}`
            : `Worker OPFS chunk write failed for ${name}`,
        );
      }
      return;
    }
    throw new Error('OPFS writable handle unavailable');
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
    writePartialChunk: (filename, chunk, offset) =>
      writeFileAtOffset(`${filename}.part`, chunk, offset),
    async readPartialMeta(filename) {
      const raw = await readFile(`${filename}.part.meta.json`);
      if (!raw || raw.byteLength === 0 || raw.byteLength > 8192) {
        return null;
      }
      try {
        const parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<PartialDownloadMeta>;
        return {
          etag:
            typeof parsed.etag === 'string' && parsed.etag.length <= 512 ? parsed.etag : undefined,
          totalBytes:
            typeof parsed.totalBytes === 'number' &&
            Number.isSafeInteger(parsed.totalBytes) &&
            parsed.totalBytes > 0
              ? parsed.totalBytes
              : undefined,
        };
      } catch {
        return null;
      }
    },
    async writePartialMeta(filename, meta) {
      const encoded = new TextEncoder().encode(JSON.stringify(meta));
      await writeFile(`${filename}.part.meta.json`, encoded);
    },
    async deletePartial(filename) {
      await removeFile(`${filename}.part`);
      await removeFile(`${filename}.part.meta.json`);
    },
    async commitComplete(filename, data, prunePrefix) {
      await writeFile(filename, data);
      await removeFile(`${filename}.part`);
      await removeFile(`${filename}.part.meta.json`);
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
  for (const key of sessionMemoryCache.keys()) {
    if (key === filename || key.startsWith(`${filename}:`)) {
      return true;
    }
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
  const assetUrl = asset.url;
  if (!assetUrl || !isAllowedAssetUrl(assetUrl)) {
    throw new ModelManagerError(
      'MODEL_DOWNLOAD_FAILED',
      `Model URL is missing or insecure for ${asset.id}`,
    );
  }

  const expectedSha = asset.sha256.trim().toLowerCase();
  const requireSha256 = options.requireSha256 ?? Boolean(import.meta.env?.PROD);
  if (expectedSha.length > 0) {
    if (!isValidSha256Hex(expectedSha)) {
      throw new ModelManagerError(
        'MODEL_DOWNLOAD_FAILED',
        `Invalid SHA-256 format configured for ${asset.id}`,
      );
    }
  } else if (requireSha256 && !options.allowEmptySha256) {
    throw new ModelManagerError(
      'MODEL_DOWNLOAD_FAILED',
      `SHA-256 integrity digest is required for ${asset.id} in production builds`,
    );
  }

  const filename = extractModelFilename(assetUrl);
  const memoryCacheKey = `${filename}:${expectedSha}`;
  const useOpfs = options.useOpfsCache ?? true;
  const store = useOpfs
    ? (options.cacheStore ??
      createOpfsModelCacheStore({ workerWriteOpfs: options.workerWriteOpfs }))
    : null;
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const retryDelayMs = options.retryDelayMs ?? 600;
  const maxModelBytes = options.maxModelBytes ?? MAX_MODEL_BYTES;

  const runLoad = async (): Promise<LoadedModelResult> => {
    const emitProgress = (partial: Omit<ModelDownloadProgress, 'modelId'>) => {
      options.onProgress?.({ modelId: asset.id, ...partial });
    };

    const clearPartialArtifacts = async () => {
      if (!store) return;
      try {
        if (typeof store.deletePartial === 'function') {
          await store.deletePartial(filename);
        } else {
          await store.deleteEntry(`${filename}.part`);
          await store.deleteEntry(`${filename}.part.meta.json`);
        }
      } catch (delErr) {
        console.warn(`[modelManager][part-delete:${filename}]`, delErr);
      }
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
    const inMemory = sessionMemoryCache.get(memoryCacheKey);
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
        if (cached && cached.byteLength > 0 && cached.byteLength <= maxModelBytes) {
          let valid = true;
          if (expectedSha) {
            emitProgress({
              stage: 'verifying',
              loadedBytes: cached.byteLength,
              totalBytes: cached.byteLength,
              percent: 100,
              fromCache: true,
              attempt: 0,
            });
            const actualSha = await sha256Hex(cached);
            valid = actualSha === expectedSha;
          }
          if (valid) {
            const outBuffer = toStandaloneArrayBuffer(cached);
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
        } else if (cached && cached.byteLength > maxModelBytes) {
          await store.deleteEntry(filename);
        }
      } catch (err) {
        console.warn('[modelManager][opfs-read]', err);
      }
    }

    // 3. Stream download with Range resume (up to MAX_RANGE_RETRIES retries after initial attempt)
    let partialBytes: Uint8Array = new Uint8Array(0);
    let diskPersistedBytes = 0;
    let partialEtag: string | null = null;
    let resumedFromExistingPart = false;
    let retriedFromZeroAfterStalePart = false;

    if (store) {
      try {
        const existingPart = await store.readPartial(filename);
        if (existingPart && existingPart.byteLength > 0) {
          if (existingPart.byteLength > maxModelBytes) {
            await clearPartialArtifacts();
          } else {
            partialBytes = existingPart;
            diskPersistedBytes = existingPart.byteLength;
            resumedFromExistingPart = true;
            const meta = await store.readPartialMeta?.(filename);
            if (meta?.etag) {
              partialEtag = meta.etag;
            }
          }
        }
      } catch {
        partialBytes = new Uint8Array(0);
        diskPersistedBytes = 0;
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
        if (partialEtag) {
          headers['If-Range'] = partialEtag;
        }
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
        const response = await fetchFn(assetUrl, {
          method: 'GET',
          headers,
          signal: options.signal,
        });

        // Reject cross-origin or insecure redirects (e.g. HTTPS -> HTTP downgrade or untrusted host)
        if (response.redirected && !validateRedirectedAssetUrl(assetUrl, response.url)) {
          await response.body?.cancel().catch(() => {});
          throw new ModelManagerError(
            'MODEL_DOWNLOAD_FAILED',
            `Blocked cross-origin or insecure model redirect for ${filename}`,
          );
        }

        // HTTP 416 Range Not Satisfiable: stale/oversized `.part` -> wipe cleanly and retry from byte 0
        if (response.status === 416) {
          await response.body?.cancel().catch(() => {});
          partialBytes = new Uint8Array(0);
          diskPersistedBytes = 0;
          partialEtag = null;
          totalBytes = 0;
          resumedFromExistingPart = false;
          await clearPartialArtifacts();
          throw new Error('HTTP 416 Range Not Satisfiable — reset partial buffer to byte 0');
        }

        if (!response.ok && response.status !== 206) {
          await response.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }

        const chunks: Uint8Array[] = [];
        let receivedLen = 0;
        const respEtag = response.headers.get('etag')?.trim() || null;
        const contentLen = parseContentLength(response.headers.get('content-length'));

        if (response.status === 206 && offset > 0) {
          const parsedRange = parseContentRange(response.headers.get('content-range'));
          if (!parsedRange || parsedRange.start !== offset) {
            await response.body?.cancel().catch(() => {});
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            totalBytes = 0;
            resumedFromExistingPart = false;
            await clearPartialArtifacts();
            throw new Error(
              `Mismatched Content-Range start byte for ${filename} (expected ${offset}, header ${response.headers.get('content-range') ?? 'missing'})`,
            );
          }
          if (partialEtag && respEtag && respEtag !== partialEtag) {
            await response.body?.cancel().catch(() => {});
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            totalBytes = 0;
            resumedFromExistingPart = false;
            await clearPartialArtifacts();
            throw new Error(`ETag changed during Range resume for ${filename}`);
          }

          const expectedTotal =
            parsedRange.total || (contentLen > 0 ? offset + contentLen : totalBytes);
          if (
            expectedTotal > maxModelBytes ||
            (contentLen > 0 && offset + contentLen > maxModelBytes)
          ) {
            await response.body?.cancel().catch(() => {});
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            await clearPartialArtifacts();
            throw new ModelManagerError(
              'MODEL_DOWNLOAD_FAILED',
              `Model ${filename} exceeds ${maxModelBytes} byte safety limit`,
            );
          }

          chunks.push(partialBytes);
          receivedLen = offset;
          totalBytes = expectedTotal;
          if (respEtag && respEtag !== partialEtag) {
            partialEtag = respEtag;
            await store
              ?.writePartialMeta?.(filename, {
                etag: partialEtag,
                totalBytes: totalBytes || undefined,
              })
              .catch(() => {});
          }
        } else {
          // Origin returned full 200 OK or 206 starting at byte 0
          let resolvedTotal = contentLen;
          if (response.status === 206) {
            const parsedRange = parseContentRange(response.headers.get('content-range'));
            if (parsedRange?.start !== 0) {
              await response.body?.cancel().catch(() => {});
              throw new Error(
                `Unexpected HTTP 206 Content-Range at offset 0 for ${filename}: ${response.headers.get('content-range') ?? 'missing'}`,
              );
            }
            resolvedTotal = parsedRange.total || contentLen;
          }
          if (resolvedTotal > maxModelBytes || contentLen > maxModelBytes) {
            await response.body?.cancel().catch(() => {});
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            await clearPartialArtifacts();
            throw new ModelManagerError(
              'MODEL_DOWNLOAD_FAILED',
              `Model ${filename} exceeds ${maxModelBytes} byte safety limit`,
            );
          }
          if (offset > 0 || diskPersistedBytes > 0) {
            await clearPartialArtifacts();
          }
          partialBytes = new Uint8Array(0);
          diskPersistedBytes = 0;
          resumedFromExistingPart = false;
          partialEtag = respEtag;
          totalBytes = resolvedTotal;
          if (store && (partialEtag || totalBytes > 0)) {
            await store
              .writePartialMeta?.(filename, {
                etag: partialEtag ?? undefined,
                totalBytes: totalBytes || undefined,
              })
              .catch(() => {});
          }
        }

        if (!response.body) {
          const buf = new Uint8Array(await response.arrayBuffer());
          if (receivedLen + buf.byteLength > maxModelBytes) {
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            await clearPartialArtifacts();
            throw new ModelManagerError(
              'MODEL_DOWNLOAD_FAILED',
              `Model ${filename} exceeds ${maxModelBytes} byte safety limit`,
            );
          }
          chunks.push(buf);
          receivedLen += buf.byteLength;
          networkBytes += buf.byteLength;
        } else {
          const reader = response.body.getReader();
          const uncheckpointedChunks: Uint8Array[] = [];
          let uncheckpointedBytes = 0;
          let lastProgressAt = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                if (receivedLen + value.byteLength > maxModelBytes) {
                  await reader.cancel().catch(() => {});
                  partialBytes = new Uint8Array(0);
                  diskPersistedBytes = 0;
                  partialEtag = null;
                  await clearPartialArtifacts();
                  throw new ModelManagerError(
                    'MODEL_DOWNLOAD_FAILED',
                    `Model ${filename} stream exceeded ${maxModelBytes} byte safety limit`,
                  );
                }
                chunks.push(value);
                uncheckpointedChunks.push(value);
                receivedLen += value.byteLength;
                networkBytes += value.byteLength;
                uncheckpointedBytes += value.byteLength;

                const now = performance.now();
                if (now - lastProgressAt >= PROGRESS_THROTTLE_MS) {
                  lastProgressAt = now;
                  emitProgress({
                    stage: 'downloading',
                    loadedBytes: receivedLen,
                    totalBytes,
                    percent:
                      totalBytes > 0
                        ? Math.min(99, Math.round((receivedLen / totalBytes) * 100))
                        : 0,
                    fromCache: false,
                    attempt,
                  });
                }

                // Persist incremental `.part` checkpoints every 16 MiB without zero-byte holes
                if (store && uncheckpointedBytes >= PART_CHECKPOINT_STEP_BYTES) {
                  const canIncrementalAppend =
                    typeof store.writePartialChunk === 'function' &&
                    diskPersistedBytes === receivedLen - uncheckpointedBytes;
                  if (canIncrementalAppend && store.writePartialChunk) {
                    const delta = concatUint8Arrays(uncheckpointedChunks, uncheckpointedBytes);
                    await store
                      .writePartialChunk(filename, delta, diskPersistedBytes)
                      .then(() => {
                        diskPersistedBytes += delta.byteLength;
                        uncheckpointedChunks.length = 0;
                        uncheckpointedBytes = 0;
                      })
                      .catch((cpErr) => {
                        console.warn(`[modelManager][part-checkpoint:${filename}]`, cpErr);
                      });
                  } else {
                    const snapshot = concatUint8Arrays(chunks, receivedLen);
                    chunks.length = 0;
                    chunks.push(snapshot);
                    await store
                      .writePartial(filename, snapshot)
                      .then(() => {
                        diskPersistedBytes = receivedLen;
                        uncheckpointedChunks.length = 0;
                        uncheckpointedBytes = 0;
                      })
                      .catch((cpErr) => {
                        console.warn(`[modelManager][part-checkpoint:${filename}]`, cpErr);
                      });
                  }
                }
              }
            }
          } catch (streamErr) {
            if (
              streamErr instanceof ModelManagerError ||
              (streamErr instanceof DOMException && streamErr.name === 'AbortError')
            ) {
              throw streamErr;
            }
            // Persist partial bytes received so next attempt resumes cleanly via Range
            partialBytes = concatUint8Arrays(chunks, receivedLen);
            if (store && partialBytes.byteLength > 0) {
              const canAppendTail =
                typeof store.writePartialChunk === 'function' &&
                uncheckpointedBytes > 0 &&
                diskPersistedBytes === receivedLen - uncheckpointedBytes;
              if (canAppendTail && store.writePartialChunk) {
                const tail = concatUint8Arrays(uncheckpointedChunks, uncheckpointedBytes);
                await store
                  .writePartialChunk(filename, tail, diskPersistedBytes)
                  .then(() => {
                    diskPersistedBytes += tail.byteLength;
                  })
                  .catch((partErr) => {
                    console.warn(`[modelManager][part-save:${filename}]`, partErr);
                  });
              } else {
                await store
                  .writePartial(filename, partialBytes)
                  .then(() => {
                    diskPersistedBytes = partialBytes.byteLength;
                  })
                  .catch((partErr) => {
                    console.warn(`[modelManager][part-save:${filename}]`, partErr);
                  });
              }
              if (partialEtag || totalBytes > 0) {
                await store
                  .writePartialMeta?.(filename, {
                    etag: partialEtag ?? undefined,
                    totalBytes: totalBytes || undefined,
                  })
                  .catch(() => {});
              }
            }
            throw streamErr;
          } finally {
            reader.releaseLock();
          }
        }

        partialBytes = concatUint8Arrays(chunks, receivedLen);
        if (totalBytes > 0 && partialBytes.byteLength < totalBytes) {
          if (store) {
            await store
              .writePartial(filename, partialBytes)
              .then(() => {
                diskPersistedBytes = partialBytes.byteLength;
              })
              .catch((partErr) => {
                console.warn(`[modelManager][part-incomplete:${filename}]`, partErr);
              });
          }
          throw new Error(
            `Incomplete stream (${partialBytes.byteLength}/${totalBytes} bytes received)`,
          );
        }

        // Download complete — verify SHA-256
        if (expectedSha) {
          emitProgress({
            stage: 'verifying',
            loadedBytes: partialBytes.byteLength,
            totalBytes: partialBytes.byteLength,
            percent: 99,
            fromCache: false,
            attempt,
          });
          const actualSha = await sha256Hex(partialBytes);
          if (actualSha !== expectedSha) {
            const wasResumedFromPart = resumedFromExistingPart;
            partialBytes = new Uint8Array(0);
            diskPersistedBytes = 0;
            partialEtag = null;
            totalBytes = 0;
            resumedFromExistingPart = false;
            await clearPartialArtifacts();

            if (
              wasResumedFromPart &&
              !retriedFromZeroAfterStalePart &&
              attempt < MAX_RANGE_RETRIES
            ) {
              retriedFromZeroAfterStalePart = true;
              console.warn(
                `[modelManager][stale-part-retry:${filename}] Resumed .part failed SHA-256; retrying cleanly from byte 0`,
              );
              throw new Error(
                `Resumed partial SHA-256 mismatch for ${filename}; retrying cleanly from byte 0`,
              );
            }

            throw new ModelManagerError(
              'MODEL_DOWNLOAD_FAILED',
              `SHA-256 mismatch for ${filename}: expected ${expectedSha}, got ${actualSha}`,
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
            sessionMemoryCache.set(memoryCacheKey, partialBytes);
            storedInSessionCache = true;
          }
        } else {
          sessionMemoryCache.set(memoryCacheKey, partialBytes);
          storedInSessionCache = true;
        }

        // Avoid duplicating 97 MiB when OPFS persisted cleanly; only copy when sessionMemoryCache retains it
        const outBuffer = storedInSessionCache
          ? partialBytes.slice().buffer
          : toStandaloneArrayBuffer(partialBytes);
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
  };

  if (store && !options.cacheStore) {
    return withModelCacheLock(`bg_model_${filename}`, options.signal, runLoad);
  }
  return runLoad();
}
