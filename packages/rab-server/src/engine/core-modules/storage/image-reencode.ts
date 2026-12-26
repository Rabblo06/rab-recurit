import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import sharp, { type Metadata, type OutputInfo } from 'sharp';

/**
 * §6e: every uploaded image (profile picture, logo, venue photo) is decoded and saved as a FRESH copy before it is
 * stored, so nothing the uploader's device wrote into the file survives: EXIF (GPS position, camera make/model/serial,
 * capture time), XMP, IPTC, PNG text chunks, embedded ICC profiles, trailing bytes after the image data, and anything
 * smuggled into a polyglot file. Only the decoded pixels are re-encoded, in the same format as the upload.
 *
 * Order (FileService): first-bytes sniff (image-sniff.ts) -> THIS (header check, then decode + re-encode) -> hash and size
 * of the fresh copy -> store. The original bytes are never stored. Callers run this BEFORE opening a database
 * transaction (FileService.prepareImageUpload / prepareCompletion), so no DB connection or row lock is held while
 * libvips works.
 *
 * Decompression bombs: the width, height, band count and sample depth are read from the image HEADER (sharp
 * `metadata()`, which decodes no pixel data) and refused above IMAGE_MAX_SIDE_PX on either side, IMAGE_MAX_PIXELS in
 * total, or IMAGE_MAX_DECODED_BYTES of decoded pixels BEFORE anything is decoded. `limitInputPixels` repeats the pixel
 * cap inside libvips as a second, independent check, and `timeout` stops a pipeline that runs too long.
 */
export const IMAGE_MAX_SIDE_PX = 8000;
export const IMAGE_MAX_PIXELS = 40_000_000;
/**
 * Decoded pixel memory one image may need: width x height x bands x bytes per sample. 40 MP of 8-bit RGBA or CMYK fits
 * (160 MB); a 16-bit or 32-bit image that large does not. Bounds the per-image libvips allocation in a 1 GB API container.
 */
export const IMAGE_MAX_DECODED_BYTES = 160_000_000;
/**
 * Peak process memory of one re-encode, as a multiple of its decoded pixel bytes. Measured 2026-12-25 with sharp 0.35.6
 * (libvips 8.18) at 40 MP, auto-orient on: PNG RGBA 1.1x, JPEG CMYK 2.3x, WebP RGB 2.7x (decoded copy plus the rotate
 * and encode buffers). Rounded up, so the memory budget below bounds real RSS, not just the pixel buffer.
 */
export const REENCODE_MEMORY_FACTOR = 3;
/** Wall-clock limit for one decode + re-encode inside libvips (sharp `timeout`). */
export const REENCODE_TIMEOUT_SECONDS = 10;

/** Process-wide limits for the re-encode queue. */
export const REENCODE_QUEUE_LIMITS = Object.freeze({
  /** Re-encodes running at once. Each uses one libuv thread, so argon2, fs and DNS keep the rest of the pool. */
  maxRunning: 2,
  /** Re-encodes allowed to wait for a slot; one more is refused at once with 503. */
  maxWaiting: 4,
  /** Re-encodes one owner (uploading user) may have running or waiting at once; one more is refused with 503. */
  maxPerOwner: 2,
  /** How long a waiting re-encode may wait for a slot before it is refused with 503. */
  waitTimeoutMs: 10_000,
  /**
   * Total estimated peak memory (decoded bytes x REENCODE_MEMORY_FACTOR) of the re-encodes running at once; a big image
   * waits until it fits, and one larger than the whole budget runs alone. 400 MB: a single 40 MP image (up to about
   * 360 MB measured) at a time, inside the API's 1 GB container next to the Node heap.
   */
  memoryBudgetBytes: 400_000_000,
});

type ImageFormat = 'jpeg' | 'png' | 'webp';
const FORMAT_FOR_MIME: Readonly<Record<string, ImageFormat>> = Object.freeze({
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
});

const BYTES_PER_SAMPLE: Readonly<Record<string, number>> = Object.freeze({
  uchar: 1,
  char: 1,
  ushort: 2,
  short: 2,
  uint: 4,
  int: 4,
  float: 4,
  complex: 8,
  double: 8,
  dpcomplex: 16,
});

const UNREADABLE = 'The image could not be read. Please upload a PNG, JPG or WEBP image.';
const TOO_LARGE = `The image is too large. It must be at most ${IMAGE_MAX_SIDE_PX} pixels wide and high, and at most ${IMAGE_MAX_PIXELS / 1_000_000} megapixels.`;
const TOO_HEAVY = 'The image is too large to process. Please upload a smaller image, saved as a standard 8-bit PNG, JPG or WEBP.';
const TOO_SLOW = 'The image took too long to process. Please upload a smaller image.';
const BUSY = { code: 'IMAGE_PROCESSING_BUSY', message: 'Image processing is busy right now. Please try again in a moment.' };

// No libvips operation cache (every upload is new bytes, a cache only holds memory) and one libvips thread per image.
sharp.cache(false);
sharp.concurrency(1);

/**
 * `failOn: 'warning'`: sharp's recommended setting for untrusted input, so truncated or corrupt pixel data is refused, not
 * half-decoded. `pages: 1`: only the first frame of an animated WebP/PNG is kept (a still image, like every other upload).
 */
const INPUT_OPTIONS = { failOn: 'warning', limitInputPixels: IMAGE_MAX_PIXELS, pages: 1 } as const;
/**
 * The header read decodes no pixel data, so it needs no pixel limit of its own; leaving libvips' limit off here lets the
 * explicit width/height/megapixel check below give the plain "too large" answer instead of a generic read error.
 */
const HEADER_OPTIONS = { failOn: 'warning', limitInputPixels: false, pages: 1 } as const;

export interface ReencodedImage {
  buffer: Buffer;
  mimeType: string;
  width: number;
  height: number;
}

export interface ImageHeader {
  format: ImageFormat;
  width: number;
  height: number;
  /** width x height x bands x bytes per sample: the pixel memory a full decode needs. */
  decodedBytes: number;
}

interface Waiter {
  weight: number;
  admit: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A bounded FIFO queue, weighted by estimated decoded bytes. A job runs when fewer than `maxRunning` are running AND its
 * weight fits the remaining memory budget (a job always runs when nothing else is running). Waiters are admitted strictly
 * in arrival order (a small job never overtakes a big one, so nothing starves). A job that finds `maxWaiting` already
 * waiting, or waits longer than `waitTimeoutMs`, is refused with 503 and never runs.
 */
export class ReencodeQueue {
  private running = 0;
  private usedBytes = 0;
  private readonly waiting: Waiter[] = [];
  private readonly perOwner = new Map<string, number>();

  constructor(private readonly limits: { maxRunning: number; maxWaiting: number; maxPerOwner: number; waitTimeoutMs: number; memoryBudgetBytes: number }) {}

  get stats(): { running: number; waiting: number; usedBytes: number; owners: number } {
    return { running: this.running, waiting: this.waiting.length, usedBytes: this.usedBytes, owners: this.perOwner.size };
  }

  /** `ownerKey`: who the job is for (the uploading user); at most `maxPerOwner` of one owner's jobs run or wait at once. */
  async run<T>(weightBytes: number, job: () => Promise<T>, ownerKey?: string): Promise<T> {
    if (ownerKey !== undefined) {
      const mine = this.perOwner.get(ownerKey) ?? 0;
      if (mine >= this.limits.maxPerOwner) throw new ServiceUnavailableException(BUSY);
      this.perOwner.set(ownerKey, mine + 1);
    }
    try {
      return await this.runUnkeyed(weightBytes, job);
    } finally {
      if (ownerKey !== undefined) {
        const left = (this.perOwner.get(ownerKey) ?? 1) - 1;
        if (left > 0) this.perOwner.set(ownerKey, left);
        else this.perOwner.delete(ownerKey);
      }
    }
  }

  private async runUnkeyed<T>(weightBytes: number, job: () => Promise<T>): Promise<T> {
    const weight = Math.max(0, Math.min(weightBytes, this.limits.memoryBudgetBytes));
    if (this.waiting.length === 0 && this.fits(weight)) {
      this.take(weight);
    } else {
      if (this.waiting.length >= this.limits.maxWaiting) throw new ServiceUnavailableException(BUSY);
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          weight,
          admit: () => {
            clearTimeout(waiter.timer);
            resolve();
          },
          timer: setTimeout(() => {
            const index = this.waiting.indexOf(waiter);
            if (index >= 0) this.waiting.splice(index, 1);
            reject(new ServiceUnavailableException(BUSY));
            // The head may have been the one blocking a smaller job behind it.
            this.admitWaiting();
          }, this.limits.waitTimeoutMs),
        };
        // A waiting upload must never keep the process alive on its own (shutdown, tests).
        waiter.timer.unref?.();
        this.waiting.push(waiter);
      });
    }
    try {
      return await job();
    } finally {
      this.running -= 1;
      this.usedBytes -= weight;
      this.admitWaiting();
    }
  }

  private fits(weight: number): boolean {
    if (this.running >= this.limits.maxRunning) return false;
    return this.running === 0 || this.usedBytes + weight <= this.limits.memoryBudgetBytes;
  }

  private take(weight: number): void {
    this.running += 1;
    this.usedBytes += weight;
  }

  private admitWaiting(): void {
    while (this.waiting.length > 0 && this.fits(this.waiting[0]!.weight)) {
      const next = this.waiting.shift()!;
      this.take(next.weight);
      next.admit();
    }
  }
}

const queue = new ReencodeQueue(REENCODE_QUEUE_LIMITS);

/**
 * Header-only check: the decoder sharp would use must be the one the first-bytes sniff chose (a file cannot be sniffed as
 * PNG and decoded as something else), and the dimensions and decoded size must be inside the caps. Throws 400 otherwise.
 */
export async function assertImageHeaderWithinLimits(input: Buffer, sniffedMimeType: string): Promise<ImageHeader> {
  const format = FORMAT_FOR_MIME[sniffedMimeType];
  if (!format) throw new BadRequestException(UNREADABLE);
  let header: Metadata;
  try {
    header = await sharp(input, HEADER_OPTIONS).metadata();
  } catch {
    throw new BadRequestException(UNREADABLE);
  }
  if (header.format !== format) throw new BadRequestException(UNREADABLE);
  const width = header.width ?? 0;
  const height = header.height ?? 0;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new BadRequestException(UNREADABLE);
  if (width > IMAGE_MAX_SIDE_PX || height > IMAGE_MAX_SIDE_PX || width * height > IMAGE_MAX_PIXELS) throw new BadRequestException(TOO_LARGE);
  const bands = Number(header.channels ?? 0);
  const bytesPerSample = BYTES_PER_SAMPLE[header.depth ?? ''];
  // Unknown depth or band count: refuse rather than guess the memory it would need.
  if (!bytesPerSample || !Number.isInteger(bands) || bands < 1 || bands > 4) throw new BadRequestException(UNREADABLE);
  const decodedBytes = width * height * bands * bytesPerSample;
  if (decodedBytes > IMAGE_MAX_DECODED_BYTES) throw new BadRequestException(TOO_HEAVY);
  return { format, width, height, decodedBytes };
}

/**
 * Decode, apply the EXIF orientation to the pixels (so the photo still shows the right way up once the tag is gone),
 * convert to sRGB and encode a fresh copy in the SAME format. sharp's default output keeps no metadata at all
 * (no EXIF/XMP/IPTC/ICC); `keepMetadata`/`withMetadata`/`keepExif`/`keepIccProfile` are never called here.
 *
 * Throws 400 for an image that is unreadable or over a limit, and 503 (ServiceUnavailableException) when the process is
 * already re-encoding as much as it allows: the caller has stored nothing and may try again.
 */
export async function reencodeImage(input: Buffer, sniffedMimeType: string, options: { ownerKey?: string } = {}): Promise<ReencodedImage> {
  const { format, decodedBytes } = await assertImageHeaderWithinLimits(input, sniffedMimeType);
  return queue.run(decodedBytes * REENCODE_MEMORY_FACTOR, async () => {
    const pipeline = sharp(input, { ...INPUT_OPTIONS, autoOrient: true })
      .toColourspace('srgb')
      .timeout({ seconds: REENCODE_TIMEOUT_SECONDS });
    const encoded =
      format === 'jpeg'
        ? pipeline.jpeg({ quality: 90 })
        : format === 'png'
          ? pipeline.png()
          : pipeline.webp({ quality: 90 });
    let result: { data: Buffer; info: OutputInfo };
    try {
      result = await encoded.toBuffer({ resolveWithObject: true });
    } catch (error) {
      if (error instanceof Error && /timeout/i.test(error.message)) throw new BadRequestException(TOO_SLOW);
      throw new BadRequestException(UNREADABLE);
    }
    if (result.data.length === 0 || result.info.format !== format) throw new BadRequestException(UNREADABLE);
    return { buffer: result.data, mimeType: sniffedMimeType, width: result.info.width, height: result.info.height };
  }, options.ownerKey);
}
