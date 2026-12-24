import { type RefObject, useEffect } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

/**
 * Module-level stack of active focus-trap containers so nested popovers inside
 * fullscreen modals cleanly take precedence on Tab/Shift+Tab without double-handling.
 */
const activeTrapStack: HTMLElement[] = [];

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (el.closest('[inert]')) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    return true;
  });
}

function restoreFocusSafely(target: HTMLElement | null): void {
  if (!target?.isConnected) return;
  const attemptFocus = () => {
    if (!target.isConnected) return;
    try {
      target.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors if element is no longer focusable
    }
  };
  if (target.closest('[inert]')) {
    window.requestAnimationFrame(attemptFocus);
  } else {
    attemptFocus();
  }
}

export interface UseFocusTrapOptions {
  isOpen: boolean;
  containerRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
  lockScroll?: boolean;
}

/**
 * Accessible focus trap with initial focus placement, Tab/Shift+Tab cycling,
 * optional body scroll-lock, and automatic focus restoration to the triggering control on close.
 */
export function useFocusTrap({
  isOpen,
  containerRef,
  triggerRef,
  initialFocusRef,
  restoreFocus = true,
  lockScroll = false,
}: UseFocusTrapOptions): void {
  useEffect(() => {
    if (!isOpen) return;
    const container = containerRef.current;
    if (!container) return;

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    activeTrapStack.push(container);

    const prevOverflow = lockScroll ? document.body.style.overflow : null;
    if (lockScroll) {
      document.body.style.overflow = 'hidden';
    }

    const focusInitial = () => {
      const currentContainer = containerRef.current;
      if (!currentContainer) return;
      if (
        document.activeElement instanceof Node &&
        currentContainer.contains(document.activeElement)
      ) {
        return;
      }
      const preferred = initialFocusRef?.current;
      if (
        preferred &&
        currentContainer.contains(preferred) &&
        !preferred.hasAttribute('disabled')
      ) {
        preferred.focus({ preventScroll: true });
        return;
      }
      const focusables = getFocusableElements(currentContainer);
      const first = focusables[0];
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        currentContainer.focus({ preventScroll: true });
      }
    };

    const rafId = window.requestAnimationFrame(focusInitial);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const topContainer = activeTrapStack[activeTrapStack.length - 1];
      const currentContainer = containerRef.current;
      if (!currentContainer || topContainer !== currentContainer) return;

      const focusables = getFocusableElements(currentContainer);
      if (focusables.length === 0) {
        event.preventDefault();
        currentContainer.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;

      const activeEl = document.activeElement;
      const inside = activeEl instanceof Node && currentContainer.contains(activeEl);

      if (event.shiftKey) {
        if (!inside || activeEl === first || activeEl === currentContainer) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!inside || activeEl === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown);

      const stackIdx = activeTrapStack.lastIndexOf(container);
      if (stackIdx !== -1) {
        activeTrapStack.splice(stackIdx, 1);
      }

      if (lockScroll && prevOverflow !== null) {
        document.body.style.overflow = prevOverflow;
      }

      if (restoreFocus) {
        const activeEl = document.activeElement;
        const focusMovedOutsideIntentionally =
          activeEl instanceof HTMLElement &&
          activeEl !== document.body &&
          activeEl !== document.documentElement &&
          !container.contains(activeEl);
        if (!focusMovedOutsideIntentionally) {
          const triggerEl = triggerRef?.current;
          const fallbackEl =
            previouslyFocused &&
            previouslyFocused !== document.body &&
            previouslyFocused !== document.documentElement
              ? previouslyFocused
              : null;
          restoreFocusSafely(triggerEl?.isConnected ? triggerEl : fallbackEl);
        }
      }
    };
  }, [containerRef, initialFocusRef, isOpen, lockScroll, restoreFocus, triggerRef]);
}
