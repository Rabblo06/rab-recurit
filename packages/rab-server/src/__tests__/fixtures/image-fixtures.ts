import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';

import sharp from 'sharp';

/**
 * Real, decodable test images for the §6e re-encode (engine/core-modules/storage/image-reencode.ts). Since uploads are
 * decoded, a "PNG" that is only the 8 magic bytes plus padding is now refused like any other unreadable file, so tests
 * that store an image need one of these.
 */

type Format = 'png' | 'jpeg' | 'webp';

/** A solid-colour image in the given format. Tiny (a few hundred bytes), deterministic. */
export async function solidImage(format: Format, width = 16, height = 12): Promise<Buffer> {
  const base = sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } });
  return (format === 'png' ? base.png() : format === 'jpeg' ? base.jpeg() : base.webp()).toBuffer();
}

/**
 * A small real PNG that carries metadata the re-encode must drop (an embedded Display P3 ICC profile), so the stored copy
 * is provably different from the upload: same picture, not the same bytes.
 */
export async function pngWithMetadata(width = 16, height = 12): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } }).png().withIccProfile('p3').toBuffer();
}

/**
 * A PNG of random (incompressible) pixels, so its encoded size is close to width × height × 3 bytes, before and after a
 * re-encode. For tests that need stored images of a known approximate size.
 */
export async function noisePng(width: number, height: number): Promise<Buffer> {
  return sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** The make/model strings written by `jpegWithGpsAndCamera`; a re-encoded copy must contain neither. */
export const TEST_CAMERA_MAKE = 'CrewflowTestCamMake';
export const TEST_CAMERA_MODEL = 'CrewflowTestModelX1';

/**
 * A 64×48 JPEG as a phone writes it: EXIF with camera make/model, a GPS block (51°30'N 0°7'W), and orientation 6
 * (rotate 90° to display), so the correctly oriented picture is 48×64.
 */
export async function jpegWithGpsAndCamera(): Promise<Buffer> {
  return sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 10, b: 10 } } })
    .jpeg()
    .withExif({
      IFD0: { Make: TEST_CAMERA_MAKE, Model: TEST_CAMERA_MODEL },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 0/1' },
    })
    .withMetadata({ orientation: 6 })
    .toBuffer();
}

/**
 * True when a JPEG carries an EXIF block whose IFD0 points at a GPS IFD (tag 0x8825). A small, self-contained parser
 * (JPEG markers -> APP1 "Exif" -> TIFF header -> IFD0 entries), so the test proves the location block itself is gone,
 * not just that some library reports no EXIF.
 */
export function jpegHasGpsIfd(jpeg: Buffer): boolean {
  let offset = 2; // after SOI
  while (offset + 4 <= jpeg.length && jpeg[offset] === 0xff) {
    const marker = jpeg[offset + 1]!;
    if (marker === 0xda || marker === 0xd9) return false; // start of scan / end of image: no more metadata segments
    const length = jpeg.readUInt16BE(offset + 2);
    const segment = jpeg.subarray(offset + 4, offset + 2 + length);
    if (marker === 0xe1 && segment.subarray(0, 6).equals(Buffer.from('Exif\0\0', 'binary'))) {
      const tiff = segment.subarray(6);
      const little = tiff.subarray(0, 2).toString('ascii') === 'II';
      const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
      const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
      const ifd0 = u32(4);
      const entries = u16(ifd0);
      for (let i = 0; i < entries; i += 1) if (u16(ifd0 + 2 + i * 12) === 0x8825) return true;
    }
    offset += 2 + length;
  }
  return false;
}

/**
 * A PNG whose IHDR (with a valid CRC) claims `width` × `height`, followed by an IDAT that is NOT valid compressed data.
 * Reading its header works; decoding it cannot. So a refusal that names the size proves the size was checked before any
 * decoding was attempted (a decompression-bomb check that runs only after decoding would fail differently, or too late).
 */
export function craftedPngHeader(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData) >>> 0);
    return Buffer.concat([length, typeAndData, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.from('not-zlib-compressed-pixel-data')),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
