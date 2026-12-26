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
export function craftedPngHeader(width: number, height: number, options: { bitDepth?: 8 | 16; colourType?: 2 | 6 } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = options.bitDepth ?? 8; // bit depth
  ihdr[9] = options.colourType ?? 2; // 2 = truecolour (RGB), 6 = truecolour with alpha (RGBA)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', Buffer.from('not-zlib-compressed-pixel-data')),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

/** A string planted in every metadata carrier below; a re-encoded copy must not contain it anywhere. */
export const METADATA_MARKER = 'CrewflowHiddenMetadata';
const XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>${METADATA_MARKER}</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>`;

/** A real PNG carrying tEXt, iTXt (XMP) and eXIf (a valid empty TIFF IFD followed by the marker) chunks, each holding METADATA_MARKER, inserted after IHDR. */
export async function pngWithTextChunks(): Promise<Buffer> {
  const png = await solidImage('png');
  const afterIhdr = 8 + 25; // signature + IHDR chunk (length + type + 13 data bytes + CRC)
  const exif = Buffer.concat([Buffer.from('MM\0*\0\0\0\x08\0\0\0\0\0\0', 'binary'), Buffer.from(METADATA_MARKER)]);
  return Buffer.concat([
    png.subarray(0, afterIhdr),
    pngChunk('tEXt', Buffer.from(`Comment\0${METADATA_MARKER}`, 'latin1')),
    pngChunk('iTXt', Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), Buffer.from(XMP, 'utf8')])),
    pngChunk('eXIf', exif),
    png.subarray(afterIhdr),
  ]);
}

/** A real JPEG carrying a COM comment, an XMP APP1 and an IPTC APP13 segment, each holding METADATA_MARKER. */
export async function jpegWithCommentXmpAndIptc(): Promise<Buffer> {
  const jpeg = await solidImage('jpeg');
  const segment = (marker: number, payload: Buffer) => {
    const header = Buffer.from([0xff, marker, 0, 0]);
    header.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([header, payload]);
  };
  return Buffer.concat([
    jpeg.subarray(0, 2), // SOI
    segment(0xfe, Buffer.from(METADATA_MARKER)),
    segment(0xe1, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(XMP, 'utf8')])),
    segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0\0', 'latin1'), Buffer.from(`8BIM\x04\x04\0\0${METADATA_MARKER}`, 'latin1')])),
    jpeg.subarray(2),
  ]);
}

/** A real WebP carrying EXIF (camera make) and XMP chunks, each holding METADATA_MARKER. */
export async function webpWithExifAndXmp(): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 12, channels: 3, background: { r: 10, g: 200, b: 10 } } })
    .webp()
    .withExif({ IFD0: { Make: METADATA_MARKER } })
    .withXmp(XMP)
    .toBuffer();
}
