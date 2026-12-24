import { describe, expect, it, vi } from 'vitest';
import {
  acquireJobLock,
  type BatchOpfsAdapter,
  createBrowserBatchOpfsAdapter,
  isValidOpfsId,
  jobLockName,
  type LockProvider,
  MAX_CHECKPOINT_ITEMS,
  purgeJobSession,
  RECOVERY_WINDOW_MS,
  scanAndCleanBatchSessions,
  validateJobCheckpoint,
} from './opfsSession';
import type { JobCheckpoint } from './types';

function createMemoryLocks(): LockProvider & { held: Set<string> } {
  const held = new Set<string>();
  return {
    held,
    async request(name, options, callback) {
      if (options.ifAvailable && held.has(name)) {
        await callback(null);
        return;
      }
      held.add(name);
      try {
        await callback({ name });
      } finally {
        held.delete(name);
      }
    },
    async query() {
      return { held: Array.from(held).map((name) => ({ name })) };
    },
  };
}

function createMemoryStorage(
  initial: Record<string, { checkpoint: JobCheckpoint | null; files: string[] }>,
): {
  adapter: BatchOpfsAdapter;
  deleted: string[];
} {
  const map = new Map(Object.entries(initial));
  const deleted: string[] = [];

  const adapter: BatchOpfsAdapter = {
    async listJobIds() {
      return Array.from(map.keys());
    },
    async readCheckpoint(jobId) {
      return map.get(jobId)?.checkpoint ?? null;
    },
    async writeCheckpoint(jobId, checkpoint) {
      const existing = map.get(jobId) ?? { checkpoint: null, files: [] };
      existing.checkpoint = checkpoint;
      map.set(jobId, existing);
      return true;
    },
    async hasBasePng(jobId, itemId) {
      return map.get(jobId)?.files.includes(`${itemId}.base.png`) ?? false;
    },
    async deleteJobDir(jobId) {
      deleted.push(jobId);
      map.delete(jobId);
    },
    async readExportZipFile() {
      return null;
    },
    async deleteExportZipFile() {},
  };

  return { adapter, deleted };
}

function makeItem(itemId: string, filename: string) {
  return {
    itemId,
    filename,
    width: 1000,
    height: 800,
    bbox: { x: 10, y: 10, width: 500, height: 400 },
    basePngBytes: 120_000,
    maskLz4Bytes: 12_000,
    warnings: [],
  };
}

describe('opfsSession', () => {
  it('skips locked multi-tab jobs, purges expired/downloaded jobs, and recovers < 2h interrupted jobs', async () => {
    const now = 1_700_000_000_000;
    const locks = createMemoryLocks();

    // Tab A actively holds lock for job_active_tab
    const activeLock = await acquireJobLock('job_active_tab', locks);
    expect(activeLock.lockName).toBe(jobLockName('job_active_tab'));

    const { adapter, deleted } = createMemoryStorage({
      job_active_tab: {
        checkpoint: {
          jobId: 'job_active_tab',
          createdAt: now - 60_000,
          updatedAt: now - 30_000,
          downloaded: false,
          totalCount: 20,
          completedItems: [makeItem('a1', 'active.png')],
        },
        files: ['a1.base.png'],
      },
      job_recoverable: {
        checkpoint: {
          jobId: 'job_recoverable',
          createdAt: now - 30 * 60_000,
          updatedAt: now - 15 * 60_000,
          downloaded: false,
          totalCount: 10,
          completedItems: [makeItem('r1', 'shirt.jpg'), makeItem('r2', 'missing.jpg')],
        },
        files: ['r1.base.png'],
      },
      job_expired: {
        checkpoint: {
          jobId: 'job_expired',
          createdAt: now - RECOVERY_WINDOW_MS - 120_000,
          updatedAt: now - RECOVERY_WINDOW_MS - 60_000,
          downloaded: false,
          totalCount: 5,
          completedItems: [makeItem('e1', 'old.jpg')],
        },
        files: ['e1.base.png'],
      },
      job_downloaded: {
        checkpoint: {
          jobId: 'job_downloaded',
          createdAt: now - 10_000,
          updatedAt: now - 5_000,
          downloaded: true,
          totalCount: 2,
          completedItems: [makeItem('d1', 'done.jpg')],
        },
        files: ['d1.base.png'],
      },
      job_corrupt: {
        checkpoint: null,
        files: [],
      },
    });

    const scan = await scanAndCleanBatchSessions({
      storage: adapter,
      lockProvider: locks,
      now,
    });

    expect(scan.skippedLockedJobIds).toEqual(['job_active_tab']);
    expect(scan.purgedJobIds.sort()).toEqual(['job_corrupt', 'job_downloaded', 'job_expired']);
    expect(deleted.sort()).toEqual(['job_corrupt', 'job_downloaded', 'job_expired']);
    expect(scan.recoverable).toHaveLength(1);
    expect(scan.recoverable[0]?.jobId).toBe('job_recoverable');
    // Only r1 had an actual .base.png on disk
    expect(scan.recoverable[0]?.completedItems.map((i) => i.itemId)).toEqual(['r1']);

    // Release active tab lock cleanly
    await activeLock.release();
    const afterRelease = await locks.query();
    expect(afterRelease.held ?? []).toHaveLength(0);
  });

  it('closes multi-tab GC TOCTOU race by acquiring per-job exclusive ifAvailable lock', async () => {
    const now = 1_700_000_000_000;
    const locks = createMemoryLocks();
    const { adapter, deleted } = createMemoryStorage({
      job_raced: {
        // Tab A just created directory and has not written checkpoint.json yet
        checkpoint: null,
        files: [],
      },
    });

    // Simulate Tab A acquiring lock AFTER Tab B's initial query() returns but BEFORE listJobIds() completes
    const racedAdapter: BatchOpfsAdapter = {
      ...adapter,
      async listJobIds() {
        locks.held.add(jobLockName('job_raced'));
        return adapter.listJobIds();
      },
    };

    const scan = await scanAndCleanBatchSessions({
      storage: racedAdapter,
      lockProvider: locks,
      now,
    });

    expect(scan.skippedLockedJobIds).toEqual(['job_raced']);
    expect(scan.purgedJobIds).toEqual([]);
    expect(deleted).toEqual([]);

    // purgeJobSession also refuses to delete if lock becomes held after query()
    const racingLocks: LockProvider = {
      async query() {
        // Empty snapshot right before request()
        return { held: [] };
      },
      async request(name, options, cb) {
        if (options.ifAvailable && locks.held.has(name)) {
          await cb(null);
          return;
        }
        await cb({ name });
      },
    };
    const purged = await purgeJobSession('job_raced', {
      storage: adapter,
      lockProvider: racingLocks,
    });
    expect(purged).toBe(false);
    expect(deleted).toEqual([]);
  });

  it('enforces strict OPFS ID allowlist and checkpoint schema validation', async () => {
    expect(isValidOpfsId('job_12345_ab')).toBe(true);
    expect(isValidOpfsId('../escape')).toBe(false);
    expect(isValidOpfsId('job/nested')).toBe(false);
    expect(isValidOpfsId('')).toBe(false);
    expect(isValidOpfsId('a'.repeat(65))).toBe(false);

    const baseValid = {
      jobId: 'job_ok',
      createdAt: 1000,
      updatedAt: 2000,
      downloaded: false,
      totalCount: 1,
      completedItems: [makeItem('item_1', 'shirt.png')],
    };

    expect(validateJobCheckpoint(baseValid, 'job_ok')).not.toBeNull();
    // Mismatched jobId
    expect(validateJobCheckpoint(baseValid, 'job_other')).toBeNull();
    // Non-finite updatedAt (e.g. JSON 1e999 -> Infinity)
    expect(
      validateJobCheckpoint({ ...baseValid, updatedAt: Number.POSITIVE_INFINITY }, 'job_ok'),
    ).toBeNull();
    // Null element inside completedItems
    expect(validateJobCheckpoint({ ...baseValid, completedItems: [null] }, 'job_ok')).toBeNull();
    // Missing bbox / invalid itemId
    expect(
      validateJobCheckpoint(
        { ...baseValid, completedItems: [{ ...makeItem('../bad', 'x.png') }] },
        'job_ok',
      ),
    ).toBeNull();
    // Exceeds MAX_CHECKPOINT_ITEMS
    const tooMany = Array.from({ length: MAX_CHECKPOINT_ITEMS + 1 }, (_, i) =>
      makeItem(`i_${i}`, `f_${i}.png`),
    );
    expect(validateJobCheckpoint({ ...baseValid, completedItems: tooMany }, 'job_ok')).toBeNull();

    // Corrupt checkpoint inside scanAndCleanBatchSessions is purged without crashing GC for valid jobs
    const now = 1_700_000_000_000;
    const { adapter, deleted } = createMemoryStorage({
      job_bad_items: {
        checkpoint: {
          jobId: 'job_bad_items',
          createdAt: now - 10_000,
          updatedAt: Number.POSITIVE_INFINITY,
          downloaded: false,
          totalCount: 1,
          completedItems: [null as unknown as ReturnType<typeof makeItem>],
        },
        files: [],
      },
      job_good: {
        checkpoint: {
          jobId: 'job_good',
          createdAt: now - 10_000,
          updatedAt: now - 5_000,
          downloaded: false,
          totalCount: 1,
          completedItems: [makeItem('g1', 'good.png')],
        },
        files: ['g1.base.png'],
      },
    });
    const scan = await scanAndCleanBatchSessions({ storage: adapter, lockProvider: null, now });
    expect(deleted).toEqual(['job_bad_items']);
    expect(scan.recoverable.map((r) => r.jobId)).toEqual(['job_good']);
  });

  it('rejects 0-byte .base.png in hasBasePng and falls back to workerWriteOpfs when createWritable is absent (Safari)', async () => {
    const writtenViaWorker: Array<{ path: string[]; bytes: number }> = [];
    const origStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');

    const files = new Map<string, Uint8Array>([['empty.base.png', new Uint8Array(0)]]);
    const fakeJobDir = {
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        let bytes = files.get(name);
        if (!bytes) {
          if (!opts?.create) throw new DOMException('NotFoundError', 'NotFoundError');
          bytes = new Uint8Array(0);
          files.set(name, bytes);
        }
        return {
          // Intentionally NO createWritable() — mimics Safari Main Thread
          async getFile() {
            return new File([new Uint8Array(bytes)], name);
          },
        };
      },
    };
    const fakeBatchRoot = {
      async getDirectoryHandle() {
        return fakeJobDir;
      },
    };
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => fakeBatchRoot,
        }),
      },
    });

    try {
      const workerWriteOpfs = vi.fn(
        async ({ path, data }: { path: string[]; data: ArrayBuffer }) => {
          writtenViaWorker.push({ path, bytes: data.byteLength });
          return { ok: true, quotaExceeded: false };
        },
      );
      const adapter = createBrowserBatchOpfsAdapter({ workerWriteOpfs });

      // 0-byte truncated .base.png must return false
      expect(await adapter.hasBasePng('job_safari', 'empty')).toBe(false);
      files.set('valid.base.png', new Uint8Array([137, 80, 78, 71]));
      expect(await adapter.hasBasePng('job_safari', 'valid')).toBe(true);

      // writeCheckpoint routes through workerWriteOpfs on Safari
      const wrote = await adapter.writeCheckpoint('job_safari', {
        jobId: 'job_safari',
        createdAt: 1000,
        updatedAt: 2000,
        downloaded: false,
        totalCount: 1,
        completedItems: [],
      });
      expect(wrote).toBe(true);
      expect(workerWriteOpfs).toHaveBeenCalledTimes(1);
      expect(writtenViaWorker[0]?.path).toEqual(['batch', 'job_safari', 'checkpoint.json']);
      expect((writtenViaWorker[0]?.bytes ?? 0) > 20).toBe(true);
    } finally {
      if (origStorage) {
        Object.defineProperty(navigator, 'storage', origStorage);
      }
    }
  });
});
