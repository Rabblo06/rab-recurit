import { createHash, randomUUID } from 'node:crypto';

import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import sharp from 'sharp';

import { jpegHasGpsIfd, jpegWithGpsAndCamera, solidImage, TEST_CAMERA_MAKE } from '../../../__tests__/fixtures/image-fixtures';
import type { StorageDriverInterface, StorageObjectHead } from './drivers/interfaces/storage-driver.interface';
import type { StoredFile } from './entities/stored-file.entity';
import { FileService } from './file.service';
import { FILE_KIND_RULES, FileKind, FileStatus } from './file-kinds';
import * as reencodeModule from './image-reencode';
import { AVATAR_MAX_BYTES, LOGO_MAX_BYTES, VENUE_PHOTO_MAX_BYTES } from './upload-limits';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** In-memory object store with the driver's real contract (put/head/get/delete). `onPut` lets a test act mid-flight. */
class MemoryDriver implements StorageDriverInterface {
  readonly name = 'S3' as const;
  readonly bucket = 'test-bucket';
  readonly supportsSignedUrls = true;
  readonly objects = new Map<string, Buffer>();
  readonly deleted: string[] = [];
  onPut?: (key: string) => void;
  async put(key: string, body: Buffer): Promise<void> {
    this.objects.set(key, Buffer.from(body));
    this.onPut?.(key);
  }
  async get(key: string): Promise<Buffer | null> {
    return this.objects.get(key) ?? null;
  }
  async head(key: string): Promise<StorageObjectHead | null> {
    const body = this.objects.get(key);
    return body ? { sizeBytes: body.length } : null;
  }
  async delete(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
  async *list(): AsyncIterable<{ key: string; sizeBytes: number }> {
    /* not used */
  }
  async signedGetUrl(): Promise<string> {
    return 'https://signed.example/get';
  }
  async signedPutUrl(): Promise<string> {
    return 'https://signed.example/put';
  }
}

/** The slice of EntityManager FileService.completeUpload uses: CAS updates on one row, and re-reads. */
function memoryManager(rows: Map<string, StoredFile>) {
  return {
    createQueryBuilder: () => {
      let values: Partial<StoredFile> = {};
      let params: { id: string; pending: string } = { id: '', pending: '' };
      const builder = {
        update: () => builder,
        set: (v: Partial<StoredFile>) => ((values = v), builder),
        where: (_sql: string, p: { id: string; pending: string }) => ((params = p), builder),
        execute: async () => {
          const row = rows.get(params.id);
          if (!row || row.status !== params.pending) return { affected: 0 };
          Object.assign(row, values);
          return { affected: 1 };
        },
      };
      return builder;
    },
    findOneByOrFail: async (_entity: unknown, where: { id: string }) => {
      const row = rows.get(where.id);
      if (!row) throw new Error('not found');
      return { ...row } as StoredFile;
    },
    findOneBy: async (_entity: unknown, where: { id: string }) => {
      const row = rows.get(where.id);
      return row ? ({ ...row } as StoredFile) : null;
    },
    findOne: async (_entity: unknown, options: { where: { id: string }; lock?: { mode: string } }) => {
      expect(options.lock).toEqual({ mode: 'pessimistic_write' });
      const row = rows.get(options.where.id);
      return row ? ({ ...row } as StoredFile) : null;
    },
  };
}

function setup() {
  const driver = new MemoryDriver();
  const env = {
    get: (key: string) =>
      ({ S3_MAX_UPLOAD_BYTES: 20 * 1024 * 1024, STORAGE_KEY_PREFIX: 'crewflow', S3_SIGNED_URL_TTL_SECONDS: 300, S3_SERVER_SIDE_ENCRYPTION: 'none' })[key],
  };
  const files = new FileService({ getDriver: () => driver } as never, env as never);
  return { driver, files };
}

const ORG = randomUUID();
const WS = randomUUID();
const USER = randomUUID();

/** A PENDING direct-upload row whose raw object the client has PUT (createUploadIntent + the presigned PUT). */
function pendingUpload(driver: MemoryDriver, rows: Map<string, StoredFile>, raw: Buffer, mimeType = 'image/jpeg'): StoredFile {
  const id = randomUUID();
  const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  const objectKey = `crewflow/organisations/${ORG}/workspaces/${WS}/avatars/${USER}/${randomUUID()}.${ext}`;
  driver.objects.set(objectKey, raw);
  const row = {
    id, organisationId: ORG, workspaceId: WS, kind: FileKind.PROFILE_IMAGE, resourceType: 'user', resourceId: USER,
    storageDriver: 'S3', bucket: 'test-bucket', objectKey, originalFilename: `upload.${ext}`, mimeType,
    sizeBytes: raw.length, sha256: null, status: FileStatus.PENDING, createdBy: USER,
    expiresAt: new Date(Date.now() + 60_000), deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
  } as unknown as StoredFile;
  rows.set(id, row);
  return { ...row } as StoredFile;
}

describe('§6e FileService stores only the re-encoded copy of an image', () => {
  it('putObject (API-mediated upload): the stored object is the fresh copy, with ITS size and hash; GPS is gone', async () => {
    const { driver, files } = setup();
    const upload = await jpegWithGpsAndCamera();
    const stored = await files.putObject({
      kind: FileKind.PROFILE_IMAGE, organisationId: ORG, workspaceId: WS, resourceType: 'user', resourceId: USER, buffer: upload, filename: 'me.jpg',
    });
    const bytes = driver.objects.get(stored.objectKey)!;
    expect(bytes.equals(upload)).toBe(false);
    expect(stored.sizeBytes).toBe(bytes.length);
    expect(stored.sha256).toBe(sha(bytes));
    expect(stored.sha256).not.toBe(sha(upload));
    expect(stored.mimeType).toBe('image/jpeg');
    expect(stored.objectKey.endsWith('.jpg')).toBe(true);
    expect(jpegHasGpsIfd(bytes)).toBe(false);
    expect(bytes.includes(Buffer.from(TEST_CAMERA_MAKE))).toBe(false);
    expect(driver.objects.size).toBe(1); // nothing else (no copy of the upload) was written
    // readVerified (the only read path for images) accepts the stored copy: its hash and size are the copy's own.
    await expect(files.readVerified({ ...stored, id: randomUUID(), status: FileStatus.AVAILABLE } as unknown as StoredFile)).resolves.toEqual(bytes);
  });

  it.each([FileKind.ORGANISATION_LOGO, FileKind.WORKSPACE_LOGO, FileKind.VENUE_PHOTO])('putObject re-encodes %s too', async (kind) => {
    const { driver, files } = setup();
    const upload = Buffer.concat([await solidImage('png'), Buffer.from('TRAILING-PAYLOAD')]);
    const stored = await files.putObject({ kind, organisationId: ORG, workspaceId: WS, resourceType: 'x', resourceId: USER, buffer: upload });
    const bytes = driver.objects.get(stored.objectKey)!;
    expect(bytes.includes(Buffer.from('TRAILING-PAYLOAD'))).toBe(false);
    expect([stored.sizeBytes, stored.sha256]).toEqual([bytes.length, sha(bytes)]);
  });

  it('PDFs and documents are NOT re-encoded: their exact bytes are kept (the first-bytes check stays their control)', async () => {
    const { driver, files } = setup();
    const pdf = Buffer.from('%PDF-1.4\n% test\n');
    const storedPdf = await files.putObject({ kind: FileKind.PAYSLIP_PDF, organisationId: ORG, workspaceId: WS, resourceType: 'x', resourceId: USER, buffer: pdf });
    expect(driver.objects.get(storedPdf.objectKey)!.equals(pdf)).toBe(true);
    const scan = await jpegWithGpsAndCamera();
    const storedScan = await files.putObject({ kind: FileKind.STAFF_DOCUMENT, organisationId: ORG, workspaceId: WS, resourceType: 'x', resourceId: USER, buffer: scan });
    expect(driver.objects.get(storedScan.objectKey)!.equals(scan)).toBe(true);
    expect(storedScan.sha256).toBe(sha(scan));
    // ...and a renamed script is still refused as a document by its first bytes.
    await expect(
      files.putObject({ kind: FileKind.STAFF_DOCUMENT, organisationId: ORG, workspaceId: WS, resourceType: 'x', resourceId: USER, buffer: Buffer.from('#!/bin/sh\n') }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it.each([
    ['a renamed shell script', Buffer.from('#!/bin/sh\necho pwned\n')],
    ['an HTML file', Buffer.from('<!doctype html><html><script>alert(1)</script></html>')],
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['PNG magic bytes with no image behind them', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])],
  ])('putObject refuses %s with 400 and stores nothing', async (_label, buffer) => {
    const { driver, files } = setup();
    await expect(
      files.putObject({ kind: FileKind.PROFILE_IMAGE, organisationId: ORG, workspaceId: WS, resourceType: 'user', resourceId: USER, buffer }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(driver.objects.size).toBe(0);
  });

  it('profile picture and logo uploads are capped at 5 MB (was 10 MB); venue photos stay at 5 MB', () => {
    const MB = 1024 * 1024;
    expect(FILE_KIND_RULES.PROFILE_IMAGE.maxBytes).toBe(5 * MB);
    expect(FILE_KIND_RULES.ORGANISATION_LOGO.maxBytes).toBe(5 * MB);
    expect(FILE_KIND_RULES.WORKSPACE_LOGO.maxBytes).toBe(5 * MB);
    expect([AVATAR_MAX_BYTES, LOGO_MAX_BYTES, VENUE_PHOTO_MAX_BYTES]).toEqual([5 * MB, 5 * MB, 5 * MB]);
    const { files } = setup();
    expect(() => files.validateContent(FileKind.PROFILE_IMAGE, Buffer.alloc(5 * MB + 1, 0xff))).toThrow(/5MB/);
  });
});

describe('§6e completeUpload (direct-to-S3): re-encode, promote to a NEW key, delete the raw upload', () => {
  it('the row becomes AVAILABLE at a new server key with the fresh copy\'s size and hash; the raw object (with GPS) is deleted', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const raw = await jpegWithGpsAndCamera();
    const pending = pendingUpload(driver, rows, raw);

    const result = await files.completeUpload(memoryManager(rows) as never, pending);
    if (!('file' in result)) throw new Error(`expected success, got ${result.rejected}`);
    const done = result.file;
    expect(done.status).toBe(FileStatus.AVAILABLE);
    expect(done.objectKey).not.toBe(pending.objectKey);
    expect(done.objectKey.startsWith(`crewflow/organisations/${ORG}/workspaces/${WS}/avatars/${USER}/`)).toBe(true);
    expect(done.expiresAt).toBeNull();
    const stored = driver.objects.get(done.objectKey)!;
    expect(done.sizeBytes).toBe(stored.length);
    expect(done.sha256).toBe(sha(stored));
    expect(stored.equals(raw)).toBe(false);
    expect(jpegHasGpsIfd(stored)).toBe(false);
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
    // The raw upload is gone; only the clean copy remains.
    expect(driver.objects.has(pending.objectKey)).toBe(false);
    expect([...driver.objects.keys()]).toEqual([done.objectKey]);
  });

  it('a replayed presigned PUT (still inside its TTL) cannot overwrite the clean copy: it lands on the abandoned raw key', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const raw = await jpegWithGpsAndCamera();
    const pending = pendingUpload(driver, rows, raw);
    const result = await files.completeUpload(memoryManager(rows) as never, pending);
    if (!('file' in result)) throw new Error('expected success');

    await driver.put(pending.objectKey, raw); // the client replays its PUT URL, which is bound to the raw key
    const served = await files.readVerified(result.file);
    expect(served.equals(raw)).toBe(false);
    expect(jpegHasGpsIfd(served)).toBe(false);
    expect(rows.get(pending.id)!.objectKey).toBe(result.file.objectKey);
  });

  it('content that cannot be decoded is REJECTED: the row is FAILED and the raw object removed (no 500, no AVAILABLE)', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const fake = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200, 1)]); // JPEG magic, no JPEG
    const pending = pendingUpload(driver, rows, fake);
    const result = await files.completeUpload(memoryManager(rows) as never, pending);
    expect(result).toEqual({ rejected: expect.stringMatching(/could not be read/) });
    expect(rows.get(pending.id)!.status).toBe(FileStatus.FAILED);
    expect(driver.objects.size).toBe(0);
  });

  it('an SVG or HTML body PUT under an image type is rejected at the first-bytes check, before any decoder sees it', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    for (const body of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('<!doctype html><script>x</script>')]) {
      const pending = pendingUpload(driver, rows, body, 'image/png');
      const result = await files.completeUpload(memoryManager(rows) as never, pending);
      expect('rejected' in result).toBe(true);
      expect(rows.get(pending.id)!.status).toBe(FileStatus.FAILED);
    }
    expect(driver.objects.size).toBe(0);
  });

  it('losing the race to a concurrent winner deletes only THIS call\'s fresh copy, and reflects the winner', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const raw = await solidImage('png');
    const pending = pendingUpload(driver, rows, raw, 'image/png');
    const winnerKey = `crewflow/organisations/${ORG}/workspaces/${WS}/avatars/${USER}/winner.png`;
    driver.objects.set(winnerKey, raw);
    // Mid-flight, after this call wrote its fresh copy but before its CAS: another completion wins the row.
    driver.onPut = (key) => {
      if (key === pending.objectKey || key === winnerKey) return;
      Object.assign(rows.get(pending.id)!, { status: FileStatus.AVAILABLE, objectKey: winnerKey, sha256: sha(raw), sizeBytes: raw.length });
    };
    const result = await files.completeUpload(memoryManager(rows) as never, pending);
    expect('file' in result && result.file.objectKey).toBe(winnerKey);
    expect(driver.objects.has(winnerKey)).toBe(true); // the winner's object is untouched
    const freshKeys = driver.deleted.filter((k) => k !== pending.objectKey);
    expect(freshKeys).toHaveLength(1); // its own fresh copy, and nothing of the winner's
    expect(driver.objects.has(freshKeys[0]!)).toBe(false);
  });

  it('a duplicate completion arriving after the raw object was promoted and deleted reflects AVAILABLE, never a false 400', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('webp'), 'image/webp');
    const first = await files.completeUpload(memoryManager(rows) as never, pending);
    const second = await files.completeUpload(memoryManager(rows) as never, pending); // stale PENDING snapshot
    expect('file' in first && 'file' in second && second.file.objectKey).toBe('file' in first && first.file.objectKey);
  });

  it('a raw object that was never uploaded is still a 400 and the row stays PENDING', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('png'), 'image/png');
    driver.objects.delete(pending.objectKey);
    await expect(files.completeUpload(memoryManager(rows) as never, pending)).rejects.toThrow('The file has not been uploaded yet.');
    expect(rows.get(pending.id)!.status).toBe(FileStatus.PENDING);
  });
});

describe('§6e the slow part runs outside the database transaction', () => {
  afterEach(() => jest.restoreAllMocks());

  const params = (buffer: unknown, kind: (typeof FileKind)[keyof typeof FileKind] = FileKind.PROFILE_IMAGE) =>
    ({ kind, organisationId: ORG, workspaceId: WS, resourceType: 'user', resourceId: USER, buffer }) as never;

  it('prepareImageUpload re-encodes once; store/putObject then stores exactly that copy without decoding again', async () => {
    const { driver, files } = setup();
    const upload = await jpegWithGpsAndCamera();
    const prepared = await files.prepareImageUpload(FileKind.PROFILE_IMAGE, upload);
    expect(prepared.buffer.equals(upload)).toBe(false);
    expect(jpegHasGpsIfd(prepared.buffer)).toBe(false);
    const spy = jest.spyOn(reencodeModule, 'reencodeImage');
    const stored = await files.putObject(params(prepared));
    expect(spy).not.toHaveBeenCalled();
    expect(driver.objects.get(stored.objectKey)!.equals(prepared.buffer)).toBe(true);
    expect([stored.sizeBytes, stored.sha256, stored.mimeType]).toEqual([prepared.buffer.length, sha(prepared.buffer), 'image/jpeg']);
  });

  it('a prepared upload cannot be forged or reused for another kind (500, nothing stored)', async () => {
    const { driver, files } = setup();
    const raw = await solidImage('png');
    const forged = { kind: FileKind.PROFILE_IMAGE, ext: 'png', mimeType: 'image/png', buffer: raw };
    await expect(files.putObject(params(forged))).rejects.toThrow('not prepared by FileService');
    const prepared = await files.prepareImageUpload(FileKind.PROFILE_IMAGE, raw);
    await expect(files.putObject(params(prepared, FileKind.ORGANISATION_LOGO))).rejects.toThrow('not prepared by FileService');
    expect(driver.objects.size).toBe(0);
  });

  it('a refused image is refused by prepareImageUpload, before any transaction exists; nothing is stored', async () => {
    const { driver, files } = setup();
    await expect(files.prepareImageUpload(FileKind.PROFILE_IMAGE, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).rejects.toBeInstanceOf(BadRequestException);
    expect(driver.objects.size).toBe(0);
  });

  it('a re-encoded copy more than twice the kind cap is refused, and nothing is stored', async () => {
    const { driver, files } = setup();
    const raw = await solidImage('png');
    jest.spyOn(reencodeModule, 'reencodeImage').mockResolvedValueOnce({ buffer: Buffer.alloc(FILE_KIND_RULES[FileKind.PROFILE_IMAGE].maxBytes * 2 + 1), mimeType: 'image/png', width: 1, height: 1 });
    await expect(files.putObject(params(raw))).rejects.toThrow(/too large once processed/);
    expect(driver.objects.size).toBe(0);
  });

  it('prepareCompletion needs no EntityManager; the raw object is deleted only by finishCompletion, after the commit', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await jpegWithGpsAndCamera());
    const plan = await files.prepareCompletion(pending); // signature has no manager: no connection, no row lock
    if (plan.action !== 'flip' || !plan.freshKey) throw new Error('expected a flip to a fresh key');
    expect(driver.objects.has(plan.freshKey)).toBe(true);
    expect(rows.get(pending.id)!.status).toBe(FileStatus.PENDING); // nothing in the DB yet

    const committed = await files.commitCompletion(memoryManager(rows) as never, pending, plan);
    expect('file' in committed && committed.won).toBe(true);
    expect(driver.objects.has(pending.objectKey)).toBe(true); // still there: the transaction has not committed yet
    await files.finishCompletion(pending, plan);
    expect(driver.objects.has(pending.objectKey)).toBe(false);
    expect([...driver.objects.keys()]).toEqual([plan.freshKey]);
  });

  it('a rolled-back commit: abandonCompletion deletes the fresh copy, and keeps the raw upload for a retry', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('png'), 'image/png');
    const plan = await files.prepareCompletion(pending);
    if (plan.action !== 'flip' || !plan.freshKey) throw new Error('expected a flip');
    await files.abandonCompletion(memoryManager(rows) as never, pending, plan); // the row was never flipped
    expect(driver.objects.has(plan.freshKey)).toBe(false);
    expect(driver.objects.has(pending.objectKey)).toBe(true);
    expect(rows.get(pending.id)!.status).toBe(FileStatus.PENDING);
  });

  it('abandonCompletion never deletes a fresh copy the row already references (commit outcome unknown but it did commit)', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('png'), 'image/png');
    const plan = await files.prepareCompletion(pending);
    if (plan.action !== 'flip' || !plan.freshKey) throw new Error('expected a flip');
    await files.commitCompletion(memoryManager(rows) as never, pending, plan);
    await files.abandonCompletion(memoryManager(rows) as never, pending, plan);
    expect(driver.objects.has(plan.freshKey)).toBe(true);
  });

  it('only the call that flips the row is the winner: a duplicate completion reflects it with won = false', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('jpeg'));
    const first = await files.completeUpload(memoryManager(rows) as never, pending);
    const second = await files.completeUpload(memoryManager(rows) as never, pending);
    expect('file' in first && first.won).toBe(true);
    expect('file' in second && second.won).toBe(false);
  });

  it('a busy re-encode queue (503) leaves the row PENDING with its raw object, writes nothing, and is retryable', async () => {
    const { driver, files } = setup();
    const rows = new Map<string, StoredFile>();
    const pending = pendingUpload(driver, rows, await solidImage('png'), 'image/png');
    jest.spyOn(reencodeModule, 'reencodeImage').mockRejectedValueOnce(new ServiceUnavailableException());
    await expect(files.prepareCompletion(pending)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rows.get(pending.id)!.status).toBe(FileStatus.PENDING);
    expect([...driver.objects.keys()]).toEqual([pending.objectKey]);
    const retry = await files.completeUpload(memoryManager(rows) as never, pending);
    expect('file' in retry && retry.won).toBe(true);
  });
});
