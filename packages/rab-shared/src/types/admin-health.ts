/**
 * The platform-admin Health report's card model, shared by the server (`AdminHealthService`) and the web console's
 * Health tab. One source for the key union so a card the server adds is a compile error in every client lookup keyed by
 * it (BUG-033: the server's `upgrade` card had no icon on the client and the tab crashed).
 */
export type AdminHealthCardKey =
  | 'api'
  | 'database'
  | 'redis'
  | 'worker'
  | 'scheduler'
  | 'provisioner'
  | 'email'
  | 'storage'
  | 'auditEvents'
  | 'upgrade';

/** The panel's status model (mockup v2). */
export type AdminHealthCardStatus =
  'healthy' | 'warning' | 'degraded' | 'unavailable';
