import jsQR from 'jsqr';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LOGO_SHARE,
  normalizeLogo,
  posterColors,
  posterPdf,
  posterPng,
  printable,
  qrMatrix,
  qrPng,
  type PosterInput,
  type PosterLogo,
} from './posters';

const URL_ = 'https://go.nudgely.app/diwali?src=poster';

async function decode(png: Uint8Array): Promise<string | null> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data ?? null;
}

let logo: PosterLogo;
beforeAll(async () => {
  // A worst case for scanning: a solid dark, wide logo.
  const raw = await sharp({
    create: {
      width: 400,
      height: 240,
      channels: 4,
      background: { r: 120, g: 20, b: 40, alpha: 1 },
    },
  })
    .jpeg()
    .toBuffer();
  const r = await normalizeLogo(new Uint8Array(raw));
  if (!r.ok) throw new Error(r.error);
  logo = r.logo;
});

const base = (over: Partial<PosterInput> = {}): PosterInput => ({
  url: URL_,
  displayUrl: 'go.nudgely.app/diwali',
  headline: 'Diwali offers on WhatsApp',
  subtext: 'Scan to chat with us on WhatsApp',
  brand: 'Kesar Kitchen',
  color: '#1f9d55',
  logo,
  size: 'a4',
  ...over,
});

describe('QR code with a logo', () => {
  it('clears a centred square of about 9% for the logo, away from the finder patterns', () => {
    const m = qrMatrix(URL_, true);
    expect(m.hole).not.toBeNull();
    const side = m.hole!.to - m.hole!.from;
    expect(side / m.size).toBeGreaterThan(LOGO_SHARE - 0.05);
    expect((side / m.size) ** 2).toBeLessThanOrEqual(0.2);
    expect(m.hole!.from).toBeGreaterThan(8); // finder pattern + separator = 8 modules
    expect(m.size - m.hole!.to).toBe(m.hole!.from);
    for (let r = m.hole!.from; r < m.hole!.to; r++)
      for (let c = m.hole!.from; c < m.hole!.to; c++) expect(m.dark(r, c)).toBe(false);
    expect(qrMatrix(URL_, false).hole).toBeNull();
  });

  it('decodes back to the short link, with and without the logo', async () => {
    expect(await decode(await qrPng(URL_, logo, 600))).toBe(URL_);
    expect(await decode(await qrPng(URL_, null, 600))).toBe(URL_);
  });
});

describe('posters', () => {
  it('makes a one-page A4 PDF with the logo embedded once and a vector code', async () => {
    const pdf = await posterPdf(base());
    expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe('%PDF-');
    const doc = await PDFDocument.load(pdf);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect(Math.round(width)).toBe(595);
    expect(Math.round(height)).toBe(842);
    const text = Buffer.from(pdf).toString('latin1');
    expect(text.match(/\/Subtype\s*\/Image/g)?.length).toBe(1);
    expect(doc.getTitle()).toContain('go.nudgely.app/diwali');
  });

  it('makes A5, A6 and sticker PDFs at their paper sizes', async () => {
    for (const [size, w, h] of [
      ['a5', 420, 595],
      ['a6', 298, 420],
      ['sticker', 227, 227],
    ] as const) {
      const doc = await PDFDocument.load(await posterPdf(base({ size, logo: null })));
      const s = doc.getPage(0).getSize();
      expect([Math.round(s.width), Math.round(s.height)]).toEqual([w, h]);
    }
  });

  it('makes PNG posters whose code scans', async () => {
    for (const size of ['a5', 'sticker'] as const) {
      const png = await posterPng(base({ size }), 150);
      const meta = await sharp(png).metadata();
      expect(meta.format).toBe('png');
      expect(await decode(png)).toBe(URL_);
    }
  });

  it('copes with long headlines and characters the print font lacks', async () => {
    const long = base({
      headline: 'A very long headline that will never fit on one line of an A6 table card at all',
      brand: 'केसर Kitchen',
      size: 'a6',
    });
    await expect(posterPdf(long)).resolves.toBeInstanceOf(Uint8Array);
    expect(printable('केसर Kitchen ₹99')).toBe('Kitchen 99');
  });

  it('keeps text readable on light and dark brand colours', () => {
    expect(posterColors('#1f9d55').onColor).toBe('#ffffff');
    expect(posterColors('#ffe600')).toEqual({ onColor: '#111111', accent: '#111111' });
    expect(posterColors('#0b3d91').accent).toBe('#0b3d91');
  });
});

describe('logo uploads', () => {
  it('accepts PNG, JPG and WebP by their bytes and stores a small PNG', async () => {
    const img = sharp({
      create: { width: 2000, height: 1000, channels: 3, background: '#336699' },
    });
    for (const fmt of ['png', 'jpeg', 'webp'] as const) {
      const r = await normalizeLogo(new Uint8Array(await img.clone().toFormat(fmt).toBuffer()));
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect([r.logo.width, r.logo.height]).toEqual([800, 400]);
        expect((await sharp(r.logo.png).metadata()).format).toBe('png');
      }
    }
  });

  it('refuses other files whatever they are called', async () => {
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#000' } })
      .gif()
      .toBuffer();
    expect((await normalizeLogo(new Uint8Array(gif))).ok).toBe(false);
    expect((await normalizeLogo(new TextEncoder().encode('<svg onload=alert(1)>'))).ok).toBe(false);
    expect((await normalizeLogo(new Uint8Array(0))).ok).toBe(false);
    // PNG signature, broken body
    const fake = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    expect(await normalizeLogo(fake)).toMatchObject({ ok: false });
  });
});
