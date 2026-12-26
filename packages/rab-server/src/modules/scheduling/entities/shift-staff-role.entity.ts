import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/**
 * One requested person's own job role on a shift, when it DIFFERS from the shift's job role (core.shift_staff_role,
 * migration ShiftPartyAndStaffRole1786722410000). No row = the shift's role. The effective role of the person's request
 * row AND of their assignment is COALESCE(this.jobRoleId, shift.jobRoleId), everywhere. Never carries a rate: the
 * assignment's pay rate snapshot is resolved for the effective role and re-snapshotted at confirmation.
 * A `core` table on purpose (see database/typeorm/core/shift-party-staff-role-sql.ts); always schema-qualified.
 */
@Entity({ name: 'shift_staff_role', schema: 'core' })
export class ShiftStaffRole {
  @PrimaryColumn({ name: 'shift_id', type: 'uuid' })
  shiftId!: string;

  @PrimaryColumn({ name: 'staff_profile_id', type: 'uuid' })
  staffProfileId!: string;

  @Column({ name: 'organisation_id', type: 'uuid' })
  organisationId!: string;

  @Column({ name: 'workspace_id', type: 'uuid' })
  workspaceId!: string;

  @Column({ name: 'job_role_id', type: 'uuid' })
  jobRoleId!: string;

  @Column({ name: 'created_by', type: 'uuid' })
  createdBy!: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
