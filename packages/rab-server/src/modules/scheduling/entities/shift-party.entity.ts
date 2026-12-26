import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * A Venue Manager request's party / event title (core.shift_party, migration ShiftPartyAndStaffRole1786722410000). At most
 * one row per shift, insert-only. A `core` table on purpose, not a column on the workspace `shift` table — see
 * database/typeorm/core/shift-party-staff-role-sql.ts. Always schema-qualified (`schema: 'core'`), so it reads the same
 * with HWS on or off. No foreign key to `shift` (with HWS on the shift lives in the workspace schema): written only by
 * SchedulingService.submitRequest in the same transaction as its shift, read only joined to a live shift.
 */
@Entity({ name: 'shift_party', schema: 'core' })
export class ShiftParty {
  @PrimaryColumn({ name: 'shift_id', type: 'uuid' })
  shiftId!: string;

  @Column({ name: 'organisation_id', type: 'uuid' })
  organisationId!: string;

  @Column({ name: 'workspace_id', type: 'uuid' })
  workspaceId!: string;

  @Column({ name: 'party_name', type: 'varchar', length: 200 })
  partyName!: string;

  @Column({ name: 'created_by', type: 'uuid' })
  createdBy!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
