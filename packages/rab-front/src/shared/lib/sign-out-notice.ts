import { toast } from './toast';

/**
 * WB2: sign-out ends in a full page load, so a warning raised by the sign-out itself would be lost with the old page.
 * It is kept for the next page in sessionStorage (written AFTER the sign-out cleared it) and shown once, by ToastHost.
 * The note holds no identity, token or personal data: only that the server could not confirm the sign-out.
 */
export const SIGN_OUT_UNCONFIRMED_KEY = 'cf-sign-out-unconfirmed';
export const SIGN_OUT_UNCONFIRMED_MESSAGE =
  "You're signed out on this device, but the server could not confirm it. Sign in and use Settings → Profile → Devices to log out any other sessions.";

export function rememberUnconfirmedSignOut(): void {
  try {
    window.sessionStorage.setItem(SIGN_OUT_UNCONFIRMED_KEY, '1');
  } catch {
    // Storage unavailable: the person is still signed out on this device; only the warning is lost.
  }
}

/** Shows the warning a sign-out left for this page, once. */
export function showPendingSignOutNotice(): void {
  let pending = false;
  try {
    pending = window.sessionStorage.getItem(SIGN_OUT_UNCONFIRMED_KEY) === '1';
    if (pending) window.sessionStorage.removeItem(SIGN_OUT_UNCONFIRMED_KEY);
  } catch {
    return;
  }
  if (pending) toast.warning(SIGN_OUT_UNCONFIRMED_MESSAGE);
}
