// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table, column, constraint, trigger, policy and role names, numeric limits); no request or row data reaches these templates. Reviewed 2026-12-06 (Venue Manager request party names and per-person roles, DRAFT for owner SQL review).
/**
 * Venue Manager staffing requests (owner handoff 2026-12-03 "Send Shift party names, assignment roles and Venue Manager role
 * creation"): a request's party name and each requested person's own job role. SQL of migration
 * ShiftPartyAndStaffRole1786722410000, kept as data so the exact statements can be reviewed, scanned and unit-tested.
 * DRAFT — owner SQL review first.
 *
 * WHY TWO `core` TABLES AND NOT COLUMNS ON shift / shift_request_staff / shift_assignment. Those three are workspace business
 * tables (workspace-tables.ts): with HWS on (the default outside production, and every CI server job) their rows live in
 * `workspace_<hex>`, so a column has to be added to every workspace schema too. That is a workspace STRUCTURE LEVEL: a
 * workspace upgrade command of release 0.7.0 (0.6.0 is published and frozen), a re-created core.provision_workspace, new
 * verify counts and measured fingerprints for PostgreSQL 16 / 17 / 18. Release 0.7.0 is not registered on main (#175) and
 * levels 23–27 are taken by the open, stacked chain #177 → #243 → #300 → #310 → #353, so a level-28 command could not be
 * activated, tested by CI or merged before all of them. A column on the core copy alone would be wrong with HWS on (the rows
 * are not there). Same decision and shape as core.staff_role_rate (#311, lead decision 2026-11-21), staff documents (#280)
 * and the metadata tables: tenant data of exactly one workspace, in `core` with organisation_id AND workspace_id and FORCE
 * RLS, always named schema-qualified (`core.…`), so it reads the same with HWS on or off and needs no cutover copy.
 * TRADE-OFF: no foreign key to shift, staff_profile or job_role (those rows live in the workspace schema with HWS on, which
 * a core constraint cannot name). SchedulingService proves every id is in the caller's organisation, workspace and scope on
 * every write (404 otherwise), and a row is only ever read joined to its live parent (shift / shift_request_staff /
 * shift_assignment), so a row left behind by a deleted parent is never read.
 *
 * core.shift_party — at most one row per shift: the Venue Manager's party / event title for a request.
 *   - insert-only: crewflow_app holds SELECT and INSERT; the owner login (which inherits the owner crewflow) is refused
 *     UPDATE / DELETE / TRUNCATE by the reviewed core.owner_login_grant_parity_guard() (statement triggers, no new function);
 *   - party_name already trimmed and 1–200 characters (CHECK; the DTO and the service trim and bound it first).
 *
 * core.shift_staff_role — at most one row per (shift, staff member): that person's job role when it DIFFERS from the shift's
 * own job role. No row = the shift's role (every shift before this migration, and every default-role recipient). The
 * effective role of a requested person and of their assignment is COALESCE(row.job_role_id, shift.job_role_id) everywhere
 * (offers, attendance, payroll, reports, reviews). Rates are never stored here: the assignment's pay_rate_snapshot_pence is
 * resolved for the effective role (venue role rate → job role default) and snapshotted at confirmation (architecture §1 A6).
 *   - crewflow_app holds SELECT, INSERT and DELETE (a pending request's recipient removed by the approving manager deletes
 *     the person's role with it; before confirmation a delete changes the price confirmation snapshots, after it only the
 *     role label — the snapshot stands; SECURITY TRADE-OFF in THREAT-MODEL.md); never UPDATE — a role is replaced only by delete + insert, while the request is pending
 *     (SchedulingService). The owner login is refused UPDATE / TRUNCATE by the same guard.
 *
 * Both tables:
 *   - layer 4 (tenant): organisation_id = core.current_org() AND workspace_id = core.current_workspace(), on every policy;
 *     with no tenant bound every predicate is NULL: zero rows, and every write refused;
 *   - INSERT also requires created_by = core.current_uid() (the row names its real author, the requesting Venue Manager);
 *   - layer 5 (the tighter venue / own predicate) is NOT expressed in SQL: venue assignment (manager_venue) and staff
 *     ownership (staff_profile) are workspace tables a core policy cannot name with HWS on. Same as the parent tables
 *     (core.shift / shift_request_staff / shift_assignment carry only the tenant policy): venue / own scope is enforced by
 *     the service and by every read joining through the scoped parent row. Nor could a policy tell the requesting Venue
 *     Manager from staff: rab.actor_type does not distinguish staff from Venue Manager sessions today. The rows hold no
 *     money, but shift_staff_role.job_role_id DETERMINES the rate priced at send and snapshotted at confirmation, which is
 *     why only SchedulingService (after its venue / own scope checks) inserts it. See the SECURITY TRADE-OFF in
 *     THREAT-MODEL.md.
 *   - organisation and workspace offboarding cascade (foreign keys to core.organisation and core.manager_workspace).
 * Trigger names deliberately do not match `_%_grant_parity_%`: that is the frozen PAY-1 set, counted by its own checks.
 */

export const SHIFT_PARTY_TABLE = 'shift_party';
export const SHIFT_STAFF_ROLE_TABLE = 'shift_staff_role';

/** Bound of the party name (also the DTO's @MaxLength and the service's check). */
export const SHIFT_PARTY_NAME_MAX = 200;

const TENANT = `(organisation_id = core.current_org()) AND (workspace_id = core.current_workspace())`;
const AUTHOR = `(created_by = core.current_uid())`;

export const SHIFT_PARTY_STAFF_ROLE_TABLE_SQL: readonly string[] = Object.freeze([
  `CREATE TABLE core.shift_party (
  shift_id        uuid         NOT NULL,
  organisation_id uuid         NOT NULL,
  workspace_id    uuid         NOT NULL,
  party_name      varchar(${SHIFT_PARTY_NAME_MAX}) NOT NULL,
  created_by      uuid         NOT NULL,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT shift_party_pkey PRIMARY KEY (shift_id),
  CONSTRAINT shift_party_organisation_id_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE,
  CONSTRAINT shift_party_workspace_fkey FOREIGN KEY (workspace_id, organisation_id) REFERENCES core.manager_workspace(id, organisation_id) ON DELETE CASCADE,
  CONSTRAINT shift_party_name_check CHECK (party_name = btrim(party_name) AND char_length(party_name) BETWEEN 1 AND ${SHIFT_PARTY_NAME_MAX})
)`,
  `CREATE TABLE core.shift_staff_role (
  shift_id         uuid        NOT NULL,
  staff_profile_id uuid        NOT NULL,
  organisation_id  uuid        NOT NULL,
  workspace_id     uuid        NOT NULL,
  job_role_id      uuid        NOT NULL,
  created_by       uuid        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shift_staff_role_pkey PRIMARY KEY (shift_id, staff_profile_id),
  CONSTRAINT shift_staff_role_organisation_id_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE,
  CONSTRAINT shift_staff_role_workspace_fkey FOREIGN KEY (workspace_id, organisation_id) REFERENCES core.manager_workspace(id, organisation_id) ON DELETE CASCADE
)`,
  // One index per table serves both tenant foreign keys (index-hygiene rule 1: organisation_id leads; the composite
  // (workspace_id, organisation_id) key is its first two columns in any order) and the offboarding cascades.
  'CREATE INDEX shift_party_tenant_idx ON core.shift_party (organisation_id, workspace_id)',
  'CREATE INDEX shift_staff_role_tenant_idx ON core.shift_staff_role (organisation_id, workspace_id)',
]);

/** The guard triggers (statement level, the reviewed core.owner_login_grant_parity_guard() with no argument: refuse all). */
export const SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS = Object.freeze([
  { table: SHIFT_PARTY_TABLE, name: 'shift_party_insert_only_update', event: 'UPDATE' },
  { table: SHIFT_PARTY_TABLE, name: 'shift_party_insert_only_delete', event: 'DELETE' },
  { table: SHIFT_PARTY_TABLE, name: 'shift_party_insert_only_truncate', event: 'TRUNCATE' },
  { table: SHIFT_STAFF_ROLE_TABLE, name: 'shift_staff_role_no_update', event: 'UPDATE' },
  { table: SHIFT_STAFF_ROLE_TABLE, name: 'shift_staff_role_no_truncate', event: 'TRUNCATE' },
] as const);

export const SHIFT_PARTY_STAFF_ROLE_SECURITY_SQL: readonly string[] = Object.freeze([
  'ALTER TABLE core.shift_party ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.shift_party FORCE ROW LEVEL SECURITY',
  'REVOKE ALL ON TABLE core.shift_party FROM PUBLIC',
  `CREATE POLICY shift_party_select ON core.shift_party AS PERMISSIVE FOR SELECT TO PUBLIC
  USING (${TENANT})`,
  `CREATE POLICY shift_party_insert ON core.shift_party AS PERMISSIVE FOR INSERT TO PUBLIC
  WITH CHECK (${TENANT} AND ${AUTHOR})`,
  'GRANT SELECT, INSERT ON TABLE core.shift_party TO crewflow_app',
  'ALTER TABLE core.shift_staff_role ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.shift_staff_role FORCE ROW LEVEL SECURITY',
  'REVOKE ALL ON TABLE core.shift_staff_role FROM PUBLIC',
  `CREATE POLICY shift_staff_role_select ON core.shift_staff_role AS PERMISSIVE FOR SELECT TO PUBLIC
  USING (${TENANT})`,
  `CREATE POLICY shift_staff_role_insert ON core.shift_staff_role AS PERMISSIVE FOR INSERT TO PUBLIC
  WITH CHECK (${TENANT} AND ${AUTHOR})`,
  `CREATE POLICY shift_staff_role_delete ON core.shift_staff_role AS PERMISSIVE FOR DELETE TO PUBLIC
  USING (${TENANT})`,
  'GRANT SELECT, INSERT, DELETE ON TABLE core.shift_staff_role TO crewflow_app',
  ...SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS.map(
    (g) => `CREATE TRIGGER ${g.name} BEFORE ${g.event} ON core.${g.table} FOR EACH STATEMENT EXECUTE FUNCTION core.owner_login_grant_parity_guard()`,
  ),
]);

/** Run inside withCrewflowCoreCreate (crewflow needs CREATE on core to become the owner). */
export const SHIFT_PARTY_STAFF_ROLE_OWNERSHIP_SQL: readonly string[] = Object.freeze([
  'ALTER TABLE core.shift_party OWNER TO crewflow',
  'ALTER TABLE core.shift_staff_role OWNER TO crewflow',
]);

/** Pre-flight facts: what the migration relies on, and whether the tables already exist. */
export const SHIFT_PARTY_STAFF_ROLE_PREFLIGHT_SQL = `
SELECT (pg_catalog.to_regclass('core.shift_party') IS NOT NULL)::int + (pg_catalog.to_regclass('core.shift_staff_role') IS NOT NULL)::int AS tables_present,
       pg_catalog.to_regprocedure('core.owner_login_grant_parity_guard()') IS NOT NULL AS parity_guard,
       pg_catalog.to_regprocedure('core.current_org()') IS NOT NULL AND pg_catalog.to_regprocedure('core.current_workspace()') IS NOT NULL
         AND pg_catalog.to_regprocedure('core.current_uid()') IS NOT NULL AS tenant_functions,
       EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
                WHERE k.conrelid = 'core.manager_workspace'::pg_catalog.regclass AND k.contype IN ('u', 'p')
                  AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attname)
                         FROM pg_catalog.pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)) = ARRAY['id', 'organisation_id']) AS workspace_key,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('crewflow', 'crewflow_app'))::int AS roles`;

/** down(): retention — refuses while either table holds a row (counted after NO FORCE in down()'s own transaction). */
export const SHIFT_PARTY_STAFF_ROLE_DOWN_UNFORCE_SQL: readonly string[] = Object.freeze([
  'ALTER TABLE core.shift_party NO FORCE ROW LEVEL SECURITY',
  'ALTER TABLE core.shift_staff_role NO FORCE ROW LEVEL SECURITY',
]);
export const SHIFT_PARTY_STAFF_ROLE_ROWS_SQL =
  'SELECT (SELECT pg_catalog.count(*) FROM core.shift_party)::int + (SELECT pg_catalog.count(*) FROM core.shift_staff_role)::int AS n';
export const SHIFT_PARTY_STAFF_ROLE_DOWN_SQL: readonly string[] = Object.freeze(['DROP TABLE core.shift_staff_role', 'DROP TABLE core.shift_party']);

/** Post-condition per table: owner, RLS, ACL (non-owner grantees), column ACL, policies and triggers. */
export const SHIFT_PARTY_STAFF_ROLE_STATE_SQL = `
SELECT c.relname::text AS "table",
       pg_catalog.pg_get_userbyid(c.relowner)::text AS owner,
       c.relrowsecurity AS rls,
       c.relforcerowsecurity AS force,
       coalesce((SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
          SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END || ':' || a.privilege_type AS v
            FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner) x), '') AS acl,
       coalesce((SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
          SELECT pg_catalog.pg_get_userbyid(a.grantee)::text || ':' || a.privilege_type || ':' || att.attname::text AS v
            FROM pg_catalog.pg_attribute att CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
           WHERE att.attrelid = c.oid AND att.attacl IS NOT NULL AND NOT att.attisdropped AND a.grantee <> c.relowner) x), '') AS column_acl,
       coalesce((SELECT pg_catalog.string_agg(p.polname || ':' || p.polcmd::text, ',' ORDER BY p.polname)
          FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid), '') AS policies,
       coalesce((SELECT pg_catalog.string_agg(t.tgname || ':' || t.tgenabled::text || ':' || t.tgfoid::pg_catalog.regprocedure::text, ',' ORDER BY t.tgname)
          FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal), '') AS triggers
  FROM pg_catalog.pg_class c
 WHERE c.relnamespace = 'core'::pg_catalog.regnamespace AND c.relname IN ('shift_party', 'shift_staff_role')
 ORDER BY c.relname`;

export interface ShiftPartyStaffRoleTableState {
  table: string;
  owner: string;
  rls: boolean;
  force: boolean;
  acl: string;
  column_acl: string;
  policies: string;
  triggers: string;
}

const GUARD = 'core.owner_login_grant_parity_guard()';
const triggersOf = (table: string) =>
  SHIFT_PARTY_STAFF_ROLE_GUARD_TRIGGERS.filter((g) => g.table === table)
    .map((g) => `${g.name}:O:${GUARD}`)
    .sort()
    .join(',');

export const EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE: readonly Readonly<ShiftPartyStaffRoleTableState>[] = Object.freeze([
  Object.freeze({
    table: SHIFT_PARTY_TABLE,
    owner: 'crewflow',
    rls: true,
    force: true,
    acl: 'crewflow_app:INSERT,crewflow_app:SELECT',
    column_acl: '',
    policies: 'shift_party_insert:a,shift_party_select:r',
    triggers: triggersOf(SHIFT_PARTY_TABLE),
  }),
  Object.freeze({
    table: SHIFT_STAFF_ROLE_TABLE,
    owner: 'crewflow',
    rls: true,
    force: true,
    acl: 'crewflow_app:DELETE,crewflow_app:INSERT,crewflow_app:SELECT',
    column_acl: '',
    policies: 'shift_staff_role_delete:d,shift_staff_role_insert:a,shift_staff_role_select:r',
    triggers: triggersOf(SHIFT_STAFF_ROLE_TABLE),
  }),
]);

/** Every difference between the catalog and EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE (empty = as reviewed). */
export function shiftPartyStaffRoleStateProblems(rows: readonly ShiftPartyStaffRoleTableState[] | undefined): string[] {
  const problems: string[] = [];
  for (const expected of EXPECTED_SHIFT_PARTY_STAFF_ROLE_STATE) {
    const row = rows?.find((r) => r.table === expected.table);
    if (!row) {
      problems.push(`core.${expected.table}: missing`);
      continue;
    }
    for (const key of Object.keys(expected) as Array<keyof ShiftPartyStaffRoleTableState>) {
      if (String(row[key]) !== String(expected[key])) {
        problems.push(`core.${expected.table}.${key}: expected ${JSON.stringify(expected[key])}, found ${JSON.stringify(row[key])}`);
      }
    }
  }
  return problems;
}
