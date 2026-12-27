import { describe, expect, it } from 'vitest';
import { parseMetaSlice } from './meta-whatsapp';
import {
  checkOutgoingMedia,
  cleanMime,
  formatBytes,
  inlineSafe,
  mediaLabel,
  safeFilename,
  sniffMime,
} from './media';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const PDF = new TextEncoder().encode('%PDF-1.7\n');

describe('media rules', () => {
  it('trusts the bytes, not the claimed type or name', () => {
    expect(sniffMime(PNG)).toBe('image/png');
    expect(sniffMime(JPG)).toBe('image/jpeg');
    expect(sniffMime(PDF)).toBe('application/pdf');
    expect(sniffMime(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
    expect(
      checkOutgoingMedia({ bytes: new TextEncoder().encode('<html>'), name: 'photo.png' }),
    ).toEqual({
      ok: false,
      error: 'Send a JPG or PNG photo, an MP4 video, a WebP sticker or a PDF.',
    });
    expect(checkOutgoingMedia({ bytes: new Uint8Array(), name: 'x' }).ok).toBe(false);
  });

  it('keeps WhatsApp’s size limits and gives the file a safe name with the right ending', () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    expect(checkOutgoingMedia({ bytes: big })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/5 MB for photos/),
    });
    expect(checkOutgoingMedia({ bytes: PDF, name: 'Invoice "42"\u0000.pdf' })).toEqual({
      ok: true,
      mime: 'application/pdf',
      kind: 'document',
      filename: 'Invoice 42.pdf',
    });
    expect(checkOutgoingMedia({ bytes: JPG, name: 'label' })).toMatchObject({
      kind: 'image',
      filename: 'label.jpg',
    });
    expect(checkOutgoingMedia({ bytes: PNG, name: '../..' })).toMatchObject({
      filename: 'file.png',
    });
    expect(safeFilename('a/b\\c<d>.txt', 'x')).toBe('abcd.txt');
  });

  it('cleans MIME types and shows only media types inline', () => {
    expect(cleanMime('Image/JPEG; charset=binary')).toBe('image/jpeg');
    expect(cleanMime('text/html\r\nx: y')).toBeNull();
    expect(cleanMime(42)).toBeNull();
    expect(inlineSafe('image/png')).toBe(true);
    expect(inlineSafe('audio/ogg')).toBe(true);
    expect(inlineSafe('image/svg+xml')).toBe(false);
    expect(inlineSafe('application/pdf')).toBe(false);
    expect(inlineSafe(null)).toBe(false);
  });

  it('labels media for chat lists', () => {
    expect(mediaLabel('image')).toBe('📷 Photo');
    expect(mediaLabel('audio', { voice: true })).toBe('🎤 Voice message');
    expect(mediaLabel('document', { filename: 'bill.pdf' })).toBe('📄 bill.pdf');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });

  it('reads Meta’s media fields from a webhook', () => {
    const sha = Buffer.alloc(32, 0xab).toString('base64');
    const [voice] = parseMetaSlice({
      type: 'message',
      message: {
        id: 'wamid.v1',
        from: '919876543210',
        timestamp: '1766300000',
        type: 'audio',
        audio: { id: '1234567890', mime_type: 'audio/ogg; codecs=opus', sha256: sha, voice: true },
      },
    });
    expect(voice).toMatchObject({
      kind: 'inbound_message',
      type: 'media',
      media: {
        kind: 'audio',
        id: '1234567890',
        mime: 'audio/ogg; codecs=opus',
        sha256: 'ab'.repeat(32),
        voice: true,
      },
    });
    const [doc] = parseMetaSlice({
      type: 'message',
      message: {
        id: 'wamid.d1',
        from: '919876543210',
        timestamp: '1766300000',
        type: 'document',
        document: { id: '99', filename: 'order.pdf', caption: 'my bill', sha256: 'not-base64!' },
      },
    });
    expect(doc).toMatchObject({
      type: 'media',
      text: 'my bill',
      media: { kind: 'document', id: '99', filename: 'order.pdf' },
    });
    expect(doc && 'media' in doc && doc.media && 'sha256' in doc.media).toBe(false);
  });
});
