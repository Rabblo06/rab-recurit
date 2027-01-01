/**
 * Focuses an element once it is rendered and enabled again. After a failed save the form re-enables its controls in
 * React's next commit, which React 19 may run after a plain `setTimeout(0)`; focusing a still-disabled control does
 * nothing. So try on the next tick and, while it is missing or disabled, a few frames more (about 160 ms), then give up.
 */
export function focusWhenEnabled(target: () => HTMLElement | null | undefined, tries = 10): void {
  const attempt = (left: number) => {
    const el = target();
    if (el && !(el as HTMLInputElement).disabled) {
      el.focus();
      return;
    }
    if (left > 0) window.setTimeout(() => attempt(left - 1), 16);
  };
  window.setTimeout(() => attempt(tries), 0);
}
