import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

import { WORKSPACE_TABLES } from '../../../database/typeorm/workspace-schema/workspace-tables';

/**
 * Owner pre-merge condition (1) for PR #439, proof route (SQL-REVIEW-DB-PRS.md §85.8, OWNER-DECISIONS-2026-12-19):
 * `core.notification_inbox_revision` is bumped on INSERT and UPDATE of `core.notification`, never on DELETE. That is only
 * correct while no code deletes notifications itself: the one way they disappear is the ON DELETE CASCADE from the user
 * (or organisation) row, and the same cascade removes that inbox's revision row, so no stale revision (and no stale 304)
 * can remain. This static half fails the moment any runtime source deletes from `core.notification` directly; the
 * database half (catalogue + a real user-delete cascade) is
 * src/__tests__/integration/notification-inbox-revision-delete-proof.integration.spec.ts.
 *
 * Runtime sources: rab-server/src (API, CLI commands, migrations and the database functions they create), rab-worker/src,
 * tools/ and rab-docker/ (init SQL, scripts). Tests are excluded. A new delete path must add a revision bump (a DELETE
 * trigger, with its own SQL review) before it may be allow-listed here.
 * Allow-listed since #555: the N1/N2 retention purge, whose A2 CTE is the revision bump this rule requires.
 */
const REPO = resolve(__dirname, '../../../../../..');
const ROOTS = ['packages/rab-server/src', 'packages/rab-worker/src', 'tools', 'packages/rab-docker'];
const SKIP_DIRS = new Set(['node_modules', '__tests__', 'dist', 'dist-cjs', 'dist-esm', '.nx', 'coverage']);
const EXTENSIONS = ['.ts', '.js', '.cjs', '.mjs', '.sql', '.sh'];
const isTestFile = (name: string) => /\.(spec|test)\.[cm]?[jt]s$/.test(name);

/**
 * `file` sites allowed to delete notifications directly. Each one is allowed only because it bumps
 * core.notification_inbox_revision in the same statement as its delete (checked in the next test). One entry: the
 * Phase D-1 N1/N2 purge (SQL-REVIEW §93.1 + §102 A2, owner H49).
 */
const ALLOWED_SITES = new Set<string>(['packages/rab-server/src/database/typeorm/core/retention-purge-sql.ts']);

function runtimeSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIRS.has(name)) runtimeSources(path, out);
    } else if (EXTENSIONS.some((ext) => name.endsWith(ext)) && !isTestFile(name)) {
      out.push(path);
    }
  }
  return out;
}

/** Block and line comments (TS and SQL) out, so prose about deletes never counts; `://` in URLs is kept. */
const stripComments = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/(^|\s)--(?:\s.*)?$/gm, '$1');

// `core.notification`, `"core"."notification"`, `notification` — never `notification_preference`, `_inbox_revision`, ...
const TABLE = String.raw`(?:"?core"?\s*\.\s*)?"?notification"?(?![\w$"])`;
const RAW_DELETE = new RegExp(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${TABLE}`, 'i');
const RAW_TRUNCATE = new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(?:[\w."]+\s*,\s*)*${TABLE}`, 'i');
const TABLE_LITERAL = String.raw`['"\`](?:core\.)?notification['"\`]`;

/** Why `source` deletes notifications ([] when it does not). The shapes are pinned by the detector self-test below. */
function notificationDeleteReasons(rawSource: string): string[] {
  const source = stripComments(rawSource);
  const reasons: string[] = [];
  if (RAW_DELETE.test(source)) reasons.push('raw DELETE FROM notification');
  if (RAW_TRUNCATE.test(source)) reasons.push('raw TRUNCATE notification');

  // A constant holding the table name, then `DELETE FROM ${NAME}` / `TRUNCATE ${NAME}`.
  for (const m of source.matchAll(/(?:const|let|var)\s+(\w+)\s*(?::\s*\w+\s*)?=\s*['"`](?:"?core"?\.)?"?notification"?['"`]/g)) {
    const name = m[1]!;
    if (new RegExp(String.raw`\b(?:DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?\$\{\s*${name}\s*\}`, 'i').test(source)) {
      reasons.push(`DELETE/TRUNCATE through the constant ${name}`);
    }
  }

  // TypeORM, by entity class (and any import alias of it) or by table name.
  const entities = ['Notification', ...[...source.matchAll(/\bNotification\s+as\s+(\w+)/g)].map((m) => m[1]!)];
  const target = String.raw`(?:${entities.join('|')}|${TABLE_LITERAL})`;
  if (new RegExp(String.raw`\.(?:delete|remove|softDelete|softRemove|clear)\s*\(\s*${target}\s*[,)]`).test(source)) {
    reasons.push('TypeORM delete/remove on the Notification entity');
  }
  if (new RegExp(String.raw`\.delete\s*\(\s*\)[\s\S]{0,300}?\.from\s*\(\s*${target}\s*[,)]`).test(source)) {
    reasons.push('query builder .delete().from(Notification)');
  }
  if (new RegExp(String.raw`createQueryBuilder\s*\(\s*${target}[\s\S]{0,300}?\.(?:delete|softDelete)\s*\(\s*\)`).test(source)) {
    reasons.push('query builder on Notification with .delete()');
  }
  const repository = new RegExp(String.raw`(?:getRepository|InjectRepository|withRepository)\s*\(\s*${target}\s*\)|Repository\s*<\s*(?:${entities.join('|')})\s*>`);
  if (repository.test(source) && /\.(?:delete|remove|softDelete|softRemove|clear)\s*\(/.test(source)) {
    reasons.push('a Notification repository in a file that calls delete/remove/clear');
  }
  return reasons;
}

describe('notification inbox revision: notifications are only deleted by the user-delete cascade, which removes the revision row', () => {
  it('no runtime source deletes from core.notification (raw SQL, TypeORM delete/remove, query builders, repositories)', () => {
    const files = ROOTS.filter((root) => existsSync(join(REPO, root))).flatMap((root) => runtimeSources(join(REPO, root)));
    const scanned = files.map((file) => relative(REPO, file).replace(/\\/g, '/'));
    // Not vacuous: the scan reaches the notification writers, the Worker and the migrations that create functions.
    expect(scanned).toEqual(
      expect.arrayContaining([
        'packages/rab-server/src/modules/notification/services/notification.service.ts',
        'packages/rab-server/src/database/typeorm/core/migrations/1786724385000-NotificationInboxRevision.ts',
        'packages/rab-server/src/database/typeorm/core/migrations/1786666300000-OfferBatchNotificationSchema.ts',
        'packages/rab-worker/src/queues/rab-push/push-send.processor.ts',
      ]),
    );
    expect(scanned.length).toBeGreaterThan(500);

    const offenders = files
      .map((file, i) => ({ file: scanned[i]!, reasons: notificationDeleteReasons(readFileSync(file, 'utf8')) }))
      .filter((hit) => hit.reasons.length > 0 && !ALLOWED_SITES.has(hit.file));
    expect(offenders).toEqual([]);
  });

  it('every allow-listed site bumps the inbox revision in the same statement as its delete (A2)', () => {
    expect([...ALLOWED_SITES]).toEqual(['packages/rab-server/src/database/typeorm/core/retention-purge-sql.ts']);
    for (const file of ALLOWED_SITES) {
      const source = stripComments(readFileSync(join(REPO, file), 'utf8'));
      expect(source).toMatch(
        // R-10 (§147): the delete takes its batch from the MATERIALIZED CTE; the A2 bump still follows it in the same statement.
        /WITH batch AS MATERIALIZED \([\s\S]*?\), d AS \(\s*DELETE FROM core\.notification o\s+USING batch b[\s\S]*?RETURNING o\.organisation_id, o\.user_id\s*\), bump AS \(\s*INSERT INTO core\.notification_inbox_revision AS r[\s\S]*?DO UPDATE SET revision = r\.revision \+ 1/,
      );
    }
  });

  it('interpolated deletes (`DELETE FROM ${t.x}`) only reach workspace business tables, and notification is not one', () => {
    expect(WORKSPACE_TABLES).not.toContain('notification');
  });

  it('the detector catches every delete shape it claims to (so a regex slip cannot make the scan vacuous)', () => {
    const caught = [
      `await m.query('DELETE FROM core.notification WHERE id = $1', [id]);`,
      'await m.query(`delete from "core"."notification" n where n.user_id = $1`);',
      `await m.query('DELETE FROM ONLY notification WHERE true');`,
      `await m.query('TRUNCATE core.audit_ship_pending, core.notification');`,
      `await m.query('TRUNCATE TABLE "core"."notification" CASCADE');`,
      "const T = 'core.notification';\nawait m.query(`DELETE FROM ${T} WHERE id = $1`);",
      'await manager.delete(Notification, { id });',
      'await manager.remove(Notification, rows);',
      `await manager.delete('notification', { userId });`,
      'await manager.createQueryBuilder().delete().from(Notification).where("user_id = :u", { u }).execute();',
      'await manager.createQueryBuilder(Notification, "n").delete().execute();',
      "import { Notification as N } from './n';\nawait manager.delete(N, { id });",
      'constructor(@InjectRepository(Notification) private readonly repo: Repository<Notification>) {}\nasync purge() { await this.repo.delete({ userId }); }',
    ];
    for (const source of caught) expect({ source, caught: notificationDeleteReasons(source).length > 0 }).toEqual({ source, caught: true });

    const ignored = [
      `await m.query('DELETE FROM core.notification_preference WHERE user_id = $1');`,
      `await m.query('DELETE FROM core.notification_inbox_revision WHERE user_id = $1');`,
      `await m.query('DELETE FROM core."user" WHERE id = $1');`,
      'await manager.delete(NotificationPreference, { userId });',
      'await manager.delete(User, { id: target.id });',
      '// DELETE FROM core.notification is never run\n/* TRUNCATE core.notification */',
      `await m.query('SELECT 1 FROM core.notification WHERE user_id = $1');`,
      'await manager.update(Notification, { id, userId }, { readAt: new Date() });',
    ];
    for (const source of ignored) expect({ source, caught: notificationDeleteReasons(source) }).toEqual({ source, caught: [] });
  });
});
