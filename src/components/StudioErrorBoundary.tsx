import {
  Component,
  type ErrorInfo,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from 'react';
import { detectInitialLocale, t } from '../core/i18n';
import type { Locale } from '../core/types';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { AlertCircle, RefreshCw, X } from './Icons';

export interface StudioErrorBoundaryProps {
  children: ReactNode;
  locale?: Locale;
  variant?: 'app' | 'modal';
  triggerRef?: RefObject<HTMLElement | null>;
  onReset?: () => void;
}

interface StudioErrorBoundaryState {
  hasError: boolean;
}

function ModalErrorTrapShell({
  label,
  triggerRef,
  onEscape,
  children,
}: {
  label: string;
  triggerRef?: RefObject<HTMLElement | null>;
  onEscape?: () => void;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useFocusTrap({
    isOpen: true,
    containerRef,
    triggerRef,
    lockScroll: true,
  });

  useEffect(() => {
    if (!onEscape) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onEscape]);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      data-testid="studio-error-boundary"
      role="alertdialog"
      aria-modal="true"
      aria-label={label}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-canvas)]/95 p-6 backdrop-blur-md outline-none"
    >
      {children}
    </div>
  );
}

export class StudioErrorBoundary extends Component<
  StudioErrorBoundaryProps,
  StudioErrorBoundaryState
> {
  override state: StudioErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): StudioErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[StudioErrorBoundary]', error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ hasError: false });
    this.props.onReset?.();
  };

  private handleReload = () => {
    window.location.reload();
  };

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const resolvedLocale = this.props.locale ?? detectInitialLocale();
    const isModal = this.props.variant === 'modal';

    const card = (
      <div className="studio-card w-full max-w-md rounded-2xl border-[var(--status-error)]/40 p-6 shadow-[var(--shadow-studio-lg)]">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--status-error)]/35 bg-[var(--status-error-soft)] text-[var(--status-error-text)]">
            <AlertCircle size={20} />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              {t('ERROR_BOUNDARY_TITLE', resolvedLocale)}
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              {t('ERROR_BOUNDARY_DESC', resolvedLocale)}
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5">
          {isModal && this.props.onReset ? (
            <button
              type="button"
              onClick={this.handleReset}
              aria-label={t('ERROR_BOUNDARY_CLOSE_MODAL_BTN', resolvedLocale)}
              className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
            >
              <X size={14} />
              <span>{t('ERROR_BOUNDARY_CLOSE_MODAL_BTN', resolvedLocale)}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={this.handleReset}
              aria-label={t('ERROR_BOUNDARY_RETRY_BTN', resolvedLocale)}
              className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--border-strong)]"
            >
              <RefreshCw size={14} />
              <span>{t('ERROR_BOUNDARY_RETRY_BTN', resolvedLocale)}</span>
            </button>
          )}

          <button
            type="button"
            onClick={this.handleReload}
            aria-label={t('ERROR_BOUNDARY_RELOAD_BTN', resolvedLocale)}
            className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--cta-primary-bg)] px-4 text-xs font-semibold text-white transition hover:bg-[var(--cta-primary-hover)]"
          >
            <RefreshCw size={14} />
            <span>{t('ERROR_BOUNDARY_RELOAD_BTN', resolvedLocale)}</span>
          </button>
        </div>
      </div>
    );

    if (isModal) {
      return (
        <ModalErrorTrapShell
          label={t('ERROR_BOUNDARY_TITLE', resolvedLocale)}
          triggerRef={this.props.triggerRef}
          onEscape={this.props.onReset ? this.handleReset : undefined}
        >
          {card}
        </ModalErrorTrapShell>
      );
    }

    return (
      <div
        data-testid="studio-error-boundary"
        role="alertdialog"
        aria-label={t('ERROR_BOUNDARY_TITLE', resolvedLocale)}
        className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] p-6 text-[var(--text-primary)]"
      >
        {card}
      </div>
    );
  }
}
