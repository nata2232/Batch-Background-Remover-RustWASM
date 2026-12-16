import type { JobCheckpoint, RecoverableBatchSession } from './types';

export const BATCH_ROOT_DIR = 'batch';
export const CHECKPOINT_FILENAME = 'checkpoint.json';
export const EXPORT_ZIP_FILENAME = 'export.zip';
export const JOB_LOCK_PREFIX = 'bg_job_';
export const RECOVERY_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours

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

export function jobLockName(jobId: string): string {
  return `${JOB_LOCK_PREFIX}${jobId}`;
}

export function createJobId(): string {
  const rand = Math.random().toString(16).slice(2, 8);
  return `job_${Date.now()}_${rand}`;
}

function getDefaultLockProvider(): LockProvider | null {
  const nav = globalThis.navigator as (Navigator & { locks?: LockProvider }) | undefined;
  if (!nav?.locks || typeof nav.locks.request !== 'function') {
    return null;
  }
  return nav.locks;
}

/**
 * Acquires an exclusive Web Lock (`bg_job_<jobId>`) held for the entire lifetime of an active
 * batch job, protecting its OPFS workspace from garbage collection in other open tabs.
 */
export async function acquireJobLock(
  jobId: string,
  provider?: LockProvider | null,
): Promise<ActiveJobLock> {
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

export function createBrowserBatchOpfsAdapter(): BatchOpfsAdapter {
  async function getBatchRoot(create: boolean): Promise<FileSystemDirectoryHandle | null> {
    try {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        return null;
      }
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(BATCH_ROOT_DIR, { create });
    } catch {
      return null;
    }
  }

  async function getJobDir(
    jobId: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | null> {
    const batchRoot = await getBatchRoot(create);
    if (!batchRoot) return null;
    try {
      return await batchRoot.getDirectoryHandle(jobId, { create });
    } catch {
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
          if (handle.kind === 'directory') {
            ids.push(name);
          }
        }
      } catch (err) {
        console.warn('[opfsSession][list-jobs]', err);
      }
      return ids;
    },

    async readCheckpoint(jobId: string): Promise<JobCheckpoint | null> {
      const dir = await getJobDir(jobId, false);
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(CHECKPOINT_FILENAME);
        const file = await handle.getFile();
        const text = await file.text();
        const parsed = JSON.parse(text) as Partial<JobCheckpoint>;
        if (
          typeof parsed.jobId !== 'string' ||
          typeof parsed.updatedAt !== 'number' ||
          !Array.isArray(parsed.completedItems)
        ) {
          return null;
        }
        return {
          jobId: parsed.jobId,
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : parsed.updatedAt,
          updatedAt: parsed.updatedAt,
          downloaded: Boolean(parsed.downloaded),
          totalCount:
            typeof parsed.totalCount === 'number'
              ? parsed.totalCount
              : parsed.completedItems.length,
          completedItems: parsed.completedItems,
        };
      } catch {
        return null;
      }
    },

    async writeCheckpoint(jobId: string, checkpoint: JobCheckpoint): Promise<boolean> {
      const dir = await getJobDir(jobId, true);
      if (!dir) return false;
      try {
        const handle = await dir.getFileHandle(CHECKPOINT_FILENAME, { create: true });
        if (typeof handle.createWritable !== 'function') {
          return false;
        }
        const writable = await handle.createWritable();
        try {
          await writable.write(JSON.stringify(checkpoint));
        } finally {
          await writable.close();
        }
        return true;
      } catch (err) {
        console.warn(`[opfsSession][write-checkpoint:${jobId}]`, err);
        return false;
      }
    },

    async hasBasePng(jobId: string, itemId: string): Promise<boolean> {
      const dir = await getJobDir(jobId, false);
      if (!dir) return false;
      try {
        await dir.getFileHandle(`${itemId}.base.png`);
        return true;
      } catch {
        return false;
      }
    },

    async deleteJobDir(jobId: string): Promise<void> {
      const batchRoot = await getBatchRoot(false);
      if (!batchRoot) return;
      try {
        await batchRoot.removeEntry(jobId, { recursive: true });
      } catch (err) {
        console.warn(`[opfsSession][delete-job:${jobId}]`, err);
      }
    },

    async readExportZipFile(jobId: string): Promise<File | null> {
      const dir = await getJobDir(jobId, false);
      if (!dir) return null;
      try {
        const handle = await dir.getFileHandle(EXPORT_ZIP_FILENAME);
        return await handle.getFile();
      } catch {
        return null;
      }
    },

    async deleteExportZipFile(jobId: string): Promise<void> {
      const dir = await getJobDir(jobId, false);
      if (!dir) return;
      try {
        await dir.removeEntry(EXPORT_ZIP_FILENAME);
      } catch {
        // Already absent
      }
    },
  };
}

/**
 * Multi-tab safe OPFS startup scan & garbage collector:
 * - Skips any `/batch/<jobId>` actively locked by another tab (`bg_job_<jobId>`).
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
  const lockedJobIds = await queryLockedJobIds(options?.lockProvider);
  if (options?.excludeJobId) {
    lockedJobIds.add(options.excludeJobId);
  }

  const jobIds = await storage.listJobIds();
  const recoverable: RecoverableBatchSession[] = [];
  const purgedJobIds: string[] = [];
  const skippedLockedJobIds: string[] = [];

  for (const jobId of jobIds) {
    if (lockedJobIds.has(jobId)) {
      skippedLockedJobIds.push(jobId);
      continue;
    }

    const checkpoint = await storage.readCheckpoint(jobId);
    const isExpired = !checkpoint || now - checkpoint.updatedAt > RECOVERY_WINDOW_MS;

    if (
      !checkpoint ||
      checkpoint.downloaded ||
      isExpired ||
      checkpoint.completedItems.length === 0
    ) {
      await storage.deleteJobDir(jobId);
      purgedJobIds.push(jobId);
      continue;
    }

    // Filter to items whose `.base.png` actually exists on disk
    const existingItems = [];
    for (const item of checkpoint.completedItems) {
      if (await storage.hasBasePng(jobId, item.itemId)) {
        existingItems.push(item);
      }
    }

    if (existingItems.length === 0) {
      await storage.deleteJobDir(jobId);
      purgedJobIds.push(jobId);
      continue;
    }

    recoverable.push({
      jobId,
      createdAt: checkpoint.createdAt,
      updatedAt: checkpoint.updatedAt,
      totalCount: checkpoint.totalCount,
      completedItems: existingItems,
    });
  }

  recoverable.sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    recoverable,
    purgedJobIds,
    skippedLockedJobIds,
  };
}

export async function markJobDownloaded(jobId: string, storage?: BatchOpfsAdapter): Promise<void> {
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
  const locked = await queryLockedJobIds(options?.lockProvider);
  if (locked.has(jobId)) {
    return false;
  }
  const adapter = options?.storage ?? createBrowserBatchOpfsAdapter();
  await adapter.deleteJobDir(jobId);
  return true;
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
