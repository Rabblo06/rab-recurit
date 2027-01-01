import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';

import { api, getLastIdentityFailure, getLastMeSnapshot, isTransientAuthFailure, resolveIdentityViaCookie, withAuthLock } from '../../shared/api';
import { toast } from '../../shared/lib/toast';
import AuthLayout from './AuthLayout';
import { s } from './authStyles';

const TOKEN_PATTERN = /^lho_[A-Za-z0-9_-]{43}$/;

/** Shown (as a toast, then the sign-in page) when the link is used, expired, for another host or account, or missing. */
export const HANDOFF_EXPIRED_MESSAGE = 'This sign-in link has expired. Please sign in again.';
/** Shown when the exchange never reached the server (the token may still be unused, but it is never retried). */
export const HANDOFF_UNREACHABLE_MESSAGE = 'We couldn’t reach Crewflow. Check your connection, then sign in again.';

/** Reads the single-use token from the fragment and strips it from the address bar BEFORE anything else happens. */
function takeTokenFromFragment(): string | null {
  const match = /^#t=([^&]+)$/.exec(window.location.hash);
  // Remove it from the URL (and the history entry) immediately, whatever it contained.
  window.history.replaceState(null, '', window.location.pathname);
  const token = match ? decodeURIComponent(match[1]!) : null;
  return token && TOKEN_PATTERN.test(token) ? token : null;
}

/**
 * `/auth/handoff` on a WORKSPACE host — the landing step of the cross-host login handoff (server: LoginHandoffService).
 * The token arrives in the URL fragment (never sent to any server, never in a Referer), is stripped from the address bar
 * at once, and is exchanged with a JSON POST from this origin; the server checks that this host is the token's audience
 * and sets a brand-new host-only session cookie. Nothing else on this page can sign anyone in, and it never redirects
 * anywhere but this same origin.
 *
 * BUG-002 (login-parity L2, like Twenty): the swap is SILENT. There is no "Continue as …?" step any more (the lane D peek
 * is gone, owner L9). On success the person lands in the workspace and an identity notice names the account they are now
 * signed in as (owner L5: the visible identity is what is left of the login-CSRF protection, THREAT-MODEL LD-3). On any
 * failure: a toast, then the sign-in page. The token is sent once and never retried: the server burns it when it sees it.
 */
export default function LoginHandoffLanding() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const ran = useRef(false);

  function fail(message: string): void {
    toast.error(message);
    nav('/login', { replace: true });
  }

  async function exchange(token: string): Promise<void> {
    try {
      // BUG-040: this tab's own sign-in step; another tab's identity broadcast is not adopted while it runs.
      const { data } = await withAuthLock(() => api.post<{ mustResetPassword: boolean }>('/auth/login-handoff/exchange', { token }), { ownSignIn: true });
      const ok = await resolveIdentityViaCookie();
      if (!ok) {
        fail(getLastIdentityFailure() === 'unavailable' ? HANDOFF_UNREACHABLE_MESSAGE : HANDOFF_EXPIRED_MESSAGE);
        return;
      }
      qc.clear();
      const snapshot = getLastMeSnapshot();
      if (snapshot) {
        qc.setQueryData(['me'], snapshot);
        // The identity notice (owner L5): stays until dismissed, so a person who did not mean to sign in sees whose account
        // this is. The account menu has Log out.
        toast.info(`Signed in as ${snapshot.email}. If this isn’t your account, log out from the account menu.`, { persistent: true });
      }
      nav(data.mustResetPassword ? '/set-password' : '/', { replace: true });
    } catch (error) {
      // A single-use token cannot be retried after the server saw it; only a network failure leaves it unused.
      fail(isTransientAuthFailure(error) && !(error as { response?: unknown }).response ? HANDOFF_UNREACHABLE_MESSAGE : HANDOFF_EXPIRED_MESSAGE);
    }
  }

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const token = takeTokenFromFragment();
    if (!token) {
      fail(HANDOFF_EXPIRED_MESSAGE);
      return;
    }
    void exchange(token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <AuthLayout>
      <p role="status" style={s.subtitle}>Signing you in to your workspace…</p>
    </AuthLayout>
  );
}
