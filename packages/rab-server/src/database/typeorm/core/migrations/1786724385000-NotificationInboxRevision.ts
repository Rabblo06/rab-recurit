import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';

/**
 * Step 9 (perf, PR 9a): a per-user inbox revision for the polled notification endpoints.
 *
 * `core.notification_inbox_revision` (tenant-scoped, ENABLE + FORCE RLS in this migration, owner `crewflow`):
 *   - one row per (organisation, user) whose in-app inbox has changed since this migration; no row = revision 0;
 *   - `revision` goes up by one in the SAME transaction as every INSERT into `core.notification` and every UPDATE of one
 *     (mark read, mark all read, a future channel-state write): both become visible together at commit, so a reader that
 *     sees revision R in a snapshot sees exactly the inbox that R describes.
 *
 * What reads it (NotificationService): the unread-count / list conditional GET (ETag from the revision, AFTER the auth
 * guards and inside the caller's tenant transaction), and the Redis unread-count cache key. Neither ever decides access:
 * the revision only says "has this inbox changed", the caller's identity and organisation come from the session.
 *
 * Why two triggers instead of one row-level upsert: a row-level `INSERT ... ON CONFLICT DO UPDATE` would lock each
 * recipient's revision row from the notify() call until COMMIT, in call order. Two transactions notifying the same two
 * people in opposite order would deadlock, and every concurrent notifier of one manager would queue behind the first.
 *   1. `notification_inbox_touch` — AFTER INSERT / AFTER UPDATE, FOR EACH STATEMENT, transition tables: records the
 *      touched `organisation_id:user_id` pairs in a TRANSACTION-LOCAL setting (`set_config(..., true)`; a rolled-back
 *      savepoint rolls it back too). No lock taken.
 *   2. `notification_inbox_flush` — a DEFERRABLE INITIALLY DEFERRED constraint trigger: its first invocation at COMMIT
 *      bumps every recorded pair in one statement, in sorted order, and clears the setting; later invocations in the same
 *      commit find it empty and return. Locks are taken at commit, in one global order, and held only until the commit
 *      finishes: no deadlock between notifiers, no long queue on a busy inbox.
 *      A pair whose user or organisation was deleted later in the same transaction (the notification went with it by
 *      ON DELETE CASCADE) is skipped instead of failing the COMMIT on this table's foreign key: the bulk statement runs in
 *      one plpgsql exception block (one subtransaction per commit that touched an inbox), and only on
 *      foreign_key_violation falls back to one insert per pair, same order, skipping the gone ones.
 * The bump runs as the session's own role under the row-level security below (SECURITY INVOKER): it can only ever write
 * the bound organisation's rows, and with no tenant context bound it writes nothing (crewflow_app cannot write
 * `core.notification` without one in the first place).
 *
 * DELETE is not tracked on purpose: no code path deletes notifications; the only deletes are the ON DELETE CASCADE from
 * `core."user"` / `core.organisation`, which delete this table's row for the same user / organisation too. A future
 * notification purge MUST bump the revision (add a DELETE trigger), or the ETag would keep answering 304 for a list that
 * changed. `notification-inbox-revision.integration.spec.ts` pins the trigger set.
 *
 * Grants to `crewflow_app`: SELECT; INSERT (organisation_id, user_id); UPDATE (revision, updated_at). No DELETE (the
 * cascade runs as the owner), no TRUNCATE, no UPDATE of organisation_id or user_id. Trigger functions: owner `crewflow`,
 * SECURITY INVOKER, `search_path = pg_catalog, pg_temp`, EXECUTE revoked from PUBLIC (a trigger function is not
 * callable directly). A post-condition refuses to record the migration on drift.
 *
 * Not production-approved (N1, production-migration-approval.ts).
 */
const TABLE = 'core.notification_inbox_revision';
const ORG = `organisation_id = core.current_org()`;
const PENDING = 'crewflow.notification_inbox_pending';

export class NotificationInboxRevision1786724385000 implements MigrationInterface {
  name = 'NotificationInboxRevision1786724385000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE ${TABLE} (
        organisation_id uuid        NOT NULL REFERENCES core.organisation(id) ON DELETE CASCADE,
        user_id         uuid        NOT NULL REFERENCES core."user"(id) ON DELETE CASCADE,
        revision        bigint      NOT NULL DEFAULT 1,
        updated_at      timestamptz NOT NULL DEFAULT now(),
        -- user_id first: the user-delete cascade (UserDeletionService) finds its rows through the key, so the user foreign
        -- key is indexed (index hygiene). ON CONFLICT (organisation_id, user_id) infers the same key (a column set).
        CONSTRAINT notification_inbox_revision_pkey PRIMARY KEY (user_id, organisation_id),
        CONSTRAINT notification_inbox_revision_positive CHECK (revision > 0)
      );
    `);
    // Owner: crewflow, like every ordinary FORCE-RLS tenant table; the scoped CREATE window (core-schema-create-scope.ts) is
    // needed because crewflow holds no CREATE on core outside it. No secondary index: the primary key serves every read.
    await withCrewflowCoreCreate(runner, () => runner.query(`ALTER TABLE ${TABLE} OWNER TO crewflow;`));
    await runner.query(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY;`);
    await runner.query(`ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY;`);
    await runner.query(`REVOKE ALL ON ${TABLE} FROM PUBLIC;`);
    await runner.query(`REVOKE ALL ON ${TABLE} FROM crewflow_app;`);
    await runner.query(`CREATE POLICY notification_inbox_revision_tenant ON ${TABLE} USING (${ORG}) WITH CHECK (${ORG});`);
    await runner.query(`GRANT SELECT ON ${TABLE} TO crewflow_app;`);
    await runner.query(`GRANT INSERT (organisation_id, user_id) ON ${TABLE} TO crewflow_app;`);
    await runner.query(`GRANT UPDATE (revision, updated_at) ON ${TABLE} TO crewflow_app;`);

    // 1. Statement-level: remember which inboxes this statement touched (transaction-local, no lock).
    await runner.query(`
      CREATE FUNCTION core.notification_inbox_touch()
      RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER
      SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        pending text := coalesce(current_setting('${PENDING}', true), '');
        pair text;
      BEGIN
        FOR pair IN SELECT DISTINCT t.organisation_id::text || ':' || t.user_id::text FROM touched_rows t LOOP
          IF position(pair IN pending) = 0 THEN
            pending := CASE WHEN pending = '' THEN pair ELSE pending || ',' || pair END;
          END IF;
        END LOOP;
        PERFORM set_config('${PENDING}', pending, true);
        RETURN NULL;
      END
      $fn$;
    `);
    // 2. Deferred to COMMIT: bump every recorded inbox once, in sorted order, then clear the list.
    await runner.query(`
      CREATE FUNCTION core.notification_inbox_flush()
      RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER
      SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        pending text := coalesce(current_setting('${PENDING}', true), '');
        org_id uuid;
        usr_id uuid;
      BEGIN
        IF pending = '' THEN
          RETURN NULL;
        END IF;
        PERFORM set_config('${PENDING}', '', true);
        BEGIN
          INSERT INTO core.notification_inbox_revision AS r (organisation_id, user_id)
          SELECT split_part(p.pair, ':', 1)::uuid, split_part(p.pair, ':', 2)::uuid
            FROM unnest(string_to_array(pending, ',')) AS p(pair)
           ORDER BY 1, 2
          ON CONFLICT (organisation_id, user_id)
          DO UPDATE SET revision = r.revision + 1, updated_at = now();
        EXCEPTION WHEN foreign_key_violation THEN
          -- A recipient (or its organisation) was deleted later in this same transaction: its notifications went with it
          -- (ON DELETE CASCADE) and so would its revision row. Bump the others one by one, same order; skip only those.
          FOR org_id, usr_id IN
            SELECT split_part(p.pair, ':', 1)::uuid, split_part(p.pair, ':', 2)::uuid
              FROM unnest(string_to_array(pending, ',')) AS p(pair)
             ORDER BY 1, 2
          LOOP
            BEGIN
              INSERT INTO core.notification_inbox_revision AS r (organisation_id, user_id) VALUES (org_id, usr_id)
              ON CONFLICT (organisation_id, user_id)
              DO UPDATE SET revision = r.revision + 1, updated_at = now();
            EXCEPTION WHEN foreign_key_violation THEN
              NULL;
            END;
          END LOOP;
        END;
        RETURN NULL;
      END
      $fn$;
    `);
    await withCrewflowCoreCreate(runner, async () => {
      await runner.query(`ALTER FUNCTION core.notification_inbox_touch() OWNER TO crewflow;`);
      await runner.query(`ALTER FUNCTION core.notification_inbox_flush() OWNER TO crewflow;`);
    });
    for (const fn of ['notification_inbox_touch', 'notification_inbox_flush']) {
      await runner.query(`REVOKE ALL ON FUNCTION core.${fn}() FROM PUBLIC;`);
    }
    // Transition tables allow one event per trigger, so INSERT and UPDATE get a trigger each (same function).
    await runner.query(`
      CREATE TRIGGER notification_inbox_touch_insert AFTER INSERT ON core.notification
      REFERENCING NEW TABLE AS touched_rows FOR EACH STATEMENT EXECUTE FUNCTION core.notification_inbox_touch();
    `);
    await runner.query(`
      CREATE TRIGGER notification_inbox_touch_update AFTER UPDATE ON core.notification
      REFERENCING NEW TABLE AS touched_rows FOR EACH STATEMENT EXECUTE FUNCTION core.notification_inbox_touch();
    `);
    await runner.query(`
      CREATE CONSTRAINT TRIGGER notification_inbox_flush AFTER INSERT OR UPDATE ON core.notification
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.notification_inbox_flush();
    `);

    // ── Verification (refuse to record the migration on drift) ──────────────────────────────────────────────────────
    const [check] = (await runner.query(
      `SELECT
         (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'crewflow'
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'core' AND c.relname = 'notification_inbox_revision') AS forced,
         (SELECT count(*) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'notification_inbox_revision')::int AS policies,
         has_table_privilege('crewflow_app', '${TABLE}', 'SELECT') AS app_select,
         has_table_privilege('crewflow_app', '${TABLE}', 'DELETE') AS app_delete,
         has_table_privilege('crewflow_app', '${TABLE}', 'TRUNCATE') AS app_truncate,
         has_table_privilege('crewflow_app', '${TABLE}', 'INSERT') AS app_table_insert,
         has_column_privilege('crewflow_app', '${TABLE}', 'user_id', 'INSERT') AS app_insert_user,
         has_column_privilege('crewflow_app', '${TABLE}', 'revision', 'UPDATE') AS app_update_revision,
         has_column_privilege('crewflow_app', '${TABLE}', 'organisation_id', 'UPDATE') AS app_update_org,
         has_column_privilege('crewflow_app', '${TABLE}', 'user_id', 'UPDATE') AS app_update_user,
         (SELECT count(*)::int FROM pg_trigger t WHERE t.tgrelid = 'core.notification'::regclass AND NOT t.tgisinternal
             AND t.tgname IN ('notification_inbox_touch_insert', 'notification_inbox_touch_update')) AS touch_triggers,
         (SELECT count(*)::int FROM pg_trigger t WHERE t.tgrelid = 'core.notification'::regclass
             AND t.tgname = 'notification_inbox_flush' AND t.tgdeferrable AND t.tginitdeferred) AS flush_triggers,
         (SELECT bool_or(p.prosecdef) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'core' AND p.proname IN ('notification_inbox_touch', 'notification_inbox_flush')) AS any_definer,
         (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'crewflow_app') AS app_bypass`,
    )) as Array<Record<string, number | boolean>>;
    if (
      check.forced !== true || check.policies !== 1 || check.app_select !== true || check.app_delete || check.app_truncate ||
      check.app_table_insert || check.app_insert_user !== true || check.app_update_revision !== true || check.app_update_org ||
      check.app_update_user || check.touch_triggers !== 2 || check.flush_triggers !== 1 || check.any_definer || check.app_bypass
    ) {
      throw new Error(`${this.name}: post-condition failed ${JSON.stringify(check)}`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TRIGGER IF EXISTS notification_inbox_flush ON core.notification;`);
    await runner.query(`DROP TRIGGER IF EXISTS notification_inbox_touch_update ON core.notification;`);
    await runner.query(`DROP TRIGGER IF EXISTS notification_inbox_touch_insert ON core.notification;`);
    await runner.query(`DROP FUNCTION IF EXISTS core.notification_inbox_flush();`);
    await runner.query(`DROP FUNCTION IF EXISTS core.notification_inbox_touch();`);
    await runner.query(`DROP TABLE IF EXISTS ${TABLE};`);
  }
}
