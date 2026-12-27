import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  STICKER_RULES,
  checkOutgoingMedia,
  mp4Codecs,
  sessionMediaBody,
  sniffMime,
  stickerProblem,
  videoProblem,
  webpInfo,
} from './media';

const enc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];

/** A WebP header with one chunk and padding up to `size` bytes. */
function webp(chunk: string, data: number[], size = 64): Uint8Array {
  const b = new Uint8Array(Math.max(size, 20 + data.length));
  b.set([
    ...enc('RIFF'),
    ...le32(b.length - 8),
    ...enc('WEBP'),
    ...enc(chunk),
    ...le32(data.length),
  ]);
  b.set(data, 20);
  return b;
}
const vp8 = (w: number, h: number, size?: number) =>
  webp('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, w & 0xff, w >> 8, h & 0xff, h >> 8], size);
const vp8l = (w: number, h: number) => {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return webp('VP8L', [0x2f, ...le32(bits)]);
};
const vp8x = (w: number, h: number, animated: boolean, size?: number) =>
  webp(
    'VP8X',
    [
      animated ? 0x12 : 0x10,
      0,
      0,
      0,
      (w - 1) & 0xff,
      ((w - 1) >> 8) & 0xff,
      0,
      (h - 1) & 0xff,
      ((h - 1) >> 8) & 0xff,
      0,
    ],
    size,
  );

/** An MP4 with an "ftyp" box and one "stsd" box per sample entry code. */
function mp4(brand: string, codes: string[], pad = 0): Uint8Array {
  const parts: number[] = [...le32(0).reverse(), ...enc('ftyp'), ...enc(brand), 0, 0, 0, 0];
  parts[3] = 16;
  for (const c of codes)
    parts.push(
      0,
      0,
      0,
      32,
      ...enc('stsd'),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      16,
      ...enc(c),
      0,
      0,
      0,
      0,
    );
  const b = new Uint8Array(parts.length + pad);
  b.set(parts);
  return b;
}

describe('stickers (WebP)', () => {
  it('reads width, height and animation from VP8, VP8L and VP8X headers', () => {
    expect(webpInfo(vp8(512, 512))).toEqual({ width: 512, height: 512, animated: false });
    expect(webpInfo(vp8l(300, 200))).toEqual({ width: 300, height: 200, animated: false });
    expect(webpInfo(vp8x(512, 512, true))).toEqual({ width: 512, height: 512, animated: true });
    expect(webpInfo(new Uint8Array(40))).toBeNull();
    expect(sniffMime(vp8(512, 512))).toBe('image/webp');
  });

  it('needs exactly 512×512, 100 KB still or 500 KB animated', () => {
    expect(stickerProblem(vp8(512, 512))).toBeNull();
    expect(stickerProblem(vp8l(300, 200))).toMatch(/exactly 512×512.*300×200/);
    expect(stickerProblem(vp8(512, 512, STICKER_RULES.staticBytes + 1))).toMatch(
      /100 KB for still/,
    );
    expect(stickerProblem(vp8x(512, 512, true, STICKER_RULES.staticBytes + 1))).toBeNull();
    expect(stickerProblem(vp8x(512, 512, true, STICKER_RULES.animatedBytes + 1))).toMatch(
      /500 KB for animated/,
    );
    expect(checkOutgoingMedia({ bytes: vp8(512, 512), name: 'hi' })).toEqual({
      ok: true,
      mime: 'image/webp',
      kind: 'sticker',
      filename: 'hi.webp',
    });
    expect(checkOutgoingMedia({ bytes: vp8(256, 256) })).toMatchObject({ ok: false });
  });

  it('accepts every built-in sticker', () => {
    for (const name of ['smile', 'heart', 'thumbs-up', 'done', 'thank-you']) {
      const path = fileURLToPath(
        new URL(`../../../apps/web/public/stickers/${name}.webp`, import.meta.url),
      );
      const bytes = new Uint8Array(readFileSync(path));
      expect(stickerProblem(bytes), name).toBeNull();
      expect(bytes.length).toBeLessThan(STICKER_RULES.staticBytes);
    }
  });
});

describe('videos', () => {
  it('sniffs MP4 and 3GP and reads the track codecs', () => {
    expect(sniffMime(mp4('isom', ['avc1', 'mp4a']))).toBe('video/mp4');
    expect(sniffMime(mp4('3gp4', ['avc1']))).toBe('video/3gpp');
    expect(mp4Codecs(mp4('isom', ['avc1', 'mp4a']))).toEqual(['avc1', 'mp4a']);
  });

  it('wants H.264 video and AAC sound', () => {
    expect(videoProblem(mp4('isom', ['avc1', 'mp4a']))).toBeNull();
    expect(videoProblem(mp4('isom', ['avc1']))).toBeNull();
    expect(videoProblem(mp4('isom', ['hvc1', 'mp4a']))).toMatch(/H\.264/);
    expect(videoProblem(mp4('isom', ['avc1', 'Opus']))).toMatch(/AAC/);
    expect(videoProblem(mp4('isom', []))).toMatch(/video track/);
  });

  it('keeps the 16 MB limit and names the file', () => {
    expect(checkOutgoingMedia({ bytes: mp4('isom', ['avc1', 'mp4a']), name: 'demo' })).toEqual({
      ok: true,
      mime: 'video/mp4',
      kind: 'video',
      filename: 'demo.mp4',
    });
    expect(checkOutgoingMedia({ bytes: mp4('3gp5', ['avc1']) })).toMatchObject({
      kind: 'video',
      filename: 'video.3gp',
    });
    expect(checkOutgoingMedia({ bytes: mp4('isom', ['avc1'], 16 * 1024 * 1024) })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/16 MB for videos/),
    });
  });
});

describe('session media messages', () => {
  it('builds Meta bodies: captions for video, none for stickers, a name for PDFs', () => {
    expect(sessionMediaBody('video', { id: 'm1' }, { caption: ' Watch ' })).toEqual({
      type: 'video',
      payload: { id: 'm1', caption: 'Watch' },
    });
    expect(sessionMediaBody('sticker', { id: 'm2' }, { caption: 'ignored' })).toEqual({
      type: 'sticker',
      payload: { id: 'm2' },
    });
    expect(sessionMediaBody('image', { link: 'https://x.test/a.jpg' })).toEqual({
      type: 'image',
      payload: { link: 'https://x.test/a.jpg' },
    });
    expect(sessionMediaBody('document', { id: 'm3' }, { filename: 'Bill.pdf' })).toEqual({
      type: 'document',
      payload: { id: 'm3', filename: 'Bill.pdf' },
    });
  });
});
