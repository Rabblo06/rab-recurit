import type { AxiosInstance } from 'axios';
import { isAdminProxyRequired } from '../../../shared/api';

/**
 * Admin sign-in like Twenty, PR 7 (contract §7.7; Twenty maps IDENTITY_ASSERTION_REQUIRED to 403 in
 * `auth/filters/auth-rest-api-exception.filter.ts:49-56`): with the operator's identity proxy on, a platform admin's
 * request that did not come through it answers 403 `ADMIN_IDENTITY_ASSERTION_REQUIRED`. The session is not over, so
 * nothing here refreshes, retries or signs out: subscribers (the gate) replace the app with one message instead. The
 * error still reaches the original caller unchanged.
 */
type Listener = () => void;
const listeners = new Set<Listener>();
let installedOn: AxiosInstance | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

/** Watches every response of `client` for the proxy 403. Installed once per client. */
export function installAdminProxyWatcher(client: AxiosInstance): void {
  if (installedOn === client || !client?.interceptors?.response) return;
  installedOn = client;
  client.interceptors.response.use(undefined, (error: unknown) => {
    if (isAdminProxyRequired(error)) notify();
    return Promise.reject(error);
  });
}

/** The same, for an error seen outside the watched client (the raw identity read in shared/api). */
export function notifyIfAdminProxyRequired(error: unknown): void {
  if (isAdminProxyRequired(error)) notify();
}

export function onAdminProxyRequired(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
