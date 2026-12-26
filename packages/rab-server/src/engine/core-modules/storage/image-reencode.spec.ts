import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import sharp from 'sharp';

import {
  craftedPngHeader,
  jpegHasGpsIfd,
  jpegWithCommentXmpAndIptc,
  jpegWithGpsAndCamera,
  METADATA_MARKER,
  pngWithTextChunks,
  solidImage,
  TEST_CAMERA_MAKE,
  TEST_CAMERA_MODEL,
  webpWithExifAndXmp,
} from '../../../__tests__/fixtures/image-fixtures';
import { IMAGE_MAX_DECODED_BYTES, IMAGE_MAX_PIXELS, IMAGE_MAX_SIDE_PX, REENCODE_QUEUE_LIMITS, ReencodeQueue, reencodeImage } from './image-reencode';

const TOO_LARGE = /too large/;
const UNREADABLE = /could not be read/;

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException);
    return String((error as BadRequestException).message);
  }
  throw new Error('expected the image to be refused');
}

describe('§6e image re-encode (image-reencode.ts)', () => {
  it('a phone JPEG with GPS, camera make/model and an orientation tag comes back with no metadata at all, upright', async () => {
    const input = await jpegWithGpsAndCamera();
    // The fixture really carries what a phone writes.
    expect(jpegHasGpsIfd(input)).toBe(true);
    expect(input.includes(Buffer.from(TEST_CAMERA_MAKE))).toBe(true);
    expect((await sharp(input).metadata()).orientation).toBe(6);

    const out = await reencodeImage(input, 'image/jpeg');
    const meta = await sharp(out.buffer).metadata();
    expect(meta.format).toBe('jpeg');
    expect(out.mimeType).toBe('image/jpeg');
    expect(jpegHasGpsIfd(out.buffer)).toBe(false);
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    expect(out.buffer.includes(Buffer.from(TEST_CAMERA_MAKE))).toBe(false);
    expect(out.buffer.includes(Buffer.from(TEST_CAMERA_MODEL))).toBe(false);
    expect(out.buffer.includes(Buffer.from('Exif\0\0', 'binary'))).toBe(false);
    // The rotation was applied to the pixels before the tag was dropped: 64x48 with orientation 6 displays as 48x64.
    expect([meta.width, meta.height]).toEqual([48, 64]);
    expect(out.buffer.equals(input)).toBe(false);
  });

  it('a non-sRGB embedded colour profile (Display P3) is converted and removed', async () => {
    const input = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3080c0' } }).png().withIccProfile('p3').toBuffer();
    expect((await sharp(input).metadata()).hasProfile).toBe(true);
    const meta = await sharp((await reencodeImage(input, 'image/png')).buffer).metadata();
    expect(meta.hasProfile).toBe(false);
    expect(meta.space).toBe('srgb');
  });

  it('bytes appended after the image data (a polyglot payload) are not carried into the fresh copy', async () => {
    const input = Buffer.concat([await solidImage('png'), Buffer.from('<script>alert(1)</script>TRAILER')]);
    const out = await reencodeImage(input, 'image/png');
    expect(out.buffer.includes(Buffer.from('TRAILER'))).toBe(false);
    expect(out.buffer.includes(Buffer.from('<script>'))).toBe(false);
  });

  it.each([
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
  ] as const)('a valid %s is re-encoded in the same format with the same dimensions', async (format, mimeType) => {
    const input = await solidImage(format, 20, 10);
    const out = await reencodeImage(input, mimeType);
    const meta = await sharp(out.buffer).metadata();
    expect(meta.format).toBe(format);
    expect(out.mimeType).toBe(mimeType);
    expect([meta.width, meta.height, out.width, out.height]).toEqual([20, 10, 20, 10]);
  });

  it('a file is decoded only as the format its first bytes were sniffed as (a PNG presented as a JPEG is refused)', async () => {
    expect(await refusal(reencodeImage(await solidImage('png'), 'image/jpeg'))).toMatch(UNREADABLE);
    expect(await refusal(reencodeImage(await solidImage('jpeg'), 'image/webp'))).toMatch(UNREADABLE);
  });

  it('SVG, HTML and a script are refused even if presented with an image type (never handed to an SVG/other decoder)', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
    expect((await sharp(svg).metadata()).format).toBe('svg'); // libvips WOULD decode it: the format pin is what stops it
    expect(await refusal(reencodeImage(svg, 'image/png'))).toMatch(UNREADABLE);
    expect(await refusal(reencodeImage(Buffer.from('<!doctype html><script>alert(1)</script>'), 'image/png'))).toMatch(UNREADABLE);
    expect(await refusal(reencodeImage(Buffer.from('#!/bin/sh\necho pwned\n'), 'image/jpeg'))).toMatch(UNREADABLE);
    expect(await refusal(reencodeImage(await solidImage('png'), 'image/svg+xml'))).toMatch(UNREADABLE);
  });

  it('magic bytes with no real image behind them are refused (truncated / corrupt pixel data is never half-decoded)', async () => {
    const fake = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
    expect(await refusal(reencodeImage(fake, 'image/png'))).toMatch(UNREADABLE);
    const good = await solidImage('jpeg', 64, 64);
    expect(await refusal(reencodeImage(good.subarray(0, Math.floor(good.length / 2)), 'image/jpeg'))).toMatch(UNREADABLE);
  });

  it(`refuses an image over ${IMAGE_MAX_SIDE_PX} px on either side`, async () => {
    const wide = await sharp({ create: { width: IMAGE_MAX_SIDE_PX + 1, height: 1, channels: 3, background: '#000' } }).png().toBuffer();
    const tall = await sharp({ create: { width: 1, height: IMAGE_MAX_SIDE_PX + 1, channels: 3, background: '#000' } }).jpeg().toBuffer();
    expect(await refusal(reencodeImage(wide, 'image/png'))).toMatch(TOO_LARGE);
    expect(await refusal(reencodeImage(tall, 'image/jpeg'))).toMatch(TOO_LARGE);
    // Exactly at the side limit is fine.
    const edge = await sharp({ create: { width: IMAGE_MAX_SIDE_PX, height: 1, channels: 3, background: '#000' } }).png().toBuffer();
    await expect(reencodeImage(edge, 'image/png')).resolves.toMatchObject({ width: IMAGE_MAX_SIDE_PX, height: 1 });
  });

  it(`refuses a decompression bomb from its HEADER, before decoding: over ${IMAGE_MAX_PIXELS / 1e6} MP, or absurd sides`, async () => {
    // 7000 x 6000 = 42 MP: each side is allowed, the total is not. The pixel data is not even valid, so the size answer
    // proves the header was checked before any decode was attempted.
    expect(await refusal(reencodeImage(craftedPngHeader(7000, 6000), 'image/png'))).toMatch(TOO_LARGE);
    expect(await refusal(reencodeImage(craftedPngHeader(100_000, 100_000), 'image/png'))).toMatch(TOO_LARGE);
    // libpng itself may refuse a width this absurd while reading the header; either way it is refused, never decoded.
    expect(await refusal(reencodeImage(craftedPngHeader(2_000_000_000, 1), 'image/png'))).toMatch(/too large|could not be read/);
    // Control: a small header with the same broken pixel data fails at DECODE, with the generic answer.
    expect(await refusal(reencodeImage(craftedPngHeader(16, 16), 'image/png'))).toMatch(UNREADABLE);
  });

  it('every metadata carrier is dropped: PNG tEXt/iTXt/eXIf, JPEG COM/XMP/IPTC, WebP EXIF/XMP', async () => {
    const marker = Buffer.from(METADATA_MARKER);
    for (const [input, mime] of [
      [await pngWithTextChunks(), 'image/png'],
      [await jpegWithCommentXmpAndIptc(), 'image/jpeg'],
      [await webpWithExifAndXmp(), 'image/webp'],
    ] as const) {
      expect(input.includes(marker)).toBe(true); // the fixture really carries it
      const out = await reencodeImage(input, mime);
      expect(out.buffer.includes(marker)).toBe(false);
      const meta = await sharp(out.buffer).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(meta.iptc).toBeUndefined();
      expect(meta.comments ?? []).toEqual([]);
    }
  });

  it(`refuses, from the header, an image whose decoded pixels would exceed ${IMAGE_MAX_DECODED_BYTES / 1e6} MB (16-bit RGBA)`, async () => {
    // 7000 x 5000 = 35 MP is inside the pixel cap, but 16-bit RGBA needs 280 MB decoded. The pixel data is not valid, so
    // the answer proves the memory check ran before any decode.
    expect(await refusal(reencodeImage(craftedPngHeader(7000, 5000, { bitDepth: 16, colourType: 6 }), 'image/png'))).toMatch(/too large to process/);
    // Control: the same size at 8-bit RGB (105 MB) passes the header checks and fails only at decode.
    expect(await refusal(reencodeImage(craftedPngHeader(7000, 5000), 'image/png'))).toMatch(UNREADABLE);
  });

  it('parallel re-encodes up to the queue capacity (2 running + 4 waiting) all complete', async () => {
    const inputs = await Promise.all(Array.from({ length: 6 }, () => solidImage('webp', 32, 32)));
    const outs = await Promise.all(inputs.map((input) => reencodeImage(input, 'image/webp')));
    expect(outs).toHaveLength(6);
    for (const out of outs) expect(out.buffer.length).toBeGreaterThan(0);
  });
});

describe('§6e re-encode queue (ReencodeQueue)', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };
  const tick = () => new Promise((r) => setImmediate(r));
  const limits = { maxRunning: 2, maxWaiting: 2, maxPerOwner: 10, waitTimeoutMs: 60_000, memoryBudgetBytes: 100 };

  it('the process-wide limits are the reviewed ones', () => {
    expect(REENCODE_QUEUE_LIMITS).toEqual({ maxRunning: 2, maxWaiting: 4, maxPerOwner: 2, waitTimeoutMs: 10_000, memoryBudgetBytes: 400_000_000 });
  });

  it('runs at most maxRunning at once, admits waiters in arrival order, and refuses one more waiter with 503', async () => {
    const queue = new ReencodeQueue(limits);
    const gates = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    const jobs = gates.map((gate, i) => queue.run(1, async () => {
      started.push(i);
      await gate.promise;
      return i;
    }));
    await tick();
    expect(started).toEqual([0, 1]);
    expect(queue.stats).toEqual({ running: 2, waiting: 2, usedBytes: 2, owners: 0 });
    // The queue is full: the next one is refused at once, and it never runs.
    const refused = queue.run(1, async () => started.push(99));
    await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(refused).rejects.toMatchObject({ status: 503 });
    gates[1]!.resolve();
    await jobs[1];
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates[0]!.resolve();
    gates[2]!.resolve();
    gates[3]!.resolve();
    expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3]);
    expect(started).not.toContain(99);
    expect(queue.stats).toEqual({ running: 0, waiting: 0, usedBytes: 0, owners: 0 });
  });

  it('a waiter that waits longer than waitTimeoutMs is refused with 503 and never runs', async () => {
    const queue = new ReencodeQueue({ ...limits, maxRunning: 1, waitTimeoutMs: 20 });
    const gate = deferred();
    const first = queue.run(1, () => gate.promise);
    let ran = false;
    await expect(queue.run(1, async () => (ran = true))).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(ran).toBe(false);
    expect(queue.stats.waiting).toBe(0);
    gate.resolve();
    await first;
  });

  it('the memory budget serialises big images even when a slot is free; a lone image over the budget still runs', async () => {
    const queue = new ReencodeQueue(limits);
    const gate = deferred();
    const started: string[] = [];
    const big1 = queue.run(70, async () => {
      started.push('big1');
      await gate.promise;
    });
    const big2 = queue.run(70, async () => {
      started.push('big2');
    });
    await tick();
    expect(started).toEqual(['big1']); // 70 + 70 > 100: waits although only one of two slots is used
    gate.resolve();
    await Promise.all([big1, big2]);
    expect(started).toEqual(['big1', 'big2']);
    await queue.run(1_000, async () => started.push('huge')); // clamped to the budget, runs alone
    expect(started).toContain('huge');
  });

  it('a failing job releases its slot and memory', async () => {
    const queue = new ReencodeQueue(limits);
    await expect(queue.run(50, async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(queue.stats).toEqual({ running: 0, waiting: 0, usedBytes: 0, owners: 0 });
  });

  it('one owner can have at most maxPerOwner jobs running or waiting; others still get in; the count is released', async () => {
    const queue = new ReencodeQueue({ ...limits, maxRunning: 1, maxWaiting: 4, maxPerOwner: 2 });
    const gate = deferred();
    const a1 = queue.run(1, () => gate.promise, 'user-a');
    const a2 = queue.run(1, async () => 'a2', 'user-a'); // waits
    await expect(queue.run(1, async () => 'a3', 'user-a')).rejects.toBeInstanceOf(ServiceUnavailableException);
    const b1 = queue.run(1, async () => 'b1', 'user-b'); // another user still queues
    expect(queue.stats.waiting).toBe(2);
    gate.resolve();
    await a1;
    expect(await a2).toBe('a2');
    expect(await b1).toBe('b1');
    expect(queue.stats).toEqual({ running: 0, waiting: 0, usedBytes: 0, owners: 0 });
    expect(await queue.run(1, async () => 'a4', 'user-a')).toBe('a4'); // released: user A may upload again
  });

  it('an owner refused by the global queue (full) does not leak its per-owner count', async () => {
    const queue = new ReencodeQueue({ ...limits, maxRunning: 1, maxWaiting: 0, maxPerOwner: 1 });
    const gate = deferred();
    const first = queue.run(1, () => gate.promise, 'user-a');
    await expect(queue.run(1, async () => 0, 'user-b')).rejects.toBeInstanceOf(ServiceUnavailableException);
    gate.resolve();
    await first;
    expect(queue.stats.owners).toBe(0);
    expect(await queue.run(1, async () => 'b', 'user-b')).toBe('b');
  });
});
