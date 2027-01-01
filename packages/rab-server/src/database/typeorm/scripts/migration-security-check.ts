// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table, function, role and policy names, numeric limits) or a validated identifier; no request or row data reaches these templates. Reviewed 2026-11-04 (owner-login SQL-injection lint).
/**
 * M2: proves the core migration chain runs under a RESTRICTED (non-superuser) migration identity, and that no migration
 * after Phase 0b silently changes the privilege boundary of the runtime logins. Disposable PostgreSQL only.
 *
 *   MIGRATION_SECURITY_ADMIN_URL=<superuser of a DISPOSABLE loopback cluster> \
 *   CREWFLOW_BOOTSTRAP_PASSWORD=... CREWFLOW_APP_BOOTSTRAP_PASSWORD=... \
 *   ts-node --transpile-only -P packages/rab-server/tsconfig.app.json \
 *     packages/rab-server/src/database/typeorm/scripts/migration-security-check.ts
 *
 * The admin URL is read only from MIGRATION_SECURITY_ADMIN_URL (never DATABASE_URL or .env), must be a loopback host and a
 * superuser of a cluster MARKED disposable (`crewflow.disposable_cluster = on`: a server option on the CI container, a
 * setting of the `postgres` database on a local disposable cluster), and is used for exactly two things: the one-time cluster bootstrap (create the databases the way
 * postgres-init/01-roles.sql does, create the migrator role) and the 30 historical PRIVILEGED_BOOTSTRAP_MIGRATIONS below. The two
 * bootstrap passwords are needed because those historical migrations set them; on a shared disposable cluster pass the
 * values the roles already have, so nothing changes, and set MIGRATION_SECURITY_ALLOW_EXISTING_ROLES=true (without it the
 * harness refuses a cluster where crewflow / crewflow_app already exist). Every other migration runs as MIGRATOR:
 *   LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE, a fresh random password per run (never printed), and only the
 *   memberships the current stage needs: SET-only rab_owner for phase A; rab_secure_owner + crewflow afterwards.
 *
 * Owner-login scenarios (PR 3): MIGRATION_SECURITY_SCENARIOS=owner-login | owner-login:transition | owner-login:unsupported
 * delegate, on a CLEAN cluster, to migrate/owner-login/owner-login-lifecycle-check.ts (bootstrap, the D3(b) shim with golden
 * equivalence, lifecycle, transition, version refusal). They never run together with the scenarios below.
 *
 * Scenarios, each on its own new database:
 *   fresh    empty database -> head. Every privileged migration is first attempted by the restricted migrator and must be
 *            refused with the ledger unchanged; the CF-41 runner must refuse a superuser in phase A, and the migrator
 *            without memberships, crewflow and crewflow_app after the split.
 *   upgrade  the chain before Phase 0b by the historical bootstrap identity (the state existing databases are in), then
 *            Phase 0b by the restricted migrator (down, up again, re-run) and every later migration by the bootstrap superuser.
 *            The pre-0b migrations held to the post-0b rules (PRE_PHASE_0B_HELD_TO_POST_0B_RULES) are held back from the
 *            pre-0b base and run right after Phase 0b, the order every database already at main applies them in; the
 *            fresh scenario keeps strict timestamp order, so both orders run.
 * Phase D: before the first post-0b migration the harness performs the operator bootstrap step for `crewflow_worker`
 * (ensureWorkerRole) — WorkerDispatchPointer1786721300000 refuses to run without it; no migration creates a role.
 * Every migration after Phase 0b (and, in the upgrade scenario, every held one) runs one at a time with a catalog drift
 * check (migration-privilege-drift.ts). At the end
 * of each scenario: secure-owner invariants, the migrator left nothing behind, the security posture matches the golden
 * snapshot, and the RLS coverage gate refuses the legacy crewflow_app / crewflow_worker logins (it runs as crewflow_owner
 * only; the owner-login scenarios run it to completion).
 *
 * Output: database names, migration names and counts. Never a URL, user name or password.
 * MIGRATION_SECURITY_KEEP_DATABASES=true keeps the databases (marked disposable) so the integration suites can run on them;
 * their names are written to MIGRATION_SECURITY_DB_FILE when that is set.
 */
import { CORE_SHIFT_TEAM_REVIEWED_DRIFT } from '../workspace-schema/structure-level-24';
import { CORE_ATTENDANCE_REVIEWED_DRIFT } from '../workspace-schema/attendance-staff-scope-sql';
import { CORE_BREAKS_RECEIPTS_REVIEWED_DRIFT } from '../workspace-schema/attendance-breaks-receipts-sql';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';
import { DataSourceOptions } from 'typeorm';

import { coreMigrationDataSourceOptions, GuardedMigrationDataSource } from '../core/core.datasource';
import { MigrationIdentityError } from '../core/migration-identity';
import { METADATA_TABLES } from '../core/metadata-tables-sql';
import { CORE_PAYSLIP_OWN_PAY_REVIEWED_DRIFT } from '../workspace-schema/payslip-own-pay-rls-sql';
import { CORE_WORKSPACE_COPY_TABLES, DROPPED_OTHER_TABLES } from '../core/drop-core-workspace-copies-sql';
import { PAYROLL_ADJUSTMENT_WORKER_READ_REVIEWED_DRIFT } from '../core/payroll-adjustment-worker-read-sql';
import { postMigrationPrivilegeProblems, privilegeDrift, privilegeDriftSnapshot } from '../core/migration-privilege-drift';
import {
  PHASE_0B_MIGRATION_TIMESTAMP,
  PRE_PHASE_0B_HELD_TO_POST_0B_RULES,
  PRE_PHASE_0B_MIGRATIONS,
  prePhase0bMigrationFingerprint,
} from '../core/migration-source-rules';
import { PREAUTH_DEFINER_EXPRESSION, PREAUTH_FORCE_TABLES, preauthDefinerPolicyName } from '../core/preauth-force-sql';
import { compareWithGolden, readSecurityPostureGoldens } from '../core/security-posture';
import { TEST_DATABASE_ADMIN_URL_NAMES } from '../core/test-database-guard';
import { WORKER_ROLE_FACTS_SQL, WorkerRoleFacts, workerRoleProblems } from '../core/worker-dispatch-pointer-sql';
import { PENDING_FINGERPRINT_VERSIONS } from '../workspace-schema/v1/expected-fingerprints';

export const MIGRATOR = 'rab_ci_migrator';
const ROLE_SPLIT_TIMESTAMP = 1786682000000;
const CREWFLOW_APP_ROLE_TIMESTAMP = 1786687000000;

const ROLES = 'role bootstrap: creates roles / sets passwords, or its guard requires SUPERUSER or CREATEROLE';
const HAND_OVER =
  'hands a new core object to rab_secure_owner before Phase 0b: PostgreSQL requires the new owner to hold CREATE on ' +
  'schema core, which only a superuser bypasses (resolved for later migrations by Phase 0b: rab_secure_owner owns core)';
const ROW_COPY = 'copies or backfills rows across tenants under FORCE RLS: needs SUPERUSER or BYPASSRLS (recurs for any such later backfill)';

/**
 * The EXACT set of historical migrations the restricted migrator cannot run, measured by this harness on 2026-10-28 (fresh
 * scenario, one migration at a time). Not modified and not weakened; each runs as the bootstrap identity, after the
 * restricted attempt has been refused with the ledger unchanged. The list must stay exact in both directions: an unlisted
 * migration that needs privilege fails the run, and so does a listed one that no longer does.
 */
export const PRIVILEGED_BOOTSTRAP_MIGRATIONS: Readonly<Record<number, string>> = {
  1786682000000: ROLES, // role split
  1786687000000: ROLES, // crewflow_app
  1786688000000: ROLES,
  1786691000000: ROLES,
  1786693000000: HAND_OVER,
  1786695000000: HAND_OVER,
  1786703000000: HAND_OVER,
  1786704000000: HAND_OVER,
  1786705000000: HAND_OVER,
  1786706000000: HAND_OVER,
  1786707000000: HAND_OVER,
  1786715000000: HAND_OVER,
  1786717400000: HAND_OVER,
  1786717700000: HAND_OVER, // ReconcileCoreOwnershipAndRuntimeGrants re-owns objects to rab_secure_owner
  1786717800000: HAND_OVER,
  1786719520000: ROW_COPY, // HwsHistoricalRowsPrivilegedCopy: own guard requires SUPERUSER or BYPASSRLS
  1786719610000: HAND_OVER,
  1786719620000: HAND_OVER,
  1786719820000: HAND_OVER,
  1786719830000: HAND_OVER,
  1786719900000: HAND_OVER,
  1786719910000: HAND_OVER,
  1786719980000: HAND_OVER,
  1786720010000: HAND_OVER,
  1786720100000: HAND_OVER,
  1786720220000: HAND_OVER,
  1786720230000: HAND_OVER,
  1786720940000: HAND_OVER,
  1786720960000: ROW_COPY, // row_security = off backfill
  1786720990000: ROW_COPY, // row_security = off backfill
};

/**
 * FROZEN residue of the restricted-migrator FRESH install (M2 finding F3, 2026-10-28), accepted until the H3 remediation;
 * any other leftover fails. Existing databases (the upgrade scenario) have none.
 *   F3: ArchiveAndSearchSchema1786719920000 (workspace-schema/v1/search-vectors.ts) creates the unaccent and pg_trgm
 *       extensions, owned by whoever runs it (the superuser on every existing database). Extension ownership is H3.
 * F2 (core.navigation_layout left with the migration login) is FIXED by NavigationLayoutCrewflowOwner1786721110000: the
 * fresh install must now match the golden posture exactly, and lifecycleChecks() proves the cascades work.
 */
export const KNOWN_FRESH_MIGRATOR_LEFTOVERS = ['extension pg_trgm', 'extension unaccent'];
export const KNOWN_FRESH_POSTURE_DELTA: string[] = [];

/** What Phase 0b itself changes in the drift snapshot, exactly: crewflow loses CREATE on core and stops owning it. */
export const PHASE_0B_EXPECTED_DRIFT = [
  '- owner|schema|core|crewflow',
  '- schema-create|core|crewflow|true',
  '+ owner|schema|core|rab_secure_owner',
  '+ schema-create|core|crewflow|false',
];

/**
 * Reviewed, intentional runtime-privilege changes of individual migrations checked one by one after Phase 0b, by migration
 * file name. Such a migration passes the drift check only when everything it reports (privilege drift, secure-owner
 * invariants, crewflow CREATE on core) is EXACTLY these lines, whitespace collapsed (policy expressions are pretty-printed
 * over several lines, as in security-posture.ts) — any other drift, a missing line or a changed expression fails. Core
 * policies are not in the golden posture snapshot (it pins only the `ws|` copies), so these lines are what pins them.
 *   1786721090000-VenueTeamOrgAdmin (owner decision 2026-10-28, THREAT-MODEL "Assigned Staff for organisation
 *   administrators"): the two module-18 core policies, added only. Run before Phase 0b (fresh scenario) it is not
 *   drift-checked; run after it (upgrade scenario: every database already at main) it is, and this is its exact change.
 *   1786721230000-DeploymentIdentity (Phase B / B3, owner-approved for isolated testing only; THREAT-MODEL "B3: deployment
 *   identity"): the seven RLS policies of core.deployment_identity / core.deployment_identity_history, added only — the
 *   owner-only definer policies (CURRENT_USER = rab_secure_owner) and the RESTRICTIVE deny-all for crewflow / crewflow_app.
 *   Its table / function grants and FORCE RLS are pinned by the golden posture snapshot (16 lines) and its own
 *   post-condition; no runtime login gains a table privilege.
 */
export const REVIEWED_MIGRATION_DRIFT: Readonly<Record<string, readonly string[]>> = {
  '1786721090000-VenueTeamOrgAdmin': [
    "+ policy|staff_profile|staff_profile_org_admin_picker|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.admin_scope'::text, true) = 'venue_team'::text) AND (NOT (EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'revoke'::text))))) AND ((EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'grant'::text)))) OR (EXISTS ( SELECT 1 FROM (((core.user_role ur JOIN core.role r ON ((r.id = ur.role_id))) JOIN core.role_permission rp ON ((rp.role_id = ur.role_id))) JOIN core.permission p ON ((p.id = rp.permission_id))) WHERE ((ur.user_id = core.current_uid()) AND (ur.organisation_id = core.current_org()) AND (p.key = 'manager.manage'::text))))))|check=",
    "+ policy|venue_manager_staff|venue_manager_staff_org_admin|*|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.admin_scope'::text, true) = 'venue_team'::text) AND (NOT (EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'revoke'::text))))) AND ((EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'grant'::text)))) OR (EXISTS ( SELECT 1 FROM (((core.user_role ur JOIN core.role r ON ((r.id = ur.role_id))) JOIN core.role_permission rp ON ((rp.role_id = ur.role_id))) JOIN core.permission p ON ((p.id = rp.permission_id))) WHERE ((ur.user_id = core.current_uid()) AND (ur.organisation_id = core.current_org()) AND (p.key = 'manager.manage'::text))))))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.admin_scope'::text, true) = 'venue_team'::text) AND (NOT (EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'revoke'::text))))) AND ((EXISTS ( SELECT 1 FROM (core.user_permission_override upo JOIN core.permission op ON ((op.id = upo.permission_id))) WHERE ((upo.user_id = core.current_uid()) AND (upo.organisation_id = core.current_org()) AND (op.key = 'manager.manage'::text) AND (upo.effect = 'grant'::text)))) OR (EXISTS ( SELECT 1 FROM (((core.user_role ur JOIN core.role r ON ((r.id = ur.role_id))) JOIN core.role_permission rp ON ((rp.role_id = ur.role_id))) JOIN core.permission p ON ((p.id = rp.permission_id))) WHERE ((ur.user_id = core.current_uid()) AND (ur.organisation_id = core.current_org()) AND (p.key = 'manager.manage'::text))))) AND (EXISTS ( SELECT 1 FROM core.manager_profile tp WHERE ((tp.id = venue_manager_staff.manager_profile_id) AND (tp.type = 'venue'::text) AND (tp.organisation_id = core.current_org()) AND (tp.workspace_id = core.current_workspace())))))",
  ],
  '1786721230000-DeploymentIdentity': [
    "+ policy|deployment_identity|deployment_identity_definer_insert|a|permissive=true|roles=rab_secure_owner|using=|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    "+ policy|deployment_identity|deployment_identity_definer_select|r|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=",
    "+ policy|deployment_identity|deployment_identity_definer_update|w|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    '+ policy|deployment_identity|deployment_identity_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app|using=false|check=false',
    "+ policy|deployment_identity_history|deployment_identity_history_definer_insert|a|permissive=true|roles=rab_secure_owner|using=|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    "+ policy|deployment_identity_history|deployment_identity_history_definer_select|r|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=",
    '+ policy|deployment_identity_history|deployment_identity_history_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app|using=false|check=false',
  ],
  // Phase D (owner-approved SQL, 2026-11-01): the two RLS policies of core.worker_dispatch_pointer, added only — the owner-only
  // permissive policy (CURRENT_USER = rab_secure_owner, true only inside the claim / release / trigger definers) and the
  // RESTRICTIVE deny-all for the three runtime logins. Its table / function grants and FORCE RLS are pinned by the golden
  // posture snapshot and the migration's own post-condition; no runtime login gains a table privilege, and only
  // crewflow_worker gains EXECUTE (posture `worker-delta|execute|` lines). 1786721310000 / 1786721320000 / 1786721340000
  // change no drift line (triggers and functions only; their reach is checked by secure-owner-invariants.ts).
  '1786721300000-WorkerDispatchPointer': [
    "+ policy|worker_dispatch_pointer|worker_dispatch_pointer_definer|*|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    '+ policy|worker_dispatch_pointer|worker_dispatch_pointer_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app,crewflow_worker|using=false|check=false',
  ],
  // M-T1 (permanent owner login, 2026-11-04; THREAT-MODEL "Permanent owner login"): one owner-only definer policy
  // (CURRENT_USER = rab_secure_owner, true only inside the SECURITY DEFINER functions) on each of the 16 pre-auth tables,
  // added only. Their FORCE flag is pinned by the golden posture snapshot and the migration's own post-condition; no
  // runtime login gains a table privilege. Derived from the migration's own table list, so the set stays exact.
  // Plus the platform_admin recursion guard (fixed in place 2026-11-04, owner-approved): the three TO PUBLIC policies
  // replaced by their CASE-guarded form. Lines as measured on PostgreSQL 16 and 18 (Test G), whitespace collapsed.
  '1786721400000-PreAuthTablesForceOwnerOnly': [
    ...PREAUTH_FORCE_TABLES.map(
      (t) =>
        `+ policy|${t}|${preauthDefinerPolicyName(t)}|*|permissive=true|roles=rab_secure_owner|using=${PREAUTH_DEFINER_EXPRESSION}|check=${PREAUTH_DEFINER_EXPRESSION}`,
    ),
    '- policy|platform_admin|platform_admin_select|r|permissive=true|roles=public|using=((user_id = core.current_uid()) OR core.is_active_platform_admin())|check=',
    '- policy|platform_admin|platform_admin_update|w|permissive=true|roles=public|using=core.is_active_platform_admin()|check=core.is_active_platform_admin()',
    '- policy|platform_admin|platform_admin_write|a|permissive=true|roles=public|using=|check=core.is_active_platform_admin()',
    "+ policy|platform_admin|platform_admin_select|r|permissive=true|roles=public|using= CASE WHEN (CURRENT_USER = 'rab_secure_owner'::name) THEN false ELSE ((user_id = core.current_uid()) OR core.is_active_platform_admin()) END|check=",
    "+ policy|platform_admin|platform_admin_update|w|permissive=true|roles=public|using= CASE WHEN (CURRENT_USER = 'rab_secure_owner'::name) THEN false ELSE core.is_active_platform_admin() END|check= CASE WHEN (CURRENT_USER = 'rab_secure_owner'::name) THEN false ELSE core.is_active_platform_admin() END",
    "+ policy|platform_admin|platform_admin_write|a|permissive=true|roles=public|using=|check= CASE WHEN (CURRENT_USER = 'rab_secure_owner'::name) THEN false ELSE core.is_active_platform_admin() END",
  ],
  // OWNER-DB-ULTIMATE Part B (SQL owner-approved: REVISED, REVISED 2 and the PG18 self-check, 2026-11-13/14; THREAT-MODEL
  // "OWNER-DB-ULTIMATE Part B"): the five RLS policies of core.upgrade_migration, added only: read / insert keyed on the
  // transaction-local rab.upgrade_scope ('upgrade' needs no tenant and THIS backend holding the migration advisory lock;
  // 'workspace_init' only an is_initial row of the bound organisation's workspace) and the RESTRICTIVE deny-all for
  // crewflow_app. Its table ACL (rab_secure_owner SELECT, INSERT, DELETE only) and ENABLE + FORCE RLS are pinned by the
  // golden posture snapshot and the migration's own post-condition; no runtime login gains a table privilege. Lines as
  // measured on PostgreSQL 16 (fresh as the restricted migrator and upgrade as the bootstrap superuser: identical).
  '1786721470000-UpgradeMigrationLedger': [
    "+ policy|upgrade_migration|upgrade_migration_legacy_deny|*|permissive=false|roles=crewflow_app|using=false|check=false",
    "+ policy|upgrade_migration|upgrade_migration_upgrade_insert|a|permissive=true|roles=public|using=|check=((current_setting('rab.upgrade_scope'::text, true) = 'upgrade'::text) AND (core.current_org() IS NULL) AND (EXISTS ( SELECT 1 FROM pg_locks l WHERE ((l.locktype = 'advisory'::text) AND l.granted AND (l.pid = pg_backend_pid()) AND (l.database = ( SELECT d.oid FROM pg_database d WHERE (d.datname = current_database()))) AND (l.classid = (1668441463)::oid) AND (l.objid = (1835624306)::oid) AND (l.objsubid = 1)))))",
    "+ policy|upgrade_migration|upgrade_migration_upgrade_select|r|permissive=true|roles=public|using=((current_setting('rab.upgrade_scope'::text, true) = ANY (ARRAY['upgrade'::text, 'status'::text])) AND (core.current_org() IS NULL))|check=",
    "+ policy|upgrade_migration|upgrade_migration_workspace_insert|a|permissive=true|roles=public|using=|check=((current_setting('rab.upgrade_scope'::text, true) = 'workspace_init'::text) AND is_initial AND (workspace_id IS NOT NULL) AND (EXISTS ( SELECT 1 FROM core.manager_workspace w WHERE ((w.id = upgrade_migration.workspace_id) AND (w.organisation_id = core.current_org())))))",
    "+ policy|upgrade_migration|upgrade_migration_workspace_select|r|permissive=true|roles=public|using=((current_setting('rab.upgrade_scope'::text, true) = 'workspace_init'::text) AND (workspace_id IS NOT NULL) AND (EXISTS ( SELECT 1 FROM core.manager_workspace w WHERE ((w.id = upgrade_migration.workspace_id) AND (w.organisation_id = core.current_org())))))|check=",
  ],
  // Part C3 (option A′, PENDING OWNER SQL REVIEW — SQL-DRAFTS.md §6): the seven policies of the two NEW rab_secure_owner
  // tables, added only. core.hws_cutover_state: tenant SELECT for everyone; owner-only (CURRENT_USER = crewflow) SELECT and
  // INSERT / UPDATE within the bound organisation for the cutover; owner-only ALL for rab_secure_owner (the new-workspace
  // trigger). core.hws_cutover_activation (the one-way sentinel): SELECT for everyone, INSERT for crewflow itself, no UPDATE /
  // DELETE. A member of crewflow (a runtime login) matches no write policy; crewflow_app holds SELECT only (golden posture +
  // the migration's own self-check pin grants, FORCE and triggers). Lines as measured by this harness in CI, whitespace collapsed.
  '1786721540000-HwsCutoverCopyFunctions': [
    "+ policy|hws_cutover_activation|hws_cutover_activation_crewflow_insert|a|permissive=true|roles=crewflow|using=|check=(CURRENT_USER = 'crewflow'::name)",
    '+ policy|hws_cutover_activation|hws_cutover_activation_read|r|permissive=true|roles=public|using=true|check=',
    "+ policy|hws_cutover_state|hws_cutover_state_crewflow_insert|a|permissive=true|roles=crewflow|using=|check=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()))",
    "+ policy|hws_cutover_state|hws_cutover_state_crewflow_read|r|permissive=true|roles=crewflow|using=(CURRENT_USER = 'crewflow'::name)|check=",
    "+ policy|hws_cutover_state|hws_cutover_state_crewflow_update|w|permissive=true|roles=crewflow|using=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()))|check=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()))",
    "+ policy|hws_cutover_state|hws_cutover_state_secure_owner_definer|*|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    '+ policy|hws_cutover_state|hws_cutover_state_tenant_read|r|permissive=true|roles=public|using=(organisation_id = core.current_org())|check=',
  ],
  // Metadata engine M1 / E1 (SQL owner-approved 2026-11-16; docs/plans/phase-x4/M1-SQL-FOR-OWNER.md § M1-meta): the plain
  // tenant policy of each of the five metadata tables, added only (FOR ALL TO PUBLIC, USING = WITH CHECK on the bound
  // organisation AND workspace). Owner, FORCE RLS, grants and triggers are pinned by the golden posture snapshot and the
  // migration's own post-condition; no runtime login gains a privilege it did not have.
  '1786721550000-MetadataEngineTables': METADATA_TABLES.map(
    (t) =>
      `+ policy|${t}|${t}_tenant|*|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))`,
  ),
  // Metadata engine M1 / E5 (DRAFT, owner SQL review pending; docs/plans/phase-x4/M1-SQL-FOR-OWNER.md § M1-cache): the same
  // plain tenant policy on the metadata version table core.workspace_metadata_state. Owner, FORCE RLS, grants (no DELETE)
  // and triggers are pinned by the migration's own post-condition; no runtime login gains a privilege it did not have.
  '1786721560000-MetadataVersionState': [
    "+ policy|workspace_metadata_state|workspace_metadata_state_tenant|*|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))",
  ],
  // #205 layer 4 (DRAFT, owner SQL review pending; release 0.7.0, structure level 24): the core copy of the staff same-shift
  // team read policy changes ONLY its role test, from equality on the comma-joined rab.role to membership ('staff' = ANY
  // (string_to_array(rab.role, ','))). Same table, name, command (SELECT), PERMISSIVE, TO PUBLIC, no WITH CHECK; no grant, no
  // new policy. The migration's own check replaces only a known USING expression. Lines as measured by this harness on
  // PostgreSQL 16 (fresh as the restricted migrator and upgrade as the bootstrap superuser: identical). The lines live in
  // structure-level-24.ts: they quote the deparsed policy, which names core.shift / core.shift_assignment.
  '1786721600000-StaffShiftTeamMultiRole': CORE_SHIFT_TEAM_REVIEWED_DRIFT,
  // M4 §11 LOW finding (DRAFT, owner SQL review pending): the core copy of attendance_tenant changes ONLY its two expressions,
  // from the tenant binding alone to the tenant binding AND (worker OR the caller's own staff profile OR a non-venue manager of
  // the workspace OR a Venue Manager of the shift's venue). Same table, name, command (ALL), PERMISSIVE, TO PUBLIC; no grant,
  // no new policy. The migration replaces only a known pair of expressions (semantic-golden hashes). The lines live in
  // workspace-schema/attendance-staff-scope-sql.ts: they quote the deparsed policy, which names core.staff_profile / core.shift.
  '1786722100000-AttendanceStaffScopeRls': CORE_ATTENDANCE_REVIEWED_DRIFT,
  // Lane C staff role rates (DRAFT, owner SQL review pending; THREAT-MODEL "Staff role rates"): the four policies of
  // core.staff_role_rate, added only (tenant + a non-venue, non-archived manager of the bound workspace; INSERT also
  // created_by = the caller). Owner, FORCE RLS, grants and the two grant-parity triggers are pinned by the golden posture
  // snapshot and the migration's own post-condition; no runtime login gains a privilege it did not have. Whitespace collapsed.
  '1786722210000-StaffRoleRateSchema': [
    "+ policy|staff_role_rate|staff_role_rate_delete|d|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
    "+ policy|staff_role_rate|staff_role_rate_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (created_by = core.current_uid()))",
    "+ policy|staff_role_rate|staff_role_rate_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
    "+ policy|staff_role_rate|staff_role_rate_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))",
  ],
  // Lane C, owner decisions 41 / 97 (DRAFT, owner SQL review pending): the two policies of core.shift_resolved_rate (the
  // marker of a shift whose rate was resolved, not typed, in its own creating transaction), added only: SELECT tenant + a
  // non-venue manager of the bound workspace; INSERT tenant + created_by = the caller (reached only through the crewflow-owned
  // definer core.mark_shift_rate_resolved). Owner, FORCE RLS, grants, the definer and the four parity triggers are pinned by
  // the golden posture snapshot and the migration's own post-condition. Whitespace collapsed.
  '1786722220000-ShiftResolvedRate': [
    "+ policy|shift_resolved_rate|shift_resolved_rate_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (created_by = core.current_uid()))",
    "+ policy|shift_resolved_rate|shift_resolved_rate_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
  ],
  // Lane D staff documents (DRAFT, owner SQL review pending; THREAT-MODEL "Staff documents with expiry"): the seven policies of
  // core.staff_document and core.staff_document_requirement, added only (tenant + the staff / non-venue-manager / Worker
  // predicates). Owner, FORCE RLS, grants, the guard trigger and its function are pinned by the golden posture snapshot and the
  // migration's own post-condition; no runtime login gains a privilege it did not have. Lines as measured by this harness in CI
  // (PostgreSQL 16), whitespace collapsed.
  '1786722300000-StaffDocumentSchema': [
    "+ policy|staff_document_requirement|staff_document_requirement_delete|d|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.archived_at IS NULL) AND ((mp.type = 'ceo'::text) OR ((mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))))))|check=",
    "+ policy|staff_document_requirement|staff_document_requirement_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (updated_by = core.current_uid()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.archived_at IS NULL) AND ((mp.type = 'ceo'::text) OR ((mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))))))",
    "+ policy|staff_document_requirement|staff_document_requirement_select|r|permissive=true|roles=public|using=(organisation_id = core.current_org())|check=",
    "+ policy|staff_document_requirement|staff_document_requirement_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.archived_at IS NULL) AND ((mp.type = 'ceo'::text) OR ((mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))))))|check=((organisation_id = core.current_org()) AND (updated_by = core.current_uid()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.archived_at IS NULL) AND ((mp.type = 'ceo'::text) OR ((mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))))))",
    "+ policy|staff_document|staff_document_definer_scan|w|permissive=true|roles=crewflow|using=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))",
    "+ policy|staff_document|staff_document_definer_select|r|permissive=true|roles=crewflow|using=((CURRENT_USER = 'crewflow'::name) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=",
    "+ policy|staff_document|staff_document_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (uploaded_by = core.current_uid()) AND (status = 'pending'::text) AND (scan_status = 'not_scanned'::text) AND ((staff_user_id = core.current_uid()) OR (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL))))))",
    "+ policy|staff_document|staff_document_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((staff_user_id = core.current_uid()) OR (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) OR (current_setting('rab.actor_type'::text, true) = 'worker'::text)))|check=",
    "+ policy|staff_document|staff_document_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (staff_user_id <> core.current_uid()))",
  ],
  // Venue Manager request party names and per-person roles (DRAFT, owner SQL review pending; THREAT-MODEL "Venue Manager
  // request party names, per-person roles and role creation"): the five tenant policies of core.shift_party and
  // core.shift_staff_role, added only (SELECT / DELETE on the bound organisation AND workspace; INSERT also created_by = the
  // caller). Owner, FORCE RLS, grants and the five guard triggers are pinned by the golden posture snapshot and the
  // migration's own post-condition; no runtime login gains a privilege it did not have. Whitespace collapsed.
  '1786722410000-ShiftPartyAndStaffRole': [
    '+ policy|shift_party|shift_party_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (created_by = core.current_uid()))',
    '+ policy|shift_party|shift_party_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=',
    '+ policy|shift_staff_role|shift_staff_role_delete|d|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=',
    '+ policy|shift_staff_role|shift_staff_role_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (created_by = core.current_uid()))',
    '+ policy|shift_staff_role|shift_staff_role_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=',
  ],
  // Decision 51 (DRAFT, owner SQL review pending): core.payslip's payslip_update and core.payslip_document's
  // payslip_document_insert change ONLY their WITH CHECK, each the old expression plus one conjunct refusing the caller's own
  // payslip. Same table, name, command, PERMISSIVE, TO PUBLIC, USING; no grant, no new policy. The migration replaces only a
  // known expression (semantic-golden hashes). The lines quote the deparsed policies (payslip-own-pay-rls-sql.ts).
  '1786723000000-PayslipOwnPayRls': CORE_PAYSLIP_OWN_PAY_REVIEWED_DRIFT,
  // Lane P2 payroll adjustments (DRAFT, owner SQL review pending; THREAT-MODEL "Payroll adjustments"): the three policies
  // of core.payroll_adjustment, added only (tenant + a non-venue, non-archived manager of the bound workspace; staff read
  // their own approved lines; INSERT only an undecided line naming its real author). Owner, FORCE RLS, grants, the guard
  // trigger and the grant-parity triggers are pinned by the golden posture and the migration's own post-condition. Review fix:
  // + the two policies of the insert-only run facts core.payroll_run_event (tenant + workspace manager; insert names its author).
  '1786723100000-PayrollAdjustmentSchema': [
    "+ policy|payroll_adjustment|payroll_adjustment_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (created_by = core.current_uid()) AND (status = 'pending_approval'::text) AND (decided_by IS NULL) AND (decided_at IS NULL) AND (rejection_reason IS NULL) AND (run_id IS NULL) AND (included_at IS NULL) AND (locked_at IS NULL))",
    "+ policy|payroll_adjustment|payroll_adjustment_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) OR ((staff_user_id = core.current_uid()) AND (status = 'approved'::text))))|check=",
    "+ policy|payroll_adjustment|payroll_adjustment_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))",
    "+ policy|payroll_run_event|payroll_run_event_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (created_by = core.current_uid()))",
    "+ policy|payroll_run_event|payroll_run_event_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
  ],
  // Lane P2 holiday pay (DRAFT, owner SQL review pending; THREAT-MODEL "Rolled-up holiday pay"): the policies of
  // core.organisation_payroll_setting (read: non-venue managers of the organisation; write: its current Initial Manager
  // naming themselves) and core.payroll_record_holiday_pay (read: workspace managers, the paid staff member, the Worker;
  // insert: a workspace manager naming themselves; no update / delete), added only. Owner, FORCE RLS, grants and the
  // grant-parity triggers are pinned by the golden posture and the migration's own post-condition.
  '1786723110000-PayrollHolidayPay': [
    "+ policy|organisation_payroll_setting|organisation_payroll_setting_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))) AND (updated_by = core.current_uid()))",
    "+ policy|organisation_payroll_setting|organisation_payroll_setting_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
    "+ policy|organisation_payroll_setting|organisation_payroll_setting_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))))|check=((organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.type = 'internal'::text) AND mp.is_initial_manager AND (mp.superseded_at IS NULL)))) AND (updated_by = core.current_uid()))",
    "+ policy|payroll_record_holiday_pay|payroll_record_holiday_pay_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (created_by = core.current_uid()))",
    "+ policy|payroll_record_holiday_pay|payroll_record_holiday_pay_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) OR (staff_user_id = core.current_uid()) OR (current_setting('rab.actor_type'::text, true) = 'worker'::text)))|check=",
  ],
  // Lane C staff time off, owner decisions 42 and 48 (DRAFT, owner SQL review pending; THREAT-MODEL "Staff time off"): the six
  // policies of core.staff_time_off, added only (tenant + a non-venue, non-archived manager of the bound workspace who is not the
  // staff member, or the staff member themselves, per command). Owner, FORCE RLS, grants (no DELETE) and the three grant-parity
  // triggers are pinned by the golden posture snapshot and the migration's own post-condition; no runtime login gains a
  // privilege it did not have. Whitespace collapsed.
  '1786723230000-StaffTimeOffSchema': [
    "+ policy|staff_time_off|staff_time_off_manager_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (staff_user_id <> core.current_uid()) AND (status = 'approved'::text) AND (requested_by = core.current_uid()) AND (decided_by = core.current_uid()))",
    "+ policy|staff_time_off|staff_time_off_manager_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))))|check=",
    "+ policy|staff_time_off|staff_time_off_manager_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (staff_user_id <> core.current_uid()) AND (status = ANY (ARRAY['requested'::text, 'approved'::text])))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) AND (staff_user_id <> core.current_uid()) AND (((status = ANY (ARRAY['approved'::text, 'declined'::text])) AND (decided_by = core.current_uid())) OR ((status = 'cancelled'::text) AND (cancelled_by = core.current_uid()) AND (decided_by IS NOT NULL))))",
    "+ policy|staff_time_off|staff_time_off_own_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (staff_user_id = core.current_uid()) AND (status = 'requested'::text) AND (requested_by = core.current_uid()))",
    "+ policy|staff_time_off|staff_time_off_own_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (staff_user_id = core.current_uid()))|check=",
    "+ policy|staff_time_off|staff_time_off_own_update|w|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (staff_user_id = core.current_uid()) AND (status = 'requested'::text))|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (staff_user_id = core.current_uid()) AND (status = 'cancelled'::text) AND (cancelled_by = core.current_uid()) AND (decided_by IS NULL))",
  ],
  // Members directory (DRAFT, owner SQL review pending; THREAT-MODEL "Members directory and platform-admin member
  // directory"): one SELECT policy on core.workspace_membership for rab_secure_owner only, bound organisation + workspace AND
  // the transaction-local rab.member_directory = 'on' (set and cleared by core.workspace_member_directory() alone), so that
  // definer can read the bound workspace's memberships (before: only the caller's own row through *_self_select) while the
  // other rab_secure_owner definers reading workspace_membership gain nothing. Added only; no runtime login gains a table privilege. The two definer functions (owner
  // rab_secure_owner, EXECUTE crewflow_app only) are pinned by the golden posture snapshot.
  '1786723400000-AdminMemberDirectory': [
    "+ policy|workspace_membership|workspace_directory_definer_select|r|permissive=true|roles=rab_secure_owner|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (current_setting('rab.member_directory'::text, true) = 'on'::text))|check=",
  ],
  // Owner decision 29, reports page v1 (DRAFT, owner SQL review pending; THREAT-MODEL "Reports page and async export"): the
  // policies of the two NEW tables, added only. core.report_export: the requester's own rows (select / insert as a fresh
  // pending row) and the Worker's (rab.actor_type = 'worker') select / update within the bound organisation and workspace.
  // core.report_export_file (rab_secure_owner): the owner-only definer policy (plus the bound tenant) and the RESTRICTIVE deny for the runtime logins. Owner, FORCE RLS, grants and triggers are pinned by the golden posture snapshot and the migration's own
  // post-condition; no runtime login gains a privilege on an existing object.
  '1786723410000-ReportExport': [
    "+ policy|report_export|report_export_insert|a|permissive=true|roles=public|using=|check=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (requested_by = core.current_uid()) AND (status = 'pending'::text) AND (attempts = 0))",
    "+ policy|report_export|report_export_select|r|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND (requested_by = core.current_uid()))|check=",
    "+ policy|report_export|report_export_worker_select|r|permissive=true|roles=public|using=((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=",
    "+ policy|report_export|report_export_worker_update|w|permissive=true|roles=public|using=((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))",
    '+ policy|report_export_file|report_export_file_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app|using=false|check=false',
    "+ policy|report_export_file|report_export_file_secure_owner_definer|*|permissive=true|roles=rab_secure_owner|using=((CURRENT_USER = 'rab_secure_owner'::name) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=((CURRENT_USER = 'rab_secure_owner'::name) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))",
  ],
  // #340 follow-up (approved under the owner's blanket SQL approval, 2026-12-08; THREAT-MODEL "Payroll adjustments"):
  // core.payroll_adjustment's payroll_adjustment_select USING gains the worker-actor alternative (the same predicate as
  // payroll_record_holiday_pay_select), still ANDed with the tenant predicate, so the payroll run summary report reads the
  // run's adjustments. SELECT only; same name, command, PERMISSIVE, TO PUBLIC, no WITH CHECK; no grant or other policy.
  '1786723420000-PayrollAdjustmentWorkerRead': PAYROLL_ADJUSTMENT_WORKER_READ_REVIEWED_DRIFT,
  // #353 (0.8.0, DRAFT for owner review; THREAT-MODEL "attendance breaks, sync receipts and device keys"): the six core RLS
  // policies of core.attendance_break (insert / select / update), core.attendance_sync_receipt (insert / select) and
  // core.attendance_device_key (own), added only. Owner (crewflow), FORCE RLS, grants and the guard triggers are pinned by
  // the golden posture and the migration's own end-state check.
  '1786723520000-AttendanceBreaksReceipts': CORE_BREAKS_RECEIPTS_REVIEWED_DRIFT,
  // #334 L4: the one new policy venue_manager_staff_worker_scan (the Worker reads a Venue Manager's team pool in its own
  // organisation and workspace, rab.actor_type = 'worker'), added only. Measured on PG16 (separated harness, 2026-12-10).
  '1786724000000-VenueManagerStaffWorkerScan': [
    "+ policy|venue_manager_staff|venue_manager_staff_worker_scan|r|permissive=true|roles=public|using=((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))|check=",
  ],
  // §78 (owner-approved 2026-12-09; THREAT-MODEL "§75 / §78"): the three policies of the NEW table core.upgrade_organisation_step,
  // added only: the upgrade-scoped read (an organisation bound sees its own rows; none bound, every row, like
  // core.upgrade_migration), the insert bound to the organisation + the 'upgrade' scope + the migration lock, and the
  // RESTRICTIVE deny for crewflow / crewflow_app. Owner, FORCE RLS and grants (rab_secure_owner only) are pinned by the
  // golden posture snapshot and the migration's own post-condition; no runtime login gains a privilege. Measured on PG16.
  '1786724210000-UpgradeOrganisationStep': [
    "+ policy|upgrade_organisation_step|upgrade_organisation_step_insert|a|permissive=true|roles=public|using=|check=((current_setting('rab.upgrade_scope'::text, true) = 'upgrade'::text) AND (organisation_id = core.current_org()) AND (EXISTS ( SELECT 1 FROM pg_locks l WHERE ((l.locktype = 'advisory'::text) AND l.granted AND (l.pid = pg_backend_pid()) AND (l.database = ( SELECT d.oid FROM pg_database d WHERE (d.datname = current_database()))) AND (l.classid = (1668441463)::oid) AND (l.objid = (1835624306)::oid) AND (l.objsubid = 1)))))",
    '+ policy|upgrade_organisation_step|upgrade_organisation_step_runtime_deny|*|permissive=false|roles=crewflow_app|using=false|check=false',
    "+ policy|upgrade_organisation_step|upgrade_organisation_step_select|r|permissive=true|roles=public|using=((current_setting('rab.upgrade_scope'::text, true) = ANY (ARRAY['upgrade'::text, 'status'::text])) AND ((core.current_org() IS NULL) OR (organisation_id = core.current_org())))|check=",
  ],
  // #439 Step 9 (SQL-REVIEW §85.8 §8, owner-approved 2026-12-19): the one tenant policy of the NEW table
  // core.notification_inbox_revision, added only. Owner, FORCE RLS and grants are pinned by the golden posture snapshots and
  // the migration's own post-condition; no runtime login gains a privilege. Measured on PG16.
  '1786724385000-NotificationInboxRevision': [
    '+ policy|notification_inbox_revision|notification_inbox_revision_tenant|*|permissive=true|roles=public|using=(organisation_id = core.current_org())|check=(organisation_id = core.current_org())',
  ],
  // #432 transactional outbox (SQL-REVIEW §85.9, owner decisions W1 / W2 / W3, 2026-12-19; THREAT-MODEL "Durable off-host
  // audit shipping"): the two policies of the NEW table core.audit_ship_pending, added only — the definer-only permissive
  // policy (CURRENT_USER = rab_secure_owner, true only inside the outbox definers) and the RESTRICTIVE deny-all for the three
  // runtime roles. Owner, FORCE RLS, the guard and enqueue triggers and the grants (none: crewflow_owner reaches the
  // definers through rab_secure_owner ownership) are pinned by the golden posture snapshots and the migration's own
  // post-condition (audit-ship-outbox-sql.ts). Replaces the unmerged AuditShipCursor entry at the same timestamp.
  '1786724400000-AuditShipOutbox': [
    "+ policy|audit_ship_pending|audit_ship_pending_definer|*|permissive=true|roles=rab_secure_owner|using=(CURRENT_USER = 'rab_secure_owner'::name)|check=(CURRENT_USER = 'rab_secure_owner'::name)",
    '+ policy|audit_ship_pending|audit_ship_pending_runtime_deny|*|permissive=false|roles=crewflow,crewflow_app,crewflow_worker|using=false|check=false',
  ],
  // Admin sign-in like Twenty, PR 4 (TW-5 revision 4, SQL-REVIEW §110, owner H68 2026-12-26): the two policies of the NEW
  // table core.mfa_issued_recovery_code, added only — the tenant policy and the RESTRICTIVE "the issuer is the bound user"
  // INSERT policy. Owner, FORCE RLS, the parity triggers and the column grants are pinned by the golden posture snapshots
  // and the migration's own post-condition (mfa-issued-recovery-code-sql.ts).
  '1786724412000-MfaIssuedRecoveryCode': [
    '+ policy|mfa_issued_recovery_code|mfa_issued_recovery_code_issuer_is_caller|a|permissive=false|roles=public|using=|check=(issued_by = core.current_uid())',
    '+ policy|mfa_issued_recovery_code|mfa_issued_recovery_code_tenant|*|permissive=true|roles=public|using=(organisation_id = core.current_org())|check=(organisation_id = core.current_org())',
  ],
  // H222 (owner-approved 2027-01-01 03:05 UTC, exactly as written; THREAT-MODEL "H222"): the one new DELETE policy on
  // core.notification for the Worker marker (the N1/N2 retention purge keeps working once SF-5 drops notification_tenant),
  // added only. ENABLE / FORCE RLS and every grant are unchanged (pinned by the golden posture snapshots); no runtime login
  // gains a privilege.
  '1786724990000-NotificationDeleteWorker': [
    "+ policy|notification|notification_delete_worker|d|permissive=true|roles=public|using=((organisation_id = core.current_org()) AND (current_setting('rab.actor_type'::text, true) = 'worker'::text))|check=",
  ],
};

/**
 * Reviewed migrations that DROP whole core tables, by migration file name: their only allowed drift is the removal of the
 * RLS policies of exactly these tables (each table must lose at least one, so the list cannot go stale), and afterwards none
 * of them may exist. Any other drift, an added line or a policy of any other table fails. Listing the dropped policies'
 * full text would only restate what the tables' own migrations already pinned.
 *   1786724835000-DropCoreWorkspaceCopies (§84 C5, owner-approved 2026-12-12, SQL §84a): the 23 old core copies of the
 *   workspace-scoped staffing tables and core.hws_backfill_checkpoint.
 */
export const REVIEWED_MIGRATION_TABLE_DROPS: Readonly<Record<string, readonly string[]>> = {
  '1786724835000-DropCoreWorkspaceCopies': [...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES],
};

/** Problems of a reviewed table-drop migration (REVIEWED_MIGRATION_TABLE_DROPS): unexpected drift lines and dropped tables never seen. */
export function tableDropDriftProblems(problems: readonly string[], tables: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of problems) {
    const m = /^privilege-drift - policy\|([^|]+)\|/.exec(p);
    if (m && tables.includes(m[1]!)) seen.add(m[1]!);
    else out.push(p);
  }
  for (const t of tables) if (!seen.has(t)) out.push(`core.${t}: no policy removed (not dropped, or the reviewed list is stale)`);
  return out;
}

type Identity = 'phaseA' | 'bootstrap' | 'restricted' | 'crewflow' | 'crewflow_app' | 'crewflow_worker';

interface MigrationFile {
  ts: number;
  name: string;
  path: string;
}

const MIGRATIONS_DIR = join(__dirname, '..', 'core', 'migrations');
const MIGRATIONS: MigrationFile[] = readdirSync(MIGRATIONS_DIR)
  .filter((f) => /^\d{13}-[^.]+\.(ts|js)$/.test(f))
  .sort()
  .map((f) => ({ ts: Number(f.slice(0, 13)), name: f.replace(/\.(ts|js)$/, ''), path: join(MIGRATIONS_DIR, f).replace(/\\/g, '/') }));
/** Pre-0b migrations admitted to the frozen set after Phase 0b was written, in timestamp order (see upgradeScenario). */
const HELD = MIGRATIONS.filter((m) => PRE_PHASE_0B_HELD_TO_POST_0B_RULES.has(m.name));
const NONE_HELD: ReadonlySet<string> = new Set();
/** The committed goldens; compareWithGolden picks the one for the server's major (DB-SETUP section 6 follow-up). */
const GOLDEN = readSecurityPostureGoldens();

/** Never echo a connection string, whatever a driver or a migration put in an error message. */
const sanitise = (text: string) => text.replace(/postgres(ql)?:\/\/\S+/g, '<url>').replace(/PASSWORD\s+'[^']*'/gi, "PASSWORD '<redacted>'");

const log = (line: string) => console.log(`[m2] ${line}`);

class CheckFailure extends Error {}
const failures: string[] = [];
function check(ok: boolean, label: string, detail: readonly string[] = []): void {
  log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) {
    for (const d of detail.slice(0, 40)) log(`     ${sanitise(d)}`);
    failures.push(label);
  }
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new CheckFailure(`${name} is required`);
  return value;
}

/** Parsed without ever echoing the value: a URL parse error message carries the whole input, password included. */
function parseAdminUrl(): URL {
  let parsed: URL;
  try {
    parsed = new URL(requireEnv('MIGRATION_SECURITY_ADMIN_URL'));
  } catch (e) {
    if (e instanceof CheckFailure) throw e;
    throw new CheckFailure('MIGRATION_SECURITY_ADMIN_URL is not a valid URL');
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new CheckFailure('MIGRATION_SECURITY_ADMIN_URL must be a loopback disposable cluster. Refusing.');
  }
  return parsed;
}
const ADMIN = parseAdminUrl();
const PASSWORDS = {
  crewflow: requireEnv('CREWFLOW_BOOTSTRAP_PASSWORD'),
  crewflow_app: requireEnv('CREWFLOW_APP_BOOTSTRAP_PASSWORD'),
  migrator: randomBytes(24).toString('hex'),
  // Phase D: random when this run creates crewflow_worker; CREWFLOW_WORKER_BOOTSTRAP_PASSWORD (its current value) when the
  // role already exists on a shared disposable cluster; otherwise unknown (then no RLS gate run as it).
  crewflow_worker: process.env.CREWFLOW_WORKER_BOOTSTRAP_PASSWORD?.trim() || randomBytes(24).toString('hex'),
};
let workerPasswordKnown = false;
/** Set when THIS run created crewflow_worker: the next scenario on the same cluster finds it and must not refuse its own role. */
let workerRoleCreatedThisRun = false;
/**
 * Discovery mode (local use only): record unlisted migrations that need privilege instead of stopping on them. The run
 * still FAILS when anything is discovered, and the mode is refused under CI.
 */
const DISCOVER = process.env.MIGRATION_SECURITY_DISCOVER === 'true';
if (DISCOVER && process.env.CI) throw new CheckFailure('MIGRATION_SECURITY_DISCOVER is refused under CI');
/**
 * Set only on a cluster that already has crewflow / crewflow_app (a shared disposable test cluster): the role bootstrap
 * migrations then re-set those roles' passwords, so the two bootstrap passwords MUST be the values they already have.
 */
const EXISTING_ROLES_OK = process.env.MIGRATION_SECURITY_ALLOW_EXISTING_ROLES === 'true';
const RUN_ID =`${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

function url(db: string, identity: Identity | 'admin'): string {
  const u = new URL(ADMIN.toString());
  u.pathname = `/${db}`;
  u.search = '';
  if (identity === 'phaseA' || identity === 'restricted') {
    u.username = MIGRATOR;
    u.password = PASSWORDS.migrator;
    if (identity === 'phaseA') u.searchParams.set('options', '-c role=rab_owner');
  } else if (identity === 'crewflow' || identity === 'crewflow_app' || identity === 'crewflow_worker') {
    u.username = identity;
    u.password = encodeURIComponent(PASSWORDS[identity]);
  }
  return u.toString();
}

async function withClient<T>(connectionString: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString, connectionTimeoutMillis: 15_000 });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => undefined);
  }
}
const admin = <T>(db: string, fn: (c: Client) => Promise<T>) => withClient(url(db, 'admin'), fn);
const rowsOf = (db: string) => async (sql: string) => admin(db, async (c) => (await c.query(sql)).rows);

/** Membership grants are cluster-wide; every stage sets exactly the set it needs and nothing else. */
async function setMigratorMemberships(stage: 'none' | 'phaseA' | 'restricted'): Promise<void> {
  await admin('postgres', async (c) => {
    const { rows } = await c.query(
      `SELECT pg_get_userbyid(roleid) AS role FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
      [MIGRATOR],
    );
    for (const r of rows) await c.query(`REVOKE "${r.role}" FROM ${MIGRATOR}`);
    if (stage === 'phaseA') await c.query(`GRANT rab_owner TO ${MIGRATOR} WITH INHERIT FALSE, SET TRUE`);
    if (stage === 'restricted') {
      const { rows: present } = await c.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('rab_secure_owner', 'crewflow') ORDER BY 1`);
      for (const r of present) await c.query(`GRANT "${r.rolname}" TO ${MIGRATOR} WITH INHERIT TRUE, SET TRUE`);
    }
  });
}

async function ensureMigratorRole(): Promise<void> {
  await admin('postgres', async (c) => {
    const { rows } = await c.query(
      `SELECT rolsuper, current_setting('crewflow.disposable_cluster', true) AS marker,
              EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('crewflow', 'crewflow_app')) AS roles_exist
         FROM pg_roles WHERE rolname = current_user`,
    );
    if (!rows[0]?.rolsuper) throw new CheckFailure('MIGRATION_SECURITY_ADMIN_URL must be a superuser of the disposable cluster');
    // Loopback is not proof of disposable (a tunnel or port-forward is loopback too). The CI container is started with
    // `-c crewflow.disposable_cluster=on`; a local disposable cluster carries it as a setting of its `postgres` database.
    if (rows[0].marker !== 'on') {
      throw new CheckFailure('the cluster is not marked disposable (crewflow.disposable_cluster = on). Refusing.');
    }
    if (rows[0].roles_exist && !EXISTING_ROLES_OK) {
      throw new CheckFailure(
        'crewflow / crewflow_app already exist on this cluster: the role bootstrap migrations would reset their passwords. ' +
          'Refusing unless MIGRATION_SECURITY_ALLOW_EXISTING_ROLES=true and the bootstrap passwords are their current values.',
      );
    }
    await c.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MIGRATOR}') THEN CREATE ROLE ${MIGRATOR}; END IF; END $$`);
    await c.query(`ALTER ROLE ${MIGRATOR} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${PASSWORDS.migrator}'`);
    // A fresh CI cluster has no historical roles yet: create them as 01-roles.sql does, but NOLOGIN and without a password.
    for (const role of ['rab_owner', 'rab_app']) {
      await c.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN NOBYPASSRLS; END IF; END $$`);
    }
  });
  const attrs = await rowsOf('postgres')(
    `SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolcanlogin FROM pg_roles WHERE rolname = '${MIGRATOR}'`,
  );
  check(
    JSON.stringify(attrs[0]) ===
      JSON.stringify({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolcanlogin: true }),
    `migrator role is LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`,
  );
}

/**
 * Phase D: the operator bootstrap step for the Worker's login, exactly as the reviewed runbook does it (docs/plans/PHASE-D-SQL-GATE.md),
 * BEFORE the first post-0b migration: WorkerDispatchPointer1786721300000 refuses to run without it, and no migration ever
 * creates a role. Needs crewflow_app, so it runs once a scenario has passed the role split. Cluster-wide; created at most
 * once per run. On a shared disposable cluster where it already exists: MIGRATION_SECURITY_ALLOW_EXISTING_ROLES=true is
 * required, its shape is verified (never altered), and CREWFLOW_WORKER_BOOTSTRAP_PASSWORD (its current value) enables the
 * RLS gate run as crewflow_worker.
 */
async function ensureWorkerRole(): Promise<void> {
  const facts = async () => (await rowsOf('postgres')(WORKER_ROLE_FACTS_SQL))[0] as unknown as WorkerRoleFacts;
  let f = await facts();
  if (!f.present) {
    await admin('postgres', async (c) => {
      await c.query(
        `CREATE ROLE crewflow_worker LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION INHERIT PASSWORD '${PASSWORDS.crewflow_worker}'`,
      );
      await c.query('GRANT crewflow_app TO crewflow_worker WITH INHERIT TRUE, SET FALSE');
    });
    workerPasswordKnown = true;
    workerRoleCreatedThisRun = true;
    log('created crewflow_worker (operator bootstrap step; random password, never printed)');
    f = await facts();
  } else {
    // Only a role this run did NOT create needs the explicit opt-in; ours (fresh scenario, then upgrade) is re-verified below.
    if (!workerRoleCreatedThisRun && !EXISTING_ROLES_OK) {
      throw new CheckFailure('crewflow_worker already exists on this cluster. Refusing unless MIGRATION_SECURITY_ALLOW_EXISTING_ROLES=true.');
    }
    workerPasswordKnown = workerPasswordKnown || Boolean(process.env.CREWFLOW_WORKER_BOOTSTRAP_PASSWORD?.trim());
  }
  const problems = workerRoleProblems(f);
  check(problems.length === 0, 'crewflow_worker has the reviewed shape (LOGIN, member of exactly crewflow_app WITH INHERIT TRUE / SET FALSE, owns nothing)', problems);
}

/** A new database prepared exactly like packages/rab-docker/postgres-init/01-roles.sql, marked disposable. */
async function createDatabase(db: string): Promise<void> {
  await admin('postgres', async (c) => {
    await c.query(`CREATE DATABASE "${db}" OWNER rab_owner`);
    await c.query(`ALTER DATABASE "${db}" SET crewflow.disposable_test_database = 'true'`);
  });
  await admin(db, async (c) => {
    await c.query('CREATE SCHEMA IF NOT EXISTS core AUTHORIZATION rab_owner');
    await c.query('GRANT USAGE ON SCHEMA core TO rab_app');
    await c.query('ALTER DEFAULT PRIVILEGES FOR ROLE rab_owner IN SCHEMA core GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rab_app');
    await c.query('ALTER DEFAULT PRIVILEGES FOR ROLE rab_owner IN SCHEMA core GRANT USAGE, SELECT ON SEQUENCES TO rab_app');
    await c.query('ALTER DEFAULT PRIVILEGES FOR ROLE rab_owner IN SCHEMA core GRANT EXECUTE ON FUNCTIONS TO rab_app');
  });
  log(`created ${db}`);
}

async function appliedCount(db: string): Promise<number> {
  return admin(db, async (c) => {
    const { rows } = await c.query(`SELECT to_regclass('core.migrations') IS NOT NULL AS has`);
    if (!rows[0].has) return 0;
    return Number((await c.query('SELECT count(*) AS n FROM core.migrations')).rows[0].n);
  });
}

/**
 * Runs every pending migration with timestamp <= upTo, through the real guarded runner, as `identity`. Migrations named in
 * `held` are not loaded at all, so they stay pending (the upgrade scenario's pre-0b base and its Phase 0b steps).
 */
/**
 * X3.5-S6: the guarded runner's target guard reads the process environment, so the run's ONE connection is exposed there as
 * PG_DATABASE_URL (the runtime name; the legacy DATABASE_URL / DATABASE_URL_UNPOOLED pair it used to set is never written,
 * and an inherited value of either is removed for the run). Every name is restored afterwards, on failure too.
 */
async function withMigrationConnection<T>(connection: string, fn: () => Promise<T>): Promise<T> {
  const names = ['PG_DATABASE_URL', 'DATABASE_URL', 'DATABASE_URL_UNPOOLED'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  process.env.DB_TARGET = 'test';
  process.env.PG_DATABASE_URL = connection;
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_URL_UNPOOLED;
  try {
    return await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function migrate(db: string, identity: Identity, upTo: number, held: ReadonlySet<string> = NONE_HELD): Promise<string[]> {
  const connection = url(db, identity);
  return withMigrationConnection(connection, async () => {
  const ds = new GuardedMigrationDataSource({
    ...coreMigrationDataSourceOptions,
    url: connection,
    name: `m2-${db}-${identity}`,
    migrations: MIGRATIONS.filter((m) => m.ts <= upTo && !held.has(m.name)).map((m) => m.path),
    logging: false,
  } as DataSourceOptions);
  await ds.initialize();
  try {
    return (await ds.runMigrations({ transaction: 'each' })).map((m) => m.name);
  } finally {
    await ds.destroy();
  }
  });
}

/** Phase 0b revert through the real guarded runner (undoLastMigration requires the bootstrap-capable identity). */
async function revertLast(db: string, identity: Identity, upTo: number, held: ReadonlySet<string> = NONE_HELD): Promise<void> {
  const connection = url(db, identity);
  return withMigrationConnection(connection, async () => {
  const ds = new GuardedMigrationDataSource({
    ...coreMigrationDataSourceOptions,
    url: connection,
    name: `m2-${db}-${identity}-revert`,
    migrations: MIGRATIONS.filter((m) => m.ts <= upTo && !held.has(m.name)).map((m) => m.path),
    logging: false,
  } as DataSourceOptions);
  await ds.initialize();
  try {
    await ds.undoLastMigration({ transaction: 'each' });
  } finally {
    await ds.destroy();
  }
  });
}

/**
 * The attempt must fail for the right reason and leave the ledger exactly as it was: 'identity' = the CF-41
 * MigrationIdentityError; 'refusal' = that, or a privilege refusal (a connection or authentication failure never counts).
 */
async function expectRefused(db: string, identity: Identity, upTo: number, label: string, expected: 'identity' | 'refusal'): Promise<void> {
  const before = await appliedCount(db);
  let error: unknown = null;
  try {
    await migrate(db, identity, upTo);
  } catch (e) {
    error = e;
  }
  const after = await appliedCount(db);
  const kindOk =
    error instanceof MigrationIdentityError || (expected === 'refusal' && error instanceof Error && isPrivilegeRefusal(error));
  const how = error ? `${(error as Error).name}: ${sanitise((error as Error).message).slice(0, 90)}` : '';
  check(kindOk && after === before, `${label} is refused, ledger unchanged (${before}) [${how}]`, [
    error ? `${(error as Error).name}: ${sanitise((error as Error).message).slice(0, 300)}` : 'it ran',
    `ledger ${before} -> ${after}`,
  ]);
}

/**
 * Every migration after Phase 0b, one at a time, each followed by the drift check. The fresh scenario runs them as the
 * restricted migrator and the upgrade scenario as the bootstrap superuser, so a migration that branches on the identity
 * (`IF rolsuper THEN ...`) is measured under both. The upgrade scenario passes the HELD pre-0b migrations first: they are
 * still pending there after Phase 0b, so each applies alone (everything before it is in the ledger) and is checked too.
 */
async function laterMigrationsWithDriftCheck(
  db: string,
  identity: 'restricted' | 'bootstrap',
  heldFirst: readonly MigrationFile[] = [],
): Promise<number> {
  const later = [...heldFirst, ...MIGRATIONS.filter((m) => m.ts > PHASE_0B_MIGRATION_TIMESTAMP)];
  // Before the first drift snapshot, so creating the role is never attributed to a migration.
  await ensureWorkerRole();
  for (const m of later) {
    const before = await privilegeDriftSnapshot(rowsOf(db));
    const ran = await migrate(db, identity, m.ts);
    const problems = await postMigrationPrivilegeProblems(rowsOf(db), before);
    const reviewed = REVIEWED_MIGRATION_DRIFT[m.name];
    const dropped = REVIEWED_MIGRATION_TABLE_DROPS[m.name];
    if (dropped) {
      const left = (await rowsOf(db)(
        `SELECT c.relname::text AS t FROM pg_catalog.pg_class c WHERE c.relnamespace = 'core'::regnamespace AND c.relname = ANY (ARRAY[${dropped.map((t) => `'${t}'`).join(', ')}]::text[])`,
      )).map((r) => `core.${String(r.t)} still exists`);
      const unexpected = [...tableDropDriftProblems(problems, dropped), ...left];
      check(unexpected.length === 0, `${db}: ${m.name} (${ran.length} applied as ${identity}) drops exactly its ${dropped.length} reviewed table(s) with their policies and changes nothing else`, unexpected);
    } else if (reviewed) {
      const collapse = (lines: readonly string[]) => lines.map((l) => l.replace(/\s+/g, ' ').trim()).sort();
      const exact = JSON.stringify(collapse(problems)) === JSON.stringify(collapse(reviewed.map((l) => `privilege-drift ${l}`)));
      check(exact, `${db}: ${m.name} (${ran.length} applied as ${identity}) changes exactly its ${reviewed.length} reviewed privilege line(s) and nothing else`, problems);
    } else {
      check(problems.length === 0, `${db}: ${m.name} (${ran.length} applied as ${identity}) changes no runtime privilege`, problems);
    }
  }
  return later.length;
}

async function finalChecks(db: string, scenario: 'fresh' | 'upgrade'): Promise<void> {
  const query = rowsOf(db);
  const absolute = await postMigrationPrivilegeProblems(query, await privilegeDriftSnapshot(query));
  check(absolute.length === 0, `${db}: secure-owner invariants hold and crewflow has no CREATE on core`, absolute);

  // Everything in this database that still depends on the migrator role: owned objects, ACL entries, policy roles.
  const leftovers = (
    await query(
      `SELECT pg_catalog.pg_describe_object(classid, objid, objsubid) || CASE WHEN deptype = 'o' THEN '' ELSE ' [' || deptype::text || ']' END AS obj
         FROM pg_catalog.pg_shdepend
        WHERE refobjid = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = '${MIGRATOR}')
          AND dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
        ORDER BY 1`,
    )
  ).map((r) => String(r.obj));
  const knownLeftovers = scenario === 'fresh' ? KNOWN_FRESH_MIGRATOR_LEFTOVERS : [];
  check(
    JSON.stringify(leftovers) === JSON.stringify(knownLeftovers),
    `${db}: the migrator leaves nothing behind${knownLeftovers.length ? ` except the frozen F2/F3 residue (${knownLeftovers.join(', ')})` : ''}`,
    leftovers.length ? leftovers : ['(none)'],
  );

  const report = await compareWithGolden(url(db, 'admin'), GOLDEN);
  const coreDrift = [...report.core.unexpected.map((l) => `+ ${l}`), ...report.core.missing.map((l) => `- ${l}`)].sort();
  const wsDrift = report.workspaces.flatMap((d) => [...d.missing.map((l) => `- [${d.schema}] ${l}`), ...d.unexpected.map((l) => `+ [${d.schema}] ${l}`)]);
  const knownDelta = scenario === 'fresh' ? KNOWN_FRESH_POSTURE_DELTA : [];
  check(
    JSON.stringify(coreDrift) === JSON.stringify(knownDelta) && wsDrift.length === 0,
    `${db}: security posture matches the golden snapshot (${report.lines} lines${knownDelta.length ? `, apart from the ${knownDelta.length} frozen F2 lines` : ''})`,
    [...coreDrift, ...wsDrift],
  );

  const repoRoot = join(__dirname, '..', '..', '..', '..', '..', '..');
  await lifecycleChecks(db);

  // The child gets the crewflow_app URL it needs and none of the bootstrap secrets.
  // X3.5-S6: the runtime name only (PG_DATABASE_URL); the legacy DATABASE_URL / DATABASE_URL_UNPOOLED never reach the child.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PG_DATABASE_URL: url(db, 'crewflow_app') };
  for (const k of ['MIGRATION_SECURITY_ADMIN_URL', 'CREWFLOW_BOOTSTRAP_PASSWORD', 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', 'DATABASE_URL', 'DATABASE_URL_UNPOOLED',
    // X3.5-S7: the test admin URL under every name it can carry (the shared list, so a rename cannot be missed here).
    'TEST_DATABASE_URL', ...TEST_DATABASE_ADMIN_URL_NAMES, 'TEST_DATABASE_CREWFLOW_URL', 'APP_SECRET',
    // E5: CI now exports the worker's bootstrap password (disposable-postgres); the RLS-gate child needs neither it nor the URL.
    'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD', 'TEST_DATABASE_WORKER_URL']) delete childEnv[k];
  // Permanent owner login (owner decision, PERMANENT-OWNER-LOGIN-ADDENDUM): the RLS coverage gate connects ONLY as
  // crewflow_owner, and these legacy scenarios have no owner login. What this harness pins here is that the gate fails
  // closed on the legacy runtime logins: it must refuse them by name, not pass and not fail for another reason. The gate
  // itself (zero rows with no tenant context, FORCE + definer policy on the pre-auth tables, the pointer boundary) runs as
  // crewflow_owner in the owner-login scenarios (owner-login-lifecycle-check.ts, CI matrix owner-login 16/18).
  const refusesLegacyLogin = (login: string, out: { status: number | null; stdout?: string; stderr?: string }) => {
    const text = sanitise(`${out.stdout ?? ''}${out.stderr ?? ''}`);
    const tail = text.trim().split('\n').slice(-8);
    const named = text.includes(`connects as "${login}", not the owner login "crewflow_owner"`);
    check(out.status !== 0 && named, `${db}: RLS coverage gate refuses the legacy ${login} login (owner login only)`, tail);
  };
  refusesLegacyLogin('crewflow_app', spawnSync('yarn', ['check-rls'], { cwd: repoRoot, env: childEnv, encoding: 'utf8', shell: process.platform === 'win32' }));

  // Phase D: the same refusal for the Worker's legacy login — only when this run knows its password.
  if (workerPasswordKnown) {
    const workerEnv: NodeJS.ProcessEnv = { ...childEnv, PG_DATABASE_URL: url(db, 'crewflow_worker'), RAB_APP_ROLE: 'crewflow_worker' };
    refusesLegacyLogin(
      'crewflow_worker',
      spawnSync('yarn', ['check-rls'], { cwd: repoRoot, env: workerEnv, encoding: 'utf8', shell: process.platform === 'win32' }),
    );
  } else {
    log(`${db}: RLS coverage gate as crewflow_worker skipped (password unknown on this shared cluster)`);
  }
}

/**
 * F2 lifecycle: deleting a workspace and deleting a user cascade through core.navigation_layout (the cascade runs as that
 * table's owner), and an organisation hard delete is refused by design (user foreign key / insert-only audit_log), never by
 * navigation_layout.
 * Synthetic rows only, in a transaction that is always rolled back (a savepoint per step).
 */
async function lifecycleChecks(db: string): Promise<void> {
  // The real failure needs the migration login's memberships narrowed (as after a run): with them, a migrator-owned table
  // would still cascade and the check would pass on the defect itself (independent review). Narrow first.
  await setMigratorMemberships('none');
  await admin(db, async (c) => {
    const step = async (sql: string, params: unknown[] = []): Promise<string | null> => {
      await c.query('SAVEPOINT step');
      try {
        await c.query(sql, params);
        await c.query('RELEASE SAVEPOINT step');
        return null;
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT step');
        return (e as Error).message;
      }
    };
    await c.query('BEGIN');
    try {
      const seed = async (tag: string) =>
        (await c.query(
          `WITH o AS (INSERT INTO core.organisation(name, slug) VALUES ($1::text, $1::text) RETURNING id),
                u AS (INSERT INTO core."user"(organisation_id, email, first_name, last_name, status)
                      SELECT id, $1::text || '@m2-lifecycle.invalid', 'M2', 'Lifecycle', 'active' FROM o RETURNING id, organisation_id),
                w AS (INSERT INTO core.manager_workspace(organisation_id, owner_user_id, name, subdomain, status, schema_status)
                      SELECT organisation_id, id, $1::text, $1::text, 'active', 'CREATING' FROM u RETURNING id, organisation_id, owner_user_id)
           INSERT INTO core.navigation_layout(organisation_id, workspace_id, user_id)
           SELECT organisation_id, id, owner_user_id FROM w RETURNING organisation_id AS org, workspace_id AS ws, user_id AS uid`,
          [`m2lc-${tag}-${RUN_ID}`],
        )).rows[0] as { org: string; ws: string; uid: string };
      const layouts = async (org: string) =>
        Number((await c.query('SELECT count(*) AS n FROM core.navigation_layout WHERE organisation_id = $1', [org])).rows[0].n);

      const a = await seed('ws');
      const wsErr = await step('DELETE FROM core.manager_workspace WHERE id = $1', [a.ws]);
      check(wsErr === null && (await layouts(a.org)) === 0, `${db}: deleting a workspace cascades through navigation_layout`, [wsErr ?? '']);

      // A second member of the organisation with only a layout row in the owner's workspace.
      const b = await seed('user');
      const member = (await c.query(
        `INSERT INTO core."user"(organisation_id, email, first_name, last_name, status)
         VALUES ($1, $2, 'M2', 'Member', 'active') RETURNING id`,
        [b.org, `m2lc-member-${RUN_ID}@m2-lifecycle.invalid`],
      )).rows[0].id as string;
      await c.query('INSERT INTO core.navigation_layout(organisation_id, workspace_id, user_id) VALUES ($1, $2, $3)', [b.org, b.ws, member]);
      const userErr = await step('DELETE FROM core."user" WHERE id = $1', [member]);
      const memberLayouts = Number((await c.query('SELECT count(*) AS n FROM core.navigation_layout WHERE user_id = $1', [member])).rows[0].n);
      check(userErr === null && memberLayouts === 0 && (await layouts(b.org)) === 1, `${db}: deleting a user cascades through navigation_layout (and only their rows)`, [userErr ?? '']);

      // Self-test: the same workspace delete must FAIL when the table is left with the (narrowed) migration login, i.e.
      // this check would have caught the original F2 defect.
      await c.query('SAVEPOINT selftest');
      await c.query(`ALTER TABLE core.navigation_layout OWNER TO ${MIGRATOR}`);
      const d = await seed('selftest');
      const defectErr = await step('DELETE FROM core.manager_workspace WHERE id = $1', [d.ws]);
      await c.query('ROLLBACK TO SAVEPOINT selftest');
      check(
        defectErr !== null && /permission denied/.test(defectErr),
        `${db}: self-test - with the table left to the migration login the same delete fails (the check detects F2)`,
        [defectErr ?? 'the delete succeeded'],
      );

      const o = await seed('org');
      const orgErr = await step('DELETE FROM core.organisation WHERE id = $1', [o.org]);
      // By design an organisation is never hard-deleted while it has users (user_organisation_id_fkey is RESTRICT); an
      // empty one is still refused because its cascade would delete insert-only audit_log rows. Never by navigation_layout.
      check(
        orgErr !== null && /user_organisation_id_fkey|audit_log/.test(orgErr) && !/navigation_layout/.test(orgErr),
        `${db}: an organisation hard delete is refused by design (user foreign key / insert-only audit_log), not by navigation_layout`,
        [orgErr ?? 'the delete succeeded'],
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

/** The frozen pre-0b chain and an exact privileged list: both must hold before any database is touched. */
function staticChecks(): void {
  // Phase D, review E-10 — RELEASE GUARD: a workspace module whose expected fingerprint is still pending must never ship
  // (the migrator and the TypeScript provisioner skip the comparison when the expected value is undefined).
  check(
    PENDING_FINGERPRINT_VERSIONS.length === 0,
    `no workspace module is waiting for its expected fingerprint (pending: ${PENDING_FINGERPRINT_VERSIONS.join(', ') || 'none'})`,
    PENDING_FINGERPRINT_VERSIONS.map((v) => `module ${v}: generate EXPECTED_WORKSPACE_FINGERPRINTS[${v}] after SQL approval (v1/expected-fingerprints.ts)`),
  );
  const fp = prePhase0bMigrationFingerprint(MIGRATIONS.map((m) => m.name));
  check(
    fp.count === PRE_PHASE_0B_MIGRATIONS.count && fp.sha256 === PRE_PHASE_0B_MIGRATIONS.sha256,
    `the ${PRE_PHASE_0B_MIGRATIONS.count} migrations up to Phase 0b are exactly the frozen set (none back-dated before it)`,
    [`found ${fp.count} with fingerprint ${fp.sha256}`],
  );
  const inRange = new Set(MIGRATIONS.filter((m) => m.ts >= ROLE_SPLIT_TIMESTAMP && m.ts < PHASE_0B_MIGRATION_TIMESTAMP).map((m) => m.ts));
  const stray = Object.keys(PRIVILEGED_BOOTSTRAP_MIGRATIONS).filter((k) => !inRange.has(Number(k)));
  check(stray.length === 0, `every PRIVILEGED_BOOTSTRAP_MIGRATIONS key names a migration between the role split and Phase 0b`, stray);
  // The upgrade scenario holds these back from its pre-0b base: a name that matches no file would silently hold nothing.
  const heldOk =
    HELD.length === PRE_PHASE_0B_HELD_TO_POST_0B_RULES.size &&
    HELD.every((m) => m.ts > ROLE_SPLIT_TIMESTAMP && m.ts < PHASE_0B_MIGRATION_TIMESTAMP);
  check(
    heldOk,
    `every PRE_PHASE_0B_HELD_TO_POST_0B_RULES name is an existing migration between the role split and Phase 0b (${HELD.map((m) => m.name).join(', ')})`,
    [...PRE_PHASE_0B_HELD_TO_POST_0B_RULES],
  );
}

/** A refusal counts only as a privilege refusal (SQLSTATE 42501) or a migration's own bootstrap guard, not any error. */
function isPrivilegeRefusal(error: Error): boolean {
  const code = (error as { code?: string; driverError?: { code?: string } }).code ?? (error as { driverError?: { code?: string } }).driverError?.code;
  return code === '42501' || /refuses to run|must run as the bootstrap identity/.test(error.message);
}

async function freshScenario(db: string): Promise<void> {
  await createDatabase(db);
  const lastPhaseA = Math.max(...MIGRATIONS.filter((m) => m.ts < ROLE_SPLIT_TIMESTAMP).map((m) => m.ts));
  await setMigratorMemberships('phaseA');
  await expectRefused(db, 'bootstrap', lastPhaseA, 'CF-41: phase A as a superuser', 'identity');
  const [ledger] = await rowsOf(db)(`SELECT to_regclass('core.migrations') IS NULL AS absent`);
  check(ledger.absent === true, `${db}: the refused superuser run left no ledger table behind`);
  const phaseA = await migrate(db, 'phaseA', lastPhaseA);
  check(phaseA.length > 0, `${db}: phase A (${phaseA.length} migrations) ran as rab_owner through the restricted migrator`);

  // From the role split to Phase 0b, one migration at a time: every one is first tried by the restricted migrator. It must
  // succeed exactly when the migration is NOT on the privileged list, so the list stays exact in both directions.
  let restrictedCount = 0;
  const discovered: string[] = [];
  await setMigratorMemberships('restricted');
  for (const m of MIGRATIONS.filter((x) => x.ts >= ROLE_SPLIT_TIMESTAMP && x.ts <= PHASE_0B_MIGRATION_TIMESTAMP)) {
    const reason = PRIVILEGED_BOOTSTRAP_MIGRATIONS[m.ts];
    const before = await appliedCount(db);
    let error: Error | null = null;
    try {
      await migrate(db, 'restricted', m.ts);
    } catch (e) {
      error = e as Error;
    }
    const after = await appliedCount(db);
    if (!error) {
      restrictedCount += 1;
      if (reason) check(false, `${m.name} is listed as privileged but the restricted migrator ran it: remove it from the list`);
      continue;
    }
    if (after !== before) check(false, `${m.name}: the failed restricted attempt changed the ledger (${before} -> ${after})`);
    const why = sanitise(error.message).slice(0, 160);
    if (reason) {
      check(isPrivilegeRefusal(error), `privileged ${m.name} is refused to the restricted migrator (${why})`);
    } else if (DISCOVER) {
      discovered.push(`${m.ts}: ${why}`);
    } else {
      check(false, `${m.name} failed under the restricted migrator and is not on the privileged list`, [why]);
    }
    const ran = await migrate(db, 'bootstrap', m.ts);
    check(ran.length === 1, `${db}: ${m.name} ran as the privileged bootstrap identity`);
    if (m.ts === ROLE_SPLIT_TIMESTAMP) {
      // CF-41 refusals need pending work to refuse: right after the split, every later migration is still pending.
      await setMigratorMemberships('none');
      await expectRefused(db, 'restricted', Number.MAX_SAFE_INTEGER, 'CF-41: the migrator without owner-role memberships', 'refusal');
      await expectRefused(db, 'crewflow', Number.MAX_SAFE_INTEGER, 'CF-41: the ordinary crewflow login', 'identity');
      await setMigratorMemberships('restricted');
    }
    if (m.ts === CREWFLOW_APP_ROLE_TIMESTAMP) {
      // crewflow_app exists only from here on (a fresh cluster cannot even authenticate it earlier).
      await expectRefused(db, 'crewflow_app', Number.MAX_SAFE_INTEGER, 'CF-41: the crewflow_app runtime login', 'refusal');
    }
  }
  log(`${db}: ${restrictedCount} migration(s) between the role split and Phase 0b (inclusive) ran as the restricted migrator`);
  for (const d of discovered) log(`DISCOVERED privileged ${d}`);
  check(discovered.length === 0, `${db}: no unlisted migration needed privilege`, discovered);

  const later = await laterMigrationsWithDriftCheck(db, 'restricted');
  const total = await appliedCount(db);
  check(total === MIGRATIONS.length, `${db}: all ${MIGRATIONS.length} migrations applied (phase A ${phaseA.length}, privileged ${Object.keys(PRIVILEGED_BOOTSTRAP_MIGRATIONS).length}, restricted ${restrictedCount + later})`);
  await finalChecks(db, 'fresh');
}

async function upgradeScenario(db: string): Promise<void> {
  await createDatabase(db);
  const lastPhaseA = Math.max(...MIGRATIONS.filter((m) => m.ts < ROLE_SPLIT_TIMESTAMP).map((m) => m.ts));
  await setMigratorMemberships('phaseA');
  await migrate(db, 'phaseA', lastPhaseA);
  // The state of every existing database: the chain before Phase 0b, run by the historical bootstrap identity. The HELD
  // migrations are not part of it: they were written after Phase 0b, so every database already at main applies Phase 0b
  // first and them afterwards (TypeORM runs whatever the ledger lacks). The base is therefore exactly the frozen pre-0b
  // set minus Phase 0b minus the held ones, checked below rather than assumed. The fresh scenario keeps running them in
  // timestamp order before Phase 0b, so both orders stay covered.
  const beforePhase0b = await migrate(db, 'bootstrap', PHASE_0B_MIGRATION_TIMESTAMP - 1, PRE_PHASE_0B_HELD_TO_POST_0B_RULES);
  log(`${db}: ${beforePhase0b.length} migration(s) up to before Phase 0b ran as the historical bootstrap identity (held back: ${HELD.map((m) => m.name).join(', ') || 'none'})`);
  const baseLedger = new Set((await rowsOf(db)('SELECT name FROM core.migrations')).map((r) => String(r.name)));
  // Ledger names are the class names (`VenueTeamOrgAdmin1786721090000`), file names `1786721090000-VenueTeamOrgAdmin`.
  const heldApplied = HELD.filter((m) => baseLedger.has(`${m.name.slice(14)}${m.ts}`));
  check(
    baseLedger.size === PRE_PHASE_0B_MIGRATIONS.count - 1 - HELD.length && heldApplied.length === 0,
    `${db}: the upgrade base is the frozen pre-0b set minus Phase 0b minus the ${HELD.length} held migration(s) (${baseLedger.size} applied)`,
    [`expected ${PRE_PHASE_0B_MIGRATIONS.count - 1 - HELD.length}`, ...heldApplied.map((m) => `${m.name} is already applied`)],
  );

  await setMigratorMemberships('restricted');
  const s0 = await privilegeDriftSnapshot(rowsOf(db));
  const up = await migrate(db, 'restricted', PHASE_0B_MIGRATION_TIMESTAMP, PRE_PHASE_0B_HELD_TO_POST_0B_RULES);
  const s1 = await privilegeDriftSnapshot(rowsOf(db));
  check(up.length === 1, `${db}: Phase 0b applied by the restricted migrator`);
  check(JSON.stringify(privilegeDrift(s0, s1)) === JSON.stringify(PHASE_0B_EXPECTED_DRIFT), `${db}: Phase 0b changes exactly the four expected privilege lines`, privilegeDrift(s0, s1));

  await revertLast(db, 'restricted', PHASE_0B_MIGRATION_TIMESTAMP, PRE_PHASE_0B_HELD_TO_POST_0B_RULES);
  const s2 = await privilegeDriftSnapshot(rowsOf(db));
  check(privilegeDrift(s0, s2).length === 0, `${db}: Phase 0b down() by the restricted migrator restores the prior privileges exactly`, privilegeDrift(s0, s2));

  const again = await migrate(db, 'restricted', PHASE_0B_MIGRATION_TIMESTAMP, PRE_PHASE_0B_HELD_TO_POST_0B_RULES);
  const s3 = await privilegeDriftSnapshot(rowsOf(db));
  check(again.length === 1 && privilegeDrift(s1, s3).length === 0, `${db}: Phase 0b up() again gives the same privileges`, privilegeDrift(s1, s3));
  const rerun = await migrate(db, 'restricted', PHASE_0B_MIGRATION_TIMESTAMP, PRE_PHASE_0B_HELD_TO_POST_0B_RULES);
  check(rerun.length === 0 && privilegeDrift(s1, await privilegeDriftSnapshot(rowsOf(db))).length === 0, `${db}: a re-run applies nothing and changes nothing`);

  const later = await laterMigrationsWithDriftCheck(db, 'bootstrap', HELD);
  log(`${db}: ${later} migration(s) after Phase 0b (the ${HELD.length} held pre-0b one(s) first) checked one by one as the bootstrap superuser`);
  check((await appliedCount(db)) === MIGRATIONS.length, `${db}: all ${MIGRATIONS.length} migrations applied`);
  await finalChecks(db, 'upgrade');
}

async function main(): Promise<void> {
  const prefix = (process.env.MIGRATION_SECURITY_DB_PREFIX ?? 'm2sec').replace(/[^a-z0-9_]/g, '');
  const fresh = `${prefix}_fresh_${RUN_ID}`;
  const upgrade = `${prefix}_upgrade_${RUN_ID}`;
  log(`${MIGRATIONS.length} core migrations; Phase 0b = ${PHASE_0B_MIGRATION_TIMESTAMP}; ${MIGRATIONS.filter((m) => m.ts > PHASE_0B_MIGRATION_TIMESTAMP).length} after it`);
  // `fresh,upgrade` (default, the migration-security job) or `fresh` alone (ci-server / rls-coverage build their test
  // database through the restricted path this way). Anything else is refused: a typo must not silently run less.
  const scenarios = (process.env.MIGRATION_SECURITY_SCENARIOS ?? 'fresh,upgrade').trim();
  if (scenarios.startsWith('owner-login')) {
    // Owner-login lifecycle (PR 3) on a CLEAN disposable cluster: nothing of the restricted-migrator scenarios may run
    // first (roles are cluster-wide and the owner-login bootstrap must create them itself). `owner-login` = fresh +
    // lifecycle (golden equivalence included); `owner-login:transition` / `owner-login:unsupported` need their own cluster.
    const group = scenarios === 'owner-login' ? 'fresh,lifecycle' : scenarios.slice('owner-login:'.length);
    if (!['fresh,lifecycle', 'transition', 'unsupported'].includes(group)) throw new CheckFailure('MIGRATION_SECURITY_SCENARIOS=owner-login[:transition|:unsupported]');
    const childEnv: NodeJS.ProcessEnv = { ...process.env, OWNER_LOGIN_CHECK_ADMIN_URL: ADMIN.toString(), OWNER_LOGIN_CHECK_SCENARIOS: group };
    for (const k of ['MIGRATION_SECURITY_ADMIN_URL', 'CREWFLOW_BOOTSTRAP_PASSWORD', 'CREWFLOW_APP_BOOTSTRAP_PASSWORD', 'CREWFLOW_WORKER_BOOTSTRAP_PASSWORD']) delete childEnv[k];
    const r = spawnSync(
      process.execPath,
      [require.resolve('ts-node/dist/bin.js'), '--transpile-only', '-P', join(__dirname, '..', '..', '..', '..', 'tsconfig.app.json'), join(__dirname, 'migrate', 'owner-login', 'owner-login-lifecycle-check.ts')],
      { env: childEnv, stdio: 'inherit' },
    );
    check(r.status === 0, `owner-login lifecycle (${group}) passes`);
    if (failures.length) process.exit(1);
    log('all checks passed');
    return;
  }
  if (!['fresh,upgrade', 'fresh'].includes(scenarios)) throw new CheckFailure(`MIGRATION_SECURITY_SCENARIOS must be "fresh,upgrade", "fresh" or "owner-login[:transition|:unsupported]"`);
  staticChecks();
  await ensureMigratorRole();
  try {
    await freshScenario(fresh);
    if (scenarios === 'fresh,upgrade') await upgradeScenario(upgrade);
    else log('upgrade scenario not requested (MIGRATION_SECURITY_SCENARIOS=fresh)');
  } finally {
    await setMigratorMemberships('none').catch(() => undefined);
    await admin('postgres', (c) => c.query(`ALTER ROLE ${MIGRATOR} NOLOGIN PASSWORD NULL`)).catch(() => undefined);
    if (process.env.MIGRATION_SECURITY_DB_FILE) writeFileSync(process.env.MIGRATION_SECURITY_DB_FILE, `FRESH_DB=${fresh}\nUPGRADE_DB=${upgrade}\n`);
    if (process.env.MIGRATION_SECURITY_KEEP_DATABASES !== 'true') {
      for (const db of [fresh, upgrade]) await admin('postgres', (c) => c.query(`DROP DATABASE IF EXISTS "${db}"`)).catch(() => undefined);
    }
  }
  if (failures.length) {
    console.error(`[m2] ${failures.length} check(s) FAILED:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
    process.exit(1);
  }
  log('all checks passed');
}

main().catch((error: Error) => {
  console.error(`[m2] migration security check aborted: ${sanitise(error.message)}`);
  process.exit(2);
});
