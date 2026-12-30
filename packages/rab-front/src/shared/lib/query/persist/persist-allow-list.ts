import type { QueryKey } from '@tanstack/react-query';

/**
 * Owner prompt 2026-12-26 §1.2 / §1.3: what may be saved in the browser across a reload. Default deny: a query is saved
 * only when its key matches a rule below, never when it also matches NEVER_PERSIST (checked first), and only the fields
 * a rule's `project` keeps. Lead-approved mapping (2026-12-26): the owner's allow-list items, by the real keys.
 *
 * The server stays the source of truth: a restored answer is shown at once and asked for again (the role and permission
 * list always, every other entry when it is stale); the server re-checks every permission on every request.
 */
const ANY = '*';

export interface PersistRule {
  pattern: readonly string[];
  why: string;
  /** The fields that may be written; anything else in the answer stays in memory only. */
  project?: (data: unknown) => unknown;
}

/** The type a kept field must have; a field of any other type drops the whole entry (a planted or changed answer). */
type FieldType = 'string' | 'string?' | 'boolean' | 'string[]';

function hasType(value: unknown, type: FieldType): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'string?':
      return value === null || typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'string[]':
      return Array.isArray(value) && value.every((item) => typeof item === 'string');
  }
}

function pick(fields: Readonly<Record<string, FieldType>>) {
  return (data: unknown): unknown => {
    if (data === null) return null; // an answer of "none" (e.g. no workspace yet) is kept as it is
    if (typeof data !== 'object' || Array.isArray(data)) return undefined; // an unexpected shape is not written
    const source = data as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [field, type] of Object.entries(fields)) {
      if (!Object.hasOwn(source, field) || source[field] === undefined) continue;
      if (!hasType(source[field], type)) return undefined;
      out[field] = source[field];
    }
    return out;
  };
}

/** Only `name: boolean` pairs: the permission list is flags, and nothing else on it is kept. */
function booleanFlags(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const out: Record<string, boolean> = {};
  for (const [name, value] of Object.entries(data as Record<string, unknown>)) if (typeof value === 'boolean') out[name] = value;
  return out;
}

const workspaceFields = pick({ id: 'string', name: 'string', subdomain: 'string', logoKey: 'string?', status: 'string', schemaStatus: 'string?', schemaRequired: 'boolean', onboardingCompletedAt: 'string?', createdAt: 'string' });
const UNSETTLED_SCHEMA = new Set(['CREATING', 'FAILED', 'MIGRATING']);

export const PERSIST_ALLOW_LIST: readonly PersistRule[] = [
  // "the signed-in user's own role and permission list" (no name, email, session id or expiry)
  { pattern: ['me'], why: "the signed-in user's own roles", project: pick({ id: 'string', roles: 'string[]', isPlatformAdmin: 'boolean', organisationId: 'string', workspaceId: 'string?' }) },
  { pattern: ['auth', 'capabilities'], why: "the signed-in user's own permission list", project: booleanFlags },
  // "feature switches": the AI switches are not saved. Their key carries the session id (features/ai/aiApi.ts aiKeys:
  // scope = generation:session:workspace), and session data is never written. The other switches ride on the permission
  // list above.
  // "theme and accent" (and the other display preferences on the same answer)
  {
    pattern: ['profile', 'preferences'],
    why: 'theme, navigation style, time zone and date/time formats',
    project: pick({ theme: 'string', accent: 'string?', navPreference: 'string', timezone: 'string', dateFormat: 'string', timeFormat: 'string', firstDayOfWeek: 'string' }),
  },
  // "workspace name and logo". Only a settled answer: a saved "renamed" or "not found" would redirect or block the page
  // on an old answer before the server is asked again.
  {
    pattern: ['workspace-host'],
    why: 'the workspace name and address for this host (public)',
    project: (data) => {
      if (typeof data !== 'object' || data === null) return undefined;
      const host = data as { state?: unknown; workspace?: { subdomain?: unknown; displayName?: unknown } };
      if (host.state === 'default') return pick({ state: 'string', defaultUrl: 'string?', workspaceBaseDomain: 'string?' })(data);
      if (host.state !== 'workspace' || typeof host.workspace !== 'object' || host.workspace === null) return undefined;
      const top = pick({ state: 'string', defaultUrl: 'string?', workspaceBaseDomain: 'string?', canonicalUrl: 'string?' })(data);
      const workspace = pick({ subdomain: 'string', displayName: 'string?' })(host.workspace) as { subdomain?: string; displayName?: string | null } | undefined;
      if (!top || !workspace || typeof workspace.subdomain !== 'string') return undefined;
      return { ...(top as object), workspace: { subdomain: workspace.subdomain, displayName: workspace.displayName ?? null } };
    },
  },
  // Only a finished workspace: the onboarding gate redirects on what it reads, and an old "not set up yet" answer would
  // send someone who has since finished (on another device) back into onboarding before the server is asked again.
  {
    pattern: ['manager-workspace'],
    why: "the workspace's name, address and logo, once it is set up (read by the onboarding gate)",
    project: (data) => {
      if (typeof data !== 'object' || data === null) return undefined;
      const workspace = data as { onboardingCompletedAt?: unknown; schemaStatus?: unknown };
      if (!workspace.onboardingCompletedAt || UNSETTLED_SCHEMA.has(String(workspace.schemaStatus))) return undefined;
      return workspaceFields(data);
    },
  },
];

/**
 * Never saved, whatever the allow-list says (defence in depth, checked first): payroll, timesheets, attendance and
 * invoices; staff and other people's personal details; offers and shifts; the audit log; AI conversations; tokens and
 * session data; pay rates; the admin panel.
 */
export const NEVER_PERSIST: readonly (readonly string[])[] = [
  ['payroll'], ['reports'], ['attendance'], ['venue-role-rates'], ['dashboard', 'hours'],
  ['staff'], ['managers'], ['venue-managers'], ['members'], ['member-invitations'], ['time-off'], ['timeline'],
  ['offers'], ['offer-batch'], ['shifts'], ['shift'], ['venue-offers'], ['venue-pipeline'], ['up-next'],
  ['audit-logs'], ['ai'], // every AI key: conversations, and a scope that carries the session id
  ['profile', 'sessions'], ['auth', 'mfa'], ['auth-config'], ['auth-me'],
  ['admin'],
];

function matches(pattern: readonly string[], key: QueryKey): boolean {
  return key.length >= pattern.length && pattern.every((segment, i) => segment === ANY || key[i] === segment);
}

/**
 * The rule that allows saving `key`, or undefined (not saved). The never-save list matches by prefix; the allow-list
 * only matches a key of exactly the rule's length, so no extra segment (a session id, a filter, another person's id)
 * can ride along on an allowed key into the store.
 */
export function persistRuleFor(key: QueryKey): PersistRule | undefined {
  if (NEVER_PERSIST.some((pattern) => matches(pattern, key))) return undefined;
  return PERSIST_ALLOW_LIST.find((rule) => key.length === rule.pattern.length && matches(rule.pattern, key));
}

export function mayPersist(key: QueryKey): boolean {
  return persistRuleFor(key) !== undefined;
}
