import { memoryStorage } from 'multer';

/**
 * PHASE 11 / DEP-01 — `multer` itself is pinned safe in `rab-server`'s own
 * `package.json` (`^2.3.0`, resolving to 2.4.0), but `@nestjs/platform-express`
 * (which `FileInterceptor` below comes from) hard-pins its OWN nested copy
 * to the vulnerable `2.2.0` with no semver range at all — a plain dependency
 * bump in `rab-server` alone does NOT reach the copy `FileInterceptor`
 * actually calls internally. The root `package.json`'s `resolutions` field
 * (`"multer": "2.4.0"`) forces every resolution in the workspace, including
 * that nested one, to the patched version — the "correct parent dependency
 * resolution mechanism" this needed, not a version this app calls directly
 * but must still control.
 *
 * Shared Multer options for every current single-image
 * upload route (profile avatar, workspace logo, manager-workspace logo).
 * All three are identical in shape today (one small image, no other form
 * fields) — extracted so the limits stay in exactly one place rather than
 * drifting across three near-duplicate literals.
 *
 * `fileSize` alone (the only limit this repo set before Phase 11) bounds
 * how large the ONE accepted file may be, but leaves every other multipart
 * dimension at Multer's own default of `Infinity` — including
 * `fieldNestingDepth`/`fieldArrayIndexLimit`, the two fields
 * CVE-2026-77078/CVE-2026-82333 exploit via crafted bracket-notation field
 * names (e.g. `x[4294967294]`) sent alongside (or instead of) the actual
 * file part. None of these routes expect ANY non-file field, still less a
 * nested or array-indexed one, so every one of these is set to the
 * tightest value that still accepts a single plain file part:
 *
 * - `files: 1` — exactly one file part.
 * - `fields: 0` — no non-file form fields at all.
 * - `parts: 2` — `files` and `fields` above already cap each dimension
 *   individually; this is a loose outer bound, not a tight one — Busboy's
 *   own part-counting for a single-file, zero-field request empirically
 *   needs headroom of one beyond the "1 file" a naive reading of `parts`
 *   would suggest (confirmed via this phase's own integration test:
 *   `parts: 1` rejected a genuinely valid single-file upload with "Too many
 *   parts"). `files`/`fields` remain the real, tight controls.
 * - `fieldNestingDepth: 0` / `fieldArrayIndexLimit: 0` — no bracket-notation
 *   field names whatsoever (closes CVE-2026-77078/CVE-2026-82333 for these
 *   routes independently of the Multer version fix, as defense in depth).
 */
export function singleImageUploadOptions(maxBytes: number) {
  return {
    storage: memoryStorage(),
    limits: {
      fileSize: maxBytes,
      files: 1,
      fields: 0,
      parts: 2,
      fieldNestingDepth: 0,
      fieldArrayIndexLimit: 0,
    },
  };
}

/**
 * §6e: rate limit on the six image upload routes (profile avatar, staff avatar, Venue Manager avatar, workspace logo,
 * organisation logo, venue photo). Every accepted image is decoded and re-encoded, so these routes cost far more CPU and
 * memory than an ordinary request; the per-user queue cap in image-reencode.ts bounds concurrency, this bounds the rate.
 * Same named tier ('default'), so for these handlers it replaces the global 120/min with 10/min. Like every @Throttle in
 * this app it counts per route and per client IP (nest/throttler keys on controller + handler + tracker), so one IP can
 * reach 10 a minute on each of the six routes, not 10 in total.
 */
export const IMAGE_UPLOAD_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

/** Profile picture (JPEG/PNG/WebP), re-encoded before storing (image-reencode.ts). Matches FILE_KIND_RULES.PROFILE_IMAGE (§6e: 5 MB, was 10 MB). */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
/** Provider payslip PDF. Matches FILE_KIND_RULES.PAYSLIP_PDF; FileService.validateContent re-checks the bytes (%PDF-). */
export const PAYSLIP_MAX_BYTES = 10 * 1024 * 1024;
/** Organisation / workspace logo (JPEG/PNG/WebP), re-encoded before storing. Matches FILE_KIND_RULES.*_LOGO (§6e: 5 MB, was 10 MB). */
export const LOGO_MAX_BYTES = 5 * 1024 * 1024;
/** Venue profile photo (JPEG/PNG/WebP). Matches FILE_KIND_RULES.VENUE_PHOTO; FileService.validateContent re-checks the bytes. */
export const VENUE_PHOTO_MAX_BYTES = 5 * 1024 * 1024;

/** Staff document (PDF / PNG / JPEG). Matches FILE_KIND_RULES.STAFF_DOCUMENT; FileService.validateContent re-checks the bytes. */
export const STAFF_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * One file part plus up to `maxFields` short, flat text fields (a document upload's type and dates). Same CVE hardening as
 * singleImageUploadOptions: no nested or array-indexed field names, tight per-field size, a loose outer `parts` bound
 * (Busboy needs one part of headroom, see above). The DTO (forbidNonWhitelisted) decides which field NAMES are allowed.
 */
export function singleDocumentUploadOptions(maxBytes: number, maxFields: number) {
  return {
    storage: memoryStorage(),
    limits: {
      fileSize: maxBytes,
      files: 1,
      fields: maxFields,
      fieldSize: 200,
      fieldNameSize: 50,
      parts: maxFields + 2,
      fieldNestingDepth: 0,
      fieldArrayIndexLimit: 0,
    },
  };
}
