import 'reflect-metadata';
import { NotificationType } from '@rab/shared';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000, notificationTypeCheckValues } from '../../database/typeorm/core/report-export-sql';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';

/**
 * #340 review (HIGH): ReportExport1786723410000 rebuilt `notification_preference_notification_type_check` from a pre-Lane-D
 * list and silently dropped main's 'staff_document_expiring' (StaffDocumentSchema1786722300000), so the first user to
 * customise that preference got a 500 on the CHECK. These pin the contract after ALL migrations: the database CHECK allows
 * exactly the values @rab/shared's NotificationType declares (no value missing, none extra), and the real route accepts
 * every one of them.
 */
const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;

describeIfDb('notification preference types: database CHECK equals NotificationType (integration)', () => {
  let app: INestApplication;
  let owner: DataSource;
  let factory: TestIdentityFactory;
  const types = Object.values(NotificationType) as string[];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    owner = createAdminDataSource();
    await owner.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: moduleRef.get(DataSource),
      adminDataSource: owner,
      tenantContext: moduleRef.get(TenantContextService),
      passwordHashing: moduleRef.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
  });

  it('after all migrations the CHECK allows exactly Object.values(NotificationType)', async () => {
    const rows = (await owner.query(NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000)) as Array<{ def: string }>;
    expect(rows).toHaveLength(1);
    const allowed = notificationTypeCheckValues(rows[0]!.def);
    expect(allowed).not.toBeNull();
    expect(new Set(allowed).size).toBe(allowed!.length); // no duplicates
    expect([...allowed!].sort()).toEqual([...types].sort());
    // The two values the review named, explicitly.
    expect(allowed).toContain('staff_document_expiring');
    expect(allowed).toContain('report_export_ready');
    expect(allowed).toContain('payroll_record_rejected');
    expect(allowed).toContain('payroll_hours_rechecked');
  });

  it('PATCH /profile/notification-preferences returns 200 for every NotificationType value, and stores each one', async () => {
    const org = await factory.createOrganisation('notif-types');
    const manager = await factory.createInternalManager(org, { label: 'notif-types' });
    const token = await factory.login(manager);
    for (const notificationType of types) {
      const res = await request(app.getHttpServer())
        .patch('/rest/v1/profile/notification-preferences')
        .set('Authorization', `Bearer ${token}`)
        .send({ notificationType, inAppEnabled: false, emailEnabled: true });
      expect({ notificationType, status: res.status }).toEqual({ notificationType, status: 200 });
      expect(res.body).toEqual({ notificationType, inAppEnabled: false, emailEnabled: true });
    }
    const stored = (await owner.query(
      `SELECT notification_type FROM core.notification_preference WHERE user_id = $1 AND in_app_enabled = false AND email_enabled = true`,
      [manager.userId],
    )) as Array<{ notification_type: string }>;
    expect(stored.map((r) => r.notification_type).sort()).toEqual([...types].sort());
  });
});
