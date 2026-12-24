import { describe, expect, it, vi } from 'vitest';
import { BatchOrchestrator } from './batchOrchestrator';
import { InferenceWorkerError } from './inferenceBridge';
import type { BatchOpfsAdapter, LockProvider } from './opfsSession';
import type { JobCheckpoint } from './types';
import { DEFAULT_TRANSPARENT_PNG_PRESET } from './zipExporter';

function makeLocks(): LockProvider {
  const held = new Set<string>();
  return {
    async request(name, _opts, cb) {
      held.add(name);
      try {
        await cb({ name });
      } finally {
        held.delete(name);
      }
    },
    async query() {
      return { held: Array.from(held).map((name) => ({ name })) };
    },
  };
}

function makeMemoryOpfs(): { adapter: BatchOpfsAdapter; checkpoints: JobCheckpoint[] } {
  const checkpoints: JobCheckpoint[] = [];
  const adapter: BatchOpfsAdapter = {
    listJobIds: async () => [],
    readCheckpoint: async () => checkpoints[checkpoints.length - 1] ?? null,
    writeCheckpoint: async (_jobId, cp) => {
      checkpoints.push(cp);
      return true;
    },
    hasBasePng: async () => true,
    deleteJobDir: async () => {},
    readExportZipFile: async () =>
      new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], 'export.zip', {
        type: 'application/zip',
      }),
    deleteExportZipFile: async () => {},
  };
  return { adapter, checkpoints };
}

function makeFile(name: string): File {
  return new File([new Uint8Array([1, 2, 3, 4])], name, { type: 'image/png' });
}

describe('BatchOrchestrator', () => {
  it('processes files sequentially, isolates per-item errors, and updates document.title', async () => {
    const titles: string[] = [];
    const { adapter, checkpoints } = makeMemoryOpfs();
    let thumbIdx = 0;

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId, file }) => {
        if (file.name.endsWith('.svg')) {
          throw new InferenceWorkerError('UNSUPPORTED_SVG');
        }
        return {
          itemId,
          originalWidth: 640,
          originalHeight: 480,
          width: 640,
          height: 480,
          maskWidth: 320,
          maskHeight: 320,
          maskBuffer: new Float32Array(4).buffer,
          warnings: [],
          pass2Applied: false,
          pass2IoU: null,
          hadExistingAlpha: false,
          elapsedMs: 120,
          activeProvider: 'webgpu' as const,
          fallbackTriggered: false,
        };
      }),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId, saveToOpfs }) => ({
        itemId,
        jobId,
        width: 640,
        height: 480,
        bbox: { x: 10, y: 10, width: 200, height: 200 },
        thumbWidth: 300,
        thumbHeight: 225,
        thumbPngBuffer: new Uint8Array([137, 80, 78, 71]).buffer,
        basePngBytes: 12000,
        maskLz4Bytes: 1200,
        specklesRemoved: 0,
        savedToOpfs: saveToOpfs,
        basePngBuffer: saveToOpfs ? undefined : new Uint8Array([137, 80, 78, 71]).buffer,
        elapsedMs: 45,
      })),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => `blob:thumb-${++thumbIdx}`,
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: (title) => titles.push(title),
      getBaseDocumentTitle: () => 'Batch Background Remover',
    });

    await orchestrator.enqueueFiles([
      makeFile('ok1.png'),
      makeFile('bad.svg'),
      makeFile('ok2.png'),
    ]);

    const snap = orchestrator.getSnapshot();
    expect(snap.status).toBe('done');
    expect(snap.completedCount).toBe(2);
    expect(snap.failedCount).toBe(1);
    expect(snap.items[1]?.status).toBe('error');
    expect(snap.items[1]?.errorCode).toBe('UNSUPPORTED_SVG');
    expect(snap.items[0]?.status).toBe('done');
    expect(snap.items[2]?.status).toBe('done');
    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(titles.some((t) => t.startsWith('[1/3]'))).toBe(true);
    expect(titles[titles.length - 1]).toBe('Batch Background Remover');

    orchestrator.dispose();
  });

  it('auto-pauses every 10 images in Incognito mode, flushes RAM buffers, retains File refs and resumes', async () => {
    const downloads: string[] = [];
    const { adapter } = makeMemoryOpfs();
    let thumbIdx = 0;

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId }) => ({
        itemId,
        originalWidth: 500,
        originalHeight: 500,
        width: 500,
        height: 500,
        maskWidth: 320,
        maskHeight: 320,
        maskBuffer: new Float32Array(4).buffer,
        warnings: [],
        pass2Applied: false,
        pass2IoU: null,
        hadExistingAlpha: false,
        elapsedMs: 30,
        activeProvider: 'wasm' as const,
        fallbackTriggered: false,
      })),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => ({
        itemId,
        jobId,
        width: 500,
        height: 500,
        bbox: { x: 0, y: 0, width: 500, height: 500 },
        thumbWidth: 300,
        thumbHeight: 300,
        thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
        basePngBytes: 1000,
        maskLz4Bytes: 100,
        specklesRemoved: 0,
        savedToOpfs: false,
        basePngBuffer: new Uint8Array([137, 80, 78, 71]).buffer,
        elapsedMs: 15,
      })),
      exportItem: vi.fn(async ({ itemId }) => ({
        itemId,
        format: 'png' as const,
        outputBuffer: new Uint8Array([137, 80, 78, 71]).buffer,
        elapsedMs: 5,
      })),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => `blob:thumb-${++thumbIdx}`,
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
      downloadFn: (_blob, filename) => downloads.push(filename),
    });

    orchestrator.configureFromCapabilities(
      {
        tier: 'tier3_cpu_fallback',
        hasWebGpu: false,
        hasShaderF16: false,
        maxStorageBufferBindingSize: 0,
        maxTextureDimension2D: 0,
        isMobile: false,
        crossOriginIsolated: true,
        hardwareConcurrency: 4,
        opfsSupported: false,
        storageAvailableBytes: 50_000_000,
        isLowQuotaIncognito: true,
        maxLongEdgePx: 4096,
        recommendedBatchSize: 10,
        incognitoChunkSize: 10,
        defaultModel: 'cpu-fallback',
        preferredProvider: 'wasm',
      },
      { enablePass2: false, preserveExistingAlpha: true },
    );

    const files = Array.from({ length: 12 }, (_, idx) => makeFile(`img_${idx + 1}.png`));
    await orchestrator.enqueueFiles(files);

    // Must auto-pause at 10 completed images with 2 still queued
    const pausedSnap = orchestrator.getSnapshot();
    expect(pausedSnap.status).toBe('paused_incognito_chunk');
    expect(pausedSnap.completedCount).toBe(10);
    expect(pausedSnap.queuedCount).toBe(2);
    expect(pausedSnap.pendingIncognitoChunkCount).toBe(10);
    const firstId = pausedSnap.items[0]?.itemId ?? '';
    expect(orchestrator.getInMemoryBasePng(firstId)).toBeDefined();

    // User clicks "Download 10 images & Continue"
    const chunkOutcome = await orchestrator.downloadIncognitoChunkAndContinue(
      DEFAULT_TRANSPARENT_PNG_PRESET,
    );
    expect(chunkOutcome?.fileCount).toBe(10);
    expect(downloads[0]).toContain('part-1');

    // First 10 RAM buffers flushed, thumbnails + original File refs retained, remaining 2 finished!
    const doneSnap = orchestrator.getSnapshot();
    expect(doneSnap.status).toBe('done');
    expect(doneSnap.completedCount).toBe(12);
    expect(doneSnap.items[0]?.chunkFlushed).toBe(true);
    expect(doneSnap.items[0]?.thumbUrl).toBeTruthy();
    expect(orchestrator.getInMemoryBasePng(firstId)).toBeUndefined();
    expect(orchestrator.getSourceFile(firstId)?.name).toBe('img_1.png');

    // Re-downloading flushed item #1 regenerates transparently from original retained File ref
    const reExport = await orchestrator.exportSingleItem(firstId, DEFAULT_TRANSPARENT_PNG_PRESET);
    expect(reExport.mode).toBe('single');
    expect(reExport.downloadFilename).toBe('img_1.png');

    orchestrator.dispose();
  });

  it('freezes batch on WebGPU device.lost and resumes cleanly after reinitialization', async () => {
    let triggerDeviceLost: (() => void) | null = null;
    let callCount = 0;
    const { adapter } = makeMemoryOpfs();

    const inferenceBridge = {
      setOnDeviceLost: (cb: (() => void) | null) => {
        triggerDeviceLost = cb;
      },
      segmentImage: vi.fn(async ({ itemId }) => {
        callCount += 1;
        if (callCount === 2) {
          triggerDeviceLost?.();
          throw new InferenceWorkerError('WEBGPU_DEVICE_LOST');
        }
        return {
          itemId,
          originalWidth: 400,
          originalHeight: 400,
          width: 400,
          height: 400,
          maskWidth: 320,
          maskHeight: 320,
          maskBuffer: new Float32Array(4).buffer,
          warnings: [],
          pass2Applied: false,
          pass2IoU: null,
          hadExistingAlpha: false,
          elapsedMs: 50,
          activeProvider: 'webgpu' as const,
          fallbackTriggered: false,
        };
      }),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => ({
        itemId,
        jobId,
        width: 400,
        height: 400,
        bbox: { x: 0, y: 0, width: 400, height: 400 },
        thumbWidth: 300,
        thumbHeight: 300,
        thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
        basePngBytes: 1000,
        maskLz4Bytes: 100,
        specklesRemoved: 0,
        savedToOpfs: true,
        elapsedMs: 15,
      })),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => 'blob:thumb',
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    await orchestrator.enqueueFiles([makeFile('1.png'), makeFile('2.png'), makeFile('3.png')]);
    const lostSnap = orchestrator.getSnapshot();
    expect(lostSnap.status).toBe('paused_device_lost');
    expect(lostSnap.deviceLost).toBe(true);
    expect(lostSnap.completedCount).toBe(1);
    expect(lostSnap.queuedCount).toBe(2);

    const recovered = await orchestrator.recoverFromDeviceLost(async () => true);
    expect(recovered).toBe(true);
    const doneSnap = orchestrator.getSnapshot();
    expect(doneSnap.status).toBe('done');
    expect(doneSnap.completedCount).toBe(3);

    orchestrator.dispose();
  });

  it('prepares items for editing and applies brush commits (revoking old thumb, clearing mask warnings, updating checkpoint)', async () => {
    const { adapter, checkpoints } = makeMemoryOpfs();
    let thumbIdx = 0;
    const revokedUrls: string[] = [];

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId }) => ({
        itemId,
        originalWidth: 800,
        originalHeight: 600,
        width: 800,
        height: 600,
        maskWidth: 320,
        maskHeight: 320,
        maskBuffer: new Float32Array(4).buffer,
        warnings: ['EMPTY_MASK_WARNING' as const],
        pass2Applied: false,
        pass2IoU: null,
        hadExistingAlpha: false,
        elapsedMs: 40,
        activeProvider: 'webgpu' as const,
        fallbackTriggered: false,
      })),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId, saveToOpfs }) => ({
        itemId,
        jobId,
        width: 800,
        height: 600,
        bbox: { x: 20, y: 20, width: 100, height: 100 },
        thumbWidth: 300,
        thumbHeight: 225,
        thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
        basePngBytes: 15000,
        maskLz4Bytes: 1800,
        specklesRemoved: 0,
        savedToOpfs: saveToOpfs,
        basePngBuffer: saveToOpfs ? undefined : new Uint8Array([137, 80, 78, 71]).buffer,
        maskLz4Buffer: saveToOpfs ? undefined : new Uint8Array([4, 3, 2, 1]).buffer,
        elapsedMs: 25,
      })),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => `blob:thumb-${++thumbIdx}`,
      revokeThumbUrl: (url) => revokedUrls.push(url),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    await orchestrator.enqueueFiles([makeFile('product.jpg')]);
    const initialSnap = orchestrator.getSnapshot();
    const item = initialSnap.items[0];
    expect(item).toBeDefined();
    if (!item) throw new Error('Expected item');
    expect(item.warnings).toContain('EMPTY_MASK_WARNING');
    const oldThumbUrl = item.thumbUrl;

    const prepared = await orchestrator.prepareItemForEditing(item.itemId);
    expect(prepared.file.name).toBe('product.jpg');
    expect(prepared.basePngBuffer).toBeUndefined();

    const cpCountBefore = checkpoints.length;
    await orchestrator.applyBrushCommit(item.itemId, {
      itemId: item.itemId,
      jobId: initialSnap.jobId,
      width: 800,
      height: 600,
      bbox: { x: 10, y: 15, width: 420, height: 310 },
      thumbWidth: 300,
      thumbHeight: 225,
      thumbPngBuffer: new Uint8Array([9, 8, 7]).buffer,
      basePngBytes: 19000,
      maskLz4Bytes: 2100,
      specklesRemoved: 0,
      savedToOpfs: true,
      elapsedMs: 18,
    });

    const updated = orchestrator.getSnapshot().items[0];
    expect(updated?.bbox).toEqual({ x: 10, y: 15, width: 420, height: 310 });
    expect(updated?.warnings).not.toContain('EMPTY_MASK_WARNING');
    expect(updated?.thumbUrl).toBe('blob:thumb-2');
    expect(revokedUrls).toContain(oldThumbUrl);
    expect(checkpoints.length).toBeGreaterThan(cpCountBefore);
    expect(checkpoints[checkpoints.length - 1]?.completedItems[0]?.bbox).toEqual({
      x: 10,
      y: 15,
      width: 420,
      height: 310,
    });

    // Instant 1-click Solid / Graphic BG reprocess re-uses cached coarse AI mask (0 AI re-runs!) and updates mattingMode
    const segCallsBefore = inferenceBridge.segmentImage.mock.calls.length;
    const reprocessed = await orchestrator.reprocessItem(item.itemId, {
      mode: 'solid_graphic',
      solidTolerance: 1.7,
      removeInteriorHoles: true,
    });
    expect(reprocessed?.mattingMode).toBe('solid_graphic');
    expect(reprocessed?.aiElapsedMs).toBe(0);
    expect(inferenceBridge.segmentImage.mock.calls.length).toBe(segCallsBefore);
    expect(opticalBridge.processMatte).toHaveBeenLastCalledWith(
      expect.objectContaining({
        itemId: item.itemId,
        mattingMode: 'solid_graphic',
        solidTolerance: 1.7,
        removeInteriorHoles: true,
      }),
    );
    expect(revokedUrls).toContain('blob:thumb-2');

    orchestrator.dispose();
  });

  it('re-initializes model automatically after inference worker crash/recycle so subsequent items succeed', async () => {
    const { adapter } = makeMemoryOpfs();
    let initializedModel: 'birefnet-lite' | null = null;
    let segCalls = 0;

    const ensureModelReady = vi.fn(async () => {
      initializedModel = 'birefnet-lite';
      return true;
    });

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      getInitializedModelId: () => initializedModel,
      segmentImage: vi.fn(async ({ itemId }) => {
        segCalls += 1;
        if (segCalls === 1) {
          // Simulate worker crash & recycle clearing initializedModel
          initializedModel = null;
          throw new InferenceWorkerError('INFERENCE_FAILED');
        }
        if (!initializedModel) {
          throw new InferenceWorkerError('INFERENCE_FAILED');
        }
        return {
          itemId,
          originalWidth: 400,
          originalHeight: 400,
          width: 400,
          height: 400,
          maskWidth: 320,
          maskHeight: 320,
          maskBuffer: new Float32Array(4).buffer,
          warnings: [],
          pass2Applied: false,
          pass2IoU: null,
          hadExistingAlpha: false,
          elapsedMs: 25,
          activeProvider: 'webgpu' as const,
          fallbackTriggered: false,
        };
      }),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => ({
        itemId,
        jobId,
        width: 400,
        height: 400,
        bbox: { x: 0, y: 0, width: 400, height: 400 },
        thumbWidth: 300,
        thumbHeight: 300,
        thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
        basePngBytes: 1000,
        maskLz4Bytes: 100,
        specklesRemoved: 0,
        savedToOpfs: true,
        elapsedMs: 10,
      })),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady,
      createThumbUrl: () => 'blob:thumb',
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    await orchestrator.enqueueFiles([makeFile('crashes.png'), makeFile('recovers.png')]);

    const snap = orchestrator.getSnapshot();
    expect(snap.status).toBe('done');
    expect(snap.failedCount).toBe(1);
    expect(snap.completedCount).toBe(1);
    expect(snap.items[0]?.status).toBe('error');
    expect(snap.items[1]?.status).toBe('done');
    // ensureModelReady called initially AND again before item 2 after worker recycle
    expect(ensureModelReady).toHaveBeenCalledTimes(2);
    orchestrator.dispose();
  });

  it('deletes old OPFS job directory on clearBatch even after mid-batch QuotaExceededError and only flushes RAM items on mixed export', async () => {
    const deletedJobs: string[] = [];
    const { adapter } = makeMemoryOpfs();
    adapter.deleteJobDir = async (jobId) => {
      deletedJobs.push(jobId);
    };

    let matteCount = 0;
    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId }) => ({
        itemId,
        originalWidth: 400,
        originalHeight: 400,
        width: 400,
        height: 400,
        maskWidth: 320,
        maskHeight: 320,
        maskBuffer: new Float32Array(4).buffer,
        warnings: [],
        pass2Applied: false,
        pass2IoU: null,
        hadExistingAlpha: false,
        elapsedMs: 10,
        activeProvider: 'webgpu' as const,
        fallbackTriggered: false,
      })),
    };

    const buildZip = vi.fn(async (req) => ({
      jobId: req.jobId,
      zipFilename: 'export.zip',
      zipBytes: 64,
      fileCount: req.entries.length,
      elapsedMs: 5,
    }));
    const exportItem = vi.fn(async ({ itemId }) => ({
      itemId,
      format: 'png' as const,
      outputBuffer: new Uint8Array([1, 2, 3, 4]).buffer,
      elapsedMs: 2,
    }));

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => {
        matteCount += 1;
        const hitQuota = matteCount >= 3;
        return {
          itemId,
          jobId,
          width: 400,
          height: 400,
          bbox: { x: 0, y: 0, width: 400, height: 400 },
          thumbWidth: 300,
          thumbHeight: 300,
          thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
          basePngBytes: 1000,
          maskLz4Bytes: 100,
          specklesRemoved: 0,
          savedToOpfs: !hitQuota,
          quotaExceeded: hitQuota,
          basePngBuffer: hitQuota ? new Uint8Array([9, 8, 7]).buffer : undefined,
          elapsedMs: 10,
        };
      }),
      exportItem,
      buildZip,
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => 'blob:thumb',
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
      downloadFn: vi.fn(),
    });

    await orchestrator.enqueueFiles([
      makeFile('opfs1.png'),
      makeFile('opfs2.png'),
      makeFile('ram1.png'),
      makeFile('ram2.png'),
    ]);

    const snapBeforeExport = orchestrator.getSnapshot();
    const oldJobId = snapBeforeExport.jobId;
    expect(snapBeforeExport.isBoundedMemoryMode).toBe(true);
    expect(snapBeforeExport.quotaExceededMidBatch).toBe(true);

    await orchestrator.exportCompleted(DEFAULT_TRANSPARENT_PNG_PRESET);
    // OPFS items exported via disk buildZip, NOT RAM exportItem
    expect(buildZip).toHaveBeenCalledTimes(1);
    expect(exportItem).toHaveBeenCalledTimes(2);
    const snapAfterExport = orchestrator.getSnapshot();
    expect(snapAfterExport.items[0]?.chunkFlushed).toBe(false);
    expect(snapAfterExport.items[1]?.chunkFlushed).toBe(false);
    expect(snapAfterExport.items[2]?.chunkFlushed).toBe(true);
    expect(snapAfterExport.items[3]?.chunkFlushed).toBe(true);

    // clearBatch() MUST delete oldJobId from OPFS even though isBoundedMemoryMode === true
    await orchestrator.clearBatch();
    expect(deletedJobs).toContain(oldJobId);
    orchestrator.dispose();
  });

  it('discards stale completions on mid-run clearBatch() and prevents concurrent startOrResume() re-entry', async () => {
    const { adapter } = makeMemoryOpfs();
    let resolveFirstSeg: () => void = () => {};
    let notifyFirstSegStarted: () => void = () => {};
    const firstSegStarted = new Promise<void>((r) => {
      notifyFirstSegStarted = r;
    });
    const createdThumbs: string[] = [];
    const revokedThumbs: string[] = [];

    let ensureModelCalls = 0;
    let resolveModelReady: () => void = () => {};
    let notifyModelReadyStarted: () => void = () => {};
    const modelReadyStarted = new Promise<void>((r) => {
      notifyModelReadyStarted = r;
    });
    const ensureModelReady = vi.fn(async () => {
      ensureModelCalls += 1;
      if (ensureModelCalls === 1) {
        notifyModelReadyStarted();
        await new Promise<void>((r) => {
          resolveModelReady = r;
        });
      }
      return true;
    });

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId, file }) => {
        if (file.name === 'stale.png') {
          notifyFirstSegStarted();
          await new Promise<void>((r) => {
            resolveFirstSeg = r;
          });
        }
        return {
          itemId,
          originalWidth: 200,
          originalHeight: 200,
          width: 200,
          height: 200,
          maskWidth: 320,
          maskHeight: 320,
          maskBuffer: new Float32Array(4).buffer,
          warnings: [],
          pass2Applied: false,
          pass2IoU: null,
          hadExistingAlpha: false,
          elapsedMs: 10,
          activeProvider: 'webgpu' as const,
          fallbackTriggered: false,
        };
      }),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => ({
        itemId,
        jobId,
        width: 200,
        height: 200,
        bbox: { x: 0, y: 0, width: 200, height: 200 },
        thumbWidth: 200,
        thumbHeight: 200,
        thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
        basePngBytes: 500,
        maskLz4Bytes: 50,
        specklesRemoved: 0,
        savedToOpfs: true,
        elapsedMs: 5,
      })),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady,
      createThumbUrl: () => {
        const u = `blob:t-${createdThumbs.length + 1}`;
        createdThumbs.push(u);
        return u;
      },
      revokeThumbUrl: (u) => revokedThumbs.push(u),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    // Enqueue first file and concurrently call startOrResume() while awaiting ensureModelReady
    const p1 = orchestrator.enqueueFiles([makeFile('stale.png')]);
    const pDup = orchestrator.startOrResume();
    await modelReadyStarted;
    expect(ensureModelCalls).toBe(1); // Starting guard prevented concurrent re-entry

    resolveModelReady();
    await firstSegStarted;

    // Clear batch mid-segmentImage of stale.png, then immediately enqueue fresh.png
    await orchestrator.clearBatch();
    const pFresh = orchestrator.enqueueFiles([makeFile('fresh.png')]);

    // Now release the stale segmentImage promise
    resolveFirstSeg();
    await Promise.all([p1, pDup, pFresh]);
    // Allow microtasks for kicked next generation if needed
    await new Promise((r) => setTimeout(r, 15));

    const snap = orchestrator.getSnapshot();
    expect(snap.status).toBe('done');
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]?.filename).toBe('fresh.png');
    expect(snap.items[0]?.status).toBe('done');
    // Stale item never created a leaked thumbUrl
    expect(createdThumbs).toHaveLength(1);
    expect(revokedThumbs).toHaveLength(0);

    orchestrator.dispose();
  });

  it('handles quotaExceeded fallback cleanly inside reprocessItem() and applyBrushCommit()', async () => {
    const { adapter } = makeMemoryOpfs();
    let call = 0;

    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId }) => ({
        itemId,
        originalWidth: 300,
        originalHeight: 300,
        width: 300,
        height: 300,
        maskWidth: 320,
        maskHeight: 320,
        maskBuffer: new Float32Array(4).buffer,
        warnings: [],
        pass2Applied: false,
        pass2IoU: null,
        hadExistingAlpha: false,
        elapsedMs: 10,
        activeProvider: 'webgpu' as const,
        fallbackTriggered: false,
      })),
    };

    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => {
        call += 1;
        const hitQuota = call >= 2;
        return {
          itemId,
          jobId,
          width: 300,
          height: 300,
          bbox: { x: 0, y: 0, width: 300, height: 300 },
          thumbWidth: 300,
          thumbHeight: 300,
          thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
          basePngBytes: 1000,
          maskLz4Bytes: 100,
          specklesRemoved: 0,
          savedToOpfs: !hitQuota,
          quotaExceeded: hitQuota,
          basePngBuffer: hitQuota ? new Uint8Array([7, 8, 9]).buffer : undefined,
          elapsedMs: 10,
        };
      }),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady: async () => true,
      createThumbUrl: () => 'blob:thumb',
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    await orchestrator.enqueueFiles([makeFile('shot.png')]);
    const itemId = orchestrator.getSnapshot().items[0]?.itemId ?? '';
    expect(orchestrator.getSnapshot().isBoundedMemoryMode).toBe(false);

    // Reprocess hits quota -> switches to bounded memory mode and records QUOTA_EXCEEDED warning
    const updated = await orchestrator.reprocessItem(itemId, {
      mode: 'solid_graphic',
      solidTolerance: 1.35,
      removeInteriorHoles: false,
    });
    expect(updated?.warnings).toContain('QUOTA_EXCEEDED');
    expect(orchestrator.getSnapshot().isBoundedMemoryMode).toBe(true);
    expect(orchestrator.getSnapshot().quotaExceededMidBatch).toBe(true);

    // applyBrushCommit also handles quotaExceeded flag
    await orchestrator.applyBrushCommit(itemId, {
      itemId,
      jobId: orchestrator.getSnapshot().jobId,
      width: 300,
      height: 300,
      bbox: { x: 0, y: 0, width: 250, height: 250 },
      thumbWidth: 300,
      thumbHeight: 300,
      thumbPngBuffer: new Uint8Array([4, 5, 6]).buffer,
      basePngBytes: 900,
      maskLz4Bytes: 90,
      specklesRemoved: 0,
      savedToOpfs: false,
      quotaExceeded: true,
      basePngBuffer: new Uint8Array([1, 1, 1]).buffer,
      elapsedMs: 8,
    });
    expect(orchestrator.getSnapshot().items[0]?.warnings).toContain('QUOTA_EXCEEDED');
    expect(orchestrator.getInMemoryBasePng(itemId)?.byteLength).toBe(3);

    orchestrator.dispose();
  });

  it('tracks exportableCount accurately after quota fallback, handles clearBatch during starting, serializes reprocessItem errors safely, and recovers mid-batch MODEL_NAN_DETECTED', async () => {
    const { adapter } = makeMemoryOpfs();
    let releaseFirstModelLoad: () => void = () => {};
    let notifyFirstModelLoadStarted: () => void = () => {};
    const firstModelLoadStarted = new Promise<void>((r) => {
      notifyFirstModelLoadStarted = r;
    });
    let ensureCalls = 0;
    const ensureOptionsSeen: Array<{ forceWasmFallback?: boolean } | undefined> = [];

    const ensureModelReady = vi.fn(async (opts?: { forceWasmFallback?: boolean }) => {
      ensureCalls += 1;
      ensureOptionsSeen.push(opts);
      if (ensureCalls === 1) {
        notifyFirstModelLoadStarted();
        await new Promise<void>((r) => {
          releaseFirstModelLoad = r;
        });
      }
      return true;
    });

    let segCall = 0;
    const inferenceBridge = {
      setOnDeviceLost: vi.fn(),
      segmentImage: vi.fn(async ({ itemId }) => {
        segCall += 1;
        if (segCall === 2) {
          // Simulate mid-batch WebGPU NaN on image #2
          throw new InferenceWorkerError('MODEL_NAN_DETECTED');
        }
        return {
          itemId,
          originalWidth: 300,
          originalHeight: 300,
          width: 300,
          height: 300,
          maskWidth: 320,
          maskHeight: 320,
          maskBuffer: new Float32Array(4).buffer,
          warnings: [],
          pass2Applied: false,
          pass2IoU: null,
          hadExistingAlpha: false,
          elapsedMs: 10,
          activeProvider: (segCall >= 3 ? 'wasm' : 'webgpu') as 'webgpu' | 'wasm',
          fallbackTriggered: false,
        };
      }),
    };

    let failNextOptical = false;
    const opticalBridge = {
      processMatte: vi.fn(async ({ jobId, itemId }) => {
        if (failNextOptical) {
          failNextOptical = false;
          throw new Error('transient optical failure');
        }
        return {
          itemId,
          jobId,
          width: 300,
          height: 300,
          bbox: { x: 0, y: 0, width: 300, height: 300 },
          thumbWidth: 300,
          thumbHeight: 300,
          thumbPngBuffer: new Uint8Array([1, 2, 3]).buffer,
          basePngBytes: 1000,
          maskLz4Bytes: 100,
          specklesRemoved: 0,
          savedToOpfs: true,
          elapsedMs: 5,
        };
      }),
      exportItem: vi.fn(),
      buildZip: vi.fn(),
    };

    const orchestrator = new BatchOrchestrator({
      inferenceBridge,
      opticalBridge,
      opfsStorage: adapter,
      lockProvider: makeLocks(),
      ensureModelReady,
      createThumbUrl: () => 'blob:thumb',
      revokeThumbUrl: vi.fn(),
      setDocumentTitle: vi.fn(),
      getBaseDocumentTitle: () => 'Test',
    });

    // 1. Trigger clearBatch() WHILE startOrResume() is awaiting ensureModelReady (this.starting === true)
    const pOld = orchestrator.enqueueFiles([makeFile('old.png')]);
    await firstModelLoadStarted;
    await orchestrator.clearBatch();
    const pNew = orchestrator.enqueueFiles([makeFile('new1.png'), makeFile('new2.png')]);
    releaseFirstModelLoad();
    await Promise.all([pOld, pNew]);
    // Wait for auto-kicked generation in startOrResume finally block
    for (let i = 0; i < 20 && orchestrator.getSnapshot().status !== 'done'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const doneSnap = orchestrator.getSnapshot();
    expect(doneSnap.status).toBe('done');
    expect(doneSnap.completedCount).toBe(2);
    expect(doneSnap.exportableCount).toBe(2);
    expect(doneSnap.activeProvider).toBe('wasm');
    // Mid-batch MODEL_NAN_DETECTED triggered forceWasmFallback: true and retried new2.png cleanly!
    expect(ensureOptionsSeen.some((o) => o?.forceWasmFallback === true)).toBe(true);

    // 2. Failing reprocessItem on an already-done OPFS item preserves status='done' and exposes error code
    const firstId = doneSnap.items[0]?.itemId ?? '';
    failNextOptical = true;
    const failedReprocess = await orchestrator.reprocessItem(firstId, {
      mode: 'solid_graphic',
      solidTolerance: 1.35,
      removeInteriorHoles: false,
    });
    expect(failedReprocess).toBeNull();
    expect(orchestrator.getLastReprocessErrorCode()).toBe('OPTICAL_FAILED');
    expect(orchestrator.getSnapshot().items[0]?.status).toBe('done');
    expect(orchestrator.getSnapshot().exportableCount).toBe(2);

    orchestrator.dispose();
  });
});
