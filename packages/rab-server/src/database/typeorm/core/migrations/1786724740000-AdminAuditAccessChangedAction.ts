import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';

/**
 * Admin sign-in like Twenty, #573 follow-up (owner H126, 27 Dec 22:40; SQL-REVIEW §128 "TW-4 addendum A" with its 19:25
 * update, both elements): the platform Admin Panel's Audit tab may show the two audit actions #573 writes,
 * `platform.admin.access_changed` (an admin's Admin Inspect right changed, AS-12) and `admin.inspect_refused` (a refused
 * Admin Inspect start, review L-3). Both are already in `core.audit_log` and the external audit sink.
 *
 * The allowlist is a constant inside `core.admin_list_audit_events` (last set by AdminAuditSmtpActions1786723600000), so the
 * function is replaced. Exactly one thing changes: the two names are appended to `v_allowed`. Everything else is
 * character-for-character the 1786723600000 text: same signature and return shape, SECURITY DEFINER, owner
 * rab_secure_owner (CREATE OR REPLACE keeps it; stated again for migration-object-ownership.spec.ts), `search_path =
 * pg_catalog, pg_temp`, the platform-admin gate (42501), the per-organisation FORCE-RLS read, the fixed `detail` keys
 * (neither action adds a key: `reason` is the existing `left(metadata->>'reason', 500)` column) and the ACL (no PUBLIC
 * EXECUTE). The bodies are frozen here as literals.
 *
 * Self-checks (the 1786723600000 ones, unchanged), in the migration's transaction: before, the body hash is the
 * 1786723600000 one; after, it is the new one, and owner, SECURITY DEFINER, proconfig and the ACL are exactly as before;
 * the secure-owner invariants hold. Identity: a member of rab_secure_owner.
 *
 * Posture: the semantic goldens' body hash of this one function changes (PG16/17/18, same commit); grants and ownership
 * do not. down() restores the 1786723600000 body verbatim. No table, row, policy or grant changes; audit_log stays
 * insert-only (this only reads it). The service-side list (ADMIN_TIMELINE_ACTIONS) must equal the lists below.
 */
const SIGNATURE = 'core.admin_list_audit_events(text[], uuid, timestamp with time zone, uuid, integer)';

/** md5(prosrc || '|' || sqlbody), the semantic-posture body hash, of the 1786723600000 function and of this one. */
const PREVIOUS_BODY_MD5 = 'dae5fd09e3bccf4a107a2e8cb42358a8';
const ACCESS_CHANGED_BODY_MD5 = 'f7dfbc479b5dcc9c866febbbe1a7dcf0';

export const ADMIN_AUDIT_ACTIONS_1786724740000: readonly string[] = [
  'platform_admin.granted',
  'platform_admin.revoked',
  'platform_admin.bootstrapped',
  'organisation.suspended',
  'organisation.reactivated',
  'organisation_invitation.sent',
  'organisation_invitation.resent',
  'organisation_invitation.revoked',
  'admin.inspect_started',
  'admin.inspect_ended',
  'admin.inspect_mutation_refused',
  'user.mfa_reset_by_admin',
  'user.mfa_reset_refused',
  'platform_config.smtp_updated',
  'platform_config.maintenance_mode_changed',
  'email.replay_requested',
  'admin.sessions_revoked',
  'admin.queue_jobs_retried',
  'admin.queue_jobs_deleted',
  'admin.user_searched',
  'admin.user_viewed',
  'admin.organisation_searched',
  'admin.test_email_sent',
  'admin.email_replay_reason',
  'platform_config.smtp_tested',
  'platform_config.smtp_stored_password_refused',
  'platform.admin.access_changed',
  'admin.inspect_refused',
];
/** Unchanged from 1786723600000: returned only when `metadata->>'via' = 'platform_admin'`. */
export const ADMIN_AUDIT_VIA_ACTIONS_1786724740000: readonly string[] = ['user.invite_resent'];

export const ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL = `
      CREATE OR REPLACE FUNCTION core.admin_list_audit_events(
        p_actions text[], p_user uuid, p_before_created timestamptz, p_before_id uuid, p_limit integer
      )
      RETURNS TABLE (
        "id" uuid, "organisationId" uuid, "organisationName" text, "action" text,
        "actorUserId" uuid, "actorFirstName" text, "actorLastName" text,
        "targetUserId" uuid, "targetFirstName" text, "targetLastName" text,
        "entityType" text, "entityId" uuid, "createdAt" timestamptz, "reason" text, "detail" jsonb
      )
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        v_allowed constant text[] := ARRAY['platform_admin.granted', 'platform_admin.revoked', 'platform_admin.bootstrapped', 'organisation.suspended', 'organisation.reactivated', 'organisation_invitation.sent', 'organisation_invitation.resent', 'organisation_invitation.revoked', 'admin.inspect_started', 'admin.inspect_ended', 'admin.inspect_mutation_refused', 'user.mfa_reset_by_admin', 'user.mfa_reset_refused', 'platform_config.smtp_updated', 'platform_config.maintenance_mode_changed', 'email.replay_requested', 'admin.sessions_revoked', 'admin.queue_jobs_retried', 'admin.queue_jobs_deleted', 'admin.user_searched', 'admin.user_viewed', 'admin.organisation_searched', 'admin.test_email_sent', 'admin.email_replay_reason', 'platform_config.smtp_tested', 'platform_config.smtp_stored_password_refused', 'platform.admin.access_changed', 'admin.inspect_refused']::text[];
        v_via constant text[] := ARRAY['user.invite_resent']::text[];
        v_actions text[];
        v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 50);
        v_prev text := current_setting('rab.organisation_id', true);
        v_org record;
        v_acc jsonb := '[]'::jsonb;
        v_part jsonb;
      BEGIN
        IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN
          RAISE EXCEPTION 'admin_list_audit_events: an active platform administrator is required' USING ERRCODE = '42501';
        END IF;
        IF p_actions IS NULL OR cardinality(p_actions) = 0 THEN
          v_actions := v_allowed || v_via;
        ELSIF NOT (p_actions <@ (v_allowed || v_via)) THEN
          RAISE EXCEPTION 'admin_list_audit_events: action outside the admin allowlist' USING ERRCODE = '22023';
        ELSE
          v_actions := p_actions;
        END IF;
        IF (p_before_created IS NULL) <> (p_before_id IS NULL) THEN
          RAISE EXCEPTION 'admin_list_audit_events: incomplete cursor' USING ERRCODE = '22023';
        END IF;
        FOR v_org IN SELECT o.id, o.name FROM core.organisation o ORDER BY o.id LOOP
          -- audit_log is FORCE RLS (organisation_id = current_org()): read one organisation's rows at a time.
          PERFORM set_config('rab.organisation_id', v_org.id::text, true);
          SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) INTO v_part FROM (
            SELECT a.id, a.organisation_id, v_org.name AS organisation_name, a.action, a.actor_user_id, a.target_user_id,
                   a.entity_type, a.entity_id, a.created_at,
                   left(a.metadata->>'reason', 500) AS reason,
                   jsonb_strip_nulls(jsonb_build_object(
                     'queue', CASE WHEN a.metadata->>'queue' ~ '^[a-z0-9:-]{1,64}$' THEN a.metadata->>'queue' END,
                     'count', CASE WHEN jsonb_typeof(a.metadata->'count') = 'number' THEN a.metadata->'count' END,
                     'resultCount', CASE WHEN jsonb_typeof(a.metadata->'resultCount') = 'number' THEN a.metadata->'resultCount' END,
                     'revokedSessions', CASE WHEN jsonb_typeof(a.metadata->'revokedSessions') = 'number' THEN a.metadata->'revokedSessions' END,
                     'enabled', CASE WHEN jsonb_typeof(a.metadata->'enabled') = 'boolean' THEN a.metadata->'enabled' END,
                     'kind', CASE WHEN a.metadata->>'kind' ~ '^[a-z_]{1,32}$' THEN a.metadata->>'kind' END,
                     'refusal', CASE WHEN a.metadata->>'refusal' ~ '^[a-z_]{1,64}$' THEN a.metadata->>'refusal' END
                   )) AS detail
              FROM core.audit_log a
             WHERE a.organisation_id = v_org.id
               AND a.action = ANY (v_actions)
               AND (NOT (a.action = ANY (v_via)) OR a.metadata->>'via' = 'platform_admin')
               AND (p_user IS NULL OR a.actor_user_id = p_user OR a.target_user_id = p_user)
               AND (p_before_created IS NULL OR (a.created_at, a.id) < (p_before_created, p_before_id))
             ORDER BY a.created_at DESC, a.id DESC
             LIMIT v_limit
          ) x;
          v_acc := v_acc || v_part;
        END LOOP;
        PERFORM set_config('rab.organisation_id', coalesce(v_prev, ''), true);
        RETURN QUERY
          SELECT (e->>'id')::uuid, (e->>'organisation_id')::uuid, e->>'organisation_name', e->>'action',
                 (e->>'actor_user_id')::uuid, au.first_name, au.last_name,
                 (e->>'target_user_id')::uuid, tu.first_name, tu.last_name,
                 e->>'entity_type', (e->>'entity_id')::uuid, (e->>'created_at')::timestamptz, e->>'reason', e->'detail'
            FROM jsonb_array_elements(v_acc) e
            LEFT JOIN core."user" au ON au.id = (e->>'actor_user_id')::uuid
            LEFT JOIN core."user" tu ON tu.id = (e->>'target_user_id')::uuid
           ORDER BY (e->>'created_at')::timestamptz DESC, (e->>'id')::uuid DESC
           LIMIT v_limit;
      END;
      $fn$;
    `;

/** The function AdminAuditSmtpActions1786723600000 installed, for down(). */
export const ADMIN_LIST_AUDIT_EVENTS_SMTP_PREVIOUS_SQL = `
      CREATE OR REPLACE FUNCTION core.admin_list_audit_events(
        p_actions text[], p_user uuid, p_before_created timestamptz, p_before_id uuid, p_limit integer
      )
      RETURNS TABLE (
        "id" uuid, "organisationId" uuid, "organisationName" text, "action" text,
        "actorUserId" uuid, "actorFirstName" text, "actorLastName" text,
        "targetUserId" uuid, "targetFirstName" text, "targetLastName" text,
        "entityType" text, "entityId" uuid, "createdAt" timestamptz, "reason" text, "detail" jsonb
      )
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        v_allowed constant text[] := ARRAY['platform_admin.granted', 'platform_admin.revoked', 'platform_admin.bootstrapped', 'organisation.suspended', 'organisation.reactivated', 'organisation_invitation.sent', 'organisation_invitation.resent', 'organisation_invitation.revoked', 'admin.inspect_started', 'admin.inspect_ended', 'admin.inspect_mutation_refused', 'user.mfa_reset_by_admin', 'user.mfa_reset_refused', 'platform_config.smtp_updated', 'platform_config.maintenance_mode_changed', 'email.replay_requested', 'admin.sessions_revoked', 'admin.queue_jobs_retried', 'admin.queue_jobs_deleted', 'admin.user_searched', 'admin.user_viewed', 'admin.organisation_searched', 'admin.test_email_sent', 'admin.email_replay_reason', 'platform_config.smtp_tested', 'platform_config.smtp_stored_password_refused']::text[];
        v_via constant text[] := ARRAY['user.invite_resent']::text[];
        v_actions text[];
        v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 50);
        v_prev text := current_setting('rab.organisation_id', true);
        v_org record;
        v_acc jsonb := '[]'::jsonb;
        v_part jsonb;
      BEGIN
        IF core.current_uid() IS NULL OR NOT core.is_active_platform_admin(core.current_uid()) THEN
          RAISE EXCEPTION 'admin_list_audit_events: an active platform administrator is required' USING ERRCODE = '42501';
        END IF;
        IF p_actions IS NULL OR cardinality(p_actions) = 0 THEN
          v_actions := v_allowed || v_via;
        ELSIF NOT (p_actions <@ (v_allowed || v_via)) THEN
          RAISE EXCEPTION 'admin_list_audit_events: action outside the admin allowlist' USING ERRCODE = '22023';
        ELSE
          v_actions := p_actions;
        END IF;
        IF (p_before_created IS NULL) <> (p_before_id IS NULL) THEN
          RAISE EXCEPTION 'admin_list_audit_events: incomplete cursor' USING ERRCODE = '22023';
        END IF;
        FOR v_org IN SELECT o.id, o.name FROM core.organisation o ORDER BY o.id LOOP
          -- audit_log is FORCE RLS (organisation_id = current_org()): read one organisation's rows at a time.
          PERFORM set_config('rab.organisation_id', v_org.id::text, true);
          SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) INTO v_part FROM (
            SELECT a.id, a.organisation_id, v_org.name AS organisation_name, a.action, a.actor_user_id, a.target_user_id,
                   a.entity_type, a.entity_id, a.created_at,
                   left(a.metadata->>'reason', 500) AS reason,
                   jsonb_strip_nulls(jsonb_build_object(
                     'queue', CASE WHEN a.metadata->>'queue' ~ '^[a-z0-9:-]{1,64}$' THEN a.metadata->>'queue' END,
                     'count', CASE WHEN jsonb_typeof(a.metadata->'count') = 'number' THEN a.metadata->'count' END,
                     'resultCount', CASE WHEN jsonb_typeof(a.metadata->'resultCount') = 'number' THEN a.metadata->'resultCount' END,
                     'revokedSessions', CASE WHEN jsonb_typeof(a.metadata->'revokedSessions') = 'number' THEN a.metadata->'revokedSessions' END,
                     'enabled', CASE WHEN jsonb_typeof(a.metadata->'enabled') = 'boolean' THEN a.metadata->'enabled' END,
                     'kind', CASE WHEN a.metadata->>'kind' ~ '^[a-z_]{1,32}$' THEN a.metadata->>'kind' END,
                     'refusal', CASE WHEN a.metadata->>'refusal' ~ '^[a-z_]{1,64}$' THEN a.metadata->>'refusal' END
                   )) AS detail
              FROM core.audit_log a
             WHERE a.organisation_id = v_org.id
               AND a.action = ANY (v_actions)
               AND (NOT (a.action = ANY (v_via)) OR a.metadata->>'via' = 'platform_admin')
               AND (p_user IS NULL OR a.actor_user_id = p_user OR a.target_user_id = p_user)
               AND (p_before_created IS NULL OR (a.created_at, a.id) < (p_before_created, p_before_id))
             ORDER BY a.created_at DESC, a.id DESC
             LIMIT v_limit
          ) x;
          v_acc := v_acc || v_part;
        END LOOP;
        PERFORM set_config('rab.organisation_id', coalesce(v_prev, ''), true);
        RETURN QUERY
          SELECT (e->>'id')::uuid, (e->>'organisation_id')::uuid, e->>'organisation_name', e->>'action',
                 (e->>'actor_user_id')::uuid, au.first_name, au.last_name,
                 (e->>'target_user_id')::uuid, tu.first_name, tu.last_name,
                 e->>'entity_type', (e->>'entity_id')::uuid, (e->>'created_at')::timestamptz, e->>'reason', e->'detail'
            FROM jsonb_array_elements(v_acc) e
            LEFT JOIN core."user" au ON au.id = (e->>'actor_user_id')::uuid
            LEFT JOIN core."user" tu ON tu.id = (e->>'target_user_id')::uuid
           ORDER BY (e->>'created_at')::timestamptz DESC, (e->>'id')::uuid DESC
           LIMIT v_limit;
      END;
      $fn$;
    `;

const STATE_SQL = `SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer,
       pg_catalog.array_to_string(p.proconfig, ',') AS config, p.proacl::text AS acl,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_exec,
       pg_catalog.md5(coalesce(p.prosrc, '') || '|' || coalesce(pg_catalog.pg_get_function_sqlbody(p.oid), '')) AS body
  FROM pg_catalog.pg_proc p
 WHERE p.oid = '${SIGNATURE}'::pg_catalog.regprocedure`;

interface FunctionState {
  owner: string;
  definer: boolean;
  config: string | null;
  acl: string | null;
  public_exec: boolean;
  body: string;
}

export class AdminAuditAccessChangedAction1786724740000 implements MigrationInterface {
  name = 'AdminAuditAccessChangedAction1786724740000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, ADMIN_LIST_AUDIT_EVENTS_ACCESS_CHANGED_SQL, PREVIOUS_BODY_MD5, ACCESS_CHANGED_BODY_MD5);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replace(queryRunner, ADMIN_LIST_AUDIT_EVENTS_SMTP_PREVIOUS_SQL, ACCESS_CHANGED_BODY_MD5, PREVIOUS_BODY_MD5);
  }

  /** Replaces the body; the owner, SECURITY DEFINER, proconfig and the ACL must be exactly as before (or it rolls back). */
  private async replace(queryRunner: QueryRunner, statement: string, bodyBefore: string, bodyAfter: string): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    const [{ ok }] = (await queryRunner.query(`SELECT pg_catalog.pg_has_role(current_user, 'rab_secure_owner', 'USAGE') AS ok`)) as Array<{ ok: boolean }>;
    if (!ok) throw new Error(`${this.name} must run as the migration identity (a member of rab_secure_owner, which owns ${SIGNATURE})`);
    const [before] = (await queryRunner.query(STATE_SQL)) as FunctionState[];
    const start = this.problems(before, bodyBefore);
    if (start.length) throw new Error(`${this.name}: unexpected state of ${SIGNATURE} before the change (nothing changed): ${start.join('; ')}`);
    await queryRunner.query(statement);
    // migration-object-ownership: state the owner of the object this migration replaces (unchanged: CREATE OR REPLACE kept it).
    await queryRunner.query(`ALTER FUNCTION core.admin_list_audit_events(text[], uuid, timestamp with time zone, uuid, integer) OWNER TO rab_secure_owner`);
    const [after] = (await queryRunner.query(STATE_SQL)) as FunctionState[];
    const end = this.problems(after, bodyAfter);
    if (after && before && (after.acl !== before.acl || after.config !== before.config)) end.push('ACL or proconfig changed');
    if (end.length) throw new Error(`${this.name}: self-check of ${SIGNATURE} failed (rolled back): ${end.join('; ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  private problems(state: FunctionState | undefined, body: string): string[] {
    if (!state) return ['absent'];
    const problems: string[] = [];
    if (state.owner !== 'rab_secure_owner') problems.push(`owner ${state.owner}`);
    if (state.definer !== true) problems.push('not SECURITY DEFINER');
    if (state.config !== 'search_path=pg_catalog, pg_temp') problems.push(`proconfig ${state.config ?? 'none'}`);
    if (state.public_exec) problems.push('PUBLIC may execute');
    if (state.body !== body) problems.push(`body hash ${state.body}, expected ${body}`);
    return problems;
  }
}
