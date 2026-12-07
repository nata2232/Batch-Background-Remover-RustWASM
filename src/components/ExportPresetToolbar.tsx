import { t } from '../core/i18n';
import type { AspectRatioPreset, ExportFormat, ExportPreset, Locale } from '../core/types';

interface ExportPresetToolbarProps {
  locale: Locale;
  preset: ExportPreset;
  disabled?: boolean;
  onChange: (next: ExportPreset) => void;
}

const PADDING_OPTIONS = [0, 5, 10, 15] as const;

export function ExportPresetToolbar({
  locale,
  preset,
  disabled = false,
  onChange,
}: ExportPresetToolbarProps) {
  const applyQuickPreset = (kind: 'transparent' | 'white_1x1' | 'white_4x5') => {
    if (kind === 'transparent') {
      onChange({
        autoTrim: false,
        paddingPercent: 0,
        aspectRatio: 'original',
        backgroundColor: null,
        format: 'png',
        jpgQuality: 92,
      });
    } else if (kind === 'white_1x1') {
      onChange({
        autoTrim: true,
        paddingPercent: 10,
        aspectRatio: '1:1',
        backgroundColor: '#FFFFFF',
        format: 'jpg',
        jpgQuality: 92,
      });
    } else {
      onChange({
        autoTrim: true,
        paddingPercent: 10,
        aspectRatio: '4:5',
        backgroundColor: '#FFFFFF',
        format: 'jpg',
        jpgQuality: 92,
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

  const isCustomColor =
    preset.backgroundColor !== null &&
    preset.backgroundColor.toUpperCase() !== '#FFFFFF' &&
    preset.backgroundColor.toUpperCase() !== '#000000';

  return (
    <section
      data-testid="export-preset-toolbar"
      aria-label={t('PRESET_SECTION_TITLE', locale)}
      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            {t('PRESET_SECTION_TITLE', locale)}
          </h2>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            {t('PRESET_NO_AI_HINT', locale)}
          </p>
        </div>

        {/* One-click E-Commerce quick presets */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="quick-preset-transparent"
            disabled={disabled}
            onClick={() => applyQuickPreset('transparent')}
            aria-label={t('PRESET_QUICK_TRANSPARENT', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
          >
            {t('PRESET_QUICK_TRANSPARENT', locale)}
          </button>
          <button
            type="button"
            data-testid="quick-preset-white-1x1"
            disabled={disabled}
            onClick={() => applyQuickPreset('white_1x1')}
            aria-label={t('PRESET_QUICK_WHITE_1X1', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
          >
            {t('PRESET_QUICK_WHITE_1X1', locale)}
          </button>
          <button
            type="button"
            data-testid="quick-preset-white-4x5"
            disabled={disabled}
            onClick={() => applyQuickPreset('white_4x5')}
            aria-label={t('PRESET_QUICK_WHITE_4X5', locale)}
            className="min-h-[36px] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[11px] font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] disabled:opacity-50"
          >
            {t('PRESET_QUICK_WHITE_4X5', locale)}
          </button>
        </div>
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* Auto-Trim + Padding */}
        <div className="space-y-2">
          <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <input
              data-testid="preset-autotrim-checkbox"
              type="checkbox"
              disabled={disabled}
              checked={preset.autoTrim}
              onChange={(e) => onChange({ ...preset, autoTrim: e.target.checked })}
            />
            {t('PRESET_AUTOTRIM', locale)}
          </label>
          <div>
            <p className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
              {t('PRESET_PADDING', locale)}
            </p>
            <div className="grid grid-cols-4 gap-1">
              {PADDING_OPTIONS.map((pct) => {
                const active = preset.paddingPercent === pct;
                return (
                  <button
                    key={pct}
                    type="button"
                    data-testid={`preset-padding-${pct}`}
                    disabled={disabled}
                    onClick={() => onChange({ ...preset, paddingPercent: pct })}
                    aria-label={`${t('PRESET_PADDING', locale)} ${pct}%`}
                    className="font-mono-metrics min-h-[36px] cursor-pointer rounded-md border text-[11px] font-semibold transition disabled:opacity-50"
                    style={{
                      borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                      backgroundColor: active ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {pct}%
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Aspect Ratio */}
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('PRESET_ASPECT', locale)}
          </p>
          <div className="grid grid-cols-3 gap-1.5">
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
                  onClick={() => handleAspectChange(ratio)}
                  aria-label={`${t('PRESET_ASPECT', locale)} ${label}`}
                  className="font-mono-metrics min-h-[36px] cursor-pointer rounded-md border px-2 text-[11px] font-semibold transition disabled:opacity-50"
                  style={{
                    borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                    backgroundColor: active ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Background Fill */}
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('PRESET_BACKGROUND', locale)}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="preset-bg-transparent"
              disabled={disabled}
              onClick={() => handleBackgroundChange(null)}
              aria-label={t('PRESET_BG_TRANSPARENT', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  preset.backgroundColor === null
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  preset.backgroundColor === null ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('PRESET_BG_TRANSPARENT', locale)}
            </button>

            <button
              type="button"
              data-testid="preset-bg-white"
              disabled={disabled}
              onClick={() => handleBackgroundChange('#FFFFFF')}
              aria-label={t('PRESET_BG_WHITE', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  preset.backgroundColor?.toUpperCase() === '#FFFFFF'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  preset.backgroundColor?.toUpperCase() === '#FFFFFF'
                    ? 'var(--accent-primary)'
                    : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('PRESET_BG_WHITE', locale)}
            </button>

            <button
              type="button"
              data-testid="preset-bg-black"
              disabled={disabled}
              onClick={() => handleBackgroundChange('#000000')}
              aria-label={t('PRESET_BG_BLACK', locale)}
              className="min-h-[36px] cursor-pointer rounded-md border px-2.5 text-[11px] font-semibold transition disabled:opacity-50"
              style={{
                borderColor:
                  preset.backgroundColor?.toUpperCase() === '#000000'
                    ? 'var(--accent-primary)'
                    : 'var(--border-subtle)',
                backgroundColor:
                  preset.backgroundColor?.toUpperCase() === '#000000'
                    ? 'var(--accent-primary)'
                    : 'var(--bg-elevated)',
                color: 'var(--text-primary)',
              }}
            >
              {t('PRESET_BG_BLACK', locale)}
            </button>

            <label
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] font-semibold text-[var(--text-primary)]"
              style={{
                borderColor: isCustomColor ? 'var(--accent-primary)' : 'var(--border-subtle)',
                backgroundColor: 'var(--bg-elevated)',
              }}
            >
              <input
                data-testid="preset-bg-custom"
                type="color"
                disabled={disabled}
                value={preset.backgroundColor ?? '#F3F5F8'}
                aria-label={t('PRESET_BG_CUSTOM', locale)}
                onChange={(e) => handleBackgroundChange(e.target.value.toUpperCase())}
                className="h-5 w-5 cursor-pointer border-0 bg-transparent p-0"
              />
              <span>{t('PRESET_BG_CUSTOM', locale)}</span>
            </label>
          </div>
        </div>

        {/* Output Format */}
        <div className="space-y-2">
          <p className="text-[11px] font-medium text-[var(--text-secondary)]">
            {t('PRESET_FORMAT', locale)}
          </p>
          <div className="grid grid-cols-2 gap-1.5">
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
                  onClick={() => handleFormatChange(fmt)}
                  aria-label={`${t('PRESET_FORMAT', locale)} ${label}`}
                  className="font-mono-metrics min-h-[36px] cursor-pointer rounded-md border text-xs font-semibold transition disabled:opacity-50"
                  style={{
                    borderColor: active ? 'var(--accent-primary)' : 'var(--border-subtle)',
                    backgroundColor: active ? 'var(--accent-primary)' : 'var(--bg-elevated)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {preset.format === 'jpg' && (
            <label className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
              <span className="font-mono-metrics">Q {preset.jpgQuality}</span>
              <input
                data-testid="preset-jpg-quality"
                type="range"
                min={60}
                max={98}
                step={2}
                disabled={disabled}
                value={preset.jpgQuality}
                onChange={(e) =>
                  onChange({ ...preset, jpgQuality: Number.parseInt(e.target.value, 10) })
                }
                className="w-full accent-[var(--accent-primary)]"
              />
            </label>
          )}
        </div>
      </div>
    </section>
  );
}
