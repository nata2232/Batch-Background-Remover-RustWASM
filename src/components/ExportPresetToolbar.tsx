import { useId, useState } from 'react';
import { t } from '../core/i18n';
import type {
  AspectRatioPreset,
  ExportFormat,
  ExportPreset,
  Locale,
  PrintAlphaMode,
} from '../core/types';
import { ChevronDown, Crop, SlidersHorizontal, Sparkles } from './Icons';

interface ExportPresetToolbarProps {
  locale: Locale;
  preset: ExportPreset;
  disabled?: boolean;
  onChange: (next: ExportPreset) => void;
  compact?: boolean;
}

const PADDING_OPTIONS = [0, 5, 10, 15] as const;
const HALFTONE_DOT_OPTIONS = [2, 3, 4, 6] as const;

export function ExportPresetToolbar({
  locale,
  preset,
  disabled = false,
  onChange,
  compact = true,
}: ExportPresetToolbarProps) {
  const [isExpanded, setIsExpanded] = useState(!compact);
  const customPanelId = useId();

  const applyQuickPreset = (kind: 'transparent' | 'white_1x1' | 'white_4x5') => {
    if (kind === 'transparent') {
      onChange({
        autoTrim: false,
        paddingPercent: 0,
        aspectRatio: 'original',
        backgroundColor: null,
        format: 'png',
        jpgQuality: 92,
        printAlphaMode: 'standard',
        halftoneDotPx: 3,
      });
    } else if (kind === 'white_1x1') {
      onChange({
        autoTrim: true,
        paddingPercent: 10,
        aspectRatio: '1:1',
        backgroundColor: '#FFFFFF',
        format: 'jpg',
        jpgQuality: 92,
        printAlphaMode: 'standard',
        halftoneDotPx: 3,
      });
    } else {
      onChange({
        autoTrim: true,
        paddingPercent: 10,
        aspectRatio: '4:5',
        backgroundColor: '#FFFFFF',
        format: 'jpg',
        jpgQuality: 92,
        printAlphaMode: 'standard',
        halftoneDotPx: 3,
      });
    }
  };

  const handleFormatChange = (format: ExportFormat) => {
    onChange({
      ...preset,
      format,
      // JPG has no alpha channel: auto-switch transparent background to clean White (#FFFFFF)
      backgroundColor:
        format === 'jpg' && preset.backgroundColor === null ? '#FFFFFF' : preset.backgroundColor,
    });
  };

  const handleBackgroundChange = (backgroundColor: string | null) => {
    onChange({
      ...preset,
      backgroundColor,
      // Transparent background requires PNG format
      format: backgroundColor === null ? 'png' : preset.format,
    });
  };

  const handleAspectChange = (aspectRatio: AspectRatioPreset) => {
    onChange({
      ...preset,
      aspectRatio,
    });
  };

  const normalizedBg = preset.backgroundColor?.toUpperCase() ?? null;
  const activePrintMode: PrintAlphaMode = preset.printAlphaMode ?? 'standard';
  const activeDotPx = preset.halftoneDotPx ?? 3;
  const isCustomColor =
    normalizedBg !== null && normalizedBg !== '#FFFFFF' && normalizedBg !== '#000000';

  const isTransparentPreset =
    !preset.autoTrim &&
    preset.paddingPercent === 0 &&
    preset.aspectRatio === 'original' &&
    normalizedBg === null &&
    preset.format === 'png' &&
    activePrintMode === 'standard';

  const isWhite1x1Preset =
    preset.autoTrim &&
    preset.paddingPercent === 10 &&
    preset.aspectRatio === '1:1' &&
    normalizedBg === '#FFFFFF' &&
    preset.format === 'jpg';

  const isWhite4x5Preset =
    preset.autoTrim &&
    preset.paddingPercent === 10 &&
    preset.aspectRatio === '4:5' &&
    normalizedBg === '#FFFFFF' &&
    preset.format === 'jpg';

  const summaryParts: string[] = [
    preset.format.toUpperCase(),
    normalizedBg ?? t('PRESET_BG_TRANSPARENT', locale),
  ];
  if (preset.aspectRatio !== 'original') {
    summaryParts.push(preset.aspectRatio);
  }
  if (preset.autoTrim) {
    summaryParts.push(t('PRESET_TRIM_SHORT', locale));
  }
  if (preset.paddingPercent > 0) {
    summaryParts.push(`+${preset.paddingPercent}%`);
  }
  if (preset.format === 'jpg') {
    summaryParts.push(`Q${preset.jpgQuality}`);
  } else if (normalizedBg === null && activePrintMode === 'dtf_safe') {
    summaryParts.push(t('PRESET_DTF_SHORT_SAFE', locale));
  } else if (normalizedBg === null && activePrintMode === 'dtf_halftone') {
    summaryParts.push(`${t('PRESET_DTF_SHORT_HALFTONE', locale)} ${activeDotPx}px`);
  }

  const chipClass = (active: boolean) =>
    `inline-flex min-h-[36px] cursor-pointer items-center gap-2 rounded-lg border px-3 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
      active
        ? 'border-[var(--accent-primary)]/70 bg-[var(--accent-soft)] text-[var(--text-primary)]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
    }`;

  const segmentClass = (active: boolean) =>
    `min-h-[36px] cursor-pointer rounded-md px-2.5 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
      active
        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--accent-primary)]/70'
        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
    }`;

  return (
    <section
      data-testid="export-preset-toolbar"
      aria-label={t('PRESET_SECTION_TITLE', locale)}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-studio-sm)]"
    >
      {/* Single-Row Quick Preset Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 pr-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            <Crop size={13} />
            <span>{t('PRESET_LABEL_SHORT', locale)}</span>
          </span>

          <button
            type="button"
            data-testid="quick-preset-transparent"
            disabled={disabled}
            aria-pressed={isTransparentPreset}
            aria-label={t('PRESET_QUICK_TRANSPARENT', locale)}
            onClick={() => applyQuickPreset('transparent')}
            className={chipClass(isTransparentPreset)}
          >
            <span className="bg-inspect-checker-sm h-3.5 w-3.5 shrink-0 rounded-[3px] border border-[var(--border-strong)]" />
            <span>{t('PRESET_CHIP_TRANSPARENT', locale)}</span>
          </button>

          <button
            type="button"
            data-testid="quick-preset-white-1x1"
            disabled={disabled}
            aria-pressed={isWhite1x1Preset}
            aria-label={`${t('PRESET_CHIP_SQUARE_1X1', locale)} — ${t('PRESET_QUICK_WHITE_1X1', locale)}`}
            onClick={() => applyQuickPreset('white_1x1')}
            className={chipClass(isWhite1x1Preset)}
          >
            <span className="h-3.5 w-3.5 shrink-0 rounded-[3px] border border-[var(--border-strong)] bg-white" />
            <span>{t('PRESET_CHIP_SQUARE_1X1', locale)}</span>
          </button>

          <button
            type="button"
            data-testid="quick-preset-white-4x5"
            disabled={disabled}
            aria-pressed={isWhite4x5Preset}
            aria-label={`${t('PRESET_CHIP_PORTRAIT_4X5', locale)} — ${t('PRESET_QUICK_WHITE_4X5', locale)}`}
            onClick={() => applyQuickPreset('white_4x5')}
            className={chipClass(isWhite4x5Preset)}
          >
            <span className="h-4 w-3 shrink-0 rounded-[2px] border border-[var(--border-strong)] bg-white" />
            <span>{t('PRESET_CHIP_PORTRAIT_4X5', locale)}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="font-mono-metrics inline-flex min-h-[36px] items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 text-[11px] text-[var(--text-secondary)]">
            <span
              className={`h-3 w-3 shrink-0 rounded-[3px] border border-[var(--border-strong)] ${
                normalizedBg === null ? 'bg-inspect-checker-sm' : ''
              }`}
              style={normalizedBg !== null ? { backgroundColor: normalizedBg } : undefined}
            />
            <span>{summaryParts.join(' · ')}</span>
          </div>

          <button
            type="button"
            disabled={disabled}
            aria-expanded={isExpanded}
            aria-controls={customPanelId}
            aria-label={
              isExpanded ? t('PRESET_CUSTOMIZE_CLOSE', locale) : t('PRESET_CUSTOMIZE_BTN', locale)
            }
            onClick={() => setIsExpanded((prev) => !prev)}
            className={`inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${
              isExpanded
                ? 'border-[var(--accent-primary)]/60 bg-[var(--accent-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--border-strong)]'
            }`}
          >
            <SlidersHorizontal size={14} />
            <span>
              {isExpanded ? t('PRESET_CUSTOMIZE_CLOSE', locale) : t('PRESET_CUSTOMIZE_BTN', locale)}
            </span>
            <ChevronDown
              size={13}
              className={`transition-transform duration-150 ${isExpanded ? 'rotate-180' : ''}`}
            />
          </button>
        </div>
      </div>

      {/* Expandable 2-Row Studio Customization Panel */}
      {isExpanded && (
        <div
          id={customPanelId}
          className="animate-studio-fade-in border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/45 px-4 py-3.5"
        >
          <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
            <Sparkles size={12} className="text-[var(--status-ok)]" />
            <span className="font-medium text-[var(--text-secondary)]">
              {t('PRESET_INSTANT_BADGE', locale)}
            </span>
            <span>·</span>
            <span>{t('PRESET_NO_AI_HINT', locale)}</span>
          </div>

          {/* Row 1: Framing (Auto-Trim, Padding, Aspect Ratio) */}
          <div className="grid items-start gap-3 md:grid-cols-3">
            <div className="space-y-1.5">
              <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                {t('PRESET_AUTOTRIM', locale)}
              </p>
              <label
                className={`flex min-h-[42px] cursor-pointer items-center justify-between gap-3 rounded-lg border bg-[var(--bg-canvas)] px-3 transition hover:border-[var(--border-strong)] ${
                  preset.autoTrim
                    ? 'border-[var(--accent-primary)]/50'
                    : 'border-[var(--border-subtle)]'
                }`}
              >
                <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                  <Crop
                    size={14}
                    className={
                      preset.autoTrim ? 'text-[var(--accent-primary)]' : 'text-[var(--text-muted)]'
                    }
                  />
                  <span>
                    {preset.autoTrim ? t('STATE_ENABLED', locale) : t('STATE_OFF', locale)}
                  </span>
                </span>
                <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
                  <input
                    data-testid="preset-autotrim-checkbox"
                    type="checkbox"
                    disabled={disabled}
                    checked={preset.autoTrim}
                    aria-label={t('PRESET_AUTOTRIM', locale)}
                    onChange={(e) => onChange({ ...preset, autoTrim: e.target.checked })}
                    className="peer h-5 w-9 cursor-pointer appearance-none rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] transition-colors checked:border-[var(--accent-primary)] checked:bg-[var(--accent-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  <span className="pointer-events-none absolute left-0.5 h-3.5 w-3.5 rounded-full bg-[var(--text-secondary)] shadow-sm transition-transform peer-checked:translate-x-4 peer-checked:bg-white" />
                </span>
              </label>
            </div>

            <div className="space-y-1.5">
              <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                {t('PRESET_PADDING', locale)}
              </p>
              <div className="grid min-h-[42px] grid-cols-4 gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                {PADDING_OPTIONS.map((pct) => {
                  const active = preset.paddingPercent === pct;
                  return (
                    <button
                      key={pct}
                      type="button"
                      data-testid={`preset-padding-${pct}`}
                      disabled={disabled}
                      aria-pressed={active}
                      aria-label={`${t('PRESET_PADDING', locale)} ${pct}%`}
                      onClick={() => onChange({ ...preset, paddingPercent: pct })}
                      className={`font-mono-metrics ${segmentClass(active)}`}
                    >
                      {pct}%
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                {t('PRESET_ASPECT', locale)}
              </p>
              <div className="grid min-h-[42px] grid-cols-3 gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                {(
                  [
                    ['original', t('PRESET_ASPECT_ORIGINAL', locale)],
                    ['1:1', '1:1'],
                    ['4:5', '4:5'],
                  ] as const
                ).map(([ratio, label]) => {
                  const active = preset.aspectRatio === ratio;
                  return (
                    <button
                      key={ratio}
                      type="button"
                      data-testid={`preset-aspect-${ratio}`}
                      disabled={disabled}
                      aria-pressed={active}
                      aria-label={`${t('PRESET_ASPECT', locale)} ${label}`}
                      onClick={() => handleAspectChange(ratio)}
                      className={`font-mono-metrics ${segmentClass(active)}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Row 2: Background Fill + Format & Quality */}
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                {t('PRESET_BACKGROUND', locale)}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="preset-bg-transparent"
                  disabled={disabled}
                  aria-pressed={normalizedBg === null}
                  aria-label={t('PRESET_BG_TRANSPARENT', locale)}
                  onClick={() => handleBackgroundChange(null)}
                  className={chipClass(normalizedBg === null)}
                >
                  <span className="bg-inspect-checker-sm h-3.5 w-3.5 shrink-0 rounded-[3px] border border-[var(--border-strong)]" />
                  <span>{t('PRESET_BG_TRANSPARENT', locale)}</span>
                </button>

                <button
                  type="button"
                  data-testid="preset-bg-white"
                  disabled={disabled}
                  aria-pressed={normalizedBg === '#FFFFFF'}
                  aria-label={t('PRESET_BG_WHITE', locale)}
                  onClick={() => handleBackgroundChange('#FFFFFF')}
                  className={chipClass(normalizedBg === '#FFFFFF')}
                >
                  <span className="h-3.5 w-3.5 shrink-0 rounded-[3px] border border-[var(--border-strong)] bg-white" />
                  <span>{t('PRESET_BG_WHITE', locale)}</span>
                </button>

                <button
                  type="button"
                  data-testid="preset-bg-black"
                  disabled={disabled}
                  aria-pressed={normalizedBg === '#000000'}
                  aria-label={t('PRESET_BG_BLACK', locale)}
                  onClick={() => handleBackgroundChange('#000000')}
                  className={chipClass(normalizedBg === '#000000')}
                >
                  <span className="h-3.5 w-3.5 shrink-0 rounded-[3px] border border-[var(--border-strong)] bg-black" />
                  <span>{t('PRESET_BG_BLACK', locale)}</span>
                </button>

                <label
                  className={`inline-flex min-h-[36px] cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-xs font-medium transition ${
                    isCustomColor
                      ? 'border-[var(--accent-primary)]/70 bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <input
                    data-testid="preset-bg-custom"
                    type="color"
                    disabled={disabled}
                    value={preset.backgroundColor ?? '#F3F5F8'}
                    aria-label={t('PRESET_BG_CUSTOM', locale)}
                    onChange={(e) => handleBackgroundChange(e.target.value.toUpperCase())}
                    className="h-4 w-4 cursor-pointer rounded border-0 bg-transparent p-0"
                  />
                  <span className={isCustomColor ? 'font-mono-metrics text-[11px]' : ''}>
                    {isCustomColor ? normalizedBg : t('PRESET_BG_CUSTOM', locale)}
                  </span>
                </label>
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                {t('PRESET_FORMAT', locale)}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <div className="grid min-h-[42px] w-36 shrink-0 grid-cols-2 gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                  {(
                    [
                      ['png', 'PNG'],
                      ['jpg', 'JPG'],
                    ] as const
                  ).map(([fmt, label]) => {
                    const active = preset.format === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        data-testid={`preset-format-${fmt}`}
                        disabled={disabled}
                        aria-pressed={active}
                        aria-label={`${t('PRESET_FORMAT', locale)} ${label}`}
                        onClick={() => handleFormatChange(fmt)}
                        className={`font-mono-metrics ${segmentClass(active)}`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {preset.format === 'jpg' && (
                  <label className="flex min-h-[42px] flex-1 items-center gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
                    <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">
                      {t('PRESET_JPG_QUALITY_LABEL', locale)}
                    </span>
                    <input
                      data-testid="preset-jpg-quality"
                      type="range"
                      min={60}
                      max={98}
                      step={2}
                      disabled={disabled}
                      value={preset.jpgQuality}
                      aria-label={t('PRESET_JPG_QUALITY_LABEL', locale)}
                      onChange={(e) =>
                        onChange({ ...preset, jpgQuality: Number.parseInt(e.target.value, 10) })
                      }
                      className="studio-range flex-1"
                    />
                    <span className="font-mono-metrics shrink-0 text-[11px] font-semibold text-[var(--text-primary)]">
                      Q{preset.jpgQuality}
                    </span>
                  </label>
                )}
              </div>
            </div>
          </div>

          {/* Row 3: DTF / DTG Print-Ready Transparent PNG Edge Finishing */}
          {preset.format === 'png' && normalizedBg === null && (
            <div className="mt-3 space-y-1.5 border-t border-[var(--border-subtle)]/70 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] leading-4 font-medium text-[var(--text-secondary)]">
                  {t('PRESET_PRINT_ALPHA', locale)}
                </p>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {t('PRESET_DTF_HINT', locale)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <div className="grid min-h-[42px] w-full max-w-md grid-cols-3 gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                  {(
                    [
                      ['standard', t('PRESET_PRINT_STANDARD', locale)],
                      ['dtf_safe', t('PRESET_PRINT_DTF_SAFE', locale)],
                      ['dtf_halftone', t('PRESET_PRINT_DTF_HALFTONE', locale)],
                    ] as const
                  ).map(([mode, label]) => {
                    const active = activePrintMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        data-testid={`preset-print-${mode}`}
                        disabled={disabled}
                        aria-pressed={active}
                        aria-label={`${t('PRESET_PRINT_ALPHA', locale)} ${label}`}
                        onClick={() =>
                          onChange({
                            ...preset,
                            printAlphaMode: mode,
                            halftoneDotPx: activeDotPx,
                          })
                        }
                        className={segmentClass(active)}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {activePrintMode === 'dtf_halftone' && (
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                      {t('PRESET_DTF_DOT_SIZE', locale)}
                    </span>
                    <div className="grid min-h-[42px] grid-cols-4 gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                      {HALFTONE_DOT_OPTIONS.map((dot) => {
                        const active = activeDotPx === dot;
                        return (
                          <button
                            key={dot}
                            type="button"
                            data-testid={`preset-dtf-dot-${dot}`}
                            disabled={disabled}
                            aria-pressed={active}
                            aria-label={`${t('PRESET_DTF_DOT_SIZE', locale)} ${dot}px`}
                            onClick={() =>
                              onChange({
                                ...preset,
                                printAlphaMode: 'dtf_halftone',
                                halftoneDotPx: dot,
                              })
                            }
                            className={`font-mono-metrics ${segmentClass(active)}`}
                          >
                            {dot}px
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
