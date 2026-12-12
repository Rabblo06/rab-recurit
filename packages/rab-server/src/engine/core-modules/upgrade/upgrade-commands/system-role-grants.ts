/**
 * §75 (owner decision 2026-12-09): "give permission X to system role Y in every existing organisation" is an UPGRADE COMMAND,
 * never a migration loop. A core migration cannot see the organisations (core.organisation is FORCE RLS, owned by
 * rab_secure_owner, so `FOR o IN SELECT id FROM core.organisation` runs zero times; StaffDocumentPermissions1786722310000
 * granted nothing that way), and a single blind statement reports nothing per organisation. Owner's model: Twenty's
 * per-workspace backfill commands (a `runOnWorkspace` body driven by a workspace iterator; read for ideas only, AGPL, no code
 * copied).
 *
 * The unit (owner decision 2026-12-09, extending §75): an ORGANISATION command (organisation-upgrade-command.ts), run by the
 * organisation command runner once per organisation in its own transaction (crewflow, the organisation bound under FORCE
 * RLS), with the per-organisation state in core.upgrade_organisation_step: a failed organisation is held back on its own and
 * retried alone by the next start; every other organisation, the start and the workspace pass go on. Every organisation
 * listed by core.worker_list_organisations is visited, with or without a READY workspace. The runner refuses any write
 * outside the declared tables (core.role_permission, core.role).
 *
 * A step is one declaration: `systemRoleGrantCommand({ name, timestamp, grants: { manager: ['x.view'], staff: ['x.own'] } })`.
 * Per organisation it:
 *   1. refuses (throws: the step fails for that workspace, nothing written) when a declared permission is not in the catalogue;
 *   2. plans: every (org-level system role of a declared key) x (declared permission), and whether the grant exists;
 *   3. adds only the missing grants (existing ones are skipped, never rewritten) and bumps permission_version ONCE per role that
 *      gained a grant, so cached authorisation snapshots die;
 *   4. re-plans under the same binding and throws if any declared grant is still missing (fail closed);
 *   5. logs `organisation <id>: checked N, added A, skipped S` (plus the role:permission pairs added).
 * `dryRun: true` (the operator's `upgrade --dry-run`) runs steps 1, 2 and the summary only: SELECTs, nothing written.
 *
 * Statements: constants of this file, every value a bound parameter. Files under upgrade-commands/ import only types and
 * reach the database only through the query they are handed (source guard, workspace-command-runner.spec.ts).
 */
import type { Query } from '../upgrade-migration.service';
import { organisationCommand, OrganisationStepRefused, OrganisationUpgradeCommand } from './organisation-upgrade-command';

/** System role key -> the permission keys it must hold. Org-level SYSTEM roles only (workspace and custom roles never). */
export type SystemRoleGrants = Readonly<Record<string, readonly string[]>>;

export interface SystemRoleGrantSpec {
  /** Class-like step name: [A-Za-z][A-Za-z0-9]*. */
  readonly name: string;
  /** 13-digit creation timestamp (order inside the release). */
  readonly timestamp: number;
  readonly grants: SystemRoleGrants;
}

export interface SystemRoleGrantOutcome {
  readonly organisationId: string;
  readonly dryRun: boolean;
  /** (role, permission) pairs examined: existing org-level system roles of a declared key x their declared permissions. */
  readonly checked: number;
  /** Grants written (dry run: grants that WOULD be written). */
  readonly added: number;
  /** Grants already present (left untouched). */
  readonly skipped: number;
  /** `role:permission` of every added (dry run: missing) grant, sorted. */
  readonly addedGrants: readonly string[];
  /** Declared role keys with no org-level system role in this organisation (nothing to grant). */
  readonly absentRoles: readonly string[];
}

/** A refusal of the declaration or of one organisation (error class SYSTEM_ROLE_GRANT, recorded for a held-back organisation). */
export class SystemRoleGrantError extends OrganisationStepRefused {
  constructor(message: string) {
    super('SYSTEM_ROLE_GRANT', message);
    this.name = 'SystemRoleGrantError';
  }
}

/** $1 = permission keys. The declared keys present in the catalogue (core.permission has no RLS). */
export const SYSTEM_ROLE_GRANT_CATALOGUE_SQL = `SELECT p.key FROM core.permission p WHERE p.key = ANY ($1::text[])`;

/**
 * $1 = organisation id, $2 / $3 = parallel arrays (role key, permission key) of the declared pairs. One row per pair whose role
 * exists as an org-level system role of the organisation, with whether the grant is present. Read under the runner's binding.
 * (The two-array `unnest(a, b)` is FROM-clause syntax and cannot be schema-qualified; pg_catalog is always searched first.)
 */
export const SYSTEM_ROLE_GRANT_PLAN_SQL = `SELECT r.id::text AS role_id, r.key AS role_key, p.id::text AS permission_id, p.key AS permission_key,
       EXISTS (SELECT 1 FROM core.role_permission x WHERE x.role_id = r.id AND x.permission_id = p.id) AS present
  FROM unnest($2::text[], $3::text[]) AS g(role_key, permission_key)
  JOIN core.role r ON r.organisation_id = $1::uuid AND r.workspace_id IS NULL AND r.is_system AND r.key = g.role_key
  JOIN core.permission p ON p.key = g.permission_key
 ORDER BY r.key, p.key`;

/**
 * $1 = organisation id, $2 / $3 = parallel arrays (role id, permission id) of the planned missing grants. Inserts each one that
 * is still missing, only on an org-level system role of the organisation; returns what it inserted.
 */
export const SYSTEM_ROLE_GRANT_INSERT_SQL = `INSERT INTO core.role_permission (role_id, permission_id, organisation_id)
SELECT r.id, g.permission_id, r.organisation_id
  FROM unnest($2::uuid[], $3::uuid[]) AS g(role_id, permission_id)
  JOIN core.role r ON r.id = g.role_id AND r.organisation_id = $1::uuid AND r.workspace_id IS NULL AND r.is_system
 WHERE NOT EXISTS (SELECT 1 FROM core.role_permission x WHERE x.role_id = g.role_id AND x.permission_id = g.permission_id)
RETURNING role_id::text AS role_id, permission_id::text AS permission_id`;

/** $1 = organisation id, $2 = the ids of the roles that gained a grant. One bump per role. */
export const SYSTEM_ROLE_GRANT_BUMP_SQL = `UPDATE core.role SET permission_version = permission_version + 1
 WHERE organisation_id = $1::uuid AND workspace_id IS NULL AND is_system AND id = ANY ($2::uuid[])
RETURNING id::text AS id`;

type PlanRow = { role_id: string; role_key: string; permission_id: string; permission_key: string; present: boolean };

const NAME_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

/** Pure: the declared (role key, permission key) pairs, validated and de-duplicated, sorted. */
export function declaredPairs(grants: SystemRoleGrants): Array<[string, string]> {
  const out = new Map<string, [string, string]>();
  for (const [role, perms] of Object.entries(grants)) {
    if (!/^[a-z][a-z0-9_]*$/.test(role)) throw new SystemRoleGrantError(`invalid system role key ${JSON.stringify(role)}`);
    if (role.startsWith('custom_')) throw new SystemRoleGrantError(`${role} is a custom (workspace) role key; only org-level system roles are granted here`);
    if (!perms.length) throw new SystemRoleGrantError(`no permission declared for role ${role}`);
    for (const p of perms) {
      if (!KEY_RE.test(p)) throw new SystemRoleGrantError(`invalid permission key ${JSON.stringify(p)}`);
      out.set(`${role}:${p}`, [role, p]);
    }
  }
  if (!out.size) throw new SystemRoleGrantError('no grant declared');
  return [...out.values()].sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`));
}

/**
 * Adds the declared grants that are missing in ONE organisation, under the caller's tenant binding (the runner's, in its
 * transaction). Never commits, never re-binds. `dryRun`: SELECTs only.
 */
export async function grantSystemRolePermissions(
  query: Query,
  organisationId: string,
  grants: SystemRoleGrants,
  options: { dryRun?: boolean } = {},
): Promise<SystemRoleGrantOutcome> {
  const dryRun = options.dryRun === true;
  const pairs = declaredPairs(grants);
  const roleKeys = pairs.map(([r]) => r);
  const permKeys = pairs.map(([, p]) => p);
  const catalogue = new Set(((await query(SYSTEM_ROLE_GRANT_CATALOGUE_SQL, [[...new Set(permKeys)]])) as Array<{ key: string }>).map((r) => r.key));
  const unknown = [...new Set(permKeys)].filter((k) => !catalogue.has(k));
  if (unknown.length) throw new SystemRoleGrantError(`permission(s) not in the catalogue: ${unknown.sort().join(', ')}`);

  const plan = (await query(SYSTEM_ROLE_GRANT_PLAN_SQL, [organisationId, roleKeys, permKeys])) as PlanRow[];
  const missing = plan.filter((r) => !r.present);
  const presentRoles = new Set(plan.map((r) => r.role_key));
  const absentRoles = [...new Set(roleKeys)].filter((k) => !presentRoles.has(k)).sort();
  const label = (r: { role_key: string; permission_key: string }) => `${r.role_key}:${r.permission_key}`;
  const base = { organisationId, dryRun, checked: plan.length, skipped: plan.length - missing.length, absentRoles };
  if (dryRun) return { ...base, added: missing.length, addedGrants: missing.map(label).sort() };
  if (missing.length === 0) return { ...base, added: 0, addedGrants: [] };

  const inserted = (await query(SYSTEM_ROLE_GRANT_INSERT_SQL, [organisationId, missing.map((r) => r.role_id), missing.map((r) => r.permission_id)])) as Array<{
    role_id: string;
    permission_id: string;
  }>;
  const roles = [...new Set(inserted.map((r) => r.role_id))];
  if (roles.length) {
    const bumped = (await query(SYSTEM_ROLE_GRANT_BUMP_SQL, [organisationId, roles])) as Array<{ id: string }>;
    if (bumped.length !== roles.length) throw new SystemRoleGrantError(`permission_version bumped on ${bumped.length} of ${roles.length} role(s)`);
  }
  const after = (await query(SYSTEM_ROLE_GRANT_PLAN_SQL, [organisationId, roleKeys, permKeys])) as PlanRow[];
  const still = after.filter((r) => !r.present);
  if (still.length || after.length !== plan.length) {
    throw new SystemRoleGrantError(`${still.length} grant(s) still missing after the insert (${still.map(label).sort().join(', ') || 'plan changed'})`);
  }
  const byId = new Map(missing.map((r) => [`${r.role_id}:${r.permission_id}`, label(r)]));
  return { ...base, added: inserted.length, addedGrants: inserted.map((r) => byId.get(`${r.role_id}:${r.permission_id}`) ?? '?').sort() };
}

/** The summary of one organisation (the runner prefixes the step, the organisation id and any dry-run tag). Keys only. */
export function describeGrantOutcome(o: SystemRoleGrantOutcome): string {
  const absent = o.absentRoles.length ? `; no system role ${o.absentRoles.join(', ')}` : '';
  const pairs = o.addedGrants.length ? ` (${o.addedGrants.join(', ')})` : '';
  return `checked ${o.checked}, ${o.dryRun ? 'would add' : 'added'} ${o.added}, skipped ${o.skipped}${absent}${pairs}`;
}

/** The core tables a grant command writes: the grants, and each changed role's permission_version. */
export const SYSTEM_ROLE_GRANT_WRITES = Object.freeze(['role_permission', 'role'] as const);

export interface SystemRoleGrantCommand extends OrganisationUpgradeCommand {
  readonly grants: SystemRoleGrants;
}

/** One declaration -> an organisation command that grants `spec.grants` in every organisation (see the header). */
export function systemRoleGrantCommand(spec: SystemRoleGrantSpec): SystemRoleGrantCommand {
  if (!NAME_RE.test(spec.name)) throw new SystemRoleGrantError(`invalid step name ${JSON.stringify(spec.name)}`);
  if (!/^\d{13}$/.test(String(spec.timestamp))) throw new SystemRoleGrantError(`invalid timestamp for ${spec.name}`);
  declaredPairs(spec.grants);
  const grants: SystemRoleGrants = Object.freeze(Object.fromEntries(Object.entries(spec.grants).map(([k, v]) => [k, Object.freeze([...v])])));
  const command = organisationCommand({
    name: spec.name,
    timestamp: spec.timestamp,
    writes: SYSTEM_ROLE_GRANT_WRITES,
    runOnOrganisation: async ({ query, organisationId, dryRun }) => {
      const outcome = await grantSystemRolePermissions(query, organisationId, grants, { dryRun });
      return { changed: outcome.added, summary: describeGrantOutcome(outcome) };
    },
  });
  return Object.freeze({ ...command, grants });
}
