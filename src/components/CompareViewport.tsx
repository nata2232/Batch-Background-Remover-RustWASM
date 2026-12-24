import {
  type PointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { t } from '../core/i18n';
import type {
  AutoModeReasonCode,
  BatchErrorCode,
  InspectBackdrop,
  Locale,
  MattingMode,
  MattingSettings,
  ResolvedMattingMode,
} from '../core/types';
import { useFocusTrap } from '../hooks/useFocusTrap';
import {
  AlertCircle,
  AlertTriangle,
  Brush,
  Download,
  Loader2,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  SplitSquareHorizontal,
  X,
  ZoomIn,
  ZoomOut,
} from './Icons';

interface CompareViewportProps {
  locale: Locale;
  filename: string;
  width: number;
  height: number;
  originalUrl: string | null;
  cutoutUrl: string | null;
  isLoading: boolean;
  isReprocessing: boolean;
  isBatchRunning?: boolean;
  isDownloading: boolean;
  errorCode?: BatchErrorCode | null;
  onDismissError?: () => void;
  triggerRef?: RefObject<HTMLElement | null>;
  solidBgDetected: boolean;
  currentMattingMode: MattingMode;
  resolvedMattingMode: ResolvedMattingMode;
  autoModeReason: AutoModeReasonCode;
  defaultSolidTolerance: number;
  defaultRemoveInteriorHoles: boolean;
  initialBackdrop: InspectBackdrop;
  onBackdropChange?: (backdrop: InspectBackdrop) => void;
  onClose: () => void;
  onOpenBrush: () => void;
  onDownload: () => void;
  onReprocess: (settings: MattingSettings) => Promise<boolean> | boolean;
}

const BACKDROP_OPTIONS = [
  ['checker', 'BACKDROP_CHECKER', '1'],
  ['black', 'BACKDROP_BLACK', '2'],
  ['white', 'BACKDROP_WHITE', '3'],
  ['neon', 'BACKDROP_NEON', '4'],
] as const;

const TOLERANCE_OPTIONS = [
  [1.7, 'MATTING_TOLERANCE_TIGHT'],
  [1.0, 'MATTING_TOLERANCE_BALANCED'],
  [1.35, 'MATTING_TOLERANCE_STRONG'],
] as const;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'range' && type !== 'checkbox' && type !== 'button';
  }
  return false;
}

export function CompareViewport({
  locale,
  filename,
  width,
  height,
  originalUrl,
  cutoutUrl,
  isLoading,
  isReprocessing,
  isBatchRunning = false,
  isDownloading,
  errorCode = null,
  onDismissError,
  triggerRef,
  solidBgDetected,
  currentMattingMode,
  resolvedMattingMode,
  autoModeReason,
  defaultSolidTolerance,
  defaultRemoveInteriorHoles,
  initialBackdrop,
  onBackdropChange,
  onClose,
  onOpenBrush,
  onDownload,
  onReprocess,
}: CompareViewportProps) {
  const [backdrop, setBackdrop] = useState<InspectBackdrop>(initialBackdrop);
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);
  const [draftMode, setDraftMode] = useState<MattingMode>(currentMattingMode);
  const [draftTolerance, setDraftTolerance] = useState<number>(defaultSolidTolerance);
  const [draftRemoveHoles, setDraftRemoveHoles] = useState<boolean>(defaultRemoveInteriorHoles);
  const [isTuningOpen, setIsTuningOpen] = useState<boolean>(false);

  const modalRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const activePanPointerIdRef = useRef<number | null>(null);
  const activeSplitPointerIdRef = useRef<number | null>(null);
  const imageFrameRef = useRef<HTMLDivElement | null>(null);
  const isDraggingSplitRef = useRef<boolean>(false);
  const tuningPopoverRef = useRef<HTMLDivElement | null>(null);
  const tuningPanelRef = useRef<HTMLElement | null>(null);
  const tuningTriggerRef = useRef<HTMLButtonElement | null>(null);
  const prevReprocessingRef = useRef<boolean>(isReprocessing);
  const tuningPopoverId = useId();

  useFocusTrap({
    isOpen: true,
    containerRef: modalRef,
    triggerRef,
    lockScroll: true,
  });

  useFocusTrap({
    isOpen: isTuningOpen,
    containerRef: tuningPanelRef,
    triggerRef: tuningTriggerRef,
  });

  useEffect(() => {
    setBackdrop(initialBackdrop);
  }, [initialBackdrop]);

  useEffect(() => {
    setDraftMode(currentMattingMode);
  }, [currentMattingMode]);

  // Ensure draftMode reconciles back to committed currentMattingMode whenever reprocessing ends (incl. failure)
  useEffect(() => {
    if (prevReprocessingRef.current && !isReprocessing) {
      setDraftMode(currentMattingMode);
    }
    prevReprocessingRef.current = isReprocessing;
  }, [currentMattingMode, isReprocessing]);

  const selectBackdrop = useCallback(
    (next: InspectBackdrop) => {
      setBackdrop(next);
      onBackdropChange?.(next);
    },
    [onBackdropChange],
  );

  const handleResetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSplitPercent(50);
  }, []);

  const handleZoomIn = useCallback(() => {
    setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))));
  }, []);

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

  // Close fine-tuning popover on outside pointer down
  useEffect(() => {
    if (!isTuningOpen) return;
    const onPointerDownOutside = (event: globalThis.PointerEvent) => {
      if (
        tuningPopoverRef.current &&
        event.target instanceof Node &&
        !tuningPopoverRef.current.contains(event.target)
      ) {
        setIsTuningOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDownOutside);
    return () => window.removeEventListener('pointerdown', onPointerDownOutside);
  }, [isTuningOpen]);

  // Studio keyboard shortcuts: Esc close, 1-4 backdrops, +/- zoom, 0 reset
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (isTuningOpen) {
          setIsTuningOpen(false);
        } else {
          onClose();
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || isEditableTarget(event.target)) {
        return;
      }
      if (event.key === '1') {
        selectBackdrop('checker');
      } else if (event.key === '2') {
        selectBackdrop('black');
      } else if (event.key === '3') {
        selectBackdrop('white');
      } else if (event.key === '4') {
        selectBackdrop('neon');
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        handleZoomIn();
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        handleZoomOut();
      } else if (event.key === '0') {
        event.preventDefault();
        handleResetView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleResetView, handleZoomIn, handleZoomOut, isTuningOpen, onClose, selectBackdrop]);

  const handleStagePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1 && event.button !== 1) return;
    if (activePanPointerIdRef.current !== null || isDraggingSplitRef.current) return;
    activePanPointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may not support capture
    }
    setIsPanning(true);
    dragStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handleStagePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (activePanPointerIdRef.current !== event.pointerId) return;
    const start = dragStartRef.current;
    if (!start) return;
    setPan({
      x: start.panX + (event.clientX - start.x),
      y: start.panY + (event.clientY - start.y),
    });
  };

  const handleStagePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (
      activePanPointerIdRef.current !== null &&
      activePanPointerIdRef.current !== event.pointerId
    ) {
      return;
    }
    activePanPointerIdRef.current = null;
    dragStartRef.current = null;
    setIsPanning(false);
  };

  const updateSplitFromClientX = (clientX: number) => {
    const frame = imageFrameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(Math.round(Math.min(100, Math.max(0, pct))));
  };

  const handleSplitPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (activeSplitPointerIdRef.current !== null) return;
    activeSplitPointerIdRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or detached pointer events may not support capture
    }
    isDraggingSplitRef.current = true;
    setIsDraggingSplit(true);
    updateSplitFromClientX(event.clientX);
  };

  const handleSplitPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDraggingSplitRef.current || activeSplitPointerIdRef.current !== event.pointerId) return;
    event.stopPropagation();
    updateSplitFromClientX(event.clientX);
  };

  const handleSplitPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDraggingSplitRef.current) return;
    if (
      activeSplitPointerIdRef.current !== null &&
      activeSplitPointerIdRef.current !== event.pointerId
    ) {
      return;
    }
    event.stopPropagation();
    activeSplitPointerIdRef.current = null;
    isDraggingSplitRef.current = false;
    setIsDraggingSplit(false);
  };

  const handleSplitKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 1 : 5;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSplitPercent((prev) => Math.max(0, prev - step));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSplitPercent((prev) => Math.min(100, prev + step));
    }
  };

  const triggerReprocess = (nextSettings: MattingSettings) => {
    Promise.resolve(onReprocess(nextSettings))
      .then((succeeded) => {
        if (succeeded === false) {
          setDraftMode(currentMattingMode);
        }
      })
      .catch((err) => {
        console.error('[CompareViewport][reprocess]', err);
        setDraftMode(currentMattingMode);
      });
  };

  const handleSelectMode = (mode: MattingMode) => {
    setDraftMode(mode);
    if (currentMattingMode !== mode) {
      triggerReprocess({
        mode,
        solidTolerance: draftTolerance,
        removeInteriorHoles: draftRemoveHoles,
      });
    }
  };

  const handleSelectTolerance = (val: number) => {
    setDraftMode('solid_graphic');
    setDraftTolerance(val);
    triggerReprocess({
      mode: 'solid_graphic',
      solidTolerance: val,
      removeInteriorHoles: draftRemoveHoles,
    });
  };

  const handleToggleRemoveHoles = (next: boolean) => {
    setDraftMode('solid_graphic');
    setDraftRemoveHoles(next);
    triggerReprocess({
      mode: 'solid_graphic',
      solidTolerance: draftTolerance,
      removeInteriorHoles: next,
    });
  };

  const isSolidEffective =
    draftMode === 'solid_graphic' ||
    (draftMode === 'auto' && resolvedMattingMode === 'solid_graphic');

  const backdropStyle =
    backdrop === 'black'
      ? { backgroundColor: 'var(--inspect-black)' }
      : backdrop === 'white'
        ? { backgroundColor: 'var(--inspect-white)' }
        : backdrop === 'neon'
          ? { backgroundColor: 'var(--inspect-neon)' }
          : undefined;

  const inverseZoom = 1 / zoom;
  const hasNotice =
    !isReprocessing &&
    (autoModeReason === 'MANUAL_SOLID_FALLBACK_PHOTO' ||
      (solidBgDetected && currentMattingMode === 'photo_ai'));

  return (
    <div
      ref={modalRef}
      tabIndex={-1}
      data-testid="compare-viewport-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('COMPARE_MODAL_TITLE', locale)}
      className="animate-studio-fade-in fixed inset-0 z-50 flex flex-col overflow-hidden bg-[var(--bg-canvas)] outline-none"
    >
      {/* Single Sleek Top Studio Header Bar (52px desktop) */}
      <header className="studio-glass-header relative z-30 flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-4">
        {/* Left: File identity + dimensions + live Auto mode badge */}
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-text)]">
            <SplitSquareHorizontal size={15} />
          </span>

          <div className="flex min-w-0 items-center gap-2">
            <h2
              title={filename}
              className="max-w-[130px] truncate text-xs font-semibold text-[var(--text-primary)] sm:max-w-[190px] xl:max-w-[260px]"
            >
              {filename}
            </h2>
            {width > 0 && height > 0 && (
              <span className="font-mono-metrics hidden shrink-0 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/80 px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] sm:inline-flex">
                {width} × {height}
              </span>
            )}
          </div>

          {currentMattingMode === 'auto' && !isReprocessing && (
            <span
              data-testid="compare-auto-resolved-badge"
              title={t(autoModeReason, locale)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
              style={{
                borderColor:
                  resolvedMattingMode === 'solid_graphic'
                    ? 'rgba(59, 130, 246, 0.4)'
                    : 'rgba(16, 185, 129, 0.4)',
                backgroundColor:
                  resolvedMattingMode === 'solid_graphic'
                    ? 'var(--accent-soft)'
                    : 'var(--status-ok-soft)',
                color:
                  resolvedMattingMode === 'solid_graphic'
                    ? 'var(--accent-text)'
                    : 'var(--status-ok)',
              }}
            >
              <Sparkles size={11} />
              {resolvedMattingMode === 'solid_graphic'
                ? t('MATTING_AUTO_RESOLVED_SOLID', locale)
                : t('MATTING_AUTO_RESOLVED_PHOTO', locale)}
            </span>
          )}
        </div>

        {/* Center: 1-Click Compact Mode Segmented Pill + Solid Fine-Tune Popover */}
        <div
          ref={tuningPopoverRef}
          data-testid="compare-matting-bar"
          className="relative flex items-center gap-1.5"
        >
          <div className="inline-flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/90 p-0.5">
            <button
              type="button"
              data-testid="compare-mode-auto"
              disabled={isReprocessing || isLoading || isBatchRunning}
              onClick={() => handleSelectMode('auto')}
              aria-label={t('MATTING_MODE_AUTO', locale)}
              aria-pressed={draftMode === 'auto'}
              className="min-h-[36px] cursor-pointer rounded-md px-2.5 text-[11px] font-semibold whitespace-nowrap transition disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: draftMode === 'auto' ? 'var(--cta-primary-bg)' : 'transparent',
                color: draftMode === 'auto' ? '#FFFFFF' : 'var(--text-secondary)',
              }}
            >
              {t('MATTING_MODE_AUTO', locale)}
            </button>

            <button
              type="button"
              data-testid="compare-mode-photo"
              disabled={isReprocessing || isLoading || isBatchRunning}
              onClick={() => handleSelectMode('photo_ai')}
              aria-label={t('MATTING_MODE_PHOTO_AI', locale)}
              aria-pressed={draftMode === 'photo_ai'}
              className="min-h-[36px] cursor-pointer rounded-md px-2.5 text-[11px] font-semibold whitespace-nowrap transition disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor: draftMode === 'photo_ai' ? 'var(--cta-primary-bg)' : 'transparent',
                color: draftMode === 'photo_ai' ? '#FFFFFF' : 'var(--text-secondary)',
              }}
            >
              {t('MATTING_MODE_PHOTO_AI', locale)}
            </button>

            <button
              type="button"
              data-testid="compare-mode-solid"
              disabled={isReprocessing || isLoading || isBatchRunning}
              onClick={() => handleSelectMode('solid_graphic')}
              aria-label={`${t('BATCH_CARD_MODE_SOLID', locale)} — ${t('MATTING_MODE_SOLID_GRAPHIC', locale)}`}
              title={t('MATTING_MODE_SOLID_GRAPHIC', locale)}
              aria-pressed={draftMode === 'solid_graphic'}
              className="min-h-[36px] cursor-pointer rounded-md px-2.5 text-[11px] font-semibold whitespace-nowrap transition disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                backgroundColor:
                  draftMode === 'solid_graphic' ? 'var(--cta-primary-bg)' : 'transparent',
                color: draftMode === 'solid_graphic' ? '#FFFFFF' : 'var(--text-secondary)',
              }}
            >
              {t('BATCH_CARD_MODE_SOLID', locale)}
            </button>
          </div>

          <button
            ref={tuningTriggerRef}
            type="button"
            disabled={isLoading || isBatchRunning}
            onClick={() => setIsTuningOpen((prev) => !prev)}
            aria-label={t('COMPARE_RECUT_BTN', locale)}
            aria-expanded={isTuningOpen}
            aria-controls={tuningPopoverId}
            title={t('COMPARE_RECUT_POPOVER_TITLE', locale)}
            className="relative inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border px-2 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              borderColor:
                isTuningOpen || isSolidEffective ? 'var(--accent-primary)' : 'var(--border-subtle)',
              backgroundColor: isTuningOpen ? 'var(--accent-soft)' : 'var(--bg-elevated)',
              color:
                isTuningOpen || isSolidEffective ? 'var(--text-primary)' : 'var(--text-secondary)',
            }}
          >
            <SlidersHorizontal size={15} />
            {isSolidEffective && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]"
              />
            )}
          </button>

          {/* Floating Glass Fine-Tuning Popover for Solid / Graphic BG Recut */}
          {isTuningOpen && (
            <section
              ref={tuningPanelRef}
              id={tuningPopoverId}
              tabIndex={-1}
              aria-label={t('COMPARE_RECUT_POPOVER_TITLE', locale)}
              className="studio-glass-panel animate-studio-scale-in absolute top-[calc(100%+8px)] left-0 z-40 w-[min(300px,calc(100vw-24px))] rounded-xl p-3.5 outline-none sm:right-0 sm:left-auto"
            >
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-2.5">
                <div>
                  <p className="text-xs font-semibold text-[var(--text-primary)]">
                    {t('COMPARE_RECUT_POPOVER_TITLE', locale)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    {t('MATTING_MODE_SOLID_GRAPHIC', locale)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsTuningOpen(false)}
                  aria-label={t('COMPARE_RECUT_POPOVER_CLOSE', locale)}
                  className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="mt-3 space-y-3">
                <div>
                  <p className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {t('MATTING_TOLERANCE_LABEL', locale)}
                  </p>
                  <div className="grid grid-cols-3 gap-1.5">
                    {TOLERANCE_OPTIONS.map(([val, key]) => {
                      const active = Math.abs(draftTolerance - val) < 0.05;
                      return (
                        <button
                          key={val}
                          type="button"
                          disabled={isReprocessing || isLoading || isBatchRunning}
                          onClick={() => handleSelectTolerance(val)}
                          aria-label={t(key, locale)}
                          aria-pressed={active}
                          className="min-h-[36px] cursor-pointer rounded-lg border px-2 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50"
                          style={{
                            borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                            backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                            color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                        >
                          {t(key, locale)}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <label className="flex min-h-[36px] cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] transition hover:border-[var(--border-strong)]">
                  <input
                    type="checkbox"
                    disabled={isReprocessing || isLoading || isBatchRunning}
                    checked={draftRemoveHoles}
                    onChange={(e) => handleToggleRemoveHoles(e.target.checked)}
                    className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent-primary)]"
                  />
                  <span>{t('MATTING_REMOVE_INNER_HOLES', locale)}</span>
                </label>

                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {t('MATTING_SOLID_HINT', locale)}
                </p>
              </div>
            </section>
          )}
        </div>

        {/* Right: Refine with Brush + Download + Close */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            data-testid="compare-open-brush-btn"
            disabled={isLoading || isReprocessing || isBatchRunning}
            onClick={onOpenBrush}
            aria-label={t('COMPARE_OPEN_BRUSH_BTN', locale)}
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Brush size={14} className="text-[var(--accent-text)]" />
            <span>{t('COMPARE_OPEN_BRUSH_BTN', locale)}</span>
          </button>

          <button
            type="button"
            data-testid="compare-download-btn"
            disabled={isLoading || isDownloading || isReprocessing}
            onClick={onDownload}
            aria-label={t('COMPARE_DOWNLOAD_BTN', locale)}
            className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--cta-primary-bg)] px-3.5 text-xs font-semibold text-white transition hover:bg-[var(--cta-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isDownloading ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Download size={14} />
            )}
            <span>{t('COMPARE_DOWNLOAD_BTN', locale)}</span>
          </button>

          <button
            type="button"
            data-testid="compare-close-btn"
            onClick={onClose}
            aria-label={t('COMPARE_CLOSE_BTN', locale)}
            title={`${t('COMPARE_CLOSE_BTN', locale)} (Esc)`}
            className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)]"
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {/* In-Modal Error Banner (never hidden behind z-50 fullscreen modal) */}
      {errorCode && (
        <div
          data-testid="compare-error-banner"
          role="alert"
          className="animate-studio-fade-in z-30 flex items-center justify-between gap-3 border-b border-[var(--status-error)]/40 bg-[var(--status-error-soft)] px-4 py-2 text-xs font-medium text-[var(--status-error-text)]"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle size={14} className="shrink-0" />
            <span>{t(errorCode, locale)}</span>
          </span>
          {onDismissError && (
            <button
              type="button"
              onClick={onDismissError}
              aria-label={t('BATCH_EXPORT_DISMISS', locale)}
              className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg text-[var(--status-error-text)] transition hover:bg-[var(--status-error)]/15"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {/* Main Workspace Area: Edge-to-Edge Lightbox Stage + Floating Bottom Studio Dock */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div
          ref={stageRef}
          data-testid="compare-stage"
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onPointerCancel={handleStagePointerUp}
          className={`relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden select-none ${
            backdrop === 'checker' ? 'bg-inspect-checker' : ''
          }`}
          style={{
            ...backdropStyle,
            cursor: isPanning ? 'grabbing' : zoom > 1 ? 'grab' : 'default',
          }}
        >
          {/* Floating Corner Original / Cutout Labels */}
          <span className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-glass-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] backdrop-blur-md">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-secondary)]" />
            {t('COMPARE_BEFORE_LABEL', locale)}
          </span>

          <span className="pointer-events-none absolute top-3 right-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-glass-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--status-ok)] backdrop-blur-md">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--status-ok)]" />
            {t('COMPARE_AFTER_LABEL', locale)}
          </span>

          {/* Contextual Top-Center Floating Notices (Auto-fallback / Solid-BG Tip) */}
          {hasNotice && (
            <div className="pointer-events-none absolute top-12 left-1/2 z-20 flex max-w-[calc(100%-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 sm:top-3 sm:max-w-[calc(100%-210px)]">
              {autoModeReason === 'MANUAL_SOLID_FALLBACK_PHOTO' && (
                <span
                  data-testid="compare-solid-fallback-notice"
                  className="studio-glass-panel inline-flex items-center gap-1.5 rounded-full border-[var(--status-warn)]/50 px-3 py-1 text-[11px] font-medium text-[var(--status-warn)]"
                >
                  <AlertTriangle size={13} />
                  {t('MANUAL_SOLID_FALLBACK_PHOTO', locale)}
                </span>
              )}

              {solidBgDetected && currentMattingMode === 'photo_ai' && (
                <span
                  data-testid="compare-solid-tip"
                  className="studio-glass-panel inline-flex items-center gap-1.5 rounded-full border-[var(--status-warn)]/50 px-3 py-1 text-[11px] font-medium text-[var(--status-warn)]"
                >
                  <Sparkles size={13} />
                  {t('MATTING_SOLID_DETECTED_TIP', locale)}
                </span>
              )}
            </div>
          )}

          {/* Full-Resolution Split Image Viewport */}
          {isLoading || !cutoutUrl ? (
            <div className="studio-glass-panel inline-flex items-center gap-2.5 rounded-xl px-4 py-3 text-xs font-medium text-[var(--text-primary)]">
              <Loader2 size={16} className="animate-spin text-[var(--accent-text)]" />
              <span>{t('COMPARE_LOADING', locale)}</span>
            </div>
          ) : (
            <div
              ref={imageFrameRef}
              className="relative"
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transformOrigin: 'center center',
              }}
            >
              {/* After: Full-res Cutout */}
              <img
                data-testid="compare-after-img"
                src={cutoutUrl}
                alt={t('COMPARE_AFTER_LABEL', locale)}
                draggable={false}
                className="block h-auto w-auto max-h-[60dvh] max-w-[94vw] object-contain md:max-h-[calc(100dvh-148px)]"
              />

              {/* Before: Original Image clipped to splitPercent */}
              {originalUrl && (
                <img
                  data-testid="compare-before-img"
                  src={originalUrl}
                  alt={t('COMPARE_BEFORE_LABEL', locale)}
                  draggable={false}
                  className="pointer-events-none absolute inset-0 h-full w-full object-contain"
                  style={{
                    clipPath: `inset(0 ${100 - splitPercent}% 0 0)`,
                  }}
                />
              )}

              {/* Interactive Vertical Split Divider & Circular Studio Grip */}
              <div
                role="slider"
                tabIndex={0}
                aria-label={t('COMPARE_SPLIT_HINT', locale)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={splitPercent}
                onPointerDown={handleSplitPointerDown}
                onPointerMove={handleSplitPointerMove}
                onPointerUp={handleSplitPointerUp}
                onPointerCancel={handleSplitPointerUp}
                onKeyDown={handleSplitKeyDown}
                className="group absolute inset-y-0 z-10 w-8 -translate-x-1/2 cursor-ew-resize touch-none outline-none"
                style={{ left: `${splitPercent}%` }}
              >
                <div
                  className="pointer-events-none absolute inset-y-0 left-1/2 w-[2px] bg-white/95"
                  style={{
                    transform: `translateX(-50%) scaleX(${inverseZoom})`,
                    boxShadow: '0 0 0 1px rgba(0,0,0,0.45), 0 0 10px rgba(0,0,0,0.85)',
                  }}
                />

                <div
                  className="pointer-events-none absolute top-1/2 left-1/2 flex h-9 w-9 items-center justify-center rounded-full border border-white/85 bg-[#0B0D12]/85 text-white shadow-[0_6px_20px_rgba(0,0,0,0.65)] backdrop-blur-md transition-colors group-hover:border-[var(--accent-primary)] group-focus-visible:ring-2 group-focus-visible:ring-[var(--accent-primary)]"
                  style={{
                    transform: `translate(-50%, -50%) scale(${inverseZoom * (isDraggingSplit ? 1.08 : 1)})`,
                  }}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    focusable="false"
                  >
                    <path
                      d="M5.5 4.5L2.5 8L5.5 11.5M10.5 4.5L13.5 8L10.5 11.5"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
              </div>
            </div>
          )}

          {/* Frosted Reprocessing Overlay */}
          {isReprocessing && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-[var(--bg-canvas)]/55 backdrop-blur-[3px]">
              <div className="studio-glass-panel inline-flex items-center gap-2.5 rounded-full px-4 py-2 text-xs font-semibold text-[var(--text-primary)]">
                <Loader2 size={15} className="animate-spin text-[var(--accent-text)]" />
                <span>{t('MATTING_RECUTTING', locale)}</span>
              </div>
            </div>
          )}
        </div>

        {/* Floating Bottom Glass Studio Dock (grounded bar on < md, full-width centered 1-row floating pill on >= xl) */}
        <div className="z-20 shrink-0 md:pointer-events-none md:absolute md:inset-x-4 md:bottom-4 md:flex md:justify-center">
          <footer className="border-t border-[var(--border-subtle)] bg-[var(--bg-glass-elevated)] px-3 py-2 backdrop-blur-md md:pointer-events-auto md:w-fit md:max-w-full md:rounded-2xl md:border md:px-3 md:py-1.5 md:shadow-[var(--shadow-studio-lg)]">
            <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-2 xl:flex-nowrap">
              {/* Before / After Split Slider */}
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] sm:inline">
                  {t('COMPARE_BEFORE_LABEL', locale)}
                </span>
                <input
                  data-testid="compare-split-slider"
                  type="range"
                  min={0}
                  max={100}
                  value={splitPercent}
                  aria-label={t('COMPARE_SPLIT_HINT', locale)}
                  onChange={(e) => setSplitPercent(Number.parseInt(e.target.value, 10))}
                  className="studio-range w-24"
                />
                <span className="font-mono-metrics min-w-[34px] text-right text-[11px] font-semibold text-[var(--text-primary)]">
                  {splitPercent}%
                </span>
                <span className="hidden text-[11px] font-medium whitespace-nowrap text-[var(--status-ok)] sm:inline">
                  {t('COMPARE_AFTER_LABEL', locale)}
                </span>
              </div>

              <span
                aria-hidden="true"
                className="hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] xl:block"
              />

              {/* Backdrop Swatch Pills */}
              <fieldset
                className="flex shrink-0 items-center gap-1 border-0 p-0"
                aria-label={t('BATCH_BACKDROP_LABEL', locale)}
              >
                {BACKDROP_OPTIONS.map(([id, labelKey, shortcut]) => {
                  const active = backdrop === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`compare-backdrop-${id}`}
                      onClick={() => selectBackdrop(id)}
                      aria-label={t(labelKey, locale)}
                      aria-pressed={active}
                      title={`${t(labelKey, locale)} (${shortcut})`}
                      className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-[11px] font-semibold whitespace-nowrap transition"
                      style={{
                        borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                        backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 rounded-full border border-white/25 ${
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
                      <span className="hidden sm:inline">{t(labelKey, locale)}</span>
                    </button>
                  );
                })}
              </fieldset>

              <span
                aria-hidden="true"
                className="hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] xl:block"
              />

              {/* Zoom Controls */}
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="compare-zoom-out"
                  onClick={handleZoomOut}
                  aria-label={t('MODAL_ZOOM_OUT', locale)}
                  title={`${t('MODAL_ZOOM_OUT', locale)} (-)`}
                  className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                >
                  <ZoomOut size={14} />
                </button>

                <span className="font-mono-metrics min-w-[44px] text-center text-xs font-semibold text-[var(--text-primary)]">
                  {Math.round(zoom * 100)}%
                </span>

                <button
                  type="button"
                  data-testid="compare-zoom-in"
                  onClick={handleZoomIn}
                  aria-label={t('MODAL_ZOOM_IN', locale)}
                  title={`${t('MODAL_ZOOM_IN', locale)} (+)`}
                  className="inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
                >
                  <ZoomIn size={14} />
                </button>

                <button
                  type="button"
                  data-testid="compare-zoom-reset"
                  onClick={handleResetView}
                  aria-label={`${t('MODAL_ZOOM_FIT', locale)} (${t('COMPARE_ZOOM_RESET', locale)})`}
                  title={`${t('COMPARE_KEY_HINT_RESET', locale)} (0)`}
                  className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-semibold whitespace-nowrap text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw size={13} />
                  <span>{t('MODAL_ZOOM_FIT', locale)}</span>
                </button>
              </div>

              {/* Subtle Keyboard Hint Chip */}
              <div
                title={t('MODAL_SHORTCUTS_TITLE', locale)}
                className="hidden shrink-0 items-center gap-1 border-l border-[var(--border-subtle)] pl-2.5 xl:flex"
              >
                <kbd className="studio-kbd">Esc</kbd>
                <kbd className="studio-kbd">1-4</kbd>
                <kbd className="studio-kbd">+/-</kbd>
                <kbd className="studio-kbd">0</kbd>
              </div>
            </div>
          </footer>
        </div>
      </div>
    </div>
  );
}
