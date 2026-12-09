import { SmtpEncryptionType } from '@rab/shared';
import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from 'typeorm';

import { Organisation } from './organisation.entity';
import { User } from './user.entity';

/**
 * One row per organisation — Admin Panel → Config (SMTP override,
 * Maintenance Mode). Typed/validated columns rather than jsonb because the
 * SMTP values feed directly into nodemailer's transport options, where a
 * malformed value is a send-time failure, not a display bug.
 * No SMTP password is stored (Decision 105, 2026-12-09: the former
 * encrypted SMTP password column is dropped by
 * DropSmtpPasswordEncrypted1786723800000).
 */
@Entity({ name: 'platform_config', schema: 'core' })
export class PlatformConfig {
  @PrimaryColumn({ name: 'organisation_id' })
  organisationId!: string;

  @ManyToOne(() => Organisation, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organisation_id' })
  organisation?: Organisation;

  @Column({ name: 'smtp_host', nullable: true })
  smtpHost?: string;

  @Column({ name: 'smtp_port', type: 'integer', nullable: true })
  smtpPort?: number;

  @Column({ name: 'smtp_encryption', type: 'text', nullable: true })
  smtpEncryption?: SmtpEncryptionType;

  @Column({ name: 'smtp_username', nullable: true })
  smtpUsername?: string;

  @Column({ name: 'smtp_from_name', nullable: true })
  smtpFromName?: string;

  @Column({ name: 'smtp_from_email', nullable: true })
  smtpFromEmail?: string;

  @Column({ name: 'maintenance_mode_enabled', default: false })
  maintenanceModeEnabled!: boolean;

  @Column({ name: 'maintenance_mode_message', nullable: true })
  maintenanceModeMessage?: string;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'updated_by', nullable: true })
  updatedBy?: string;
}
