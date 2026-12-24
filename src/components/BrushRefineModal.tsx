import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { brushBufferStore, type InitialBrushBuffers } from '../core/brushBufferStore';
import { t } from '../core/i18n';
import type {
  BatchErrorCode,
  BrushPatchResult,
  BrushToolMode,
  InspectBackdrop,
  Locale,
} from '../core/types';
import { useFocusTrap } from '../hooks/useFocusTrap';
import {
  AlertCircle,
  AlertTriangle,
  Brush,
  Check,
  Eraser,
  Eye,
  EyeOff,
  Hand,
  Loader2,
  RotateCcw,
  Undo2,
  WandSparkles,
  X,
  ZoomIn,
  ZoomOut,
} from './Icons';

export interface BrushSessionMeta {
  width: number;
  height: number;
  bufferToken: number;
}

interface BrushRefineModalProps {
  locale: Locale;
  filename: string;
  initialBackdrop: InspectBackdrop;
  onBackdropChange?: (backdrop: InspectBackdrop) => void;
  sessionMeta: BrushSessionMeta | null;
  isLoading: boolean;
  isSaving: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  onDirtyChange?: (dirty: boolean) => void;
  onApplyStroke: (params: {
    points: number[];
    radius: number;
    mode: BrushToolMode;
    hardness: number;
  }) => Promise<BrushPatchResult>;
  onUndo: () => Promise<BrushPatchResult>;
  onCommit: () => Promise<void>;
  onCancel: () => void;
}

type ActiveTool = BrushToolMode | 'pan';

type PeekableBrushBufferStore = typeof brushBufferStore & {
  peekInitialBuffers?: (token: number) => InitialBrushBuffers | null;
};

const BACKDROP_OPTIONS = [
  ['checker', 'BACKDROP_CHECKER'],
  ['black', 'BACKDROP_BLACK'],
  ['white', 'BACKDROP_WHITE'],
  ['neon', 'BACKDROP_NEON'],
] as const;

const KNOWN_ERROR_CODES = new Set<BatchErrorCode>([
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

function resolveBrushErrorCode(err: unknown): BatchErrorCode {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const candidate = (err as { code?: unknown }).code;
    if (typeof candidate === 'string' && KNOWN_ERROR_CODES.has(candidate as BatchErrorCode)) {
      return candidate as BatchErrorCode;
    }
  }
  return 'OPTICAL_FAILED';
}

function brushOverlayColor(mode: BrushToolMode): string {
  if (mode === 'keep') return '#10B9818C';
  if (mode === 'erase') return '#EF44448C';
  return '#3B82F68C';
}

function brushCursorColors(mode: BrushToolMode): { border: string; fill: string } {
  if (mode === 'keep') {
    return { border: '#10B981', fill: 'rgba(16, 185, 129, 0.14)' };
  }
  if (mode === 'erase') {
    return { border: '#EF4444', fill: 'rgba(239, 68, 68, 0.14)' };
  }
  return { border: '#3B82F6', fill: 'rgba(59, 130, 246, 0.14)' };
}

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'range' && type !== 'checkbox' && type !== 'button';
  }
  return false;
}

function isInteractiveControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      'button, a, summary, [role="button"], input[type="checkbox"], input[type="radio"]',
    ),
  );
}

export function BrushRefineModal({
  locale,
  filename,
  initialBackdrop,
  onBackdropChange,
  sessionMeta,
  isLoading,
  isSaving,
  triggerRef,
  onDirtyChange,
  onApplyStroke,
  onUndo,
  onCommit,
  onCancel,
}: BrushRefineModalProps) {
  const [tool, setTool] = useState<ActiveTool>('smart_edge');
  const [isSpaceHeld, setIsSpaceHeld] = useState<boolean>(false);
  const [isHoldingOriginal, setIsHoldingOriginal] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [isPointerOverCanvas, setIsPointerOverCanvas] = useState<boolean>(false);
  const [radius, setRadius] = useState<number>(32);
  const [hardness, setHardness] = useState<number>(75);
  const [backdrop, setBackdrop] = useState<InspectBackdrop>(initialBackdrop);
  const [showOriginal, setShowOriginal] = useState<boolean>(false);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [canUndo, setCanUndo] = useState<boolean>(false);
  const [isApplyingStroke, setIsApplyingStroke] = useState<boolean>(false);
  const [lastStrokeMs, setLastStrokeMs] = useState<number | null>(null);
  const [strokeErrorCode, setStrokeErrorCode] = useState<BatchErrorCode | null>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState<boolean>(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const cursorRingRef = useRef<HTMLDivElement | null>(null);
  const origCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cutoutCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackBuffersRef = useRef<{ token: number; buffers: InitialBrushBuffers } | null>(null);

  const strokePointsRef = useRef<number[]>([]);
  const isDrawingRef = useRef<boolean>(false);
  const activePointerIdRef = useRef<number | null>(null);
  const activeBrushModeRef = useRef<BrushToolMode>('smart_edge');
  const panStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const pointerPosRef = useRef<{ clientX: number; clientY: number; visible: boolean }>({
    clientX: 0,
    clientY: 0,
    visible: false,
  });

  useFocusTrap({
    isOpen: true,
    containerRef: modalRef,
    triggerRef,
    lockScroll: true,
  });

  const effectiveTool: ActiveTool = isSpaceHeld ? 'pan' : tool;
  const effectiveShowOriginal = showOriginal || isHoldingOriginal;

  useEffect(() => {
    setBackdrop(initialBackdrop);
  }, [initialBackdrop]);

  useEffect(() => {
    onDirtyChange?.(canUndo);
    if (!canUndo) {
      setConfirmDiscardOpen(false);
    }
  }, [canUndo, onDirtyChange]);

  useEffect(() => {
    return () => {
      fallbackBuffersRef.current = null;
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const selectBackdrop = useCallback(
    (next: InspectBackdrop) => {
      setBackdrop(next);
      onBackdropChange?.(next);
    },
    [onBackdropChange],
  );

  // Paint initial full-resolution Original + Cutout RGBA from off-React-state store.
  // Uses non-destructive peekInitialBuffers when available (StrictMode-idempotent) and
  // falls back to token-scoped ref caching if only takeInitialBuffers is present.
  useEffect(() => {
    if (!sessionMeta) return;
    const store = brushBufferStore as PeekableBrushBufferStore;
    let buffers: InitialBrushBuffers | null = null;
    if (typeof store.peekInitialBuffers === 'function') {
      buffers = store.peekInitialBuffers(sessionMeta.bufferToken);
    } else if (fallbackBuffersRef.current?.token === sessionMeta.bufferToken) {
      buffers = fallbackBuffersRef.current.buffers;
    } else {
      const taken = store.takeInitialBuffers(sessionMeta.bufferToken);
      if (taken) {
        fallbackBuffersRef.current = { token: sessionMeta.bufferToken, buffers: taken };
        buffers = taken;
      }
    }
    if (!buffers) return;
    const { width, height, workRgbaBuffer, origRgbaBuffer } = buffers;

    const origCanvas = origCanvasRef.current;
    if (origCanvas) {
      origCanvas.width = width;
      origCanvas.height = height;
      const octx = origCanvas.getContext('2d');
      if (octx) {
        const img = new ImageData(new Uint8ClampedArray(origRgbaBuffer), width, height);
        octx.putImageData(img, 0, 0);
      }
    }

    const cutoutCanvas = cutoutCanvasRef.current;
    if (cutoutCanvas) {
      cutoutCanvas.width = width;
      cutoutCanvas.height = height;
      const cctx = cutoutCanvas.getContext('2d');
      if (cctx) {
        const img = new ImageData(new Uint8ClampedArray(workRgbaBuffer), width, height);
        cctx.putImageData(img, 0, 0);
      }
    }

    const overlayCanvas = overlayCanvasRef.current;
    if (overlayCanvas) {
      overlayCanvas.width = width;
      overlayCanvas.height = height;
    }

    // Release 96–288 MiB off-React-state RGBA buffers on the next paint frame (StrictMode-safe:
    // cancelled synchronously during StrictMode double-mount cleanup, freed immediately on real mount).
    const releaseToken = sessionMeta.bufferToken;
    const releaseRaf = window.requestAnimationFrame(() => {
      brushBufferStore.releaseIfToken(releaseToken);
      if (fallbackBuffersRef.current?.token === releaseToken) {
        fallbackBuffersRef.current = null;
      }
    });

    return () => {
      window.cancelAnimationFrame(releaseRaf);
      if (origCanvas) {
        origCanvas.width = 0;
        origCanvas.height = 0;
      }
      if (cutoutCanvas) {
        cutoutCanvas.width = 0;
        cutoutCanvas.height = 0;
      }
      if (overlayCanvas) {
        overlayCanvas.width = 0;
        overlayCanvas.height = 0;
      }
    };
  }, [sessionMeta]);

  const paintDirtyPatch = useCallback((patch: BrushPatchResult) => {
    setCanUndo(patch.canUndo);
    setLastStrokeMs(Math.max(1, Math.round(patch.elapsedMs)));
    if (!patch.rgbaBuffer || patch.width === 0 || patch.height === 0) return;

    const canvas = cutoutCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    const imgData = new ImageData(
      new Uint8ClampedArray(patch.rgbaBuffer),
      patch.width,
      patch.height,
    );
    // Update strictly the Dirty ROI rectangle — zero full-4K redraw!
    ctx.putImageData(imgData, patch.x, patch.y);
  }, []);

  const handleUndoClick = useCallback(async () => {
    if (!canUndo || isApplyingStroke || isSaving || isLoading) return;
    setIsApplyingStroke(true);
    setStrokeErrorCode(null);
    setConfirmDiscardOpen(false);
    try {
      const patch = await onUndo();
      paintDirtyPatch(patch);
    } catch (err) {
      console.error('[BrushRefineModal][undo]', err);
      setStrokeErrorCode(resolveBrushErrorCode(err));
    } finally {
      setIsApplyingStroke(false);
    }
  }, [canUndo, isApplyingStroke, isLoading, isSaving, onUndo, paintDirtyPatch]);

  const requestCancel = useCallback(() => {
    if (isSaving) return;
    if (canUndo && !confirmDiscardOpen) {
      setConfirmDiscardOpen(true);
      return;
    }
    setConfirmDiscardOpen(false);
    onCancel();
  }, [canUndo, confirmDiscardOpen, isSaving, onCancel]);

  // Direct DOM cursor ring update (120Hz silky-smooth, zero React re-renders per pointermove)
  const syncBrushCursor = useCallback(() => {
    const ring = cursorRingRef.current;
    const stage = stageRef.current;
    const overlay = overlayCanvasRef.current;
    if (
      !ring ||
      !stage ||
      !overlay ||
      !sessionMeta ||
      !pointerPosRef.current.visible ||
      effectiveTool === 'pan' ||
      isLoading ||
      isSaving
    ) {
      if (ring) ring.style.opacity = '0';
      return;
    }

    const canvasRect = overlay.getBoundingClientRect();
    if (canvasRect.width <= 0 || sessionMeta.width <= 0) {
      ring.style.opacity = '0';
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    const scale = canvasRect.width / sessionMeta.width;
    const screenDiameter = Math.max(8, radius * 2 * scale);
    const relX = pointerPosRef.current.clientX - stageRect.left;
    const relY = pointerPosRef.current.clientY - stageRect.top;
    const colors = brushCursorColors(effectiveTool);

    ring.style.width = `${screenDiameter}px`;
    ring.style.height = `${screenDiameter}px`;
    ring.style.borderColor = colors.border;
    ring.style.backgroundColor = colors.fill;
    ring.style.transform = `translate3d(${relX - screenDiameter / 2}px, ${relY - screenDiameter / 2}px, 0)`;
    ring.style.opacity = '1';
  }, [effectiveTool, isLoading, isSaving, radius, sessionMeta]);

  // Keep cursor ring accurate immediately when zoom, pan, radius, or tool changes
  useEffect(() => {
    void zoom;
    void pan;
    syncBrushCursor();
  }, [zoom, pan, syncBrushCursor]);

  // Native non-passive wheel listener to suppress page scroll/pinch-zoom cleanly in React 19
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const handleNativeWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.15 : 0.87;
      setZoom((prev) => Math.min(4, Math.max(0.5, Number((prev * factor).toFixed(2)))));
    };

    stageEl.addEventListener('wheel', handleNativeWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', handleNativeWheel);
    };
  }, []);

  const handleZoomIn = useCallback(() => {
    setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))));
  }, []);

  const handleZoomReset = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const clearOverlay = useCallback(() => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, []);

  const abortActivePointer = useCallback(() => {
    activePointerIdRef.current = null;
    if (panStartRef.current) {
      panStartRef.current = null;
      setIsPanning(false);
    }
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    strokePointsRef.current = [];
    clearOverlay();
  }, [clearOverlay]);

  // Keyboard shortcuts: Esc cancel, Ctrl+Z undo, [ / ] resize, 1/2/3/4 tool, Space hold pan, O hold original, +/-/0 zoom
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSaving) {
        event.preventDefault();
        if (isDrawingRef.current || panStartRef.current) {
          abortActivePointer();
          return;
        }
        if (confirmDiscardOpen) {
          setConfirmDiscardOpen(false);
        } else {
          requestCancel();
        }
        return;
      }

      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
        if (!isLoading && !isDrawingRef.current) {
          event.preventDefault();
          void handleUndoClick();
        }
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey || isTextInputTarget(event.target)) {
        return;
      }

      if (event.code === 'Space' || event.key === ' ') {
        if (isInteractiveControlTarget(event.target)) {
          return;
        }
        event.preventDefault();
        if (!event.repeat) {
          setIsSpaceHeld(true);
        }
      } else if (event.key.toLowerCase() === 'o') {
        if (!event.repeat) {
          setIsHoldingOriginal(true);
        }
      } else if (event.key === '[') {
        setRadius((r) => Math.max(6, r - 6));
      } else if (event.key === ']') {
        setRadius((r) => Math.min(160, r + 6));
      } else if (event.key === '1') {
        setTool('keep');
      } else if (event.key === '2') {
        setTool('erase');
      } else if (event.key === '3') {
        setTool('smart_edge');
      } else if (event.key === '4') {
        setTool('pan');
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === '0') {
        event.preventDefault();
        handleZoomReset();
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' || event.key === ' ') {
        setIsSpaceHeld(false);
      } else if (event.key.toLowerCase() === 'o') {
        setIsHoldingOriginal(false);
      }
    };

    const onBlur = () => {
      setIsSpaceHeld(false);
      setIsHoldingOriginal(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [
    abortActivePointer,
    confirmDiscardOpen,
    handleUndoClick,
    handleZoomIn,
    handleZoomOut,
    handleZoomReset,
    isLoading,
    isSaving,
    requestCancel,
  ]);

  const clientToImageCoords = (clientX: number, clientY: number): [number, number] | null => {
    const canvas = overlayCanvasRef.current;
    if (!canvas || !sessionMeta) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = ((clientX - rect.left) / rect.width) * sessionMeta.width;
    const y = ((clientY - rect.top) / rect.height) * sessionMeta.height;
    return [x, y];
  };

  const drawOverlayStroke = (points: number[], mode: BrushToolMode) => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || points.length < 2) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = radius * 2;
    ctx.strokeStyle = brushOverlayColor(mode);
    ctx.fillStyle = brushOverlayColor(mode);
    ctx.beginPath();
    ctx.moveTo(points[0] ?? 0, points[1] ?? 0);
    if (points.length === 2) {
      ctx.arc(points[0] ?? 0, points[1] ?? 0, radius, 0, Math.PI * 2);
      ctx.fill();
    } else {
      for (let i = 2; i < points.length; i += 2) {
        ctx.lineTo(points[i] ?? 0, points[i + 1] ?? 0);
      }
      ctx.stroke();
    }
    ctx.restore();
  };

  const handleCanvasPointerEnter = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch') return;
    pointerPosRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      visible: true,
    };
    setIsPointerOverCanvas(true);
    syncBrushCursor();
  };

  const handleCanvasPointerLeave = () => {
    pointerPosRef.current.visible = false;
    setIsPointerOverCanvas(false);
    syncBrushCursor();
  };

  const handleStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!sessionMeta || isSaving) return;
    if (effectiveTool !== 'pan' && event.button !== 1) return;
    if (activePointerIdRef.current !== null) return;
    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may not support capture
    }
    setIsPanning(true);
    panStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handleStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== event.pointerId || !panStartRef.current) return;
    setPan({
      x: panStartRef.current.panX + (event.clientX - panStartRef.current.x),
      y: panStartRef.current.panY + (event.clientY - panStartRef.current.y),
    });
  };

  const handleStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== null && activePointerIdRef.current !== event.pointerId) {
      return;
    }
    activePointerIdRef.current = null;
    if (!panStartRef.current) return;
    panStartRef.current = null;
    setIsPanning(false);
  };

  const handleCanvasPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!sessionMeta || isApplyingStroke || isSaving) return;

    if (event.pointerType !== 'touch') {
      pointerPosRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        visible: true,
      };
      syncBrushCursor();
    }

    if (activePointerIdRef.current !== null) return;

    if (effectiveTool === 'pan' || event.button === 1) {
      event.stopPropagation();
      activePointerIdRef.current = event.pointerId;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic or detached pointer events may not support capture
      }
      setIsPanning(true);
      panStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      return;
    }

    // Only primary pointer button (left click / touch / pen contact) initiates a brush stroke
    if (event.button !== 0) return;

    const pt = clientToImageCoords(event.clientX, event.clientY);
    if (!pt) return;

    event.stopPropagation();
    activePointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may not support capture
    }
    setConfirmDiscardOpen(false);
    setStrokeErrorCode(null);
    isDrawingRef.current = true;
    activeBrushModeRef.current = effectiveTool;
    strokePointsRef.current = [pt[0], pt[1]];
    drawOverlayStroke(strokePointsRef.current, effectiveTool);
  };

  const handleCanvasPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType !== 'touch') {
      pointerPosRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        visible: true,
      };
      syncBrushCursor();
    }

    if (activePointerIdRef.current !== event.pointerId) return;

    if (panStartRef.current) {
      event.stopPropagation();
      setPan({
        x: panStartRef.current.panX + (event.clientX - panStartRef.current.x),
        y: panStartRef.current.panY + (event.clientY - panStartRef.current.y),
      });
      return;
    }
    if (!isDrawingRef.current) return;
    const pt = clientToImageCoords(event.clientX, event.clientY);
    if (!pt) return;

    const pts = strokePointsRef.current;
    const lastX = pts[pts.length - 2] ?? pt[0];
    const lastY = pts[pts.length - 1] ?? pt[1];
    const dx = pt[0] - lastX;
    const dy = pt[1] - lastY;
    // Decimate dense pointer samples while preserving crisp curve geometry
    if (dx * dx + dy * dy >= 4) {
      pts.push(pt[0], pt[1]);
      drawOverlayStroke(pts, activeBrushModeRef.current);
    }
  };

  const abortStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null && activePointerIdRef.current !== event.pointerId) {
      return;
    }
    abortActivePointer();
  };

  const finishStroke = async (event: PointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== null && activePointerIdRef.current !== event.pointerId) {
      return;
    }
    activePointerIdRef.current = null;
    if (panStartRef.current) {
      panStartRef.current = null;
      setIsPanning(false);
      return;
    }
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    const mode = activeBrushModeRef.current;
    const points = strokePointsRef.current.slice();
    strokePointsRef.current = [];
    clearOverlay();

    if (points.length < 2 || isApplyingStroke || isSaving) return;
    setIsApplyingStroke(true);
    setStrokeErrorCode(null);
    try {
      const patch = await onApplyStroke({
        points,
        radius,
        mode,
        hardness: hardness / 100,
      });
      paintDirtyPatch(patch);
    } catch (err) {
      console.error('[BrushRefineModal][stroke]', err);
      setStrokeErrorCode(resolveBrushErrorCode(err));
    } finally {
      setIsApplyingStroke(false);
    }
  };

  const backdropStyle =
    backdrop === 'black'
      ? { backgroundColor: 'var(--inspect-black)' }
      : backdrop === 'white'
        ? { backgroundColor: 'var(--inspect-white)' }
        : backdrop === 'neon'
          ? { backgroundColor: 'var(--inspect-neon)' }
          : undefined;

  const canvasCursor =
    effectiveTool === 'pan'
      ? isPanning
        ? 'grabbing'
        : 'grab'
      : isPointerOverCanvas
        ? 'none'
        : 'crosshair';

  return (
    <div
      ref={modalRef}
      tabIndex={-1}
      data-testid="brush-refine-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('BRUSH_MODAL_TITLE', locale)}
      className="animate-studio-fade-in fixed inset-0 z-50 flex flex-col overflow-hidden bg-[var(--bg-canvas)] outline-none"
    >
      {/* Single Sleek Top Studio Header Bar (52px desktop) */}
      <header className="studio-glass-header relative z-30 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-4">
        {/* Left: Brush Icon + Filename + Dimensions + Subtle Dirty-ROI Telemetry Pill */}
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-text)]">
            <Brush size={15} />
          </span>

          <div className="flex min-w-0 items-center gap-2">
            <h2
              title={filename}
              className="max-w-[130px] truncate text-xs font-semibold text-[var(--text-primary)] sm:max-w-[210px] md:max-w-[280px]"
            >
              {filename}
            </h2>
            {sessionMeta && (
              <span className="font-mono-metrics hidden shrink-0 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/80 px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
                {sessionMeta.width} × {sessionMeta.height}
              </span>
            )}
          </div>

          {isApplyingStroke ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)]">
              <Loader2 size={11} className="animate-spin" />
              <span>{t('BRUSH_STROKE_APPLYING', locale)}</span>
            </span>
          ) : (
            lastStrokeMs !== null && (
              <span
                title={`${t('BRUSH_LAST_STROKE_MS', locale)}: ${lastStrokeMs}ms`}
                className="font-mono-metrics inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/90 px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
                {lastStrokeMs}ms
              </span>
            )
          )}
        </div>

        {/* Right: Undo (Ctrl+Z) + Cancel + Save & Apply */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            data-testid="brush-undo-btn"
            disabled={!canUndo || isApplyingStroke || isSaving || isLoading}
            onClick={() => void handleUndoClick()}
            aria-label={t('BRUSH_UNDO_BTN', locale)}
            title={`${t('BRUSH_UNDO_BTN', locale)} (Ctrl+Z)`}
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Undo2 size={14} />
            <span>{t('BRUSH_UNDO_BTN', locale)}</span>
            <kbd className="studio-kbd hidden sm:inline-flex">Ctrl+Z</kbd>
          </button>

          <button
            type="button"
            data-testid="brush-cancel-btn"
            disabled={isSaving}
            onClick={requestCancel}
            aria-label={t('BRUSH_CANCEL_BTN', locale)}
            title={`${t('BRUSH_CANCEL_BTN', locale)} (Esc)`}
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X size={14} />
            <span>{t('BRUSH_CANCEL_BTN', locale)}</span>
          </button>

          <button
            type="button"
            data-testid="brush-save-btn"
            disabled={isLoading || isSaving || isApplyingStroke || !sessionMeta}
            onClick={() => {
              setConfirmDiscardOpen(false);
              void onCommit();
            }}
            aria-label={t('BRUSH_SAVE_BTN', locale)}
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--status-ok)] px-3.5 text-xs font-semibold text-[#04130D] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
            <span>{isSaving ? t('BRUSH_SAVING', locale) : t('BRUSH_SAVE_BTN', locale)}</span>
          </button>
        </div>
      </header>

      {/* Non-Blocking Inline Discard Confirmation Strip (shown when cancelling with unsaved strokes) */}
      {confirmDiscardOpen && (
        <div
          data-testid="brush-discard-confirm"
          role="alert"
          className="animate-studio-fade-in z-30 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--status-warn)]/40 bg-[var(--status-warn-soft)] px-4 py-2 text-xs"
        >
          <span className="inline-flex items-center gap-2 font-medium text-[var(--status-warn)]">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{t('BRUSH_DISCARD_CONFIRM_TEXT', locale)}</span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmDiscardOpen(false)}
              aria-label={t('BRUSH_DISCARD_KEEP_BTN', locale)}
              className="inline-flex min-h-[36px] cursor-pointer items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
            >
              {t('BRUSH_DISCARD_KEEP_BTN', locale)}
            </button>
            <button
              type="button"
              data-testid="brush-discard-confirm-btn"
              onClick={() => {
                setConfirmDiscardOpen(false);
                onCancel();
              }}
              aria-label={t('BRUSH_DISCARD_CONFIRM_BTN', locale)}
              className="inline-flex min-h-[36px] cursor-pointer items-center rounded-lg border border-[var(--status-error)]/55 bg-[var(--status-error-soft)] px-3 text-xs font-semibold text-[var(--status-error-text)] transition hover:bg-[var(--status-error)]/25"
            >
              {t('BRUSH_DISCARD_CONFIRM_BTN', locale)}
            </button>
          </div>
        </div>
      )}

      {/* In-Modal Error Banner (surfaces optical/stroke/undo errors cleanly) */}
      {strokeErrorCode && (
        <div
          data-testid="brush-error-banner"
          role="alert"
          className="animate-studio-fade-in z-30 flex items-center justify-between gap-3 border-b border-[var(--status-error)]/40 bg-[var(--status-error-soft)] px-4 py-2 text-xs font-medium text-[var(--status-error-text)]"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle size={14} className="shrink-0" />
            <span>{t(strokeErrorCode, locale)}</span>
          </span>
          <button
            type="button"
            onClick={() => setStrokeErrorCode(null)}
            aria-label={t('BATCH_EXPORT_DISMISS', locale)}
            className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--status-error-text)] transition hover:bg-[var(--status-error)]/15"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Main Workspace Area: Edge-to-Edge Interactive Canvas Stage + Floating Bottom Tool Dock */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={stageRef}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
          className={`relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden select-none ${
            backdrop === 'checker' ? 'bg-inspect-checker' : ''
          }`}
          style={{
            ...backdropStyle,
            cursor: effectiveTool === 'pan' ? (isPanning ? 'grabbing' : 'grab') : undefined,
          }}
        >
          {/* Subtle Floating Studio Hint Pill (desktop only) */}
          <div className="pointer-events-none absolute top-3 left-3.5 z-20 hidden items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-glass-elevated)] px-3 py-1 text-[11px] text-[var(--text-secondary)] backdrop-blur-md lg:inline-flex">
            <span>{t('BRUSH_PAN_HINT', locale)}</span>
            <span aria-hidden="true" className="text-[var(--border-strong)]">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="studio-kbd">[</kbd>
              <kbd className="studio-kbd">]</kbd>
              <span>{t('BRUSH_SHORTCUT_SIZE', locale)}</span>
            </span>
            <span aria-hidden="true" className="text-[var(--border-strong)]">
              ·
            </span>
            <span>{t('BRUSH_SHORTCUT_ORIGINAL', locale)}</span>
          </div>

          {/* Live Precision Brush Cursor Ring (120Hz DOM-positioned, color-coded, zoomed accurately) */}
          <div
            ref={cursorRingRef}
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 z-20 flex items-center justify-center rounded-full border-[1.5px] opacity-0 transition-opacity duration-75"
            style={{
              boxShadow: '0 0 0 1px rgba(0, 0, 0, 0.78), inset 0 0 0 1px rgba(0, 0, 0, 0.45)',
              willChange: 'transform, width, height',
            }}
          >
            <span className="h-[3px] w-[3px] rounded-full bg-white shadow-[0_0_2px_rgba(0,0,0,0.95)]" />
          </div>

          {isLoading || !sessionMeta ? (
            <div className="studio-glass-panel inline-flex items-center gap-2.5 rounded-xl px-4 py-3 text-xs font-medium text-[var(--text-primary)]">
              <Loader2 size={16} className="animate-spin text-[var(--accent-text)]" />
              <span>{t('BRUSH_LOADING_SESSION', locale)}</span>
            </div>
          ) : (
            <div
              className="relative"
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transformOrigin: 'center center',
              }}
            >
              {/* Underlying original RGB canvas (shown when toggling Original reference) */}
              <canvas
                ref={origCanvasRef}
                className="pointer-events-none block h-auto w-auto max-h-[54dvh] max-w-[94vw] object-contain md:max-h-[calc(100dvh-156px)]"
                style={{ opacity: effectiveShowOriginal ? 1 : 0 }}
              />

              {/* Live Straight-Alpha Cutout Canvas (updated strictly on Dirty ROI via putImageData) */}
              <canvas
                ref={cutoutCanvasRef}
                data-testid="brush-cutout-canvas"
                className="pointer-events-none absolute inset-0 h-full w-full"
                style={{ opacity: effectiveShowOriginal ? 0.15 : 1 }}
              />

              {/* Interactive Brush Stroke Overlay Canvas */}
              <canvas
                ref={overlayCanvasRef}
                data-testid="brush-overlay-canvas"
                onPointerEnter={handleCanvasPointerEnter}
                onPointerLeave={handleCanvasPointerLeave}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={(e) => void finishStroke(e)}
                onPointerCancel={abortStroke}
                className="absolute inset-0 h-full w-full touch-none"
                style={{ cursor: canvasCursor }}
              />
            </div>
          )}
        </div>

        {/* Floating Bottom Glass Tool Dock (grounded bar on < md, full-width centered 1-row floating dock on >= 1360px) */}
        <div className="z-20 shrink-0 md:pointer-events-none md:absolute md:inset-x-3 md:bottom-4 md:flex md:justify-center">
          <footer className="border-t border-[var(--border-subtle)] bg-[var(--bg-glass-elevated)] px-2.5 py-2 backdrop-blur-md md:pointer-events-auto md:w-fit md:max-w-full md:rounded-2xl md:border md:px-3 md:py-1.5 md:shadow-[var(--shadow-studio-lg)]">
            <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-2 min-[1360px]:flex-nowrap">
              {/* Tool Segmented Switcher */}
              <div className="inline-flex shrink-0 flex-wrap items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-0.5">
                {(
                  [
                    ['keep', 'BRUSH_TOOL_KEEP', 'var(--status-ok)', 'var(--status-ok-soft)', '1'],
                    [
                      'erase',
                      'BRUSH_TOOL_ERASE',
                      'var(--status-error)',
                      'var(--status-error-soft)',
                      '2',
                    ],
                    [
                      'smart_edge',
                      'BRUSH_TOOL_SMART_EDGE',
                      'var(--accent-primary)',
                      'var(--accent-soft)',
                      '3',
                    ],
                    ['pan', 'BRUSH_TOOL_PAN', 'var(--text-primary)', 'var(--bg-elevated)', 'Space'],
                  ] as const
                ).map(([id, labelKey, accentColor, softBg, shortcut]) => {
                  const active = effectiveTool === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`brush-tool-${id}`}
                      onClick={() => setTool(id)}
                      aria-label={t(labelKey, locale)}
                      aria-pressed={active}
                      title={`${t(labelKey, locale)} (${shortcut})`}
                      className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-xs font-semibold whitespace-nowrap transition"
                      style={{
                        borderColor: active ? accentColor : 'transparent',
                        backgroundColor: active ? softBg : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      {id === 'keep' && <Brush size={14} style={{ color: accentColor }} />}
                      {id === 'erase' && <Eraser size={14} style={{ color: accentColor }} />}
                      {id === 'smart_edge' && (
                        <WandSparkles size={14} style={{ color: accentColor }} />
                      )}
                      {id === 'pan' && <Hand size={14} style={{ color: accentColor }} />}
                      <span>{t(labelKey, locale)}</span>
                    </button>
                  );
                })}
              </div>

              <span
                aria-hidden="true"
                className="hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] min-[1360px]:block"
              />

              {/* Compact Inline Size & Hardness Sliders */}
              <div className="flex shrink-0 flex-wrap items-center justify-center gap-2.5">
                <label className="flex items-center gap-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)]">
                  <span>{t('BRUSH_SIZE_LABEL', locale)}</span>
                  <input
                    data-testid="brush-size-slider"
                    type="range"
                    min={6}
                    max={160}
                    value={radius}
                    aria-label={t('BRUSH_SIZE_LABEL', locale)}
                    onChange={(e) => setRadius(Number.parseInt(e.target.value, 10))}
                    className="studio-range w-20"
                  />
                  <span className="font-mono-metrics w-9 text-right text-xs font-semibold text-[var(--text-primary)]">
                    {radius}px
                  </span>
                </label>

                <label className="flex items-center gap-1.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)]">
                  <span>{t('BRUSH_HARDNESS_LABEL', locale)}</span>
                  <input
                    data-testid="brush-hardness-slider"
                    type="range"
                    min={20}
                    max={98}
                    value={hardness}
                    aria-label={t('BRUSH_HARDNESS_LABEL', locale)}
                    onChange={(e) => setHardness(Number.parseInt(e.target.value, 10))}
                    className="studio-range w-16"
                  />
                  <span className="font-mono-metrics w-8 text-right text-xs font-semibold text-[var(--text-primary)]">
                    {hardness}%
                  </span>
                </label>
              </div>

              <span
                aria-hidden="true"
                className="hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] min-[1360px]:block"
              />

              {/* Show Original Toggle Pill + Backdrop Swatches + Compact Zoom */}
              <div className="flex shrink-0 flex-wrap items-center justify-center gap-2">
                <label
                  title={`${t('BRUSH_SHOW_ORIGINAL', locale)} (O)`}
                  className="relative inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 overflow-hidden rounded-lg border px-2.5 text-[11px] font-semibold transition has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--accent-primary)]"
                  style={{
                    borderColor: effectiveShowOriginal
                      ? 'var(--accent-primary)'
                      : 'var(--border-subtle)',
                    backgroundColor: effectiveShowOriginal
                      ? 'var(--accent-soft)'
                      : 'var(--bg-elevated)',
                    color: effectiveShowOriginal ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                >
                  <input
                    data-testid="brush-show-original"
                    type="checkbox"
                    checked={showOriginal}
                    aria-label={t('BRUSH_SHOW_ORIGINAL', locale)}
                    onChange={(e) => setShowOriginal(e.target.checked)}
                    className="peer absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0"
                  />
                  {effectiveShowOriginal ? (
                    <Eye size={14} className="text-[var(--accent-text)]" />
                  ) : (
                    <EyeOff size={14} />
                  )}
                  <span className="whitespace-nowrap">{t('BRUSH_SHOW_ORIGINAL', locale)}</span>
                  {effectiveShowOriginal && (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"
                    />
                  )}
                </label>

                {/* Backdrop Swatch Pills */}
                <fieldset
                  className="flex items-center gap-1 border-0 p-0"
                  aria-label={t('BATCH_BACKDROP_LABEL', locale)}
                >
                  {BACKDROP_OPTIONS.map(([id, labelKey]) => {
                    const active = backdrop === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        data-testid={`brush-backdrop-${id}`}
                        onClick={() => selectBackdrop(id)}
                        aria-label={t(labelKey, locale)}
                        aria-pressed={active}
                        title={t(labelKey, locale)}
                        className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border transition"
                        style={{
                          borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                          backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                        }}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-4 w-4 rounded-full border border-white/25 ${
                            id === 'checker' ? 'bg-inspect-checker-sm' : ''
                          }`}
                          style={
                            id === 'black'
                              ? { backgroundColor: 'var(--inspect-black)' }
                              : id === 'white'
                                ? { backgroundColor: 'var(--inspect-white)' }
                                : id === 'neon'
                                  ? { backgroundColor: 'var(--inspect-neon)' }
                                  : undefined
                          }
                        />
                      </button>
                    );
                  })}
                </fieldset>

                {/* Compact Zoom Controls */}
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleZoomOut}
                    aria-label={t('MODAL_ZOOM_OUT', locale)}
                    title={`${t('MODAL_ZOOM_OUT', locale)} (-)`}
                    className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <ZoomOut size={14} />
                  </button>
                  <span className="font-mono-metrics min-w-[42px] text-center text-xs font-semibold text-[var(--text-primary)]">
                    {Math.round(zoom * 100)}%
                  </span>
                  <button
                    type="button"
                    onClick={handleZoomIn}
                    aria-label={t('MODAL_ZOOM_IN', locale)}
                    title={`${t('MODAL_ZOOM_IN', locale)} (+)`}
                    className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                  >
                    <ZoomIn size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={handleZoomReset}
                    aria-label={t('COMPARE_ZOOM_RESET', locale)}
                    title={`${t('COMPARE_KEY_HINT_RESET', locale)} (0)`}
                    className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-semibold text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    <RotateCcw size={13} />
                  </button>
                </div>
              </div>
            </div>
          </footer>
        </div>
      </div>
    </div>
  );
}
