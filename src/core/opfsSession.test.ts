import { describe, expect, it } from 'vitest';
import {
  acquireJobLock,
  type BatchOpfsAdapter,
  jobLockName,
  type LockProvider,
  RECOVERY_WINDOW_MS,
  scanAndCleanBatchSessions,
} from './opfsSession';
import type { JobCheckpoint } from './types';

function createMemoryLocks(): LockProvider {
  const held = new Set<string>();
  return {
    async request(name, _options, callback) {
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
});
