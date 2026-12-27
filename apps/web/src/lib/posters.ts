import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { sniffMime } from '@nudgely/core';

/**
 * Printable QR posters for short links (E7). One layout (in PDF points, origin top left) is drawn
 * twice: as a print-ready PDF with a vector QR code (pdf-lib), and as a PNG (the same drawing as
 * SVG, rasterised by sharp). The QR code uses error correction H (30%) and the logo, on a white
 * square, covers about 9% of the code, well inside what H can lose.
 */

export const POSTER_SIZES = {
  a4: { label: 'A4 poster', wMm: 210, hMm: 297 },
  a5: { label: 'A5 flyer', wMm: 148, hMm: 210 },
  a6: { label: 'A6 table card', wMm: 105, hMm: 148 },
  sticker: { label: 'Square sticker, 80 mm', wMm: 80, hMm: 80 },
} as const;
export type PosterSize = keyof typeof POSTER_SIZES;
export const isPosterSize = (v: unknown): v is PosterSize =>
  typeof v === 'string' && Object.hasOwn(POSTER_SIZES, v);

/** Side of the logo square as a share of the QR code's side (area ≈ 9%). */
export const LOGO_SHARE = 0.3;
/** PNG posters are drawn at this resolution. */
export const POSTER_PNG_DPI = 200;

const MM = 72 / 25.4;

export interface PosterLogo {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface PosterInput {
  /** What the QR code opens (the short link, usually with ?src=poster). */
  url: string;
  /** The address printed under the code, e.g. go.nudgely.app/diwali. */
  displayUrl: string;
  headline: string;
  subtext: string;
  brand: string;
  /** #rrggbb */
  color: string;
  logo?: PosterLogo | null;
  size: PosterSize;
}

// ---------------------------------------------------------------------------
// QR code
// ---------------------------------------------------------------------------

export interface QrMatrix {
  size: number;
  dark: (row: number, col: number) => boolean;
  /** The cleared centre square for the logo, in modules (null without a logo). */
  hole: { from: number; to: number } | null;
}

export function qrMatrix(text: string, withLogo: boolean): QrMatrix {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'H' });
  const size = qr.modules.size;
  let hole: QrMatrix['hole'] = null;
  if (withLogo) {
    let n = Math.round(size * LOGO_SHARE);
    if ((size - n) % 2) n += 1; // centred on whole modules
    const from = (size - n) / 2;
    hole = { from, to: from + n };
  }
  const inHole = (r: number, c: number) =>
    !!hole && r >= hole.from && r < hole.to && c >= hole.from && c < hole.to;
  return {
    size,
    hole,
    dark: (r, c) => !inHole(r, c) && qr.modules.get(r, c) === 1,
  };
}

/** One SVG path for every dark module (runs along a row merged), in module units. */
export function qrPath(m: QrMatrix): string {
  let d = '';
  for (let r = 0; r < m.size; r++) {
    let c = 0;
    while (c < m.size) {
      if (!m.dark(r, c)) {
        c++;
        continue;
      }
      const start = c;
      while (c < m.size && m.dark(r, c)) c++;
      d += `M${start} ${r}h${c - start}v1h${start - c}z`;
    }
  }
  return d;
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

type El =
  | { t: 'rect'; x: number; y: number; w: number; h: number; fill: string; r?: number }
  | {
      t: 'text';
      cx: number;
      y: number;
      size: number;
      text: string;
      fill: string;
      bold: boolean;
    }
  | { t: 'qr'; x: number; y: number; side: number; m: QrMatrix; fill: string }
  | { t: 'image'; x: number; y: number; w: number; h: number; png: Uint8Array };

interface Layout {
  w: number;
  h: number;
  els: El[];
}

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
}

let measureFonts: Promise<Fonts> | null = null;
function fontsForMeasuring(): Promise<Fonts> {
  return (measureFonts ??= (async () => {
    const doc = await PDFDocument.create();
    return {
      regular: await doc.embedFont(StandardFonts.Helvetica),
      bold: await doc.embedFont(StandardFonts.HelveticaBold),
    };
  })());
}

const hex = (c: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(c);
  const n = parseInt(m ? m[1]! : '1f9d55', 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
};
function luminance(c: string): number {
  const ch = hex(c).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
/**
 * Readable text on the brand colour, and the brand colour only where it reads on white. The
 * poster's coloured text is large and bold, so 3:1 (WCAG AA for large text) is enough.
 */
export function posterColors(color: string): { onColor: string; accent: string } {
  return {
    onColor: contrast(color, '#ffffff') >= 3 ? '#ffffff' : '#111111',
    accent: contrast(color, '#ffffff') >= 3 ? color.toLowerCase() : '#111111',
  };
}

/** Lines of at most `width` points, shrinking the font (to `min`) before giving up lines. */
function fit(
  font: PDFFont,
  text: string,
  width: number,
  start: number,
  min: number,
  maxLines: number,
): { size: number; lines: string[] } {
  const words = text.split(/\s+/).filter(Boolean);
  for (let size = start; size >= min; size -= 0.5) {
    const lines: string[] = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) <= width) cur = next;
      else {
        if (cur) lines.push(cur);
        cur = w;
      }
    }
    if (cur) lines.push(cur);
    if (lines.length <= maxLines && lines.every((l) => font.widthOfTextAtSize(l, size) <= width))
      return { size, lines };
  }
  // Still too long at the smallest size: cut the last line.
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(next, min) <= width) cur = next;
    else {
      lines.push(cur || w);
      cur = cur ? w : '';
    }
  }
  if (cur) lines.push(cur);
  const kept = lines.slice(0, maxLines);
  let last = kept[kept.length - 1] ?? '';
  while (last && font.widthOfTextAtSize(`${last}…`, min) > width) last = last.slice(0, -1);
  if (lines.length > maxLines || last !== kept[kept.length - 1]) kept[kept.length - 1] = `${last}…`;
  return { size: min, lines: kept };
}

/** Keeps characters the standard PDF fonts can print (Latin-1 and common punctuation). */
export function printable(s: string): string {
  return s
    .replace(
      /[^\x20-\x7e\u00a0-\u00ff\u2018\u2019\u201c\u201d\u2013\u2014\u2022\u2026\u20ac\u2122]/g,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export async function posterLayout(input: PosterInput): Promise<Layout> {
  const p = {
    ...input,
    headline: printable(input.headline) || 'Scan me',
    subtext: printable(input.subtext),
    brand: printable(input.brand),
    displayUrl: printable(input.displayUrl),
  };
  const fonts = await fontsForMeasuring();
  const { wMm, hMm } = POSTER_SIZES[p.size];
  const W = wMm * MM;
  const H = hMm * MM;
  const { onColor, accent } = posterColors(p.color);
  const m = qrMatrix(p.url, !!p.logo);
  const els: El[] = [{ t: 'rect', x: 0, y: 0, w: W, h: H, fill: '#ffffff' }];
  const margin = W * 0.08;
  const text = (cx: number, y: number, size: number, s: string, fill: string, bold: boolean) =>
    els.push({ t: 'text', cx, y, size, text: s, fill, bold });

  let qrSide: number;
  let qrY: number;
  if (p.size === 'sticker') {
    // Square: headline in colour, the code, the address.
    const head = fit(fonts.bold, p.headline, W - 2 * margin, W * 0.075, W * 0.045, 1);
    text(W / 2, margin + head.size * 0.8, head.size, head.lines[0] ?? '', accent, true);
    qrSide = W * 0.6;
    qrY = margin + head.size * 1.7;
  } else {
    const band = H * 0.2;
    els.push({ t: 'rect', x: 0, y: 0, w: W, h: band, fill: p.color });
    const head = fit(fonts.bold, p.headline, W - 2 * margin, W * 0.08, W * 0.045, 2);
    const lineH = head.size * 1.15;
    const top = (band - lineH * head.lines.length) / 2 + head.size * 0.85;
    head.lines.forEach((l, i) => text(W / 2, top + i * lineH, head.size, l, onColor, true));
    qrSide = Math.min(W - 2 * margin * 1.4, H * 0.47);
    qrY = band + H * 0.06;
  }
  const qrX = (W - qrSide) / 2;
  els.push({ t: 'qr', x: qrX, y: qrY, side: qrSide, m, fill: '#000000' });
  if (p.logo && m.hole) {
    const unit = qrSide / m.size;
    const boxX = qrX + m.hole.from * unit;
    const boxSide = (m.hole.to - m.hole.from) * unit;
    els.push({
      t: 'rect',
      x: boxX,
      y: qrY + m.hole.from * unit,
      w: boxSide,
      h: boxSide,
      fill: '#ffffff',
      r: unit,
    });
    const inner = boxSide - 2 * unit;
    const ratio = p.logo.width / p.logo.height;
    const lw = ratio >= 1 ? inner : inner * ratio;
    const lh = ratio >= 1 ? inner / ratio : inner;
    els.push({
      t: 'image',
      x: boxX + (boxSide - lw) / 2,
      y: qrY + m.hole.from * unit + (boxSide - lh) / 2,
      w: lw,
      h: lh,
      png: p.logo.png,
    });
  }
  let y = qrY + qrSide;
  if (p.size !== 'sticker' && p.subtext) {
    const sub = fit(fonts.regular, p.subtext, W - 2 * margin, W * 0.042, W * 0.03, 2);
    y += H * 0.045;
    sub.lines.forEach((l, i) =>
      text(W / 2, y + sub.size * 0.8 + i * sub.size * 1.2, sub.size, l, '#333333', false),
    );
    y += sub.size * 1.2 * sub.lines.length;
  }
  const urlFit = fit(
    fonts.bold,
    p.displayUrl,
    W - 2 * margin,
    W * (p.size === 'sticker' ? 0.06 : 0.045),
    W * 0.025,
    1,
  );
  y += p.size === 'sticker' ? W * 0.02 : H * 0.03;
  text(W / 2, y + urlFit.size * 0.8, urlFit.size, urlFit.lines[0] ?? '', accent, true);
  if (p.size !== 'sticker') {
    els.push({ t: 'rect', x: 0, y: H - H * 0.035, w: W, h: H * 0.035, fill: p.color });
    if (p.brand) {
      const b = fit(fonts.regular, p.brand, W - 2 * margin, W * 0.03, W * 0.02, 1);
      text(W / 2, H - H * 0.035 - H * 0.025, b.size, b.lines[0] ?? '', '#555555', false);
    }
  }
  return { w: W, h: H, els };
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

const toRgb = (c: string) => {
  const [r, g, b] = hex(c);
  return rgb(r / 255, g / 255, b / 255);
};

/** The poster as a one-page, print-ready PDF (vector QR code, Helvetica text). */
export async function posterPdf(p: PosterInput): Promise<Uint8Array> {
  const layout = await posterLayout(p);
  const doc = await PDFDocument.create();
  doc.setTitle(`${p.headline} – ${p.displayUrl}`);
  doc.setCreator('Nudgely');
  doc.setProducer('Nudgely');
  const fonts: Fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
  };
  const page = doc.addPage([layout.w, layout.h]);
  const H = layout.h;
  for (const e of layout.els) {
    if (e.t === 'rect') {
      if (e.r)
        page.drawSvgPath(roundedRect(e.w, e.h, e.r), { x: e.x, y: H - e.y, color: toRgb(e.fill) });
      else
        page.drawRectangle({
          x: e.x,
          y: H - e.y - e.h,
          width: e.w,
          height: e.h,
          color: toRgb(e.fill),
        });
    } else if (e.t === 'text') {
      const font = e.bold ? fonts.bold : fonts.regular;
      const w = font.widthOfTextAtSize(e.text, e.size);
      page.drawText(e.text, {
        x: e.cx - w / 2,
        y: H - e.y,
        size: e.size,
        font,
        color: toRgb(e.fill),
      });
    } else if (e.t === 'qr') {
      // drawSvgPath puts the path's origin at (x, y) with y pointing down, like SVG.
      page.drawSvgPath(qrPath(e.m), {
        x: e.x,
        y: H - e.y,
        scale: e.side / e.m.size,
        color: toRgb(e.fill),
      });
    } else {
      const img = await doc.embedPng(e.png);
      page.drawImage(img, { x: e.x, y: H - e.y - e.h, width: e.w, height: e.h });
    }
  }
  return doc.save();
}

function roundedRect(w: number, h: number, r: number): string {
  return `M${r} 0H${w - r}Q${w} 0 ${w} ${r}V${h - r}Q${w} ${h} ${w - r} ${h}H${r}Q0 ${h} 0 ${h - r}V${r}Q0 0 ${r} 0Z`;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: number) => Math.round(v * 100) / 100;
const FONT = "Helvetica, Arial, 'Liberation Sans', 'DejaVu Sans', sans-serif";

function layoutSvg(layout: Layout, pxWidth: number): string {
  const pxHeight = Math.round((pxWidth * layout.h) / layout.w);
  const parts = layout.els.map((e) => {
    if (e.t === 'rect')
      return `<rect x="${n(e.x)}" y="${n(e.y)}" width="${n(e.w)}" height="${n(e.h)}"${e.r ? ` rx="${n(e.r)}"` : ''} fill="${e.fill}"/>`;
    if (e.t === 'text')
      return `<text x="${n(e.cx)}" y="${n(e.y)}" font-family="${FONT}" font-size="${n(e.size)}" font-weight="${e.bold ? 700 : 400}" text-anchor="middle" fill="${e.fill}">${esc(e.text)}</text>`;
    if (e.t === 'qr') {
      const s = e.side / e.m.size;
      return `<path transform="translate(${n(e.x)} ${n(e.y)}) scale(${s})" d="${qrPath(e.m)}" fill="${e.fill}" shape-rendering="crispEdges"/>`;
    }
    return `<image x="${n(e.x)}" y="${n(e.y)}" width="${n(e.w)}" height="${n(e.h)}" preserveAspectRatio="xMidYMid meet" href="data:image/png;base64,${Buffer.from(e.png).toString('base64')}"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${pxWidth}" height="${pxHeight}" viewBox="0 0 ${n(layout.w)} ${n(layout.h)}">${parts.join('')}</svg>`;
}

/** The poster as a PNG at POSTER_PNG_DPI. */
export async function posterPng(p: PosterInput, dpi = POSTER_PNG_DPI): Promise<Uint8Array> {
  const layout = await posterLayout(p);
  const px = Math.round((POSTER_SIZES[p.size].wMm / 25.4) * dpi);
  const svg = layoutSvg(layout, px);
  return new Uint8Array(await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer());
}

/** Just the code (with the logo in the middle), as SVG: scales to any print size. */
export function qrSvg(url: string, logo?: PosterLogo | null, px = 1200): string {
  const m = qrMatrix(url, !!logo);
  const quiet = 4;
  const side = m.size + 2 * quiet;
  const els: El[] = [
    { t: 'rect', x: 0, y: 0, w: side, h: side, fill: '#ffffff' },
    { t: 'qr', x: quiet, y: quiet, side: m.size, m, fill: '#000000' },
  ];
  if (logo && m.hole) {
    const box = m.hole.to - m.hole.from;
    els.push({
      t: 'rect',
      x: quiet + m.hole.from,
      y: quiet + m.hole.from,
      w: box,
      h: box,
      fill: '#ffffff',
      r: 1,
    });
    const inner = box - 2;
    const ratio = logo.width / logo.height;
    const lw = ratio >= 1 ? inner : inner * ratio;
    const lh = ratio >= 1 ? inner / ratio : inner;
    els.push({
      t: 'image',
      x: quiet + m.hole.from + (box - lw) / 2,
      y: quiet + m.hole.from + (box - lh) / 2,
      w: lw,
      h: lh,
      png: logo.png,
    });
  }
  return layoutSvg({ w: side, h: side, els }, px);
}

export async function qrPng(url: string, logo?: PosterLogo | null, px = 1200): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp(Buffer.from(qrSvg(url, logo, px)))
      .png()
      .toBuffer(),
  );
}

// ---------------------------------------------------------------------------
// Logo upload
// ---------------------------------------------------------------------------

export const LOGO_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Checks an uploaded logo by its bytes (PNG, JPG or WebP, up to 5 MB, not huge in pixels) and
 * re-encodes it as a PNG of at most 800×800 without metadata. Returns an error message instead
 * when the file is not usable.
 */
export async function normalizeLogo(
  bytes: Uint8Array,
): Promise<{ ok: true; logo: PosterLogo } | { ok: false; error: string }> {
  if (!bytes.byteLength) return { ok: false, error: 'Choose a logo file.' };
  if (bytes.byteLength > LOGO_UPLOAD_MAX_BYTES)
    return { ok: false, error: 'The logo must be 5 MB or smaller.' };
  const mime = sniffMime(bytes);
  if (!mime || !LOGO_TYPES.has(mime))
    return { ok: false, error: 'Upload the logo as a PNG, JPG or WebP image.' };
  try {
    const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000, animated: false })
      .rotate()
      .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer({ resolveWithObject: true });
    if (data.byteLength > 1024 * 1024)
      return { ok: false, error: 'That logo is too detailed to store. Try a simpler PNG.' };
    return {
      ok: true,
      logo: { png: new Uint8Array(data), width: info.width, height: info.height },
    };
  } catch {
    return { ok: false, error: 'We could not read that image. Try another file.' };
  }
}
