import type {
  BatchErrorCode,
  CheckpointItemRecord,
  JobCheckpoint,
  RecoverableBatchSession,
} from './types';

export const BATCH_ROOT_DIR = 'batch';
export const CHECKPOINT_FILENAME = 'checkpoint.json';
export const EXPORT_ZIP_FILENAME = 'export.zip';
export const JOB_LOCK_PREFIX = 'bg_job_';
export const RECOVERY_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
export const SAFE_OPFS_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_CHECKPOINT_ITEMS = 2000;

const VALID_BATCH_ERROR_CODES: ReadonlySet<string> = new Set<BatchErrorCode>([
  'DECODE_CMYK',
  'DECODE_CORRUPT',
  'DECODE_HEIC_FAILED',
  'UNSUPPORTED_SVG',
  'INFERENCE_FAILED',
  'OPTICAL_FAILED',
  'EMPTY_MASK_WARNING',
  'FULL_MASK_WARNING',
  'ANIMATED_FIRST_FRAME_EXTRACTED',
  'DOWNSCALED_LARGE_IMAGE',
  'QUOTA_EXCEEDED',
  'WEBGPU_DEVICE_LOST',
  'MODEL_NAN_DETECTED',
  'MODEL_DOWNLOAD_FAILED',
]);

export interface ActiveJobLock {
  jobId: string;
  lockName: string;
  release: () => Promise<void>;
}

export interface LockProvider {
  request(
    name: string,
    options: { mode?: 'exclusive' | 'shared'; ifAvailable?: boolean },
    callback: (lock: { name: string } | null) => Promise<void>,
  ): Promise<void>;
  query(): Promise<{ held?: Array<{ name?: string }> }>;
}

export interface BatchOpfsAdapter {
  listJobIds(): Promise<string[]>;
  readCheckpoint(jobId: string): Promise<JobCheckpoint | null>;
  writeCheckpoint(jobId: string, checkpoint: JobCheckpoint): Promise<boolean>;
  hasBasePng(jobId: string, itemId: string): Promise<boolean>;
  deleteJobDir(jobId: string): Promise<void>;
  readExportZipFile(jobId: string): Promise<File | null>;
  deleteExportZipFile(jobId: string): Promise<void>;
}

export interface SessionScanResult {
  recoverable: RecoverableBatchSession[];
  purgedJobIds: string[];
  skippedLockedJobIds: string[];
}

export function isValidOpfsId(id: string): boolean {
  return typeof id === 'string' && SAFE_OPFS_ID_REGEX.test(id);
}

export function assertValidOpfsId(id: string, label: string): void {
  if (!isValidOpfsId(id)) {
    throw new Error(`Invalid ${label}: must match ${SAFE_OPFS_ID_REGEX.source}`);
  }
}

export function jobLockName(jobId: string): string {
  return `${JOB_LOCK_PREFIX}${jobId}`;
}

export function createJobId(): string {
  const rand = Math.random().toString(16).slice(2, 8);
  return `job_${Date.now()}_${rand}`;
}

function isNotFoundError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === 'NotFoundError';
  }
  if (err instanceof Error) {
    return err.name === 'NotFoundError';
  }
  return false;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validateCheckpointItem(raw: unknown): CheckpointItemRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.itemId !== 'string' || !isValidOpfsId(obj.itemId)) {
    return null;
  }
  if (typeof obj.filename !== 'string' || obj.filename.length === 0 || obj.filename.length > 1024) {
    return null;
  }
  if (!isFinitePositive(obj.width) || !isFinitePositive(obj.height)) {
    return null;
  }
  if (typeof obj.bbox !== 'object' || obj.bbox === null || Array.isArray(obj.bbox)) {
    return null;
  }
  const bbox = obj.bbox as Record<string, unknown>;
  if (
    !isFiniteNonNegative(bbox.x) ||
    !isFiniteNonNegative(bbox.y) ||
    !isFiniteNonNegative(bbox.width) ||
    !isFiniteNonNegative(bbox.height)
  ) {
    return null;
  }
  if (!isFiniteNonNegative(obj.basePngBytes) || !isFiniteNonNegative(obj.maskLz4Bytes)) {
    return null;
  }
  if (!Array.isArray(obj.warnings) || obj.warnings.length > 32) {
    return null;
  }
  const warnings: BatchErrorCode[] = [];
  for (const w of obj.warnings) {
    if (typeof w !== 'string' || !VALID_BATCH_ERROR_CODES.has(w)) {
      return null;
    }
    warnings.push(w as BatchErrorCode);
  }
  return {
    itemId: obj.itemId,
    filename: obj.filename,
    width: obj.width,
    height: obj.height,
    bbox: {
      x: bbox.x,
      y: bbox.y,
      width: bbox.width,
      height: bbox.height,
    },
    basePngBytes: obj.basePngBytes,
    maskLz4Bytes: obj.maskLz4Bytes,
    warnings,
  };
}

/**
 * Validates parsed OPFS `checkpoint.json` structure, bounds, numeric finiteness,
 * and per-item schemas. Returns `null` for any corrupt or mismatched payload.
 */
export function validateJobCheckpoint(raw: unknown, expectedJobId: string): JobCheckpoint | null {
  if (!isValidOpfsId(expectedJobId)) {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.jobId !== expectedJobId) {
    return null;
  }
  if (!isFiniteNonNegative(obj.updatedAt)) {
    return null;
  }
  const createdAt = obj.createdAt === undefined ? obj.updatedAt : obj.createdAt;
  if (!isFiniteNonNegative(createdAt)) {
    return null;
  }
  if (!Array.isArray(obj.completedItems) || obj.completedItems.length > MAX_CHECKPOINT_ITEMS) {
    return null;
  }
  const totalCount = obj.totalCount === undefined ? obj.completedItems.length : obj.totalCount;
  if (!isFiniteNonNegative(totalCount) || !Number.isInteger(totalCount)) {
    return null;
  }

  const validatedItems: CheckpointItemRecord[] = [];
  for (const entry of obj.completedItems) {
    const valid = validateCheckpointItem(entry);
    if (!valid) {
      return null;
    }
    validatedItems.push(valid);
  }

  return {
    jobId: expectedJobId,
    createdAt,
    updatedAt: obj.updatedAt,
    downloaded: Boolean(obj.downloaded),
    totalCount,
    completedItems: validatedItems,
  };
}

function getDefaultLockProvider(): LockProvider | null {
  const nav = globalThis.navigator as (Navigator & { locks?: LockProvider }) | undefined;
  if (!nav?.locks || typeof nav.locks.request !== 'function') {
    return null;
  }
  return nav.locks;
}

/**
 * Atomically acquires an exclusive lock with `{ ifAvailable: true }` for a single job
 * operation, returning `false` without blocking when another tab holds `bg_job_<jobId>`.
 */
async function withExclusiveJobLockIfAvailable(
  jobId: string,
  provider: LockProvider | null | undefined,
  fn: () => Promise<void>,
): Promise<boolean> {
  const locks = provider === undefined ? getDefaultLockProvider() : provider;
  if (!locks) {
    await fn();
    return true;
  }

  let acquired = false;
  await locks.request(
    jobLockName(jobId),
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return;
      acquired = true;
      await fn();
    },
  );
  return acquired;
}

/**
 * Acquires an exclusive Web Lock (`bg_job_<jobId>`) held for the entire lifetime of an active
 * batch job, protecting its OPFS workspace from garbage collection in other open tabs.
 */
export async function acquireJobLock(
  jobId: string,
  provider?: LockProvider | null,
): Promise<ActiveJobLock> {
  assertValidOpfsId(jobId, 'jobId');
  const lockName = jobLockName(jobId);
  const locks = provider === undefined ? getDefaultLockProvider() : provider;

  if (!locks) {
    return {
      jobId,
      lockName,
      release: async () => {},
    };
  }

  let releaseHold: (() => void) | null = null;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });

  let acquiredResolve: (() => void) | null = null;
  const acquiredPromise = new Promise<void>((resolve) => {
    acquiredResolve = resolve;
  });

  const lockLifecycle = locks
    .request(lockName, { mode: 'exclusive' }, async () => {
      acquiredResolve?.();
      await holdPromise;
    })
    .catch((err) => {
      console.warn(`[opfsSession][lock:${jobId}]`, err);
      acquiredResolve?.();
    });

  await acquiredPromise;

  let released = false;
  return {
    jobId,
    lockName,
    release: async () => {
      if (!released) {
        released = true;
        releaseHold?.();
      }
      await lockLifecycle;
    },
  };
}

export async function queryLockedJobIds(provider?: LockProvider | null): Promise<Set<string>> {
  const locks = provider === undefined ? getDefaultLockProvider() : provider;
  const heldIds = new Set<string>();
  if (!locks || typeof locks.query !== 'function') {
    return heldIds;
  }

  try {
    const snapshot = await locks.query();
    for (const entry of snapshot.held ?? []) {
      const name = entry.name ?? '';
      if (name.startsWith(JOB_LOCK_PREFIX)) {
        heldIds.add(name.slice(JOB_LOCK_PREFIX.length));
      }
    }
  } catch (err) {
    console.warn('[opfsSession][locks-query]', err);
  }
  return heldIds;
}

export type WorkerOpfsWriter = (params: {
  path: string[];
  data: ArrayBuffer;
  offset?: number;
  truncate?: boolean;
}) => Promise<{ ok: boolean; quotaExceeded: boolean }>;

export interface BrowserBatchOpfsAdapterOptions {
  /** Worker-backed OPFS writer (`SyncAccessHandle`) for browsers without Main-Thread `createWritable()` (Safari). */
  workerWriteOpfs?: WorkerOpfsWriter;
}

export function createBrowserBatchOpfsAdapter(
  options: BrowserBatchOpfsAdapterOptions = {},
): BatchOpfsAdapter {
  async function getBatchRoot(create: boolean): Promise<FileSystemDirectoryHandle | null> {
    try {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        return null;
      }
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(BATCH_ROOT_DIR, { create });
    } catch (err) {
      if (!isNotFoundError(err)) {
        console.warn('[opfsSession][batch-root]', err);
      }
      return null;
    }
  }

  async function getJobDir(
    jobId: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | null> {
    if (!isValidOpfsId(jobId)) {
      console.warn('[opfsSession][invalid-job-id]', jobId);
      return null;
    }
    const batchRoot = await getBatchRoot(create);
    if (!batchRoot) return null;
    try {
      return await batchRoot.getDirectoryHandle(jobId, { create });
    } catch (err) {
      if (!isNotFoundError(err)) {
        console.warn(`[opfsSession][job-dir:${jobId}]`, err);
      }
      return null;
    }
  }

  return {
    async listJobIds(): Promise<string[]> {
      const batchRoot = await getBatchRoot(false);
      if (!batchRoot) return [];
      const ids: string[] = [];
      const iterable = batchRoot as FileSystemDirectoryHandle & {
        entries?: () => AsyncIterable<[string, FileSystemHandle]>;
      };
      if (typeof iterable.entries !== 'function') {
        return ids;
      }
      try {
        for await (const [name, handle] of iterable.entries()) {
          if (handle.kind === 'directory' && isValidOpfsId(name)) {
            ids.push(name);
          }
        }
      } catch (err) {
        console.warn('[opfsSession][list-jobs]', err);
      }
      return ids;
    },

    async readCheckpoint(jobId: string): Promise<JobCheckpoint | null> {
      if (!isValidOpfsId(jobId)) return null;
      const dir = await getJobDir(jobId, false);
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(CHECKPOINT_FILENAME);
        const file = await handle.getFile();
        if (file.size > MAX_CHECKPOINT_BYTES) {
          console.warn(
            `[opfsSession][read-checkpoint:${jobId}] Checkpoint exceeds ${MAX_CHECKPOINT_BYTES} bytes (${file.size})`,
          );
          return null;
        }
        const text = await file.text();
        const parsed: unknown = JSON.parse(text);
        return validateJobCheckpoint(parsed, jobId);
      } catch (err) {
        if (!isNotFoundError(err)) {
          console.warn(`[opfsSession][read-checkpoint:${jobId}]`, err);
        }
        return null;
      }
    },

    async writeCheckpoint(jobId: string, checkpoint: JobCheckpoint): Promise<boolean> {
      if (!isValidOpfsId(jobId)) return false;
      const dir = await getJobDir(jobId, true);
      if (!dir) return false;
      const serialized = JSON.stringify(checkpoint);
      try {
        const handle = await dir.getFileHandle(CHECKPOINT_FILENAME, { create: true });
        if (typeof handle.createWritable === 'function') {
          const writable = await handle.createWritable();
          let committed = false;
          try {
            await writable.write(serialized);
            await writable.close();
            committed = true;
          } finally {
            if (!committed) {
              await writable.abort().catch((abortErr) => {
                console.warn(`[opfsSession][write-checkpoint-abort:${jobId}]`, abortErr);
              });
            }
          }
          return true;
        }
        if (options.workerWriteOpfs) {
          const bytes = new TextEncoder().encode(serialized);
          const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
          copy.set(bytes);
          const res = await options.workerWriteOpfs({
            path: [BATCH_ROOT_DIR, jobId, CHECKPOINT_FILENAME],
            data: copy.buffer,
            offset: 0,
            truncate: true,
          });
          return res.ok;
        }
        return false;
      } catch (err) {
        console.warn(`[opfsSession][write-checkpoint:${jobId}]`, err);
        return false;
      }
    },

    async hasBasePng(jobId: string, itemId: string): Promise<boolean> {
      if (!isValidOpfsId(jobId) || !isValidOpfsId(itemId)) return false;
      const dir = await getJobDir(jobId, false);
      if (!dir) return false;
      try {
        const handle = await dir.getFileHandle(`${itemId}.base.png`);
        const file = await handle.getFile();
        return file.size > 0;
      } catch (err) {
        if (!isNotFoundError(err)) {
          console.warn(`[opfsSession][has-base-png:${jobId}/${itemId}]`, err);
        }
        return false;
      }
    },

    async deleteJobDir(jobId: string): Promise<void> {
      if (!isValidOpfsId(jobId)) {
        console.warn('[opfsSession][delete-job:invalid-id]', jobId);
        return;
      }
      const batchRoot = await getBatchRoot(false);
      if (!batchRoot) return;
      try {
        await batchRoot.removeEntry(jobId, { recursive: true });
      } catch (err) {
        if (!isNotFoundError(err)) {
          console.warn(`[opfsSession][delete-job:${jobId}]`, err);
        }
      }
    },

    async readExportZipFile(jobId: string): Promise<File | null> {
      if (!isValidOpfsId(jobId)) return null;
      const dir = await getJobDir(jobId, false);
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(EXPORT_ZIP_FILENAME);
        return await handle.getFile();
      } catch (err) {
        if (!isNotFoundError(err)) {
          console.warn(`[opfsSession][read-export-zip:${jobId}]`, err);
        }
        return null;
      }
    },

    async deleteExportZipFile(jobId: string): Promise<void> {
      if (!isValidOpfsId(jobId)) return;
      const dir = await getJobDir(jobId, false);
      if (!dir) return;
      try {
        await dir.removeEntry(EXPORT_ZIP_FILENAME);
      } catch (err) {
        if (!isNotFoundError(err)) {
          console.warn(`[opfsSession][delete-export-zip:${jobId}]`, err);
        }
      }
    },
  };
}

/**
 * Multi-tab safe OPFS startup scan & garbage collector:
 * - Atomically acquires an exclusive `{ ifAvailable: true }` lock per job before inspect/delete
 *   so an active tab's OPFS workspace can never be wiped mid-startup (closes TOCTOU race).
 * - Purges directories that are already downloaded, empty, corrupted, or older than 2 hours.
 * - Surfaces interrupted jobs (< 2 hours old with >= 1 completed `.base.png`) for RecoveryBanner.
 */
export async function scanAndCleanBatchSessions(options?: {
  storage?: BatchOpfsAdapter;
  lockProvider?: LockProvider | null;
  excludeJobId?: string;
  now?: number;
}): Promise<SessionScanResult> {
  const storage = options?.storage ?? createBrowserBatchOpfsAdapter();
  const now = options?.now ?? Date.now();
  const preLockedJobIds = await queryLockedJobIds(options?.lockProvider);
  if (options?.excludeJobId) {
    preLockedJobIds.add(options.excludeJobId);
  }

  const jobIds = await storage.listJobIds();
  const recoverable: RecoverableBatchSession[] = [];
  const purgedJobIds: string[] = [];
  const skippedLockedJobIds: string[] = [];

  for (const jobId of jobIds) {
    if (!isValidOpfsId(jobId)) {
      console.warn('[opfsSession][scan:invalid-job-id]', jobId);
      continue;
    }
    if (preLockedJobIds.has(jobId)) {
      skippedLockedJobIds.push(jobId);
      continue;
    }

    try {
      const acquired = await withExclusiveJobLockIfAvailable(
        jobId,
        options?.lockProvider,
        async () => {
          const rawCheckpoint = await storage.readCheckpoint(jobId);
          const checkpoint = rawCheckpoint ? validateJobCheckpoint(rawCheckpoint, jobId) : null;
          const isExpired = !checkpoint || now - checkpoint.updatedAt > RECOVERY_WINDOW_MS;

          if (
            !checkpoint ||
            checkpoint.downloaded ||
            isExpired ||
            checkpoint.completedItems.length === 0
          ) {
            await storage.deleteJobDir(jobId);
            purgedJobIds.push(jobId);
            return;
          }

          // Filter to items whose `.base.png` actually exists on disk
          const existingItems: CheckpointItemRecord[] = [];
          for (const item of checkpoint.completedItems) {
            if (await storage.hasBasePng(jobId, item.itemId)) {
              existingItems.push(item);
            }
          }

          if (existingItems.length === 0) {
            await storage.deleteJobDir(jobId);
            purgedJobIds.push(jobId);
            return;
          }

          recoverable.push({
            jobId,
            createdAt: checkpoint.createdAt,
            updatedAt: checkpoint.updatedAt,
            totalCount: checkpoint.totalCount,
            completedItems: existingItems,
          });
        },
      );

      if (!acquired) {
        skippedLockedJobIds.push(jobId);
      }
    } catch (err) {
      console.warn(`[opfsSession][scan-job:${jobId}]`, err);
    }
  }

  recoverable.sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    recoverable,
    purgedJobIds,
    skippedLockedJobIds,
  };
}

export async function markJobDownloaded(jobId: string, storage?: BatchOpfsAdapter): Promise<void> {
  if (!isValidOpfsId(jobId)) return;
  const adapter = storage ?? createBrowserBatchOpfsAdapter();
  const existing = await adapter.readCheckpoint(jobId);
  if (!existing) return;
  await adapter.writeCheckpoint(jobId, {
    ...existing,
    downloaded: true,
    updatedAt: Date.now(),
  });
}

export async function purgeJobSession(
  jobId: string,
  options?: { storage?: BatchOpfsAdapter; lockProvider?: LockProvider | null },
): Promise<boolean> {
  if (!isValidOpfsId(jobId)) {
    return false;
  }
  const locked = await queryLockedJobIds(options?.lockProvider);
  if (locked.has(jobId)) {
    return false;
  }
  const adapter = options?.storage ?? createBrowserBatchOpfsAdapter();
  return withExclusiveJobLockIfAvailable(jobId, options?.lockProvider, async () => {
    await adapter.deleteJobDir(jobId);
  });
}

/**
 * Requests persistent browser storage (`navigator.storage.persist()`) so OPFS cached models
 * and in-progress batch outputs are protected from best-effort eviction when supported.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    const storage = globalThis.navigator?.storage;
    if (!storage || typeof storage.persist !== 'function') {
      return false;
    }
    if (typeof storage.persisted === 'function' && (await storage.persisted())) {
      return true;
    }
    return await storage.persist();
  } catch (err) {
    console.warn('[opfsSession][storage-persist]', err);
    return false;
  }
}
