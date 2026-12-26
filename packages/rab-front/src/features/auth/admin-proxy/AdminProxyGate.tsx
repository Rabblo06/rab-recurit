import { useEffect, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  broadcastLogout,
  observeIdentityErrors,
  withAuthLock,
} from '../../../shared/api';
import { markUnauthenticated } from '../../../shared/lib/auth-session';
import { EmptyState } from '../../../shared/components/LoadingState';
import {
  installAdminProxyWatcher,
  notifyIfAdminProxyRequired,
  onAdminProxyRequired,
} from './admin-proxy';

installAdminProxyWatcher(api);
// The session bootstrap's raw `/auth/me` read bypasses `api`'s interceptors; it reports here too.
observeIdentityErrors(notifyIfAdminProxyRequired);

/** Injectable for tests (jsdom's `location.replace` cannot be spied on). */
export interface ProxyGateLocation {
  replace: (url: string) => void;
}
const browserLocation: ProxyGateLocation = {
  replace: (url: string) => window.location.replace(url),
};

/**
 * Contract §7.7: any API answer 403 `ADMIN_IDENTITY_ASSERTION_REQUIRED` replaces the whole app with one message and a
 * Sign out button. No data is shown, nothing is retried. The session itself stands (the server keeps it), so leaving
 * means signing out.
 *
 * Sign out relies on tw-be #509 exempting `POST /auth/logout` from the proxy check. If the logout is still refused
 * (or fails for any reason), local state is cleared anyway and the message stays, with a line saying the sign-out
 * could not finish here. There is no reload, so nothing can loop.
 */
export default function AdminProxyGate({
  children,
  location = browserLocation,
}: {
  children: ReactNode;
  location?: ProxyGateLocation;
}) {
  const qc = useQueryClient();
  const [blocked, setBlocked] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  useEffect(() => onAdminProxyRequired(() => setBlocked(true)), []);

  async function signOut(): Promise<void> {
    setSigningOut(true);
    let loggedOut = false;
    try {
      await withAuthLock(() => api.post('/auth/logout'));
      loggedOut = true;
    } catch {
      // Handled below: local state is cleared either way.
    }
    markUnauthenticated();
    broadcastLogout();
    qc.clear();
    if (loggedOut) {
      location.replace('/login');
      return;
    }
    setSigningOut(false);
    setSignOutFailed(true);
  }

  if (!blocked) return <>{children}</>;
  return (
    <main className="standalone-state-page">
      <EmptyState
        variant="access"
        title="Open the admin console through your access gateway"
        description="Your administrator access must go through your organisation's access proxy. Open the admin console through it, or sign out."
        action={
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              alignItems: 'center',
            }}
          >
            <button
              type="button"
              className="btn btn-outline"
              disabled={signingOut}
              onClick={() => void signOut()}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
            {signOutFailed && (
              <p role="status" style={{ margin: 0 }}>
                We couldn't finish signing you out here. Open the admin console
                through your access gateway to sign out.
              </p>
            )}
          </div>
        }
      />
    </main>
  );
}
