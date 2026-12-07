import { type PointerEvent, useEffect, useRef, useState, type WheelEvent } from 'react';
import { t } from '../core/i18n';
import type {
  AutoModeReasonCode,
  InspectBackdrop,
  Locale,
  MattingMode,
  MattingSettings,
  ResolvedMattingMode,
} from '../core/types';

interface CompareViewportProps {
  locale: Locale;
  filename: string;
  width: number;
  height: number;
  originalUrl: string | null;
  cutoutUrl: string | null;
  isLoading: boolean;
  isReprocessing: boolean;
  isDownloading: boolean;
  solidBgDetected: boolean;
  currentMattingMode: MattingMode;
  resolvedMattingMode: ResolvedMattingMode;
  autoModeReason: AutoModeReasonCode;
  defaultSolidTolerance: number;
  defaultRemoveInteriorHoles: boolean;
  initialBackdrop: InspectBackdrop;
  onClose: () => void;
  onOpenBrush: () => void;
  onDownload: () => void;
  onReprocess: (settings: MattingSettings) => void;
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
  isDownloading,
  solidBgDetected,
  currentMattingMode,
  resolvedMattingMode,
  autoModeReason,
  defaultSolidTolerance,
  defaultRemoveInteriorHoles,
  initialBackdrop,
  onClose,
  onOpenBrush,
  onDownload,
  onReprocess,
}: CompareViewportProps) {
  const [backdrop, setBackdrop] = useState<InspectBackdrop>(initialBackdrop);
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [draftMode, setDraftMode] = useState<MattingMode>(currentMattingMode);
  const [draftTolerance, setDraftTolerance] = useState<number>(defaultSolidTolerance);
  const [draftRemoveHoles, setDraftRemoveHoles] = useState<boolean>(defaultRemoveInteriorHoles);
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  useEffect(() => {
    setDraftMode(currentMattingMode);
  }, [currentMattingMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const factor = event.deltaY < 0 ? 1.15 : 0.87;
    setZoom((prev) => Math.min(4, Math.max(0.5, Number((prev * factor).toFixed(2)))));
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    setPan({
      x: start.panX + (event.clientX - start.x),
      y: start.panY + (event.clientY - start.y),
    });
  };

  const handlePointerUp = () => {
    dragStartRef.current = null;
  };

  const handleResetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSplitPercent(50);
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
      data-testid="compare-viewport-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('COMPARE_MODAL_TITLE', locale)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
    >
      <div className="flex h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              {t('COMPARE_MODAL_TITLE', locale)}
            </h2>
            <p className="font-mono-metrics text-xs text-[var(--text-secondary)]">
              {filename} · {width}×{height} · {Math.round(zoom * 100)}%
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="compare-open-brush-btn"
              disabled={isLoading}
              onClick={onOpenBrush}
              aria-label={t('COMPARE_OPEN_BRUSH_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md bg-[var(--accent-primary)] px-3.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {t('COMPARE_OPEN_BRUSH_BTN', locale)}
            </button>

            <button
              type="button"
              data-testid="compare-download-btn"
              disabled={isLoading || isDownloading}
              onClick={onDownload}
              aria-label={t('COMPARE_DOWNLOAD_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
            >
              {t('COMPARE_DOWNLOAD_BTN', locale)}
            </button>

            <button
              type="button"
              data-testid="compare-close-btn"
              onClick={onClose}
              aria-label={t('COMPARE_CLOSE_BTN', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-semibold text-[var(--text-secondary)] transition hover:border-[var(--status-error)] hover:text-[var(--text-primary)]"
            >
              {t('COMPARE_CLOSE_BTN', locale)}
            </button>
          </div>
        </header>

        {/* Controls strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-5 py-2.5">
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
                data-testid={`compare-backdrop-${id}`}
                onClick={() => setBackdrop(id)}
                aria-label={t(labelKey, locale)}
                className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition"
                style={{
                  borderColor: backdrop === id ? 'var(--accent-primary)' : 'var(--border-subtle)',
                  backgroundColor: backdrop === id ? 'var(--accent-primary)' : 'var(--bg-surface)',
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
              data-testid="compare-zoom-out"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              aria-label="Zoom out"
              className="font-mono-metrics min-h-[36px] min-w-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-semibold text-[var(--text-primary)]"
            >
              -
            </button>
            <span className="font-mono-metrics min-w-[46px] text-center text-xs text-[var(--text-primary)]">
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              data-testid="compare-zoom-in"
              onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
              aria-label="Zoom in"
              className="font-mono-metrics min-h-[36px] min-w-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-semibold text-[var(--text-primary)]"
            >
              +
            </button>
            <button
              type="button"
              data-testid="compare-zoom-reset"
              onClick={handleResetView}
              aria-label={t('COMPARE_ZOOM_RESET', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {t('COMPARE_ZOOM_RESET', locale)}
            </button>
          </div>
        </div>

        {/* Instant Cutout Mode & Solid-BG Re-cut Strip */}
        <div
          data-testid="compare-matting-bar"
          className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[var(--text-secondary)]">
              {t('MATTING_MODE_LABEL', locale)}:
            </span>
            <button
              type="button"
              data-testid="compare-mode-auto"
              disabled={isReprocessing || isLoading}
              onClick={() => {
                setDraftMode('auto');
                if (currentMattingMode !== 'auto') {
                  onReprocess({
                    mode: 'auto',
                    solidTolerance: draftTolerance,
                    removeInteriorHoles: draftRemoveHoles,
                  });
                }
              }}
              aria-label={t('MATTING_MODE_AUTO', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  draftMode === 'auto' ? 'var(--accent-primary)' : 'var(--border-subtle)',
                backgroundColor:
                  draftMode === 'auto' ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_AUTO', locale)}
            </button>
            <button
              type="button"
              data-testid="compare-mode-photo"
              disabled={isReprocessing || isLoading}
              onClick={() => {
                setDraftMode('photo_ai');
                if (currentMattingMode !== 'photo_ai') {
                  onReprocess({
                    mode: 'photo_ai',
                    solidTolerance: draftTolerance,
                    removeInteriorHoles: draftRemoveHoles,
                  });
                }
              }}
              aria-label={t('MATTING_MODE_PHOTO_AI', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  draftMode === 'photo_ai' ? 'var(--accent-primary)' : 'var(--border-subtle)',
                backgroundColor:
                  draftMode === 'photo_ai' ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_PHOTO_AI', locale)}
            </button>

            <button
              type="button"
              data-testid="compare-mode-solid"
              disabled={isReprocessing || isLoading}
              onClick={() => {
                setDraftMode('solid_graphic');
                if (currentMattingMode !== 'solid_graphic') {
                  onReprocess({
                    mode: 'solid_graphic',
                    solidTolerance: draftTolerance,
                    removeInteriorHoles: draftRemoveHoles,
                  });
                }
              }}
              aria-label={t('MATTING_MODE_SOLID_GRAPHIC', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  draftMode === 'solid_graphic' ? 'var(--accent-primary)' : 'var(--border-subtle)',
                backgroundColor:
                  draftMode === 'solid_graphic' ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('MATTING_MODE_SOLID_GRAPHIC', locale)}
            </button>

            {currentMattingMode === 'auto' && !isReprocessing && (
              <span
                data-testid="compare-auto-resolved-badge"
                title={t(autoModeReason, locale)}
                className="rounded-md border px-2 py-1 text-[11px] font-medium"
                style={{
                  borderColor:
                    resolvedMattingMode === 'solid_graphic'
                      ? 'rgba(59, 130, 246, 0.4)'
                      : 'rgba(16, 185, 129, 0.4)',
                  backgroundColor:
                    resolvedMattingMode === 'solid_graphic'
                      ? 'rgba(59, 130, 246, 0.12)'
                      : 'rgba(16, 185, 129, 0.12)',
                  color:
                    resolvedMattingMode === 'solid_graphic'
                      ? 'var(--accent-primary)'
                      : 'var(--status-ok)',
                }}
              >
                {resolvedMattingMode === 'solid_graphic'
                  ? t('MATTING_AUTO_RESOLVED_SOLID', locale)
                  : t('MATTING_AUTO_RESOLVED_PHOTO', locale)}
              </span>
            )}

            {autoModeReason === 'MANUAL_SOLID_FALLBACK_PHOTO' && !isReprocessing && (
              <span
                data-testid="compare-solid-fallback-notice"
                className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-2 py-1 text-[11px] text-[var(--status-warn)]"
              >
                {t('MANUAL_SOLID_FALLBACK_PHOTO', locale)}
              </span>
            )}

            {solidBgDetected && currentMattingMode === 'photo_ai' && !isReprocessing && (
              <span
                data-testid="compare-solid-tip"
                className="rounded-md border border-[var(--status-warn)]/40 bg-[var(--status-warn)]/10 px-2 py-1 text-[11px] text-[var(--status-warn)]"
              >
                {t('MATTING_SOLID_DETECTED_TIP', locale)}
              </span>
            )}
          </div>

          {(draftMode === 'solid_graphic' ||
            (draftMode === 'auto' && resolvedMattingMode === 'solid_graphic')) && (
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  [1.0, 'MATTING_TOLERANCE_BALANCED'],
                  [1.35, 'MATTING_TOLERANCE_STRONG'],
                  [1.7, 'MATTING_TOLERANCE_TIGHT'],
                ] as const
              ).map(([val, key]) => {
                const active = Math.abs(draftTolerance - val) < 0.05;
                return (
                  <button
                    key={val}
                    type="button"
                    disabled={isReprocessing || isLoading}
                    onClick={() => {
                      setDraftMode('solid_graphic');
                      setDraftTolerance(val);
                      onReprocess({
                        mode: 'solid_graphic',
                        solidTolerance: val,
                        removeInteriorHoles: draftRemoveHoles,
                      });
                    }}
                    aria-label={t(key, locale)}
                    className="min-h-[36px] cursor-pointer rounded-md border px-2 text-[11px] font-semibold transition disabled:opacity-50"
                    style={{
                      borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                      backgroundColor: active ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {t(key, locale)}
                  </button>
                );
              })}

              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  disabled={isReprocessing || isLoading}
                  checked={draftRemoveHoles}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setDraftMode('solid_graphic');
                    setDraftRemoveHoles(next);
                    onReprocess({
                      mode: 'solid_graphic',
                      solidTolerance: draftTolerance,
                      removeInteriorHoles: next,
                    });
                  }}
                />
                {t('MATTING_REMOVE_INNER_HOLES', locale)}
              </label>

              {isReprocessing && (
                <span className="font-mono-metrics text-[11px] text-[var(--accent-primary)]">
                  {t('MATTING_RECUTTING', locale)}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Main Interactive Stage */}
        <div
          data-testid="compare-stage"
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className={`relative flex flex-1 items-center justify-center overflow-hidden select-none ${
            backdrop === 'checker' ? 'bg-inspect-checker' : ''
          }`}
          style={{
            ...backdropStyle,
            cursor: zoom > 1 ? 'grab' : 'default',
          }}
        >
          {isLoading || !cutoutUrl ? (
            <p className="rounded-lg bg-[#0B0D12]/80 px-4 py-2 text-xs font-medium text-[var(--text-primary)]">
              {t('COMPARE_LOADING', locale)}
            </p>
          ) : (
            <div
              className="relative max-h-[72vh] max-w-[92%] overflow-hidden"
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: 'center center',
              }}
            >
              {/* After: Full-res Cutout */}
              <img
                data-testid="compare-after-img"
                src={cutoutUrl}
                alt={t('COMPARE_AFTER_LABEL', locale)}
                draggable={false}
                className="block max-h-[72vh] max-w-full object-contain"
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

              {/* Split divider line */}
              <div
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.85)]"
                style={{ left: `${splitPercent}%` }}
              />
            </div>
          )}

          {/* Corner labels */}
          <span className="pointer-events-none absolute top-3 left-3 rounded-md bg-[#0B0D12]/80 px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)]">
            {t('COMPARE_BEFORE_LABEL', locale)}
          </span>
          <span className="pointer-events-none absolute top-3 right-3 rounded-md bg-[#0B0D12]/80 px-2.5 py-1 text-[11px] font-semibold text-[var(--status-ok)]">
            {t('COMPARE_AFTER_LABEL', locale)}
          </span>
        </div>

        {/* Bottom Before / After Split Slider */}
        <footer className="flex items-center gap-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
          <span className="text-xs font-semibold text-[var(--text-secondary)]">
            {t('COMPARE_BEFORE_LABEL', locale)}
          </span>
          <input
            data-testid="compare-split-slider"
            type="range"
            min={0}
            max={100}
            value={splitPercent}
            aria-label="Before and after split slider"
            onChange={(e) => setSplitPercent(Number.parseInt(e.target.value, 10))}
            className="w-full accent-[var(--accent-primary)]"
          />
          <span className="font-mono-metrics min-w-[38px] text-right text-xs text-[var(--text-primary)]">
            {splitPercent}%
          </span>
          <span className="text-xs font-semibold text-[var(--status-ok)]">
            {t('COMPARE_AFTER_LABEL', locale)}
          </span>
        </footer>
      </div>
    </div>
  );
}
