import './helpers/use-s3-env'; // FIRST: env is frozen when AppModule is imported
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { PermissionFlag } from '@rab/shared';

import sharp from 'sharp';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { FileKind } from '../../engine/core-modules/storage/file-kinds';
import { FileService } from '../../engine/core-modules/storage/file.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { Organisation } from '../../modules/identity/entities';
import { ShiftReport } from '../../modules/attendance/entities/shift-report.entity';
import { JobRole } from '../../modules/scheduling/entities/job-role.entity';
import { Shift } from '../../modules/scheduling/entities/shift.entity';
import { Venue } from '../../modules/venue/entities/venue.entity';
import { createAdminDataSource } from './helpers/admin-datasource';
import { S3_TEST } from './helpers/s3-env';
import { TestIdentity, TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { jpegHasGpsIfd, jpegWithGpsAndCamera, noisePng, pngWithMetadata, TEST_CAMERA_MAKE } from '../fixtures/image-fixtures';
import * as reencodeModule from '../../engine/core-modules/storage/image-reencode';

/**
 * FILE STORAGE — attack tests through the real API, real PostgreSQL RLS and a
 * real private S3 bucket (MinIO). Gated on RAB_TEST_S3=1.
 *
 * Actors: organisation A has two Internal Managers in DIFFERENT workspaces
 * (imA in WA, imA2 in WA2), a Venue Manager for venue V1 (vmA1), a Venue
 * Manager for an unrelated venue V2 (vmA2) and a Staff member. Organisation B
 * has its own manager.
 */
const describeIf = S3_TEST.enabled ? describe : describe.skip;

// A small, real, decodable PNG carrying an embedded colour profile (§6e: every image upload is decoded and re-encoded, so
// magic bytes alone are no longer enough, and the stored copy provably differs from the upload). Built in beforeAll.
let PNG: Buffer;
const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const AVATAR_LIMIT = 5 * 1024 * 1024;
const PDF = Buffer.from('%PDF-1.4\n% generated report evidence\n%%EOF\n');

describeIf('file storage — security, authorization and integrity (API + RLS + S3)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let adminDataSource: DataSource;
  let tenantContext: TenantContextService;
  let files: FileService;
  let factory: TestIdentityFactory;
  let sdk: S3Client;

  let orgA: Organisation;
  let orgB: Organisation;
  let imA: TestIdentity;
  let imA2: TestIdentity;
  let imB: TestIdentity;
  let vmA1: TestIdentity;
  let vmA2: TestIdentity;
  let staffA: TestIdentity;
  const token: Record<string, string> = {};

  let reportId: string;
  let reportFileId: string;
  let reportObjectKey: string;

  const http = () => request(app.getHttpServer());
  const get = (t: string, path: string) => http().get(`/rest/v1${path}`).set('Authorization', `Bearer ${t}`).redirects(0);
  const post = (t: string, path: string, body?: object) => http().post(`/rest/v1${path}`).set('Authorization', `Bearer ${t}`).send(body ?? {});
  const ctxOf = (i: TestIdentity, org: Organisation) => ({ organisationId: org.id, workspaceId: i.workspaceId, userId: i.userId, role: '' });

  /** Owner-connection read of a file row (the owner is subject to forced RLS, so bracket it exactly as the worker's discovery does). */
  const ownerSql = <T>(sql: string, params: unknown[] = []): Promise<T> =>
    adminDataSource.transaction(async (m) => {
      await m.query(`ALTER TABLE core.stored_file DISABLE ROW LEVEL SECURITY`);
      try {
        return (await m.query(sql, params)) as T;
      } finally {
        await m.query(`ALTER TABLE core.stored_file ENABLE ROW LEVEL SECURITY`);
      }
    });
  const fileRow = (id: string) => ownerSql<Array<Record<string, any>>>(`SELECT * FROM core.stored_file WHERE id = $1`, [id]);
  const auditActions = (org: Organisation, im: TestIdentity, action: string, entityId: string) =>
    tenantContext.runInTenantContext(ctxOf(im, org), (m) => m.query(`SELECT actor_user_id FROM core.audit_log WHERE organisation_id = $1 AND action = $2 AND entity_id = $3`, [org.id, action, entityId]));

  /** The object bytes stored for a file row, read straight from the bucket (not through the API under test). */
  const storedObject = async (objectKey: string): Promise<Buffer> => {
    const object = await sdk.send(new GetObjectCommand({ Bucket: S3_TEST.bucket, Key: objectKey }));
    return Buffer.from(await object.Body!.transformToByteArray());
  };

  beforeAll(async () => {
    PNG = await pngWithMetadata();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    await app.init();
    dataSource = moduleRef.get(DataSource);
    tenantContext = moduleRef.get(TenantContextService);
    files = moduleRef.get(FileService);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({ app, dataSource, adminDataSource, tenantContext, passwordHashing: moduleRef.get(PasswordHashingService) });
    sdk = new S3Client({ region: S3_TEST.region, endpoint: S3_TEST.endpoint, forcePathStyle: true, credentials: { accessKeyId: S3_TEST.accessKeyId, secretAccessKey: S3_TEST.secretAccessKey } });

    orgA = await factory.createOrganisation('fsA');
    orgB = await factory.createOrganisation('fsB');
    imA = await factory.createInternalManager(orgA);
    imA2 = await factory.createInternalManager(orgA); // same organisation, DIFFERENT workspace
    imB = await factory.createInternalManager(orgB);
    const venues = await tenantContext.runInTenantContext(ctxOf(imA, orgA), async (m) => {
      const v1 = await m.save(Venue, { organisationId: orgA.id, name: 'V1', createdBy: imA.userId, workspaceId: imA.workspaceId! });
      const v2 = await m.save(Venue, { organisationId: orgA.id, name: 'V2', createdBy: imA.userId, workspaceId: imA.workspaceId! });
      return { v1, v2 };
    });
    vmA1 = await factory.createVenueManager(orgA, { owner: imA, venueIds: [venues.v1.id] });
    vmA2 = await factory.createVenueManager(orgA, { owner: imA, venueIds: [venues.v2.id] });
    staffA = await factory.createStaff(orgA, { owner: imA });
    for (const [name, identity] of Object.entries({ imA, imA2, imB, vmA1, vmA2, staffA })) token[name] = await factory.login(identity);

    // A shift at V1 with its report, and a stored roster PDF attached to that report (as the worker does).
    reportId = await tenantContext.runInTenantContext(ctxOf(imA, orgA), async (m) => {
      const jobRole = await m.save(JobRole, { organisationId: orgA.id, name: 'Role', defaultRatePence: 1500, createdBy: imA.userId, workspaceId: imA.workspaceId! });
      const shift = await m.save(Shift, {
        organisationId: orgA.id,
        venueId: venues.v1.id,
        jobRoleId: jobRole.id,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 9 * 3600_000),
        breakMinutes: 30,
        requiredCount: 1,
        payRatePence: 1500,
        status: 'open',
        createdBy: imA.userId,
        workspaceId: imA.workspaceId!,
      });
      const report = await m.save(ShiftReport, { organisationId: orgA.id, workspaceId: imA.workspaceId!, shiftId: shift.id, status: 'ready' });
      const stored = await files.store(m, {
        kind: FileKind.SHIFT_ROSTER_PDF,
        organisationId: orgA.id,
        workspaceId: imA.workspaceId!,
        resourceType: 'shift_report',
        resourceId: report.id,
        buffer: PDF,
        filename: 'shift-roster.pdf',
      });
      reportFileId = stored.id;
      reportObjectKey = stored.objectKey;
      await m.query(`UPDATE core.shift_report SET pre_shift_file_id = $1 WHERE id = $2`, [stored.id, report.id]);
      return report.id;
    });
  }, 120_000);

  it('batch previews use real verified images, preserve tenant/workspace boundaries and exclude report files', async () => {
    const image = await tenantContext.runInTenantContext(ctxOf(imA, orgA), m => files.store(m, {
      kind: FileKind.PROFILE_IMAGE, organisationId: orgA.id, workspaceId: imA.workspaceId!,
      resourceType: 'user', resourceId: staffA.userId, buffer: PNG, filename: 'avatar.png', createdBy: staffA.userId,
    }));
    const own = await post(token.imA!, '/files/previews', {fileIds:[image.id, reportFileId, randomUUID()]}).expect(201);
    // §6e: the preview is the STORED re-encoded copy (its own hash), never the uploaded bytes.
    const stored = await storedObject(image.objectKey);
    expect(sha256Of(stored)).toBe(image.sha256);
    expect(stored.equals(PNG)).toBe(false);
    expect(own.body.previews).toEqual({[image.id]:`data:image/png;base64,${stored.toString('base64')}`});
    expect(own.headers['cache-control']).toBe('no-store');
    for (const who of ['imA2','imB']) {
      const denied=await post(token[who]!, '/files/previews', {fileIds:[image.id]}).expect(201);
      expect(denied.body.previews).toEqual({});
    }
    await http().post('/rest/v1/files/previews').send({fileIds:[image.id]}).expect(401);
    await post(token.imA!, '/files/previews', {fileIds:Array.from({length:33},()=>randomUUID())}).expect(400);
    await post(token.imA!, '/files/previews', {fileIds:[image.id],workspaceId:imA2.workspaceId}).expect(400);
  });

  afterAll(async () => {
    await app.close();
    await adminDataSource.destroy();
  });

  // ------------------------------------------------------------------------------------------------
  // PERF-02 — bounded preview responses. The existing test above already
  // covers: one valid preview, tenant/workspace/org isolation (denied ->
  // `{}`, never a 403 disclosure), unauthenticated (401), and the item-count
  // cap's upper boundary (33 -> 400). These add the genuinely NEW behavior
  // this phase introduces: the per-item byte threshold actually being small
  // (200 KiB, not 2 MiB), the aggregate budget across a batch, deleted/
  // missing-object safety, and proof that nothing is persisted as a side
  // effect of calling this endpoint repeatedly.
  describe('PERF-02 — bounded preview responses', () => {
    async function storeImage(sizeBytes: number, label: string) {
      // A real, decodable PNG of random (incompressible) pixels whose STORED (re-encoded, §6e) size is close to the target:
      // about 3 bytes per pixel. `readVerified`'s SHA-256 check operates on whatever bytes are actually stored, so this is
      // a genuine stored object, not a mocked one. The stored size is asserted to stay near the target, so the size
      // thresholds below still test what they say they test.
      const side = Math.max(1, Math.ceil(Math.sqrt(sizeBytes / 3)));
      const buffer = await noisePng(side, side);
      const stored = await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) =>
        files.store(m, {
          kind: FileKind.PROFILE_IMAGE, organisationId: orgA.id, workspaceId: imA.workspaceId!,
          resourceType: 'user', resourceId: staffA.userId, buffer, filename: `${label}.png`, createdBy: staffA.userId,
        }),
      );
      expect(Math.abs(stored.sizeBytes - sizeBytes)).toBeLessThan(sizeBytes * 0.05 + 1024);
      return stored;
    }

    it('2: multiple valid previews in one batch all come back correctly, each independently verified', async () => {
      const [a, b, c] = await Promise.all([storeImage(1024, 'multi-a'), storeImage(2048, 'multi-b'), storeImage(4096, 'multi-c')]);
      const res = await post(token.imA!, '/files/previews', { fileIds: [a.id, b.id, c.id] }).expect(201);
      expect(Object.keys(res.body.previews).sort()).toEqual([a.id, b.id, c.id].sort());
    });

    it('3: exactly the maximum item count (32) is accepted, not rejected off-by-one', async () => {
      const images = await Promise.all(Array.from({ length: 32 }, (_, i) => storeImage(512, `cap32-${i}`)));
      const res = await post(token.imA!, '/files/previews', { fileIds: images.map((i) => i.id) }).expect(201);
      expect(Object.keys(res.body.previews)).toHaveLength(32);
    });

    it('6/7: an image over the new 200 KiB per-item threshold is excluded — its full bytes never appear anywhere in the response', async () => {
      const big = await storeImage(250 * 1024, 'over-per-item'); // under the 2 MiB avatar upload cap, over the new 200 KiB preview cap
      const res = await post(token.imA!, '/files/previews', { fileIds: [big.id] }).expect(201);
      expect(res.body.previews[big.id]).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain(big.id); // not present under any key, not even an error entry naming it
    });

    it('5/14: the aggregate byte budget is respected — later items in a batch are dropped once the running total would exceed 2 MiB, never scaling unbounded with item count', async () => {
      // (§6e: each stored copy is asserted by storeImage to be within 5 % + 1 KiB of 190 KiB, so every one is under the
      // 200 KiB per-item cap and twelve of them are over the 2 MiB aggregate.)
      // 12 x 190 KiB = 2,280 KiB raw, comfortably over the 2 MiB (2,048 KiB)
      // aggregate budget while each item individually stays under the
      // 200 KiB per-item cap... wait: 190 KiB > 200KiB is false, 190KiB is
      // under it, so every item individually qualifies — only the AGGREGATE
      // cap can be what excludes the later ones.
      const images = await Promise.all(Array.from({ length: 12 }, (_, i) => storeImage(190 * 1024, `agg-${i}`)));
      const res = await post(token.imA!, '/files/previews', { fileIds: images.map((i) => i.id) }).expect(201);
      const includedCount = Object.keys(res.body.previews).length;
      // floor(2048 / 190) = 10 whole items fit under the 2 MiB raw budget.
      expect(includedCount).toBeLessThan(12);
      expect(includedCount).toBeGreaterThan(0);
      // Decode and sum the actual raw bytes represented — the real
      // aggregate must never exceed the configured 2 MiB budget.
      let totalRawBytes = 0;
      for (const dataUri of Object.values(res.body.previews) as string[]) {
        const base64 = dataUri.split(',')[1]!;
        totalRawBytes += Buffer.from(base64, 'base64').length;
      }
      expect(totalRawBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
    });

    it('11: a deleted (tombstoned) StoredFile is excluded from previews, not a stale/dangling entry', async () => {
      const image = await storeImage(1024, 'to-delete');
      await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) => m.query(`UPDATE core.stored_file SET status = 'DELETED' WHERE id = $1`, [image.id]));
      const res = await post(token.imA!, '/files/previews', { fileIds: [image.id] }).expect(201);
      expect(res.body.previews[image.id]).toBeUndefined();
    });

    it('12/13: a StoredFile row whose underlying object is missing from storage is handled safely — omitted from the response, no 500, no crash', async () => {
      const image = await storeImage(1024, 'missing-object');
      const row = (await fileRow(image.id))[0]!;
      await sdk.send(new DeleteObjectCommand({ Bucket: S3_TEST.bucket, Key: row.object_key }));
      const res = await post(token.imA!, '/files/previews', { fileIds: [image.id] }).expect(201);
      expect(res.body.previews[image.id]).toBeUndefined();
      expect(res.status).toBe(201); // the batch as a whole still succeeds — one missing object never fails the request
    });

    it('15: repeated calls for the same files create no new stored_file rows — no unbounded duplicate preview objects accumulate', async () => {
      const image = await storeImage(1024, 'repeat-access');
      const countBefore = (await ownerSql<Array<{ count: string }>>(`SELECT count(*)::int AS count FROM core.stored_file`))[0]!.count;
      for (let i = 0; i < 5; i++) {
        // eslint-disable-next-line no-await-in-loop
        await post(token.imA!, '/files/previews', { fileIds: [image.id] }).expect(201);
      }
      const countAfter = (await ownerSql<Array<{ count: string }>>(`SELECT count(*)::int AS count FROM core.stored_file`))[0]!.count;
      expect(countAfter).toBe(countBefore); // no new rows — this endpoint never persists a preview/thumbnail variant
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('report PDF download: authorization matrix', () => {
    it('Internal Manager (owner workspace): 302 to a short-lived presigned URL that serves EXACTLY the stored bytes as an attachment', async () => {
      const res = await get(token.imA!, `/files/${reportFileId}/download`);
      expect(res.status).toBe(302);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      const url = new URL(res.headers.location!);
      expect(url.searchParams.get('X-Amz-Signature')).toBeTruthy();
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300); // short-lived
      expect(res.headers.location).not.toContain('accessKey'); // no long-lived secret in the URL

      const object = await fetch(res.headers.location!);
      expect(object.status).toBe(200);
      expect(object.headers.get('content-disposition')).toMatch(/^attachment; filename="shift-roster\.pdf"/);
      expect(Buffer.from(await object.arrayBuffer()).equals(PDF)).toBe(true);
    });

    it('a signed URL is NEVER stored: the metadata row has no URL and the key is an opaque server-generated path', async () => {
      const [row] = await fileRow(reportFileId);
      expect(Object.keys(row).filter((k) => /url|signature|token/i.test(k))).toEqual([]);
      expect(row.object_key).toMatch(new RegExp(`^test/organisations/${orgA.id}/workspaces/${imA.workspaceId}/reports/[0-9a-f-]{36}/[0-9a-f-]{36}\\.pdf$`));
      expect(row.object_key).not.toMatch(/shift-roster|@|\.\./); // no filename, email or traversal in a key
      expect(row.sha256).toBe(createHash('sha256').update(PDF).digest('hex'));
    });

    it('a Venue Manager of the report\'s venue: allowed', async () => {
      expect((await get(token.vmA1!, `/files/${reportFileId}/download`)).status).toBe(302);
    });

    it.each([
      ['a Venue Manager of an UNRELATED venue in the same workspace', 'vmA2'],
      ['a Staff member of the same workspace', 'staffA'],
      ['an Internal Manager of a DIFFERENT workspace in the same organisation', 'imA2'],
      ['a manager of ANOTHER organisation', 'imB'],
    ])('%s: 404, indistinguishable from "does not exist"', async (_label, who) => {
      const denied = await get(token[who]!, `/files/${reportFileId}/download`);
      const missing = await get(token[who]!, `/files/${randomUUID()}/download`);
      expect(denied.status).toBe(404);
      expect(denied.body).toEqual(missing.body); // no oracle
      const proxy = await get(token[who]!, `/files/${reportFileId}`);
      expect(proxy.status).toBe(404);
    });

    it('unauthenticated: 401', async () => {
      expect((await http().get(`/rest/v1/files/${reportFileId}/download`)).status).toBe(401);
    });

    it('the Staff denial is AUDITED (the row was visible to RLS, the per-kind policy refused it)', async () => {
      await get(token.staffA!, `/files/${reportFileId}/download`);
      expect((await auditActions(orgA, imA, 'file.access_denied', reportFileId)).length).toBeGreaterThan(0);
    });

    it('a successful download is audited as authorized (evidence access trail)', async () => {
      await get(token.imA!, `/files/${reportFileId}/download`);
      expect((await auditActions(orgA, imA, 'file.download_authorized', reportFileId)).length).toBeGreaterThan(0);
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('the client can never name an object', () => {
    it('a raw object key in the path reaches no handler (404), encoded or not', async () => {
      const raw = await http().get(`/rest/v1/files/${reportObjectKey}`).set('Authorization', `Bearer ${token.imA!}`);
      expect(raw.status).toBe(404);
      const encoded = await get(token.imA!, `/files/${encodeURIComponent(reportObjectKey)}`);
      expect(encoded.status).toBe(404);
    });

    it('legacy-style keys and traversal are 404', async () => {
      for (const path of [`/files/org/${orgA.id}/reports/x/final-timesheet.pdf`, `/files/..%2F..%2Fetc%2Fpasswd`, `/files/%2e%2e/%2e%2e/secret`]) {
        expect((await get(token.imA!, path)).status).toBe(404);
      }
    });

    it('a guessed uuid, a nil uuid and garbage are 404', async () => {
      for (const id of [randomUUID(), '00000000-0000-0000-0000-000000000000', 'not-a-uuid', '1', '{}']) {
        expect((await get(token.imA!, `/files/${encodeURIComponent(id)}/download`)).status).toBe(404);
      }
    });

    it('bucket / objectKey / organisationId query parameters are ignored — access is still decided by the file id', async () => {
      const res = await get(token.imB!, `/files/${reportFileId}/download?bucket=${S3_TEST.bucket}&objectKey=${encodeURIComponent(reportObjectKey)}&organisationId=${orgA.id}`);
      expect(res.status).toBe(404);
    });

    it('upload-intent rejects any attempt to steer the key, bucket, tenant or owner (400, never a silent override)', async () => {
      const base = { kind: 'PROFILE_IMAGE', filename: 'a.png', sizeBytes: PNG.length, contentType: 'image/png' };
      for (const extra of [{ objectKey: 'x' }, { key: 'x' }, { bucket: 'other' }, { organisationId: orgB.id }, { workspaceId: imA2.workspaceId }, { resourceId: imB.userId }, { status: 'AVAILABLE' }]) {
        expect((await post(token.staffA!, '/files/upload-intent', { ...base, ...extra })).status).toBe(400);
      }
    });

    it('a client cannot ask to upload generated-evidence kinds', async () => {
      for (const kind of ['SHIFT_ROSTER_PDF', 'FINAL_TIMESHEET_PDF', 'ORGANISATION_LOGO', 'bogus']) {
        expect((await post(token.imA!, '/files/upload-intent', { kind, filename: 'a.pdf', sizeBytes: 100, contentType: 'application/pdf' })).status).toBe(400);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('RLS on file metadata', () => {
    it('no tenant context: zero rows (a query with nothing bound never sees a file)', async () => {
      const rows = await dataSource.query(`SELECT id FROM core.stored_file`);
      expect(rows).toEqual([]);
    });

    it('organisation B sees none of organisation A\'s files; A sees none of B\'s', async () => {
      const bFile = await tenantContext.runInTenantContext(ctxOf(imB, orgB), (m) =>
        files.store(m, { kind: FileKind.ORGANISATION_LOGO, organisationId: orgB.id, workspaceId: null, resourceType: 'organisation', resourceId: orgB.id, buffer: PNG }),
      );
      const seenByB = await tenantContext.runInTenantContext(ctxOf(imB, orgB), (m) => m.query(`SELECT id, organisation_id FROM core.stored_file`));
      expect(seenByB.every((r: { organisation_id: string }) => r.organisation_id === orgB.id)).toBe(true);
      expect(seenByB.map((r: { id: string }) => r.id)).not.toContain(reportFileId);
      const seenByA = await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) => m.query(`SELECT id FROM core.stored_file`));
      expect(seenByA.map((r: { id: string }) => r.id)).not.toContain(bFile.id);
    });

    it('same organisation, different workspace: the report file is invisible at the database layer, not just refused by the API', async () => {
      const seen = await tenantContext.runInTenantContext(ctxOf(imA2, orgA), (m) => m.query(`SELECT id FROM core.stored_file WHERE id = $1`, [reportFileId]));
      expect(seen).toEqual([]);
    });

    it('rab_app cannot DELETE file metadata (evidence is tombstoned, never removed by the application role)', async () => {
      await expect(tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) => m.query(`DELETE FROM core.stored_file WHERE id = $1`, [reportFileId]))).rejects.toThrow(/permission denied/i);
    });

    it('WITH CHECK: a caller cannot insert a file into another organisation', async () => {
      await expect(
        tenantContext.runInTenantContext(ctxOf(imB, orgB), (m) =>
          m.query(
            `INSERT INTO core.stored_file (organisation_id, kind, resource_type, resource_id, storage_driver, bucket, object_key, original_filename, mime_type, size_bytes, sha256, status)
             VALUES ($1, 'ORGANISATION_LOGO', 'organisation', $1, 'S3', 'b', $2, 'x.png', 'image/png', 10, $3, 'AVAILABLE')`,
            [orgA.id, `test/${randomUUID()}`, 'a'.repeat(64)],
          ),
        ),
      ).rejects.toThrow(/row-level security/i);
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('API-mediated upload validation (avatars)', () => {
    const upload = (t: string, buffer: Buffer, filename: string, contentType = 'image/png') =>
      http().post('/rest/v1/profile/avatar').set('Authorization', `Bearer ${t}`).attach('file', buffer, { filename, contentType });

    it('a real PNG is stored; the profile exposes an opaque FILE ID (never an object key) and the bytes are served with hardened headers', async () => {
      const res = await upload(token.staffA!, PNG, 'me.png');
      expect(res.status).toBe(201);
      const handle = res.body.avatarKey as string;
      expect(handle).toMatch(/^[0-9a-f-]{36}$/);
      expect(handle).not.toContain('/');

      const served = await get(token.staffA!, `/files/${handle}`).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(served.status).toBe(200);
      expect(served.headers['content-type']).toBe('image/png');
      expect(served.headers['x-content-type-options']).toBe('nosniff');
      expect(served.headers['content-security-policy']).toContain("default-src 'none'");
      expect(served.headers['content-disposition']).toMatch(/^inline;/);
      // §6e (was: the served bytes equal the upload): the served bytes are exactly the STORED re-encoded copy (the row's own
      // hash and size), differ from the upload, and carry none of its metadata (the embedded colour profile is gone).
      const [row] = await fileRow(handle);
      const body = served.body as Buffer;
      expect(sha256Of(body)).toBe(row.sha256);
      expect(body.length).toBe(Number(row.size_bytes));
      expect(body.equals(PNG)).toBe(false);
      expect((await sharp(PNG).metadata()).hasProfile).toBe(true);
      expect((await sharp(body).metadata()).hasProfile).toBe(false);
    });

    it('§6e: a phone photo\'s GPS location and camera details are stripped before storing; the stored object is the clean copy', async () => {
      const photo = await jpegWithGpsAndCamera();
      expect(jpegHasGpsIfd(photo)).toBe(true);
      const res = await upload(token.staffA!, photo, 'holiday.jpg', 'image/jpeg');
      expect(res.status).toBe(201);
      const [row] = await fileRow(res.body.avatarKey);
      const stored = await storedObject(row.object_key);
      expect(jpegHasGpsIfd(stored)).toBe(false);
      expect(stored.includes(Buffer.from(TEST_CAMERA_MAKE))).toBe(false);
      expect((await sharp(stored).metadata()).exif).toBeUndefined();
      expect(row.sha256).toBe(sha256Of(stored));
      expect(Number(row.size_bytes)).toBe(stored.length);
      expect(row.mime_type).toBe('image/jpeg');
    });

    it('§6e: SVG and a renamed shell script are refused (400), whatever name and Content-Type they arrive with', async () => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
      expect((await upload(token.staffA!, svg, 'avatar.png', 'image/png')).status).toBe(400);
      expect((await upload(token.staffA!, svg, 'avatar.svg', 'image/svg+xml')).status).toBe(400);
      expect((await upload(token.staffA!, Buffer.from('#!/bin/sh\necho pwned\n'), 'avatar.jpg', 'image/jpeg')).status).toBe(400);
    });

    it('§6e: an image over 8000 px on a side is refused (400)', async () => {
      const wide = await sharp({ create: { width: 8001, height: 1, channels: 3, background: '#000' } }).png().toBuffer();
      expect((await upload(token.staffA!, wide, 'wide.png')).status).toBe(400);
    });

    it('an avatar is not visible across workspaces or organisations (404)', async () => {
      const own = await upload(token.imA!, PNG, 'imA.png');
      const handle = own.body.avatarKey as string;
      expect((await get(token.imA!, `/files/${handle}`)).status).toBe(200);
      expect((await get(token.imA2!, `/files/${handle}`)).status).toBe(404); // same org, other workspace
      expect((await get(token.imB!, `/files/${handle}`)).status).toBe(404); // other org
    });

    it('content is decided by the BYTES: HTML disguised as a PNG (right name, right Content-Type) is refused', async () => {
      const res = await upload(token.staffA!, Buffer.from('<html><script>alert(1)</script></html>'), 'avatar.png', 'image/png');
      expect(res.status).toBe(400);
    });

    it('an empty file and a file over the limit are refused', async () => {
      expect((await upload(token.staffA!, Buffer.alloc(0), 'a.png')).status).toBe(400);
      expect([400, 413]).toContain((await upload(token.staffA!, Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]), 'big.png')).status);
      // §6e: profile pictures are capped at 5 MB (was 10 MB): 6 MB is now refused too.
      expect([400, 413]).toContain((await upload(token.staffA!, Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), 'six-mb.png')).status);
    });

    it('a hostile filename is neutralised: no traversal, no CR/LF header injection, display metadata only', async () => {
      const hostile = '../../etc/passwd\r\nX-Injected: yes‮gnp.png';
      const res = await upload(token.imA!, PNG, hostile);
      expect(res.status).toBe(201);
      const [row] = await fileRow(res.body.avatarKey);
      expect(row.original_filename).not.toMatch(/[\r\n\\/]|\.\./);
      expect(row.original_filename).not.toContain('‮');
      expect(row.object_key).not.toContain('passwd'); // the name never reaches the key
      const served = await get(token.imA!, `/files/${res.body.avatarKey}`);
      expect(served.headers['content-disposition']).not.toMatch(/[\r\n]/);
      expect(served.headers['x-injected']).toBeUndefined();
    });

    it('replacing an avatar tombstones the old file: the old id stops resolving, the row is kept as DELETED', async () => {
      const first = await upload(token.staffA!, PNG, 'one.png');
      const old = first.body.avatarKey as string;
      await upload(token.staffA!, Buffer.concat([PNG, Buffer.from('v2')]), 'two.png');
      expect((await get(token.staffA!, `/files/${old}`)).status).toBe(404);
      expect((await fileRow(old))[0].status).toBe('DELETED');
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('presigned direct upload', () => {
    const intent = (t: string, body: object = {}) => post(t, '/files/upload-intent', { kind: 'PROFILE_IMAGE', filename: 'direct.png', sizeBytes: PNG.length, contentType: 'image/png', ...body });

    it('happy path: server-generated key -> PUT to S3 -> server verifies -> AVAILABLE -> becomes the avatar', async () => {
      const res = await intent(token.vmA1!);
      expect(res.status).toBe(201);
      const [pending] = await fileRow(res.body.fileId);
      expect(pending.status).toBe('PENDING');
      expect(pending.sha256).toBeNull();
      expect(pending.object_key).toContain(`/organisations/${orgA.id}/`);
      expect(pending.object_key).not.toContain('direct.png');
      expect(pending.created_by).toBe(vmA1.userId);

      const put = await fetch(res.body.uploadUrl, { method: 'PUT', body: PNG, headers: res.body.headers });
      expect(put.status).toBe(200);
      // Not downloadable while PENDING, even by its owner.
      expect((await get(token.vmA1!, `/files/${res.body.fileId}`)).status).toBe(404);

      const done = await post(token.vmA1!, `/files/${res.body.fileId}/complete`);
      expect(done.status).toBe(201);
      expect(done.body.status).toBe('AVAILABLE');
      const [available] = await fileRow(res.body.fileId);
      // §6e (was: sha256 = hash of the uploaded bytes): the row now points at a NEW server key holding the re-encoded copy,
      // with that copy's own hash and size; the raw uploaded object is deleted.
      expect(available.object_key).not.toBe(pending.object_key);
      expect(available.object_key).toContain(`/organisations/${orgA.id}/`);
      const clean = await storedObject(available.object_key);
      expect(available.sha256).toBe(sha256Of(clean));
      expect(Number(available.size_bytes)).toBe(clean.length);
      expect(available.sha256).not.toBe(sha256Of(PNG));
      expect((await sharp(clean).metadata()).hasProfile).toBe(false);
      expect(await files['driverFactory'].getDriver().head(pending.object_key)).toBeNull();

      // A replayed presigned PUT (the URL is still inside its TTL) lands on the abandoned raw key only: the stored copy and
      // what the API serves are unchanged.
      expect((await fetch(res.body.uploadUrl, { method: 'PUT', body: PNG, headers: res.body.headers })).status).toBe(200);
      const [afterReplay] = await fileRow(res.body.fileId);
      expect(afterReplay.object_key).toBe(available.object_key);
      expect(sha256Of(await storedObject(available.object_key))).toBe(available.sha256);

      const profile = await get(token.vmA1!, '/profile');
      expect(profile.body.avatarKey).toBe(res.body.fileId);
      expect((await get(token.vmA1!, `/files/${res.body.fileId}`)).status).toBe(200);
    });

    it('the URL only accepts the declared size and type (S3 enforces it, the server never had to see the bytes)', async () => {
      const res = await intent(token.vmA2!);
      const wrongType = await fetch(res.body.uploadUrl, { method: 'PUT', body: PNG, headers: { ...res.body.headers, 'Content-Type': 'text/html' } });
      expect(wrongType.status).toBe(403);
      const wrongSize = await fetch(res.body.uploadUrl, { method: 'PUT', body: Buffer.concat([PNG, Buffer.from('extra')]), headers: res.body.headers });
      expect(wrongSize.status).toBeGreaterThanOrEqual(400);
    });

    it('"complete" without an upload, and "complete" by anyone but the creator, fail', async () => {
      const res = await intent(token.staffA!);
      expect((await post(token.staffA!, `/files/${res.body.fileId}/complete`)).status).toBe(400); // nothing uploaded yet
      expect((await post(token.imA!, `/files/${res.body.fileId}/complete`)).status).toBe(404); // not the creator
      expect((await post(token.imB!, `/files/${res.body.fileId}/complete`)).status).toBe(404); // other organisation
    });

    it('the client\'s word is worthless: right size and content type but the WRONG BYTES -> refused, marked FAILED, object removed', async () => {
      const res = await intent(token.imA2!, { sizeBytes: 40 });
      const lie = Buffer.from('<html>not an image, exactly 40 bytes!!!</html>'.slice(0, 40).padEnd(40, '.'));
      expect(lie.length).toBe(40);
      expect((await fetch(res.body.uploadUrl, { method: 'PUT', body: lie, headers: res.body.headers })).status).toBe(200);
      expect((await post(token.imA2!, `/files/${res.body.fileId}/complete`)).status).toBe(400);
      const [row] = await fileRow(res.body.fileId);
      expect(row.status).toBe('FAILED');
      expect(await files['driverFactory'].getDriver().head(row.object_key)).toBeNull();
    });

    it('abuse control: a user cannot stockpile abandoned upload intents (429 after the cap)', async () => {
      const results: number[] = [];
      for (let i = 0; i < 7; i++) results.push((await intent(token.imB!)).status);
      expect(results.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
      expect(results.slice(5)).toEqual([429, 429]);
    });

    it('size and type validation: zero, oversize and non-image declarations are 400', async () => {
      expect((await intent(token.staffA!, { sizeBytes: 0 })).status).toBe(400);
      expect((await intent(token.staffA!, { sizeBytes: 11 * 1024 * 1024 })).status).toBe(400);
      // §6e: the PROFILE_IMAGE cap is now 5 MB (was 10 MB).
      expect((await intent(token.staffA!, { sizeBytes: 5 * 1024 * 1024 + 1 })).status).toBe(400);
      expect((await intent(token.staffA!, { contentType: 'text/html' })).status).toBe(400);
      expect((await intent(token.staffA!, { contentType: 'application/pdf' })).status).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------------
  describe('§6e the image re-encode holds no DB connection or row lock (security review HIGH-1)', () => {
    // Every transaction in the app goes through DataSource.transaction (TenantContextService). Wrapping it marks the async
    // chain inside a transaction; the re-encode records whether it ran inside one. Background work in the app cannot make
    // this flaky: AsyncLocalStorage follows only the request's own async chain.
    const inTransaction = new AsyncLocalStorage<true>();
    let reencodes: boolean[];
    let owners: Array<string | undefined>;
    let duringReencode: (() => Promise<void>) | null;
    let transactions: number;
    const avatar = (t: string, path: string, buffer: Buffer) =>
      http().post(`/rest/v1${path}`).set('Authorization', `Bearer ${t}`).attach('file', buffer, { filename: 'photo.png', contentType: 'image/png' });

    beforeEach(() => {
      reencodes = [];
      owners = [];
      duringReencode = null;
      transactions = 0;
      const realTransaction = dataSource.transaction.bind(dataSource) as (...args: unknown[]) => Promise<unknown>;
      jest.spyOn(dataSource, 'transaction').mockImplementation(((...args: unknown[]) => {
        transactions += 1;
        const work = args[args.length - 1] as (manager: unknown) => Promise<unknown>;
        return realTransaction(...args.slice(0, -1), (manager: unknown) => inTransaction.run(true, () => work(manager)));
      }) as never);
      const realReencode = reencodeModule.reencodeImage;
      jest.spyOn(reencodeModule, 'reencodeImage').mockImplementation(async (input, mimeType, options) => {
        reencodes.push(inTransaction.getStore() === true);
        owners.push(options?.ownerKey);
        const hook = duringReencode;
        duringReencode = null;
        if (hook) await hook(); // runs between the service's pre-check and its write transaction
        return realReencode(input, mimeType, options);
      });
    });
    afterEach(() => jest.restoreAllMocks());

    const expectReencodedOutsideTransactions = () => {
      expect(transactions).toBeGreaterThan(0); // the wrapper is on the path the services really use
      expect(reencodes.length).toBeGreaterThan(0);
      expect(reencodes.every((inside) => inside === false)).toBe(true);
    };

    it('positive control: a re-encode called INSIDE a tenant transaction is recorded as inside (the check can fail)', async () => {
      await tenantContext.runInTenantContext(ctxOf(imA, orgA), () => reencodeModule.reencodeImage(PNG, 'image/png'));
      expect(transactions).toBeGreaterThanOrEqual(1);
      expect(reencodes).toEqual([true]);
    });

    it('own avatar (multipart): re-encoded before the transaction opens', async () => {
      expect((await avatar(token.staffA!, '/profile/avatar', PNG)).status).toBe(201);
      expectReencodedOutsideTransactions();
      expect(owners).toEqual([staffA.userId]); // the per-user re-encode cap is keyed by the verified caller
    });

    it('a manager setting a staff avatar (the path that also takes the user row lock): re-encoded before the transaction', async () => {
      expect((await avatar(token.imA!, `/staff/${staffA.profileId}/avatar`, PNG)).status).toBe(201);
      expectReencodedOutsideTransactions();
      expect(owners).toEqual([imA.userId]); // the caller, not the staff member whose avatar it is
    });

    it('a manager of another workspace uploading to this staff member gets 404, and nothing is decoded (checks come first)', async () => {
      expect((await avatar(token.imA2!, `/staff/${staffA.profileId}/avatar`, PNG)).status).toBe(404);
      expect(reencodes).toEqual([]);
    });

    it('a Venue Manager avatar: VENUE_MANAGER_CREATE revoked while the image is re-encoded → 403, the avatar is unchanged', async () => {
      const avatarOf = async () =>
        ((await adminDataSource.query(`SELECT avatar_file_id FROM core."user" WHERE id = $1`, [vmA1.userId])) as Array<{ avatar_file_id: string | null }>)[0]!
          .avatar_file_id;
      const before = await avatarOf();
      duringReencode = async () => {
        await adminDataSource.query(
          `INSERT INTO core.user_permission_override (user_id, permission_id, organisation_id, effect)
           SELECT $1, id, $2, 'revoke' FROM core.permission WHERE key = $3`,
          [imA.userId, orgA.id, PermissionFlag.VENUE_MANAGER_CREATE],
        );
      };
      try {
        const res = await avatar(token.imA!, `/venue-managers/${vmA1.profileId}/avatar`, PNG);
        expect(reencodes).toHaveLength(1); // the pre-check passed and the hook ran: the revoke happened mid-upload
        expect(res.status).toBe(403); // the write transaction re-checks the flag
        expect(await avatarOf()).toBe(before);
      } finally {
        await adminDataSource.query(
          `DELETE FROM core.user_permission_override WHERE user_id = $1 AND permission_id = (SELECT id FROM core.permission WHERE key = $2)`,
          [imA.userId, PermissionFlag.VENUE_MANAGER_CREATE],
        );
      }
    });

    it('a manager of another workspace uploading a photo for this workspace\'s venue gets 404, and nothing is decoded', async () => {
      const venue = await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) =>
        m.save(Venue, { organisationId: orgA.id, name: 'Other workspace venue', createdBy: imA.userId, workspaceId: imA.workspaceId! }),
      );
      expect((await avatar(token.imA2!, `/venues/${venue.id}/photo`, PNG)).status).toBe(404);
      expect(reencodes).toEqual([]);
    });

    it('a workspace manager setting a Venue Manager avatar, the workspace logo and a venue photo: all re-encoded outside', async () => {
      expect((await avatar(token.imA!, `/venue-managers/${vmA1.profileId}/avatar`, PNG)).status).toBe(201);
      expect((await avatar(token.imA!, '/manager-workspaces/me/logo', PNG)).status).toBe(201);
      const venue = await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) =>
        m.save(Venue, { organisationId: orgA.id, name: 'Photo venue', createdBy: imA.userId, workspaceId: imA.workspaceId! }),
      );
      expect((await avatar(token.imA!, `/venues/${venue.id}/photo`, PNG)).status).toBe(201);
      expect(reencodes).toHaveLength(3);
      expectReencodedOutsideTransactions();
      expect(owners).toEqual([imA.userId, imA.userId, imA.userId]);
    });

    it('direct upload completion: re-encoded between two short transactions, never inside one', async () => {
      const res = await post(token.vmA1!, '/files/upload-intent', { kind: 'PROFILE_IMAGE', filename: 'direct.png', sizeBytes: PNG.length, contentType: 'image/png' });
      expect(res.status).toBe(201);
      expect((await fetch(res.body.uploadUrl, { method: 'PUT', body: PNG, headers: res.body.headers })).status).toBe(200);
      transactions = 0;
      reencodes = [];
      const done = await post(token.vmA1!, `/files/${res.body.fileId}/complete`);
      expect(done.status).toBe(201);
      expectReencodedOutsideTransactions();
      expect(owners).toEqual([vmA1.userId]); // direct uploads are keyed by the row's creator
    });

    it('a flood beyond the re-encode queue gets 503 at once, stores nothing for it, and a concurrent login is not stalled', async () => {
      jest.restoreAllMocks(); // the real pipeline, unobserved
      // 7999 x 5000 (40 MP) solid PNG: tiny on the wire, about 120 MB decoded (360 MB weighted), so one runs at a time
      // within the memory budget. All twelve come from one user, so the per-user cap (2 running or waiting) refuses the
      // rest at once; the global waiting bound is covered by the ReencodeQueue unit tests (image-reencode.spec.ts).
      const heavy = await sharp({ create: { width: 7999, height: 5000, channels: 3, background: { r: 30, g: 90, b: 160 } } }).png().toBuffer();
      expect(heavy.length).toBeLessThan(AVATAR_LIMIT);
      const countRows = async () =>
        Number((await ownerSql<Array<{ n: string }>>(`SELECT count(*) AS n FROM core.stored_file WHERE created_by = $1 AND kind = 'PROFILE_IMAGE'`, [staffA.userId]))[0]!.n);
      const before = await countRows();

      const flood = Promise.all(
        Array.from({ length: 12 }, () => avatar(token.staffA!, '/profile/avatar', heavy).then((res) => ({ status: res.status, message: String(res.body?.message ?? '') }))),
      );
      await new Promise((resolve) => setTimeout(resolve, 500)); // let the queue fill
      const started = Date.now();
      const login = await factory.loginRaw(staffA);
      const loginMs = Date.now() - started;
      const statuses = await flood;

      expect(login.status).toBe(200);
      expect(loginMs).toBeLessThan(5_000);
      // 201 stored; 503 refused as busy; 400 only for "took too long" on a very slow runner (the libvips timeout).
      for (const { status, message } of statuses) {
        expect([201, 503, 400]).toContain(status);
        if (status === 400) expect(message).toMatch(/took too long/);
      }
      expect(statuses.filter(({ status }) => status === 503).length).toBeGreaterThanOrEqual(1);
      // A refused upload stored nothing: exactly one new row per accepted upload.
      expect((await countRows()) - before).toBe(statuses.filter(({ status }) => status === 201).length);
    }, 180_000);

    it('two concurrent completions of one direct upload: both answer AVAILABLE, the hook and the audit run exactly once', async () => {
      jest.restoreAllMocks();
      const res = await post(token.vmA2!, '/files/upload-intent', { kind: 'PROFILE_IMAGE', filename: 'twice.png', sizeBytes: PNG.length, contentType: 'image/png' });
      expect(res.status).toBe(201);
      expect((await fetch(res.body.uploadUrl, { method: 'PUT', body: PNG, headers: res.body.headers })).status).toBe(200);
      const [a, b] = await Promise.all([post(token.vmA2!, `/files/${res.body.fileId}/complete`), post(token.vmA2!, `/files/${res.body.fileId}/complete`)]);
      // Each call either completed/reflected it (201), or found it no longer PENDING (404) or not yet promoted (400).
      for (const r of [a, b]) expect([201, 404, 400]).toContain(r.status);
      expect([a.status, b.status]).toContain(201);
      expect((await auditActions(orgA, imA, 'file.uploaded', res.body.fileId)).length).toBe(1);
      const [row] = await fileRow(res.body.fileId);
      expect(row.status).toBe('AVAILABLE');
      expect((await get(token.vmA2!, '/profile')).body.avatarKey).toBe(res.body.fileId); // the hook's effect stands
      expect((await get(token.vmA2!, `/files/${res.body.fileId}`)).status).toBe(200);
    });
  });

  describe('integrity and failure of the stored evidence', () => {
    async function freshReportFile(pdf = PDF): Promise<{ id: string; key: string }> {
      return tenantContext.runInTenantContext(ctxOf(imA, orgA), async (m) => {
        const stored = await files.store(m, { kind: FileKind.SHIFT_ROSTER_PDF, organisationId: orgA.id, workspaceId: imA.workspaceId!, resourceType: 'shift_report', resourceId: reportId, buffer: pdf, filename: 'r.pdf' });
        return { id: stored.id, key: stored.objectKey };
      });
    }

    it('object deleted out from under the database: a controlled 404, never a false success, and an integrity audit entry', async () => {
      const f = await freshReportFile();
      await sdk.send(new DeleteObjectCommand({ Bucket: S3_TEST.bucket, Key: f.key }));
      const res = await get(token.imA!, `/files/${f.id}/download`);
      expect(res.status).toBe(404);
      expect((await auditActions(orgA, imA, 'report.integrity_failed', f.id)).length).toBeGreaterThan(0);
    });

    it('object TRUNCATED/replaced with a different size: STORAGE_INTEGRITY_FAILED (502) on the redirect path, audited', async () => {
      const f = await freshReportFile();
      await sdk.send(new PutObjectCommand({ Bucket: S3_TEST.bucket, Key: f.key, Body: Buffer.from('%PDF-tampered'), ContentType: 'application/pdf' }));
      const res = await get(token.imA!, `/files/${f.id}/download`);
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('STORAGE_INTEGRITY_FAILED');
      expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${S3_TEST.bucket}|${f.key}|amazonaws|minio`, 'i')); // no provider or key detail
      expect((await auditActions(orgA, imA, 'report.integrity_failed', f.id)).length).toBeGreaterThan(0);
    });

    it('same-SIZE corruption is caught by the SHA-256 on every path that reads the bytes (proxy download)', async () => {
      const f = await freshReportFile();
      const corrupted = Buffer.from(PDF);
      corrupted[10] = corrupted[10]! ^ 0xff; // flip one byte, keep the length
      await sdk.send(new PutObjectCommand({ Bucket: S3_TEST.bucket, Key: f.key, Body: corrupted, ContentType: 'application/pdf' }));
      const res = await get(token.imA!, `/files/${f.id}`); // the byte-reading path
      expect(res.status).toBe(502);
      expect(res.body.code).toBe('STORAGE_INTEGRITY_FAILED');
      // and the email path refuses it too:
      const file = await tenantContext.runInTenantContext(ctxOf(imA, orgA), (m) => files.findAvailable(m, f.id));
      await expect(files.readVerified(file!)).rejects.toMatchObject({ code: 'STORAGE_INTEGRITY_FAILED' });
    });

    it('a DELETED (tombstoned) file no longer resolves for anyone', async () => {
      const f = await freshReportFile();
      await tenantContext.runInTenantContext(ctxOf(imA, orgA), async (m) => {
        const file = await files.findAvailable(m, f.id);
        await files.tombstone(m, file!, { removeObject: false });
      });
      expect((await get(token.imA!, `/files/${f.id}/download`)).status).toBe(404);
      expect((await fileRow(f.id))[0].status).toBe('DELETED');
    });

    it('storage errors never leak provider detail to a client', async () => {
      // Point the file row at a key in a bucket the credentials cannot use by breaking the key namespace: the object is simply absent.
      const f = await freshReportFile();
      await ownerSql(`UPDATE core.stored_file SET object_key = $2 WHERE id = $1`, [f.id, `test/does/not/exist-${randomUUID()}.pdf`]);
      const res = await get(token.imA!, `/files/${f.id}`);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/NoSuchKey|<Error>|RequestId|amazonaws|minio/i);
    });
  });
});
