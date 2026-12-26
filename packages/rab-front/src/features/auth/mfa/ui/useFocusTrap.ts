import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The open traps, oldest first (security review of #511: the global "Confirm it's you" prompt opens while a dialog's
 * request is in flight). Only the TOPMOST trap handles Tab, Escape and focus that escapes, and moves initial focus;
 * which trap is on top never depends on where focus happens to be (focus on <body> still belongs to the top one).
 */
interface TrapEntry {
  containerRef: RefObject<HTMLElement | null>;
}
const openTraps: TrapEntry[] = [];

/** The newest open trap, except that a trap whose container holds another open trap's container is never on top. */
function topTrap(): TrapEntry | null {
  for (let i = openTraps.length - 1; i >= 0; i -= 1) {
    const entry = openTraps[i]!;
    const el = entry.containerRef.current;
    if (
      el &&
      openTraps.some((other) => {
        const otherEl = other !== entry ? other.containerRef.current : null;
        return !!otherEl && otherEl !== el && el.contains(otherEl);
      })
    ) {
      continue;
    }
    return entry;
  }
  return null;
}

/** Can take focus now (a disabled control, e.g. a button whose request is still pending, cannot). */
function canFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  return (
    !!el &&
    el.isConnected &&
    !(el as HTMLButtonElement).disabled &&
    !el.closest('[inert]')
  );
}

function focusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest('[inert]') && el.getAttribute('aria-hidden') !== 'true',
  );
}

/**
 * Keeps keyboard focus inside a modal while it is open (`shared/components/ModalFrame` has no trap):
 *  - on open, focuses `[data-autofocus]`, else the first text input, else the first control;
 *  - Tab / Shift+Tab cycle inside the container (focus that escapes, e.g. a click on the backdrop, is pulled back);
 *  - Escape calls `onEscape` when given (omit it for a step that must not be dismissed, e.g. unsaved recovery codes);
 *  - on close, focus returns to the element that opened it, or to `fallback()` when that element is gone (the button
 *    that opened "Turn on 2FA" no longer exists once 2FA is on) or can't take focus; with a dialog still open below,
 *    only to an element inside that dialog, else to its first control;
 *  - with several open (stacked), only the topmost does any of this (see `openTraps`).
 */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  {
    active,
    onEscape,
    fallback,
    opener: openerHint,
  }: {
    active: boolean;
    onEscape?: () => void;
    fallback?: () => HTMLElement | null;
    /** The element focused when the dialog was first RENDERED (read before React's `autoFocus` moves focus inside). */
    opener?: HTMLElement | null;
  },
): void {
  const openerHintRef = useRef(openerHint);
  openerHintRef.current = openerHint;
  const onEscapeRef = useRef(onEscape);
  const fallbackRef = useRef(fallback);
  onEscapeRef.current = onEscape;
  fallbackRef.current = fallback;

  useEffect(() => {
    if (!active) return;
    const container0 = containerRef.current;
    const active0 =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const opener =
      openerHintRef.current ??
      (active0 && !(container0 && container0.contains(active0))
        ? active0
        : null);
    const entry: TrapEntry = { containerRef };
    openTraps.push(entry);
    const isTop = () => topTrap() === entry;
    const frame = requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container || container.contains(document.activeElement)) return;
      if (!isTop()) return;
      const preferred =
        container.querySelector<HTMLElement>('[data-autofocus]') ??
        focusables(container).find(
          (el) => el instanceof HTMLInputElement && el.type !== 'checkbox',
        ) ??
        focusables(container)[0];
      preferred?.focus();
    });

    function onKeyDown(e: KeyboardEvent): void {
      const container = containerRef.current;
      if (!container) return;
      if (!isTop()) return;
      if (e.key === 'Escape') {
        if (onEscapeRef.current) {
          e.preventDefault();
          e.stopPropagation();
          onEscapeRef.current();
        }
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables(container);
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const current = document.activeElement as HTMLElement | null;
      if (!current || !container.contains(current)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && current === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && current === last) {
        e.preventDefault();
        first.focus();
      }
    }

    function onFocusIn(e: FocusEvent): void {
      const container = containerRef.current;
      if (
        container &&
        isTop() &&
        e.target instanceof Node &&
        !container.contains(e.target)
      ) {
        (focusables(container)[0] ?? container).focus();
      }
    }

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn);
      const wasTop = isTop();
      const index = openTraps.indexOf(entry);
      if (index >= 0) openTraps.splice(index, 1);
      // A trap closing under another open one never moves focus: the one on top owns it.
      if (!wasTop) return;
      const target =
        opener && opener.isConnected
          ? opener
          : (fallbackRef.current?.() ?? null);
      const belowEntry = topTrap();
      // After React has committed the close (the opener may be re-rendered in the same commit).
      setTimeout(() => {
        // A newer dialog opened meanwhile: it places its own focus.
        if (topTrap() !== belowEntry) return;
        const below = belowEntry?.containerRef.current ?? null;
        // The dialog below already holds focus: leave it there.
        if (below && below.contains(document.activeElement)) return;
        const inside = (el: HTMLElement) => !below || below.contains(el);
        const next = [target, fallbackRef.current?.() ?? null].find(
          (el): el is HTMLElement => canFocus(el) && inside(el),
        );
        if (next) next.focus();
        // The opener can't take focus (e.g. "Issue code" stays disabled while its replayed request runs): the
        // dialog below gets it instead of <body>.
        else if (below) (focusables(below)[0] ?? below).focus();
      }, 0);
    };
  }, [active, containerRef]);
}
