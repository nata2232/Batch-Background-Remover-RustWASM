import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpticalWorkerRequest, OpticalWorkerResponse } from '../core/types';
import { DEFAULT_TRANSPARENT_PNG_PRESET } from '../core/zipExporter';

const mockMakeZip = vi.fn();
const mockDecodePngRgba = vi.fn();
const mockProcessOpticalMatte = vi.fn();
const mockExportFromBasePng = vi.fn();
const mockInspectImageBeforeDecode = vi.fn();
const mockBrushFree = vi.fn();

class FakeBrushSession {
  width = () => 4;
  height = () => 4;
  copy_work_rgba = () => new Uint8Array(4 * 4 * 4).fill(255);
  apply_stroke = () => undefined;
  undo = () => undefined;
  can_undo = () => false;
  commit = () => ({
    bbox_x: () => 0,
    bbox_y: () => 0,
    bbox_w: () => 4,
    bbox_h: () => 4,
    thumb_width: () => 4,
    thumb_height: () => 4,
    speckles_removed: () => 0,
    solid_bg_detected: () => false,
    resolved_matting_mode: () => 0,
    auto_reason_code: () => 0,
    take_base_png: () => new Uint8Array([137, 80, 78, 71]),
    take_mask_lz4: () => new Uint8Array([1, 2, 3, 4]),
    take_thumb_png: () => new Uint8Array([137, 80, 78, 71]),
    free: vi.fn(),
  });
  free = mockBrushFree;
}

vi.mock('client-zip', () => ({
  makeZip: (...args: unknown[]) => mockMakeZip(...args),
}));

vi.mock('../../crates/matte-core-wasm/pkg/matte_core_wasm_bg.wasm?url', () => ({
  default: '/mock/matte_core_wasm_bg.wasm',
}));

vi.mock('../../crates/matte-core-wasm/pkg/matte_core_wasm.js', () => ({
  default: vi.fn(async () => ({
    memory: { buffer: new ArrayBuffer(32 * 1024 * 1024) },
  })),
  BrushSession: FakeBrushSession,
  core_version: () => '0.1.0-test',
  simd128_enabled: () => true,
  self_test_encoders: () => 3,
  decode_png_rgba: (...args: unknown[]) => mockDecodePngRgba(...args),
  process_optical_matte: (...args: unknown[]) => mockProcessOpticalMatte(...args),
  export_from_base_png: (...args: unknown[]) => mockExportFromBasePng(...args),
  export_from_base_png_with_print: (...args: unknown[]) => mockExportFromBasePng(...args),
}));

vi.mock('./imageDecoder', () => {
  class MockImageDecodeError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    ImageDecodeError: MockImageDecodeError,
    assertSafeInputDimensions: vi.fn(),
    clampImageDimensions: (w: number, h: number) => ({ width: w, height: h, downscaled: false }),
    decodeHeicViaLazyWasm: vi.fn(),
    inspectImageBeforeDecode: (...args: unknown[]) => mockInspectImageBeforeDecode(...args),
    isPngSignature: (bytes: Uint8Array) =>
      bytes.length >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47,
    pngHasExifChunk: () => false,
  };
});

interface MockOpfsNode {
  kind: 'dir' | 'file';
  children?: Map<string, MockOpfsNode>;
  bytes?: Uint8Array;
  syncClosedCount?: number;
  maxWriteChunk?: number;
}

function createFakeOpfsRoot() {
  const rootNode: MockOpfsNode = { kind: 'dir', children: new Map() };
  const removedEntries: string[] = [];
  const syncCloseSpies: Array<{ path: string; closed: boolean }> = [];

  function wrapDir(node: MockOpfsNode, prefix: string): FileSystemDirectoryHandle {
    return {
      kind: 'directory',
      name: prefix,
      async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
        let child = node.children?.get(name);
        if (!child) {
          if (!opts?.create) throw new DOMException('NotFoundError', 'NotFoundError');
          child = { kind: 'dir', children: new Map() };
          node.children?.set(name, child);
        }
        return wrapDir(child, prefix ? `${prefix}/${name}` : name);
      },
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        let child = node.children?.get(name);
        if (!child) {
          if (!opts?.create) throw new DOMException('NotFoundError', 'NotFoundError');
          child = { kind: 'file', bytes: new Uint8Array(0), syncClosedCount: 0 };
          node.children?.set(name, child);
        }
        const filePath = prefix ? `${prefix}/${name}` : name;
        const fileNode = child;
        return {
          kind: 'file',
          name,
          async getFile() {
            return new File([new Uint8Array(fileNode.bytes ?? new Uint8Array(0))], name);
          },
          async createSyncAccessHandle() {
            const tracker = { path: filePath, closed: false };
            syncCloseSpies.push(tracker);
            return {
              truncate(newSize: number) {
                const prev = fileNode.bytes ?? new Uint8Array(0);
                const next = new Uint8Array(newSize);
                next.set(prev.subarray(0, Math.min(prev.length, newSize)));
                fileNode.bytes = next;
              },
              write(buf: BufferSource, options?: { at?: number }) {
                const view =
                  buf instanceof ArrayBuffer
                    ? new Uint8Array(buf)
                    : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                const at = options?.at ?? 0;
                // Simulate short partial writes (max 3 bytes per call) to prove writeAllSync loops completely
                const toWrite = Math.min(view.byteLength, 3);
                const prev = fileNode.bytes ?? new Uint8Array(0);
                const needed = Math.max(prev.length, at + toWrite);
                const next = new Uint8Array(needed);
                next.set(prev);
                next.set(view.subarray(0, toWrite), at);
                fileNode.bytes = next;
                return toWrite;
              },
              read(buf: BufferSource, options?: { at?: number }) {
                const view =
                  buf instanceof ArrayBuffer
                    ? new Uint8Array(buf)
                    : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                const at = options?.at ?? 0;
                const src = fileNode.bytes ?? new Uint8Array(0);
                const avail = Math.max(0, src.length - at);
                const toRead = Math.min(view.byteLength, avail, 3);
                view.set(src.subarray(at, at + toRead));
                return toRead;
              },
              getSize() {
                return (fileNode.bytes ?? new Uint8Array(0)).byteLength;
              },
              flush() {},
              close() {
                tracker.closed = true;
                fileNode.syncClosedCount = (fileNode.syncClosedCount ?? 0) + 1;
              },
            };
          },
        } as unknown as FileSystemFileHandle;
      },
      async removeEntry(name: string) {
        removedEntries.push(prefix ? `${prefix}/${name}` : name);
        node.children?.delete(name);
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  return {
    root: wrapDir(rootNode, ''),
    rootNode,
    removedEntries,
    syncCloseSpies,
  };
}

async function bootOpticalWorker() {
  vi.resetModules();
  const posted: OpticalWorkerResponse[] = [];
  const waiters: Array<(msg: OpticalWorkerResponse) => void> = [];

  const fakeSelf = {
    onmessage: null as ((ev: MessageEvent<OpticalWorkerRequest>) => void) | null,
    postMessage(msg: OpticalWorkerResponse) {
      posted.push(msg);
      for (const fn of waiters.splice(0)) {
        fn(msg);
      }
    },
  };

  Object.defineProperty(globalThis, 'self', {
    configurable: true,
    value: fakeSelf,
  });

  await import('./optical.worker');

  async function sendAndWait(
    req: OpticalWorkerRequest,
    predicate: (msg: OpticalWorkerResponse) => boolean,
  ): Promise<OpticalWorkerResponse> {
    const startIdx = posted.length;
    fakeSelf.onmessage?.({ data: req } as MessageEvent<OpticalWorkerRequest>);
    while (true) {
      for (let i = startIdx; i < posted.length; i++) {
        const candidate = posted[i];
        if (candidate && predicate(candidate)) {
          return candidate;
        }
      }
      await new Promise<void>((resolve) => {
        waiters.push(() => resolve());
      });
    }
  }

  return { posted, sendAndWait };
}

describe('optical.worker', () => {
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');

  beforeEach(() => {
    mockMakeZip.mockReset();
    mockDecodePngRgba.mockReset();
    mockProcessOpticalMatte.mockReset();
    mockExportFromBasePng.mockReset();
    mockInspectImageBeforeDecode.mockReset();
    mockBrushFree.mockReset();
  });

  afterEach(() => {
    if (originalSelf) {
      Object.defineProperty(globalThis, 'self', originalSelf);
    } else {
      Reflect.deleteProperty(globalThis, 'self');
    }
    if (originalStorage) {
      Object.defineProperty(navigator, 'storage', originalStorage);
    }
  });

  it('enforces OPFS path allowlist on WRITE_OPFS_FILE / DELETE_OPFS_FILE and loops partial sync writes completely', async () => {
    const opfs = createFakeOpfsRoot();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => opfs.root },
    });

    const { sendAndWait } = await bootOpticalWorker();

    // Valid write under models/ with 10 bytes (> 3 byte mock write step -> proves full loop!)
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const writeOk = await sendAndWait(
      {
        type: 'WRITE_OPFS_FILE',
        requestId: 'w_1',
        path: ['models', 'test-model.onnx.part'],
        data: payload.buffer.slice(0),
        offset: 0,
        truncate: true,
      },
      (m) => m.type === 'OPFS_WRITE_RESULT',
    );
    expect(writeOk.type).toBe('OPFS_WRITE_RESULT');
    if (writeOk.type === 'OPFS_WRITE_RESULT') {
      expect(writeOk.ok).toBe(true);
    }
    const stored = opfs.rootNode.children?.get('models')?.children?.get('test-model.onnx.part');
    expect(stored?.bytes).toEqual(payload);
    expect(opfs.syncCloseSpies.every((s) => s.closed)).toBe(true);

    // Path traversal or disallowed root MUST be rejected
    const badPath = await sendAndWait(
      {
        type: 'WRITE_OPFS_FILE',
        requestId: 'w_bad',
        path: ['etc', '../passwd'],
        data: new Uint8Array([1, 2]).buffer,
      },
      (m) => m.type === 'OPFS_WRITE_RESULT',
    );
    expect(badPath.type === 'OPFS_WRITE_RESULT' && badPath.ok).toBe(false);

    // Delete valid file succeeds
    const delOk = await sendAndWait(
      {
        type: 'DELETE_OPFS_FILE',
        requestId: 'd_1',
        path: ['models', 'test-model.onnx.part'],
      },
      (m) => m.type === 'OPFS_DELETE_RESULT',
    );
    expect(delOk.type === 'OPFS_DELETE_RESULT' && delOk.ok).toBe(true);
  });

  it('closes SyncAccessHandle and unlinks export.zip when makeZip() throws inside BUILD_ZIP', async () => {
    const opfs = createFakeOpfsRoot();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => opfs.root },
    });
    mockMakeZip.mockImplementation(() => {
      throw new Error('simulated makeZip failure');
    });

    const { sendAndWait } = await bootOpticalWorker();

    const resp = await sendAndWait(
      {
        type: 'BUILD_ZIP',
        requestId: 'zip_fail',
        jobId: 'job_zip_1',
        preset: DEFAULT_TRANSPARENT_PNG_PRESET,
        entries: [
          {
            itemId: 'i1',
            archiveName: 'a.png',
            bbox: { x: 0, y: 0, width: 4, height: 4 },
          },
        ],
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'ZIP_RESULT',
    );

    expect(resp.type).toBe('WORKER_ERROR');
    expect(opfs.syncCloseSpies.length).toBeGreaterThanOrEqual(1);
    expect(opfs.syncCloseSpies.every((s) => s.closed)).toBe(true);
    expect(opfs.removedEntries).toContain('batch/job_zip_1/export.zip');
  });

  it('binds BrushSession to {jobId, itemId}, ignores mismatched CLOSE, rejects mismatched COMMIT, and reports wasmHeapBytes', async () => {
    const opfs = createFakeOpfsRoot();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => opfs.root },
    });

    mockInspectImageBeforeDecode.mockResolvedValue({
      header: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      isHeic: false,
      isAnimated: false,
      orientedDimensions: { width: 4, height: 4 },
    });
    mockDecodePngRgba.mockReturnValue(new Uint8Array(4 * 4 * 4).fill(200));

    const { sendAndWait } = await bootOpticalWorker();
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])], 'a.png', {
      type: 'image/png',
    });

    const opened = await sendAndWait(
      {
        type: 'OPEN_BRUSH_SESSION',
        requestId: 'open_1',
        jobId: 'job_A',
        itemId: 'item_A',
        file: pngFile,
        targetWidth: 4,
        targetHeight: 4,
        basePngBuffer: new Uint8Array([137, 80, 78, 71]).buffer,
        maskLz4Buffer: new Uint8Array([1, 2]).buffer,
      },
      (m) => m.type === 'BRUSH_OPENED',
    );
    expect(opened.type).toBe('BRUSH_OPENED');

    // Mismatched CLOSE_BRUSH_SESSION must NOT free active session job_A/item_A
    const closeWrong = await sendAndWait(
      {
        type: 'CLOSE_BRUSH_SESSION',
        requestId: 'close_wrong',
        jobId: 'job_A',
        itemId: 'item_OTHER',
      },
      (m) => m.type === 'BRUSH_CLOSED',
    );
    expect(closeWrong.type).toBe('BRUSH_CLOSED');
    expect(mockBrushFree).not.toHaveBeenCalled();

    // Mismatched COMMIT_BRUSH_SESSION must fail without freeing job_A/item_A
    const commitWrong = await sendAndWait(
      {
        type: 'COMMIT_BRUSH_SESSION',
        requestId: 'commit_wrong',
        jobId: 'job_A',
        itemId: 'item_OTHER',
        thumbMaxPx: 300,
        saveToOpfs: false,
      },
      (m) => m.type === 'WORKER_ERROR',
    );
    expect(commitWrong.type).toBe('WORKER_ERROR');
    expect(mockBrushFree).not.toHaveBeenCalled();

    // Matching CLOSE_BRUSH_SESSION frees session and reports wasmHeapBytes for idle heap recycle
    const closeMatch = await sendAndWait(
      {
        type: 'CLOSE_BRUSH_SESSION',
        requestId: 'close_ok',
        jobId: 'job_A',
        itemId: 'item_A',
      },
      (m) => m.type === 'BRUSH_CLOSED',
    );
    expect(closeMatch.type).toBe('BRUSH_CLOSED');
    if (closeMatch.type === 'BRUSH_CLOSED') {
      expect(closeMatch.wasmHeapBytes).toBe(32 * 1024 * 1024);
    }
    expect(mockBrushFree).toHaveBeenCalledTimes(1);
  });

  it('bypasses pure-Rust PNG fast path for animated APNG and downscaled PNG inputs', async () => {
    const opfs = createFakeOpfsRoot();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => opfs.root },
    });

    // Animated PNG: decode_png_rgba must NOT be called (falls through to createImageBitmap which rejects in node)
    mockInspectImageBeforeDecode.mockResolvedValue({
      header: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      isHeic: false,
      isAnimated: true,
      orientedDimensions: { width: 4, height: 4 },
    });

    const { sendAndWait } = await bootOpticalWorker();
    const apngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])], 'anim.png', {
      type: 'image/png',
    });

    await sendAndWait(
      {
        type: 'PROCESS_MATTE',
        requestId: 'pm_apng',
        jobId: 'job_1',
        itemId: 'item_apng',
        file: apngFile,
        targetWidth: 4,
        targetHeight: 4,
        maskBuffer: new Float32Array(16).buffer,
        maskWidth: 4,
        maskHeight: 4,
        thumbMaxPx: 300,
        saveToOpfs: false,
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'MATTE_RESULT',
    );
    expect(mockDecodePngRgba).not.toHaveBeenCalled();

    // Downscaled static PNG (8000x8000 -> target 4000x4000): decode_png_rgba must also be skipped!
    mockInspectImageBeforeDecode.mockResolvedValue({
      header: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      isHeic: false,
      isAnimated: false,
      orientedDimensions: { width: 8000, height: 8000 },
    });
    await sendAndWait(
      {
        type: 'PROCESS_MATTE',
        requestId: 'pm_downscaled',
        jobId: 'job_1',
        itemId: 'item_downscaled',
        file: apngFile,
        targetWidth: 4000,
        targetHeight: 4000,
        maskBuffer: new Float32Array(16).buffer,
        maskWidth: 4,
        maskHeight: 4,
        thumbMaxPx: 300,
        saveToOpfs: false,
      },
      (m) => m.type === 'WORKER_ERROR' || m.type === 'MATTE_RESULT',
    );
    expect(mockDecodePngRgba).not.toHaveBeenCalled();
  });

  it('bypasses identity PNG fast path when printAlphaMode is dtf_halftone and forwards dot pitch to WASM', async () => {
    const opfs = createFakeOpfsRoot();
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => opfs.root },
    });
    mockExportFromBasePng.mockReturnValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9]));

    const { sendAndWait } = await bootOpticalWorker();
    const baseBuf = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]).buffer;

    const resp = await sendAndWait(
      {
        type: 'EXPORT_ITEM',
        requestId: 'exp_dtf_1',
        jobId: 'job_dtf',
        itemId: 'item_dtf',
        bbox: { x: 0, y: 0, width: 4, height: 4 },
        preset: {
          ...DEFAULT_TRANSPARENT_PNG_PRESET,
          printAlphaMode: 'dtf_halftone',
          halftoneDotPx: 4,
        },
        basePngBuffer: baseBuf,
      },
      (m) => m.type === 'EXPORT_RESULT' || m.type === 'WORKER_ERROR',
    );

    expect(resp.type).toBe('EXPORT_RESULT');
    expect(mockExportFromBasePng).toHaveBeenCalledTimes(1);
    const args = mockExportFromBasePng.mock.calls[0];
    expect(args?.[14]).toBe(2); // PrintAlphaMode::DtfHalftone
    expect(args?.[15]).toBe(4); // halftone_dot_px
  });
});
