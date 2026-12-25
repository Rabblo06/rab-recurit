import { createHash, randomUUID } from 'node:crypto';

import { BadRequestException, HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';

import { EnvironmentService } from '../environment/environment.service';
import { StorageDriverInterface } from './drivers/interfaces/storage-driver.interface';
import { StoredFile } from './entities/stored-file.entity';
import { FILE_KIND_RULES, FileKind, FileKindType, FileStatus } from './file-kinds';
import { reencodeImage } from './image-reencode';
import { sniffImageType } from './image-sniff';
import { sanitiseFilename } from './safe-filename';
import { StorageDriverFactory } from './storage-driver.factory';
import { normaliseKeyPrefix } from './storage-key-prefix';
import { StorageError, StorageErrorCode } from './storage.errors';

/** A file whose bytes are durably in the object store and verified, but whose metadata row is not written yet. */
export interface UploadedObject {
  kind: FileKindType;
  organisationId: string;
  workspaceId: string | null;
  resourceType: string;
  resourceId: string;
  objectKey: string;
  bucket: string | null;
  storageDriver: 'LOCAL' | 'S3';
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  originalFilename: string;
  createdBy: string | null;
}

export interface PutParams {
  kind: FileKindType;
  organisationId: string;
  workspaceId: string | null;
  resourceType: string;
  resourceId: string;
  /**
   * The upload: raw bytes (validated, and for images re-encoded, inside `putObject`), or the result of
   * `prepareImageUpload` for the same kind (already validated and re-encoded, so callers can do that slow step BEFORE
   * opening their database transaction).
   */
  buffer: Buffer | PreparedUpload;
  /** Display metadata only; sanitised. Never used in a key. */
  filename?: string;
  createdBy?: string | null;
  /** Objects at the same logical location must be immutable: report versions get their own key. */
  version?: number;
}

/**
 * Upload content FileService has already validated and, for images, re-encoded (`prepareImageUpload`). Only FileService
 * creates these (tracked in a module-private WeakSet), and `putObject` accepts one only for the kind it was prepared for,
 * so a caller can neither forge "already checked" bytes nor reuse an avatar's preparation for another kind.
 */
export interface PreparedUpload {
  readonly kind: FileKindType;
  readonly ext: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}
const issuedPreparedUploads = new WeakSet<PreparedUpload>();

/**
 * What `prepareCompletion` decided for a direct upload, from the object store alone (no DB): reject it, reflect a
 * concurrent winner, or flip the row to AVAILABLE with this hash, size and key. For images `freshKey` is the new key
 * holding the re-encoded copy (the row's current key is the raw upload); for other kinds it is null and the key stays.
 */
export type CompletionPlan =
  | { readonly action: 'fail'; readonly message: string }
  | { readonly action: 'reflect'; readonly message: string }
  | { readonly action: 'flip'; readonly sha256: string; readonly sizeBytes: number; readonly freshKey: string | null };

/** `won` is true only for the call whose CAS moved the row PENDING -> AVAILABLE; a duplicate call reflects it with false. */
export type CompletionResult = { file: StoredFile; won: boolean } | { rejected: string };

/** A re-encoded copy may legitimately be somewhat larger than its upload, but never more than this multiple of the cap. */
const REENCODED_MAX_GROWTH = 2;

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const PENDING_UPLOAD_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_PER_USER = 5;

/**
 * The single DB-aware entry point to object storage. PostgreSQL holds the
 * truth about what a file is and who may see it; the object store holds
 * bytes. They are NOT one transaction, so the consistency model is explicit:
 *
 *   1. `putObject`     — validate, hash, upload, HEAD-verify.   (S3 only)
 *   2. `registerAvailable` — insert the metadata row, AVAILABLE.  (PostgreSQL, caller's tenant transaction)
 *
 * - upload fails               -> nothing is claimed AVAILABLE; StorageError surfaces, caller retries.
 * - upload ok, DB write fails  -> an ORPHAN object (no row); `storage:reconcile` reports it. Never auto-deleted.
 * - row says AVAILABLE, object missing -> STORAGE_OBJECT_NOT_FOUND on read, never a false success.
 * - object present, hash differs      -> STORAGE_INTEGRITY_FAILED on read; the bytes are never served/emailed.
 */
@Injectable()
export class FileService {
  private readonly logger = new Logger(FileService.name);

  constructor(
    private readonly driverFactory: StorageDriverFactory,
    private readonly env: EnvironmentService,
  ) {}

  private get driver(): StorageDriverInterface {
    return this.driverFactory.getDriver();
  }

  get signedUrlTtlSeconds(): number {
    return this.env.get('S3_SIGNED_URL_TTL_SECONDS');
  }

  get supportsSignedUrls(): boolean {
    return this.driver.supportsSignedUrls;
  }

  // ---------------------------------------------------------------------------------------------- validation

  /** Content is decided by the bytes, never by the client's filename or Content-Type. */
  validateContent(kind: FileKindType, buffer: Buffer): { ext: string; mimeType: string } {
    const rules = FILE_KIND_RULES[kind];
    if (buffer.length === 0) throw new BadRequestException('The uploaded file is empty.');
    const limit = Math.min(rules.maxBytes, this.env.get('S3_MAX_UPLOAD_BYTES'));
    if (buffer.length > limit) throw new BadRequestException(`The uploaded file exceeds the ${Math.floor(limit / (1024 * 1024))}MB limit.`);
    if (rules.content === 'pdf') {
      if (!buffer.subarray(0, 5).equals(PDF_MAGIC)) throw new BadRequestException('The content is not a valid PDF.');
      return { ext: 'pdf', mimeType: 'application/pdf' };
    }
    if (rules.content === 'document') {
      // A PDF or a PNG / JPEG scan — never WEBP, GIF, SVG, HTML or an office file, whatever the filename or Content-Type says.
      if (buffer.subarray(0, 5).equals(PDF_MAGIC)) return { ext: 'pdf', mimeType: 'application/pdf' };
      const scan = sniffImageType(buffer);
      if (scan && (scan.mimetype === 'image/png' || scan.mimetype === 'image/jpeg')) return { ext: scan.ext, mimeType: scan.mimetype };
      throw new BadRequestException('Unsupported file type. Only PDF, PNG and JPEG documents are accepted.');
    }
    const sniffed = sniffImageType(buffer);
    if (!sniffed) throw new BadRequestException('Unsupported file type. Only PNG, JPG and WEBP images are accepted.');
    return { ext: sniffed.ext, mimeType: sniffed.mimetype };
  }

  /**
   * The bytes that will actually be stored for an upload of this kind. Images (`content: 'image'`: profile pictures,
   * logos, venue photos) are sniffed, then decoded and re-encoded into a fresh copy with no metadata (image-reencode.ts);
   * the upload itself is never stored. PDFs and documents (including PNG/JPEG document scans) keep their exact bytes:
   * they are evidence, and the first-bytes check above is their content control.
   */
  async prepareContent(kind: FileKindType, buffer: Buffer, ownerKey?: string): Promise<{ ext: string; mimeType: string; buffer: Buffer }> {
    const { ext, mimeType } = this.validateContent(kind, buffer);
    if (FILE_KIND_RULES[kind].content !== 'image') return { ext, mimeType, buffer };
    const fresh = await this.reencodeWithinCap(kind, buffer, mimeType, ownerKey);
    return { ext, mimeType: fresh.mimeType, buffer: fresh.buffer };
  }

  /**
   * `prepareContent` for API-mediated uploads, run BEFORE the caller opens its database transaction: the decode and
   * re-encode (seconds of CPU for a large image, and a 503 when the process is busy) then hold no DB connection and no
   * row lock. Pass the result as `buffer` to `store`/`putObject` with the same kind. Throws exactly what the upload would
   * have thrown inside `store`, so nothing is stored for a refused file. `ownerKey` (the uploading user's id) caps how many
   * re-encodes one user may have running or waiting, so one user cannot occupy the whole queue.
   */
  async prepareImageUpload(kind: FileKindType, buffer: Buffer, ownerKey?: string): Promise<PreparedUpload> {
    const { ext, mimeType, buffer: body } = await this.prepareContent(kind, buffer, ownerKey);
    const prepared: PreparedUpload = Object.freeze({ kind, ext, mimeType, buffer: body });
    issuedPreparedUploads.add(prepared);
    return prepared;
  }

  private async reencodeWithinCap(kind: FileKindType, buffer: Buffer, mimeType: string, ownerKey?: string) {
    const fresh = await reencodeImage(buffer, mimeType, { ownerKey });
    if (fresh.buffer.length > FILE_KIND_RULES[kind].maxBytes * REENCODED_MAX_GROWTH) {
      throw new BadRequestException('The image is too large once processed. Please upload a smaller image.');
    }
    return fresh;
  }

  private async resolveContent(params: PutParams): Promise<{ ext: string; mimeType: string; buffer: Buffer }> {
    if (Buffer.isBuffer(params.buffer)) return this.prepareContent(params.kind, params.buffer);
    const prepared = params.buffer;
    // A programming error, never client input: fail closed with a 500, store nothing.
    if (!issuedPreparedUploads.has(prepared) || prepared.kind !== params.kind) throw new Error('This upload was not prepared by FileService for this kind.');
    return { ext: prepared.ext, mimeType: prepared.mimeType, buffer: prepared.buffer };
  }

  buildObjectKey(input: { organisationId: string; workspaceId: string | null; kind: FileKindType; resourceId: string; ext: string; version?: number }): string {
    const rules = FILE_KIND_RULES[input.kind];
    const prefix = normaliseKeyPrefix(this.env.get('STORAGE_KEY_PREFIX'));
    const version = input.version ? `${input.version}/` : '';
    // Only opaque UUIDs and a server-chosen folder appear here — no name, email, phone or payroll data — and none of
    // it authorises anything: every read goes JWT -> RLS -> policy -> server-resolved key.
    return `${prefix}organisations/${input.organisationId}/workspaces/${input.workspaceId ?? 'none'}/${rules.folder}/${input.resourceId}/${version}${randomUUID()}.${input.ext}`;
  }

  // ---------------------------------------------------------------------------------------------- write path

  async putObject(params: PutParams): Promise<UploadedObject> {
    const started = Date.now();
    // `body` is what is stored: for images the fresh re-encoded copy, never the upload. Hash and size come from it.
    const { ext, mimeType, buffer: body } = await this.resolveContent(params);
    const sha256 = createHash('sha256').update(body).digest('hex');
    const objectKey = this.buildObjectKey({ ...params, ext });
    const driver = this.driver;
    try {
      await driver.put(objectKey, body, { contentType: mimeType, sha256 });
      // Trust, but verify: the object must exist with the size we sent before anything claims it is stored.
      const head = await driver.head(objectKey);
      if (!head || head.sizeBytes !== body.length) {
        await driver.delete(objectKey).catch(() => undefined);
        throw new StorageError(StorageErrorCode.UPLOAD_FAILED, 'The object could not be verified after upload.', true);
      }
    } catch (error) {
      this.logOp('put', params.kind, driver.name, body.length, started, error instanceof StorageError ? error.code : 'error');
      throw error;
    }
    this.logOp('put', params.kind, driver.name, body.length, started, 'ok');
    return {
      kind: params.kind,
      organisationId: params.organisationId,
      workspaceId: params.workspaceId,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      objectKey,
      bucket: driver.bucket,
      storageDriver: driver.name,
      mimeType,
      sizeBytes: body.length,
      sha256,
      originalFilename: sanitiseFilename(params.filename, `${params.kind.toLowerCase()}.${ext}`),
      createdBy: params.createdBy ?? null,
    };
  }

  async registerAvailable(manager: EntityManager, uploaded: UploadedObject): Promise<StoredFile> {
    const inserted = await manager.insert(StoredFile, {
      organisationId: uploaded.organisationId,
      workspaceId: uploaded.workspaceId,
      kind: uploaded.kind,
      resourceType: uploaded.resourceType,
      resourceId: uploaded.resourceId,
      storageDriver: uploaded.storageDriver,
      bucket: uploaded.bucket,
      objectKey: uploaded.objectKey,
      originalFilename: uploaded.originalFilename,
      mimeType: uploaded.mimeType,
      sizeBytes: uploaded.sizeBytes,
      sha256: uploaded.sha256,
      status: FileStatus.AVAILABLE,
      createdBy: uploaded.createdBy,
    });
    return manager.findOneByOrFail(StoredFile, { id: inserted.identifiers[0]!.id as string });
  }

  /**
   * Removes an object THIS caller just uploaded and never registered (its
   * transaction rolled back, or it lost a claim race). Safe because the key is
   * unique to the attempt: nothing else can reference it. Best-effort — if it
   * fails the object is a reconcilable orphan, never a correctness problem.
   */
  async discardUnregistered(uploaded: UploadedObject): Promise<void> {
    await this.driver.delete(uploaded.objectKey).catch(() => undefined);
  }

  /** Convenience for small API-mediated uploads inside a caller's tenant transaction. */
  async store(manager: EntityManager, params: PutParams): Promise<StoredFile> {
    return this.registerAvailable(manager, await this.putObject(params));
  }

  // ---------------------------------------------------------------------------------------------- read path

  /** RLS-scoped lookup. `null` for missing, other tenants, wrong workspace, PENDING, FAILED and DELETED alike — no state leaks. */
  async findAvailable(manager: EntityManager, fileId: string): Promise<StoredFile | null> {
    return manager.findOne(StoredFile, { where: { id: fileId, status: FileStatus.AVAILABLE } });
  }

  /**
   * Bytes for an AVAILABLE file, integrity-checked against the SHA-256 stored
   * at write time. Never returns unverified bytes for evidence files.
   */
  async readVerified(file: StoredFile): Promise<Buffer> {
    const started = Date.now();
    let bytes: Buffer | null;
    try {
      bytes = await this.driver.get(file.objectKey);
    } catch (error) {
      this.logOp('get', file.kind as FileKindType, this.driver.name, 0, started, error instanceof StorageError ? error.code : 'error', file.id);
      throw error;
    }
    if (!bytes) {
      this.logOp('get', file.kind as FileKindType, this.driver.name, 0, started, StorageErrorCode.OBJECT_NOT_FOUND, file.id);
      throw new StorageError(StorageErrorCode.OBJECT_NOT_FOUND, 'The stored object was not found.', false);
    }
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (!file.sha256 || actual !== file.sha256 || bytes.length !== file.sizeBytes) {
      this.logOp('get', file.kind as FileKindType, this.driver.name, bytes.length, started, StorageErrorCode.INTEGRITY_FAILED, file.id);
      throw new StorageError(StorageErrorCode.INTEGRITY_FAILED, 'The stored object failed its integrity check.', false);
    }
    this.logOp('get', file.kind as FileKindType, this.driver.name, bytes.length, started, 'ok', file.id);
    return bytes;
  }

  /**
   * Cheap existence + size check used before handing out a presigned URL (the
   * API never sees the bytes on that path, so it cannot hash them). Catches a
   * deleted or truncated object; the SHA-256 is enforced on every path that
   * DOES read the bytes (proxy download, email attachment, reconciliation).
   */
  async assertObjectPresent(file: StoredFile): Promise<void> {
    const head = await this.driver.head(file.objectKey);
    if (!head) throw new StorageError(StorageErrorCode.OBJECT_NOT_FOUND, 'The stored object was not found.', false);
    if (head.sizeBytes !== file.sizeBytes) throw new StorageError(StorageErrorCode.INTEGRITY_FAILED, 'The stored object failed its integrity check.', false);
  }

  /** The presigned lifetime for this file: the env TTL, or the kind's own shorter one (FILE_KIND_RULES.signedUrlTtlSeconds). */
  signedUrlTtlFor(kind: string): number {
    const own = FILE_KIND_RULES[kind as FileKindType]?.signedUrlTtlSeconds;
    return own ? Math.min(own, this.signedUrlTtlSeconds) : this.signedUrlTtlSeconds;
  }

  async signedDownloadUrl(file: StoredFile, filename: string, contentType: string): Promise<string> {
    return this.driver.signedGetUrl(file.objectKey, { ttlSeconds: this.signedUrlTtlFor(file.kind), filename, contentType });
  }

  // ---------------------------------------------------------------------------------------------- lifecycle

  /**
   * Tombstone, never hard-delete: the row stays (`DELETED`) so evidence and
   * audit history are intact; the object is removed only for kinds where the
   * business has no retention duty (images). Final reports keep their object.
   *
   * CAS-guarded (`WHERE status != DELETED`) so two callers racing to
   * tombstone the same row (e.g. a rapid double-submit replacing a profile
   * picture) don't both restamp `deletedAt`, and — the actual correctness
   * concern for a future `removeObject: true` caller — so the object is
   * only removed by whichever call actually won the DELETED transition, not
   * by every caller that merely looked at an AVAILABLE snapshot.
   */
  async tombstone(manager: EntityManager, file: StoredFile, options: { removeObject: boolean }): Promise<void> {
    const claimed = await manager
      .createQueryBuilder()
      .update(StoredFile)
      .set({ status: FileStatus.DELETED, deletedAt: () => 'now()' } as never)
      .where('id = :id AND status != :deleted', { id: file.id, deleted: FileStatus.DELETED })
      .execute();
    if (options.removeObject && claimed.affected) await this.driver.delete(file.objectKey).catch(() => undefined);
  }

  // ---------------------------------------------------------------------------------------------- direct upload

  /**
   * Step 1 of a presigned direct upload. Creates a PENDING row with a
   * SERVER-generated key and returns a short-lived URL bound to that exact
   * key, content type and length. The client never supplies a key, bucket,
   * organisation or workspace.
   */
  async createUploadIntent(
    manager: EntityManager,
    ctx: { organisationId: string; workspaceId: string | null; userId: string },
    input: { kind: FileKindType; resourceType: string; resourceId: string; filename: string; sizeBytes: number; contentType: string },
  ): Promise<{ file: StoredFile; uploadUrl: string; headers: Record<string, string>; expiresInSeconds: number }> {
    if (!this.driver.supportsSignedUrls) {
      throw new StorageError(StorageErrorCode.NOT_SUPPORTED, 'Direct upload requires the S3 storage driver.', false);
    }
    const rules = FILE_KIND_RULES[input.kind];
    const limit = Math.min(rules.maxBytes, this.env.get('S3_MAX_UPLOAD_BYTES'));
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > limit) {
      throw new BadRequestException(`The file size must be between 1 byte and ${Math.floor(limit / (1024 * 1024))}MB.`);
    }
    const allowedTypes =
      rules.content === 'pdf' ? ['application/pdf'] : rules.content === 'document' ? ['application/pdf', 'image/png', 'image/jpeg'] : ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowedTypes.includes(input.contentType)) throw new BadRequestException('Unsupported file type.');

    // Abuse control: a user cannot mint unlimited abandoned uploads.
    const pending = await manager.count(StoredFile, { where: { createdBy: ctx.userId, status: FileStatus.PENDING } });
    if (pending >= MAX_PENDING_PER_USER) {
      throw new HttpException('Too many uploads in progress. Finish or wait for them to expire.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const ext = input.contentType === 'image/png' ? 'png' : input.contentType === 'image/webp' ? 'webp' : input.contentType === 'application/pdf' ? 'pdf' : 'jpg';
    const objectKey = this.buildObjectKey({ organisationId: ctx.organisationId, workspaceId: ctx.workspaceId, kind: input.kind, resourceId: input.resourceId, ext });
    const inserted = await manager.insert(StoredFile, {
      organisationId: ctx.organisationId,
      workspaceId: ctx.workspaceId,
      kind: input.kind,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      storageDriver: this.driver.name,
      bucket: this.driver.bucket,
      objectKey,
      originalFilename: sanitiseFilename(input.filename, `upload.${ext}`),
      mimeType: input.contentType,
      sizeBytes: input.sizeBytes,
      sha256: null,
      status: FileStatus.PENDING,
      createdBy: ctx.userId,
      expiresAt: new Date(Date.now() + PENDING_UPLOAD_TTL_MS),
    });
    const file = await manager.findOneByOrFail(StoredFile, { id: inserted.identifiers[0]!.id as string });
    const uploadUrl = await this.driver.signedPutUrl(objectKey, { ttlSeconds: this.signedUrlTtlSeconds, contentType: input.contentType, contentLength: input.sizeBytes });
    return {
      file,
      uploadUrl,
      headers: { 'Content-Type': input.contentType, ...(this.env.get('S3_SERVER_SIDE_ENCRYPTION') === 'AES256' ? { 'x-amz-server-side-encryption': 'AES256' } : {}) },
      expiresInSeconds: this.signedUrlTtlSeconds,
    };
  }

  /**
   * Step 2. The client's word that "the upload finished" is worth nothing: the
   * server HEADs the object, checks the exact size, downloads and SNIFFS the
   * real bytes, hashes them, and only then flips PENDING -> AVAILABLE.
   *
   * Images (§6e) are never made AVAILABLE as uploaded. The raw object is re-encoded (image-reencode.ts: header limits,
   * decode, fresh copy, no metadata) and the fresh copy is written to a NEW server-generated key; the row is CAS-flipped
   * to that key with the copy's own size and SHA-256, and only then is the raw object deleted. The presigned PUT URL is
   * bound to the raw key, so replaying it (it stays valid until its TTL) can only recreate an unreferenced raw object,
   * never overwrite the clean copy. A lost race deletes only this call's own fresh copy.
   *
   * Two phases, so the slow part holds no DB connection and no row lock (FilesController.completeUpload):
   *   1. `prepareCompletion(file)`   — object store + CPU only, NO transaction: HEAD, GET, sniff, re-encode, PUT + HEAD
   *                                    the fresh copy. Decides the outcome as a `CompletionPlan`.
   *   2. `commitCompletion(manager)` — a short tenant transaction: apply the plan (CAS, FAILED claim or reflect).
   *   After COMMIT, `finishCompletion` deletes the raw object; if the transaction rolled back instead,
   *   `abandonCompletion` deletes the fresh copy unless the row references it.
   * This method runs both phases in the caller's transaction AND deletes the raw object before that transaction commits.
   * It is a helper for tests and tools only; no request path may call it. Production completion is
   * FilesController.completeUpload, which runs the phases separately and deletes the raw object only after COMMIT.
   */
  async completeUpload(manager: EntityManager, file: StoredFile): Promise<CompletionResult> {
    if (file.status !== FileStatus.PENDING) throw new BadRequestException('This upload is not pending.');
    const plan = await this.prepareCompletion(file);
    const result = await this.commitCompletion(manager, file, plan);
    if ('file' in result && result.won) await this.finishCompletion(file, plan);
    return result;
  }

  /** Phase 1 (no DB): validate the uploaded object and, for an image, store its re-encoded copy under a new key. */
  async prepareCompletion(file: StoredFile): Promise<CompletionPlan> {
    if (file.status !== FileStatus.PENDING) throw new BadRequestException('This upload is not pending.');
    // A REJECTION is a plan, not a throw: phase 2 must COMMIT the FAILED state (a throw would leave the row PENDING,
    // letting the same bad object be re-presented) and only then answer 400.
    if (file.expiresAt && file.expiresAt.getTime() < Date.now()) return { action: 'fail', message: 'This upload has expired.' };
    const head = await this.driver.head(file.objectKey);
    // No raw object: not uploaded yet, or a concurrent completion already promoted it and deleted the raw object.
    if (!head) return { action: 'reflect', message: 'The file has not been uploaded yet.' };
    if (head.sizeBytes !== file.sizeBytes) return { action: 'fail', message: 'The uploaded file does not match the declared size.' };
    const bytes = await this.driver.get(file.objectKey);
    if (!bytes) return { action: 'reflect', message: 'The file has not been uploaded yet.' };
    const kind = file.kind as FileKindType;
    let mimeType: string;
    let ext: string;
    try {
      ({ mimeType, ext } = this.validateContent(kind, bytes));
    } catch (error) {
      return { action: 'fail', message: error instanceof BadRequestException ? String(error.message) : 'The uploaded content is not valid.' };
    }
    if (mimeType !== file.mimeType) return { action: 'fail', message: 'The uploaded content does not match the declared type.' };
    if (FILE_KIND_RULES[kind].content !== 'image') {
      return { action: 'flip', sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, freshKey: null };
    }

    let fresh: Buffer;
    try {
      fresh = (await this.reencodeWithinCap(kind, bytes, mimeType, file.createdBy ?? undefined)).buffer;
    } catch (error) {
      // Unreadable or over a limit: the upload fails. Anything else (503 busy, an unexpected error) is thrown, so the row
      // stays PENDING with its raw object and the client may retry.
      if (error instanceof BadRequestException) return { action: 'fail', message: String(error.message) };
      throw error;
    }
    const sha256 = createHash('sha256').update(fresh).digest('hex');
    const freshKey = this.buildObjectKey({ organisationId: file.organisationId, workspaceId: file.workspaceId ?? null, kind, resourceId: file.resourceId, ext });
    const driver = this.driver;
    // A storage failure here is thrown (retryable): the row stays PENDING and the raw object stays for the retry.
    await driver.put(freshKey, fresh, { contentType: mimeType, sha256 });
    const freshHead = await driver.head(freshKey);
    if (!freshHead || freshHead.sizeBytes !== fresh.length) {
      await driver.delete(freshKey).catch(() => undefined);
      throw new StorageError(StorageErrorCode.UPLOAD_FAILED, 'The object could not be verified after upload.', true);
    }
    return { action: 'flip', sha256, sizeBytes: fresh.length, freshKey };
  }

  /** Phase 2 (in the caller's tenant transaction): apply the plan. `won` only for the call whose CAS flipped the row. */
  async commitCompletion(manager: EntityManager, file: StoredFile, plan: CompletionPlan): Promise<CompletionResult> {
    if (plan.action === 'fail') {
      const result = await this.failPendingOrReflectWinner(manager, file, plan.message);
      return 'file' in result ? { file: result.file, won: false } : result;
    }
    if (plan.action === 'reflect') return { file: (await this.reflectAvailableOrThrow(manager, file, plan.message)).file, won: false };
    const flipped = await manager
      .createQueryBuilder()
      .update(StoredFile)
      .set(
        plan.freshKey
          ? { status: FileStatus.AVAILABLE, sha256: plan.sha256, sizeBytes: plan.sizeBytes, objectKey: plan.freshKey, expiresAt: null }
          : { status: FileStatus.AVAILABLE, sha256: plan.sha256, expiresAt: null },
      )
      .where('id = :id AND status = :pending', { id: file.id, pending: FileStatus.PENDING })
      .execute();
    if (!flipped.affected) {
      // Lost the race — most likely a concurrent completeUpload (retry) or a cleanup claim beat this one to the row.
      // Only this call's own fresh copy is removed (no row will ever reference it); the winner owns everything else.
      if (plan.freshKey) await this.driver.delete(plan.freshKey).catch(() => undefined);
      return { file: (await this.reflectAvailableOrThrow(manager, file, 'This upload is not pending.')).file, won: false };
    }
    return { file: await manager.findOneByOrFail(StoredFile, { id: file.id }), won: true };
  }

  /**
   * After the winning transaction COMMITTED: the raw upload (with whatever metadata it carried) is never referenced again.
   * Best-effort: if this delete fails it is an unreferenced object that storage:reconcile reports, never something a read
   * path can reach.
   */
  async finishCompletion(file: StoredFile, plan: CompletionPlan): Promise<void> {
    if (plan.action !== 'flip' || !plan.freshKey) return;
    await this.driver.delete(file.objectKey).catch(() => this.logger.warn(JSON.stringify({ operation: 'delete-raw-upload', fileId: file.id, result: 'error' })));
  }

  /**
   * Phase 2 failed (the transaction rolled back, or its outcome is unknown): delete this call's fresh copy, but only after
   * re-reading the row (`manager`: a NEW tenant transaction) shows it does not reference that key. The re-read takes the
   * row lock: a phase-2 transaction whose COMMIT is still in flight (a client-side timeout or a dropped socket) holds that
   * lock from its CAS, so this waits for its real outcome instead of deleting a copy the row is about to reference. If the
   * re-read fails, nothing is deleted: an orphan is reconcilable, a row pointing at a deleted object is not.
   */
  async abandonCompletion(manager: EntityManager, file: StoredFile, plan: CompletionPlan): Promise<void> {
    if (plan.action !== 'flip' || !plan.freshKey) return;
    const current = await manager.findOne(StoredFile, { where: { id: file.id }, lock: { mode: 'pessimistic_write' } });
    if (current && current.objectKey === plan.freshKey) return;
    await this.driver.delete(plan.freshKey).catch(() => undefined);
  }

  /**
   * A concurrent call may already have won: reflect an AVAILABLE row, otherwise answer 400 with `message` (row unchanged).
   * The re-read takes the row lock (FOR UPDATE), so it waits for a winner that has flipped the row and deleted the raw
   * object but not yet committed, and then sees its committed outcome instead of a stale PENDING.
   */
  private async reflectAvailableOrThrow(manager: EntityManager, file: StoredFile, message: string): Promise<{ file: StoredFile }> {
    const current = await manager.findOne(StoredFile, { where: { id: file.id }, lock: { mode: 'pessimistic_write' } });
    if (current?.status === FileStatus.AVAILABLE) return { file: current };
    throw new BadRequestException(message);
  }

  /**
   * Atomic PENDING -> FAILED claim, and the ONLY path allowed to delete this
   * file's object as a validation/expiry failure. If a concurrent call (a
   * duplicate retry of the same request, or a `storage:reconcile`
   * stale-pending sweep) already won — the row is AVAILABLE or already
   * FAILED — this claims nothing and deletes nothing.
   *
   * A losing claim does not necessarily mean the upload actually failed: if
   * the winner flipped the row to AVAILABLE (e.g. a duplicate completeUpload
   * request that passed validation a moment earlier), the true outcome is
   * success, not the rejection this call was about to report. The caller
   * gets the CURRENT row back so it can answer with reality, never a stale
   * verdict that contradicts what's now committed.
   */
  private async failPendingOrReflectWinner(manager: EntityManager, file: StoredFile, rejectionMessage: string): Promise<{ file: StoredFile } | { rejected: string }> {
    const claimed = await manager
      .createQueryBuilder()
      .update(StoredFile)
      .set({ status: FileStatus.FAILED })
      .where('id = :id AND status = :pending', { id: file.id, pending: FileStatus.PENDING })
      .execute();
    if (claimed.affected) {
      await this.driver.delete(file.objectKey).catch(() => undefined);
      return { rejected: rejectionMessage };
    }
    const current = await manager.findOneByOrFail(StoredFile, { id: file.id });
    if (current.status === FileStatus.AVAILABLE) return { file: current };
    return { rejected: rejectionMessage };
  }

  // ---------------------------------------------------------------------------------------------- health / logging

  /** Write/read/delete a throwaway object — proves the configured driver is really reachable and writable. */
  async healthProbe(): Promise<void> {
    const key = `${normaliseKeyPrefix(this.env.get('STORAGE_KEY_PREFIX'))}.health/${randomUUID()}`;
    const body = Buffer.from('ok');
    await this.driver.put(key, body, { contentType: 'text/plain' });
    try {
      const back = await this.driver.get(key);
      if (!back || !back.equals(body)) throw new StorageError(StorageErrorCode.INTEGRITY_FAILED, 'Health probe read-back mismatch.', false);
    } finally {
      await this.driver.delete(key).catch(() => undefined);
    }
  }

  /** Structured, secret-free. Never includes the object key contents beyond the file id, nor URLs, nor bytes. */
  private logOp(operation: string, kind: FileKindType | string, driver: string, sizeBytes: number, startedAt: number, result: string, fileId?: string): void {
    this.logger.log(JSON.stringify({ operation, fileId, resourceKind: kind, storageDriver: driver, sizeBytes, durationMs: Date.now() - startedAt, result }));
  }
}

export { FileKind };
