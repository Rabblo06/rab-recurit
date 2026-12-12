import { ConflictException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { User, UserNote } from '../entities';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { businessTables } from '../../../engine/core-modules/tenant/business-tables';
import { assertUsersOfOrganisationTx } from '../../../engine/core-modules/core-references/core-references';

export interface UserNoteItem {
  id: string;
  body: string;
  authorName: string | null;
  createdAt: Date;
}

/**
 * Shared by the Staff and Manager detail panels' "Note" tab — the caller
 * (`StaffService`/`ManagerService`) has already resolved and authorized the
 * subject profile before reaching here, so this trusts `subjectUserId` as
 * given and only adds the organisation-tenant boundary. Takes an
 * already-open, tenant-bound `EntityManager` so a note write lands in the
 * same transaction as whatever authorization check preceded it — same
 * convention `AuditService.record` uses.
 */
@Injectable()
export class UserNoteService {
  async list(manager: EntityManager, ctx: Pick<AuthContext, 'organisationId' | 'workspaceId'>, subjectUserId: string): Promise<UserNoteItem[]> {
    // Workspace-private (the workspace table's workspace_id is NOT NULL): filtered here too, not only by RLS — the
    // service-level layer (CLAUDE.md §5.2) must not depend on the policy alone. Part C4: the workspace form is the only
    // form (the legacy `core.user_note` copy without a workspace_id column is never read at runtime).
    const rows = await manager
      .createQueryBuilder(UserNote, 'n')
      .leftJoin(User, 'a', 'a.id = n.author_user_id')
      .where('n.organisation_id = :orgId', { orgId: ctx.organisationId })
      .andWhere('n.subject_user_id = :subjectUserId', { subjectUserId })
      .andWhere('n.workspace_id = :workspaceId', { workspaceId: ctx.workspaceId })
      .select(['n.id AS id', 'n.body AS body', 'n.created_at AS "createdAt"', 'a.first_name AS "authorFirstName"', 'a.last_name AS "authorLastName"'])
      .orderBy('n.created_at', 'DESC')
      .getRawMany<{ id: string; body: string; createdAt: Date; authorFirstName: string | null; authorLastName: string | null }>();

    return rows.map((r) => ({
      id: r.id,
      body: r.body,
      createdAt: r.createdAt,
      authorName: r.authorFirstName ? `${r.authorFirstName} ${r.authorLastName ?? ''}`.trim() : null,
    }));
  }

  async add(
    manager: EntityManager,
    ctx: Pick<AuthContext, 'organisationId' | 'userId' | 'workspaceId'>,
    subjectUserId: string,
    body: string,
  ): Promise<UserNoteItem> {
    // workspace_id comes only from the verified session context (never the request body, never the subject's own
    // profile) — the same rule every other workspace write follows. A workspace-less caller cannot write a note at all:
    // the physical table's workspace_id is NOT NULL, so this fails closed rather than attempting a write the database
    // would refuse anyway. (Part C4: the legacy core form without workspace_id is gone with the HWS off path.)
    if (!ctx.workspaceId) throw new ConflictException('A workspace is required to add a note.');
    // Part D 0a: user_note.subject_user_id no longer has a foreign key to core."user" in the workspace schema; the
    // subject (an id read from another row, never the actor) must be a user of the caller's organisation (404 otherwise).
    await assertUsersOfOrganisationTx(manager, ctx.organisationId ?? '', [subjectUserId]);
    const t = businessTables(manager);
    const id: string = (
      await manager.query<Array<{ id: string }>>(
        `INSERT INTO ${t.user_note} (organisation_id, workspace_id, subject_user_id, author_user_id, body) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [ctx.organisationId, ctx.workspaceId, subjectUserId, ctx.userId, body],
      )
    )[0]!.id;
    const author = await manager.findOne(User, { where: { id: ctx.userId } });
    return {
      id,
      body,
      createdAt: new Date(),
      authorName: author ? `${author.firstName} ${author.lastName}`.trim() : null,
    };
  }
}
