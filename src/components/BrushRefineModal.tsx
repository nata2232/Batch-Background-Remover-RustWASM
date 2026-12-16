import {
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  type WheelEvent,
} from 'react';
import { brushBufferStore } from '../core/brushBufferStore';
import { t } from '../core/i18n';
import type { BrushPatchResult, BrushToolMode, InspectBackdrop, Locale } from '../core/types';

export interface BrushSessionMeta {
  width: number;
  height: number;
  bufferToken: number;
}

interface BrushRefineModalProps {
  locale: Locale;
  filename: string;
  initialBackdrop: InspectBackdrop;
  sessionMeta: BrushSessionMeta | null;
  isLoading: boolean;
  isSaving: boolean;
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

function brushOverlayColor(mode: BrushToolMode): string {
  if (mode === 'keep') return '#10B9818C';
  if (mode === 'erase') return '#EF44448C';
  return '#3B82F68C';
}

export function BrushRefineModal({
  locale,
  filename,
  initialBackdrop,
  sessionMeta,
  isLoading,
  isSaving,
  onApplyStroke,
  onUndo,
  onCommit,
  onCancel,
}: BrushRefineModalProps) {
  const [tool, setTool] = useState<ActiveTool>('smart_edge');
  const [radius, setRadius] = useState<number>(32);
  const [hardness, setHardness] = useState<number>(75);
  const [backdrop, setBackdrop] = useState<InspectBackdrop>(initialBackdrop);
  const [showOriginal, setShowOriginal] = useState<boolean>(false);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [canUndo, setCanUndo] = useState<boolean>(false);
  const [isApplyingStroke, setIsApplyingStroke] = useState<boolean>(false);
  const [lastStrokeMs, setLastStrokeMs] = useState<number | null>(null);

  const origCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cutoutCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokePointsRef = useRef<number[]>([]);
  const isDrawingRef = useRef<boolean>(false);
  const panStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  // Paint initial full-resolution Original + Cutout RGBA once from off-React-state store,
  // releasing the raw JS ArrayBuffers immediately and zeroing canvas surfaces on cleanup.
  useEffect(() => {
    if (!sessionMeta) return;
    const buffers = brushBufferStore.takeInitialBuffers(sessionMeta.bufferToken);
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

    return () => {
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
    if (!canUndo || isApplyingStroke || isSaving) return;
    setIsApplyingStroke(true);
    try {
      const patch = await onUndo();
      paintDirtyPatch(patch);
    } finally {
      setIsApplyingStroke(false);
    }
  }, [canUndo, isApplyingStroke, isSaving, onUndo, paintDirtyPatch]);

  // Keyboard shortcuts: Ctrl+Z Undo, [ / ] Brush size, 1/2/3 tool mode, Escape close
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isSaving) {
        onCancel();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        void handleUndoClick();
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
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndoClick, isSaving, onCancel]);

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

  const clearOverlay = () => {
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };

  const handleStageWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 0.87;
    setZoom((prev) => Math.min(4, Math.max(0.5, Number((prev * factor).toFixed(2)))));
  };

  const handleCanvasPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!sessionMeta || isApplyingStroke || isSaving) return;
    event.currentTarget.setPointerCapture(event.pointerId);

    if (tool === 'pan' || event.button === 1) {
      panStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      return;
    }

    const pt = clientToImageCoords(event.clientX, event.clientY);
    if (!pt) return;
    isDrawingRef.current = true;
    strokePointsRef.current = [pt[0], pt[1]];
    drawOverlayStroke(strokePointsRef.current, tool);
  };

  const handleCanvasPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (panStartRef.current) {
      setPan({
        x: panStartRef.current.panX + (event.clientX - panStartRef.current.x),
        y: panStartRef.current.panY + (event.clientY - panStartRef.current.y),
      });
      return;
    }
    if (!isDrawingRef.current || tool === 'pan') return;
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
      drawOverlayStroke(pts, tool);
    }
  };

  const finishStroke = async () => {
    if (panStartRef.current) {
      panStartRef.current = null;
      return;
    }
    if (!isDrawingRef.current || tool === 'pan') return;
    isDrawingRef.current = false;
    const points = strokePointsRef.current.slice();
    strokePointsRef.current = [];
    clearOverlay();

    if (points.length < 2) return;
    setIsApplyingStroke(true);
    try {
      const patch = await onApplyStroke({
        points,
        radius,
        mode: tool,
        hardness: hardness / 100,
      });
      paintDirtyPatch(patch);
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

  return (
    <div
      data-testid="brush-refine-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('BRUSH_MODAL_TITLE', locale)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-xs"
    >
      <div className="flex h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              {t('BRUSH_MODAL_TITLE', locale)}
            </h2>
            <p className="font-mono-metrics text-xs text-[var(--text-secondary)]">
              {filename}
              {sessionMeta ? ` · ${sessionMeta.width}×${sessionMeta.height}` : ''}
              {lastStrokeMs !== null
                ? ` · ${t('BRUSH_LAST_STROKE_MS', locale)}: ${lastStrokeMs}ms`
                : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="brush-undo-btn"
              disabled={!canUndo || isApplyingStroke || isSaving}
              onClick={() => void handleUndoClick()}
              aria-label={t('BRUSH_UNDO_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-40"
            >
              {t('BRUSH_UNDO_BTN', locale)}
            </button>

            <button
              type="button"
              data-testid="brush-cancel-btn"
              disabled={isSaving}
              onClick={onCancel}
              aria-label={t('BRUSH_CANCEL_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {t('BRUSH_CANCEL_BTN', locale)}
            </button>

            <button
              type="button"
              data-testid="brush-save-btn"
              disabled={isLoading || isSaving || isApplyingStroke || !sessionMeta}
              onClick={() => void onCommit()}
              aria-label={t('BRUSH_SAVE_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-4 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {isSaving ? t('BRUSH_SAVING', locale) : t('BRUSH_SAVE_BTN', locale)}
            </button>
          </div>
        </header>

        {/* Tool Controls Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-5 py-2.5">
          {/* Brush Modes */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['keep', 'BRUSH_TOOL_KEEP', 'var(--status-ok)'],
                ['erase', 'BRUSH_TOOL_ERASE', 'var(--status-error)'],
                ['smart_edge', 'BRUSH_TOOL_SMART_EDGE', 'var(--accent-primary)'],
                ['pan', 'BRUSH_TOOL_PAN', 'var(--text-secondary)'],
              ] as const
            ).map(([id, labelKey, dotColor]) => {
              const active = tool === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`brush-tool-${id}`}
                  onClick={() => setTool(id)}
                  aria-label={t(labelKey, locale)}
                  className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 rounded-md border px-3 text-xs font-semibold transition"
                  style={{
                    borderColor: active ? dotColor : 'var(--border-subtle)',
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: dotColor }}
                  />
                  {t(labelKey, locale)}
                </button>
              );
            })}
          </div>

          {/* Size & Hardness Sliders */}
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <span>{t('BRUSH_SIZE_LABEL', locale)}</span>
              <input
                data-testid="brush-size-slider"
                type="range"
                min={6}
                max={160}
                value={radius}
                onChange={(e) => setRadius(Number.parseInt(e.target.value, 10))}
                className="w-24 accent-[var(--accent-primary)]"
              />
              <span className="font-mono-metrics w-9 text-right text-[var(--text-primary)]">
                {radius}px
              </span>
            </label>

            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              <span>{t('BRUSH_HARDNESS_LABEL', locale)}</span>
              <input
                data-testid="brush-hardness-slider"
                type="range"
                min={20}
                max={98}
                value={hardness}
                onChange={(e) => setHardness(Number.parseInt(e.target.value, 10))}
                className="w-20 accent-[var(--accent-primary)]"
              />
              <span className="font-mono-metrics w-9 text-right text-[var(--text-primary)]">
                {hardness}%
              </span>
            </label>

            <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <input
                data-testid="brush-show-original"
                type="checkbox"
                checked={showOriginal}
                onChange={(e) => setShowOriginal(e.target.checked)}
              />
              {t('BRUSH_SHOW_ORIGINAL', locale)}
            </label>
          </div>
        </div>

        {/* Interactive Canvas Stage */}
        <div
          onWheel={handleStageWheel}
          className={`relative flex flex-1 items-center justify-center overflow-hidden select-none ${
            backdrop === 'checker' ? 'bg-inspect-checker' : ''
          }`}
          style={backdropStyle}
        >
          {isLoading || !sessionMeta ? (
            <p className="rounded-lg bg-[#0B0D12]/80 px-4 py-2 text-xs font-medium text-[var(--text-primary)]">
              {t('BRUSH_LOADING_SESSION', locale)}
            </p>
          ) : (
            <div
              className="relative"
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: 'center center',
              }}
            >
              {/* Underlying original RGB canvas (shown when toggling Original reference) */}
              <canvas
                ref={origCanvasRef}
                className="pointer-events-none block max-h-[68vh] max-w-[88vw] object-contain"
                style={{ opacity: showOriginal ? 1 : 0 }}
              />

              {/* Live Straight-Alpha Cutout Canvas (updated strictly on Dirty ROI via putImageData) */}
              <canvas
                ref={cutoutCanvasRef}
                data-testid="brush-cutout-canvas"
                className="pointer-events-none absolute inset-0 h-full w-full"
                style={{ opacity: showOriginal ? 0.15 : 1 }}
              />

              {/* Interactive Brush Stroke Overlay Canvas */}
              <canvas
                ref={overlayCanvasRef}
                data-testid="brush-overlay-canvas"
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={() => void finishStroke()}
                onPointerCancel={() => void finishStroke()}
                className="absolute inset-0 h-full w-full touch-none"
                style={{ cursor: tool === 'pan' ? 'grab' : 'crosshair' }}
              />
            </div>
          )}
        </div>

        {/* Bottom Backdrop + Zoom Controls */}
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2.5">
          <fieldset
            className="flex flex-wrap items-center gap-1.5 border-0 p-0"
            aria-label="Inspect backdrop color"
          >
            {(
              [
                ['checker', 'BACKDROP_CHECKER'],
                ['black', 'BACKDROP_BLACK'],
                ['white', 'BACKDROP_WHITE'],
                ['neon', 'BACKDROP_NEON'],
              ] as const
            ).map(([id, labelKey]) => (
              <button
                key={id}
                type="button"
                data-testid={`brush-backdrop-${id}`}
                onClick={() => setBackdrop(id)}
                aria-label={t(labelKey, locale)}
                className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition"
                style={{
                  borderColor: backdrop === id ? 'var(--accent-primary)' : 'var(--border-subtle)',
                  backgroundColor: backdrop === id ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                  color: 'var(--text-primary)',
                }}
              >
                {t(labelKey, locale)}
              </button>
            ))}
          </fieldset>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              aria-label="Zoom out"
              className="font-mono-metrics min-h-[36px] min-w-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-semibold text-[var(--text-primary)]"
            >
              -
            </button>
            <span className="font-mono-metrics min-w-[46px] text-center text-xs text-[var(--text-primary)]">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
              aria-label="Zoom in"
              className="font-mono-metrics min-h-[36px] min-w-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs font-semibold text-[var(--text-primary)]"
            >
              +
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              aria-label={t('COMPARE_ZOOM_RESET', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {t('COMPARE_ZOOM_RESET', locale)}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
