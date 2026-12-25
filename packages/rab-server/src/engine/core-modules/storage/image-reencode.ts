import { BadRequestException } from '@nestjs/common';
import sharp, { type Metadata, type OutputInfo } from 'sharp';

/**
 * §6e: every uploaded image (profile picture, logo, venue photo) is decoded and saved as a FRESH copy before it is
 * stored, so nothing the uploader's device wrote into the file survives: EXIF (GPS position, camera make/model/serial,
 * capture time), XMP, IPTC, PNG text chunks, embedded ICC profiles, trailing bytes after the image data, and anything
 * smuggled into a polyglot file. Only the decoded pixels are re-encoded, in the same format as the upload.
 *
 * Order (FileService): first-bytes sniff (image-sniff.ts) -> THIS (header check, then decode + re-encode) -> hash and size
 * of the fresh copy -> store. The original bytes are never stored.
 *
 * Decompression bombs: the width and height are read from the image HEADER (sharp `metadata()`, which decodes no pixel
 * data) and refused above IMAGE_MAX_SIDE_PX on either side or IMAGE_MAX_PIXELS in total BEFORE anything is decoded.
 * `limitInputPixels` repeats the pixel cap inside libvips as a second, independent check.
 */
export const IMAGE_MAX_SIDE_PX = 8000;
export const IMAGE_MAX_PIXELS = 40_000_000;
/** Re-encodes running at once in this process; the rest wait. Bounds native (libvips) memory under parallel uploads. */
const MAX_CONCURRENT_REENCODES = 2;

type ImageFormat = 'jpeg' | 'png' | 'webp';
const FORMAT_FOR_MIME: Readonly<Record<string, ImageFormat>> = Object.freeze({
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
});

const UNREADABLE = 'The image could not be read. Please upload a PNG, JPG or WEBP image.';
const TOO_LARGE = `The image is too large. It must be at most ${IMAGE_MAX_SIDE_PX} pixels wide and high, and at most ${IMAGE_MAX_PIXELS / 1_000_000} megapixels.`;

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

let activeReencodes = 0;
const waitingReencodes: Array<() => void> = [];

/** A tiny FIFO semaphore; a finishing job hands its slot straight to the next waiter, so the cap is never exceeded. */
async function withReencodeSlot<T>(job: () => Promise<T>): Promise<T> {
  if (activeReencodes < MAX_CONCURRENT_REENCODES) activeReencodes += 1;
  else await new Promise<void>((resolve) => waitingReencodes.push(resolve));
  try {
    return await job();
  } finally {
    const next = waitingReencodes.shift();
    if (next) next();
    else activeReencodes -= 1;
  }
}

/**
 * Header-only check: the decoder sharp would use must be the one the first-bytes sniff chose (a file cannot be sniffed as
 * PNG and decoded as something else), and the dimensions must be inside the caps. Throws 400 otherwise.
 */
export async function assertImageHeaderWithinLimits(input: Buffer, sniffedMimeType: string): Promise<{ format: ImageFormat; width: number; height: number }> {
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
  return { format, width, height };
}

/**
 * Decode, apply the EXIF orientation to the pixels (so the photo still shows the right way up once the tag is gone),
 * convert to sRGB and encode a fresh copy in the SAME format. sharp's default output keeps no metadata at all
 * (no EXIF/XMP/IPTC/ICC); `keepMetadata`/`withMetadata`/`keepExif`/`keepIccProfile` are never called here.
 */
export async function reencodeImage(input: Buffer, sniffedMimeType: string): Promise<ReencodedImage> {
  const { format } = await assertImageHeaderWithinLimits(input, sniffedMimeType);
  return withReencodeSlot(async () => {
    const pipeline = sharp(input, { ...INPUT_OPTIONS, autoOrient: true }).toColourspace('srgb');
    const encoded =
      format === 'jpeg'
        ? pipeline.jpeg({ quality: 90 })
        : format === 'png'
          ? pipeline.png()
          : pipeline.webp({ quality: 90 });
    let result: { data: Buffer; info: OutputInfo };
    try {
      result = await encoded.toBuffer({ resolveWithObject: true });
    } catch {
      throw new BadRequestException(UNREADABLE);
    }
    if (result.data.length === 0 || result.info.format !== format) throw new BadRequestException(UNREADABLE);
    return { buffer: result.data, mimeType: sniffedMimeType, width: result.info.width, height: result.info.height };
  });
}
